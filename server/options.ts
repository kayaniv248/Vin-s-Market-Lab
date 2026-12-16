import type {
  OptionBuildup,
  OptionChainResponse,
  OptionLegData,
  OptionStrikeRow,
  OptionUnderlyingItem,
} from '../src/types/market.ts';
import { getMarketStatus, getNifty500Directory } from './dataService.ts';
import { CORE_MAP } from './universe.ts';
import { getFnoLotSizeMap, getUpstoxToken, resolveInstrumentKey } from './upstox.ts';

interface ExpiryCacheEntry {
  expiries: string[];
  lotSize: number;
  ts: number;
}

interface ChainCacheEntry {
  data: OptionChainResponse;
  ts: number;
}

const expiryCache = new Map<string, ExpiryCacheEntry>();
const chainCache = new Map<string, ChainCacheEntry>();

const EXPIRY_TTL_MS = 15 * 60 * 1000;
const CHAIN_TTL_MS = 4000;

function todayIstDateStr(): string {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
  return ist.toISOString().slice(0, 10);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function classifyBuildup(priceChg: number, oiChg: number): OptionBuildup {
  if (Math.abs(oiChg) < 1 || Math.abs(priceChg) < 0.01) return 'Neutral';
  if (priceChg > 0 && oiChg > 0) return 'Long Buildup';
  if (priceChg < 0 && oiChg > 0) return 'Short Buildup';
  if (priceChg > 0 && oiChg < 0) return 'Short Covering';
  return 'Long Unwinding';
}

function parseLeg(raw: any): OptionLegData {
  const md = raw?.market_data || {};
  const gr = raw?.option_greeks || {};
  const ltp = Number(md.ltp ?? 0) || 0;
  const closePrice = Number(md.close_price ?? 0) || 0;
  const chg = closePrice > 0 ? round2(ltp - closePrice) : 0;
  const chgPct = closePrice > 0 ? round2(((ltp - closePrice) / closePrice) * 100) : 0;
  const oi = Math.max(0, Math.round(Number(md.oi ?? 0) || 0));
  const prevOi = Math.max(0, Math.round(Number(md.prev_oi ?? 0) || 0));
  const oiChg = oi - prevOi;
  const oiChgPct = prevOi > 0 ? round2((oiChg / prevOi) * 100) : 0;

  return {
    instrumentKey: String(raw?.instrument_key || ''),
    ltp: round2(ltp),
    closePrice: round2(closePrice),
    chg,
    chgPct,
    oi,
    prevOi,
    oiChg,
    oiChgPct,
    volume: Math.max(0, Math.round(Number(md.volume ?? 0) || 0)),
    bidPrice: round2(Number(md.bid_price ?? 0) || 0),
    askPrice: round2(Number(md.ask_price ?? 0) || 0),
    iv: round2(Number(gr.iv ?? 0) || 0),
    delta: Math.round((Number(gr.delta ?? 0) || 0) * 1000) / 1000,
    theta: round2(Number(gr.theta ?? 0) || 0),
    gamma: Math.round((Number(gr.gamma ?? 0) || 0) * 10000) / 10000,
    vega: round2(Number(gr.vega ?? 0) || 0),
    pop: round2(Number(gr.pop ?? 0) || 0),
    buildup: classifyBuildup(chg, oiChg),
  };
}

function computeMaxPain(rows: OptionStrikeRow[]): number | null {
  if (!rows.length) return null;
  let bestStrike = rows[0].strike;
  let minPayout = Number.POSITIVE_INFINITY;

  for (const cand of rows) {
    const k = cand.strike;
    let payout = 0;
    for (const r of rows) {
      if (k > r.strike && r.call.oi > 0) {
        payout += (k - r.strike) * r.call.oi;
      }
      if (k < r.strike && r.put.oi > 0) {
        payout += (r.strike - k) * r.put.oi;
      }
    }
    if (payout < minPayout) {
      minPayout = payout;
      bestStrike = k;
    }
  }
  return bestStrike;
}

export async function fetchOptionContractMeta(instrumentKey: string): Promise<{ expiries: string[]; lotSize: number }> {
  const cached = expiryCache.get(instrumentKey);
  if (cached && Date.now() - cached.ts < EXPIRY_TTL_MS) {
    return { expiries: cached.expiries, lotSize: cached.lotSize };
  }

  const token = getUpstoxToken();
  if (!token) {
    throw new Error('UPSTOX_ACCESS_TOKEN is not configured on the server.');
  }

  const url = `https://api.upstox.com/v2/option/contract?instrument_key=${encodeURIComponent(instrumentKey)}`;
  const res = await fetch(url, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
    signal: AbortSignal.timeout(12000),
  });

  if (!res.ok) {
    if (res.status === 401) {
      throw new Error('Upstox token expired or invalid (HTTP 401). Refresh UPSTOX_ACCESS_TOKEN in Settings → Secrets.');
    }
    throw new Error(`Upstox option contracts failed (HTTP ${res.status})`);
  }

  const json: any = await res.json();
  const list: any[] = Array.isArray(json?.data) ? json.data : [];
  const today = todayIstDateStr();
  const unique = new Set<string>();
  let lotSize = 0;
  for (const item of list) {
    const exp = String(item?.expiry || '').trim().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(exp) && exp >= today) {
      unique.add(exp);
      if (!lotSize) {
        const ls = Number(item?.lot_size || 0);
        if (ls > 0) lotSize = ls;
      }
    }
  }
  const expiries = [...unique].sort();
  if (!expiries.length) {
    throw new Error('No active NSE F&O option contracts found for this symbol.');
  }
  expiryCache.set(instrumentKey, { expiries, lotSize, ts: Date.now() });
  return { expiries, lotSize };
}

export async function getOptionChain(symInput: string, requestedExpiry?: string): Promise<OptionChainResponse> {
  const sym = symInput.trim().toUpperCase();
  const token = getUpstoxToken();
  if (!token) {
    throw new Error('Add UPSTOX_ACCESS_TOKEN in Settings → Secrets to load live Option Chain data.');
  }

  const instrumentKey = await resolveInstrumentKey(sym);
  if (!instrumentKey) {
    throw new Error(`Unknown NSE symbol "${sym}" for Option Chain.`);
  }

  const { expiries, lotSize: contractLotSize } = await fetchOptionContractMeta(instrumentKey);
  const expiry =
    requestedExpiry && expiries.includes(requestedExpiry) ? requestedExpiry : expiries[0];
  const fnoLots = await getFnoLotSizeMap();
  const lotSize = contractLotSize || fnoLots.get(sym) || 1;

  const cacheKey = `${instrumentKey}::${expiry}`;
  const cached = chainCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CHAIN_TTL_MS) {
    return cached.data;
  }

  const url = `https://api.upstox.com/v2/option/chain?instrument_key=${encodeURIComponent(instrumentKey)}&expiry_date=${encodeURIComponent(expiry)}`;
  const res = await fetch(url, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
    signal: AbortSignal.timeout(12000),
  });

  if (!res.ok) {
    if (res.status === 401) {
      throw new Error('Upstox token expired or invalid (HTTP 401). Refresh UPSTOX_ACCESS_TOKEN in Settings → Secrets.');
    }
    throw new Error(`Upstox option chain failed (HTTP ${res.status})`);
  }

  const json: any = await res.json();
  const rawRows: any[] = Array.isArray(json?.data) ? json.data : [];
  if (!rawRows.length) {
    throw new Error(`No option chain strikes returned for ${sym} (${expiry}).`);
  }

  let spot = 0;
  const parsed: OptionStrikeRow[] = [];

  for (const r of rawRows) {
    const strike = Number(r?.strike_price ?? 0);
    if (!Number.isFinite(strike) || strike <= 0) continue;
    const s = Number(r?.underlying_spot_price ?? 0);
    if (s > 0 && spot === 0) spot = round2(s);

    const call = parseLeg(r?.call_options);
    const put = parseLeg(r?.put_options);
    const pcr = call.oi > 0 ? round2(put.oi / call.oi) : null;

    parsed.push({
      strike,
      pcr,
      isAtm: false,
      call,
      put,
    });
  }

  parsed.sort((a, b) => a.strike - b.strike);

  // Determine ATM strike & strike step
  let atmIdx = 0;
  let minDiff = Number.POSITIVE_INFINITY;
  for (let i = 0; i < parsed.length; i++) {
    const d = Math.abs(parsed[i].strike - spot);
    if (d < minDiff) {
      minDiff = d;
      atmIdx = i;
    }
  }
  if (parsed[atmIdx]) parsed[atmIdx].isAtm = true;
  const atmStrike = parsed[atmIdx]?.strike || 0;

  let strikeStep = 50;
  if (parsed.length >= 2) {
    const diffs: number[] = [];
    for (let i = 1; i < parsed.length; i++) {
      const d = parsed[i].strike - parsed[i - 1].strike;
      if (d > 0) diffs.push(d);
    }
    if (diffs.length) strikeStep = Math.min(...diffs);
  }

  // Aggregate institutional OI, ΔOI, walls, and straddle
  let totalCallOi = 0;
  let totalPutOi = 0;
  let totalCallOiChg = 0;
  let totalPutOiChg = 0;

  let maxCallOiStrike: number | null = null;
  let maxCallOi = 0;
  let maxPutOiStrike: number | null = null;
  let maxPutOi = 0;

  let topCallAddStrike: number | null = null;
  let topCallAddOi = Number.NEGATIVE_INFINITY;
  let topPutAddStrike: number | null = null;
  let topPutAddOi = Number.NEGATIVE_INFINITY;

  for (const r of parsed) {
    totalCallOi += r.call.oi;
    totalPutOi += r.put.oi;
    totalCallOiChg += r.call.oiChg;
    totalPutOiChg += r.put.oiChg;

    if (r.call.oi > maxCallOi) {
      maxCallOi = r.call.oi;
      maxCallOiStrike = r.strike;
    }
    if (r.put.oi > maxPutOi) {
      maxPutOi = r.put.oi;
      maxPutOiStrike = r.strike;
    }
    if (r.call.oiChg > topCallAddOi) {
      topCallAddOi = r.call.oiChg;
      topCallAddStrike = r.strike;
    }
    if (r.put.oiChg > topPutAddOi) {
      topPutAddOi = r.put.oiChg;
      topPutAddStrike = r.strike;
    }
  }

  const pcrOi = totalCallOi > 0 ? round2(totalPutOi / totalCallOi) : null;
  const pcrOiChg =
    totalCallOiChg > 0 && totalPutOiChg > 0
      ? round2(totalPutOiChg / totalCallOiChg)
      : null;

  const maxPain = computeMaxPain(parsed);
  const atmRow = parsed[atmIdx];
  const atmStraddle =
    atmRow && (atmRow.call.ltp > 0 || atmRow.put.ltp > 0)
      ? round2(atmRow.call.ltp + atmRow.put.ltp)
      : null;

  const expectedLow = spot > 0 && atmStraddle != null ? round2(spot - atmStraddle) : null;
  const expectedHigh = spot > 0 && atmStraddle != null ? round2(spot + atmStraddle) : null;

  // Compute clear rule-based directional bias
  let score = 0;
  const reasons: string[] = [];

  if (pcrOi != null) {
    if (pcrOi >= 1.2) {
      score += 2;
      reasons.push(`Strong PCR ${pcrOi.toFixed(2)}`);
    } else if (pcrOi >= 1.05) {
      score += 1;
      reasons.push(`Positive PCR ${pcrOi.toFixed(2)}`);
    } else if (pcrOi <= 0.75) {
      score -= 2;
      reasons.push(`Weak PCR ${pcrOi.toFixed(2)}`);
    } else if (pcrOi <= 0.9) {
      score -= 1;
      reasons.push(`Soft PCR ${pcrOi.toFixed(2)}`);
    } else {
      reasons.push(`Balanced PCR ${pcrOi.toFixed(2)}`);
    }
  }

  const netOiDelta = totalPutOiChg - totalCallOiChg;
  if (netOiDelta > 0 && Math.abs(netOiDelta) >= Math.max(50000, (totalCallOi + totalPutOi) * 0.01)) {
    score += 1;
    reasons.push('Put writing exceeds Call writing');
  } else if (netOiDelta < 0 && Math.abs(netOiDelta) >= Math.max(50000, (totalCallOi + totalPutOi) * 0.01)) {
    score -= 1;
    reasons.push('Call writing exceeds Put writing');
  }

  let bias: OptionChainResponse['summary']['bias'] = 'Neutral';
  if (score >= 2) bias = 'Bullish';
  else if (score === 1) bias = 'Mildly Bullish';
  else if (score <= -2) bias = 'Bearish';
  else if (score === -1) bias = 'Mildly Bearish';

  const result: OptionChainResponse = {
    sym,
    instrumentKey,
    expiry,
    expiries,
    updatedAt: new Date().toISOString(),
    marketStatus: getMarketStatus(),
    spot,
    atmStrike,
    strikeStep,
    lotSize,
    summary: {
      totalCallOi,
      totalPutOi,
      totalCallOiChg,
      totalPutOiChg,
      pcrOi,
      pcrOiChg,
      maxPain,
      maxCallOiStrike,
      maxCallOi,
      maxPutOiStrike,
      maxPutOi,
      topCallAddStrike: topCallAddOi > 0 ? topCallAddStrike : null,
      topCallAddOi: topCallAddOi > 0 ? topCallAddOi : 0,
      topPutAddStrike: topPutAddOi > 0 ? topPutAddStrike : null,
      topPutAddOi: topPutAddOi > 0 ? topPutAddOi : 0,
      atmStraddle,
      expectedLow,
      expectedHigh,
      bias,
      biasReason: reasons.join(' · ') || 'Call and Put writers balanced near ATM',
    },
    rows: parsed,
  };

  chainCache.set(cacheKey, { data: result, ts: Date.now() });
  return result;
}

const INDEX_UNDERLYINGS: OptionUnderlyingItem[] = [
  { sym: 'NIFTY', name: 'Nifty 50 Index', type: 'index', lotSize: 75 },
  { sym: 'BANKNIFTY', name: 'Nifty Bank Index', type: 'index', lotSize: 30 },
  { sym: 'FINNIFTY', name: 'Nifty Financial Services', type: 'index', lotSize: 65 },
  { sym: 'MIDCPNIFTY', name: 'Nifty Midcap Select', type: 'index', lotSize: 120 },
  { sym: 'SENSEX', name: 'BSE Sensex Index', type: 'index', lotSize: 20 },
];

const POPULAR_FNO_STOCKS = [
  'RELIANCE',
  'HDFCBANK',
  'SBIN',
  'ICICIBANK',
  'TCS',
  'INFY',
  'HAL',
  'BAJFINANCE',
  'TATAMOTORS',
  'LT',
  'AXISBANK',
  'BHARTIARTL',
];

export async function searchOptionUnderlyings(query: string): Promise<OptionUnderlyingItem[]> {
  const term = query.trim().toUpperCase();
  const [lotMap, dir] = await Promise.all([getFnoLotSizeMap(), getNifty500Directory()]);

  const indexSet = new Set(INDEX_UNDERLYINGS.map((x) => x.sym));

  if (!term) {
    const popular: OptionUnderlyingItem[] = [];
    for (const sym of POPULAR_FNO_STOCKS) {
      const lot = lotMap.get(sym);
      if (!lot) continue;
      popular.push({
        sym,
        name: dir.get(sym)?.name || CORE_MAP[sym]?.name || sym,
        type: 'stock',
        sector: CORE_MAP[sym]?.sector || dir.get(sym)?.industry,
        lotSize: lot,
      });
    }
    return popular;
  }

  const out: OptionUnderlyingItem[] = [];
  for (const idx of INDEX_UNDERLYINGS) {
    if (idx.sym.includes(term) || idx.name.toUpperCase().includes(term)) {
      out.push({ ...idx, lotSize: lotMap.get(idx.sym) || idx.lotSize });
    }
  }

  // Exact prefix matches first, then substring matches across all NSE F&O optionable stocks
  const prefixMatches: OptionUnderlyingItem[] = [];
  const otherMatches: OptionUnderlyingItem[] = [];

  for (const [sym, lot] of lotMap.entries()) {
    if (indexSet.has(sym)) continue;
    const name = dir.get(sym)?.name || CORE_MAP[sym]?.name || sym;
    const sector = CORE_MAP[sym]?.sector || dir.get(sym)?.industry;
    if (sym.startsWith(term)) {
      prefixMatches.push({ sym, name, type: 'stock', sector, lotSize: lot });
    } else if (sym.includes(term) || name.toUpperCase().includes(term)) {
      otherMatches.push({ sym, name, type: 'stock', sector, lotSize: lot });
    }
  }

  prefixMatches.sort((a, b) => a.sym.localeCompare(b.sym));
  otherMatches.sort((a, b) => a.sym.localeCompare(b.sym));

  return [...out, ...prefixMatches, ...otherMatches].slice(0, 16);
}

