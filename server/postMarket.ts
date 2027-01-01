import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type {
  AlertCategory,
  AlertInstrumentType,
  Candle,
  PersistedAlertOutcome,
  PostMarketAnalysisResponse,
  PostMarketCategorySummary,
  PostMarketOutcome,
  PostMarketStockAverage,
  PostMarketTradeAudit,
  TriggeredAlert,
} from '../src/types/market.ts';
import { fetchCandles, getMarketStatus, getSmartMoneySnapshot } from './dataService.ts';
import { getOptionChain } from './options.ts';
import { FALLBACK_FNO_LOTS } from './optionSignals.ts';
import { getFnoLotSizeMap, getUpstoxToken, isUpstoxConfigured } from './upstox.ts';
import {
  dbClearAlerts,
  dbGetAppState,
  dbLoadAlerts,
  dbMarkAlertsTelegramSent,
  dbSaveAlertOutcome,
  dbSetAppState,
  dbUpsertAlert,
} from '../src/db/journal.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const JOURNAL_FILE = path.join(DATA_DIR, 'alert-journal.json');
const MAX_JOURNAL_ENTRIES = 1000;

let journal: TriggeredAlert[] = [];
let journalLoaded = false;
let lastReportSentAt: string | null = null;
let lastReportDateIst: string | null = null;
let postMarketSchedulerStarted = false;
let outcomeTrackerStarted = false;
let outcomeTrackerRunning = false;
let lastEodFinalizeDateIst: string | null = null;
let dbHydrated = false;
let dbHydratePromise: Promise<void> | null = null;
const pendingDbWrites = new Set<Promise<unknown>>();

function trackDbWrite(p: Promise<unknown>) {
  const safe = p.catch((err) => {
    console.error('Cloud SQL background write failed:', err);
  });
  pendingDbWrites.add(safe);
  safe.finally(() => {
    pendingDbWrites.delete(safe);
  });
}

export async function flushPendingJournalDbWrites(timeoutMs = 10_000): Promise<void> {
  if (pendingDbWrites.size === 0) return;
  const race = Promise.race([
    Promise.allSettled([...pendingDbWrites]),
    new Promise((r) => setTimeout(r, timeoutMs)),
  ]);
  await race;
}

interface CandleCacheEntry {
  candles: Candle[];
  ts: number;
}
const intradayCache = new Map<string, CandleCacheEntry>();
const INTRADAY_CACHE_TTL_MS = 30_000;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function getIstParts(date = new Date()) {
  const ist = new Date(date.getTime() + 5.5 * 3600 * 1000);
  return {
    dateStr: ist.toISOString().slice(0, 10),
    hour: ist.getUTCHours(),
    minute: ist.getUTCMinutes(),
    dayOfWeek: ist.getUTCDay(), // 0 Sun .. 6 Sat
  };
}

function toIstDateStr(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return getIstParts().dateStr;
  return new Date(ts + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

function fmtIstHHMM(isoOrSec: string | number): string {
  const ms = typeof isoOrSec === 'number' ? isoOrSec * 1000 : Date.parse(isoOrSec);
  if (!Number.isFinite(ms)) return '—';
  const ist = new Date(ms + 5.5 * 3600 * 1000);
  return ist.toISOString().slice(11, 16);
}

function candleIstDate(unixSec: number): string {
  return new Date((unixSec + 5.5 * 3600) * 1000).toISOString().slice(0, 10);
}

function loadJournalOnce() {
  if (journalLoaded) return;
  journalLoaded = true;
  try {
    if (fs.existsSync(JOURNAL_FILE)) {
      const raw = fs.readFileSync(JOURNAL_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        journal = parsed.slice(0, MAX_JOURNAL_ENTRIES).map((a) => ({
          ...a,
          sessionDate: a.sessionDate || toIstDateStr(a.time),
        }));
      }
    }
  } catch {
    journal = [];
  }
}

function saveJournal() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(JOURNAL_FILE, JSON.stringify(journal.slice(0, MAX_JOURNAL_ENTRIES), null, 2), 'utf8');
  } catch {
    // Non-fatal in read-only environments; in-memory journal still works
  }
}

export function getJournalAlerts(): TriggeredAlert[] {
  loadJournalOnce();
  return [...journal];
}

export async function hydrateJournalFromDb(): Promise<void> {
  loadJournalOnce();
  if (dbHydrated) return;
  if (dbHydratePromise) return dbHydratePromise;
  dbHydratePromise = (async () => {
    try {
      const [dbRows, schedState] = await Promise.all([
        dbLoadAlerts(MAX_JOURNAL_ENTRIES),
        dbGetAppState<{ lastReportDateIst?: string | null; lastEodFinalizeDateIst?: string | null }>('postmarket_schedule'),
      ]);

      if (schedState) {
        if (typeof schedState.lastReportDateIst === 'string' && !lastReportDateIst) {
          lastReportDateIst = schedState.lastReportDateIst;
        }
        if (typeof schedState.lastEodFinalizeDateIst === 'string' && !lastEodFinalizeDateIst) {
          lastEodFinalizeDateIst = schedState.lastEodFinalizeDateIst;
        }
      }

      if (dbRows.length > 0) {
        const merged = new Map<string, TriggeredAlert>();
        for (const a of dbRows) {
          merged.set(a.id, { ...a, sessionDate: a.sessionDate || toIstDateStr(a.time) });
        }
        for (const a of journal) {
          const existing = merged.get(a.id);
          if (!existing) {
            merged.set(a.id, { ...a, sessionDate: a.sessionDate || toIstDateStr(a.time) });
          } else {
            if (a.telegramSent && !existing.telegramSent) existing.telegramSent = true;
            if (
              a.savedOutcome &&
              (!existing.savedOutcome ||
                (a.savedOutcome.finalized && !existing.savedOutcome.finalized) ||
                Date.parse(a.savedOutcome.lastCheckedAt || '') >
                  Date.parse(existing.savedOutcome.lastCheckedAt || ''))
            ) {
              existing.savedOutcome = a.savedOutcome;
            }
          }
        }
        journal = [...merged.values()]
          .sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
          .slice(0, MAX_JOURNAL_ENTRIES);
        saveJournal();
      }
      dbHydrated = true;
    } catch (err) {
      console.error('Could not hydrate alert journal from Cloud SQL:', err);
    } finally {
      dbHydratePromise = null;
    }
  })();
  return dbHydratePromise;
}

export function recordAlertInJournal(alert: TriggeredAlert) {
  loadJournalOnce();
  const label = alert.contractLabel || alert.sym;
  const sessionDate = alert.sessionDate || toIstDateStr(alert.time);
  alert.sessionDate = sessionDate;
  const isExit = isExitNotification(alert);
  if (
    journal.some((a) => {
      if (a.id === alert.id) return true;
      if (a.time === alert.time && (a.contractLabel || a.sym) === label && a.side === alert.side) return true;
      if (
        !isExit &&
        !isExitNotification(a) &&
        (a.sessionDate || toIstDateStr(a.time)) === sessionDate &&
        (a.contractLabel || a.sym) === label &&
        a.side === alert.side &&
        a.category === alert.category
      ) {
        return true;
      }
      return false;
    })
  ) {
    return;
  }
  journal.unshift(alert);
  if (journal.length > MAX_JOURNAL_ENTRIES) {
    journal.length = MAX_JOURNAL_ENTRIES;
  }
  saveJournal();
  trackDbWrite(dbUpsertAlert(alert));
}

export function updateJournalTelegramSent(ids: string[], sent: boolean) {
  if (!ids.length) return;
  loadJournalOnce();
  const idSet = new Set(ids);
  const byId = new Map<string, TriggeredAlert>();
  for (const a of journal) {
    if (idSet.has(a.id)) {
      a.telegramSent = sent;
      byId.set(a.id, a);
    }
  }
  if (byId.size > 0) {
    saveJournal();
    trackDbWrite(dbMarkAlertsTelegramSent([...byId.keys()], byId));
  }
}

export function updateJournalOutcome(alertId: string, outcome: PersistedAlertOutcome) {
  loadJournalOnce();
  let changed = false;
  let updatedItem: TriggeredAlert | null = null;
  for (const a of journal) {
    if (a.id === alertId) {
      const prev = a.savedOutcome;
      a.savedOutcome = {
        ...outcome,
        slNotified: outcome.slNotified ?? prev?.slNotified ?? false,
        t1Notified: outcome.t1Notified ?? prev?.t1Notified ?? false,
        t2Notified: outcome.t2Notified ?? prev?.t2Notified ?? false,
      };
      updatedItem = a;
      changed = true;
      break;
    }
  }
  if (changed) {
    saveJournal();
    if (updatedItem && updatedItem.savedOutcome) {
      trackDbWrite(dbSaveAlertOutcome(alertId, updatedItem, updatedItem.savedOutcome));
    }
  }
}

export function markJournalOutcomeNotified(
  alertId: string,
  fields: Array<'slNotified' | 't1Notified' | 't2Notified'>,
  alertsPool?: TriggeredAlert[]
) {
  if (!fields.length) return;
  loadJournalOnce();
  let changed = false;
  let updatedItem: TriggeredAlert | null = null;
  for (const a of journal) {
    if (a.id === alertId && a.savedOutcome) {
      for (const f of fields) {
        if (!a.savedOutcome[f]) {
          a.savedOutcome[f] = true;
          changed = true;
        }
      }
      updatedItem = a;
      break;
    }
  }
  if (alertsPool) {
    for (const a of alertsPool) {
      if (a.id === alertId && a.savedOutcome) {
        for (const f of fields) {
          a.savedOutcome[f] = true;
        }
        break;
      }
    }
  }
  if (changed) {
    saveJournal();
    if (updatedItem && updatedItem.savedOutcome) {
      trackDbWrite(dbSaveAlertOutcome(alertId, updatedItem, updatedItem.savedOutcome));
    }
  }
}

export function clearAlertJournal() {
  loadJournalOnce();
  journal = [];
  saveJournal();
  trackDbWrite(dbClearAlerts());
}

export function isExitNotification(alert: TriggeredAlert): boolean {
  if (alert.isExitAlert) return true;
  if (alert.category === 'SWING_VCP') {
    const t = String(alert.title || '');
    if (/profit target reached|stop loss hit/i.test(t)) return true;
  }
  return false;
}

function inferInstrumentType(alert: TriggeredAlert): AlertInstrumentType {
  if (alert.instrumentType) return alert.instrumentType;
  if (alert.optionType && alert.strike) {
    const isIdx = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'].includes(alert.sym);
    return isIdx ? 'INDEX_OPT' : 'STOCK_OPT';
  }
  return 'EQUITY';
}

function defaultLotSizeFor(sym: string, ltp: number, lotMap: Map<string, number>): number {
  const official = lotMap.get(sym) || FALLBACK_FNO_LOTS[sym];
  if (official && official > 0) return official;
  if (ltp > 0) return Math.max(1, Math.round(100_000 / ltp));
  return 100;
}

function categoryBucketLabel(inst: AlertInstrumentType, cat: AlertCategory): { key: string; label: string } {
  if (inst === 'INDEX_OPT') return { key: 'INDEX_OPT', label: 'Index Options' };
  if (inst === 'STOCK_OPT') return { key: 'STOCK_OPT', label: 'Stock Options' };
  if (cat === 'ORB_VWAP') return { key: 'ORB_VWAP', label: '15m ORB / VWAP' };
  if (cat === 'SWING_VCP') return { key: 'SWING_VCP', label: 'Swing VCP' };
  if (cat === 'DS_ZONE') return { key: 'DS_ZONE', label: 'Demand / Supply' };
  if (cat === 'OPTION_OI') return { key: 'OPTION_OI', label: 'Option OI Shift' };
  if (cat === 'CUSTOM') return { key: 'CUSTOM', label: 'Custom Rules' };
  return { key: 'MOMENTUM', label: 'Equity Momentum' };
}

function parseUpstoxCandleRows(raw: any[]): Candle[] {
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

async function fetchOptionKeyCandles(instrumentKey: string, dateIst: string): Promise<Candle[]> {
  if (!instrumentKey) return [];
  const cacheKey = `opt:${instrumentKey}:${dateIst}`;
  const cached = intradayCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < INTRADAY_CACHE_TTL_MS) {
    return cached.candles;
  }

  const token = getUpstoxToken();
  if (!token) return [];
  const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };

  if (dateIst === getIstParts().dateStr) {
    try {
      const url = `https://api.upstox.com/v2/historical-candle/intraday/${encodeURIComponent(instrumentKey)}/1minute`;
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const json: any = await res.json();
        const candles = parseUpstoxCandleRows(Array.isArray(json?.data?.candles) ? json.data.candles : []);
        if (candles.length > 0) {
          intradayCache.set(cacheKey, { candles, ts: Date.now() });
          return candles;
        }
      }
    } catch {
      // Fall through to historical endpoint
    }
  }

  try {
    const url = `https://api.upstox.com/v2/historical-candle/${encodeURIComponent(instrumentKey)}/1minute/${dateIst}/${dateIst}`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const json: any = await res.json();
      const candles = parseUpstoxCandleRows(Array.isArray(json?.data?.candles) ? json.data.candles : []);
      intradayCache.set(cacheKey, { candles, ts: Date.now() });
      return candles;
    }
  } catch {
    // Ignore transient Upstox history failure
  }
  return [];
}

async function fetchSymbolIntradayCandles(sym: string, targetDates: Set<string>): Promise<Candle[]> {
  const cacheKey = `sym:${sym}`;
  const cached = intradayCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < INTRADAY_CACHE_TTL_MS) {
    return cached.candles;
  }

  let candles: Candle[] = [];
  try {
    const res1m = await fetchCandles(sym, '1m');
    candles = res1m.candles;
    const covered = new Set(candles.map((c) => candleIstDate(c.time)));
    const needs5m = candles.length === 0 || [...targetDates].some((d) => !covered.has(d));
    if (needs5m) {
      const res5m = await fetchCandles(sym, '5m');
      if (res5m.candles.length > candles.length || candles.length === 0) {
        const map = new Map<number, Candle>();
        for (const c of res5m.candles) map.set(c.time, c);
        for (const c of candles) map.set(c.time, c);
        candles = [...map.values()].sort((a, b) => a.time - b.time);
      }
    }
  } catch {
    // Fallback gracefully
  }

  intradayCache.set(cacheKey, { candles, ts: Date.now() });
  return candles;
}

interface LegResult {
  legNumber: number;
  isReentry: boolean;
  entryIso: string;
  recommendedAtIst: string;
  slHitTime: string | null;
  slIdx: number;
  t1HitTime: string | null;
  t2HitTime: string | null;
  postHigh: number | null;
  postLow: number | null;
  candleLatestPrice: number | null;
  outcome: PostMarketOutcome;
  outcomeLabel: string;
  exitPrice: number;
}

function evaluateSingleLeg(params: {
  candles: Candle[];
  side: 'BUY' | 'SELL';
  entryPrice: number;
  stopLoss: number;
  target1: number;
  target2: number;
  currentPrice: number;
  entryIso: string;
  recommendedAtIst: string;
  legNumber: number;
  isReentry: boolean;
}): LegResult {
  const {
    candles,
    side,
    entryPrice,
    stopLoss,
    target1,
    target2,
    currentPrice,
    entryIso,
    recommendedAtIst,
    legNumber,
    isReentry,
  } = params;

  let slHitTime: string | null = null;
  let slIdx = -1;
  let t1HitTime: string | null = null;
  let t2HitTime: string | null = null;
  let stoppedOut = false;

  let postHigh: number | null = null;
  let postLow: number | null = null;
  let candleLatestPrice: number | null = null;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    postHigh = postHigh == null ? c.high : Math.max(postHigh, c.high);
    postLow = postLow == null ? c.low : Math.min(postLow, c.low);
    candleLatestPrice = c.close;

    const barTime = `${fmtIstHHMM(c.time)} IST`;

    if (side === 'BUY') {
      const hitSl = c.low <= stopLoss;
      const hitT1 = c.high >= target1;
      const hitT2 = c.high >= target2;

      // Same-bar ambiguity check: if neither SL nor T1 hit yet and both touch inside this candle
      if (!t1HitTime && hitSl && hitT1) {
        const slFirst = Math.abs(c.open - stopLoss) <= Math.abs(target1 - c.open) || c.close < c.open;
        if (slFirst) {
          slHitTime = barTime;
          slIdx = i;
          stoppedOut = true;
          t1HitTime = null;
          t2HitTime = null;
          break;
        }
      }

      // If SL hits BEFORE T1 -> strict loss, NO T1/T2
      if (!t1HitTime && hitSl) {
        slHitTime = barTime;
        slIdx = i;
        stoppedOut = true;
        t1HitTime = null;
        t2HitTime = null;
        break;
      }

      // If T1 hits -> mark time and continue scanning for T2
      if (!t1HitTime && hitT1) {
        t1HitTime = barTime;
      }
      if (t1HitTime && !t2HitTime && hitT2) {
        t2HitTime = barTime;
      }
    } else {
      // SELL side: SL above entry, targets below entry
      const hitSl = c.high >= stopLoss;
      const hitT1 = c.low <= target1;
      const hitT2 = c.low <= target2;

      if (!t1HitTime && hitSl && hitT1) {
        const slFirst = Math.abs(stopLoss - c.open) <= Math.abs(c.open - target1) || c.close > c.open;
        if (slFirst) {
          slHitTime = barTime;
          slIdx = i;
          stoppedOut = true;
          t1HitTime = null;
          t2HitTime = null;
          break;
        }
      }

      if (!t1HitTime && hitSl) {
        slHitTime = barTime;
        slIdx = i;
        stoppedOut = true;
        t1HitTime = null;
        t2HitTime = null;
        break;
      }

      if (!t1HitTime && hitT1) {
        t1HitTime = barTime;
      }
      if (t1HitTime && !t2HitTime && hitT2) {
        t2HitTime = barTime;
      }
    }
  }

  const refLatest = candleLatestPrice ?? currentPrice;

  if (stoppedOut) {
    return {
      legNumber,
      isReentry,
      entryIso,
      recommendedAtIst,
      slHitTime,
      slIdx,
      t1HitTime: null,
      t2HitTime: null,
      postHigh: postHigh != null ? round2(postHigh) : null,
      postLow: postLow != null ? round2(postLow) : null,
      candleLatestPrice: candleLatestPrice != null ? round2(candleLatestPrice) : null,
      outcome: 'SL_HIT',
      outcomeLabel: 'SL Hit',
      exitPrice: stopLoss,
    };
  }

  if (t2HitTime) {
    return {
      legNumber,
      isReentry,
      entryIso,
      recommendedAtIst,
      slHitTime: null,
      slIdx: -1,
      t1HitTime,
      t2HitTime,
      postHigh: postHigh != null ? round2(postHigh) : null,
      postLow: postLow != null ? round2(postLow) : null,
      candleLatestPrice: candleLatestPrice != null ? round2(candleLatestPrice) : null,
      outcome: 'TARGET_2',
      outcomeLabel: 'Target 2 Hit',
      exitPrice: target2,
    };
  }

  if (t1HitTime) {
    return {
      legNumber,
      isReentry,
      entryIso,
      recommendedAtIst,
      slHitTime: null,
      slIdx: -1,
      t1HitTime,
      t2HitTime: null,
      postHigh: postHigh != null ? round2(postHigh) : null,
      postLow: postLow != null ? round2(postLow) : null,
      candleLatestPrice: candleLatestPrice != null ? round2(candleLatestPrice) : null,
      outcome: 'TARGET_1',
      outcomeLabel: 'Target 1 Hit',
      exitPrice: target1,
    };
  }

  // Fallback when neither SL nor T1 triggered on bars (e.g. open / subtle drift)
  if (candles.length === 0) {
    if (side === 'BUY') {
      if (refLatest > entryPrice * 1.0005) {
        return {
          legNumber,
          isReentry,
          entryIso,
          recommendedAtIst,
          slHitTime: null,
          slIdx: -1,
          t1HitTime: null,
          t2HitTime: null,
          postHigh,
          postLow,
          candleLatestPrice,
          outcome: 'PROFIT',
          outcomeLabel: 'In Profit',
          exitPrice: round2(refLatest),
        };
      }
      if (refLatest < entryPrice * 0.9995) {
        return {
          legNumber,
          isReentry,
          entryIso,
          recommendedAtIst,
          slHitTime: null,
          slIdx: -1,
          t1HitTime: null,
          t2HitTime: null,
          postHigh,
          postLow,
          candleLatestPrice,
          outcome: 'LOSS',
          outcomeLabel: 'In Loss',
          exitPrice: round2(refLatest),
        };
      }
    } else {
      if (refLatest < entryPrice * 0.9995) {
        return {
          legNumber,
          isReentry,
          entryIso,
          recommendedAtIst,
          slHitTime: null,
          slIdx: -1,
          t1HitTime: null,
          t2HitTime: null,
          postHigh,
          postLow,
          candleLatestPrice,
          outcome: 'PROFIT',
          outcomeLabel: 'In Profit',
          exitPrice: round2(refLatest),
        };
      }
      if (refLatest > entryPrice * 1.0005) {
        return {
          legNumber,
          isReentry,
          entryIso,
          recommendedAtIst,
          slHitTime: null,
          slIdx: -1,
          t1HitTime: null,
          t2HitTime: null,
          postHigh,
          postLow,
          candleLatestPrice,
          outcome: 'LOSS',
          outcomeLabel: 'In Loss',
          exitPrice: round2(refLatest),
        };
      }
    }
  } else {
    const closePx = round2(refLatest);
    const inProfit = side === 'BUY' ? closePx > entryPrice * 1.0005 : closePx < entryPrice * 0.9995;
    const inLoss = side === 'BUY' ? closePx < entryPrice * 0.9995 : closePx > entryPrice * 1.0005;
    if (inProfit || inLoss) {
      return {
        legNumber,
        isReentry,
        entryIso,
        recommendedAtIst,
        slHitTime: null,
        slIdx: -1,
        t1HitTime: null,
        t2HitTime: null,
        postHigh: postHigh != null ? round2(postHigh) : null,
        postLow: postLow != null ? round2(postLow) : null,
        candleLatestPrice: closePx,
        outcome: inProfit ? 'PROFIT' : 'LOSS',
        outcomeLabel: inProfit ? 'In Profit' : 'In Loss',
        exitPrice: closePx,
      };
    }
  }

  return {
    legNumber,
    isReentry,
    entryIso,
    recommendedAtIst,
    slHitTime: null,
    slIdx: -1,
    t1HitTime: null,
    t2HitTime: null,
    postHigh: postHigh != null ? round2(postHigh) : null,
    postLow: postLow != null ? round2(postLow) : null,
    candleLatestPrice: candleLatestPrice != null ? round2(candleLatestPrice) : null,
    outcome: 'FLAT',
    outcomeLabel: 'Open / Flat',
    exitPrice: round2(refLatest),
  };
}

function evaluateWithSidewaysReentry(params: {
  candles: Candle[];
  side: 'BUY' | 'SELL';
  entryPrice: number;
  stopLoss: number;
  target1: number;
  target2: number;
  currentPrice: number;
  entryIso: string;
}): LegResult[] {
  const { candles, side, entryPrice, stopLoss, target1, target2, currentPrice, entryIso } = params;

  const leg1 = evaluateSingleLeg({
    candles,
    side,
    entryPrice,
    stopLoss,
    target1,
    target2,
    currentPrice,
    entryIso,
    recommendedAtIst: `${fmtIstHHMM(entryIso)} IST`,
    legNumber: 1,
    isReentry: false,
  });

  const legs: LegResult[] = [leg1];

  // Sideways Re-Entry Rule:
  // If Leg 1 hit SL first, keep watching remaining candles after SL hit.
  // If price returns back to the initial Open/Entry price X, generate Leg 2 (Re-Entry) at that time!
  if (leg1.outcome === 'SL_HIT' && leg1.slIdx >= 0 && leg1.slIdx + 1 < candles.length) {
    let reentryIdx = -1;
    for (let k = leg1.slIdx + 1; k < candles.length; k++) {
      const bar = candles[k];
      const returnedToOpen = side === 'BUY' ? bar.high >= entryPrice : bar.low <= entryPrice;
      if (returnedToOpen) {
        reentryIdx = k;
        break;
      }
    }

    if (reentryIdx >= 0) {
      const reentryBar = candles[reentryIdx];
      const reentryIso = new Date(reentryBar.time * 1000).toISOString();
      const reentryIst = `${fmtIstHHMM(reentryBar.time)} IST`;
      const remainingCandles = candles.slice(reentryIdx + 1);

      const leg2 = evaluateSingleLeg({
        candles: remainingCandles,
        side,
        entryPrice,
        stopLoss,
        target1,
        target2,
        currentPrice: candles[candles.length - 1]?.close ?? currentPrice,
        entryIso: reentryIso,
        recommendedAtIst: reentryIst,
        legNumber: 2,
        isReentry: true,
      });

      legs.push(leg2);
    }
  }

  return legs;
}

export async function runPostMarketAnalysis(
  alertsPool: TriggeredAlert[],
  scope: 'today' | 'all' = 'today',
  options?: { deliveryFilter?: 'sent' | 'all'; forceRefresh?: boolean }
): Promise<PostMarketAnalysisResponse> {
  await hydrateJournalFromDb();
  const deliveryFilter: 'sent' | 'all' = options?.deliveryFilter === 'all' ? 'all' : 'sent';
  const forceRefresh = Boolean(options?.forceRefresh);

  const poolById = new Map<string, TriggeredAlert>();
  const mergedMap = new Map<string, TriggeredAlert>();
  for (const a of alertsPool) {
    poolById.set(a.id, a);
    mergedMap.set(a.id, a);
  }
  for (const a of journal) {
    const existing = mergedMap.get(a.id);
    if (!existing) {
      mergedMap.set(a.id, a);
    } else {
      // Keep the most up-to-date savedOutcome / telegramSent across memory and journal
      if (a.telegramSent && !existing.telegramSent) existing.telegramSent = true;
      if (
        a.savedOutcome &&
        (!existing.savedOutcome ||
          (a.savedOutcome.finalized && !existing.savedOutcome.finalized) ||
          Date.parse(a.savedOutcome.lastCheckedAt || '') >
            Date.parse(existing.savedOutcome.lastCheckedAt || ''))
      ) {
        existing.savedOutcome = a.savedOutcome;
      }
      if (!existing.sessionDate) existing.sessionDate = a.sessionDate || toIstDateStr(a.time);
    }
  }

  const istNow = getIstParts();
  const todayIst = istNow.dateStr;
  const istMins = istNow.hour * 60 + istNow.minute;
  const currentMarketStatus = getMarketStatus();
  const allAlerts = [...mergedMap.values()].sort((a, b) => Date.parse(b.time) - Date.parse(a.time));

  // Strict Today filtering (no silent fallback to an earlier session's trades)
  const dateScoped =
    scope === 'today'
      ? allAlerts.filter((a) => (a.sessionDate || toIstDateStr(a.time)) === todayIst)
      : allAlerts;

  // Exclude exit notifications (e.g. Swing VCP Target/Stop updates) from fresh recommendation audits
  let excludedExitCount = 0;
  let excludedUnsentCount = 0;
  const selectedAlerts: TriggeredAlert[] = [];
  for (const a of dateScoped) {
    if (isExitNotification(a)) {
      excludedExitCount++;
      continue;
    }
    if (deliveryFilter === 'sent' && !a.telegramSent) {
      excludedUnsentCount++;
      continue;
    }
    selectedAlerts.push(a);
  }

  const trades: PostMarketTradeAudit[] = [];
  const reusedAlerts: TriggeredAlert[] = [];
  const alertsToFetch: TriggeredAlert[] = [];

  for (const a of selectedAlerts) {
    const saved = a.savedOutcome;
    const hasSavedLegs = Boolean(saved && Array.isArray(saved.legs) && saved.legs.length > 0);
    if (hasSavedLegs && (saved!.finalized || !forceRefresh)) {
      reusedAlerts.push(a);
      trades.push(...saved!.legs!.map((l) => ({ ...l, telegramSent: Boolean(a.telegramSent) })));
    } else {
      alertsToFetch.push(a);
    }
  }

  let smSource: PostMarketAnalysisResponse['source'] = selectedAlerts[0]?.source || 'yahoo';
  const quoteBySym = new Map<string, { ltp: number; high: number; low: number; pct: number }>();
  let lotMap = new Map<string, number>();
  const liveChains = new Map<string, Map<string, number>>();
  const symCandlesMap = new Map<string, Candle[]>();
  const optCandlesMap = new Map<string, Candle[]>();

  if (alertsToFetch.length > 0) {
    const [sm, fetchedLotMap] = await Promise.all([
      getSmartMoneySnapshot(),
      getFnoLotSizeMap().catch(() => new Map<string, number>()),
    ]);
    smSource = sm.source;
    lotMap = fetchedLotMap;

    for (const ix of sm.indices) {
      quoteBySym.set(ix.symbol, { ltp: ix.ltp, high: ix.high, low: ix.low, pct: ix.pct });
    }
    for (const st of sm.stocks) {
      quoteBySym.set(st.sym, { ltp: st.ltp, high: st.high, low: st.low, pct: st.pct });
    }

    const optionUnderlyings = new Set<string>();
    const uniqueSyms = new Set<string>();
    const datesBySym = new Map<string, Set<string>>();
    const optKeyDates = new Map<string, string>();

    for (const a of alertsToFetch) {
      uniqueSyms.add(a.sym);
      const dIst = a.sessionDate || toIstDateStr(a.time);
      const set = datesBySym.get(a.sym) || new Set<string>();
      set.add(dIst);
      datesBySym.set(a.sym, set);
      if (a.optionType && a.strike) {
        optionUnderlyings.add(a.sym);
        if (a.optionInstrumentKey) {
          optKeyDates.set(`${a.optionInstrumentKey}|${dIst}`, a.optionInstrumentKey);
        }
      }
    }

    if (isUpstoxConfigured() && optionUnderlyings.size > 0) {
      const uList = [...optionUnderlyings];
      for (let i = 0; i < uList.length; i += 6) {
        await Promise.all(
          uList.slice(i, i + 6).map(async (uSym) => {
            try {
              const chain = await getOptionChain(uSym);
              const legMap = new Map<string, number>();
              for (const r of chain.rows) {
                if (r.call.ltp > 0) legMap.set(`${r.strike}:CE`, r.call.ltp);
                if (r.put.ltp > 0) legMap.set(`${r.strike}:PE`, r.put.ltp);
              }
              liveChains.set(uSym, legMap);
            } catch {
              // Fallback to intraday candles / delta-estimated below
            }
          })
        );
      }
    }

    const symsArr = [...uniqueSyms];
    for (let i = 0; i < symsArr.length; i += 6) {
      const batch = symsArr.slice(i, i + 6);
      await Promise.all(
        batch.map(async (sym) => {
          const candles = await fetchSymbolIntradayCandles(sym, datesBySym.get(sym) || new Set([todayIst]));
          symCandlesMap.set(sym, candles);
        })
      );
    }

    if (isUpstoxConfigured() && optKeyDates.size > 0) {
      const entries = [...optKeyDates.entries()];
      for (let i = 0; i < entries.length; i += 6) {
        await Promise.all(
          entries.slice(i, i + 6).map(async ([compoundKey, instrKey]) => {
            const dateIst = compoundKey.split('|')[1];
            const candles = await fetchOptionKeyCandles(instrKey, dateIst);
            optCandlesMap.set(compoundKey, candles);
          })
        );
      }
    }
  }

  for (const alert of alertsToFetch) {
    const instType = inferInstrumentType(alert);
    const q = quoteBySym.get(alert.sym);
    const entryPrice = round2(alert.entryPrice && alert.entryPrice > 0 ? alert.entryPrice : alert.ltp);
    if (!entryPrice || entryPrice <= 0) continue;

    const dateIst = toIstDateStr(alert.time);
    const entryTsSec = Math.floor((Date.parse(alert.time) || Date.now()) / 1000);

    const lotSize =
      alert.lotSize && alert.lotSize > 0
        ? alert.lotSize
        : defaultLotSizeFor(alert.sym, q?.ltp || entryPrice, lotMap);

    const isOption = instType === 'INDEX_OPT' || instType === 'STOCK_OPT';

    let stopLoss = alert.stopLoss ?? 0;
    let target1 = alert.target1 ?? 0;
    let target2 = alert.target2 ?? 0;

    if (!stopLoss || !target1) {
      if (isOption) {
        if (alert.side === 'BUY') {
          stopLoss = round2(Math.max(0.5, entryPrice * 0.75));
          target1 = round2(entryPrice * 1.38);
          target2 = round2(entryPrice * 1.7);
        } else {
          stopLoss = round2(entryPrice * 1.32);
          target1 = round2(Math.max(0.5, entryPrice * 0.62));
          target2 = round2(Math.max(0.5, entryPrice * 0.35));
        }
      } else {
        if (alert.side === 'BUY') {
          stopLoss = round2(entryPrice * 0.99);
          target1 = round2(entryPrice * 1.015);
          target2 = round2(entryPrice * 1.025);
        } else {
          stopLoss = round2(entryPrice * 1.01);
          target1 = round2(entryPrice * 0.985);
          target2 = round2(entryPrice * 0.975);
        }
      }
    }
    if (!target2) {
      target2 = alert.side === 'BUY' ? round2(target1 * 1.01) : round2(target1 * 0.99);
    }

    let currentPrice = entryPrice;
    let dayHigh: number | null = q?.high ?? null;
    let dayLow: number | null = q?.low ?? null;
    let priceMode: 'live_quote' | 'intraday_candle' | 'delta_estimated' = 'live_quote';
    let postAlertCandles: Candle[] = [];

    if (isOption && alert.strike && alert.optionType) {
      const realOptBars = alert.optionInstrumentKey
        ? optCandlesMap.get(`${alert.optionInstrumentKey}|${dateIst}`) || []
        : [];
      const filteredOptBars = realOptBars.filter(
        (c) => candleIstDate(c.time) === dateIst && c.time >= entryTsSec - 59
      );

      const liveOptLtp = liveChains.get(alert.sym)?.get(`${alert.strike}:${alert.optionType}`);

      if (filteredOptBars.length > 0) {
        postAlertCandles = filteredOptBars;
        currentPrice = round2(liveOptLtp || filteredOptBars[filteredOptBars.length - 1].close);
        priceMode = 'intraday_candle';
      } else {
        const spotBars = (symCandlesMap.get(alert.sym) || []).filter(
          (c) => candleIstDate(c.time) === dateIst && c.time >= entryTsSec - 59
        );
        const baseSpot =
          alert.underlyingEntry && alert.underlyingEntry > 0
            ? alert.underlyingEntry
            : q?.ltp || spotBars[0]?.open || 0;
        const delta = alert.delta && alert.delta > 0 ? Math.min(0.85, alert.delta) : 0.5;

        if (spotBars.length > 0 && baseSpot > 0) {
          postAlertCandles = spotBars.map((sb) => {
            const mult = alert.optionType === 'CE' ? delta : -delta;
            const dO = (sb.open - baseSpot) * mult;
            const dH = (sb.high - baseSpot) * mult;
            const dL = (sb.low - baseSpot) * mult;
            const dC = (sb.close - baseSpot) * mult;
            const pO = round2(Math.max(0.5, entryPrice + dO));
            const pH = round2(Math.max(0.5, entryPrice + Math.max(dH, dL)));
            const pL = round2(Math.max(0.5, entryPrice + Math.min(dH, dL)));
            const pC = round2(Math.max(0.5, entryPrice + dC));
            return { time: sb.time, open: pO, high: pH, low: pL, close: pC, volume: sb.volume };
          });
        }

        if (liveOptLtp && liveOptLtp > 0) {
          currentPrice = round2(liveOptLtp);
          priceMode = 'live_quote';
        } else if (postAlertCandles.length > 0) {
          currentPrice = postAlertCandles[postAlertCandles.length - 1].close;
          priceMode = 'delta_estimated';
        } else if (q && q.ltp > 0 && baseSpot > 0) {
          const spotDiff = q.ltp - baseSpot;
          const optChg = alert.optionType === 'CE' ? spotDiff * delta : -spotDiff * delta;
          currentPrice = round2(Math.max(0.5, entryPrice + optChg));
          priceMode = 'delta_estimated';
        }
        dayHigh = null;
        dayLow = null;
      }
    } else {
      const symBars = symCandlesMap.get(alert.sym) || [];
      postAlertCandles = symBars.filter(
        (c) => candleIstDate(c.time) === dateIst && c.time >= entryTsSec - 59
      );
      if (q && q.ltp > 0 && dateIst === todayIst) {
        currentPrice = round2(q.ltp);
        priceMode = postAlertCandles.length > 0 ? 'intraday_candle' : 'live_quote';
      } else if (postAlertCandles.length > 0) {
        currentPrice = round2(postAlertCandles[postAlertCandles.length - 1].close);
        priceMode = 'intraday_candle';
      } else if (symBars.length > 0) {
        const sameDayBars = symBars.filter((c) => candleIstDate(c.time) === dateIst);
        if (sameDayBars.length > 0) {
          currentPrice = round2(sameDayBars[sameDayBars.length - 1].close);
          priceMode = 'intraday_candle';
        } else if (q && q.ltp > 0) {
          currentPrice = round2(q.ltp);
          priceMode = 'live_quote';
        }
      } else if (q && q.ltp > 0) {
        currentPrice = round2(q.ltp);
        priceMode = 'live_quote';
      }
    }

    const legs = evaluateWithSidewaysReentry({
      candles: postAlertCandles,
      side: alert.side,
      entryPrice,
      stopLoss,
      target1,
      target2,
      currentPrice,
      entryIso: alert.time,
    });

    const contractLabel =
      alert.contractLabel ||
      (alert.optionType && alert.strike ? `${alert.sym} ${alert.strike} ${alert.optionType}` : alert.sym);

    const oneLotCapital =
      isOption && alert.side === 'BUY'
        ? Math.max(1, Math.round(entryPrice * lotSize))
        : Math.max(1, Math.round((alert.underlyingEntry || entryPrice) * lotSize * 0.2));

    const alertTrades: PostMarketTradeAudit[] = [];
    for (const leg of legs) {
      const signedPoints =
        alert.side === 'BUY'
          ? round2(leg.exitPrice - entryPrice)
          : round2(entryPrice - leg.exitPrice);
      const pctMove = entryPrice > 0 ? round2((signedPoints / entryPrice) * 100) : 0;
      const oneLotPnl = Math.round(signedPoints * lotSize);
      const oneLotRoiPct = round2((oneLotPnl / oneLotCapital) * 100);

      const closePriceDisplay = round2(
        leg.candleLatestPrice != null ? leg.candleLatestPrice : currentPrice
      );

      let verdictNote = '';
      const prefix = leg.isReentry ? 'Re-Entry after price returned to Open: ' : '';
      if (leg.outcome === 'TARGET_2') {
        verdictNote = `${prefix}Target 2 hit at ${leg.t2HitTime} (${leg.t1HitTime ? `T1 @ ${leg.t1HitTime} · ` : ''}+₹${Math.abs(oneLotPnl).toLocaleString('en-IN')} on 1 lot).`;
      } else if (leg.outcome === 'TARGET_1') {
        verdictNote = `${prefix}Target 1 achieved at ${leg.t1HitTime} (+₹${Math.abs(oneLotPnl).toLocaleString('en-IN')} on 1 lot).`;
      } else if (leg.outcome === 'SL_HIT') {
        verdictNote = `${prefix}Stop Loss hit at ${leg.slHitTime} — 1-lot risk capped at -₹${Math.abs(oneLotPnl).toLocaleString('en-IN')}.`;
      } else if (leg.outcome === 'PROFIT') {
        verdictNote = `${prefix}In profit (+₹${Math.abs(oneLotPnl).toLocaleString('en-IN')} on 1 lot), open shy of T1 (₹${target1.toLocaleString('en-IN')}).`;
      } else if (leg.outcome === 'LOSS') {
        verdictNote = `${prefix}Pullback (-₹${Math.abs(oneLotPnl).toLocaleString('en-IN')} on 1 lot), SL ₹${stopLoss.toLocaleString('en-IN')} intact.`;
      } else {
        verdictNote = `${prefix}Trading near entry ₹${entryPrice.toLocaleString('en-IN')} — awaiting SL or T1 trigger.`;
      }

      const row: PostMarketTradeAudit = {
        alertId: leg.isReentry ? `${alert.id}::reentry` : alert.id,
        parentAlertId: leg.isReentry ? alert.id : undefined,
        legNumber: leg.legNumber,
        isReentry: leg.isReentry,
        time: leg.entryIso,
        recommendedAtIst: leg.recommendedAtIst,
        dateIst,
        sym: alert.sym,
        name: alert.name,
        sector: alert.sector,
        category: alert.category,
        instrumentType: instType,
        contractLabel,
        side: alert.side,
        optionType: alert.optionType,
        strike: alert.strike,
        lotSize,
        entryPrice,
        stopLoss,
        target1,
        target2,
        slHitTime: leg.slHitTime,
        t1HitTime: leg.t1HitTime,
        t2HitTime: leg.t2HitTime,
        currentPrice: closePriceDisplay,
        dayHigh: leg.postHigh ?? dayHigh,
        dayLow: leg.postLow ?? dayLow,
        exitPrice: leg.exitPrice,
        pointsMove: signedPoints,
        pctMove,
        oneLotCapital,
        oneLotPnl,
        oneLotRoiPct,
        outcome: leg.outcome,
        outcomeLabel: leg.outcomeLabel,
        verdictNote,
        priceMode,
        title: alert.title,
        telegramSent: Boolean(alert.telegramSent),
      };
      alertTrades.push(row);
      trades.push(row);
    }

    if (alertTrades.length > 0) {
      const primary = alertTrades[0];
      const reentry = alertTrades.length > 1 ? alertTrades[alertTrades.length - 1] : null;
      const isPastSession = dateIst < todayIst;
      const isEodClosed = dateIst === todayIst && istMins >= 15 * 60 + 35 && currentMarketStatus !== 'open';
      const primaryClosed = primary.outcome === 'SL_HIT' || primary.outcome === 'TARGET_2';
      const reentryClosed = !reentry || reentry.outcome === 'SL_HIT' || reentry.outcome === 'TARGET_2';
      const finalized = isPastSession || isEodClosed || (primaryClosed && reentryClosed);
      const prevOutcome = alert.savedOutcome;
      const persisted: PersistedAlertOutcome = {
        status: primary.outcome,
        outcomeLabel: primary.outcomeLabel,
        slHitTime: primary.slHitTime,
        t1HitTime: primary.t1HitTime,
        t2HitTime: primary.t2HitTime,
        exitPrice: primary.exitPrice,
        currentPrice: primary.currentPrice,
        pointsMove: primary.pointsMove,
        pctMove: primary.pctMove,
        lotSize: primary.lotSize,
        oneLotCapital: primary.oneLotCapital,
        oneLotPnl: primary.oneLotPnl,
        oneLotRoiPct: primary.oneLotRoiPct,
        dayHigh: primary.dayHigh,
        dayLow: primary.dayLow,
        priceMode: primary.priceMode,
        verdictNote: primary.verdictNote,
        finalized,
        lastCheckedAt: new Date().toISOString(),
        slNotified: prevOutcome?.slNotified ?? false,
        t1Notified: prevOutcome?.t1Notified ?? false,
        t2Notified: prevOutcome?.t2Notified ?? false,
        legs: alertTrades,
      };
      alert.savedOutcome = persisted;
      const poolItem = poolById.get(alert.id);
      if (poolItem) {
        poolItem.sessionDate = poolItem.sessionDate || dateIst;
        poolItem.savedOutcome = persisted;
      }
      updateJournalOutcome(alert.id, persisted);
    }
  }

  // Order strictly by stock/contract so same stock's rows appear one below the other, chronologically
  trades.sort((a, b) => {
    const cmpLabel = a.contractLabel.localeCompare(b.contractLabel);
    if (cmpLabel !== 0) return cmpLabel;
    const tA = Date.parse(a.time) || 0;
    const tB = Date.parse(b.time) || 0;
    if (tA !== tB) return tA - tB;
    return a.legNumber - b.legNumber;
  });

  // Compute per-stock average summary rows for multi-row stocks (and store by contractLabel)
  const stockGroupMap = new Map<string, PostMarketTradeAudit[]>();
  for (const t of trades) {
    const list = stockGroupMap.get(t.contractLabel) || [];
    list.push(t);
    stockGroupMap.set(t.contractLabel, list);
  }

  const stockAverages: PostMarketStockAverage[] = [];
  for (const [contractLabel, rows] of stockGroupMap.entries()) {
    if (rows.length < 2) continue;
    let w = 0;
    let l = 0;
    let f = 0;
    let sumEntry = 0;
    let sumExit = 0;
    let sumPct = 0;
    let sumPnl = 0;
    for (const r of rows) {
      sumEntry += r.entryPrice;
      sumExit += r.exitPrice;
      sumPct += r.pctMove;
      sumPnl += r.oneLotPnl;
      const isWin = r.outcome === 'TARGET_2' || r.outcome === 'TARGET_1' || r.outcome === 'PROFIT' || r.oneLotPnl > 0;
      const isLoss = r.outcome === 'SL_HIT' || r.outcome === 'LOSS' || r.oneLotPnl < 0;
      if (isWin) w++;
      else if (isLoss) l++;
      else f++;
    }
    const n = rows.length;
    stockAverages.push({
      contractLabel,
      sym: rows[0].sym,
      side: rows[0].side,
      rowCount: n,
      wins: w,
      losses: l,
      flat: f,
      lotSize: rows[0].lotSize,
      avgEntryPrice: round2(sumEntry / n),
      avgExitPrice: round2(sumExit / n),
      avgPctMove: round2(sumPct / n),
      avgOneLotPnl: Math.round(sumPnl / n),
      totalOneLotPnl: sumPnl,
    });
  }

  // Aggregate scorecard
  let winners = 0;
  let losers = 0;
  let flat = 0;
  let targetsHit = 0;
  let slHit = 0;
  let stocksCount = 0;
  let optionsCount = 0;
  let succeededCount = 0;
  let failedCount = 0;
  let openFlatCount = 0;
  let succeededStocks = 0;
  let failedStocks = 0;
  let succeededOptions = 0;
  let failedOptions = 0;
  let reentryCount = 0;
  let totalOneLotPnl = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let bestTrade: { label: string; pnl: number; pct: number } | null = null;
  let worstTrade: { label: string; pnl: number; pct: number } | null = null;

  const catAcc = new Map<string, PostMarketCategorySummary>();

  for (const t of trades) {
    if (t.isReentry) reentryCount++;
    const isOpt = t.instrumentType === 'INDEX_OPT' || t.instrumentType === 'STOCK_OPT';
    if (isOpt) optionsCount++;
    else stocksCount++;

    totalOneLotPnl += t.oneLotPnl;
    const isSuccess =
      t.outcome === 'TARGET_2' || t.outcome === 'TARGET_1' || t.outcome === 'PROFIT' || t.oneLotPnl > 0;
    const isFailure = t.outcome === 'SL_HIT' || t.outcome === 'LOSS' || t.oneLotPnl < 0;

    if (isSuccess) {
      winners++;
      succeededCount++;
      if (isOpt) succeededOptions++;
      else succeededStocks++;
      if (t.oneLotPnl > 0) grossProfit += t.oneLotPnl;
    } else if (isFailure) {
      losers++;
      failedCount++;
      if (isOpt) failedOptions++;
      else failedStocks++;
      if (t.oneLotPnl < 0) grossLoss += Math.abs(t.oneLotPnl);
    } else {
      flat++;
      openFlatCount++;
    }

    if (t.outcome === 'TARGET_1' || t.outcome === 'TARGET_2') targetsHit++;
    if (t.outcome === 'SL_HIT') slHit++;

    if (!bestTrade || t.oneLotPnl > bestTrade.pnl) {
      bestTrade = { label: `${t.side} ${t.contractLabel}`, pnl: t.oneLotPnl, pct: t.pctMove };
    }
    if (!worstTrade || t.oneLotPnl < worstTrade.pnl) {
      worstTrade = { label: `${t.side} ${t.contractLabel}`, pnl: t.oneLotPnl, pct: t.pctMove };
    }

    const bucket = categoryBucketLabel(t.instrumentType, t.category);
    const existing = catAcc.get(bucket.key) || {
      key: bucket.key,
      label: bucket.label,
      trades: 0,
      wins: 0,
      losses: 0,
      winRate: 0,
      netPnl: 0,
    };
    existing.trades++;
    if (isSuccess) existing.wins++;
    else if (isFailure) existing.losses++;
    existing.netPnl += t.oneLotPnl;
    catAcc.set(bucket.key, existing);
  }

  const byCategory = [...catAcc.values()]
    .map((c) => ({
      ...c,
      winRate: c.wins + c.losses > 0 ? round2((c.wins / (c.wins + c.losses)) * 100) : 0,
    }))
    .sort((a, b) => b.netPnl - a.netPnl);

  const decided = winners + losers;
  const winRate = decided > 0 ? round2((winners / decided) * 100) : 0;
  const profitFactor = grossLoss > 0 ? round2(grossProfit / grossLoss) : grossProfit > 0 ? 9.99 : null;
  const avgPnlPerTrade = trades.length > 0 ? Math.round(totalOneLotPnl / trades.length) : 0;

  let finalizedCount = 0;
  let openCount = 0;
  for (const a of selectedAlerts) {
    if (a.savedOutcome?.finalized) finalizedCount++;
    else openCount++;
  }

  return {
    analyzedAt: new Date().toISOString(),
    sessionDate:
      scope === 'today'
        ? todayIst
        : selectedAlerts[0]
          ? selectedAlerts[0].sessionDate || toIstDateStr(selectedAlerts[0].time)
          : todayIst,
    marketStatus: currentMarketStatus,
    source: smSource,
    summary: {
      totalAlerts: trades.length,
      uniqueInstruments: stockGroupMap.size,
      reentryCount,
      stocksCount,
      optionsCount,
      succeededCount,
      failedCount,
      openFlatCount,
      succeededStocks,
      failedStocks,
      succeededOptions,
      failedOptions,
      winners,
      losers,
      flat,
      targetsHit,
      slHit,
      winRate,
      totalOneLotPnl,
      grossProfit,
      grossLoss,
      profitFactor,
      avgPnlPerTrade,
      bestTrade,
      worstTrade,
    },
    byCategory,
    stockAverages,
    trades,
    lastReportSentAt,
    deliveryFilter,
    excludedUnsentCount,
    excludedExitCount,
    finalizedCount,
    openCount,
  };
}

function escapeHtml(str: string): string {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fmtSignedInr(n: number): string {
  const abs = Math.abs(Math.round(n)).toLocaleString('en-IN');
  return n >= 0 ? `+₹${abs}` : `-₹${abs}`;
}

function padRight(str: string, len: number): string {
  return str.length >= len ? str.slice(0, len) : str + ' '.repeat(len - str.length);
}

function padLeft(str: string, len: number): string {
  return str.length >= len ? str.slice(0, len) : ' '.repeat(len - str.length) + str;
}

function fmtPriceCompact(n: number): string {
  return n >= 1000 ? n.toFixed(1) : n.toFixed(2);
}

function fmtLevelWithTime(price: number, hitTime: string | null): string {
  const t = hitTime ? hitTime.replace(' IST', '') : '—';
  return `${fmtPriceCompact(price)}(${t})`;
}

const WHY_LOSS_RULE_WEIGHT: Record<AlertCategory, number> = {
  DS_ZONE: 2,
  ORB_VWAP: 2,
  SWING_VCP: 2,
  MOMENTUM: 1,
  OPTION_OI: 1,
  OPTION_SIGNAL: 1,
  CUSTOM: 0,
};

const WHY_LOSS_RULE_LABELS: Record<AlertCategory, string> = {
  DS_ZONE: 'Demand & Supply Zone',
  ORB_VWAP: '15m ORB / VWAP',
  SWING_VCP: 'Swing VCP',
  MOMENTUM: 'Momentum Surge',
  OPTION_OI: 'Option Chain OI/PCR',
  OPTION_SIGNAL: 'Option Signal',
  CUSTOM: 'Custom Price Alert',
};

function resolveTradeDirBias(a: {
  side: 'BUY' | 'SELL';
  instrumentType?: string;
  optionType?: 'CE' | 'PE';
}): 'BUY' | 'SELL' {
  const isOpt = a.instrumentType === 'INDEX_OPT' || a.instrumentType === 'STOCK_OPT';
  if (isOpt && a.optionType) {
    if (a.optionType === 'CE') return a.side === 'BUY' ? 'BUY' : 'SELL';
    if (a.optionType === 'PE') return a.side === 'BUY' ? 'SELL' : 'BUY';
  }
  return a.side;
}

function parseClockMins(label?: string | null): number | null {
  if (!label) return null;
  const m = /(\d{1,2}):(\d{2})/.exec(label);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

function calcTradeDte(tradeDateIst: string, expiryIso?: string): number | null {
  if (!expiryIso || !/^\d{4}-\d{2}-\d{2}$/.test(expiryIso) || !/^\d{4}-\d{2}-\d{2}$/.test(tradeDateIst)) {
    return null;
  }
  const tMs = Date.parse(`${tradeDateIst}T00:00:00Z`);
  const eMs = Date.parse(`${expiryIso}T00:00:00Z`);
  if (!Number.isFinite(tMs) || !Number.isFinite(eMs)) return null;
  return Math.round((eMs - tMs) / (24 * 3600 * 1000));
}

function extractOrbVolMultiple(text: string): number | null {
  const m = /([0-9]+(?:\.[0-9]+)?)x\s*Vol/i.exec(text || '');
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) ? v : null;
}

function buildWhyLossTelegramChunks(
  analysis: PostMarketAnalysisResponse,
  alertsPool: TriggeredAlert[]
): string[] {
  const divider = '━━━━━━━━━━━━━━━━━━━━━━';
  const allTrades = analysis.trades || [];
  const losses = allTrades
    .filter((t) => t.outcome === 'SL_HIT' || t.outcome === 'LOSS' || t.oneLotPnl < 0)
    .sort((a, b) => a.oneLotPnl - b.oneLotPnl);

  if (losses.length === 0) {
    return [
      [
        `<b>📉 WHY LOSS BRIEF · ${escapeHtml(analysis.sessionDate)} (4:00 PM IST)</b>`,
        divider,
        `✅ <b>Zero losing trades today!</b>`,
        `All <b>${allTrades.length}</b> audited recommendation${allTrades.length === 1 ? '' : 's'} closed profitable or flat.`,
        divider,
        `<i>Full trade audit available in App → Alerts → Why Loss</i>`,
      ].join('\n'),
    ];
  }

  // Merge journal + live alerts pool (deduped by id) for full rule journey
  const alertById = new Map<string, TriggeredAlert>();
  for (const a of journal) alertById.set(a.id, a);
  for (const a of alertsPool) alertById.set(a.id, a);

  const alertsByDaySym = new Map<string, TriggeredAlert[]>();
  for (const a of alertById.values()) {
    if (a.isExitAlert || a.category === 'CUSTOM') continue;
    const dStr = a.sessionDate || toIstDateStr(a.time);
    const k = `${dStr}:${(a.sym || '').toUpperCase()}`;
    const list = alertsByDaySym.get(k) || [];
    list.push(a);
    alertsByDaySym.set(k, list);
  }

  // Detect same-day Equity + Option double exposure
  const instByDaySym = new Map<string, Set<string>>();
  for (const t of allTrades) {
    const k = `${t.dateIst}:${t.sym.toUpperCase()}`;
    const set = instByDaySym.get(k) || new Set<string>();
    set.add(t.instrumentType === 'EQUITY' ? 'EQ' : 'OPT');
    instByDaySym.set(k, set);
  }

  const grossLoss = losses.reduce((acc, t) => acc + t.oneLotPnl, 0);
  const avgLoss = grossLoss / losses.length;
  const slCount = losses.filter((t) => t.outcome === 'SL_HIT').length;
  const openLossCount = losses.length - slCount;
  const buyLosses = losses.filter((t) => t.side === 'BUY');
  const sellLosses = losses.filter((t) => t.side === 'SELL');
  const buyLossPnl = buyLosses.reduce((acc, t) => acc + t.oneLotPnl, 0);
  const sellLossPnl = sellLosses.reduce((acc, t) => acc + t.oneLotPnl, 0);
  const eqCount = losses.filter((t) => t.instrumentType === 'EQUITY').length;
  const optCount = losses.length - eqCount;

  const firstRuleMap = new Map<AlertCategory, { cat: AlertCategory; count: number; totalLoss: number }>();
  const patternCount = new Map<string, number>();

  const bumpPattern = (label: string) => {
    patternCount.set(label, (patternCount.get(label) || 0) + 1);
  };

  const tradeBlocks: string[] = [];

  for (let i = 0; i < losses.length; i++) {
    const trade = losses[i];
    const isOpt = trade.instrumentType === 'INDEX_OPT' || trade.instrumentType === 'STOCK_OPT';
    const dirBias = resolveTradeDirBias(trade);
    const primaryAlert =
      alertById.get(trade.alertId) ||
      (trade.parentAlertId ? alertById.get(trade.parentAlertId) : undefined) ||
      null;

    const dKey = `${trade.dateIst}:${trade.sym.toUpperCase()}`;
    const sameDaySymAlerts = (alertsByDaySym.get(dKey) || []).sort(
      (a, b) => Date.parse(a.time) - Date.parse(b.time)
    );
    const sameDirAlerts = sameDaySymAlerts.filter((a) => resolveTradeDirBias(a) === dirBias);
    const oppositeRules = sameDaySymAlerts.filter((a) => resolveTradeDirBias(a) !== dirBias);

    const firstAlert = sameDirAlerts[0] || primaryAlert;
    const firstCat: AlertCategory = firstAlert?.category || trade.category;
    const fr = firstRuleMap.get(firstCat) || { cat: firstCat, count: 0, totalLoss: 0 };
    fr.count += 1;
    fr.totalLoss += trade.oneLotPnl;
    firstRuleMap.set(firstCat, fr);

    const distinctCats: AlertCategory[] = [];
    for (const a of sameDirAlerts) {
      if (!distinctCats.includes(a.category)) distinctCats.push(a.category);
    }
    if (distinctCats.length === 0) distinctCats.push(trade.category);

    let confluenceScore = 0;
    for (const c of distinctCats) confluenceScore += WHY_LOSS_RULE_WEIGHT[c] ?? 0;
    const hasHistory = sameDaySymAlerts.length > 0;
    const confluenceGrade = !hasHistory
      ? 'N/A'
      : distinctCats.length >= 2 && confluenceScore >= 4
        ? 'A+'
        : distinctCats.length >= 2 && confluenceScore >= 3
          ? 'A'
          : 'Low';

    const hasConflict = hasHistory && oppositeRules.length > 0;
    const doubleExposure = (instByDaySym.get(dKey)?.size || 0) > 1;
    const slRiskPct =
      trade.entryPrice > 0 && trade.stopLoss > 0
        ? Math.abs(((trade.entryPrice - trade.stopLoss) / trade.entryPrice) * 100)
        : 0;
    const dte = isOpt ? calcTradeDte(trade.dateIst, primaryAlert?.expiry) : null;
    const entryMins = parseClockMins(trade.recommendedAtIst);
    const slMins = parseClockMins(trade.slHitTime);
    const minsHeld =
      trade.outcome === 'SL_HIT' && entryMins != null && slMins != null && slMins >= entryMins
        ? slMins - entryMins
        : null;

    const reasons: string[] = [];
    if (entryMins != null && entryMins < 9 * 60 + 15) {
      reasons.push(`Pre-open entry (${trade.recommendedAtIst})`);
      bumpPattern('Pre-open entry (<09:15)');
    } else if (entryMins != null && entryMins < 9 * 60 + 30) {
      reasons.push(`Early open volatility (${trade.recommendedAtIst})`);
      bumpPattern('Early opening-range (<09:30)');
    }
    if (dte != null && dte <= 3) {
      reasons.push(dte <= 0 ? '0 DTE expiry theta decay' : `${dte} DTE near-expiry decay`);
      bumpPattern('Near-expiry option (≤3 DTE)');
    }
    if (isOpt && trade.entryPrice > 0 && trade.entryPrice < 20) {
      reasons.push(`Low option premium (₹${trade.entryPrice.toFixed(1)})`);
      bumpPattern('Low-premium option (<₹20)');
    }
    if (!isOpt && slRiskPct > 3.0) {
      reasons.push(`Wide SL (${slRiskPct.toFixed(1)}%)`);
      bumpPattern('Wide intraday stop loss');
    } else if (isOpt && slRiskPct > 22) {
      reasons.push(`Wide option SL (${slRiskPct.toFixed(1)}%)`);
      bumpPattern('Wide option stop loss');
    }
    if (minsHeld != null && minsHeld <= 15) {
      reasons.push(`Quick SL in ${minsHeld}m`);
      bumpPattern('Quick stop-out (≤15m)');
    }
    const volX = extractOrbVolMultiple(
      [trade.title, ...sameDirAlerts.map((r) => r.title)].join(' · ')
    );
    if (volX != null && volX < 1.5 && distinctCats.includes('ORB_VWAP')) {
      reasons.push(`Low-vol ORB (${volX.toFixed(1)}x)`);
      bumpPattern('Low-volume ORB breakout');
    }
    if (doubleExposure) {
      reasons.push('EQ + OPT double exposure');
      bumpPattern('Double exposure (EQ + OPT)');
    }
    if (hasConflict) {
      reasons.push(`Opposite ${dirBias === 'BUY' ? 'SELL' : 'BUY'} signal conflict`);
      bumpPattern('Opposite-side rule conflict');
    }
    if (confluenceGrade === 'Low') {
      reasons.push(`Single/low confluence (${distinctCats.length} rule · ${confluenceScore} pts)`);
      bumpPattern('Single/low confluence');
    }
    if (reasons.length === 0) {
      reasons.push(
        trade.outcome === 'SL_HIT'
          ? 'Price reversed and hit SL'
          : 'Closed below entry without target'
      );
      bumpPattern('Price reversal / no follow-through');
    }

    const firstTime = firstAlert ? fmtIstHHMM(firstAlert.time) : fmtIstHHMM(trade.time);
    const rulesText = distinctCats.map((c) => WHY_LOSS_RULE_LABELS[c] || c).join(' + ');
    const exitText =
      trade.outcome === 'SL_HIT'
        ? `SL Hit @ ${trade.slHitTime ? trade.slHitTime.replace(' IST', '') : fmtPriceCompact(trade.exitPrice)}`
        : `Exit ₹${fmtPriceCompact(trade.exitPrice)}`;
    const instTag = isOpt ? 'OPT' : 'EQ';

    tradeBlocks.push(
      [
        `<b>${i + 1}. ${escapeHtml(trade.contractLabel)}</b> · ${trade.side} ${instTag} · <b>${fmtSignedInr(trade.oneLotPnl)}</b>`,
        `   1st: ${escapeHtml(WHY_LOSS_RULE_LABELS[firstCat])} (${firstTime} IST)`,
        distinctCats.length > 1 ? `   Rules: ${escapeHtml(rulesText)}` : null,
        `   ${escapeHtml(exitText)}  |  Entry ₹${fmtPriceCompact(trade.entryPrice)} → SL ₹${fmtPriceCompact(trade.stopLoss)}`,
        `   Why: ${escapeHtml(reasons.slice(0, 3).join(' · '))}`,
      ]
        .filter(Boolean)
        .join('\n')
    );
  }

  const firstRuleLines = Array.from(firstRuleMap.values())
    .sort((a, b) => a.totalLoss - b.totalLoss)
    .map(
      (r) =>
        `• ${escapeHtml(WHY_LOSS_RULE_LABELS[r.cat])}: <b>${r.count}</b> (${fmtSignedInr(r.totalLoss)})`
    );

  const topPatternLines = Array.from(patternCount.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([label, cnt]) => `• ${escapeHtml(label)}: <b>${cnt}</b>`);

  const introBlock = [
    `<b>📉 WHY LOSS BRIEF · ${escapeHtml(analysis.sessionDate)} (4:00 PM IST)</b>`,
    divider,
    `<b>Summary</b>`,
    `• Losing Trades: <b>${losses.length}</b> (SL Hit: <b>${slCount}</b> · Open Loss: <b>${openLossCount}</b>)`,
    `• Gross Loss: <b>${fmtSignedInr(grossLoss)}</b>  |  Avg: <b>${fmtSignedInr(avgLoss)}</b>`,
    `• Side: <b>BUY ${buyLosses.length}</b> (${fmtSignedInr(buyLossPnl)}) · <b>SELL ${sellLosses.length}</b> (${fmtSignedInr(sellLossPnl)})`,
    `• Type: <b>Equity ${eqCount}</b> · <b>Options ${optCount}</b>`,
    ``,
    `<b>1️⃣ First Rule That Selected</b>`,
    ...firstRuleLines,
    ``,
    `<b>2️⃣ Top Loss Patterns</b>`,
    ...topPatternLines,
    ``,
    `<b>3️⃣ Losing Trades Breakdown</b>`,
  ].join('\n');

  const footer = `\n${divider}\n<i>Full 4-step journey in App → Alerts → Why Loss</i>`;
  const MAX_LEN = 3650;
  const messages: string[] = [];

  let current = introBlock;
  for (let i = 0; i < tradeBlocks.length; i++) {
    const block = tradeBlocks[i];
    const sep = current.endsWith('Breakdown</b>') ? '\n' : '\n\n';
    if ((current + sep + block + footer).length > MAX_LEN && current.length > 0) {
      messages.push(current);
      current = `<b>📉 WHY LOSS BRIEF · Part ${messages.length + 1}</b>\n${divider}\n${block}`;
    } else {
      current += `${sep}${block}`;
    }
  }
  messages.push(`${current}${footer}`);
  return messages;
}

export async function sendPostMarketTelegramReport(
  alertsPool: TriggeredAlert[],
  sendTelegramText: (html: string) => Promise<{ ok: boolean; error?: string }>,
  _sendTelegramPhoto?: (
    png: Buffer,
    captionHtml?: string,
    opts?: { filename?: string }
  ) => Promise<{ ok: boolean; error?: string }>,
  options?: { deliveryFilter?: 'sent' | 'all' }
): Promise<{
  ok: boolean;
  error?: string;
  analysis: PostMarketAnalysisResponse;
  whyLossSent?: boolean;
  imagesSent?: number;
  totalImages?: number;
}> {
  const deliveryFilter: 'sent' | 'all' = options?.deliveryFilter === 'all' ? 'all' : 'sent';
  const analysis = await runPostMarketAnalysis(alertsPool, 'today', { deliveryFilter });
  const s = analysis.summary;

  if (s.totalAlerts === 0) {
    return {
      ok: false,
      error:
        deliveryFilter === 'sent'
          ? 'No Telegram-delivered recommendations were logged today to audit.'
          : 'No alerts have been logged yet today to audit. Run "Scan & Log Now" first.',
      analysis,
    };
  }

  // Send clean text report only (post-market PNG image cards disabled per user preference)
  const orderedTrades = analysis.trades;
  const avgByContract = new Map<string, PostMarketStockAverage>();
  for (const avg of analysis.stockAverages) {
    avgByContract.set(avg.contractLabel, avg);
  }

  const headerLines = [
    `<b>📊 POST-MARKET 1-LOT REPORT · ${escapeHtml(analysis.sessionDate)} (4:00 PM IST)</b>`,
    `Recommended: <b>${s.uniqueInstruments}</b> instruments (${s.totalAlerts} entries${s.reentryCount > 0 ? `, incl. ${s.reentryCount} Re-Entries` : ''}) · Stocks: <b>${s.stocksCount}</b> · Options: <b>${s.optionsCount}</b>`,
    `Succeeded: <b>${s.succeededCount}</b> (Targets: ${s.targetsHit}) · Failed: <b>${s.failedCount}</b> (SL Hit: ${s.slHit}) · Flat: ${s.openFlatCount}`,
    `Win Rate: <b>${s.winRate.toFixed(0)}%</b> · Net 1-Lot P&amp;L: <b>${fmtSignedInr(s.totalOneLotPnl)}</b>`,
  ];

  const colHeader = `${padRight('#', 3)} ${padRight('TIME', 5)} ${padRight('INSTRUMENT', 19)} ${padLeft('OPEN', 8)} ${padLeft('SL(TIME)', 14)} ${padLeft('T1(TIME)', 14)} ${padLeft('T2(TIME)', 14)} ${padLeft('EXIT', 8)} ${padLeft('1LOT P&L', 10)} ${padRight('STATUS', 8)}`;
  const divider = '-'.repeat(colHeader.length);

  const tableLines: string[] = [];
  for (let i = 0; i < orderedTrades.length; i++) {
    const t = orderedTrades[i];
    const recTime = fmtIstHHMM(t.time);
    const legTag = t.isReentry ? ' (RE)' : '';
    const label = `${t.side === 'BUY' ? 'B' : 'S'} ${t.contractLabel}${legTag}`;
    const slCell = fmtLevelWithTime(t.stopLoss, t.slHitTime);
    const t1Cell = t.slHitTime ? '—' : fmtLevelWithTime(t.target1, t.t1HitTime);
    const t2Cell = t.slHitTime ? '—' : fmtLevelWithTime(t.target2, t.t2HitTime);
    const shortStatus =
      t.outcome === 'TARGET_2'
        ? 'T2 HIT'
        : t.outcome === 'TARGET_1'
          ? 'T1 HIT'
          : t.outcome === 'SL_HIT'
            ? 'SL HIT'
            : t.outcome === 'PROFIT'
              ? 'PROFIT'
              : t.outcome === 'LOSS'
                ? 'LOSS'
                : 'FLAT';
    tableLines.push(
      `${padRight(String(i + 1), 3)} ${padRight(recTime, 5)} ${padRight(label, 19)} ${padLeft(fmtPriceCompact(t.entryPrice), 8)} ${padLeft(slCell, 14)} ${padLeft(t1Cell, 14)} ${padLeft(t2Cell, 14)} ${padLeft(fmtPriceCompact(t.exitPrice), 8)} ${padLeft(fmtSignedInr(t.oneLotPnl), 10)} ${padRight(shortStatus, 8)}`
    );

    const next = orderedTrades[i + 1];
    if (!next || next.contractLabel !== t.contractLabel) {
      const avg = avgByContract.get(t.contractLabel);
      if (avg) {
        tableLines.push(
          `    ↳ AVG(${avg.rowCount} rows: ${avg.wins}W/${avg.losses}L) | AvgOpen ${fmtPriceCompact(avg.avgEntryPrice)} | AvgExit ${fmtPriceCompact(avg.avgExitPrice)} | AvgP&L ${fmtSignedInr(avg.avgOneLotPnl)} (${avg.avgPctMove >= 0 ? '+' : ''}${avg.avgPctMove.toFixed(1)}%) | Net ${fmtSignedInr(avg.totalOneLotPnl)}`
        );
      }
    }
  }

  const MAX_LINES_PER_MSG = 24;
  const chunks: string[][] = [];
  for (let i = 0; i < tableLines.length; i += MAX_LINES_PER_MSG) {
    chunks.push(tableLines.slice(i, i + MAX_LINES_PER_MSG));
  }

  let allOk = true;
  let lastError: string | undefined;

  for (let partIdx = 0; partIdx < chunks.length; partIdx++) {
    const partHeader =
      partIdx === 0
        ? headerLines.join('\n')
        : `<b>📊 POST-MARKET 1-LOT TABLE · Part ${partIdx + 1}/${chunks.length}</b>`;
    const partBadge =
      chunks.length > 1 && partIdx === 0
        ? `\n<i>Part 1/${chunks.length} (${orderedTrades.length} rows grouped by stock)</i>`
        : '';
    const tableBlock = `<pre>${escapeHtml([colHeader, divider, ...chunks[partIdx]].join('\n'))}</pre>`;
    const msg = `${partHeader}${partBadge}\n${tableBlock}`;
    const sent = await sendTelegramText(msg);
    if (!sent.ok) {
      allOk = false;
      lastError = sent.error;
      break;
    }
  }

  // Send well-designed Why Loss brief text draft right after the 4:00 PM summary
  let whyLossSent = false;
  if (allOk) {
    const whyLossMessages = buildWhyLossTelegramChunks(analysis, alertsPool);
    whyLossSent = true;
    for (let i = 0; i < whyLossMessages.length; i++) {
      await new Promise((r) => setTimeout(r, 400));
      const wlRes = await sendTelegramText(whyLossMessages[i]);
      if (!wlRes.ok) {
        whyLossSent = false;
        allOk = false;
        lastError = wlRes.error;
        break;
      }
    }
  }

  if (allOk) {
    lastReportSentAt = new Date().toISOString();
  }
  return { ok: allOk, error: lastError, analysis, whyLossSent };
}

let postMarketSendInFlight = false;

export async function runDuePostMarketSchedule(
  getAlertsPool: () => TriggeredAlert[],
  cfg: { postMarketReport: boolean; postMarketReportTime?: string; telegramEnabled: boolean },
  sendTelegramText: (html: string) => Promise<{ ok: boolean; error?: string }>,
  _sendTelegramPhoto?: (
    png: Buffer,
    captionHtml?: string,
    opts?: { filename?: string }
  ) => Promise<{ ok: boolean; error?: string }>
): Promise<boolean> {
  const ist = getIstParts();
  if (ist.dayOfWeek === 0 || ist.dayOfWeek === 6) return false;
  if (!cfg.postMarketReport || !cfg.telegramEnabled) return false;
  if (postMarketSendInFlight) return false;

  const rawTime = String(cfg.postMarketReportTime || '16:00').trim();
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(rawTime);
  const targetMins = m ? Number(m[1]) * 60 + Number(m[2]) : 16 * 60;
  const targetLabel = m ? `${m[1]}:${m[2]}` : '16:00';
  const runKey = `${ist.dateStr}@${targetLabel}`;
  const mins = ist.hour * 60 + ist.minute;

  // Automatically send clean text summary report ONCE within 15-min window from scheduled IST time
  if (mins >= targetMins && mins <= targetMins + 14 && lastReportDateIst !== runKey) {
    postMarketSendInFlight = true;
    lastReportDateIst = runKey;
    try {
      await dbSetAppState('postmarket_schedule', { lastReportDateIst, lastEodFinalizeDateIst }).catch(() => {});
      await sendPostMarketTelegramReport(getAlertsPool(), sendTelegramText, undefined, {
        deliveryFilter: 'sent',
      }).catch(() => {});
      return true;
    } finally {
      postMarketSendInFlight = false;
    }
  }
  return false;
}

export function startPostMarketScheduler(
  getAlertsPool: () => TriggeredAlert[],
  getConfig: () => { postMarketReport: boolean; postMarketReportTime?: string; telegramEnabled: boolean },
  sendTelegramText: (html: string) => Promise<{ ok: boolean; error?: string }>,
  sendTelegramPhoto?: (
    png: Buffer,
    captionHtml?: string,
    opts?: { filename?: string }
  ) => Promise<{ ok: boolean; error?: string }>
) {
  if (postMarketSchedulerStarted) return;
  postMarketSchedulerStarted = true;

  setInterval(() => {
    runDuePostMarketSchedule(getAlertsPool, getConfig(), sendTelegramText, sendTelegramPhoto).catch(() => {});
  }, 30_000);
}

function buildOutcomeHitTelegramHtml(
  alert: TriggeredAlert,
  outcome: PersistedAlertOutcome,
  hitType: 'SL' | 'T1' | 'T2'
): string {
  const label = escapeHtml(alert.contractLabel || alert.sym);
  const entry = round2(alert.entryPrice && alert.entryPrice > 0 ? alert.entryPrice : alert.ltp);
  const header =
    hitType === 'T2'
      ? `<b>🎯 TARGET 2 HIT · ${label}</b>`
      : hitType === 'T1'
        ? `<b>✅ TARGET 1 HIT · ${label}</b>`
        : `<b>🛑 STOP LOSS HIT · ${label}</b>`;
  const hitTime =
    hitType === 'T2' ? outcome.t2HitTime : hitType === 'T1' ? outcome.t1HitTime : outcome.slHitTime;
  const hitLevel =
    hitType === 'T2'
      ? alert.target2 ?? outcome.exitPrice
      : hitType === 'T1'
        ? alert.target1 ?? outcome.exitPrice
        : alert.stopLoss ?? outcome.exitPrice;
  const pnlStr = fmtSignedInr(outcome.oneLotPnl);
  const lines = [
    header,
    `Side: <b>${alert.side}</b> · Hit at: <b>${escapeHtml(hitTime || '—')} IST</b>`,
    `Entry: ₹${entry.toLocaleString('en-IN')} · ${hitType} Level: <b>₹${Number(hitLevel).toLocaleString('en-IN')}</b>`,
    `1-Lot P&amp;L (${outcome.lotSize} qty): <b>${pnlStr}</b> (${outcome.pctMove >= 0 ? '+' : ''}${outcome.pctMove.toFixed(2)}%)`,
    `<i>${escapeHtml(outcome.verdictNote)}</i>`,
  ];
  return lines.join('\n');
}

export async function trackOpenAlertsAndNotify(
  alertsPool: TriggeredAlert[],
  enqueueTelegram: (html: string) => void,
  options?: { notifyTelegram?: boolean }
): Promise<{ checkedCount: number; notifiedCount: number }> {
  if (outcomeTrackerRunning) return { checkedCount: 0, notifiedCount: 0 };
  outcomeTrackerRunning = true;
  let notifiedCount = 0;

  try {
    await hydrateJournalFromDb();
    const todayIst = getIstParts().dateStr;
    const candidatesMap = new Map<string, TriggeredAlert>();
    for (const a of alertsPool) {
      if (!isExitNotification(a) && a.telegramSent && (a.sessionDate || toIstDateStr(a.time)) === todayIst) {
        candidatesMap.set(a.id, a);
      }
    }
    for (const a of journal) {
      if (
        !candidatesMap.has(a.id) &&
        !isExitNotification(a) &&
        a.telegramSent &&
        (a.sessionDate || toIstDateStr(a.time)) === todayIst
      ) {
        candidatesMap.set(a.id, a);
      }
    }

    const openAlerts = [...candidatesMap.values()].filter((a) => !a.savedOutcome?.finalized);
    if (openAlerts.length === 0) {
      return { checkedCount: 0, notifiedCount: 0 };
    }

    await runPostMarketAnalysis(alertsPool, 'today', { deliveryFilter: 'sent', forceRefresh: true });

    const shouldNotify = options?.notifyTelegram !== false;
    if (!shouldNotify) {
      return { checkedCount: openAlerts.length, notifiedCount: 0 };
    }

    for (const orig of openAlerts) {
      const updated = journal.find((j) => j.id === orig.id) || orig;
      const outcome = updated.savedOutcome;
      if (!outcome) continue;

      if (outcome.t2HitTime && !outcome.t2Notified) {
        const toMark: Array<'slNotified' | 't1Notified' | 't2Notified'> = ['t2Notified'];
        if (outcome.t1HitTime && !outcome.t1Notified) toMark.push('t1Notified');
        markJournalOutcomeNotified(updated.id, toMark, alertsPool);
        enqueueTelegram(buildOutcomeHitTelegramHtml(updated, outcome, 'T2'));
        notifiedCount++;
      } else if (outcome.t1HitTime && !outcome.t1Notified) {
        markJournalOutcomeNotified(updated.id, ['t1Notified'], alertsPool);
        enqueueTelegram(buildOutcomeHitTelegramHtml(updated, outcome, 'T1'));
        notifiedCount++;
      }

      if (outcome.slHitTime && !outcome.slNotified) {
        markJournalOutcomeNotified(updated.id, ['slNotified'], alertsPool);
        enqueueTelegram(buildOutcomeHitTelegramHtml(updated, outcome, 'SL'));
        notifiedCount++;
      }
    }

    return { checkedCount: openAlerts.length, notifiedCount };
  } finally {
    outcomeTrackerRunning = false;
  }
}

export async function runDueOutcomeTracker(
  alertsPool: TriggeredAlert[],
  cfg: { telegramEnabled: boolean },
  enqueueTelegram: (html: string) => void
): Promise<{ checkedCount: number; notifiedCount: number }> {
  const ist = getIstParts();
  if (ist.dayOfWeek === 0 || ist.dayOfWeek === 6) return { checkedCount: 0, notifiedCount: 0 };
  const mins = ist.hour * 60 + ist.minute;
  const inMarketWindow = mins >= 9 * 60 && mins <= 15 * 60 + 35;
  const needsEodFinalize = mins > 15 * 60 + 35 && mins <= 16 * 60 && lastEodFinalizeDateIst !== ist.dateStr;

  if (!inMarketWindow && !needsEodFinalize) return { checkedCount: 0, notifiedCount: 0 };
  if (needsEodFinalize) {
    lastEodFinalizeDateIst = ist.dateStr;
    trackDbWrite(
      dbSetAppState('postmarket_schedule', { lastReportDateIst, lastEodFinalizeDateIst })
    );
  }

  return trackOpenAlertsAndNotify(alertsPool, enqueueTelegram, {
    notifyTelegram: cfg.telegramEnabled,
  });
}

export function startOutcomeTrackerScheduler(
  getAlertsPool: () => TriggeredAlert[],
  getConfig: () => { telegramEnabled: boolean },
  enqueueTelegram: (html: string) => void
) {
  if (outcomeTrackerStarted) return;
  outcomeTrackerStarted = true;

  setInterval(() => {
    runDueOutcomeTracker(getAlertsPool(), getConfig(), enqueueTelegram).catch(() => {});
  }, 60_000);
}
