import zlib from 'zlib';
import type { Candle } from '../src/types/market.ts';

export const UPSTOX_INDEX_KEYS: Record<string, string> = {
  NIFTY: 'NSE_INDEX|Nifty 50',
  BANKNIFTY: 'NSE_INDEX|Nifty Bank',
  FINNIFTY: 'NSE_INDEX|Nifty Fin Service',
  MIDCPNIFTY: 'NSE_INDEX|NIFTY MID SELECT',
  SENSEX: 'BSE_INDEX|SENSEX',
};

export interface UpstoxQuote {
  sym: string;
  ltp: number;
  prev: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  timestamp: number; // unix seconds
}

interface UpstoxRuntimeStatus {
  active: boolean;
  lastTickAt: string | null;
  lastError: string | null;
}

const status: UpstoxRuntimeStatus = {
  active: false,
  lastTickAt: null,
  lastError: null,
};

let instrumentMap: Map<string, string> | null = null;
let fnoLotSizeMap: Map<string, number> = new Map([
  ['NIFTY', 75],
  ['BANKNIFTY', 30],
  ['FINNIFTY', 65],
  ['MIDCPNIFTY', 120],
  ['SENSEX', 20],
]);
let instrumentMapTs = 0;
let instrumentInflight: Promise<Map<string, string>> | null = null;

export function getUpstoxToken(): string {
  return (process.env.UPSTOX_ACCESS_TOKEN || '').trim();
}

export function isUpstoxConfigured(): boolean {
  return getUpstoxToken().length > 0;
}

export function getUpstoxStatus() {
  return {
    configured: isUpstoxConfigured(),
    active: isUpstoxConfigured() && status.active,
    lastTickAt: status.lastTickAt,
    lastError: status.lastError,
  };
}

export async function getInstrumentMap(): Promise<Map<string, string>> {
  const TTL = 20 * 3600 * 1000;
  if (instrumentMap && Date.now() - instrumentMapTs < TTL) {
    return instrumentMap;
  }
  if (instrumentInflight) return instrumentInflight;

  instrumentInflight = (async () => {
    const map = new Map<string, string>(Object.entries(UPSTOX_INDEX_KEYS));
    const lotMap = new Map<string, number>([
      ['NIFTY', 75],
      ['BANKNIFTY', 30],
      ['FINNIFTY', 65],
      ['MIDCPNIFTY', 120],
      ['SENSEX', 20],
    ]);
    try {
      const res = await fetch('https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz', {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) throw new Error(`Instrument master HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const rows = JSON.parse(zlib.gunzipSync(buf).toString('utf8')) as Array<{
        segment?: string;
        instrument_type?: string;
        trading_symbol?: string;
        instrument_key?: string;
        underlying_symbol?: string;
        asset_symbol?: string;
        lot_size?: number;
      }>;
      for (const row of rows) {
        if (row.segment === 'NSE_EQ' && row.instrument_type === 'EQ' && row.trading_symbol && row.instrument_key) {
          map.set(row.trading_symbol.toUpperCase(), row.instrument_key);
        } else if (
          row.segment === 'NSE_FO' &&
          (row.instrument_type === 'CE' || row.instrument_type === 'PE')
        ) {
          const uSym = String(row.underlying_symbol || row.asset_symbol || '').trim().toUpperCase();
          const lot = Number(row.lot_size || 0);
          if (uSym && lot > 0 && !lotMap.has(uSym)) {
            lotMap.set(uSym, lot);
          }
        }
      }
      instrumentMap = map;
      fnoLotSizeMap = lotMap;
      instrumentMapTs = Date.now();
    } catch (err: any) {
      status.lastError = `Instrument master failed: ${err?.message || 'unknown error'}`;
      if (!instrumentMap) instrumentMap = map;
    } finally {
      instrumentInflight = null;
    }
    return instrumentMap;
  })();

  return instrumentInflight;
}

export async function getFnoLotSizeMap(): Promise<Map<string, number>> {
  await getInstrumentMap();
  return fnoLotSizeMap;
}

export async function resolveInstrumentKey(sym: string): Promise<string | null> {
  const upper = sym.toUpperCase();
  if (UPSTOX_INDEX_KEYS[upper]) return UPSTOX_INDEX_KEYS[upper];
  const map = await getInstrumentMap();
  return map.get(upper) || null;
}

export async function fetchUpstoxQuotes(symbols: string[]): Promise<Map<string, UpstoxQuote> | null> {
  const token = getUpstoxToken();
  if (!token) return null;

  const map = await getInstrumentMap();
  const keyToSym = new Map<string, string>();
  const keys: string[] = [];

  for (const rawSym of symbols) {
    const sym = rawSym.toUpperCase();
    const key = map.get(sym);
    if (key && !keyToSym.has(key)) {
      keyToSym.set(key, sym);
      keys.push(key);
    }
  }
  if (!keys.length) return null;

  const out = new Map<string, UpstoxQuote>();
  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
  };

  // Upstox v2 supports up to 500 instrument keys per request; batch in chunks of 250
  for (let i = 0; i < keys.length; i += 250) {
    const batch = keys.slice(i, i + 250);
    const url = `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${encodeURIComponent(batch.join(','))}`;
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
      if (!res.ok) {
        status.active = false;
        status.lastError = res.status === 401 ? 'Upstox token expired or invalid (HTTP 401)' : `Upstox quotes HTTP ${res.status}`;
        return null;
      }
      const json: any = await res.json();
      const data = json?.data;
      if (!data || typeof data !== 'object') continue;

      for (const q of Object.values<any>(data)) {
        const key = String(q?.instrument_token || '');
        const sym = keyToSym.get(key);
        if (!sym) continue;
        const ltp = Number(q.last_price ?? 0);
        if (!ltp) continue;
        const ohlc = q.ohlc || {};
        const netChange = q.net_change != null ? Number(q.net_change) : NaN;
        const rawPrev =
          Number.isFinite(netChange) && ltp - netChange > 0
            ? ltp - netChange
            : ohlc.close != null && Number(ohlc.close) > 0
              ? Number(ohlc.close)
              : ltp;
        const prev = Number.isFinite(rawPrev) && rawPrev > 0 ? rawPrev : ltp;
        const open = Number(ohlc.open || ltp);
        const high = Number(ohlc.high || ltp);
        const low = Number(ohlc.low || ltp);
        const volume = Number(q.volume ?? 0);
        const rawTs = Number(q.last_trade_time || q.timestamp || Date.now());
        const tsSec = rawTs > 1e12 ? Math.floor(rawTs / 1000) : Math.floor(rawTs);
        out.set(sym, { sym, ltp, prev, open, high, low, volume, timestamp: tsSec });
      }
    } catch (err: any) {
      status.active = false;
      status.lastError = `Upstox network error: ${err?.message || 'timeout'}`;
      return null;
    }
  }

  if (out.size > 0) {
    status.active = true;
    status.lastTickAt = new Date().toISOString();
    status.lastError = null;
    return out;
  }
  return null;
}

function resampleCandles(oneMin: Candle[], bucketMinutes: number): Candle[] {
  if (bucketMinutes <= 1 || !oneMin.length) return oneMin;
  const bucketSec = bucketMinutes * 60;
  // Align buckets to 09:15 IST (03:45 UTC => offset 13500s) so 15m/60m NSE candles match exchange bars
  const offset = 13500;
  const buckets = new Map<number, Candle>();

  for (const c of oneMin) {
    const bTime = Math.floor((c.time - offset) / bucketSec) * bucketSec + offset;
    const existing = buckets.get(bTime);
    if (!existing) {
      buckets.set(bTime, { ...c, time: bTime });
    } else {
      existing.high = Math.max(existing.high, c.high);
      existing.low = Math.min(existing.low, c.low);
      existing.close = c.close;
      existing.volume += c.volume;
    }
  }
  return [...buckets.values()].sort((a, b) => a.time - b.time);
}

export async function fetchUpstoxIntradayCandles(sym: string, tf: string): Promise<Candle[] | null> {
  const token = getUpstoxToken();
  if (!token) return null;
  if (!['1m', '5m', '15m', '60m'].includes(tf)) return null;

  const key = await resolveInstrumentKey(sym);
  if (!key) return null;

  const url = `https://api.upstox.com/v2/historical-candle/intraday/${encodeURIComponent(key)}/1minute`;
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      if (res.status === 401) {
        status.active = false;
        status.lastError = 'Upstox token expired or invalid (HTTP 401)';
      }
      return null;
    }
    const json: any = await res.json();
    const raw: any[] = json?.data?.candles || [];
    if (!raw.length) return [];

    const oneMin: Candle[] = [];
    for (let i = raw.length - 1; i >= 0; i--) {
      const row = raw[i];
      const tMs = Date.parse(String(row[0]));
      if (Number.isNaN(tMs)) continue;
      const o = Number(row[1]);
      const h = Number(row[2]);
      const l = Number(row[3]);
      const c = Number(row[4]);
      const v = Number(row[5] || 0);
      if (!Number.isFinite(c)) continue;
      oneMin.push({
        time: Math.floor(tMs / 1000),
        open: Math.round(o * 100) / 100,
        high: Math.round(h * 100) / 100,
        low: Math.round(l * 100) / 100,
        close: Math.round(c * 100) / 100,
        volume: Math.max(0, Math.round(v)),
      });
    }

    status.active = true;
    status.lastTickAt = new Date().toISOString();
    status.lastError = null;

    const mins = tf === '1m' ? 1 : tf === '5m' ? 5 : tf === '15m' ? 15 : 60;
    return resampleCandles(oneMin, mins);
  } catch {
    return null;
  }
}
