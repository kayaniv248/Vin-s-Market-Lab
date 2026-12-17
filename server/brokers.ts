import type { BrokerId, BrokerTestResult, Candle } from '../src/types/market.ts';
import {
  BROKER_DEFINITIONS,
  getAppSettings,
  isBrokerConfigured,
  resolveEffectiveBroker,
} from './settings.ts';
import {
  fetchUpstoxIntradayCandles,
  fetchUpstoxQuotes,
  getUpstoxStatus,
  getUpstoxToken,
} from './upstox.ts';

export interface UnifiedQuote {
  sym: string;
  ltp: number;
  prev: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  timestamp: number;
}

interface BrokerRuntime {
  active: boolean;
  lastTickAt: string | null;
  lastError: string | null;
}

const runtime: Record<Exclude<BrokerId, 'upstox'>, BrokerRuntime> = {
  zerodha: { active: false, lastTickAt: null, lastError: null },
  dhan: { active: false, lastTickAt: null, lastError: null },
  angelone: { active: false, lastTickAt: null, lastError: null },
  fyers: { active: false, lastTickAt: null, lastError: null },
  yahoo: { active: true, lastTickAt: null, lastError: null },
};

const ZERODHA_INDEX_MAP: Record<string, string> = {
  NIFTY: 'NSE:NIFTY 50',
  BANKNIFTY: 'NSE:NIFTY BANK',
  FINNIFTY: 'NSE:NIFTY FIN SERVICE',
  MIDCPNIFTY: 'NSE:NIFTY MID SELECT',
  SENSEX: 'BSE:SENSEX',
};

const FYERS_INDEX_MAP: Record<string, string> = {
  NIFTY: 'NSE:NIFTY50-INDEX',
  BANKNIFTY: 'NSE:NIFTYBANK-INDEX',
  FINNIFTY: 'NSE:FINNIFTY-INDEX',
  MIDCPNIFTY: 'NSE:MIDCPNIFTY-INDEX',
  SENSEX: 'BSE:SENSEX-INDEX',
};

const DHAN_INDEX_MAP: Record<string, string> = {
  NIFTY: '13',
  BANKNIFTY: '25',
  FINNIFTY: '27',
  MIDCPNIFTY: '442',
  SENSEX: '51',
};

const ANGEL_INDEX_MAP: Record<string, { exchange: 'NSE' | 'BSE'; token: string }> = {
  NIFTY: { exchange: 'NSE', token: '99926000' },
  BANKNIFTY: { exchange: 'NSE', token: '99926009' },
  FINNIFTY: { exchange: 'NSE', token: '99926037' },
  MIDCPNIFTY: { exchange: 'NSE', token: '99926074' },
  SENSEX: { exchange: 'BSE', token: '99919000' },
};

// Lazy Scrip Master Caches for Dhan & Angel One
let dhanEqMap: Map<string, string> | null = null;
let dhanEqTs = 0;
let dhanInflight: Promise<Map<string, string>> | null = null;

let angelEqMap: Map<string, string> | null = null;
let angelEqTs = 0;
let angelInflight: Promise<Map<string, string>> | null = null;

function markSuccess(id: Exclude<BrokerId, 'upstox'>) {
  runtime[id].active = true;
  runtime[id].lastTickAt = new Date().toISOString();
  runtime[id].lastError = null;
}

function markError(id: Exclude<BrokerId, 'upstox'>, message: string) {
  runtime[id].active = false;
  runtime[id].lastError = message;
}

export function getAllBrokerRuntimeStatus(): Record<BrokerId, BrokerRuntime> {
  const up = getUpstoxStatus();
  return {
    upstox: {
      active: up.active,
      lastTickAt: up.lastTickAt,
      lastError: up.lastError,
    },
    zerodha: { ...runtime.zerodha },
    dhan: { ...runtime.dhan },
    angelone: { ...runtime.angelone },
    fyers: { ...runtime.fyers },
    yahoo: { ...runtime.yahoo },
  };
}

// ---------- Zerodha Kite Connect v3 ----------
async function fetchZerodhaQuotes(symbols: string[]): Promise<Map<string, UnifiedQuote> | null> {
  const apiKey = (process.env.ZERODHA_API_KEY || '').trim();
  const accessToken = (process.env.ZERODHA_ACCESS_TOKEN || '').trim();
  if (!apiKey || !accessToken) return null;

  const keyToSym = new Map<string, string>();
  const instruments: string[] = [];
  for (const raw of symbols) {
    const sym = raw.toUpperCase();
    const kiteKey = ZERODHA_INDEX_MAP[sym] || `NSE:${sym}`;
    if (!keyToSym.has(kiteKey)) {
      keyToSym.set(kiteKey, sym);
      instruments.push(kiteKey);
    }
  }
  if (!instruments.length) return null;

  const out = new Map<string, UnifiedQuote>();
  const headers = {
    'X-Kite-Version': '3',
    Authorization: `token ${apiKey}:${accessToken}`,
  };

  for (let i = 0; i < instruments.length; i += 200) {
    const batch = instruments.slice(i, i + 200);
    const qs = batch.map((k) => `i=${encodeURIComponent(k)}`).join('&');
    try {
      const res = await fetch(`https://api.kite.trade/quote?${qs}`, {
        headers,
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        markError(
          'zerodha',
          res.status === 403 || res.status === 401
            ? 'Zerodha token expired or invalid (HTTP 403). Update ZERODHA_ACCESS_TOKEN.'
            : `Zerodha Kite HTTP ${res.status}`
        );
        return null;
      }
      const json: any = await res.json();
      const data = json?.data;
      if (!data || typeof data !== 'object') continue;
      for (const [kiteKey, q] of Object.entries<any>(data)) {
        const sym = keyToSym.get(kiteKey);
        if (!sym) continue;
        const ltp = Number(q?.last_price ?? 0);
        if (!ltp) continue;
        const ohlc = q?.ohlc || {};
        const prev = Number(ohlc.close || ltp);
        const open = Number(ohlc.open || ltp);
        const high = Number(ohlc.high || ltp);
        const low = Number(ohlc.low || ltp);
        const volume = Number(q?.volume ?? 0);
        const rawTs = q?.timestamp ? Date.parse(String(q.timestamp)) : Date.now();
        out.set(sym, {
          sym,
          ltp,
          prev,
          open,
          high,
          low,
          volume,
          timestamp: Number.isNaN(rawTs) ? Math.floor(Date.now() / 1000) : Math.floor(rawTs / 1000),
        });
      }
    } catch (err: any) {
      markError('zerodha', `Zerodha network error: ${err?.message || 'timeout'}`);
      return null;
    }
  }

  if (out.size > 0) {
    markSuccess('zerodha');
    return out;
  }
  return null;
}

// ---------- DhanHQ v2 ----------
async function getDhanEqMap(): Promise<Map<string, string>> {
  const TTL = 20 * 3600 * 1000;
  if (dhanEqMap && Date.now() - dhanEqTs < TTL) return dhanEqMap;
  if (dhanInflight) return dhanInflight;

  dhanInflight = (async () => {
    const map = new Map<string, string>();
    try {
      const res = await fetch('https://images.dhan.co/api-data/api-scrip-master.csv', {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`Dhan master HTTP ${res.status}`);
      const text = await res.text();
      const lines = text.split(/\r?\n/);
      const header = (lines[0] || '').split(',').map((h) => h.trim());
      const idxExch = header.indexOf('SEM_EXM_EXCH_ID');
      const idxSeg = header.indexOf('SEM_SEGMENT');
      const idxSecId = header.indexOf('SEM_SMST_SECURITY_ID');
      const idxSym = header.indexOf('SEM_TRADING_SYMBOL');
      const idxInst = header.indexOf('SEM_INSTRUMENT_NAME');

      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(',');
        if (cols.length < 6) continue;
        const exch = idxExch >= 0 ? cols[idxExch]?.trim() : '';
        const seg = idxSeg >= 0 ? cols[idxSeg]?.trim() : '';
        const inst = idxInst >= 0 ? cols[idxInst]?.trim() : '';
        const secId = idxSecId >= 0 ? cols[idxSecId]?.trim() : '';
        const sym = idxSym >= 0 ? cols[idxSym]?.trim().toUpperCase() : '';
        if (exch === 'NSE' && seg === 'E' && inst === 'EQUITY' && secId && sym) {
          map.set(sym, secId);
        }
      }
      dhanEqMap = map;
      dhanEqTs = Date.now();
    } catch (err: any) {
      markError('dhan', `Dhan instrument master error: ${err?.message || 'load failed'}`);
      if (!dhanEqMap) dhanEqMap = map;
    } finally {
      dhanInflight = null;
    }
    return dhanEqMap;
  })();

  return dhanInflight;
}

async function fetchDhanQuotes(symbols: string[]): Promise<Map<string, UnifiedQuote> | null> {
  const clientId = (process.env.DHAN_CLIENT_ID || '').trim();
  const accessToken = (process.env.DHAN_ACCESS_TOKEN || '').trim();
  if (!clientId || !accessToken) return null;

  const eqMap = await getDhanEqMap();
  const idxIds: number[] = [];
  const nseEqIds: number[] = [];
  const idToSym = new Map<string, string>();

  for (const raw of symbols) {
    const sym = raw.toUpperCase();
    if (DHAN_INDEX_MAP[sym]) {
      const idNum = Number(DHAN_INDEX_MAP[sym]);
      idxIds.push(idNum);
      idToSym.set(`IDX_I:${idNum}`, sym);
    } else {
      const idStr = eqMap.get(sym);
      if (idStr) {
        const idNum = Number(idStr);
        if (Number.isFinite(idNum) && idNum > 0) {
          nseEqIds.push(idNum);
          idToSym.set(`NSE_EQ:${idNum}`, sym);
        }
      }
    }
  }

  if (!idxIds.length && !nseEqIds.length) return null;

  const payload: Record<string, number[]> = {};
  if (idxIds.length) payload.IDX_I = idxIds.slice(0, 100);
  if (nseEqIds.length) payload.NSE_EQ = nseEqIds.slice(0, 500);

  try {
    const res = await fetch('https://api.dhan.co/v2/marketfeed/quote', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'access-token': accessToken,
        'client-id': clientId,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      markError(
        'dhan',
        res.status === 401
          ? 'Dhan token expired or invalid (HTTP 401). Update DHAN_ACCESS_TOKEN.'
          : `Dhan MarketFeed HTTP ${res.status}`
      );
      return null;
    }

    const json: any = await res.json();
    const data = json?.data || {};
    const out = new Map<string, UnifiedQuote>();
    const nowSec = Math.floor(Date.now() / 1000);

    for (const segment of ['IDX_I', 'NSE_EQ']) {
      const segData = data[segment];
      if (!segData || typeof segData !== 'object') continue;
      for (const [secId, q] of Object.entries<any>(segData)) {
        const sym = idToSym.get(`${segment}:${secId}`);
        if (!sym) continue;
        const ltp = Number(q?.last_price ?? 0);
        if (!ltp) continue;
        const ohlc = q?.ohlc || {};
        const prev = Number(ohlc.close || ltp);
        const open = Number(ohlc.open || ltp);
        const high = Number(ohlc.high || ltp);
        const low = Number(ohlc.low || ltp);
        const volume = Number(q?.volume ?? 0);
        out.set(sym, { sym, ltp, prev, open, high, low, volume, timestamp: nowSec });
      }
    }

    if (out.size > 0) {
      markSuccess('dhan');
      return out;
    }
    return null;
  } catch (err: any) {
    markError('dhan', `Dhan network error: ${err?.message || 'timeout'}`);
    return null;
  }
}

// ---------- Angel One SmartAPI ----------
async function getAngelEqMap(): Promise<Map<string, string>> {
  const TTL = 20 * 3600 * 1000;
  if (angelEqMap && Date.now() - angelEqTs < TTL) return angelEqMap;
  if (angelInflight) return angelInflight;

  angelInflight = (async () => {
    const map = new Map<string, string>();
    try {
      const res = await fetch('https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json', {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) throw new Error(`Angel scrip master HTTP ${res.status}`);
      const rows = (await res.json()) as Array<{
        token?: string;
        symbol?: string;
        exch_seg?: string;
      }>;
      for (const row of rows) {
        if (row.exch_seg === 'NSE' && row.symbol?.endsWith('-EQ') && row.token) {
          const clean = row.symbol.slice(0, -3).toUpperCase();
          map.set(clean, row.token);
        }
      }
      angelEqMap = map;
      angelEqTs = Date.now();
    } catch (err: any) {
      markError('angelone', `Angel One scrip master failed: ${err?.message || 'unknown'}`);
      if (!angelEqMap) angelEqMap = map;
    } finally {
      angelInflight = null;
    }
    return angelEqMap;
  })();

  return angelInflight;
}

async function fetchAngelQuotes(symbols: string[]): Promise<Map<string, UnifiedQuote> | null> {
  const apiKey = (process.env.ANGEL_API_KEY || '').trim();
  const jwt = (process.env.ANGEL_JWT_TOKEN || '').trim();
  if (!apiKey || !jwt) return null;

  const eqMap = await getAngelEqMap();
  const nseTokens: string[] = [];
  const bseTokens: string[] = [];
  const tokenToSym = new Map<string, string>();

  for (const raw of symbols) {
    const sym = raw.toUpperCase();
    const idx = ANGEL_INDEX_MAP[sym];
    if (idx) {
      if (idx.exchange === 'NSE') nseTokens.push(idx.token);
      else bseTokens.push(idx.token);
      tokenToSym.set(idx.token, sym);
    } else {
      const tok = eqMap.get(sym);
      if (tok) {
        nseTokens.push(tok);
        tokenToSym.set(tok, sym);
      }
    }
  }

  if (!nseTokens.length && !bseTokens.length) return null;

  const exchangeTokens: Record<string, string[]> = {};
  if (nseTokens.length) exchangeTokens.NSE = nseTokens.slice(0, 50);
  if (bseTokens.length) exchangeTokens.BSE = bseTokens.slice(0, 50);

  try {
    const res = await fetch('https://apiconnect.angelone.in/rest/secure/angelbroking/market/v1/quote/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${jwt}`,
        'X-PrivateKey': apiKey,
        'X-UserType': 'USER',
        'X-SourceID': 'WEB',
        'X-ClientLocalIP': '127.0.0.1',
        'X-ClientPublicIP': '127.0.0.1',
        'X-MACAddress': '00:00:00:00:00:00',
      },
      body: JSON.stringify({ mode: 'FULL', exchangeTokens }),
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      markError(
        'angelone',
        res.status === 401
          ? 'Angel One JWT expired or invalid (HTTP 401). Update ANGEL_JWT_TOKEN.'
          : `Angel One SmartAPI HTTP ${res.status}`
      );
      return null;
    }

    const json: any = await res.json();
    if (!json?.status) {
      markError('angelone', String(json?.message || 'Angel One quote rejected'));
      return null;
    }

    const fetched: any[] = json?.data?.fetched || [];
    const out = new Map<string, UnifiedQuote>();
    const nowSec = Math.floor(Date.now() / 1000);

    for (const q of fetched) {
      const sym = tokenToSym.get(String(q?.symbolToken || ''));
      if (!sym) continue;
      const ltp = Number(q?.ltp ?? 0);
      if (!ltp) continue;
      const prev = Number(q?.close || ltp);
      const open = Number(q?.open || ltp);
      const high = Number(q?.high || ltp);
      const low = Number(q?.low || ltp);
      const volume = Number(q?.tradeVolume ?? 0);
      out.set(sym, { sym, ltp, prev, open, high, low, volume, timestamp: nowSec });
    }

    if (out.size > 0) {
      markSuccess('angelone');
      return out;
    }
    return null;
  } catch (err: any) {
    markError('angelone', `Angel One network error: ${err?.message || 'timeout'}`);
    return null;
  }
}

// ---------- Fyers API v3 ----------
async function fetchFyersQuotes(symbols: string[]): Promise<Map<string, UnifiedQuote> | null> {
  const appId = (process.env.FYERS_APP_ID || '').trim();
  const accessToken = (process.env.FYERS_ACCESS_TOKEN || '').trim();
  if (!appId || !accessToken) return null;

  const keyToSym = new Map<string, string>();
  const fyersSyms: string[] = [];
  for (const raw of symbols) {
    const sym = raw.toUpperCase();
    const fKey = FYERS_INDEX_MAP[sym] || `NSE:${sym}-EQ`;
    if (!keyToSym.has(fKey)) {
      keyToSym.set(fKey, sym);
      fyersSyms.push(fKey);
    }
  }
  if (!fyersSyms.length) return null;

  const out = new Map<string, UnifiedQuote>();
  const headers = {
    Authorization: `${appId}:${accessToken}`,
  };

  for (let i = 0; i < fyersSyms.length; i += 50) {
    const batch = fyersSyms.slice(i, i + 50);
    const url = `https://api-t1.fyers.in/data/quotes?symbols=${encodeURIComponent(batch.join(','))}`;
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
      if (!res.ok) {
        markError(
          'fyers',
          res.status === 401
            ? 'Fyers token expired or invalid (HTTP 401). Update FYERS_ACCESS_TOKEN.'
            : `Fyers API HTTP ${res.status}`
        );
        return null;
      }
      const json: any = await res.json();
      if (json?.s !== 'ok' || !Array.isArray(json?.d)) {
        markError('fyers', String(json?.message || 'Fyers quote response invalid'));
        return null;
      }
      for (const item of json.d) {
        const fKey = String(item?.n || '');
        const sym = keyToSym.get(fKey);
        const v = item?.v || {};
        const ltp = Number(v.lp ?? 0);
        if (!sym || !ltp) continue;
        const prev = Number(v.prev_close_price || ltp);
        const open = Number(v.open_price || ltp);
        const high = Number(v.high_price || ltp);
        const low = Number(v.low_price || ltp);
        const volume = Number(v.volume ?? 0);
        const ts = Number(v.tt || Math.floor(Date.now() / 1000));
        out.set(sym, { sym, ltp, prev, open, high, low, volume, timestamp: ts });
      }
    } catch (err: any) {
      markError('fyers', `Fyers network error: ${err?.message || 'timeout'}`);
      return null;
    }
  }

  if (out.size > 0) {
    markSuccess('fyers');
    return out;
  }
  return null;
}

// ---------- Unified Active Broker Interface ----------
export async function fetchQuotesForBroker(
  broker: BrokerId,
  symbols: string[]
): Promise<Map<string, UnifiedQuote> | null> {
  switch (broker) {
    case 'upstox':
      return fetchUpstoxQuotes(symbols);
    case 'zerodha':
      return fetchZerodhaQuotes(symbols);
    case 'dhan':
      return fetchDhanQuotes(symbols);
    case 'angelone':
      return fetchAngelQuotes(symbols);
    case 'fyers':
      return fetchFyersQuotes(symbols);
    case 'yahoo':
    default:
      return null;
  }
}

export async function fetchActiveBrokerQuotes(
  symbols: string[]
): Promise<{ source: BrokerId; quotes: Map<string, UnifiedQuote> | null }> {
  const settings = getAppSettings();
  const effective = resolveEffectiveBroker();

  if (effective === 'yahoo') {
    runtime.yahoo.active = true;
    runtime.yahoo.lastTickAt = new Date().toISOString();
    return { source: 'yahoo', quotes: null };
  }

  const quotes = await fetchQuotesForBroker(effective, symbols);
  if (quotes && quotes.size > 0) {
    return { source: effective, quotes };
  }

  if (settings.fallbackToYahoo) {
    return { source: 'yahoo', quotes: null };
  }
  return { source: effective, quotes: null };
}

export async function fetchActiveBrokerIntradayCandles(
  sym: string,
  tf: string
): Promise<Candle[] | null> {
  const effective = resolveEffectiveBroker();
  if (effective === 'upstox') {
    return fetchUpstoxIntradayCandles(sym, tf);
  }
  return null;
}

export function isActiveBrokerRealtime(): boolean {
  const effective = resolveEffectiveBroker();
  return effective !== 'yahoo' && isBrokerConfigured(effective);
}

export async function testBrokerConnection(brokerId: BrokerId): Promise<BrokerTestResult> {
  const start = Date.now();
  const checkedAt = new Date().toISOString();
  const brokerName = BROKER_DEFINITIONS[brokerId].name;
  const configured = isBrokerConfigured(brokerId);

  if (brokerId === 'yahoo') {
    try {
      const res = await fetch(
        'https://query1.finance.yahoo.com/v8/finance/chart/%5ENSEI?interval=5m&range=1d',
        { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) }
      );
      const latencyMs = Date.now() - start;
      if (!res.ok) {
        return {
          broker: 'yahoo',
          brokerName,
          ok: false,
          configured: true,
          sampleSym: 'NIFTY',
          sampleLtp: null,
          latencyMs,
          message: `Yahoo Finance returned HTTP ${res.status}`,
          checkedAt,
        };
      }
      const json: any = await res.json();
      const ltp = Number(json?.chart?.result?.[0]?.meta?.regularMarketPrice ?? 0) || null;
      markSuccess('yahoo');
      return {
        broker: 'yahoo',
        brokerName,
        ok: ltp !== null,
        configured: true,
        sampleSym: 'NIFTY',
        sampleLtp: ltp,
        latencyMs,
        message: ltp
          ? `Connected to Yahoo public feed (NIFTY ₹${ltp.toLocaleString('en-IN')}).`
          : 'Yahoo public endpoint responded without a price.',
        checkedAt,
      };
    } catch (err: any) {
      return {
        broker: 'yahoo',
        brokerName,
        ok: false,
        configured: true,
        sampleSym: 'NIFTY',
        sampleLtp: null,
        latencyMs: Date.now() - start,
        message: err?.message || 'Yahoo public request failed',
        checkedAt,
      };
    }
  }

  if (!configured) {
    const missing = BROKER_DEFINITIONS[brokerId].envSpec
      .filter((s) => s.required && !(process.env[s.envKey] || '').trim())
      .map((s) => s.envKey)
      .join(', ');
    return {
      broker: brokerId,
      brokerName,
      ok: false,
      configured: false,
      sampleSym: 'NIFTY',
      sampleLtp: null,
      latencyMs: Date.now() - start,
      message: `Missing server secret(s): ${missing}. Add them in AI Studio Settings → Secrets (or .env).`,
      checkedAt,
    };
  }

  if (brokerId === 'upstox') {
    const token = getUpstoxToken();
    try {
      const res = await fetch(
        'https://api.upstox.com/v2/market-quote/ltp?instrument_key=NSE_INDEX%7CNifty%2050',
        {
          headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(8000),
        }
      );
      const latencyMs = Date.now() - start;
      if (!res.ok) {
        const msg =
          res.status === 401
            ? 'Upstox token expired or invalid (HTTP 401). Refresh UPSTOX_ACCESS_TOKEN.'
            : `Upstox returned HTTP ${res.status}.`;
        return {
          broker: 'upstox',
          brokerName,
          ok: false,
          configured: true,
          sampleSym: 'NIFTY',
          sampleLtp: null,
          latencyMs,
          message: msg,
          checkedAt,
        };
      }
      const json: any = await res.json();
      const firstVal = Object.values<any>(json?.data || {})[0];
      const ltp = Number(firstVal?.last_price ?? 0) || null;
      return {
        broker: 'upstox',
        brokerName,
        ok: true,
        configured: true,
        sampleSym: 'NIFTY',
        sampleLtp: ltp,
        latencyMs,
        message: ltp
          ? `Upstox authenticated · NIFTY ₹${ltp.toLocaleString('en-IN')} (${latencyMs}ms).`
          : `Upstox authenticated (${latencyMs}ms).`,
        checkedAt,
      };
    } catch (err: any) {
      return {
        broker: 'upstox',
        brokerName,
        ok: false,
        configured: true,
        sampleSym: 'NIFTY',
        sampleLtp: null,
        latencyMs: Date.now() - start,
        message: `Upstox connection failed: ${err?.message || 'timeout'}`,
        checkedAt,
      };
    }
  }

  // Test Zerodha, Dhan, Angel One, or Fyers via real NIFTY + RELIANCE quote probe
  const qMap = await fetchQuotesForBroker(brokerId, ['NIFTY', 'RELIANCE']);
  const latencyMs = Date.now() - start;
  const nifty = qMap?.get('NIFTY');
  const rel = qMap?.get('RELIANCE');
  const sampleSym = nifty ? 'NIFTY' : rel ? 'RELIANCE' : 'NIFTY';
  const sampleLtp = nifty?.ltp ?? rel?.ltp ?? null;

  if (qMap && sampleLtp) {
    return {
      broker: brokerId,
      brokerName,
      ok: true,
      configured: true,
      sampleSym,
      sampleLtp,
      latencyMs,
      message: `${brokerName} connected · ${sampleSym} ₹${sampleLtp.toLocaleString('en-IN')} (${latencyMs}ms).`,
      checkedAt,
    };
  }

  const rtErr = runtime[brokerId]?.lastError;
  return {
    broker: brokerId,
    brokerName,
    ok: false,
    configured: true,
    sampleSym,
    sampleLtp: null,
    latencyMs,
    message: rtErr || `${brokerName} did not return quotes. Check token validity in Settings → Secrets.`,
    checkedAt,
  };
}
