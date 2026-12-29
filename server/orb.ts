import type {
  AlertSide,
  Candle,
  OrbScanResponse,
  OrbSignalItem,
  OrbSignalType,
  StockTick,
} from '../src/types/market.ts';
import { fetchCandles, getMarketStatus, getSmartMoneySnapshot } from './dataService.ts';
import { fetchActiveBrokerIntradayCandles, isActiveBrokerRealtime } from './brokers.ts';

interface ScanCache {
  ts: number;
  data: OrbScanResponse;
}

const SCAN_TTL_MS = 45 * 1000;
let scanCache: ScanCache | null = null;
let scanInflight: Promise<OrbScanResponse> | null = null;

export function clearOrbScanCache() {
  scanCache = null;
}

function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

function istDateOfUnix(sec: number): string {
  return new Date((sec + 19800) * 1000).toISOString().slice(0, 10);
}

function getLatestSessionBars(candles: Candle[]): { sessionDate: string; bars: Candle[] } {
  if (!candles.length) return { sessionDate: '', bars: [] };
  const lastDate = istDateOfUnix(candles[candles.length - 1].time);
  const bars = candles.filter((c) => istDateOfUnix(c.time) === lastDate);
  return { sessionDate: lastDate, bars };
}

export async function fetchSession5mBars(sym: string): Promise<Candle[]> {
  if (isActiveBrokerRealtime()) {
    const brokerBars = await fetchActiveBrokerIntradayCandles(sym, '5m');
    if (brokerBars && brokerBars.length >= 4) return brokerBars;
  }
  // Fallback to Yahoo 5m history (also keeps latest session visible after market close)
  const { candles } = await fetchCandles(sym, '5m');
  return candles;
}

export function evaluateOrbForStock(
  st: StockTick,
  rawCandles: Candle[],
  options?: { requireTodayIst?: string }
): OrbSignalItem | null {
  const { sessionDate, bars } = getLatestSessionBars(rawCandles);
  // During live market/pre-open, never fire ORB signals off yesterday's 5m session bars
  if (options?.requireTodayIst && sessionDate !== options.requireTodayIst) return null;
  // Need at least 4 five-minute bars (3 bars = first 15m ORB + at least 1 breakout bar after 09:30 IST)
  if (bars.length < 4) return null;

  const orbBars = bars.slice(0, 3);
  const orbHigh = Math.max(...orbBars.map((b) => b.high));
  const orbLow = Math.min(...orbBars.map((b) => b.low));
  if (!Number.isFinite(orbHigh) || !Number.isFinite(orbLow) || orbLow <= 0) return null;

  // Compute running session VWAP across all bars
  let cumPV = 0;
  let cumVol = 0;
  const vwapSeries: number[] = [];
  for (const b of bars) {
    const tp = (b.high + b.low + b.close) / 3;
    const vol = Math.max(0, b.volume);
    cumPV += tp * vol;
    cumVol += vol;
    vwapSeries.push(cumVol > 0 ? cumPV / cumVol : tp);
  }

  const vwap = vwapSeries[vwapSeries.length - 1];
  if (!Number.isFinite(vwap) || vwap <= 0) return null;

  const ltp = st.ltp || bars[bars.length - 1].close;
  const vwapDistPct = r2(((ltp - vwap) / vwap) * 100);

  // Detect fresh VWAP crossover within the last 3 five-minute bars
  let vwapCross: 'above' | 'below' | null = null;
  const checkStart = Math.max(1, bars.length - 3);
  for (let i = checkStart; i < bars.length; i++) {
    const prevDiff = bars[i - 1].close - vwapSeries[i - 1];
    const currDiff = bars[i].close - vwapSeries[i];
    if (prevDiff <= 0 && currDiff > 0 && ltp > vwap) vwapCross = 'above';
    else if (prevDiff >= 0 && currDiff < 0 && ltp < vwap) vwapCross = 'below';
  }

  // Compute Volume Spike Ratio: max volume of last 2 completed/active bars vs prior session average bar volume
  const vols = bars.map((b) => b.volume).filter((v) => v > 0);
  let volSpike = 1.0;
  if (vols.length >= 4) {
    const recentVol = Math.max(
      bars[bars.length - 1].volume,
      bars[bars.length - 2].volume
    );
    const baselineBars = vols.slice(0, Math.max(3, vols.length - 1));
    const sorted = [...baselineBars].sort((a, b) => a - b);
    const medianVol = sorted[Math.floor(sorted.length / 2)] || 0;
    if (medianVol > 0) {
      volSpike = r2(recentVol / medianVol);
    }
  }

  const aboveOrb = ltp > orbHigh * 1.0005;
  const belowOrb = ltp < orbLow * 0.9995;

  let signal: OrbSignalType | null = null;
  let side: AlertSide = 'BUY';
  let signalLabel = '';
  let orbBreakPct = 0;

  if (aboveOrb && ltp >= vwap) {
    signal = 'ORB_UP';
    side = 'BUY';
    orbBreakPct = r2(((ltp - orbHigh) / orbHigh) * 100);
    signalLabel = volSpike >= 1.8 ? '15m ORB Breakout + Heavy Vol' : '15m ORB Breakout + Above VWAP';
  } else if (belowOrb && ltp <= vwap) {
    signal = 'ORB_DOWN';
    side = 'SELL';
    orbBreakPct = r2(((ltp - orbLow) / orbLow) * 100);
    signalLabel = volSpike >= 1.8 ? '15m ORB Breakdown + Heavy Vol' : '15m ORB Breakdown + Below VWAP';
  } else if (vwapCross === 'above' && volSpike >= 1.4 && st.pct >= 0.3) {
    signal = 'VWAP_UP';
    side = 'BUY';
    orbBreakPct = r2(((ltp - orbHigh) / orbHigh) * 100);
    signalLabel = 'VWAP Bullish Reclaim';
  } else if (vwapCross === 'below' && volSpike >= 1.4 && st.pct <= -0.3) {
    signal = 'VWAP_DOWN';
    side = 'SELL';
    orbBreakPct = r2(((ltp - orbLow) / orbLow) * 100);
    signalLabel = 'VWAP Bearish Breakdown';
  } else if (volSpike >= 2.2 && Math.abs(st.fromOpen) >= 0.7) {
    signal = 'VOL_SPIKE';
    side = st.fromOpen >= 0 ? 'BUY' : 'SELL';
    orbBreakPct = side === 'BUY' ? r2(((ltp - orbHigh) / orbHigh) * 100) : r2(((ltp - orbLow) / orbLow) * 100);
    signalLabel = side === 'BUY' ? 'Buying Volume Surge' : 'Selling Volume Surge';
  }

  if (!signal) return null;

  const highConviction =
    (signal === 'ORB_UP' && volSpike >= 1.8 && vwapDistPct > 0.15) ||
    (signal === 'ORB_DOWN' && volSpike >= 1.8 && vwapDistPct < -0.15) ||
    ((signal === 'VWAP_UP' || signal === 'VWAP_DOWN') && volSpike >= 2.0) ||
    (signal === 'VOL_SPIKE' && volSpike >= 2.8);

  return {
    sym: st.sym,
    name: st.name,
    sector: st.sector,
    side,
    signal,
    signalLabel,
    highConviction,
    ltp: r2(ltp),
    pct: r2(st.pct),
    fromOpen: r2(st.fromOpen),
    orbHigh: r2(orbHigh),
    orbLow: r2(orbLow),
    orbBreakPct,
    vwap: r2(vwap),
    vwapDistPct,
    vwapCross,
    volSpike,
    volume: st.volume,
    sessionDate,
  };
}

export async function getOrbBreakoutScan(forceRefresh = false): Promise<OrbScanResponse> {
  if (!forceRefresh && scanCache && Date.now() - scanCache.ts < SCAN_TTL_MS) {
    return scanCache.data;
  }
  if (scanInflight) return scanInflight;

  scanInflight = (async () => {
    const sm = await getSmartMoneySnapshot();

    // Pick top 30 most active F&O movers (strongest upside, steepest downside, heaviest volume)
    const byUpside = [...sm.stocks].sort((a, b) => b.fromOpen - a.fromOpen).slice(0, 13);
    const byDownside = [...sm.stocks].sort((a, b) => a.fromOpen - b.fromOpen).slice(0, 13);
    const byVol = [...sm.stocks].sort((a, b) => b.volume - a.volume).slice(0, 6);

    const candMap = new Map<string, StockTick>();
    for (const s of [...byUpside, ...byDownside, ...byVol]) {
      candMap.set(s.sym, s);
    }
    const candidates = [...candMap.values()];

    const marketStatus = getMarketStatus();
    const todayIst = istDateOfUnix(Math.floor(Date.now() / 1000));
    const requireTodayIst = marketStatus === 'open' || marketStatus === 'pre-open' ? todayIst : undefined;

    const signals: OrbSignalItem[] = [];
    // Fetch 5m session bars in controlled batches of 8
    for (let i = 0; i < candidates.length; i += 8) {
      const batch = candidates.slice(i, i + 8);
      const settled = await Promise.allSettled(
        batch.map(async (st) => {
          const bars = await fetchSession5mBars(st.sym);
          return evaluateOrbForStock(st, bars, { requireTodayIst });
        })
      );
      for (const r of settled) {
        if (r.status === 'fulfilled' && r.value) {
          signals.push(r.value);
        }
      }
    }

    // Rank high-conviction volume breakouts first, then by volume spike & directional move
    signals.sort((a, b) => {
      if (a.highConviction !== b.highConviction) return a.highConviction ? -1 : 1;
      const scoreA = a.volSpike * 2 + Math.abs(a.pct);
      const scoreB = b.volSpike * 2 + Math.abs(b.pct);
      return scoreB - scoreA;
    });

    const data: OrbScanResponse = {
      updatedAt: new Date().toISOString(),
      marketStatus: getMarketStatus(),
      source: sm.source,
      scannedCount: candidates.length,
      counts: {
        orbUp: signals.filter((s) => s.signal === 'ORB_UP').length,
        orbDown: signals.filter((s) => s.signal === 'ORB_DOWN').length,
        vwapCross: signals.filter((s) => s.signal === 'VWAP_UP' || s.signal === 'VWAP_DOWN' || s.vwapCross !== null).length,
        volSpike: signals.filter((s) => s.volSpike >= 1.8).length,
      },
      signals,
    };

    scanCache = { ts: Date.now(), data };
    return data;
  })().finally(() => {
    scanInflight = null;
  });

  return scanInflight;
}
