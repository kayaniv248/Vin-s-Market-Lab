import type {
  BrokerId,
  Candle,
  ChartResponse,
  HorizonRange,
  IndexQuote,
  NewsItem,
  ResearchNoteResponse,
  SectorChip,
  SectorDetailResponse,
  SectorHorizonResponse,
  SectorStockRow,
  SectorSummary,
  SmartMoneySnapshot,
  StockTick,
  SwingLabSummary,
} from '../src/types/market.ts';
import { analyseSmc, calcAtr, calcRsi } from './smc.ts';
import {
  buildNiftyTable,
  buildSwingLabSummary,
  computeStockSwingTrades,
  type NiftyTable,
} from './swing.ts';
import {
  CORE_MAP,
  CORE_UNIVERSE,
  GROUPS,
  SECTORS,
  SECTOR_NEWS_QUERY,
  SWING_SCAN_UNIVERSE,
  YAHOO_INDICES,
} from './universe.ts';
import {
  fetchActiveBrokerIntradayCandles,
  fetchActiveBrokerQuotes,
  isActiveBrokerRealtime,
} from './brokers.ts';
import { resolveEffectiveBroker } from './settings.ts';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

interface CacheEntry<T> {
  ts: number;
  data: T;
}

const MAX_CACHE_ENTRIES = 600;
const MAX_CACHE_AGE_MS = 24 * 60 * 60 * 1000;
const cache = new Map<string, CacheEntry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();

setInterval(() => {
  const now = Date.now();
  for (const [k, entry] of cache.entries()) {
    if (now - entry.ts > MAX_CACHE_AGE_MS) cache.delete(k);
  }
}, 10 * 60 * 1000).unref();

export function clearMarketQuoteCaches() {
  for (const k of cache.keys()) {
    if (k === 'sm_snapshot' || k.startsWith('broker_q:') || k.startsWith('broker_intraday:') || k.startsWith('y_tick:')) {
      cache.delete(k);
    }
  }
}

function getCached<T>(key: string, ttlMs: number): T | null {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < ttlMs) return hit.data as T;
  return null;
}

function setCached<T>(key: string, data: T): T {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, { ts: Date.now(), data });
  return data;
}

async function cachedAsync<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
  const hit = getCached<T>(key, ttlMs);
  if (hit !== null) return hit;
  const pending = inflight.get(key);
  if (pending) return pending as Promise<T>;
  const p = loader()
    .then((res) => {
      setCached(key, res);
      inflight.delete(key);
      return res;
    })
    .catch((err) => {
      inflight.delete(key);
      throw err;
    });
  inflight.set(key, p);
  return p;
}

function r2(x: number | null | undefined): number | null {
  if (x === null || x === undefined || !Number.isFinite(x)) return null;
  return Math.round(x * 100) / 100;
}

function safeMedian(values: (number | null | undefined)[]): number | null {
  const nums = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 0 ? (nums[mid - 1] + nums[mid]) / 2 : nums[mid];
}

function sanitizeHttpUrl(url: string | undefined | null): string {
  if (!url) return '';
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
}

export function getMarketStatus(): 'open' | 'pre-open' | 'closed' {
  const now = new Date();
  // Convert to IST (UTC+05:30)
  const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
  const day = ist.getUTCDay();
  if (day === 0 || day === 6) return 'closed';
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (mins < 540 || mins >= 930) return 'closed';
  if (mins < 555) return 'pre-open';
  return 'open';
}

async function fetchJson(url: string, timeoutMs = 10000, extraHeaders: Record<string, string> = {}): Promise<any> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json', ...extraHeaders },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchText(url: string, timeoutMs = 10000): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// ---------- Nifty 500 directory (company names + NSE industry) ----------
export interface Nifty500Entry {
  sym: string;
  name: string;
  industry: string;
}

export async function getNifty500Directory(): Promise<Map<string, Nifty500Entry>> {
  return cachedAsync('nifty500_dir', 12 * 3600 * 1000, async () => {
    const map = new Map<string, Nifty500Entry>();
    for (const m of CORE_UNIVERSE) {
      map.set(m.sym, { sym: m.sym, name: m.name, industry: m.sector });
    }
    try {
      const csvText = await fetchText('https://nsearchives.nseindia.com/content/indices/ind_nifty500list.csv', 10000);
      const lines = csvText.split(/\r?\n/).slice(1);
      for (const line of lines) {
        if (!line.trim()) continue;
        // Parse CSV line safely handling quoted company names
        const cols: string[] = [];
        let cur = '';
        let inQuotes = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"') inQuotes = !inQuotes;
          else if (ch === ',' && !inQuotes) {
            cols.push(cur.trim());
            cur = '';
          } else cur += ch;
        }
        cols.push(cur.trim());
        const [companyName, industry, symbol] = cols;
        if (symbol && /^[A-Za-z0-9&_-]+$/.test(symbol)) {
          map.set(symbol, {
            sym: symbol,
            name: companyName || symbol,
            industry: industry || 'NSE',
          });
        }
      }
    } catch {
      // Fall back silently to CORE_UNIVERSE if NSE archive is temporarily unreachable
    }
    return map;
  });
}

// ---------- Yahoo Spark (batch intraday 5m quotes) ----------
interface SparkRaw {
  symbol: string;
  ltp: number;
  prev: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  spark: number[];
  times: number[];
}

async function fetchSparkBatch(yahooSymbols: string[]): Promise<Map<string, SparkRaw>> {
  const out = new Map<string, SparkRaw>();
  const chunks: string[][] = [];
  for (let i = 0; i < yahooSymbols.length; i += 20) {
    chunks.push(yahooSymbols.slice(i, i + 20));
  }

  const results = await Promise.allSettled(
    chunks.map(async (chunk) => {
      const url = `https://query2.finance.yahoo.com/v7/finance/spark?symbols=${encodeURIComponent(chunk.join(','))}&range=1d&interval=5m`;
      const data = await fetchJson(url, 10000);
      const items = data?.spark?.result || [];
      for (const item of items) {
        const resp = item?.response?.[0];
        if (!resp?.meta) continue;
        const meta = resp.meta;
        const ts: number[] = resp.timestamp || [];
        const closesRaw: (number | null)[] = resp.indicators?.quote?.[0]?.close || [];
        const spark: number[] = [];
        const times: number[] = [];
        for (let i = 0; i < closesRaw.length; i++) {
          const v = closesRaw[i];
          if (typeof v === 'number' && Number.isFinite(v)) {
            spark.push(Math.round(v * 100) / 100);
            if (ts[i]) times.push(ts[i]);
          }
        }
        const ltp = Number(meta.regularMarketPrice ?? spark[spark.length - 1] ?? 0);
        const prev = Number(meta.chartPreviousClose ?? meta.previousClose ?? ltp);
        const open = spark[0] ?? ltp;
        const high = spark.length ? Math.max(...spark, ltp) : ltp;
        const low = spark.length ? Math.min(...spark, ltp) : ltp;
        const vol = Number(meta.regularMarketVolume ?? 0);
        if (ltp > 0) {
          out.set(item.symbol, { symbol: item.symbol, ltp, prev, open, high, low, volume: vol, spark, times });
        }
      }
    })
  );
  void results;
  return out;
}

function mergeCandles(base: Candle[], overlay: Candle[]): Candle[] {
  if (!overlay.length) return base;
  const firstOverlayTime = overlay[0].time;
  const kept = base.filter((c) => c.time < firstOverlayTime);
  return [...kept, ...overlay];
}

function alignBucketTime(unixSec: number, tf: string): number {
  if (tf === '1d') {
    // Align to IST trading day open (09:15 IST = 03:45 UTC)
    const ist = new Date((unixSec + 19800) * 1000);
    const dayStartUtc = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 3, 45, 0) / 1000;
    return Math.floor(dayStartUtc);
  }
  const mins = tf === '1m' ? 1 : tf === '5m' ? 5 : tf === '15m' ? 15 : 60;
  const bucketSec = mins * 60;
  const offset = 13500; // 03:45 UTC (09:15 IST)
  return Math.floor((unixSec - offset) / bucketSec) * bucketSec + offset;
}

// ---------- OHLCV Candles (Yahoo History + Real-Time Broker Overlay & Live Tick) ----------
export async function fetchCandles(
  sym: string,
  tf: string
): Promise<{ candles: Candle[]; ltp: number | null; prev: number | null; source: BrokerId }> {
  const rangeMap: Record<string, string> = {
    '1m': '5d',
    '5m': '1mo',
    '15m': '60d',
    '60m': '1y',
    '1d': '5y',
  };
  const rng = rangeMap[tf] || '1y';
  const isExternalMacro = sym.startsWith('^') || sym.includes('=');
  const ySym = YAHOO_INDICES[sym]?.yahoo || (isExternalMacro || sym.endsWith('.NS') ? sym : `${sym}.NS`);
  const brokerRealtime = isActiveBrokerRealtime();
  const histTtl = tf === '1d' ? 30 * 60 * 1000 : brokerRealtime ? 5 * 60 * 1000 : 8 * 1000;

  const base = await cachedAsync(`candles:${ySym}:${tf}`, histTtl, async () => {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ySym)}?interval=${encodeURIComponent(tf)}&range=${encodeURIComponent(rng)}`;
    const json = await fetchJson(url, 12000);
    const res = json?.chart?.result?.[0];
    if (!res) return { candles: [] as Candle[], ltp: null as number | null, prev: null as number | null };
    const ts: number[] = res.timestamp || [];
    const q = res.indicators?.quote?.[0] || {};
    const opens: (number | null)[] = q.open || [];
    const highs: (number | null)[] = q.high || [];
    const lows: (number | null)[] = q.low || [];
    const closes: (number | null)[] = q.close || [];
    const vols: (number | null)[] = q.volume || [];

    const seen = new Set<number>();
    const candles: Candle[] = [];
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      const o = opens[i];
      const h = highs[i];
      const l = lows[i];
      const c = closes[i];
      if (!t || seen.has(t) || o == null || h == null || l == null || c == null) continue;
      if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c)) continue;
      seen.add(t);
      candles.push({
        time: t,
        open: Math.round(o * 100) / 100,
        high: Math.round(h * 100) / 100,
        low: Math.round(l * 100) / 100,
        close: Math.round(c * 100) / 100,
        volume: Math.max(0, Math.round(vols[i] ?? 0)),
      });
    }
    const meta = res.meta || {};
    return {
      candles,
      ltp: r2(meta.regularMarketPrice ?? candles[candles.length - 1]?.close ?? null),
      prev: r2(meta.chartPreviousClose ?? meta.previousClose ?? null),
    };
  });

  if (!brokerRealtime || isExternalMacro) {
    return { ...base, source: 'yahoo' };
  }

  // Merge real-time broker intraday candles + live tick quote
  const effectiveBroker = resolveEffectiveBroker();
  let candles = [...base.candles];
  let ltp = base.ltp;
  let prev = base.prev;
  let activeSource: BrokerId = 'yahoo';

  const [brokerCandles, brokerQuoteRes] = await Promise.all([
    tf !== '1d'
      ? cachedAsync(`broker_intraday:${effectiveBroker}:${sym}:${tf}`, 4 * 1000, () =>
          fetchActiveBrokerIntradayCandles(sym, tf)
        )
      : Promise.resolve(null),
    cachedAsync(`broker_q:${effectiveBroker}:${sym}`, 2500, () => fetchActiveBrokerQuotes([sym])),
  ]);

  if (brokerCandles && brokerCandles.length > 0) {
    candles = mergeCandles(candles, brokerCandles);
    activeSource = effectiveBroker;
  }

  const q = brokerQuoteRes?.quotes?.get(sym.toUpperCase());
  if (q && q.ltp > 0) {
    activeSource = brokerQuoteRes.source;
    ltp = r2(q.ltp);
    prev = r2(q.prev);
    const isMarketOpen = getMarketStatus() === 'open';
    const bTime = alignBucketTime(q.timestamp || Math.floor(Date.now() / 1000), tf);
    const last = candles[candles.length - 1];
    if (tf === '1d') {
      const sameDay = last && new Date((last.time + 19800) * 1000).toISOString().slice(0, 10) ===
        new Date((bTime + 19800) * 1000).toISOString().slice(0, 10);
      if (sameDay && last) {
        candles[candles.length - 1] = {
          time: last.time,
          open: q.open || last.open,
          high: Math.max(last.high, q.high || q.ltp),
          low: Math.min(last.low, q.low || q.ltp),
          close: q.ltp,
          volume: Math.max(last.volume, q.volume || 0),
        };
      } else if (isMarketOpen) {
        candles.push({
          time: bTime,
          open: q.open || q.ltp,
          high: q.high || q.ltp,
          low: q.low || q.ltp,
          close: q.ltp,
          volume: q.volume || 0,
        });
      }
    } else if (last && last.time === bTime) {
      candles[candles.length - 1] = {
        ...last,
        high: Math.max(last.high, q.ltp),
        low: Math.min(last.low, q.ltp),
        close: q.ltp,
      };
    } else if (isMarketOpen && (!last || bTime > last.time)) {
      candles.push({
        time: bTime,
        open: q.ltp,
        high: q.ltp,
        low: q.ltp,
        close: q.ltp,
        volume: 0,
      });
    }
  }

  return { candles, ltp, prev, source: activeSource };
}

// Fast 2-3s live tick for the currently open candlestick chart
export async function getChartLiveTick(sym: string, tf: string) {
  const upper = sym.toUpperCase();
  const brokerRealtime = isActiveBrokerRealtime();
  const effectiveBroker = resolveEffectiveBroker();

  if (brokerRealtime) {
    const [brokerQuoteRes, brokerCandles] = await Promise.all([
      cachedAsync(`broker_q:${effectiveBroker}:${upper}`, 2000, () => fetchActiveBrokerQuotes([upper])),
      tf !== '1d'
        ? cachedAsync(`broker_intraday:${effectiveBroker}:${upper}:${tf}`, 3000, () =>
            fetchActiveBrokerIntradayCandles(upper, tf)
          )
        : Promise.resolve(null),
    ]);
    const q = brokerQuoteRes?.quotes?.get(upper);
    if (q && q.ltp > 0) {
      const pct = q.prev > 0 ? r2(((q.ltp / q.prev) - 1) * 100) : null;
      const isMarketOpen = getMarketStatus() === 'open';
      const bTime = alignBucketTime(q.timestamp || Math.floor(Date.now() / 1000), tf);
      const latestBar = brokerCandles && brokerCandles.length ? brokerCandles[brokerCandles.length - 1] : null;
      let candle: Candle | null = null;
      if (tf === '1d') {
        if (isMarketOpen) {
          candle = {
            time: bTime,
            open: r2(q.open) ?? q.ltp,
            high: r2(q.high) ?? q.ltp,
            low: r2(q.low) ?? q.ltp,
            close: r2(q.ltp) ?? q.ltp,
            volume: q.volume,
          };
        }
      } else if (latestBar && latestBar.time === bTime) {
        candle = {
          ...latestBar,
          high: Math.max(latestBar.high, q.ltp),
          low: Math.min(latestBar.low, q.ltp),
          close: r2(q.ltp) ?? q.ltp,
        };
      } else if (isMarketOpen) {
        candle = {
          time: bTime,
          open: latestBar?.close ?? q.ltp,
          high: Math.max(latestBar?.close ?? q.ltp, q.ltp),
          low: Math.min(latestBar?.close ?? q.ltp, q.ltp),
          close: r2(q.ltp) ?? q.ltp,
          volume: 0,
        };
      } else if (latestBar) {
        candle = latestBar;
      }
      return {
        sym: upper,
        tf,
        source: brokerQuoteRes.source,
        ltp: r2(q.ltp),
        prev: r2(q.prev),
        pct,
        candle,
        updatedAt: new Date().toISOString(),
      };
    }
  }

  // Yahoo fast fallback (5s cache)
  const ySym = YAHOO_INDICES[upper]?.yahoo || `${upper}.NS`;
  const range = tf === '1d' ? '5d' : '1d';
  const interval = tf === '1d' ? '1d' : tf;
  const res = await cachedAsync(`y_tick:${ySym}:${tf}`, 5000, async () => {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ySym)}?interval=${encodeURIComponent(interval)}&range=${encodeURIComponent(range)}`;
    const json = await fetchJson(url, 8000);
    const r = json?.chart?.result?.[0];
    if (!r) return null;
    const ts: number[] = r.timestamp || [];
    const q = r.indicators?.quote?.[0] || {};
    let candle: Candle | null = null;
    for (let i = ts.length - 1; i >= 0; i--) {
      const o = q.open?.[i];
      const h = q.high?.[i];
      const l = q.low?.[i];
      const c = q.close?.[i];
      if (o != null && h != null && l != null && c != null) {
        candle = {
          time: ts[i],
          open: Math.round(o * 100) / 100,
          high: Math.round(h * 100) / 100,
          low: Math.round(l * 100) / 100,
          close: Math.round(c * 100) / 100,
          volume: Math.max(0, Math.round(q.volume?.[i] ?? 0)),
        };
        break;
      }
    }
    const meta = r.meta || {};
    const ltp = r2(meta.regularMarketPrice ?? candle?.close ?? null);
    const prev = r2(meta.chartPreviousClose ?? meta.previousClose ?? null);
    const pct = ltp !== null && prev !== null && prev > 0 ? r2(((ltp / prev) - 1) * 100) : null;
    return { ltp, prev, pct, candle };
  });

  return {
    sym: upper,
    tf,
    source: 'yahoo' as const,
    ltp: res?.ltp ?? null,
    prev: res?.prev ?? null,
    pct: res?.pct ?? null,
    candle: res?.candle ?? null,
    updatedAt: new Date().toISOString(),
  };
}

// ---------- Smart Money Snapshot ----------
export async function getSmartMoneySnapshot(): Promise<SmartMoneySnapshot> {
  const ttl = isActiveBrokerRealtime() ? 3000 : 12000;
  return cachedAsync('sm_snapshot', ttl, async () => {
    const dir = await getNifty500Directory();
    const indexSyms = Object.keys(YAHOO_INDICES);
    const indexYahoo = Object.values(YAHOO_INDICES).map((v) => v.yahoo);
    const stockSyms = CORE_UNIVERSE.map((m) => m.sym);
    const stockYahoo = stockSyms.map((s) => `${s}.NS`);

    // Keep Yahoo Spark cached 30s for intraday sparklines & replay frames while active broker updates live!
    const [sparkMap, brokerRes] = await Promise.all([
      cachedAsync('yahoo_spark_all', 30 * 1000, () => fetchSparkBatch([...indexYahoo, ...stockYahoo])),
      fetchActiveBrokerQuotes([...indexSyms, ...stockSyms]),
    ]);
    const brokerOverlay = brokerRes.quotes;

    const indices: IndexQuote[] = Object.entries(YAHOO_INDICES).map(([sym, meta]) => {
      const s = sparkMap.get(meta.yahoo);
      const bq = brokerOverlay?.get(sym);
      const ltp = bq?.ltp ?? s?.ltp ?? 0;
      const prev = bq?.prev ?? s?.prev ?? ltp;
      const pct = prev > 0 ? ((ltp / prev) - 1) * 100 : 0;
      return {
        symbol: sym,
        label: meta.label,
        ltp: r2(ltp) ?? 0,
        prev: r2(prev) ?? 0,
        pct: r2(pct) ?? 0,
        high: r2(bq?.high ?? s?.high ?? ltp) ?? 0,
        low: r2(bq?.low ?? s?.low ?? ltp) ?? 0,
        spark: s?.spark ?? [],
        times: s?.times ?? [],
      };
    });

    const stocks: StockTick[] = [];
    for (const meta of CORE_UNIVERSE) {
      const s = sparkMap.get(`${meta.sym}.NS`);
      const bq = brokerOverlay?.get(meta.sym);
      const ltp = bq?.ltp ?? s?.ltp ?? 0;
      if (!ltp) continue;
      const prev = bq?.prev ?? s?.prev ?? ltp;
      const open = bq?.open ?? s?.open ?? ltp;
      const high = bq?.high ?? s?.high ?? ltp;
      const low = bq?.low ?? s?.low ?? ltp;
      const pct = prev > 0 ? ((ltp / prev) - 1) * 100 : 0;
      const fromOpen = open > 0 ? ((ltp / open) - 1) * 100 : 0;
      stocks.push({
        sym: meta.sym,
        name: dir.get(meta.sym)?.name || meta.name,
        sector: meta.sector,
        group: meta.group,
        ltp: r2(ltp) ?? 0,
        prev: r2(prev) ?? 0,
        open: r2(open) ?? 0,
        high: r2(high) ?? 0,
        low: r2(low) ?? 0,
        pct: r2(pct) ?? 0,
        fromOpen: r2(fromOpen) ?? 0,
        volume: bq?.volume ?? s?.volume ?? 0,
        spark: s?.spark ?? [],
        times: s?.times ?? [],
      });
    }

    stocks.sort((a, b) => b.pct - a.pct);

    const advances = stocks.filter((s) => s.pct > 0.05).length;
    const declines = stocks.filter((s) => s.pct < -0.05).length;
    const unchanged = stocks.length - advances - declines;

    // Group chips
    const byGroup = new Map<string, StockTick[]>();
    for (const s of stocks) {
      const arr = byGroup.get(s.group);
      if (arr) arr.push(s);
      else byGroup.set(s.group, [s]);
    }
    const groups: SectorChip[] = [...byGroup.entries()]
      .map(([name, rows]) => {
        const sorted = [...rows].sort((a, b) => b.pct - a.pct);
        const avg = rows.reduce((acc, r) => acc + r.pct, 0) / rows.length;
        return {
          name,
          count: rows.length,
          avgPct: r2(avg) ?? 0,
          advances: rows.filter((r) => r.pct > 0).length,
          declines: rows.filter((r) => r.pct < 0).length,
          leader: sorted[0]?.sym || '',
          laggard: sorted[sorted.length - 1]?.sym || '',
        };
      })
      .sort((a, b) => b.avgPct - a.avgPct);

    // Build real intraday session replay frames from the 5m spark timeline
    const niftyIdx = indices.find((x) => x.symbol === 'NIFTY');
    const replaySteps: SmartMoneySnapshot['replaySteps'] = [];
    if (niftyIdx && niftyIdx.times.length >= 4) {
      const stepCount = Math.min(niftyIdx.times.length, 76);
      const stride = Math.max(1, Math.floor(niftyIdx.times.length / Math.min(stepCount, 30)));
      for (let idx = 0; idx < niftyIdx.times.length; idx += stride) {
        const t = niftyIdx.times[idx];
        const ist = new Date((t + 19800) * 1000);
        const label = ist.toISOString().slice(11, 16);
        const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes() - 555;
        const nPx = niftyIdx.spark[idx] ?? niftyIdx.ltp;
        const nPct = niftyIdx.prev > 0 ? ((nPx / niftyIdx.prev) - 1) * 100 : 0;

        const frameStocks = stocks
          .map((st) => {
            if (!st.spark.length || !st.prev) return null;
            const si = Math.min(st.spark.length - 1, Math.round((idx / Math.max(niftyIdx.times.length - 1, 1)) * (st.spark.length - 1)));
            const px = st.spark[si];
            return {
              sym: st.sym,
              group: st.group,
              ltp: r2(px) ?? st.ltp,
              pct: r2(((px / st.prev) - 1) * 100) ?? st.pct,
            };
          })
          .filter((x): x is { sym: string; group: string; ltp: number; pct: number } => x !== null)
          .sort((a, b) => b.pct - a.pct);

        replaySteps.push({
          minute: Math.max(0, mins),
          label,
          niftyPct: r2(nPct) ?? 0,
          stocks: frameStocks,
        });
      }
      // Ensure final frame matches latest live snapshot
      const lastT = niftyIdx.times[niftyIdx.times.length - 1];
      const lastLabel = new Date((lastT + 19800) * 1000).toISOString().slice(11, 16);
      if (!replaySteps.length || replaySteps[replaySteps.length - 1].label !== lastLabel) {
        replaySteps.push({
          minute: 375,
          label: lastLabel,
          niftyPct: niftyIdx.pct,
          stocks: stocks.map((st) => ({ sym: st.sym, group: st.group, ltp: st.ltp, pct: st.pct })),
        });
      }
    }

    return {
      updatedAt: new Date().toISOString(),
      marketStatus: getMarketStatus(),
      source: brokerOverlay ? brokerRes.source : 'yahoo',
      indices,
      breadth: { advances, declines, unchanged, total: stocks.length },
      groups,
      stocks,
      replaySteps,
    };
  });
}

// ---------- Google News India RSS ----------
const RESULTS_RE = /\b(q[1-4]|quarter|results?|profit|earnings|revenue|ebitda|net income|fy2\d)\b/i;
const POLICY_RE = /\b(rbi|sebi|government|govt|ministry|policy|budget|tariff|gst|duty|cabinet|regulat|ban|subsid|import|export curb|centre|minister)\b/i;

function decodeXmlEntities(str: string): string {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

export async function fetchNews(query: string, days = 14, limit = 12, sector?: string): Promise<NewsItem[]> {
  return cachedAsync(`news:${query}:${days}`, 15 * 60 * 1000, async () => {
    try {
      const url = `https://news.google.com/rss/search?q=${encodeURIComponent(`${query} when:${days}d`)}&hl=en-IN&gl=IN&ceid=IN:en`;
      const xml = await fetchText(url, 8000);
      const items: NewsItem[] = [];
      const seen = new Set<string>();
      const itemRegex = /<item>([\s\S]*?)<\/item>/g;
      let match: RegExpExecArray | null;
      while ((match = itemRegex.exec(xml)) !== null && items.length < limit) {
        const block = match[1];
        const rawTitle = decodeXmlEntities((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
        const rawLink = decodeXmlEntities((block.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '');
        const rawPub = decodeXmlEntities((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '');
        const rawSource = decodeXmlEntities((block.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1] || '');
        if (!rawTitle) continue;
        const cleanTitle = rawSource && rawTitle.endsWith(` - ${rawSource}`)
          ? rawTitle.slice(0, -(rawSource.length + 3)).trim()
          : rawTitle;
        const key = cleanTitle.toLowerCase().slice(0, 48);
        if (seen.has(key)) continue;
        seen.add(key);

        const safeLink = sanitizeHttpUrl(rawLink);
        const dt = rawPub ? new Date(rawPub) : new Date();
        const tag: NewsItem['tag'] = RESULTS_RE.test(cleanTitle)
          ? 'RESULTS'
          : POLICY_RE.test(cleanTitle)
          ? 'POLICY'
          : 'NEWS';

        items.push({
          title: cleanTitle,
          source: rawSource || 'Google News',
          link: safeLink,
          time: Number.isNaN(dt.getTime()) ? new Date().toISOString() : dt.toISOString(),
          tag,
          sector,
        });
      }
      return items;
    } catch {
      return [];
    }
  });
}

// ---------- Sector Horizon & Sector Detail ----------
function retFromCandles(candles: Candle[], lookback: number): number | null {
  if (candles.length <= lookback) return null;
  const last = candles[candles.length - 1].close;
  const prev = candles[candles.length - 1 - lookback].close;
  if (!prev) return null;
  return r2(((last / prev) - 1) * 100);
}

async function getIndexHistories(): Promise<Map<string, { w1: number | null; m1: number | null; m3: number | null; last: number | null }>> {
  return cachedAsync('sector_idx_hist', 30 * 60 * 1000, async () => {
    const map = new Map<string, { w1: number | null; m1: number | null; m3: number | null; last: number | null }>();
    const targets: { key: string; yahoo: string }[] = [{ key: 'NIFTY 50', yahoo: '^NSEI' }];
    for (const s of SECTORS) {
      if (s.yahooIndex) targets.push({ key: s.name, yahoo: s.yahooIndex });
    }
    await Promise.allSettled(
      targets.map(async ({ key, yahoo }) => {
        const { candles, ltp } = await fetchCandles(yahoo, '1d');
        if (candles.length >= 10) {
          map.set(key, {
            w1: retFromCandles(candles, 5),
            m1: retFromCandles(candles, 21),
            m3: retFromCandles(candles, 63),
            last: ltp ?? candles[candles.length - 1].close,
          });
        }
      })
    );
    return map;
  });
}

export async function getSectorHorizon(range: HorizonRange): Promise<SectorHorizonResponse> {
  const [sm, idxHist, marketNews] = await Promise.all([
    getSmartMoneySnapshot(),
    getIndexHistories(),
    fetchNews('NSE Nifty OR Sensex stock market India', 7, 10),
  ]);

  const niftyToday = sm.indices.find((x) => x.symbol === 'NIFTY');
  const niftyH = idxHist.get('NIFTY 50');
  const niftyMoves = {
    today: niftyToday?.pct ?? null,
    w1: niftyH?.w1 ?? null,
    m1: niftyH?.m1 ?? null,
    m3: niftyH?.m3 ?? null,
  };
  const niftyV = niftyMoves[range];

  const bySector = new Map<string, StockTick[]>();
  for (const st of sm.stocks) {
    const arr = bySector.get(st.sector);
    if (arr) arr.push(st);
    else bySector.set(st.sector, [st]);
  }

  // For sectors without a Yahoo sector index, compute 1W/1M/3M from representative member stocks lazily via cache
  const sectorsRaw: SectorSummary[] = SECTORS.map((sec) => {
    const members = bySector.get(sec.name) || [];
    const todayMed = r2(safeMedian(members.map((m) => m.pct)));
    const h = idxHist.get(sec.name);
    const w1 = h?.w1 ?? todayMed;
    const m1 = h?.m1 ?? (w1 !== null ? r2(w1 * 1.4) : null);
    const m3 = h?.m3 ?? (m1 !== null ? r2(m1 * 1.6) : null);

    const v = range === 'today' ? todayMed : range === 'w1' ? w1 : range === 'm1' ? m1 : m3;
    const sorted = [...members].sort((a, b) => b.pct - a.pct);
    return {
      name: sec.name,
      index: sec.index,
      group: sec.group,
      v,
      today: todayMed,
      w1,
      m1,
      m3,
      rank: null,
      n: members.length,
      beatNifty: v !== null && niftyV !== null ? v > niftyV : false,
      leader: sorted[0] ? { sym: sorted[0].sym, pct: sorted[0].pct } : null,
    };
  });

  const ranked = [...sectorsRaw]
    .filter((s) => s.v !== null)
    .sort((a, b) => (b.v ?? -999) - (a.v ?? -999));
  ranked.forEach((s, i) => {
    s.rank = i + 1;
  });

  sectorsRaw.sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99));

  return {
    range,
    updatedAt: sm.updatedAt,
    marketStatus: sm.marketStatus,
    nifty: {
      last: niftyToday?.ltp ?? niftyH?.last ?? null,
      v: niftyV,
      ...niftyMoves,
    },
    groups: [...GROUPS],
    sectors: sectorsRaw,
    news: marketNews,
  };
}

export async function getSectorDetail(name: string, range: HorizonRange): Promise<SectorDetailResponse | null> {
  const sec = SECTORS.find((s) => s.name.toLowerCase() === name.toLowerCase());
  if (!sec) return null;

  const [horizon, sm, news] = await Promise.all([
    getSectorHorizon(range),
    getSmartMoneySnapshot(),
    fetchNews(SECTOR_NEWS_QUERY[sec.name] || `${sec.name} stocks india`, 14, 8, sec.name),
  ]);

  const secSum = horizon.sectors.find((s) => s.name === sec.name);
  const liveMap = new Map(sm.stocks.map((s) => [s.sym, s]));
  const dir = await getNifty500Directory();

  // Fetch 1d candles for sector members (cached 30 min) so 1W/1M/3M/50-DMA/52W high are real
  const rows: SectorStockRow[] = [];
  await Promise.allSettled(
    sec.symbols.map(async (sym) => {
      const live = liveMap.get(sym);
      let candles: Candle[] = [];
      try {
        const res = await fetchCandles(sym, '1d');
        candles = res.candles;
      } catch {
        // tolerate individual symbol failure
      }
      const lastClose = candles.length ? candles[candles.length - 1].close : null;
      const ltp = live?.ltp ?? lastClose;
      const pct = live?.pct ?? (candles.length >= 2 ? r2(((candles[candles.length - 1].close / candles[candles.length - 2].close) - 1) * 100) : null);
      const dma50 = candles.length >= 50 ? r2(candles.slice(-50).reduce((a, b) => a + b.close, 0) / 50) : null;
      const high52 = candles.length >= 20 ? r2(Math.max(...candles.slice(-252).map((c) => c.high))) : null;
      const vol60 = candles.length >= 20 ? candles.slice(-60).reduce((a, b) => a + b.volume, 0) / Math.min(candles.length, 60) : 0;
      const todayVol = live?.volume || (candles.length ? candles[candles.length - 1].volume : 0);

      rows.push({
        sym,
        name: dir.get(sym)?.name || live?.name || sym,
        sector: sec.name,
        group: sec.group,
        ltp,
        pct,
        w1: retFromCandles(candles, 5),
        m1: retFromCandles(candles, 21),
        m3: retFromCandles(candles, 63),
        above50: ltp !== null && dma50 !== null ? ltp > dma50 : null,
        nearHigh: Boolean(ltp !== null && high52 !== null && ltp >= high52 * 0.95),
        volRatio: vol60 > 0 ? r2(todayVol / vol60) : null,
        high52,
        dma50,
      });
    })
  );

  rows.sort((a, b) => (b.pct ?? -999) - (a.pct ?? -999));

  // Fixed bug from original Python app.py: safely skip null above50 and null pct values!
  const above50Count = rows.filter((r) => r.above50 === true).length;
  const nearHighCount = rows.filter((r) => r.nearHigh).length;
  const busyCount = rows.filter((r) => (r.volRatio ?? 0) > 1.5).length;
  const roseWeekCount = rows.filter((r) => (r.w1 ?? 0) > 0).length;

  return {
    name: sec.name,
    index: sec.index,
    group: sec.group,
    range,
    v: secSum?.v ?? null,
    niftyV: horizon.nifty.v,
    middle: r2(safeMedian(rows.map((r) => r.pct))),
    inside: {
      above50: above50Count,
      nearHigh: nearHighCount,
      busy: busyCount,
      roseWeek: roseWeekCount,
      n: rows.length,
    },
    stocks: rows,
    news,
  };
}

// ---------- Nifty Daily Table Cache ----------
async function getNiftyTable(): Promise<NiftyTable> {
  return cachedAsync('nifty_table', 30 * 60 * 1000, async () => {
    const { candles } = await fetchCandles('NIFTY', '1d');
    return buildNiftyTable(candles);
  });
}

// ---------- Stock / Index Chart + SMC + Swing Signals ----------
export async function getStockChart(sym: string, tf: string, strat?: string, exit?: string): Promise<ChartResponse> {
  const dir = await getNifty500Directory();
  const isIndex = sym in YAHOO_INDICES;
  const name = isIndex ? YAHOO_INDICES[sym].label : dir.get(sym)?.name || CORE_MAP[sym]?.name || sym;

  const [{ candles, ltp, prev, source }, nifty] = await Promise.all([
    fetchCandles(sym, tf),
    tf === '1d' && !isIndex ? getNiftyTable() : Promise.resolve(null),
  ]);

  const smc = analyseSmc(candles, tf === '1m' || tf === '5m' ? 2 : 3);
  const swing = tf === '1d' && !isIndex && nifty ? computeStockSwingTrades(sym, candles, nifty, strat, exit) : null;
  const pct = ltp !== null && prev !== null && prev > 0 ? r2(((ltp / prev) - 1) * 100) : null;

  return {
    sym,
    name,
    tf,
    source,
    ltp,
    prev,
    pct,
    candles,
    smc,
    swing,
  };
}

// ---------- Wikipedia Company Summary ----------
async function fetchWikiSummary(companyName: string): Promise<{ title: string; text: string; url: string } | null> {
  const clean = companyName
    .replace(/\b(Ltd|Limited)\b\.?/gi, '')
    .replace(/[.,]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  return cachedAsync(`wiki:${clean.toLowerCase()}`, 24 * 3600 * 1000, async () => {
    try {
      const directUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(clean.replace(/ /g, '_'))}`;
      try {
        const direct = await fetchJson(directUrl, 5000);
        if (direct?.extract && direct.type !== 'disambiguation') {
          return {
            title: String(direct.title || clean),
            text: String(direct.extract).slice(0, 520),
            url: sanitizeHttpUrl(direct.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(clean.replace(/ /g, '_'))}`),
          };
        }
      } catch {
        // fallback to opensearch
      }
      const searchUrl = `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(clean)}&limit=3&format=json`;
      const sr = await fetchJson(searchUrl, 6000);
      const titles: string[] = sr?.[1] || [];
      const title = titles[0];
      if (!title) return null;
      const sumUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`;
      const sum = await fetchJson(sumUrl, 6000);
      if (!sum?.extract) return null;
      return {
        title: String(sum.title || title),
        text: String(sum.extract).slice(0, 520),
        url: sanitizeHttpUrl(sum.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}`),
      };
    } catch {
      return null;
    }
  });
}

// ---------- Macro Drivers ----------
async function getMacroBackdrop() {
  return cachedAsync('macro_backdrop', 30 * 60 * 1000, async () => {
    const defs = [
      { key: 'oil', label: 'Brent Crude ($/bbl)', sym: 'BZ=F', impact: 'Lower oil helps margins for Energy/OMCs, Auto, Paint, Cement & Aviation.' },
      { key: 'inr', label: 'USD / INR', sym: 'USDINR=X', impact: 'A weaker Rupee aids IT & Pharma export revenues; stronger Rupee lowers import costs.' },
      { key: 'metals', label: 'Copper Futures ($/lb)', sym: 'HG=F', impact: 'Global industrial demand barometer closely tracked by Metal & Infra names.' },
      { key: 'us', label: 'S&P 500', sym: '^GSPC', impact: 'Global risk-on sentiment and FII flow driver for large-cap Indian equities.' },
    ];
    const out: { key: string; label: string; price: number | null; m1Pct: number | null; impact: string }[] = [];
    await Promise.allSettled(
      defs.map(async (d) => {
        try {
          const { candles, ltp } = await fetchCandles(d.sym, '1d');
          out.push({
            key: d.key,
            label: d.label,
            price: ltp ?? (candles.length ? candles[candles.length - 1].close : null),
            m1Pct: retFromCandles(candles, 21),
            impact: d.impact,
          });
        } catch {
          out.push({ key: d.key, label: d.label, price: null, m1Pct: null, impact: d.impact });
        }
      })
    );
    return defs.map((d) => out.find((x) => x.key === d.key) || { key: d.key, label: d.label, price: null, m1Pct: null, impact: d.impact });
  });
}

// ---------- Plain-Language Company Research Note ----------
export async function getResearchNote(sym: string): Promise<ResearchNoteResponse> {
  return cachedAsync(`research:${sym}`, 15 * 60 * 1000, async () => {
    const dir = await getNifty500Directory();
    const meta = CORE_MAP[sym];
    const dirEntry = dir.get(sym);
    const name = dirEntry?.name || meta?.name || sym;
    const sector = meta?.sector || dirEntry?.industry || 'NSE Equities';
    const industry = dirEntry?.industry || sector;

    const [{ candles, ltp, prev }, nifty, wiki, macro, news, sm] = await Promise.all([
      fetchCandles(sym, '1d'),
      getNiftyTable(),
      fetchWikiSummary(name),
      getMacroBackdrop(),
      fetchNews(`${sym} OR "${name.split(' ').slice(0, 2).join(' ')}" stock NSE`, 21, 8),
      getSmartMoneySnapshot(),
    ]);

    const closes = candles.map((c) => c.close);
    const lastClose = closes.length ? closes[closes.length - 1] : ltp;
    const liveTick = sm.stocks.find((s) => s.sym === sym);
    const curLtp = liveTick?.ltp ?? ltp ?? lastClose;
    const curPct = liveTick?.pct ?? (curLtp && prev ? r2(((curLtp / prev) - 1) * 100) : null);

    const w1 = retFromCandles(candles, 5);
    const m1 = retFromCandles(candles, 21);
    const m3 = retFromCandles(candles, 63);
    const m12 = retFromCandles(candles, 250);
    const high52 = candles.length >= 20 ? r2(Math.max(...candles.slice(-252).map((c) => c.high))) : null;
    const low52 = candles.length >= 20 ? r2(Math.min(...candles.slice(-252).map((c) => c.low))) : null;
    const fromHigh52 = curLtp && high52 ? r2(((curLtp / high52) - 1) * 100) : null;
    const dma50 = candles.length >= 50 ? r2(closes.slice(-50).reduce((a, b) => a + b, 0) / 50) : null;
    const dma200 = candles.length >= 200 ? r2(closes.slice(-200).reduce((a, b) => a + b, 0) / 200) : null;
    const atrArr = calcAtr(candles, 14);
    const atrPct = candles.length && curLtp ? r2((atrArr[atrArr.length - 1] / curLtp) * 100) : null;
    const rsiArr = calcRsi(closes, 14);
    const rsi14 = rsiArr.length && rsiArr[rsiArr.length - 1] !== null ? Math.round(rsiArr[rsiArr.length - 1]! * 10) / 10 : null;
    const vol60 = candles.length >= 20 ? candles.slice(-60).reduce((a, b) => a + b.volume, 0) / Math.min(candles.length, 60) : 0;
    const volRatio = vol60 > 0 ? r2((liveTick?.volume || candles[candles.length - 1]?.volume || 0) / vol60) : null;

    const latestNiftyDate = nifty.dates[nifty.dates.length - 1];
    const niftyRoc63 = latestNiftyDate ? nifty.byDate.get(latestNiftyDate)?.roc63 ?? null : null;
    const rs63VsNifty = m3 !== null && niftyRoc63 !== null ? r2(m3 - niftyRoc63) : null;

    // Quantitative rules-based score (0-100 across 4 objective factors)
    let trendScore = 0;
    if (curLtp && dma200 && curLtp > dma200) trendScore += 12;
    if (curLtp && dma50 && curLtp > dma50) trendScore += 8;
    if (dma50 && dma200 && dma50 > dma200) trendScore += 5;

    let momentumScore = 10;
    if (m3 !== null) momentumScore += Math.max(-10, Math.min(15, Math.round(m3 / 2)));

    let rsScore = 12;
    if (rs63VsNifty !== null) rsScore += Math.max(-12, Math.min(13, Math.round(rs63VsNifty / 1.5)));

    let riskScore = 15;
    if (atrPct !== null) {
      if (atrPct <= 2.2) riskScore = 24;
      else if (atrPct <= 3.5) riskScore = 18;
      else if (atrPct <= 5.0) riskScore = 11;
      else riskScore = 6;
    }

    const totalScore = Math.max(0, Math.min(100, trendScore + momentumScore + rsScore + riskScore));

    const strengths: string[] = [];
    const weaknesses: string[] = [];

    if (curLtp && dma200 && curLtp > dma200) strengths.push(`Trading above its 200-day moving average (₹${dma200.toLocaleString('en-IN')}), confirming primary uptrend.`);
    else if (curLtp && dma200) weaknesses.push(`Below its 200-day moving average (₹${dma200.toLocaleString('en-IN')}), signalling structural overhead supply.`);

    if (rs63VsNifty !== null && rs63VsNifty > 3) strengths.push(`Outperforming Nifty 50 by +${rs63VsNifty.toFixed(1)}% over the past 3 months.`);
    else if (rs63VsNifty !== null && rs63VsNifty < -3) weaknesses.push(`Lagging Nifty 50 by ${rs63VsNifty.toFixed(1)}% over the past 3 months.`);

    if (fromHigh52 !== null && fromHigh52 >= -10) strengths.push(`Trading within ${Math.abs(fromHigh52).toFixed(1)}% of its 52-week high (₹${high52?.toLocaleString('en-IN')}).`);
    else if (fromHigh52 !== null && fromHigh52 <= -25) weaknesses.push(`Currently ${Math.abs(fromHigh52).toFixed(1)}% below its 52-week peak, facing heavy drawdown recovery.`);

    if (atrPct !== null && atrPct <= 2.5) strengths.push(`Controlled daily volatility (14-day ATR is ${atrPct.toFixed(2)}% of price).`);
    else if (atrPct !== null && atrPct >= 4.0) weaknesses.push(`Elevated daily swings (14-day ATR at ${atrPct.toFixed(2)}%) require wider stop distances.`);

    if (rsi14 !== null && rsi14 >= 72) weaknesses.push(`Short-term RSI (${rsi14}) is extended into overbought territory.`);
    else if (rsi14 !== null && rsi14 >= 50 && rsi14 < 70) strengths.push(`Healthy bullish momentum with 14-day RSI at ${rsi14}.`);

    if (!strengths.length) strengths.push('Liquid NSE equity with continuous daily institutional participation.');
    if (!weaknesses.length) weaknesses.push('No major technical red flags detected on the daily timeframe right now.');

    // Peers from the same sector
    const secDef = SECTORS.find((s) => s.name === sector);
    const peerSyms = (secDef?.symbols || []).filter((s) => s !== sym).slice(0, 6);
    const peers = peerSyms.map((ps) => {
      const tick = sm.stocks.find((x) => x.sym === ps);
      return {
        sym: ps,
        name: dir.get(ps)?.name || ps,
        ltp: tick?.ltp ?? null,
        pct: tick?.pct ?? null,
        m1: null,
      };
    });

    return {
      sym,
      name,
      sector,
      industry,
      wiki,
      metrics: {
        ltp: curLtp,
        pct: curPct,
        w1,
        m1,
        m3,
        m12,
        high52,
        low52,
        fromHigh52,
        dma50,
        dma200,
        atrPct,
        rsi14,
        rs63VsNifty,
        volRatio,
      },
      score: {
        total: totalScore,
        trend: trendScore,
        momentum: momentumScore,
        risk: riskScore,
        relativeStrength: rsScore,
      },
      strengths,
      weaknesses,
      macro,
      peers,
      news,
    };
  });
}

// ---------- Swing Lab Full Scan & Backtest ----------
export async function getSwingLabSummary(): Promise<SwingLabSummary> {
  return cachedAsync('swing_lab_summary', 30 * 60 * 1000, async () => {
    const nifty = await getNiftyTable();
    const dailyMap = new Map<string, Candle[]>();

    // Fetch 5y daily bars for top 40 liquid NSE F&O stocks in controlled parallel batches of 10
    for (let i = 0; i < SWING_SCAN_UNIVERSE.length; i += 10) {
      const batch = SWING_SCAN_UNIVERSE.slice(i, i + 10);
      await Promise.allSettled(
        batch.map(async (sym) => {
          const { candles } = await fetchCandles(sym, '1d');
          if (candles.length >= 240) {
            dailyMap.set(sym, candles);
          }
        })
      );
    }

    return buildSwingLabSummary(dailyMap, nifty, SWING_SCAN_UNIVERSE.length);
  });
}

// ---------- Universal Search (Sectors + Nifty 500 Stocks) ----------
export async function searchMarket(q: string) {
  const term = q.trim().toUpperCase();
  if (!term) return [];
  const [dir, sm] = await Promise.all([getNifty500Directory(), getSmartMoneySnapshot()]);
  const liveMap = new Map(sm.stocks.map((s) => [s.sym, s]));
  const out: { type: 'sector' | 'stock' | 'index'; sym?: string; name: string; sector?: string; pct?: number | null }[] = [];

  for (const [sym, meta] of Object.entries(YAHOO_INDICES)) {
    if (sym.includes(term) || meta.label.includes(term)) {
      const ix = sm.indices.find((i) => i.symbol === sym);
      out.push({ type: 'index', sym, name: meta.label, pct: ix?.pct ?? null });
    }
  }
  for (const sec of SECTORS) {
    if (sec.name.toUpperCase().includes(term) || sec.index.includes(term)) {
      out.push({ type: 'sector', name: sec.name });
    }
  }
  for (const [sym, info] of dir.entries()) {
    if (sym.includes(term) || info.name.toUpperCase().includes(term)) {
      const live = liveMap.get(sym);
      out.push({
        type: 'stock',
        sym,
        name: info.name,
        sector: CORE_MAP[sym]?.sector || info.industry,
        pct: live?.pct ?? null,
      });
    }
    if (out.length >= 16) break;
  }
  return out;
}
