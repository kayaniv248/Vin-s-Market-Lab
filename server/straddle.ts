import type {
  Candle,
  OptionStraddlePulseResponse,
  StraddlePoint,
  StraddleRegime,
  StrikeOiPulseRow,
} from '../src/types/market.ts';
import { getOptionChain } from './options.ts';
import { getUpstoxToken } from './upstox.ts';

interface LegCandleCacheEntry {
  candles: Candle[];
  source: 'intraday' | 'historical_session';
  ts: number;
}

interface OiSnapshotEntry {
  ts: number;
  byStrike: Map<number, { callOi: number; putOi: number }>;
}

interface LiveStraddleTick {
  time: number; // unix sec
  ceLtp: number;
  peLtp: number;
  straddle: number;
  volume: number;
}

const legCandleCache = new Map<string, LegCandleCacheEntry>();
const strikeOiHistory = new Map<string, OiSnapshotEntry[]>();
const straddleTickBuffer = new Map<string, LiveStraddleTick[]>();

const LEG_CANDLE_TTL_OPEN_MS = 45_000;
const LEG_CANDLE_TTL_CLOSED_MS = 5 * 60_000;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function istDateStr(offsetDays = 0): string {
  const istMs = Date.now() + 5.5 * 3600 * 1000 + offsetDays * 86400 * 1000;
  return new Date(istMs).toISOString().slice(0, 10);
}

function candleIstDate(unixSec: number): string {
  return new Date((unixSec + 5.5 * 3600) * 1000).toISOString().slice(0, 10);
}

function parseUpstoxCandles(raw: any[]): Candle[] {
  const out: Candle[] = [];
  for (let i = raw.length - 1; i >= 0; i--) {
    const row = raw[i];
    if (!Array.isArray(row)) continue;
    const tMs = Date.parse(String(row[0]));
    if (Number.isNaN(tMs)) continue;
    const o = Number(row[1]);
    const h = Number(row[2]);
    const l = Number(row[3]);
    const c = Number(row[4]);
    const v = Number(row[5] || 0);
    if (!Number.isFinite(c) || c <= 0) continue;
    out.push({
      time: Math.floor(tMs / 1000),
      open: round2(Number.isFinite(o) ? o : c),
      high: round2(Number.isFinite(h) ? h : c),
      low: round2(Number.isFinite(l) ? l : c),
      close: round2(c),
      volume: Math.max(0, Math.round(v)),
    });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

async function fetchOptionLegCandles(
  instrumentKey: string,
  marketStatus: 'open' | 'pre-open' | 'closed'
): Promise<{ candles: Candle[]; source: 'intraday' | 'historical_session' }> {
  if (!instrumentKey) return { candles: [], source: 'intraday' };

  const ttl = marketStatus === 'open' ? LEG_CANDLE_TTL_OPEN_MS : LEG_CANDLE_TTL_CLOSED_MS;
  const cached = legCandleCache.get(instrumentKey);
  if (cached && Date.now() - cached.ts < ttl) {
    return { candles: cached.candles, source: cached.source };
  }

  const token = getUpstoxToken();
  if (!token) return { candles: [], source: 'intraday' };

  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
  };

  // 1. Live intraday 1-minute candles
  try {
    const intraUrl = `https://api.upstox.com/v2/historical-candle/intraday/${encodeURIComponent(instrumentKey)}/1minute`;
    const res = await fetch(intraUrl, { headers, signal: AbortSignal.timeout(9000) });
    if (res.ok) {
      const json: any = await res.json();
      const parsed = parseUpstoxCandles(Array.isArray(json?.data?.candles) ? json.data.candles : []);
      if (parsed.length > 0) {
        legCandleCache.set(instrumentKey, { candles: parsed, source: 'intraday', ts: Date.now() });
        return { candles: parsed, source: 'intraday' };
      }
    }
  } catch {
    // Fall through to recent session historical lookup
  }

  // 2. Fallback to latest completed trading session 1-minute candles (after-hours / pre-open / weekend)
  try {
    const toDate = istDateStr(0);
    const fromDate = istDateStr(-6);
    const histUrl = `https://api.upstox.com/v2/historical-candle/${encodeURIComponent(instrumentKey)}/1minute/${toDate}/${fromDate}`;
    const res = await fetch(histUrl, { headers, signal: AbortSignal.timeout(9000) });
    if (res.ok) {
      const json: any = await res.json();
      const parsed = parseUpstoxCandles(Array.isArray(json?.data?.candles) ? json.data.candles : []);
      if (parsed.length > 0) {
        const latestDay = candleIstDate(parsed[parsed.length - 1].time);
        const lastSession = parsed.filter((c) => candleIstDate(c.time) === latestDay);
        legCandleCache.set(instrumentKey, {
          candles: lastSession,
          source: 'historical_session',
          ts: Date.now(),
        });
        return { candles: lastSession, source: 'historical_session' };
      }
    }
  } catch {
    // Ignore transient candle fetch error
  }

  return { candles: [], source: 'intraday' };
}

function buildAlignedStraddleSeries(
  ceCandles: Candle[],
  peCandles: Candle[],
  liveCeLtp: number,
  livePeLtp: number,
  liveVol: number,
  source: 'intraday' | 'historical_session',
  marketStatus: 'open' | 'pre-open' | 'closed'
): StraddlePoint[] {
  if (!ceCandles.length || !peCandles.length) return [];

  const peByTime = new Map<number, Candle>();
  for (const c of peCandles) {
    peByTime.set(c.time, c);
  }

  const rawPoints: Array<{ time: number; ceLtp: number; peLtp: number; straddle: number; volume: number }> = [];
  for (const ce of ceCandles) {
    const pe = peByTime.get(ce.time);
    if (!pe) continue;
    const straddle = round2(ce.close + pe.close);
    if (straddle <= 0) continue;
    rawPoints.push({
      time: ce.time,
      ceLtp: round2(ce.close),
      peLtp: round2(pe.close),
      straddle,
      volume: Math.max(1, ce.volume + pe.volume),
    });
  }

  if (!rawPoints.length) return [];

  // Append current live tick if market is open and current minute is ahead of latest closed candle
  const liveStraddle = round2(liveCeLtp + livePeLtp);
  if (marketStatus === 'open' && source === 'intraday' && liveStraddle > 0) {
    const last = rawPoints[rawPoints.length - 1];
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec > last.time + 50) {
      rawPoints.push({
        time: nowSec,
        ceLtp: round2(liveCeLtp),
        peLtp: round2(livePeLtp),
        straddle: liveStraddle,
        volume: Math.max(1, Math.round(liveVol / Math.max(1, rawPoints.length))),
      });
    } else {
      last.ceLtp = round2(liveCeLtp);
      last.peLtp = round2(livePeLtp);
      last.straddle = liveStraddle;
    }
  }

  let cumPV = 0;
  let cumVol = 0;
  return rawPoints.map((pt) => {
    cumPV += pt.straddle * pt.volume;
    cumVol += pt.volume;
    return {
      time: pt.time,
      ceLtp: pt.ceLtp,
      peLtp: pt.peLtp,
      straddle: pt.straddle,
      vwap: round2(cumVol > 0 ? cumPV / cumVol : pt.straddle),
      volume: pt.volume,
    };
  });
}

function updateAndGetRecentOiRef(
  key: string,
  nearRows: Array<{ strike: number; call: { oi: number }; put: { oi: number } }>
): { ref: OiSnapshotEntry | null; windowSec: number | null } {
  const now = Date.now();
  let list = strikeOiHistory.get(key) || [];

  const byStrike = new Map<number, { callOi: number; putOi: number }>();
  for (const r of nearRows) {
    byStrike.set(r.strike, { callOi: r.call.oi, putOi: r.put.oi });
  }

  const last = list[list.length - 1];
  if (!last || now - last.ts >= 20_000) {
    list.push({ ts: now, byStrike });
    if (list.length > 45) {
      list = list.slice(list.length - 45);
    }
    strikeOiHistory.set(key, list);
  }

  // Pick snapshot closest to ~5 minutes ago (or oldest >= 10s ago if session just started)
  const targetTs = now - 5 * 60_000;
  let bestLong: OiSnapshotEntry | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  let fallbackShort: OiSnapshotEntry | null = null;

  for (const snap of list) {
    const age = now - snap.ts;
    if (age >= 45_000) {
      const d = Math.abs(snap.ts - targetTs);
      if (d < bestDist) {
        bestDist = d;
        bestLong = snap;
      }
    } else if (age >= 10_000 && !fallbackShort) {
      fallbackShort = snap;
    }
  }

  const ref = bestLong || fallbackShort;
  if (!ref) return { ref: null, windowSec: null };
  return { ref, windowSec: Math.max(1, Math.round((now - ref.ts) / 1000)) };
}

function classifyStrikeWriterBias(callOiChg: number, putOiChg: number): StrikeOiPulseRow['writerBias'] {
  const totalAbs = Math.abs(callOiChg) + Math.abs(putOiChg);
  if (totalAbs < 500) return 'BALANCED';
  if (callOiChg < 0 && putOiChg < 0) return 'UNWINDING';
  if (callOiChg > 0 && putOiChg > 0) {
    if (callOiChg > putOiChg * 1.45) return 'CALL_HEAVY';
    if (putOiChg > callOiChg * 1.45) return 'PUT_HEAVY';
    return 'BOTH_WRITING';
  }
  if (callOiChg > 0 && putOiChg <= 0) return 'CALL_HEAVY';
  if (putOiChg > 0 && callOiChg <= 0) return 'PUT_HEAVY';
  return 'BALANCED';
}

function evaluateRegime(params: {
  vwapDiffPct: number | null;
  decayFromClosePct: number | null;
  decayFromOpenPct: number | null;
  nearRows: StrikeOiPulseRow[];
}): {
  verdict: StraddleRegime;
  label: string;
  headline: string;
  detail: string;
} {
  const { vwapDiffPct, decayFromClosePct, decayFromOpenPct, nearRows } = params;
  const inner = nearRows.filter((r) => Math.abs(r.distFromAtm) <= 2);
  const innerCallAdd = inner.reduce((acc, r) => acc + r.callOiChg, 0);
  const innerPutAdd = inner.reduce((acc, r) => acc + r.putOiChg, 0);

  const belowVwap = vwapDiffPct != null && vwapDiffPct <= -0.8;
  const wellBelowVwap = vwapDiffPct != null && vwapDiffPct <= -1.8;
  const aboveVwap = vwapDiffPct != null && vwapDiffPct >= 1.2;
  const surgingAboveVwap = vwapDiffPct != null && vwapDiffPct >= 2.5;
  const decayMove = decayFromOpenPct ?? decayFromClosePct ?? 0;

  const bothWriting = innerCallAdd > 0 && innerPutAdd > 0;
  const heavyUnwinding = innerCallAdd < 0 || innerPutAdd < 0;

  if ((belowVwap && bothWriting) || (wellBelowVwap && innerCallAdd + innerPutAdd > 0) || (decayMove <= -4 && bothWriting)) {
    return {
      verdict: 'THETA_DECAY',
      label: 'THETA DECAY · WRITER DEFENSE',
      headline: 'Sellers in control — Straddle melting below VWAP',
      detail: `ATM combined premium is ${vwapDiffPct != null ? `${Math.abs(vwapDiffPct).toFixed(1)}% below intraday VWAP` : `down ${Math.abs(decayMove).toFixed(1)}%`} with active Call & Put writing across ATM ±2 strikes.`,
    };
  }

  if (aboveVwap && heavyUnwinding) {
    const side = innerCallAdd < 0 && innerPutAdd >= 0 ? 'Call writers unwinding' : innerPutAdd < 0 && innerCallAdd >= 0 ? 'Put writers unwinding' : 'Writers covering both sides';
    return {
      verdict: 'SHORT_COVERING',
      label: 'SHORT-COVERING BREAKOUT',
      headline: `Straddle above VWAP — ${side}`,
      detail: `Combined ATM premium trades +${vwapDiffPct!.toFixed(1)}% above VWAP while near-ATM OI shows unwinding. Avoid naked straddle shorts until OI stabilizes.`,
    };
  }

  if (surgingAboveVwap || decayMove >= 4.5) {
    return {
      verdict: 'BREAKOUT_RISK',
      label: 'VOLATILITY EXPANSION · GAMMA RISK',
      headline: 'Option buyers expanding straddle premium',
      detail: `ATM straddle expanded ${vwapDiffPct != null ? `+${vwapDiffPct.toFixed(1)}% vs VWAP` : `+${decayMove.toFixed(1)}%`}, signaling directional momentum or IV spike.`,
    };
  }

  return {
    verdict: 'BALANCED',
    label: 'BALANCED EQUILIBRIUM',
    headline: 'Straddle hovering near VWAP — waiting for decisive ΔOI trigger',
    detail: `Watch for a sustained break below VWAP with dual Call+Put OI additions for Theta Decay, or a spike above VWAP with OI unwinding for breakout risk.`,
  };
}

export async function getOptionStraddlePulse(
  symInput: string,
  requestedExpiry?: string
): Promise<OptionStraddlePulseResponse> {
  const chain = await getOptionChain(symInput, requestedExpiry);
  if (!chain.rows.length) {
    throw new Error(`No strikes available to compute ATM Straddle for ${chain.sym}.`);
  }

  const atmIdx = Math.max(
    0,
    chain.rows.findIndex((r) => r.isAtm)
  );
  const atmRow = chain.rows[atmIdx];
  const nearSlice = chain.rows.slice(
    Math.max(0, atmIdx - 5),
    Math.min(chain.rows.length, atmIdx + 6)
  );

  // Rolling OI snapshot delta tracker
  const oiCacheKey = `${chain.sym}::${chain.expiry}`;
  const { ref: oiRef, windowSec: snapshotWindowSec } = updateAndGetRecentOiRef(oiCacheKey, nearSlice);

  const nearStrikes: StrikeOiPulseRow[] = nearSlice.map((r) => {
    const prevSnap = oiRef?.byStrike.get(r.strike);
    const callRecentOiDelta = prevSnap ? r.call.oi - prevSnap.callOi : null;
    const putRecentOiDelta = prevSnap ? r.put.oi - prevSnap.putOi : null;
    const distFromAtm =
      chain.strikeStep > 0 ? Math.round((r.strike - chain.atmStrike) / chain.strikeStep) : 0;

    return {
      strike: r.strike,
      isAtm: r.isAtm,
      distFromAtm,
      callLtp: r.call.ltp,
      putLtp: r.put.ltp,
      combinedPremium: round2(r.call.ltp + r.put.ltp),
      callOi: r.call.oi,
      putOi: r.put.oi,
      callOiChg: r.call.oiChg,
      putOiChg: r.put.oiChg,
      callRecentOiDelta,
      putRecentOiDelta,
      callBuildup: r.call.buildup,
      putBuildup: r.put.buildup,
      writerBias: classifyStrikeWriterBias(r.call.oiChg, r.put.oiChg),
    };
  });

  // Fetch 1-minute option leg candles for ATM CE & ATM PE
  const [ceRes, peRes] = await Promise.all([
    fetchOptionLegCandles(atmRow.call.instrumentKey, chain.marketStatus),
    fetchOptionLegCandles(atmRow.put.instrumentKey, chain.marketStatus),
  ]);

  let seriesSource: OptionStraddlePulseResponse['seriesSource'] =
    ceRes.source === 'historical_session' || peRes.source === 'historical_session'
      ? 'historical_session'
      : 'intraday';

  let series = buildAlignedStraddleSeries(
    ceRes.candles,
    peRes.candles,
    atmRow.call.ltp,
    atmRow.put.ltp,
    atmRow.call.volume + atmRow.put.volume,
    seriesSource,
    chain.marketStatus
  );

  const currentStraddle =
    atmRow.call.ltp > 0 || atmRow.put.ltp > 0
      ? round2(atmRow.call.ltp + atmRow.put.ltp)
      : series.length > 0
        ? series[series.length - 1].straddle
        : 0;

  // Fallback live poll buffer if historical/intraday candles are unavailable
  if (!series.length && currentStraddle > 0) {
    const tickKey = `${chain.sym}::${chain.expiry}::${chain.atmStrike}`;
    let ticks = straddleTickBuffer.get(tickKey) || [];
    const nowSec = Math.floor(Date.now() / 1000);
    const lastTick = ticks[ticks.length - 1];
    if (!lastTick || nowSec - lastTick.time >= 10) {
      ticks.push({
        time: nowSec,
        ceLtp: round2(atmRow.call.ltp),
        peLtp: round2(atmRow.put.ltp),
        straddle: currentStraddle,
        volume: Math.max(1, atmRow.call.volume + atmRow.put.volume),
      });
      if (ticks.length > 240) ticks = ticks.slice(ticks.length - 240);
      straddleTickBuffer.set(tickKey, ticks);
    }

    if (ticks.length >= 2) {
      seriesSource = 'live_poll';
      let cumPV = 0;
      let cumV = 0;
      series = ticks.map((t) => {
        cumPV += t.straddle * t.volume;
        cumV += t.volume;
        return {
          time: t.time,
          ceLtp: t.ceLtp,
          peLtp: t.peLtp,
          straddle: t.straddle,
          vwap: round2(cumV > 0 ? cumPV / cumV : t.straddle),
          volume: t.volume,
        };
      });
    } else {
      seriesSource = 'spot_only';
    }
  }

  const prevCloseStraddle =
    atmRow.call.closePrice > 0 || atmRow.put.closePrice > 0
      ? round2(atmRow.call.closePrice + atmRow.put.closePrice)
      : null;

  const straddleChgPts =
    prevCloseStraddle != null && currentStraddle > 0 ? round2(currentStraddle - prevCloseStraddle) : null;
  const decayFromClosePct =
    prevCloseStraddle && prevCloseStraddle > 0 && currentStraddle > 0
      ? round2(((currentStraddle - prevCloseStraddle) / prevCloseStraddle) * 100)
      : null;

  const straddleOpen = series.length > 0 ? series[0].straddle : null;
  const decayFromOpenPct =
    straddleOpen && straddleOpen > 0 && currentStraddle > 0
      ? round2(((currentStraddle - straddleOpen) / straddleOpen) * 100)
      : null;

  const straddleVwap = series.length > 0 ? series[series.length - 1].vwap : null;
  const vwapDiffPts = straddleVwap != null && currentStraddle > 0 ? round2(currentStraddle - straddleVwap) : null;
  const vwapDiffPct =
    straddleVwap && straddleVwap > 0 && currentStraddle > 0
      ? round2(((currentStraddle - straddleVwap) / straddleVwap) * 100)
      : null;

  const allValues = series.map((p) => p.straddle);
  if (currentStraddle > 0) allValues.push(currentStraddle);
  const straddleHigh = allValues.length ? round2(Math.max(...allValues)) : null;
  const straddleLow = allValues.length ? round2(Math.min(...allValues)) : null;

  const netThetaPts = round2((atmRow.call.theta || 0) + (atmRow.put.theta || 0));
  const netThetaPerDay = Math.round(Math.abs(netThetaPts) * chain.lotSize);
  const netVegaPts = round2((atmRow.call.vega || 0) + (atmRow.put.vega || 0));
  const ivDenom = (atmRow.call.iv > 0 ? 1 : 0) + (atmRow.put.iv > 0 ? 1 : 0);
  const avgIv = ivDenom > 0 ? round2(((atmRow.call.iv || 0) + (atmRow.put.iv || 0)) / ivDenom) : 0;

  const expectedLow = chain.spot > 0 && currentStraddle > 0 ? round2(chain.spot - currentStraddle) : null;
  const expectedHigh = chain.spot > 0 && currentStraddle > 0 ? round2(chain.spot + currentStraddle) : null;

  const regime = evaluateRegime({
    vwapDiffPct,
    decayFromClosePct,
    decayFromOpenPct,
    nearRows: nearStrikes,
  });

  const seriesIntervalLabel =
    seriesSource === 'intraday'
      ? `Live 1m session (${series.length} bars)`
      : seriesSource === 'historical_session'
        ? `Last session 1m (${series.length} bars)`
        : seriesSource === 'live_poll'
          ? `Live poll curve (${series.length} ticks)`
          : 'Live snapshot only';

  return {
    sym: chain.sym,
    expiry: chain.expiry,
    expiries: chain.expiries,
    updatedAt: chain.updatedAt,
    marketStatus: chain.marketStatus,
    spot: chain.spot,
    atmStrike: chain.atmStrike,
    strikeStep: chain.strikeStep,
    lotSize: chain.lotSize,
    callLtp: atmRow.call.ltp,
    putLtp: atmRow.put.ltp,
    currentStraddle,
    prevCloseStraddle,
    straddleChgPts,
    decayFromClosePct,
    straddleOpen,
    decayFromOpenPct,
    straddleVwap,
    vwapDiffPts,
    vwapDiffPct,
    straddleHigh,
    straddleLow,
    netThetaPts,
    netThetaPerDay,
    netVegaPts,
    avgIv,
    expectedLow,
    expectedHigh,
    seriesSource,
    seriesIntervalLabel,
    regimeVerdict: regime.verdict,
    regimeLabel: regime.label,
    regimeHeadline: regime.headline,
    regimeDetail: regime.detail,
    series,
    nearStrikes,
    snapshotWindowSec,
  };
}
