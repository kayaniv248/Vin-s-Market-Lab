import crypto from 'crypto';
import type {
  AlertCategory,
  AlertCondition,
  AlertScannerConfig,
  AlertSide,
  AlertsStateResponse,
  Candle,
  CustomAlertRule,
  DemandSupplyZone,
  TelegramAlertMode,
  TelegramDeliveryType,
  TelegramDiscoveredChat,
  TelegramLogCategory,
  TelegramLogEntry,
  TelegramLogMeta,
  TriggeredAlert,
} from '../src/types/market.ts';
import { fetchCandles, getMarketStatus, getSmartMoneySnapshot, getSwingLabSummary } from './dataService.ts';
import { fetchActiveBrokerIntradayCandles, isActiveBrokerRealtime } from './brokers.ts';
import { getOptionChain } from './options.ts';
import { buildLevelsAndEconomics, computeDaysToExpiry, FALLBACK_FNO_LOTS, getOptionBuySellSignals } from './optionSignals.ts';
import { evaluateOrbForStock, fetchSession5mBars, getOrbBreakoutScan } from './orb.ts';
import { calcAtr, detectDemandSupplyZones } from './smc.ts';
import { renderZoneAlertChartPng } from './zoneChartImage.ts';
import {
  clearAlertJournal,
  flushPendingJournalDbWrites,
  getJournalAlerts,
  hydrateJournalFromDb,
  recordAlertInJournal,
  runDueOutcomeTracker,
  runDuePostMarketSchedule,
  runPostMarketAnalysis,
  sendPostMarketTelegramReport,
  startOutcomeTrackerScheduler,
  startPostMarketScheduler,
  updateJournalTelegramSent,
} from './postMarket.ts';
import {
  dbDeleteCustomRule,
  dbGetAppState,
  dbLoadCustomRules,
  dbSetAppState,
  dbUpsertCustomRule,
} from '../src/db/journal.ts';
import { dbInsertTelegramLog } from '../src/db/reports.ts';
import {
  getMorningStatus,
  runDueMorningSchedules,
  runTokenCheckAndNotify,
  sendOpeningBellBrief,
  startMorningScheduler,
} from './morningBrief.ts';
import { buildPreMarketTelegramHtml, getPreMarketBattlePlan } from './premarket.ts';
import {
  buildTomorrowOutlookTelegramHtml,
  getTomorrowOutlook,
  runDueTomorrowOutlookSchedule,
  startTomorrowOutlookScheduler,
} from './tomorrowOutlook.ts';
import {
  BROKER_DEFINITIONS,
  getAppSettings,
  getPersistedAlertOverrides,
  getTelegramRecipients,
  hydrateSettingsFromDb,
  migrateTelegramRecipientChatId,
  normalizeTelegramChatId,
  recordRecipientDeliveryStatus,
  savePersistedAlertConfig,
} from './settings.ts';
import { CORE_MAP } from './universe.ts';
import { getFnoLotSizeMap } from './upstox.ts';

const MAX_ALERTS = 1000;
const COOLDOWN_MS = 30 * 60 * 1000; // 30 min cooldown per (symbol + ruleKey) to avoid spam

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function sanitizeHhMm(raw: unknown, fallback: string): string {
  const s = String(raw || '').trim();
  return HHMM_RE.test(s) ? s : fallback;
}

const config: AlertScannerConfig = {
  autoBuySell: true,
  autoSwing: true,
  autoOptionOi: true,
  autoOptionSignals: true,
  autoOrbVwap: true,
  autoDemandSupply: true,
  demandSupplyMinScore: 70,
  telegramAlertMode: 'ALL_RULES',
  requireDsZoneAnchor: false,
  preMarketBattlePlan: true,
  preMarketBattlePlanTime: '08:55',
  morningTokenCheck: true,
  morningTokenCheckTime: '09:00',
  morningBrief: true,
  morningBriefTime: '09:16',
  postMarketReport: true,
  postMarketReportTime: '16:00',
  tomorrowOutlook: true,
  tomorrowOutlookTime: '19:30',
  thresholdPct: 2.0,
  telegramEnabled: true,
  ...getPersistedAlertOverrides(),
};
if (
  config.telegramAlertMode !== 'ALL_RULES' &&
  config.telegramAlertMode !== 'DZ_SZ_ANCHOR' &&
  config.telegramAlertMode !== 'CONFLUENCE'
) {
  config.telegramAlertMode = 'ALL_RULES';
  config.requireDsZoneAnchor = false;
}

function resolveTelegramAlertMode(): TelegramAlertMode {
  if (
    config.telegramAlertMode === 'ALL_RULES' ||
    config.telegramAlertMode === 'DZ_SZ_ANCHOR' ||
    config.telegramAlertMode === 'CONFLUENCE'
  ) {
    return config.telegramAlertMode;
  }
  return 'ALL_RULES';
}

const INDEX_SYMBOLS = new Set(['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX']);
function isIndexSymbol(sym: string): boolean {
  return INDEX_SYMBOLS.has((sym || '').trim().toUpperCase());
}

const lastOptionPcr = new Map<string, number>();
let lastDsZoneScanAt = 0;
let dsPrewarmRunning = false;
const DS_ZONE_SCAN_INTERVAL_MS = 5 * 60 * 1000; // Re-evaluate daily D&S zones every 5 min during market hours
const DS_ZONE_MEMO_TTL_MS = 45 * 60 * 1000;
const DS_ZONE_MEMO_MAX = 300;
const dsZoneMemo = new Map<
  string,
  {
    ts: number;
    lastBarTime: number;
    lastBarClose: number;
    lastAtr: number;
    zones: ReturnType<typeof detectDemandSupplyZones>;
    candles: Candle[];
  }
>();

interface GapZoneWatchItem {
  dateStr: string;
  sym: string;
  name: string;
  sector: string;
  side: AlertSide;
  setupType: 'GAP_DEMAND_REVERSAL' | 'GAP_SUPPLY_REVERSAL' | 'GAP_GO_UP' | 'GAP_GO_DOWN';
  setupLabel: string;
  gapPct: number;
  preOpenPrice: number;
  zoneScore: number;
  zoneProximal: number;
  zoneDistal: number;
  lastAtr: number;
  triggered: boolean;
}

let gapZoneWatchDate = '';
let gapZoneWatchlist: GapZoneWatchItem[] = [];
const EARLY_GAP_ZONE_DAILY_CAP = 3;

async function getCachedDailyDsZones(sym: string, fallbackLtp: number) {
  const normSym = sym.toUpperCase();
  const cachedFast = dsZoneMemo.get(normSym);
  const nowTs = Date.now();
  // Fast RAM path (sub-millisecond) for live secondary DZ/SZ checks
  if (cachedFast && nowTs - cachedFast.ts < DS_ZONE_MEMO_TTL_MS && cachedFast.candles.length >= 30) {
    return { lastAtr: cachedFast.lastAtr, zones: cachedFast.zones, candles: cachedFast.candles };
  }
  const { candles } = await fetchCandles(normSym, '1d');
  if (candles.length < 30) return null;
  const lastBar = candles[candles.length - 1];
  if (
    cachedFast &&
    cachedFast.lastBarTime === lastBar.time &&
    cachedFast.lastBarClose === lastBar.close
  ) {
    cachedFast.ts = nowTs;
    cachedFast.candles = candles;
    return { lastAtr: cachedFast.lastAtr, zones: cachedFast.zones, candles };
  }
  const atrArr = calcAtr(candles, 14);
  const lastAtr = atrArr[atrArr.length - 1] || fallbackLtp * 0.015;
  const zones = detectDemandSupplyZones(candles, atrArr);
  if (dsZoneMemo.size >= DS_ZONE_MEMO_MAX) {
    const oldestKey = dsZoneMemo.keys().next().value;
    if (oldestKey) dsZoneMemo.delete(oldestKey);
  }
  dsZoneMemo.set(normSym, {
    ts: nowTs,
    lastBarTime: lastBar.time,
    lastBarClose: lastBar.close,
    lastAtr,
    zones,
    candles,
  });
  return { lastAtr, zones, candles };
}

function findMatchingDsZone(
  zones: DemandSupplyZone[],
  dir: 'BUY' | 'SELL',
  ltp: number,
  high: number,
  low: number,
  open: number,
  fromOpen: number,
  minScore: number
): DemandSupplyZone | null {
  if (dir === 'BUY') {
    if (!(fromOpen >= 0.2 || ltp >= open)) return null;
    return (
      zones
        .filter(
          (z) =>
            z.type === 'demand' &&
            (z.status === 'Fresh' || z.status === 'Tested') &&
            z.score >= minScore &&
            ltp >= z.distal &&
            (ltp <= z.proximal * 1.015 ||
              (low > 0 && low <= z.proximal && low >= z.distal * 0.995 && ltp <= z.proximal * 1.02))
        )
        .sort((a, b) => b.score - a.score)[0] || null
    );
  }
  if (!(fromOpen <= -0.2 || ltp <= open)) return null;
  return (
    zones
      .filter(
        (z) =>
          z.type === 'supply' &&
          (z.status === 'Fresh' || z.status === 'Tested') &&
          z.score >= minScore &&
          ltp <= z.distal &&
          (ltp >= z.proximal * 0.985 ||
            (high > 0 && high >= z.proximal && high <= z.distal * 1.005 && ltp >= z.proximal * 0.98))
      )
      .sort((a, b) => b.score - a.score)[0] || null
  );
}

async function prewarmDsZonesInBackground(): Promise<void> {
  if (dsPrewarmRunning) return;
  dsPrewarmRunning = true;
  try {
    const sm = await getSmartMoneySnapshot().catch(() => null);
    if (!sm || !sm.stocks.length) return;
    const candidates = sm.stocks.filter((s) => s.ltp > 0 && !isIndexSymbol(s.sym)).slice(0, 120);
    for (let i = 0; i < candidates.length; i += 5) {
      const batch = candidates.slice(i, i + 5);
      await Promise.all(
        batch.map((s) =>
          dsZoneMemo.has(s.sym.toUpperCase())
            ? Promise.resolve()
            : getCachedDailyDsZones(s.sym, s.ltp).catch(() => null)
        )
      );
      await new Promise((r) => setTimeout(r, 900));
    }
  } finally {
    dsPrewarmRunning = false;
  }
}

async function buildAndStoreGapZoneWatchlist(options?: { force?: boolean }): Promise<GapZoneWatchItem[]> {
  const todayIst = toIstDateStrAlerts(new Date().toISOString());
  if (!options?.force && gapZoneWatchDate === todayIst && gapZoneWatchlist.length > 0) {
    return gapZoneWatchlist;
  }

  const sm = await getSmartMoneySnapshot();
  const isPreOpenNow = getMarketStatus() === 'pre-open';
  // During 09:10 pre-open, live ltp is the equilibrium price; after 09:15 open, use today's actual open
  const candidates = sm.stocks
    .filter((st) => st.ltp > 0 && st.prev > 0)
    .map((st) => {
      const refPrice = isPreOpenNow ? st.ltp : st.open > 0 ? st.open : st.ltp;
      const gapPct = ((refPrice - st.prev) / st.prev) * 100;
      return { st, refPrice, gapPct };
    })
    .filter((x) => Math.abs(x.gapPct) >= 0.8)
    .sort((a, b) => Math.abs(b.gapPct) - Math.abs(a.gapPct))
    .slice(0, 18);

  const built: Array<GapZoneWatchItem & { rankScore: number }> = [];
  const batchSize = 6;
  for (let i = 0; i < candidates.length; i += batchSize) {
    const batch = candidates.slice(i, i + batchSize);
    const settled = await Promise.all(
      batch.map(async ({ st, refPrice, gapPct }) => {
        try {
          const zRes = await getCachedDailyDsZones(st.sym, refPrice);
          if (!zRes) return null;
          const active = zRes.zones.filter(
            (z) => (z.status === 'Fresh' || z.status === 'Tested') && z.score >= 70
          );
          if (!active.length) return null;

          // 1. Gap-down straight into strong Demand Zone (Reversal BUY watch)
          if (gapPct <= -0.8) {
            const dem = active
              .filter((z) => z.type === 'demand' && refPrice >= z.distal * 0.992 && refPrice <= z.proximal * 1.012)
              .sort((a, b) => b.score - a.score)[0];
            if (dem) {
              return {
                dateStr: todayIst,
                sym: st.sym,
                name: st.name,
                sector: st.sector,
                side: 'BUY' as AlertSide,
                setupType: 'GAP_DEMAND_REVERSAL' as const,
                setupLabel: 'Gap-into-Demand (Watch BUY)',
                gapPct: Math.round(gapPct * 100) / 100,
                preOpenPrice: Math.round(refPrice * 100) / 100,
                zoneScore: dem.score,
                zoneProximal: dem.proximal,
                zoneDistal: dem.distal,
                lastAtr: zRes.lastAtr,
                triggered: false,
                rankScore: dem.score + Math.min(20, Math.abs(gapPct) * 4) + 5,
              };
            }
          }

          // 2. Gap-up straight into strong Supply Zone (Reversal SELL watch)
          if (gapPct >= 0.8) {
            const sup = active
              .filter((z) => z.type === 'supply' && refPrice <= z.distal * 1.008 && refPrice >= z.proximal * 0.988)
              .sort((a, b) => b.score - a.score)[0];
            if (sup) {
              return {
                dateStr: todayIst,
                sym: st.sym,
                name: st.name,
                sector: st.sector,
                side: 'SELL' as AlertSide,
                setupType: 'GAP_SUPPLY_REVERSAL' as const,
                setupLabel: 'Gap-into-Supply (Watch SELL)',
                gapPct: Math.round(gapPct * 100) / 100,
                preOpenPrice: Math.round(refPrice * 100) / 100,
                zoneScore: sup.score,
                zoneProximal: sup.proximal,
                zoneDistal: sup.distal,
                lastAtr: zRes.lastAtr,
                triggered: false,
                rankScore: sup.score + Math.min(20, Math.abs(gapPct) * 4) + 5,
              };
            }
          }

          // 3. Gap-and-Go UP (clears overhead supply / strong demand below)
          if (gapPct >= 1.2) {
            const overheadSupply = active.find(
              (z) => z.type === 'supply' && z.proximal >= refPrice && z.proximal <= refPrice * 1.012
            );
            const supportBelow = active
              .filter((z) => z.type === 'demand' && z.proximal <= refPrice)
              .sort((a, b) => b.score - a.score)[0];
            if (!overheadSupply && supportBelow) {
              return {
                dateStr: todayIst,
                sym: st.sym,
                name: st.name,
                sector: st.sector,
                side: 'BUY' as AlertSide,
                setupType: 'GAP_GO_UP' as const,
                setupLabel: 'Gap-and-Go Up (Watch BUY)',
                gapPct: Math.round(gapPct * 100) / 100,
                preOpenPrice: Math.round(refPrice * 100) / 100,
                zoneScore: supportBelow.score,
                zoneProximal: supportBelow.proximal,
                zoneDistal: supportBelow.distal,
                lastAtr: zRes.lastAtr,
                triggered: false,
                rankScore: supportBelow.score + Math.min(20, Math.abs(gapPct) * 4),
              };
            }
          }

          // 4. Gap-and-Go DOWN (clears demand below / strong supply overhead)
          if (gapPct <= -1.2) {
            const demandBelow = active.find(
              (z) => z.type === 'demand' && z.proximal <= refPrice && z.proximal >= refPrice * 0.988
            );
            const supplyAbove = active
              .filter((z) => z.type === 'supply' && z.proximal >= refPrice)
              .sort((a, b) => b.score - a.score)[0];
            if (!demandBelow && supplyAbove) {
              return {
                dateStr: todayIst,
                sym: st.sym,
                name: st.name,
                sector: st.sector,
                side: 'SELL' as AlertSide,
                setupType: 'GAP_GO_DOWN' as const,
                setupLabel: 'Gap-and-Go Down (Watch SELL)',
                gapPct: Math.round(gapPct * 100) / 100,
                preOpenPrice: Math.round(refPrice * 100) / 100,
                zoneScore: supplyAbove.score,
                zoneProximal: supplyAbove.proximal,
                zoneDistal: supplyAbove.distal,
                lastAtr: zRes.lastAtr,
                triggered: false,
                rankScore: supplyAbove.score + Math.min(20, Math.abs(gapPct) * 4),
              };
            }
          }

          return null;
        } catch {
          return null;
        }
      })
    );
    for (const item of settled) {
      if (item) built.push(item);
    }
  }

  built.sort((a, b) => b.rankScore - a.rankScore);
  gapZoneWatchDate = todayIst;
  gapZoneWatchlist = built.slice(0, 6).map(({ rankScore: _r, ...rest }) => rest);
  return gapZoneWatchlist;
}

export async function triggerGapZoneWatchlistTelegram(): Promise<{ ok: boolean; error?: string; count: number }> {
  const items = await buildAndStoreGapZoneWatchlist({ force: true });
  if (!items.length) {
    return { ok: true, count: 0 };
  }
  const lines: string[] = [
    `<b>👀 PRE-OPEN GAP + ZONE WATCHLIST</b>`,
    `Watch only — wait for 09:20 IST candle confirmation`,
    '',
  ];
  for (const it of items) {
    const icon = it.side === 'BUY' ? '🟢' : '🔴';
    const gapSign = it.gapPct >= 0 ? '+' : '';
    const lo = Math.min(it.zoneDistal, it.zoneProximal).toFixed(2);
    const hi = Math.max(it.zoneDistal, it.zoneProximal).toFixed(2);
    lines.push(
      `${icon} <b>${escapeHtml(it.sym)}</b> (${gapSign}${it.gapPct.toFixed(2)}%) · ₹${fmtInrPrice(it.preOpenPrice)}`,
      `${it.setupLabel} · Zone ₹${lo}–₹${hi} (${it.zoneScore}/100)`,
      ''
    );
  }
  lines.push(`Time: ${istTimeLabel(new Date().toISOString())}`);
  const sent = await sendTelegramText(lines.join('\n').trim(), {
    logMeta: {
      category: 'PRE_MARKET_BATTLE_PLAN',
      title: `Pre-Open Gap + Zone Watchlist (${items.length} stocks)`,
    },
  });
  return { ok: sent.ok, error: sent.error, count: items.length };
}

const rules: CustomAlertRule[] = [];
const alerts: TriggeredAlert[] = getJournalAlerts().slice(0, MAX_ALERTS);
const cooldowns = new Map<string, number>();

let alertsHydratedFromDb = false;
let alertsHydratePromise: Promise<void> | null = null;

export async function ensureAlertsHydrated(): Promise<void> {
  if (alertsHydratedFromDb) return;
  if (alertsHydratePromise) return alertsHydratePromise;
  alertsHydratePromise = (async () => {
    try {
      await hydrateJournalFromDb();
      await hydrateSettingsFromDb();
      const fromJournal = getJournalAlerts();
      if (fromJournal.length > 0) {
        const merged = new Map<string, TriggeredAlert>();
        for (const a of fromJournal) merged.set(a.id, a);
        for (const a of alerts) {
          const existing = merged.get(a.id);
          if (!existing) merged.set(a.id, a);
          else if (a.telegramSent && !existing.telegramSent) existing.telegramSent = true;
        }
        const sorted = [...merged.values()]
          .sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
          .slice(0, MAX_ALERTS);
        alerts.length = 0;
        alerts.push(...sorted);
      }

      const dbRules = await dbLoadCustomRules();
      if (dbRules.length > 0) {
        const rMap = new Map<string, CustomAlertRule>();
        for (const r of dbRules) rMap.set(r.id, r);
        for (const r of rules) if (!rMap.has(r.id)) rMap.set(r.id, r);
        const sortedRules = [...rMap.values()]
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
          .slice(0, 50);
        rules.length = 0;
        rules.push(...sortedRules);
      }

      const savedCfg = await dbGetAppState<Partial<AlertScannerConfig>>('alert_config');
      if (savedCfg && typeof savedCfg === 'object') {
        Object.assign(config, savedCfg);
        if (
          savedCfg.telegramAlertMode === 'ALL_RULES' ||
          savedCfg.telegramAlertMode === 'DZ_SZ_ANCHOR' ||
          savedCfg.telegramAlertMode === 'CONFLUENCE'
        ) {
          config.telegramAlertMode = savedCfg.telegramAlertMode;
          config.requireDsZoneAnchor = savedCfg.telegramAlertMode === 'DZ_SZ_ANCHOR';
        } else {
          // Default existing configs without explicit mode selector to ALL_RULES as requested
          config.telegramAlertMode = 'ALL_RULES';
          config.requireDsZoneAnchor = false;
        }
      }

      alertsHydratedFromDb = true;
    } catch (err) {
      console.error('Could not hydrate alerts/rules from Cloud SQL:', err);
    } finally {
      alertsHydratePromise = null;
    }
  })();
  return alertsHydratePromise;
}

let lastScanAt: string | null = null;
let lastTelegramSentAt: string | null = null;
let lastTelegramError: string | null = null;
let lastTelegramBotUsername: string | null = null;
let scannerStarted = false;
let scanInProgress = false;

interface QueuedTelegramItem {
  html: string;
  logMeta?: TelegramLogMeta;
  onDone?: (result: { ok: boolean; error?: string }) => void;
}
const telegramQueue: QueuedTelegramItem[] = [];
let telegramQueueDraining = false;
const TELEGRAM_QUEUE_SPACING_MS = 500;
const pendingTelegramLogWrites = new Set<Promise<unknown>>();

function stripHtmlForPreview(raw: string): string {
  return String(raw || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li|tr)>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);
}

function inferTelegramLogMeta(htmlOrCaption: string, fallback?: TelegramLogMeta): TelegramLogMeta {
  if (fallback) return fallback;
  const plain = stripHtmlForPreview(htmlOrCaption).toLowerCase();
  if (plain.includes('one-time login code') || plain.includes('your otp:')) {
    return {
      category: 'OTP_AUTH',
      title: 'One-Time Login OTP',
      redactPreview: '[One-time verification code redacted]',
    };
  }
  if (plain.includes('post-market 1-lot')) {
    return { category: 'POST_MARKET_REPORT', title: 'Post-Market 1-Lot Report' };
  }
  if (plain.includes('9:00 am') || plain.includes('token issue') || plain.includes('check ok')) {
    return { category: 'MORNING_TOKEN_CHECK', title: 'Morning Broker Token Check' };
  }
  if (plain.includes('opening bell') || plain.includes('top gap-ups')) {
    return { category: 'OPENING_BELL_BRIEF', title: 'Opening Bell Brief' };
  }
  if (plain.includes('pre-market battle plan')) {
    return { category: 'PRE_MARKET_BATTLE_PLAN', title: 'Pre-Market Battle Plan' };
  }
  if (plain.includes('tomorrow') && (plain.includes('outlook') || plain.includes('verdict'))) {
    return { category: 'TOMORROW_OUTLOOK', title: 'Tomorrow Market Outlook' };
  }
  if (plain.includes('target 2 hit') || plain.includes('target 1 hit') || plain.includes('stop-loss hit') || plain.includes('t2 hit') || plain.includes('t1 hit') || plain.includes('sl hit')) {
    return { category: 'EXIT_SL_T1_T2', title: 'SL / Target Hit Update' };
  }
  if (plain.includes('telegram connected')) {
    return { category: 'TEST_MESSAGE', title: 'Telegram Connection Test' };
  }
  if (plain.includes('buy ') || plain.includes('sell ')) {
    return { category: 'TRADE_ALERT', title: 'Trade Alert' };
  }
  return { category: 'OTHER', title: 'Telegram Message' };
}

function summarizeRecipientMask(targets: string[]): string {
  if (targets.length === 0) return 'none';
  if (targets.length === 1) return maskTelegramChatId(targets[0]);
  return `${targets.length} recipients`;
}

function trackTelegramLogWrite(entry: TelegramLogEntry) {
  const safe = dbInsertTelegramLog(entry).catch((err) => {
    console.error('Telegram audit log write failed:', err);
  });
  pendingTelegramLogWrites.add(safe);
  safe.finally(() => {
    pendingTelegramLogWrites.delete(safe);
  });
}

function recordTelegramAudit(params: {
  deliveryType: TelegramDeliveryType;
  htmlOrCaption: string;
  targets: string[];
  ok: boolean;
  deliveredCount: number;
  totalTargets: number;
  errorMessage?: string;
  logMeta?: TelegramLogMeta;
}) {
  const nowIso = new Date().toISOString();
  const sessionDate = toIstDateStrAlerts(nowIso);
  const meta = inferTelegramLogMeta(params.htmlOrCaption, params.logMeta);
  const preview = meta.redactPreview
    ? meta.redactPreview
    : stripHtmlForPreview(params.htmlOrCaption) || `[${params.deliveryType}]`;
  const titleLine = stripHtmlForPreview(params.htmlOrCaption.split('\n')[0] || '');
  const title = (meta.title || titleLine || meta.category).slice(0, 140);

  trackTelegramLogWrite({
    id: `tgl-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    sentAt: nowIso,
    sessionDate,
    monthKey: sessionDate.slice(0, 7),
    yearKey: sessionDate.slice(0, 4),
    category: meta.category,
    deliveryType: params.deliveryType,
    symbol: meta.symbol ?? null,
    contractLabel: meta.contractLabel ?? null,
    title,
    messagePreview: preview,
    recipientMask: summarizeRecipientMask(params.targets),
    ok: params.ok,
    deliveredCount: params.deliveredCount,
    totalTargets: params.totalTargets,
    errorMessage: params.errorMessage ? String(params.errorMessage).slice(0, 300) : null,
    relatedAlertId: meta.relatedAlertId ?? null,
  });
}

function toIstDateStrAlerts(iso: string): string {
  const ts = Date.parse(iso);
  const safe = Number.isNaN(ts) ? Date.now() : ts;
  return new Date(safe + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

async function drainTelegramQueue() {
  if (telegramQueueDraining) return;
  telegramQueueDraining = true;
  try {
    while (telegramQueue.length > 0) {
      const next = telegramQueue.shift()!;
      try {
        const res = await sendTelegramText(next.html, { logMeta: next.logMeta });
        next.onDone?.(res);
      } catch (err: any) {
        next.onDone?.({ ok: false, error: err?.message || 'Telegram queue send failed' });
      }
      if (telegramQueue.length > 0) {
        await new Promise((r) => setTimeout(r, TELEGRAM_QUEUE_SPACING_MS));
      }
    }
  } finally {
    telegramQueueDraining = false;
  }
}

export function enqueueTelegramAlertMessage(
  html: string,
  onDone?: (result: { ok: boolean; error?: string }) => void,
  logMeta?: TelegramLogMeta
) {
  telegramQueue.push({ html, onDone, logMeta });
  drainTelegramQueue().catch(() => {});
}

export async function flushTelegramQueue(timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while ((telegramQueue.length > 0 || telegramQueueDraining) && Date.now() < deadline) {
    if (!telegramQueueDraining && telegramQueue.length > 0) {
      drainTelegramQueue().catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

export function getPrimaryEnvChatIds(): string[] {
  const raw = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!raw) return [];
  const parts = raw
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set(parts));
}

function getTelegramCreds() {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const primaryChatIds = getPrimaryEnvChatIds();
  const recipients = getTelegramRecipients();
  const activeRecipientIds = recipients.filter((r) => r.active).map((r) => r.chatId);
  const targetChatIds = Array.from(new Set([...primaryChatIds, ...activeRecipientIds]));
  return {
    token,
    primaryChatIds,
    recipients,
    targetChatIds,
    configured: Boolean(token && targetChatIds.length > 0),
  };
}

export function maskTelegramChatId(chatId: string): string {
  const clean = String(chatId || '').trim();
  if (!clean) return '••••';
  if (clean.length <= 4) return '••••';
  const tail = clean.slice(-4);
  return `••••${tail}`;
}

export function getPrimaryTelegramOtpTarget(): {
  available: boolean;
  maskedChatId: string | null;
} {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const primaryIds = getPrimaryEnvChatIds();
  if (!token || primaryIds.length === 0) {
    return { available: false, maskedChatId: null };
  }
  return {
    available: true,
    maskedChatId: maskTelegramChatId(primaryIds[0]),
  };
}

export async function sendTelegramOtpToPrimary(
  code: string,
  expiresInMinutes: number
): Promise<{ ok: boolean; maskedChatId?: string; error?: string }> {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const primaryIds = getPrimaryEnvChatIds();
  if (!token) {
    return { ok: false, error: 'TELEGRAM_BOT_TOKEN is not configured in Settings → Secrets.' };
  }
  if (primaryIds.length === 0) {
    return { ok: false, error: 'Primary TELEGRAM_CHAT_ID is not configured in Settings → Secrets.' };
  }
  const primaryChatId = primaryIds[0];
  const maskedChatId = maskTelegramChatId(primaryChatId);
  const istTime = new Date().toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  });
  const html = [
    `<b>🔐 Vin's Market — One-Time Login Code</b>`,
    ``,
    `Your OTP: <code>${escapeHtml(code)}</code>`,
    ``,
    `Valid for <b>${expiresInMinutes} minutes</b> (single use only).`,
    `Requested at: ${escapeHtml(istTime)} IST`,
    ``,
    `<i>Never share this code with anyone. If you did not request it, you can safely ignore this message.</i>`,
  ].join('\n');

  const res = await deliverSingleTelegramMessage(token, primaryChatId, html);
  recordTelegramAudit({
    deliveryType: 'text',
    htmlOrCaption: html,
    targets: [primaryChatId],
    ok: res.ok,
    deliveredCount: res.ok ? 1 : 0,
    totalTargets: 1,
    errorMessage: res.error,
    logMeta: {
      category: 'OTP_AUTH',
      title: 'One-Time Login OTP',
      redactPreview: `[One-time verification code redacted · valid ${expiresInMinutes} min]`,
    },
  });
  if (!res.ok) {
    return { ok: false, maskedChatId, error: res.error || 'Could not deliver OTP to your primary Telegram chat.' };
  }
  return { ok: true, maskedChatId };
}

function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function istTimeLabel(iso: string): string {
  const d = new Date(new Date(iso).getTime() + 5.5 * 3600 * 1000);
  return `${d.toISOString().slice(11, 16)} IST`;
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatExpiryInfo(
  expiryIso: string | undefined,
  instrumentType: TriggeredAlert['instrumentType'],
  dteOverride?: number
): { shortUpper: string; pretty: string; cycleLabel: string; dteLabel: string } | null {
  if (!expiryIso || !/^\d{4}-\d{2}-\d{2}$/.test(expiryIso)) return null;
  const d = new Date(`${expiryIso}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return null;
  const day = String(d.getUTCDate()).padStart(2, '0');
  const mon = SHORT_MONTHS[d.getUTCMonth()];
  const yr = d.getUTCFullYear();
  const nextWeek = new Date(d.getTime() + 7 * 86400 * 1000);
  const isLastOfMonth = nextWeek.getUTCMonth() !== d.getUTCMonth();
  const cycleLabel = instrumentType === 'STOCK_OPT' ? 'Monthly' : isLastOfMonth ? 'Monthly' : 'Weekly';
  const dteVal = dteOverride != null && Number.isFinite(dteOverride) ? dteOverride : computeDaysToExpiry(expiryIso);
  const dteLabel = dteVal < 1 ? '0 DTE' : `${Math.round(dteVal)} DTE`;
  return {
    shortUpper: `${day} ${mon.toUpperCase()} ${yr}`,
    pretty: `${day} ${mon} ${yr}`,
    cycleLabel,
    dteLabel,
  };
}

function fmtInrPrice(n: number): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtRelPct(level: number, entry: number, decimals: number): string {
  if (!Number.isFinite(entry) || entry <= 0) return '';
  const diff = ((level - entry) / entry) * 100;
  return ` (${diff >= 0 ? '+' : ''}${diff.toFixed(decimals)}%)`;
}

function formatTelegramError(rawMsg: string, chatId?: string): string {
  const lower = rawMsg.toLowerCase();
  const botRef = lastTelegramBotUsername || 'your bot';
  if (lower.includes('chat not found')) {
    if (chatId?.startsWith('@')) {
      return `Chat not found for ${chatId} — personal @usernames cannot receive bot DMs (only public @channels work). Ask the user to tap Start on ${botRef}, then use Detect Users.`;
    }
    if (chatId?.startsWith('-')) {
      return `Group/Channel not found (${chatId}) — add ${botRef} to the group/channel (as Admin for channels) and check the -100 prefix.`;
    }
    return `Chat not found — ask this user to open ${botRef} in Telegram and tap Start first, and verify it's a numeric Chat ID (not a phone number).`;
  }
  if (lower.includes('blocked by the user')) {
    return `User blocked ${botRef} in Telegram — ask them to unblock and tap Start again.`;
  }
  if (lower.includes('user is deactivated')) {
    return 'This Telegram account has been deactivated.';
  }
  if (lower.includes('upgraded to a supergroup')) {
    return 'This group was upgraded to a Supergroup — use its new -100... Chat ID (run Detect Users to grab the updated ID).';
  }
  if (lower.includes('administrator rights') || lower.includes('not enough rights')) {
    return `Promote ${botRef} to Admin in this Group/Channel so it can send messages.`;
  }
  return rawMsg;
}

const chatSendChains = new Map<string, Promise<void>>();
const lastChatSendMs = new Map<string, number>();

async function paceChatSend<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
  const prev = chatSendChains.get(chatId) || Promise.resolve();
  const minGapMs = chatId.startsWith('-') ? 1200 : 250;
  let result!: T;
  let thrown: unknown = null;
  let hasError = false;

  const next = prev.then(async () => {
    const last = lastChatSendMs.get(chatId) || 0;
    const waitMs = minGapMs - (Date.now() - last);
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    try {
      result = await fn();
    } catch (err) {
      hasError = true;
      thrown = err;
    } finally {
      lastChatSendMs.set(chatId, Date.now());
    }
  });

  chatSendChains.set(
    chatId,
    next.catch(() => {})
  );
  await next;
  if (hasError) throw thrown;
  return result;
}

async function deliverSingleTelegramMessage(
  token: string,
  chatId: string,
  htmlText: string
): Promise<{ chatId: string; ok: boolean; error?: string }> {
  const maxAttempts = 4;
  let currentChatId = chatId;
  let migrated = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const { res, json } = await paceChatSend(currentChatId, async () => {
        const response = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: currentChatId,
            text: htmlText,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
          }),
          signal: AbortSignal.timeout(10000),
        });
        const body: any = await response.json().catch(() => ({}));
        return { res: response, json: body };
      });

      const migrateTo = json?.parameters?.migrate_to_chat_id;
      if (!res.ok && migrateTo != null && !migrated && attempt < maxAttempts - 1) {
        const newChatId = String(migrateTo).trim();
        migrated = true;
        migrateTelegramRecipientChatId(currentChatId, newChatId);
        currentChatId = newChatId;
        continue;
      }

      if (res.status === 429 && attempt < maxAttempts - 1) {
        const retrySec = Number(json?.parameters?.retry_after || 2);
        await new Promise((r) =>
          setTimeout(r, Math.min(35_000, Math.max(1000, retrySec * 1000 + 350)))
        );
        continue;
      }

      if (!res.ok || !json.ok) {
        const raw = String(json?.description || `Telegram HTTP ${res.status}`);
        const msg = formatTelegramError(raw, currentChatId);
        recordRecipientDeliveryStatus(currentChatId, false, msg);
        return { chatId: currentChatId, ok: false, error: msg };
      }
      recordRecipientDeliveryStatus(currentChatId, true);
      return { chatId: currentChatId, ok: true };
    } catch (err: any) {
      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        continue;
      }
      const msg = err?.message || 'Telegram request failed';
      recordRecipientDeliveryStatus(currentChatId, false, msg);
      return { chatId: currentChatId, ok: false, error: msg };
    }
  }
  return { chatId: currentChatId, ok: false, error: 'Telegram delivery failed after retries' };
}

export async function sendTelegramText(
  htmlText: string,
  options?: { targetChatId?: string; logMeta?: TelegramLogMeta }
): Promise<{ ok: boolean; error?: string; deliveredCount?: number; totalTargets?: number }> {
  const { token, targetChatIds } = getTelegramCreds();
  const explicit = options?.targetChatId ? String(options.targetChatId).trim() : '';
  const targets = explicit ? [explicit] : targetChatIds;

  if (!token) {
    const errMsg = 'Add TELEGRAM_BOT_TOKEN in AI Studio Settings → Secrets first.';
    recordTelegramAudit({
      deliveryType: 'text',
      htmlOrCaption: htmlText,
      targets,
      ok: false,
      deliveredCount: 0,
      totalTargets: targets.length,
      errorMessage: errMsg,
      logMeta: options?.logMeta,
    });
    return { ok: false, error: errMsg };
  }
  if (targets.length === 0) {
    const errMsg = 'Add at least one recipient Chat ID (via TELEGRAM_CHAT_ID Secret or the Multi-User Recipients list).';
    recordTelegramAudit({
      deliveryType: 'text',
      htmlOrCaption: htmlText,
      targets: [],
      ok: false,
      deliveredCount: 0,
      totalTargets: 0,
      errorMessage: errMsg,
      logMeta: options?.logMeta,
    });
    return {
      ok: false,
      error: errMsg,
      deliveredCount: 0,
      totalTargets: 0,
    };
  }

  let deliveredCount = 0;
  let firstError: string | undefined;

  for (let i = 0; i < targets.length; i += 5) {
    const batch = targets.slice(i, i + 5);
    const settled = await Promise.all(
      batch.map((chatId) => deliverSingleTelegramMessage(token, chatId, htmlText))
    );
    for (const r of settled) {
      if (r.ok) {
        deliveredCount++;
      } else if (!firstError && r.error) {
        firstError = r.error;
      }
    }
  }

  if (deliveredCount > 0) {
    lastTelegramSentAt = new Date().toISOString();
    lastTelegramError = null;
    recordTelegramAudit({
      deliveryType: 'text',
      htmlOrCaption: htmlText,
      targets,
      ok: true,
      deliveredCount,
      totalTargets: targets.length,
      errorMessage: deliveredCount < targets.length ? firstError : undefined,
      logMeta: options?.logMeta,
    });
    return {
      ok: true,
      deliveredCount,
      totalTargets: targets.length,
    };
  }

  lastTelegramError = firstError || 'Telegram delivery failed';
  recordTelegramAudit({
    deliveryType: 'text',
    htmlOrCaption: htmlText,
    targets,
    ok: false,
    deliveredCount: 0,
    totalTargets: targets.length,
    errorMessage: lastTelegramError,
    logMeta: options?.logMeta,
  });
  return {
    ok: false,
    error: lastTelegramError,
    deliveredCount: 0,
    totalTargets: targets.length,
  };
}

async function deliverSingleTelegramPhoto(
  token: string,
  chatId: string,
  imageBuffer: Buffer,
  captionHtml: string,
  filename: string,
  mimeType = 'image/png'
): Promise<{ chatId: string; ok: boolean; error?: string }> {
  const safeCaption = captionHtml.slice(0, 1020);
  const maxAttempts = 4;
  let currentChatId = chatId;
  let migrated = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const { res, json } = await paceChatSend(currentChatId, async () => {
        const form = new FormData();
        form.append('chat_id', currentChatId);
        form.append('photo', new Blob([new Uint8Array(imageBuffer)], { type: mimeType }), filename);
        if (safeCaption) {
          form.append('caption', safeCaption);
          form.append('parse_mode', 'HTML');
        }

        const response = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendPhoto`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(15000),
        });
        const body: any = await response.json().catch(() => ({}));
        return { res: response, json: body };
      });
      const migrateTo = json?.parameters?.migrate_to_chat_id;
      if (!res.ok && migrateTo != null && !migrated && attempt < maxAttempts - 1) {
        const newChatId = String(migrateTo).trim();
        migrated = true;
        migrateTelegramRecipientChatId(currentChatId, newChatId);
        currentChatId = newChatId;
        continue;
      }
      if (res.status === 429 && attempt < maxAttempts - 1) {
        const retrySec = Number(json?.parameters?.retry_after || 2);
        await new Promise((r) =>
          setTimeout(r, Math.min(35_000, Math.max(1000, retrySec * 1000 + 350)))
        );
        continue;
      }
      if (!res.ok || !json.ok) {
        const raw = String(json?.description || `Telegram HTTP ${res.status}`);
        const msg = formatTelegramError(raw, currentChatId);
        recordRecipientDeliveryStatus(currentChatId, false, msg);
        return { chatId: currentChatId, ok: false, error: msg };
      }
      recordRecipientDeliveryStatus(currentChatId, true);
      return { chatId: currentChatId, ok: true };
    } catch (err: any) {
      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        continue;
      }
      const msg = err?.message || 'Telegram photo upload failed';
      recordRecipientDeliveryStatus(currentChatId, false, msg);
      return { chatId: currentChatId, ok: false, error: msg };
    }
  }
  return { chatId: currentChatId, ok: false, error: 'Telegram photo upload failed after retries' };
}

export async function sendTelegramPhoto(
  imageBuffer: Buffer,
  captionHtml = '',
  options?: { filename?: string; mimeType?: string; targetChatId?: string; logMeta?: TelegramLogMeta }
): Promise<{ ok: boolean; error?: string; deliveredCount?: number; totalTargets?: number }> {
  const { token, targetChatIds } = getTelegramCreds();
  const explicit = options?.targetChatId ? String(options.targetChatId).trim() : '';
  const targets = explicit ? [explicit] : targetChatIds;
  const filename = options?.filename || 'report.png';

  if (!token) {
    const errMsg = 'Add TELEGRAM_BOT_TOKEN in AI Studio Settings → Secrets first.';
    recordTelegramAudit({
      deliveryType: 'photo',
      htmlOrCaption: captionHtml || filename,
      targets,
      ok: false,
      deliveredCount: 0,
      totalTargets: targets.length,
      errorMessage: errMsg,
      logMeta: options?.logMeta,
    });
    return { ok: false, error: errMsg };
  }
  if (targets.length === 0) {
    const errMsg = 'Add at least one recipient Chat ID (via TELEGRAM_CHAT_ID Secret or the Multi-User Recipients list).';
    recordTelegramAudit({
      deliveryType: 'photo',
      htmlOrCaption: captionHtml || filename,
      targets: [],
      ok: false,
      deliveredCount: 0,
      totalTargets: 0,
      errorMessage: errMsg,
      logMeta: options?.logMeta,
    });
    return {
      ok: false,
      error: errMsg,
      deliveredCount: 0,
      totalTargets: 0,
    };
  }

  let deliveredCount = 0;
  let firstError: string | undefined;

  for (let i = 0; i < targets.length; i += 5) {
    const batch = targets.slice(i, i + 5);
    const settled = await Promise.all(
      batch.map((chatId) =>
        deliverSingleTelegramPhoto(
          token,
          chatId,
          imageBuffer,
          captionHtml,
          filename,
          options?.mimeType || 'image/png'
        )
      )
    );
    for (const r of settled) {
      if (r.ok) {
        deliveredCount++;
      } else if (!firstError && r.error) {
        firstError = r.error;
      }
    }
  }

  if (deliveredCount > 0) {
    lastTelegramSentAt = new Date().toISOString();
    lastTelegramError = null;
    recordTelegramAudit({
      deliveryType: 'photo',
      htmlOrCaption: captionHtml || filename,
      targets,
      ok: true,
      deliveredCount,
      totalTargets: targets.length,
      errorMessage: deliveredCount < targets.length ? firstError : undefined,
      logMeta: options?.logMeta,
    });
    return { ok: true, deliveredCount, totalTargets: targets.length };
  }

  lastTelegramError = firstError || 'Telegram photo delivery failed';
  recordTelegramAudit({
    deliveryType: 'photo',
    htmlOrCaption: captionHtml || filename,
    targets,
    ok: false,
    deliveredCount: 0,
    totalTargets: targets.length,
    errorMessage: lastTelegramError,
    logMeta: options?.logMeta,
  });
  return {
    ok: false,
    error: lastTelegramError,
    deliveredCount: 0,
    totalTargets: targets.length,
  };
}

async function deliverSingleTelegramDocument(
  token: string,
  chatId: string,
  docBuffer: Buffer,
  captionHtml: string,
  filename: string,
  mimeType: string
): Promise<{ chatId: string; ok: boolean; error?: string }> {
  const safeCaption = captionHtml.slice(0, 1020);
  const maxAttempts = 4;
  let currentChatId = chatId;
  let migrated = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const { res, json } = await paceChatSend(currentChatId, async () => {
        const form = new FormData();
        form.append('chat_id', currentChatId);
        form.append('document', new Blob([new Uint8Array(docBuffer)], { type: mimeType }), filename);
        if (safeCaption) {
          form.append('caption', safeCaption);
          form.append('parse_mode', 'HTML');
        }
        const response = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendDocument`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(20000),
        });
        const body: any = await response.json().catch(() => ({}));
        return { res: response, json: body };
      });
      const migrateTo = json?.parameters?.migrate_to_chat_id;
      if (!res.ok && migrateTo != null && !migrated && attempt < maxAttempts - 1) {
        const newChatId = String(migrateTo).trim();
        migrated = true;
        migrateTelegramRecipientChatId(currentChatId, newChatId);
        currentChatId = newChatId;
        continue;
      }
      if (res.status === 429 && attempt < maxAttempts - 1) {
        const retrySec = Number(json?.parameters?.retry_after || 2);
        await new Promise((r) =>
          setTimeout(r, Math.min(35_000, Math.max(1000, retrySec * 1000 + 350)))
        );
        continue;
      }
      if (!res.ok || !json.ok) {
        const raw = String(json?.description || `Telegram HTTP ${res.status}`);
        const msg = formatTelegramError(raw, currentChatId);
        recordRecipientDeliveryStatus(currentChatId, false, msg);
        return { chatId: currentChatId, ok: false, error: msg };
      }
      recordRecipientDeliveryStatus(currentChatId, true);
      return { chatId: currentChatId, ok: true };
    } catch (err: any) {
      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        continue;
      }
      const msg = err?.message || 'Telegram document upload failed';
      recordRecipientDeliveryStatus(currentChatId, false, msg);
      return { chatId: currentChatId, ok: false, error: msg };
    }
  }
  return { chatId: currentChatId, ok: false, error: 'Telegram document upload failed after retries' };
}

export async function sendTelegramDocument(
  docBuffer: Buffer,
  captionHtml = '',
  options?: { filename?: string; mimeType?: string; targetChatId?: string; logMeta?: TelegramLogMeta }
): Promise<{ ok: boolean; error?: string; deliveredCount?: number; totalTargets?: number }> {
  const { token, targetChatIds } = getTelegramCreds();
  const explicit = options?.targetChatId ? String(options.targetChatId).trim() : '';
  const targets = explicit ? [explicit] : targetChatIds;
  const filename = options?.filename || 'report.pdf';
  const mimeType = options?.mimeType || 'application/octet-stream';

  if (!token) {
    const errMsg = 'Add TELEGRAM_BOT_TOKEN in AI Studio Settings → Secrets first.';
    recordTelegramAudit({
      deliveryType: 'document',
      htmlOrCaption: captionHtml || filename,
      targets,
      ok: false,
      deliveredCount: 0,
      totalTargets: targets.length,
      errorMessage: errMsg,
      logMeta: options?.logMeta,
    });
    return { ok: false, error: errMsg };
  }
  if (targets.length === 0) {
    const errMsg = 'Add at least one recipient Chat ID (via TELEGRAM_CHAT_ID Secret or the Multi-User Recipients list).';
    recordTelegramAudit({
      deliveryType: 'document',
      htmlOrCaption: captionHtml || filename,
      targets: [],
      ok: false,
      deliveredCount: 0,
      totalTargets: 0,
      errorMessage: errMsg,
      logMeta: options?.logMeta,
    });
    return { ok: false, error: errMsg, deliveredCount: 0, totalTargets: 0 };
  }

  let deliveredCount = 0;
  let firstError: string | undefined;

  for (let i = 0; i < targets.length; i += 5) {
    const batch = targets.slice(i, i + 5);
    const settled = await Promise.all(
      batch.map((chatId) =>
        deliverSingleTelegramDocument(token, chatId, docBuffer, captionHtml, filename, mimeType)
      )
    );
    for (const r of settled) {
      if (r.ok) {
        deliveredCount++;
      } else if (!firstError && r.error) {
        firstError = r.error;
      }
    }
  }

  if (deliveredCount > 0) {
    lastTelegramSentAt = new Date().toISOString();
    lastTelegramError = null;
    recordTelegramAudit({
      deliveryType: 'document',
      htmlOrCaption: captionHtml || filename,
      targets,
      ok: true,
      deliveredCount,
      totalTargets: targets.length,
      errorMessage: deliveredCount < targets.length ? firstError : undefined,
      logMeta: options?.logMeta,
    });
    return { ok: true, deliveredCount, totalTargets: targets.length };
  }

  lastTelegramError = firstError || 'Telegram document delivery failed';
  recordTelegramAudit({
    deliveryType: 'document',
    htmlOrCaption: captionHtml || filename,
    targets,
    ok: false,
    deliveredCount: 0,
    totalTargets: targets.length,
    errorMessage: lastTelegramError,
    logMeta: options?.logMeta,
  });
  return {
    ok: false,
    error: lastTelegramError,
    deliveredCount: 0,
    totalTargets: targets.length,
  };
}

const RULE_CONFLUENCE_WEIGHT: Partial<Record<AlertCategory, number>> = {
  DS_ZONE: 2,
  ORB_VWAP: 2,
  SWING_VCP: 2,
  MOMENTUM: 1,
  OPTION_OI: 1,
  OPTION_SIGNAL: 1,
};

const DAILY_LEVEL_CATEGORIES = new Set<AlertCategory>(['DS_ZONE', 'SWING_VCP']);
const INTRADAY_CONFLUENCE_WINDOW_MS = 60 * 60 * 1000; // 60 min freshness for intraday rules
const CROSS_CHECK_COOLDOWN_MS = 60 * 1000; // Re-verify still-pending symbols every 60s
const MAX_CROSS_CHECKS_PER_SCAN = 6;

type ConfluenceGrade = 'A' | 'A+';
const sentConfluenceTier = new Map<string, ConfluenceGrade>();
const pendingTgIds = new Set<string>();
const crossCheckCooldown = new Map<string, number>();

function resolveDirectionalBias(
  a: Pick<TriggeredAlert, 'side' | 'instrumentType' | 'optionType'>
): 'BUY' | 'SELL' {
  const isOpt = a.instrumentType === 'INDEX_OPT' || a.instrumentType === 'STOCK_OPT';
  if (isOpt && a.optionType) {
    if (a.optionType === 'CE') return a.side === 'BUY' ? 'BUY' : 'SELL';
    if (a.optionType === 'PE') return a.side === 'BUY' ? 'SELL' : 'BUY';
  }
  return a.side;
}

function scoreCategorySet(cats: Set<AlertCategory>): number {
  let total = 0;
  for (const c of cats) {
    total += RULE_CONFLUENCE_WEIGHT[c] ?? 0;
  }
  return total;
}

function isWithinConfluenceWindow(a: TriggeredAlert, refTimeMs: number): boolean {
  if (DAILY_LEVEL_CATEGORIES.has(a.category)) return true;
  const t = new Date(a.time).getTime();
  if (!Number.isFinite(t)) return false;
  return Math.abs(refTimeMs - t) <= INTRADAY_CONFLUENCE_WINDOW_MS;
}

type ConfluenceResult = {
  allow: boolean;
  reason:
    | 'conflict'
    | 'below_threshold'
    | 'missing_ds_zone'
    | 'already_sent_a'
    | 'already_sent_aplus'
    | 'confluence_met'
    | 'upgrade_aplus';
  score: number;
  ruleCount: number;
  grade: ConfluenceGrade;
  confluenceKey: string;
  prevTier?: ConfluenceGrade;
  sameDirCats: Set<AlertCategory>;
  activeSameDir: TriggeredAlert[];
};

function evaluateTelegramConfluence(
  sessionDate: string,
  sym: string,
  dir: 'BUY' | 'SELL',
  refTimeIso?: string
): ConfluenceResult {
  const normSym = sym.toUpperCase();
  const confluenceKey = `${sessionDate}:${normSym}:${dir}`;
  const refTimeMs = refTimeIso ? new Date(refTimeIso).getTime() : Date.now();

  // Merge live RAM alerts with full journal history (deduped by id) so busy days never lose confluence context
  const daySymMap = new Map<string, TriggeredAlert>();
  for (const a of getJournalAlerts()) {
    if (
      !a.isExitAlert &&
      a.category !== 'CUSTOM' &&
      (a.sessionDate || toIstDateStrAlerts(a.time)) === sessionDate &&
      (a.sym || '').toUpperCase() === normSym
    ) {
      daySymMap.set(a.id, a);
    }
  }
  for (const a of alerts) {
    if (
      !a.isExitAlert &&
      a.category !== 'CUSTOM' &&
      (a.sessionDate || toIstDateStrAlerts(a.time)) === sessionDate &&
      (a.sym || '').toUpperCase() === normSym
    ) {
      daySymMap.set(a.id, a);
    }
  }
  const allTodaySym = Array.from(daySymMap.values());

  // Only pair rules within hybrid freshness window (daily levels stay valid full session; intraday rules within 60 min)
  const matching = allTodaySym.filter((a) => isWithinConfluenceWindow(a, refTimeMs));

  const buyCats = new Set<AlertCategory>();
  const sellCats = new Set<AlertCategory>();
  for (const a of matching) {
    const bias = resolveDirectionalBias(a);
    if (bias === 'BUY') buyCats.add(a.category);
    else sellCats.add(a.category);
  }

  const sameCats = dir === 'BUY' ? buyCats : sellCats;
  const activeSameDir = matching.filter((a) => resolveDirectionalBias(a) === dir);
  const ruleCount = sameCats.size;
  const score = scoreCategorySet(sameCats);
  const grade: ConfluenceGrade = score >= 4 ? 'A+' : 'A';

  if (buyCats.size > 0 && sellCats.size > 0) {
    return { allow: false, reason: 'conflict', score, ruleCount, grade, confluenceKey, sameDirCats: sameCats, activeSameDir };
  }

  // Stocks-only DZ/SZ Anchor Mode: require DS_ZONE + at least 1 agreeing rule from the other 5 (indices exempt)
  const mode = resolveTelegramAlertMode();
  const needDsAnchor = mode === 'DZ_SZ_ANCHOR' && !isIndexSymbol(normSym);
  if (needDsAnchor && !sameCats.has('DS_ZONE')) {
    return { allow: false, reason: 'missing_ds_zone', score, ruleCount, grade, confluenceKey, sameDirCats: sameCats, activeSameDir };
  }

  if (ruleCount < 2 || score < 3) {
    return { allow: false, reason: 'below_threshold', score, ruleCount, grade, confluenceKey, sameDirCats: sameCats, activeSameDir };
  }

  // Seed prior sent tier across the full session day (prevents duplicate tickets after restarts)
  let prevTier = sentConfluenceTier.get(confluenceKey);
  if (!prevTier) {
    const allSameDir = allTodaySym.filter((a) => resolveDirectionalBias(a) === dir);
    const sentRows = allSameDir.filter((a) => a.telegramSent || pendingTgIds.has(a.id));
    if (sentRows.length > 0) {
      let maxSentScore = 0;
      for (const s of sentRows) {
        const sMs = new Date(s.time).getTime();
        const catsAtSend = new Set<AlertCategory>();
        for (const a of allSameDir) {
          if (a.time <= s.time && isWithinConfluenceWindow(a, sMs)) catsAtSend.add(a.category);
        }
        const sc = scoreCategorySet(catsAtSend);
        if (sc > maxSentScore) maxSentScore = sc;
      }
      prevTier = maxSentScore >= 4 ? 'A+' : 'A';
      sentConfluenceTier.set(confluenceKey, prevTier);
    }
  }

  if (prevTier === 'A+') {
    return { allow: false, reason: 'already_sent_aplus', score, ruleCount, grade, confluenceKey, prevTier, sameDirCats: sameCats, activeSameDir };
  }
  if (prevTier === 'A' && grade === 'A') {
    return { allow: false, reason: 'already_sent_a', score, ruleCount, grade, confluenceKey, prevTier, sameDirCats: sameCats, activeSameDir };
  }

  return {
    allow: true,
    reason: prevTier === 'A' ? 'upgrade_aplus' : 'confluence_met',
    score,
    ruleCount,
    grade,
    confluenceKey,
    prevTier,
    sameDirCats: sameCats,
    activeSameDir,
  };
}

function dispatchTelegramDraft3Ticket(
  item: TriggeredAlert,
  confluenceScoreLine: string | null,
  confluenceKeyToCommit: string | null,
  prevConfluenceTier: ConfluenceGrade | undefined,
  tgMeta?: { dte?: number; timeStopMin?: number | null; oneLotCapital?: number },
  chartMeta?: { matchedRules?: string[]; zone?: DemandSupplyZone | null; candles?: Candle[] }
): void {
  const isOpt = item.instrumentType === 'INDEX_OPT' || item.instrumentType === 'STOCK_OPT';
  const displayLabel = item.contractLabel || item.sym;
  const entry = item.entryPrice && item.entryPrice > 0 ? item.entryPrice : item.ltp;
  const pctDecimals = isOpt ? 1 : 2;
  const sideIcon = item.side === 'BUY' ? '🟢' : '🔴';
  const exitPrefix = item.isExitAlert ? 'EXIT · ' : '';

  let headerLine: string;
  const lines: string[] = [];

  if (isOpt) {
    const optWord = item.optionType === 'CE' ? 'CALL' : item.optionType === 'PE' ? 'PUT' : 'OPTION';
    const expInfo = formatExpiryInfo(item.expiry, item.instrumentType, tgMeta?.dte);
    const contractText =
      expInfo && item.strike && item.optionType
        ? `${item.sym} ${expInfo.shortUpper} ${item.strike} ${item.optionType}`
        : displayLabel;
    headerLine = `<b>${sideIcon} ${exitPrefix}${item.side} ${optWord} · ${escapeHtml(contractText)}</b>`;
    lines.push(headerLine);
    if (expInfo) {
      lines.push(`Expiry: <b>${expInfo.pretty}</b> · ${expInfo.cycleLabel} (${expInfo.dteLabel})`);
    } else if (item.expiry) {
      lines.push(`Expiry: <b>${escapeHtml(item.expiry)}</b>`);
    }
    const lotText = item.lotSize
      ? item.side === 'SELL' && tgMeta?.oneLotCapital && tgMeta.oneLotCapital > 0
        ? ` | 1 Lot: ${item.lotSize} (Margin ~₹${Math.round(tgMeta.oneLotCapital).toLocaleString('en-IN')})`
        : ` | 1 Lot: ${item.lotSize} (₹${Math.round(entry * item.lotSize).toLocaleString('en-IN')})`
      : '';
    lines.push(`Entry: <b>₹${fmtInrPrice(entry)}</b>${lotText}`);
  } else {
    const pctStr = `${item.pct >= 0 ? '+' : ''}${item.pct.toFixed(2)}%`;
    headerLine = `<b>${sideIcon} ${exitPrefix}${item.side} EQUITY · ${escapeHtml(displayLabel)}</b>`;
    lines.push(headerLine);
    lines.push(`Entry: <b>₹${fmtInrPrice(entry)}</b> (${pctStr})`);
  }

  if (!item.isExitAlert) {
    if (item.stopLoss && item.stopLoss > 0) {
      lines.push(`SL: ₹${fmtInrPrice(item.stopLoss)}${fmtRelPct(item.stopLoss, entry, pctDecimals)}`);
    }
    if (item.target1 && item.target1 > 0) {
      lines.push(`T1: ₹${fmtInrPrice(item.target1)}${fmtRelPct(item.target1, entry, pctDecimals)}`);
    }
    if (item.target2 && item.target2 > 0) {
      lines.push(`T2: ₹${fmtInrPrice(item.target2)}${fmtRelPct(item.target2, entry, pctDecimals)}`);
    }
    if (isOpt && tgMeta?.timeStopMin && tgMeta.timeStopMin > 0) {
      lines.push(`Time-Stop: ${tgMeta.timeStopMin} min`);
    }
  }

  if (confluenceScoreLine) {
    lines.push(confluenceScoreLine);
  }
  lines.push(`Time: ${istTimeLabel(item.time)}`);
  const msg = lines.join('\n');

  const logCat: TelegramLogCategory = item.isExitAlert
    ? 'EXIT_SL_T1_T2'
    : item.category === 'CUSTOM'
      ? 'CUSTOM_ALERT'
      : 'TRADE_ALERT';

  const logMeta: TelegramLogMeta = {
    category: logCat,
    symbol: item.sym,
    contractLabel: displayLabel,
    title: `${item.side} ${displayLabel} · ${item.title}`.slice(0, 140),
    relatedAlertId: item.id,
  };

  pendingTgIds.add(item.id);
  const finishDelivery = (ok: boolean) => {
    pendingTgIds.delete(item.id);
    if (ok) {
      item.telegramSent = true;
      updateJournalTelegramSent([item.id], true);
    } else if (confluenceKeyToCommit) {
      if (prevConfluenceTier) {
        sentConfluenceTier.set(confluenceKeyToCommit, prevConfluenceTier);
      } else {
        sentConfluenceTier.delete(confluenceKeyToCommit);
      }
    }
  };

  const canAttachZoneChart =
    !item.isExitAlert &&
    item.category !== 'CUSTOM' &&
    !isIndexSymbol(item.sym) &&
    Boolean(chartMeta?.zone) &&
    Boolean(chartMeta?.candles && chartMeta.candles.length >= 10);

  if (canAttachZoneChart && chartMeta?.zone && chartMeta?.candles) {
    try {
      const png = renderZoneAlertChartPng({
        sym: item.sym,
        side: item.side,
        candles: chartMeta.candles,
        zone: chartMeta.zone,
        entryPrice: entry,
        stopLoss: item.stopLoss,
        target1: item.target1,
        target2: item.target2,
        scoreLine: confluenceScoreLine,
        matchedRules: chartMeta.matchedRules,
        contractLabel: displayLabel,
      });
      if (png && png.length > 0) {
        sendTelegramPhoto(png, msg, {
          filename: `${item.sym.toLowerCase().replace(/[^a-z0-9_-]/g, '')}-zone-alert.png`,
          logMeta,
        })
          .then((res) => finishDelivery(Boolean(res.ok)))
          .catch(() => {
            enqueueTelegramAlertMessage(msg, (sent) => finishDelivery(sent.ok), logMeta);
          });
        return;
      }
    } catch {
      // Seamless fallback to text ticket below
    }
  }

  enqueueTelegramAlertMessage(msg, (sent) => finishDelivery(sent.ok), logMeta);
}

async function emitAlert(
  dedupeKey: string,
  payload: Omit<TriggeredAlert, 'id' | 'time' | 'telegramSent'>,
  bypassCooldown = false,
  skipLiveTelegram: boolean | (() => boolean) = false,
  customTimeIso?: string,
  tgMeta?: { dte?: number; timeStopMin?: number | null; oneLotCapital?: number }
): Promise<TriggeredAlert | null> {
  const now = Date.now();
  const prev = cooldowns.get(dedupeKey);
  if (!bypassCooldown && prev && now - prev < COOLDOWN_MS) {
    return null;
  }

  const time = customTimeIso || new Date(now).toISOString();
  const sessionDate = toIstDateStrAlerts(time);
  const label = payload.contractLabel || payload.sym;
  const dupExists = alerts.some((a) => {
    if (a.time === time && (a.contractLabel || a.sym) === label && a.side === payload.side) {
      return true;
    }
    if (
      !bypassCooldown &&
      !payload.isExitAlert &&
      !a.isExitAlert &&
      (a.sessionDate || toIstDateStrAlerts(a.time)) === sessionDate &&
      (a.contractLabel || a.sym) === label &&
      a.side === payload.side &&
      a.category === payload.category
    ) {
      return true;
    }
    return false;
  });
  if (dupExists) return null;

  cooldowns.set(dedupeKey, now);

  const shouldSkipLiveTg = typeof skipLiveTelegram === 'function' ? skipLiveTelegram() : skipLiveTelegram;
  const item: TriggeredAlert = {
    id: crypto.randomUUID(),
    ...payload,
    time,
    sessionDate,
    telegramSent: false,
  };

  alerts.unshift(item);
  if (alerts.length > MAX_ALERTS) alerts.length = MAX_ALERTS;
  recordAlertInJournal(item);

  // One unified Draft 3 Trader Ticket per stock/day via multi-rule confluence (CUSTOM & exits bypass)
  if (!shouldSkipLiveTg && config.telegramEnabled && getTelegramCreds().configured) {
    const bypassConfluence = Boolean(payload.isExitAlert) || payload.category === 'CUSTOM';
    let confluenceScoreLine: string | null = null;
    let confluenceKeyToCommit: string | null = null;
    let prevConfluenceTier: ConfluenceGrade | undefined;

    let chartMeta: { matchedRules?: string[]; zone?: DemandSupplyZone | null; candles?: Candle[] } | undefined;
    const mode = resolveTelegramAlertMode();
    if (!bypassConfluence) {
      const dirBias = resolveDirectionalBias(payload);
      let matchedRulesForChart: string[] = [payload.category];

      if (mode !== 'ALL_RULES') {
        const cf = evaluateTelegramConfluence(sessionDate, payload.sym, dirBias, time);
        if (!cf.allow) {
          return item;
        }
        confluenceScoreLine = `Score: ${cf.score} pts (${cf.grade})`;
        confluenceKeyToCommit = cf.confluenceKey;
        prevConfluenceTier = cf.prevTier;
        sentConfluenceTier.set(cf.confluenceKey, cf.grade);
        matchedRulesForChart = Array.from(cf.sameDirCats);
      }

      if (!isIndexSymbol(payload.sym)) {
        const cached = dsZoneMemo.get(payload.sym.toUpperCase());
        if (cached && cached.candles.length >= 10) {
          const wantedType = dirBias === 'BUY' ? 'demand' : 'supply';
          const refPx = payload.entryPrice && payload.entryPrice > 0 ? payload.entryPrice : payload.ltp;
          const activeZones = cached.zones.filter(
            (z) => z.type === wantedType && (z.status === 'Fresh' || z.status === 'Tested')
          );
          const matchedZone =
            activeZones
              .filter((z) =>
                dirBias === 'BUY'
                  ? refPx >= z.distal * 0.99 && refPx <= z.proximal * 1.03
                  : refPx <= z.distal * 1.01 && refPx >= z.proximal * 0.97
              )
              .sort((a, b) => b.score - a.score)[0] ||
            activeZones.sort((a, b) => b.score - a.score)[0] ||
            null;
          chartMeta = {
            matchedRules: matchedRulesForChart,
            zone: matchedZone,
            candles: cached.candles,
          };
        }
      }
    }

    dispatchTelegramDraft3Ticket(
      item,
      confluenceScoreLine,
      confluenceKeyToCommit,
      prevConfluenceTier,
      tgMeta,
      chartMeta
    );
  }

  return item;
}

async function resolveSession0930Anchor(sym: string, sessionDateIst: string): Promise<{ timeIso: string; price: number } | null> {
  try {
    const { candles } = await fetchCandles(sym, '5m');
    const sessionBars = candles.filter(
      (c) => new Date((c.time + 5.5 * 3600) * 1000).toISOString().slice(0, 10) === sessionDateIst
    );
    if (!sessionBars.length) return null;
    // Target 09:30 IST (04:00 UTC) post-ORB bar, or 3rd bar of the session
    const targetSec = Math.floor(Date.parse(`${sessionDateIst}T04:00:00.000Z`) / 1000);
    const bar = sessionBars.find((b) => b.time >= targetSec) || sessionBars[Math.min(2, sessionBars.length - 1)];
    if (!bar || !bar.close) return null;
    return {
      timeIso: new Date(bar.time * 1000).toISOString(),
      price: Math.round(bar.close * 100) / 100,
    };
  } catch {
    return null;
  }
}

function getIstMinsNow(): number {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

function isAfterOpeningRangeIst(): boolean {
  const mins = getIstMinsNow();
  // Wait for 09:15–09:30 IST opening range candle volatility to settle before automated trade alerts
  return mins >= 9 * 60 + 30 && mins < 15 * 60 + 30;
}

export async function runAlertScan(options?: { manual?: boolean }): Promise<{ newAlerts: TriggeredAlert[] }> {
  await ensureAlertsHydrated();
  if (scanInProgress) return { newAlerts: [] };
  scanInProgress = true;
  const newAlerts: TriggeredAlert[] = [];
  const marketStatusNow = getMarketStatus();
  const marketClosedManual = Boolean(options?.manual) && marketStatusNow === 'closed';
  const todayIst = toIstDateStrAlerts(new Date().toISOString());
  // Block automated trade alerts during 09:00–09:29 IST (pre-open auction + first 15m whipsaw) and after 14:45 IST (late-day chop / theta crush)
  const istMinsNow = getIstMinsNow();
  const inOpeningCooloff =
    !marketClosedManual && (marketStatusNow === 'pre-open' || (marketStatusNow === 'open' && !isAfterOpeningRangeIst()));
  const pastEntryCutoff = !marketClosedManual && marketStatusNow === 'open' && istMinsNow >= 14 * 60 + 45;
  const blockNewEntries = inOpeningCooloff || pastEntryCutoff;
  let offHoursSessionDate: string | null = null;
  const anchorCache = new Map<string, { timeIso: string; price: number } | null>();

  const DAILY_CAPS = {
    MOMENTUM: 6,
    SWING_VCP: 4,
    OPTION_OI: 2,
    ORB_VWAP: 8,
    OPTION_SIGNAL: 6,
    INDEX_OPT: 2,
    DS_ZONE: 4,
  } as const;

  const countToday = (category: AlertCategory, instrumentType?: TriggeredAlert['instrumentType']) =>
    alerts.filter(
      (a) =>
        !a.isExitAlert &&
        (a.sessionDate || toIstDateStrAlerts(a.time)) === todayIst &&
        a.category === category &&
        (!instrumentType || a.instrumentType === instrumentType) &&
        (marketClosedManual || a.telegramSent || pendingTgIds.has(a.id))
    ).length;

  const getAnchor = async (sym: string) => {
    if (!marketClosedManual || !offHoursSessionDate) return null;
    if (!anchorCache.has(sym)) {
      anchorCache.set(sym, await resolveSession0930Anchor(sym, offHoursSessionDate));
    }
    return anchorCache.get(sym) || null;
  };

  // Every live stock/option alert gets its own separate Telegram message (never batched)
  const shouldThrottleLiveTg = () => marketClosedManual;
  const newlyTriggeredSyms = new Map<string, { sym: string; dir: 'BUY' | 'SELL' }>();
  let scanSwingSummary: Awaited<ReturnType<typeof getSwingLabSummary>> | null = null;
  let scanOptResult: Awaited<ReturnType<typeof getOptionBuySellSignals>> | null = null;
  const trackCreated = (created: TriggeredAlert | null) => {
    if (!created) return;
    newAlerts.push(created);
    if (!created.isExitAlert && created.category !== 'CUSTOM') {
      const dir = resolveDirectionalBias(created);
      newlyTriggeredSyms.set(`${created.sym.toUpperCase()}:${dir}`, { sym: created.sym.toUpperCase(), dir });
    }
  };

  if (marketClosedManual) {
    try {
      const nifty5m = await fetchCandles('NIFTY', '5m');
      const lastBar = nifty5m.candles[nifty5m.candles.length - 1];
      if (lastBar) {
        offHoursSessionDate = new Date((lastBar.time + 5.5 * 3600) * 1000).toISOString().slice(0, 10);
      }
    } catch {
      offHoursSessionDate = null;
    }
  }

  try {
    const [sm, lotMap] = await Promise.all([
      getSmartMoneySnapshot(),
      getFnoLotSizeMap().catch(() => new Map<string, number>()),
    ]);
    lastScanAt = new Date().toISOString();
    const resolveLot = (sym: string, ltp: number) =>
      lotMap.get(sym) || FALLBACK_FNO_LOTS[sym] || Math.max(1, Math.round(100_000 / Math.max(1, ltp)));

    const quoteBySym = new Map<
      string,
      { name: string; sector: string; ltp: number; pct: number; fromOpen: number; high: number; low: number }
    >();

    for (const ix of sm.indices) {
      quoteBySym.set(ix.symbol, {
        name: ix.label,
        sector: 'Index',
        ltp: ix.ltp,
        pct: ix.pct,
        fromOpen: ix.pct,
        high: ix.high,
        low: ix.low,
      });
    }
    for (const st of sm.stocks) {
      quoteBySym.set(st.sym, {
        name: st.name,
        sector: st.sector,
        ltp: st.ltp,
        pct: st.pct,
        fromOpen: st.fromOpen,
        high: st.high,
        low: st.low,
      });
    }

    const niftyPct = quoteBySym.get('NIFTY')?.pct ?? 0;
    const isMarketAligned = (side: AlertSide) => (side === 'BUY' ? niftyPct > -0.5 : niftyPct < 0.5);

    const round2 = (n: number) => Math.round(n * 100) / 100;
    const computeEquityAdaptiveLevels = (params: {
      side: AlertSide;
      entry: number;
      mode: 'MOMENTUM' | 'ORB_VWAP' | 'OPTION_OI';
      high?: number;
      low?: number;
      vwap?: number;
      orbHigh?: number;
      orbLow?: number;
    }) => {
      const { side, entry, mode } = params;
      const dir = side === 'BUY' ? 1 : -1;
      const hasRange = params.high != null && params.low != null && params.high > params.low && params.low > 0;
      const dayRange = hasRange
        ? params.high! - params.low!
        : entry * (mode === 'OPTION_OI' ? 0.006 : 0.012);

      let risk: number;
      let label: string;

      if (mode === 'ORB_VWAP' && params.orbHigh && params.orbLow && params.orbHigh >= params.orbLow) {
        const orbRange = Math.max(entry * 0.002, params.orbHigh - params.orbLow);
        const orbMid = (params.orbHigh + params.orbLow) / 2;
        const vwapAnchor = params.vwap && params.vwap > 0 ? params.vwap : orbMid;
        const buf = entry * 0.0012;
        const structStop = side === 'BUY' ? Math.min(vwapAnchor, orbMid) - buf : Math.max(vwapAnchor, orbMid) + buf;
        const rawRisk = side === 'BUY' ? entry - structStop : structStop - entry;
        const minRisk = Math.max(entry * 0.0035, orbRange * 0.35);
        const maxRisk = Math.min(entry * 0.03, Math.max(entry * 0.018, dayRange * 0.55));
        risk = Math.max(minRisk, Math.min(maxRisk, rawRisk > 0 ? rawRisk : orbRange * 0.6));
        label = 'SL: ORB/VWAP';
      } else if (mode === 'OPTION_OI') {
        risk = Math.max(entry * 0.0025, Math.min(entry * 0.0095, dayRange * 0.32));
        label = 'SL: Index-Range';
      } else {
        const minRisk = Math.max(entry * 0.0045, dayRange * 0.22);
        const maxRisk = Math.min(entry * 0.022, Math.max(entry * 0.008, dayRange * 0.45));
        risk = Math.max(minRisk, Math.min(maxRisk, dayRange * 0.32));
        label = 'SL: Range-Vol';
      }

      const stopLoss = round2(Math.max(0.05, entry - dir * risk));
      const target1 = round2(Math.max(0.05, entry + dir * risk * 1.5));
      const target2 = round2(Math.max(0.05, entry + dir * risk * 2.5));
      const riskPct = entry > 0 ? (risk / entry) * 100 : 0;
      return {
        stopLoss,
        target1,
        target2,
        note: `${label} · Risk ${riskPct.toFixed(2)}% · R:R 1:1.5 / 1:2.5`,
      };
    };

    // 1. Evaluate custom user price alerts (BUY ABOVE / SELL BELOW)
    for (const rule of rules) {
      if (!rule.active) continue;
      const q = quoteBySym.get(rule.sym);
      if (!q || !q.ltp) continue;
      const hit =
        (rule.condition === 'ABOVE' && q.ltp >= rule.targetPrice) ||
        (rule.condition === 'BELOW' && q.ltp <= rule.targetPrice);
      if (hit) {
        rule.active = false;
        rule.triggeredAt = new Date().toISOString();
        dbUpsertCustomRule(rule).catch((err) => console.error('Rule trigger save failed:', err));
        const created = await emitAlert(
          `custom:${rule.id}`,
          {
            sym: rule.sym,
            name: q.name,
            sector: q.sector,
            side: rule.side,
            category: 'CUSTOM',
            title: `${rule.side} ${rule.condition === 'ABOVE' ? 'Above' : 'Below'} ₹${rule.targetPrice.toLocaleString('en-IN')}`,
            detail: rule.note || `Live price reached ₹${q.ltp.toLocaleString('en-IN')}`,
            ltp: q.ltp,
            pct: q.pct,
            fromOpen: q.fromOpen,
            source: sm.source,
          },
          true
        );
        if (created) newAlerts.push(created);
      }
    }

    // 1b. Early 09:20–09:29 IST confirmed equity entries strictly for today's Gap + Zone Watchlist (max 3/day)
    const inEarlyGapZoneWindow =
      !marketClosedManual && marketStatusNow === 'open' && istMinsNow >= 9 * 60 + 20 && istMinsNow < 9 * 60 + 30;
    if (inEarlyGapZoneWindow && config.autoDemandSupply) {
      let dsEarlyCount = countToday('DS_ZONE');
      if (dsEarlyCount < EARLY_GAP_ZONE_DAILY_CAP) {
        if (gapZoneWatchDate !== todayIst || gapZoneWatchlist.length === 0) {
          await buildAndStoreGapZoneWatchlist({ force: true }).catch(() => []);
        }
        const pendingWatch = gapZoneWatchlist.filter((w) => !w.triggered && w.dateStr === todayIst);
        const firstBarTargetSec = Math.floor(Date.parse(`${todayIst}T03:45:00.000Z`) / 1000); // 09:15 IST
        for (const w of pendingWatch) {
          if (dsEarlyCount >= EARLY_GAP_ZONE_DAILY_CAP) break;
          if (!isMarketAligned(w.side)) continue;
          const q = quoteBySym.get(w.sym);
          if (!q || !q.ltp) continue;
          try {
            const bars = isActiveBrokerRealtime()
              ? (await fetchActiveBrokerIntradayCandles(w.sym, '5m')) || (await fetchCandles(w.sym, '5m')).candles
              : (await fetchCandles(w.sym, '5m')).candles;
            const firstBar = bars.find(
              (b) => toIstDateStrAlerts(new Date(b.time * 1000).toISOString()) === todayIst && b.time >= firstBarTargetSec
            );
            if (!firstBar || firstBar.volume <= 0 || !firstBar.open || !firstBar.close) continue;

            const confirmed =
              w.side === 'BUY'
                ? firstBar.close > firstBar.open && q.ltp >= firstBar.open
                : firstBar.close < firstBar.open && q.ltp <= firstBar.open;
            if (!confirmed) continue;

            const entry = q.ltp;
            const buf = entry * 0.0015;
            const rawSl = w.side === 'BUY' ? firstBar.low - buf : firstBar.high + buf;
            const risk = w.side === 'BUY' ? entry - rawSl : rawSl - entry;
            const riskPct = entry > 0 ? risk / entry : 1;
            if (risk <= 0 || riskPct < 0.004 || riskPct > 0.035) continue;

            const sl = round2(Math.max(0.05, rawSl));
            const t1 = round2(Math.max(0.05, w.side === 'BUY' ? entry + risk * 1.5 : entry - risk * 1.5));
            const t2 = round2(Math.max(0.05, w.side === 'BUY' ? entry + risk * 2.5 : entry - risk * 2.5));
            const created = await emitAlert(
              `gapzone:0920:${w.side}:${w.sym}`,
              {
                sym: w.sym,
                name: w.name,
                sector: w.sector,
                side: w.side,
                category: 'DS_ZONE',
                title: `${w.setupLabel} · 09:20 5m Confirmed`,
                detail: `Gap ${w.gapPct >= 0 ? '+' : ''}${w.gapPct.toFixed(2)}% · Zone ${w.zoneScore}/100 · Risk ${(riskPct * 100).toFixed(2)}% · R:R 1:1.5 / 1:2.5`,
                ltp: entry,
                pct: q.pct,
                fromOpen: q.fromOpen,
                source: sm.source,
                instrumentType: 'EQUITY',
                contractLabel: w.sym,
                entryPrice: entry,
                stopLoss: sl,
                target1: t1,
                target2: t2,
                lotSize: resolveLot(w.sym, entry),
              },
              false,
              shouldThrottleLiveTg
            );
            if (created) {
              w.triggered = true;
              dsEarlyCount++;
              trackCreated(created);
            }
          } catch {
            // Skip transient candle fetch errors for individual watchlist symbol
          }
        }
      }
    }

    // 2. Evaluate Intraday Momentum Buying & Selling Surges (high-conviction, NIFTY-aligned, daily cap)
    let momToday = countToday('MOMENTUM');
    if (!blockNewEntries && config.autoBuySell && momToday < DAILY_CAPS.MOMENTUM) {
      const thresh = Math.max(1.5, config.thresholdPct);
      const minFromOpen = Math.max(1.0, thresh * 0.55);
      const buyCands: typeof sm.stocks = [];
      const sellCands: typeof sm.stocks = [];

      for (const st of sm.stocks) {
        const nearHigh = st.high > 0 && st.ltp >= st.high * 0.994;
        const nearLow = st.low > 0 && st.ltp <= st.low * 1.006;

        if (isMarketAligned('BUY') && st.pct >= thresh && st.fromOpen >= minFromOpen && nearHigh) {
          buyCands.push(st);
        } else if (isMarketAligned('SELL') && st.pct <= -thresh && st.fromOpen <= -minFromOpen && nearLow) {
          sellCands.push(st);
        }
      }

      buyCands.sort((a, b) => b.pct - a.pct);
      sellCands.sort((a, b) => a.pct - b.pct);

      const momRemaining = Math.max(0, DAILY_CAPS.MOMENTUM - momToday);
      const sideCap = Math.min(3, momRemaining);
      for (const st of buyCands.slice(0, sideCap)) {
        if (momToday >= DAILY_CAPS.MOMENTUM) break;
        const anchor = await getAnchor(st.sym);
        const entry = anchor?.price ?? st.ltp;
        const lv = computeEquityAdaptiveLevels({
          side: 'BUY',
          entry,
          mode: 'MOMENTUM',
          high: st.high,
          low: st.low,
        });
        const created = await emitAlert(
          `mom:BUY:${st.sym}`,
          {
            sym: st.sym,
            name: st.name,
            sector: st.sector,
            side: 'BUY',
            category: 'MOMENTUM',
            title: `Strong Open Buying Surge (≥ +${thresh}%)`,
            detail: `Trading near Day High (₹${st.high.toFixed(2)}) with +${st.fromOpen.toFixed(2)}% move since open · ${lv.note}`,
            ltp: entry,
            pct: st.pct,
            fromOpen: st.fromOpen,
            source: sm.source,
            instrumentType: 'EQUITY',
            contractLabel: st.sym,
            entryPrice: entry,
            stopLoss: lv.stopLoss,
            target1: lv.target1,
            target2: lv.target2,
            lotSize: resolveLot(st.sym, entry),
          },
          Boolean(options?.manual),
          shouldThrottleLiveTg,
          anchor?.timeIso
        );
        if (created) {
          momToday++;
          trackCreated(created);
        }
      }

      for (const st of sellCands.slice(0, sideCap)) {
        if (momToday >= DAILY_CAPS.MOMENTUM) break;
        const anchor = await getAnchor(st.sym);
        const entry = anchor?.price ?? st.ltp;
        const lv = computeEquityAdaptiveLevels({
          side: 'SELL',
          entry,
          mode: 'MOMENTUM',
          high: st.high,
          low: st.low,
        });
        const created = await emitAlert(
          `mom:SELL:${st.sym}`,
          {
            sym: st.sym,
            name: st.name,
            sector: st.sector,
            side: 'SELL',
            category: 'MOMENTUM',
            title: `Heavy Open Selling Breakdown (≤ -${thresh}%)`,
            detail: `Trading near Day Low (₹${st.low.toFixed(2)}) with ${st.fromOpen.toFixed(2)}% drop since open · ${lv.note}`,
            ltp: entry,
            pct: st.pct,
            fromOpen: st.fromOpen,
            source: sm.source,
            instrumentType: 'EQUITY',
            contractLabel: st.sym,
            entryPrice: entry,
            stopLoss: lv.stopLoss,
            target1: lv.target1,
            target2: lv.target2,
            lotSize: resolveLot(st.sym, entry),
          },
          Boolean(options?.manual),
          shouldThrottleLiveTg,
          anchor?.timeIso
        );
        if (created) {
          momToday++;
          trackCreated(created);
        }
      }
    }

    // 3. Evaluate Swing Lab VCP Buy Triggers / Stop / Target hits (new entries capped daily after 09:30 IST)
    let vcpToday = countToday('SWING_VCP');
    if (!inOpeningCooloff && config.autoSwing) {
      try {
        const sw = await getSwingLabSummary();
        scanSwingSummary = sw;
        for (const item of sw.radar.forming) {
          if (pastEntryCutoff || vcpToday >= DAILY_CAPS.SWING_VCP) break;
          const q = quoteBySym.get(item.sym);
          if (!q || !item.trigger) continue;
          if (q.ltp >= item.trigger) {
            const anchor = await getAnchor(item.sym);
            const entry = anchor?.price ?? q.ltp;
            const created = await emitAlert(
              `vcp:BUY:${item.sym}`,
              {
                sym: item.sym,
                name: q.name,
                sector: item.sector,
                side: 'BUY',
                category: 'SWING_VCP',
                title: `VCP Buy Trigger Crossed (₹${item.trigger.toFixed(2)})`,
                detail: `Stop ₹${item.stop.toFixed(2)} · 3R Target ₹${item.target.toFixed(2)} · Risk ${item.riskPct.toFixed(1)}%`,
                ltp: entry,
                pct: q.pct,
                fromOpen: q.fromOpen,
                source: sm.source,
                instrumentType: 'EQUITY',
                contractLabel: item.sym,
                entryPrice: entry,
                stopLoss: Math.round(item.stop * 100) / 100,
                target1: Math.round(item.target * 100) / 100,
                target2: Math.round(item.target * 1.03 * 100) / 100,
                lotSize: resolveLot(item.sym, entry),
              },
              Boolean(options?.manual),
              shouldThrottleLiveTg,
              anchor?.timeIso
            );
            if (created) {
              vcpToday++;
              trackCreated(created);
            }
          }
        }
        for (const item of sw.radar.open) {
          const q = quoteBySym.get(item.sym);
          if (!q) continue;
          if (item.target && q.ltp >= item.target) {
            const anchor = await getAnchor(item.sym);
            const entry = anchor?.price ?? q.ltp;
            const created = await emitAlert(
              `vcp:TGT:${item.sym}`,
              {
                sym: item.sym,
                name: q.name,
                sector: item.sector,
                side: 'SELL',
                category: 'SWING_VCP',
                title: `VCP 3R Profit Target Reached (₹${item.target.toFixed(2)})`,
                detail: `Open VCP swing position hit its 3R exit target`,
                ltp: entry,
                pct: q.pct,
                fromOpen: q.fromOpen,
                source: sm.source,
                instrumentType: 'EQUITY',
                contractLabel: item.sym,
                entryPrice: entry,
                stopLoss: Math.round(entry * 1.01 * 100) / 100,
                target1: Math.round(entry * 0.985 * 100) / 100,
                target2: Math.round(entry * 0.975 * 100) / 100,
                lotSize: resolveLot(item.sym, entry),
                isExitAlert: true,
              },
              Boolean(options?.manual),
              shouldThrottleLiveTg,
              anchor?.timeIso
            );
            trackCreated(created);
          } else if (item.stop && q.ltp <= item.stop) {
            const anchor = await getAnchor(item.sym);
            const entry = anchor?.price ?? q.ltp;
            const created = await emitAlert(
              `vcp:STOP:${item.sym}`,
              {
                sym: item.sym,
                name: q.name,
                sector: item.sector,
                side: 'SELL',
                category: 'SWING_VCP',
                title: `VCP Stop Loss Hit (₹${item.stop.toFixed(2)})`,
                detail: `Open VCP swing position breached protective stop level`,
                ltp: entry,
                pct: q.pct,
                fromOpen: q.fromOpen,
                source: sm.source,
                instrumentType: 'EQUITY',
                contractLabel: item.sym,
                entryPrice: entry,
                stopLoss: Math.round(entry * 1.01 * 100) / 100,
                target1: Math.round(entry * 0.985 * 100) / 100,
                target2: Math.round(entry * 0.975 * 100) / 100,
                lotSize: resolveLot(item.sym, entry),
                isExitAlert: true,
              },
              Boolean(options?.manual),
              shouldThrottleLiveTg,
              anchor?.timeIso
            );
            trackCreated(created);
          }
        }
      } catch {
        // Ignore if Swing Lab hasn't completed initial history load yet
      }
    }

    // 4. Evaluate NIFTY & BANKNIFTY Option Chain PCR / OI Shifts (strict thresholds, daily cap)
    let oiToday = countToday('OPTION_OI');
    if (!blockNewEntries && config.autoOptionOi && oiToday < DAILY_CAPS.OPTION_OI) {
      const formatLakh = (n: number) => `${(n / 100000).toFixed(1)}L`;
      for (const idxSym of ['NIFTY', 'BANKNIFTY']) {
        if (oiToday >= DAILY_CAPS.OPTION_OI) break;
        try {
          const chain = await getOptionChain(idxSym);
          const { summary, spot, expiry } = chain;
          const pcr = summary.pcrOi;
          if (pcr == null || !spot) continue;

          const prevPcr = lastOptionPcr.get(idxSym);
          lastOptionPcr.set(idxSym, pcr);
          const pcrShift = prevPcr != null ? Math.round((pcr - prevPcr) * 100) / 100 : 0;

          const q = quoteBySym.get(idxSym);
          const pct = q?.pct ?? 0;
          const fromOpen = q?.fromOpen ?? 0;
          const netPutWriting = summary.totalPutOiChg - summary.totalCallOiChg;
          const anchor = await getAnchor(idxSym);
          const entry = anchor?.price ?? spot;

          // Bullish Put Writing Surge or sharp upward PCR shift / Call Short Covering
          if (
            isMarketAligned('BUY') &&
            ((pcr >= 1.3 && netPutWriting > 0) ||
              pcrShift >= 0.15 ||
              (summary.totalCallOiChg < -150000 && summary.totalPutOiChg > 150000))
          ) {
            const lv = computeEquityAdaptiveLevels({
              side: 'BUY',
              entry,
              mode: 'OPTION_OI',
              high: q?.high,
              low: q?.low,
            });
            const reason =
              pcrShift >= 0.12
                ? `PCR jumped +${pcrShift.toFixed(2)} to ${pcr.toFixed(2)}`
                : summary.totalCallOiChg < -100000
                  ? `Call unwinding (${formatLakh(summary.totalCallOiChg)}) + Put writing (+${formatLakh(summary.totalPutOiChg)})`
                  : `Heavy Put Writing (PCR ${pcr.toFixed(2)})`;
            const created = await emitAlert(
              `oi:BUY:${idxSym}`,
              {
                sym: idxSym,
                name: `${idxSym} Options (${expiry})`,
                sector: 'Option Chain',
                side: 'BUY',
                category: 'OPTION_OI',
                title: `Bullish Option OI Shift · ${reason}`,
                detail: `Max Pain ${summary.maxPain ?? '—'} · Put Support ${summary.maxPutOiStrike ?? '—'} · Call Resistance ${summary.maxCallOiStrike ?? '—'} · ${lv.note}`,
                ltp: entry,
                pct,
                fromOpen,
                source: 'upstox',
                instrumentType: 'EQUITY',
                contractLabel: idxSym,
                entryPrice: entry,
                stopLoss: lv.stopLoss,
                target1: lv.target1,
                target2: lv.target2,
                lotSize: resolveLot(idxSym, entry),
              },
              Boolean(options?.manual),
              shouldThrottleLiveTg,
              anchor?.timeIso
            );
            if (created) {
              oiToday++;
              trackCreated(created);
            }
          } else if (
            // Bearish Call Writing Surge or sharp downward PCR drop / Put Unwinding
            isMarketAligned('SELL') &&
            ((pcr <= 0.68 && netPutWriting < 0) ||
              pcrShift <= -0.15 ||
              (summary.totalPutOiChg < -150000 && summary.totalCallOiChg > 150000))
          ) {
            const lv = computeEquityAdaptiveLevels({
              side: 'SELL',
              entry,
              mode: 'OPTION_OI',
              high: q?.high,
              low: q?.low,
            });
            const reason =
              pcrShift <= -0.12
                ? `PCR dropped ${pcrShift.toFixed(2)} to ${pcr.toFixed(2)}`
                : summary.totalPutOiChg < -100000
                  ? `Put unwinding (${formatLakh(summary.totalPutOiChg)}) + Call writing (+${formatLakh(summary.totalCallOiChg)})`
                  : `Heavy Call Writing (PCR ${pcr.toFixed(2)})`;
            const created = await emitAlert(
              `oi:SELL:${idxSym}`,
              {
                sym: idxSym,
                name: `${idxSym} Options (${expiry})`,
                sector: 'Option Chain',
                side: 'SELL',
                category: 'OPTION_OI',
                title: `Bearish Option OI Shift · ${reason}`,
                detail: `Max Pain ${summary.maxPain ?? '—'} · Call Resistance ${summary.maxCallOiStrike ?? '—'} · Put Support ${summary.maxPutOiStrike ?? '—'} · ${lv.note}`,
                ltp: entry,
                pct,
                fromOpen,
                source: 'upstox',
                instrumentType: 'EQUITY',
                contractLabel: idxSym,
                entryPrice: entry,
                stopLoss: lv.stopLoss,
                target1: lv.target1,
                target2: lv.target2,
                lotSize: resolveLot(idxSym, entry),
              },
              Boolean(options?.manual),
              shouldThrottleLiveTg,
              anchor?.timeIso
            );
            if (created) {
              oiToday++;
              trackCreated(created);
            }
          }
        } catch {
          // Ignore when Upstox token unavailable or outside contract window
        }
      }
    }

    // 5. Evaluate 15m ORB / VWAP signals (HIGH conviction only, >=1.8x vol, today's bars, NIFTY-aligned, daily cap)
    let orbToday = countToday('ORB_VWAP');
    if (!blockNewEntries && config.autoOrbVwap && orbToday < DAILY_CAPS.ORB_VWAP) {
      try {
        const orbScan = await getOrbBreakoutScan(Boolean(options?.manual));
        const topSignals = orbScan.signals
          .filter(
            (sig) =>
              (marketClosedManual || sig.sessionDate === todayIst) &&
              sig.highConviction &&
              sig.volSpike >= 1.8 &&
              Math.abs(sig.vwapDistPct) >= 0.15 &&
              isMarketAligned(sig.side)
          )
          .slice(0, Math.max(0, DAILY_CAPS.ORB_VWAP - orbToday));

        for (const sig of topSignals) {
          if (orbToday >= DAILY_CAPS.ORB_VWAP) break;
          const anchor = await getAnchor(sig.sym);
          const entry = anchor?.price ?? sig.ltp;
          const q = quoteBySym.get(sig.sym);
          const lv = computeEquityAdaptiveLevels({
            side: sig.side,
            entry,
            mode: 'ORB_VWAP',
            high: q?.high,
            low: q?.low,
            vwap: sig.vwap,
            orbHigh: sig.orbHigh,
            orbLow: sig.orbLow,
          });
          const levelText =
            sig.side === 'BUY'
              ? `15m ORB High ₹${sig.orbHigh.toLocaleString('en-IN')}`
              : `15m ORB Low ₹${sig.orbLow.toLocaleString('en-IN')}`;
          const created = await emitAlert(
            `orb:${sig.signal}:${sig.sym}`,
            {
              sym: sig.sym,
              name: sig.name,
              sector: sig.sector,
              side: sig.side,
              category: 'ORB_VWAP',
              title: `${sig.signalLabel} (${sig.volSpike.toFixed(1)}x Vol)`,
              detail: `${levelText} · VWAP ₹${sig.vwap.toLocaleString('en-IN')} (${sig.vwapDistPct >= 0 ? '+' : ''}${sig.vwapDistPct.toFixed(2)}%) · ${lv.note}`,
              ltp: entry,
              pct: sig.pct,
              fromOpen: sig.fromOpen,
              source: orbScan.source,
              instrumentType: 'EQUITY',
              contractLabel: sig.sym,
              entryPrice: entry,
              stopLoss: lv.stopLoss,
              target1: lv.target1,
              target2: lv.target2,
              lotSize: resolveLot(sig.sym, entry),
            },
            Boolean(options?.manual),
            shouldThrottleLiveTg,
            anchor?.timeIso
          );
          if (created) {
            orbToday++;
            trackCreated(created);
          }
        }
      } catch {
        // Tolerate intraday bar load failure
      }
    }

    // 6. Evaluate Index & Stock Option signals (HIGH conviction only, min spot move, NIFTY-aligned, strict daily caps)
    let optToday = countToday('OPTION_SIGNAL');
    let idxOptToday = countToday('OPTION_SIGNAL', 'INDEX_OPT');
    if (!blockNewEntries && config.autoOptionSignals && optToday < DAILY_CAPS.OPTION_SIGNAL) {
      try {
        const optScan = await getOptionBuySellSignals(Boolean(options?.manual));
        scanOptResult = optScan;
        const allOptSignals = optScan.signals
          .filter((sig) => {
            if (sig.conviction !== 'HIGH') return false;
            const minMove = sig.segment === 'INDEX' ? 0.35 : 1.5;
            if (Math.abs(sig.spotPct) < minMove) return false;
            const isBullishOpt =
              (sig.action === 'BUY' && sig.optionType === 'CE') ||
              (sig.action === 'SELL' && sig.optionType === 'PE');
            return isMarketAligned(isBullishOpt ? 'BUY' : 'SELL');
          })
          .slice(0, 12);

        for (const sig of allOptSignals) {
          if (optToday >= DAILY_CAPS.OPTION_SIGNAL) break;
          if (sig.segment === 'INDEX' && idxOptToday >= DAILY_CAPS.INDEX_OPT) continue;
          const anchor = await getAnchor(sig.sym);
          const q = quoteBySym.get(sig.sym);
          const delta = sig.delta ?? 0.5;
          let entry = sig.entryPrice;
          let sl = sig.stopLoss;
          let t1 = sig.target1;
          let t2 = sig.target2;
          let underlyingEntry = sig.spot;
          let levelMethod = sig.levelMethod;
          let timeStopMin = sig.timeStopMin;
          let dte = sig.dte;
          let oneLotCapital = sig.oneLotCapital;

          if (anchor && anchor.price > 0 && sig.spot > 0) {
            const spotDiff = anchor.price - sig.spot;
            const optDiff = sig.optionType === 'CE' ? spotDiff * delta : -spotDiff * delta;
            const minOpt = Math.max(1, Math.round(sig.entryPrice * 0.35 * 20) / 20);
            entry = Math.max(minOpt, Math.round((sig.entryPrice + optDiff) * 20) / 20);
            underlyingEntry = anchor.price;
            const econ = buildLevelsAndEconomics({
              action: sig.action,
              entryPrice: entry,
              lotSize: sig.lotSize,
              spot: anchor.price,
              isIndex: sig.segment === 'INDEX',
              delta,
              gamma: null,
              theta: sig.theta ?? null,
              expiry: sig.expiry,
              spotRangePct: q && q.low > 0 ? ((q.high - q.low) / q.low) * 100 : undefined,
            });
            sl = econ.stopLoss;
            t1 = econ.target1;
            t2 = econ.target2;
            levelMethod = econ.levelMethod;
            timeStopMin = econ.timeStopMin;
            dte = econ.dte;
            oneLotCapital = econ.oneLotCapital;
          }

          const methodNote = levelMethod ? ` · ${levelMethod}` : '';
          const decayNote = timeStopMin ? ` · ${timeStopMin}m time-stop` : '';

          const created = await emitAlert(
            `optsig:${sig.segment}:${sig.sym}:${sig.action}:${sig.optionType}:${sig.strike}`,
            {
              sym: sig.sym,
              name: sig.name,
              sector: sig.segment === 'INDEX' ? 'Index Options' : `Stock Options · ${sig.sector}`,
              side: sig.action,
              category: 'OPTION_SIGNAL',
              title: `${sig.action} ${sig.contractLabel} (${sig.conviction} · 1 Lot = ${sig.lotSize})`,
              detail: `Entry ₹${entry} · SL ₹${sl} · T1 ₹${t1} · T2 ₹${t2}${methodNote}${decayNote} · ${sig.rationale}`,
              ltp: entry,
              pct: sig.spotPct,
              fromOpen: sig.fromOpen,
              source: optScan.source,
              instrumentType: sig.segment === 'INDEX' ? 'INDEX_OPT' : 'STOCK_OPT',
              contractLabel: sig.contractLabel,
              optionType: sig.optionType,
              strike: sig.strike,
              expiry: sig.expiry,
              optionInstrumentKey: sig.instrumentKey,
              underlyingEntry,
              entryPrice: entry,
              stopLoss: sl,
              target1: t1,
              target2: t2,
              lotSize: sig.lotSize,
              delta,
            },
            Boolean(options?.manual),
            shouldThrottleLiveTg,
            anchor?.timeIso,
            { dte, timeStopMin, oneLotCapital }
          );
          if (created) {
            optToday++;
            if (sig.segment === 'INDEX') idxOptToday++;
            trackCreated(created);
          }
        }
      } catch {
        // Tolerate transient option scanner errors
      }
    }

    // 7. Evaluate Strong Demand & Supply Zone Stock Suggestions (after 09:30 IST, daily cap)
    let dsToday = countToday('DS_ZONE');
    if (!blockNewEntries && config.autoDemandSupply && dsToday < DAILY_CAPS.DS_ZONE) {
      const nowMs = Date.now();
      const shouldRunDs = Boolean(options?.manual) || nowMs - lastDsZoneScanAt >= DS_ZONE_SCAN_INTERVAL_MS;
      if (shouldRunDs) {
        lastDsZoneScanAt = nowMs;
        const minScore = Math.max(55, Math.min(95, Number(config.demandSupplyMinScore) || 70));
        // Prioritize liquid universe stocks (limit concurrency to avoid burst rate limits)
        const dsUniverse = sm.stocks.filter((st) => st.ltp > 0).slice(0, 40);
        const batchSize = 6;
        let dsAlertsEmitted = 0;
        const maxDsPerScan = Math.max(0, DAILY_CAPS.DS_ZONE - dsToday);

        for (let b = 0; b < dsUniverse.length && dsAlertsEmitted < maxDsPerScan; b += batchSize) {
          const slice = dsUniverse.slice(b, b + batchSize);
          const results = await Promise.all(
            slice.map(async (st) => {
              try {
                const { candles } = await fetchCandles(st.sym, '1d');
                if (candles.length < 30) return null;
                const lastBar = candles[candles.length - 1];
                const nowTs = Date.now();
                const normKey = st.sym.toUpperCase();
                const cachedZone = dsZoneMemo.get(normKey);
                if (
                  cachedZone &&
                  nowTs - cachedZone.ts < DS_ZONE_MEMO_TTL_MS &&
                  cachedZone.lastBarTime === lastBar.time &&
                  cachedZone.lastBarClose === lastBar.close &&
                  cachedZone.candles.length >= 30
                ) {
                  return { st, lastAtr: cachedZone.lastAtr, zones: cachedZone.zones };
                }
                const atrArr = calcAtr(candles, 14);
                const lastAtr = atrArr[atrArr.length - 1] || st.ltp * 0.015;
                const zones = detectDemandSupplyZones(candles, atrArr);
                if (dsZoneMemo.size >= DS_ZONE_MEMO_MAX) {
                  const oldestKey = dsZoneMemo.keys().next().value;
                  if (oldestKey) dsZoneMemo.delete(oldestKey);
                }
                dsZoneMemo.set(normKey, {
                  ts: nowTs,
                  lastBarTime: lastBar.time,
                  lastBarClose: lastBar.close,
                  lastAtr,
                  zones,
                  candles,
                });
                return { st, lastAtr, zones };
              } catch {
                return null;
              }
            })
          );

          for (const res of results) {
            if (!res || dsAlertsEmitted >= maxDsPerScan) continue;
            const { st, lastAtr, zones } = res;
            const q = st;

            // Check strongest qualifying Demand zone (BUY rejection confirmation)
            const demandHit = zones
              .filter(
                (z) =>
                  z.type === 'demand' &&
                  (z.status === 'Fresh' || z.status === 'Tested') &&
                  z.score >= minScore &&
                  q.ltp >= z.distal &&
                  (q.ltp <= z.proximal * 1.015 || (q.low > 0 && q.low <= z.proximal && q.low >= z.distal * 0.995 && q.ltp <= z.proximal * 1.02))
              )
              .sort((a, b) => b.score - a.score)[0];

            if (demandHit && (q.fromOpen >= 0.2 || q.ltp >= q.open)) {
              const anchor = await getAnchor(q.sym);
              const entry = anchor?.price ?? q.ltp;
              const sl = Math.round((demandHit.distal - lastAtr * 0.25) * 100) / 100;
              const risk = entry - sl;
              if (risk > 0 && risk / entry <= 0.07) {
                const tags = [
                  demandHit.status,
                  demandHit.hasBos ? 'BOS' : null,
                  demandHit.hasFvg ? 'FVG' : null,
                  demandHit.hasSweep ? 'Sweep' : null,
                  demandHit.volumeConfirmed ? 'Vol' : null,
                ]
                  .filter(Boolean)
                  .join(' · ');
                const t1 = Math.round((entry + risk * 1.5) * 100) / 100;
                const t2 = Math.round((entry + risk * 2.5) * 100) / 100;
                const created = await emitAlert(
                  `dszone:BUY:${q.sym}`,
                  {
                    sym: q.sym,
                    name: q.name,
                    sector: q.sector,
                    side: 'BUY',
                    category: 'DS_ZONE',
                    title: `Strong Demand Zone (${demandHit.score}/100 · ${demandHit.grade})`,
                    detail: `Zone ₹${demandHit.distal.toFixed(2)}–₹${demandHit.proximal.toFixed(2)} · ${tags} · R:R 1:1.5 / 1:2.5`,
                    ltp: entry,
                    pct: q.pct,
                    fromOpen: q.fromOpen,
                    source: sm.source,
                    instrumentType: 'EQUITY',
                    contractLabel: q.sym,
                    entryPrice: entry,
                    stopLoss: sl,
                    target1: t1,
                    target2: t2,
                    lotSize: resolveLot(q.sym, entry),
                  },
                  Boolean(options?.manual),
                  shouldThrottleLiveTg,
                  anchor?.timeIso
                );
                if (created) {
                  trackCreated(created);
                  dsAlertsEmitted++;
                }
                continue;
              }
            }

            // Check strongest qualifying Supply zone (SELL rejection confirmation)
            const supplyHit = zones
              .filter(
                (z) =>
                  z.type === 'supply' &&
                  (z.status === 'Fresh' || z.status === 'Tested') &&
                  z.score >= minScore &&
                  q.ltp <= z.distal &&
                  (q.ltp >= z.proximal * 0.985 || (q.high > 0 && q.high >= z.proximal && q.high <= z.distal * 1.005 && q.ltp >= z.proximal * 0.98))
              )
              .sort((a, b) => b.score - a.score)[0];

            if (supplyHit && (q.fromOpen <= -0.2 || q.ltp <= q.open)) {
              const anchor = await getAnchor(q.sym);
              const entry = anchor?.price ?? q.ltp;
              const sl = Math.round((supplyHit.distal + lastAtr * 0.25) * 100) / 100;
              const risk = sl - entry;
              if (risk > 0 && risk / entry <= 0.07) {
                const tags = [
                  supplyHit.status,
                  supplyHit.hasBos ? 'BOS' : null,
                  supplyHit.hasFvg ? 'FVG' : null,
                  supplyHit.hasSweep ? 'Sweep' : null,
                  supplyHit.volumeConfirmed ? 'Vol' : null,
                ]
                  .filter(Boolean)
                  .join(' · ');
                const t1 = Math.round((entry - risk * 1.5) * 100) / 100;
                const t2 = Math.round((entry - risk * 2.5) * 100) / 100;
                const created = await emitAlert(
                  `dszone:SELL:${q.sym}`,
                  {
                    sym: q.sym,
                    name: q.name,
                    sector: q.sector,
                    side: 'SELL',
                    category: 'DS_ZONE',
                    title: `Strong Supply Zone (${supplyHit.score}/100 · ${supplyHit.grade})`,
                    detail: `Zone ₹${supplyHit.proximal.toFixed(2)}–₹${supplyHit.distal.toFixed(2)} · ${tags} · R:R 1:1.5 / 1:2.5`,
                    ltp: entry,
                    pct: q.pct,
                    fromOpen: q.fromOpen,
                    source: sm.source,
                    instrumentType: 'EQUITY',
                    contractLabel: q.sym,
                    entryPrice: entry,
                    stopLoss: sl,
                    target1: t1,
                    target2: t2,
                    lotSize: resolveLot(q.sym, entry),
                  },
                  Boolean(options?.manual),
                  shouldThrottleLiveTg,
                  anchor?.timeIso
                );
                if (created) {
                  trackCreated(created);
                  dsAlertsEmitted++;
                }
              }
            }
          }
        }
      }
    }
    // 8. Trigger & Instant Cross-Check: immediately evaluate all missing rules for any stock that just fired
    // (and re-check pending intraday-fresh single-rule stocks every 60s), bypassing top-40 / top-30 / 5m throttles.
    if (
      resolveTelegramAlertMode() !== 'ALL_RULES' &&
      !blockNewEntries &&
      !marketClosedManual &&
      config.telegramEnabled &&
      getTelegramCreds().configured
    ) {
      const nowCheckMs = Date.now();
      const targets = new Map<string, { sym: string; dir: 'BUY' | 'SELL'; isNew: boolean }>();

      for (const [key, entry] of newlyTriggeredSyms.entries()) {
        targets.set(key, { ...entry, isNew: true });
      }

      // Also pick up any pending today alerts within confluence window whose 60s re-check elapsed
      for (const a of alerts) {
        if (a.isExitAlert || a.category === 'CUSTOM') continue;
        if ((a.sessionDate || toIstDateStrAlerts(a.time)) !== todayIst) continue;
        if (!isWithinConfluenceWindow(a, nowCheckMs)) continue;
        const symUpper = (a.sym || '').toUpperCase();
        const dir = resolveDirectionalBias(a);
        const key = `${symUpper}:${dir}`;
        if (targets.has(key)) continue;
        const lastChk = crossCheckCooldown.get(key) || 0;
        if (nowCheckMs - lastChk < CROSS_CHECK_COOLDOWN_MS) continue;
        const tier = sentConfluenceTier.get(`${todayIst}:${symUpper}:${dir}`);
        if (tier === 'A+') continue;
        targets.set(key, { sym: symUpper, dir, isNew: false });
      }

      const orderedTargets = Array.from(targets.entries())
        .sort((a, b) => Number(b[1].isNew) - Number(a[1].isNew))
        .slice(0, MAX_CROSS_CHECKS_PER_SCAN);

      if (orderedTargets.length > 0) {
        const minDsScore = Math.max(55, Math.min(95, Number(config.demandSupplyMinScore) || 70));
        const momThresh = Math.max(1.5, config.thresholdPct);
        const momMinFromOpen = Math.max(1.0, momThresh * 0.55);
        const stockTickBySym = new Map(sm.stocks.map((s) => [s.sym.toUpperCase(), s]));

        for (const [key, { sym, dir }] of orderedTargets) {
          const cfBefore = evaluateTelegramConfluence(todayIst, sym, dir);
          if (cfBefore.reason === 'conflict' || cfBefore.reason === 'already_sent_aplus') {
            crossCheckCooldown.set(key, nowCheckMs);
            continue;
          }
          crossCheckCooldown.set(key, nowCheckMs);

          const st = quoteBySym.get(sym);
          const fullTick = stockTickBySym.get(sym);
          if (!st || !st.ltp) continue;
          const haveCats = cfBefore.sameDirCats;
          const foundMetaById = new Map<string, { dte?: number; timeStopMin?: number | null; oneLotCapital?: number }>();
          const newlyAdded: TriggeredAlert[] = [];

          // 8a. MOMENTUM (zero network calls)
          if (!haveCats.has('MOMENTUM') && config.autoBuySell && isMarketAligned(dir)) {
            const nearHigh = st.high > 0 && st.ltp >= st.high * 0.994;
            const nearLow = st.low > 0 && st.ltp <= st.low * 1.006;
            const momMatch =
              dir === 'BUY'
                ? st.pct >= momThresh && st.fromOpen >= momMinFromOpen && nearHigh
                : st.pct <= -momThresh && st.fromOpen <= -momMinFromOpen && nearLow;
            if (momMatch) {
              const lv = computeEquityAdaptiveLevels({ side: dir, entry: st.ltp, mode: 'MOMENTUM', high: st.high, low: st.low });
              const c = await emitAlert(
                `mom:${dir}:${sym}`,
                {
                  sym,
                  name: st.name,
                  sector: st.sector,
                  side: dir,
                  category: 'MOMENTUM',
                  title: dir === 'BUY' ? `Strong Open Buying Surge (≥ +${momThresh}%)` : `Heavy Open Selling Breakdown (≤ -${momThresh}%)`,
                  detail: `${dir === 'BUY' ? `Near Day High (₹${st.high.toFixed(2)})` : `Near Day Low (₹${st.low.toFixed(2)})`} · ${st.fromOpen >= 0 ? '+' : ''}${st.fromOpen.toFixed(2)}% from open · ${lv.note}`,
                  ltp: st.ltp,
                  pct: st.pct,
                  fromOpen: st.fromOpen,
                  source: sm.source,
                  instrumentType: 'EQUITY',
                  contractLabel: sym,
                  entryPrice: st.ltp,
                  stopLoss: lv.stopLoss,
                  target1: lv.target1,
                  target2: lv.target2,
                  lotSize: resolveLot(sym, st.ltp),
                },
                false,
                true
              );
              if (c) {
                newlyAdded.push(c);
                newAlerts.push(c);
              }
            }
          }

          // 8b. SWING_VCP (BUY only, reuses cached Swing Lab summary)
          if (!haveCats.has('SWING_VCP') && dir === 'BUY' && config.autoSwing) {
            try {
              const sw = scanSwingSummary || (await getSwingLabSummary());
              scanSwingSummary = sw;
              const item = sw.radar.forming.find((f) => f.sym.toUpperCase() === sym);
              if (item && item.trigger && st.ltp >= item.trigger) {
                const c = await emitAlert(
                  `vcp:BUY:${sym}`,
                  {
                    sym,
                    name: st.name,
                    sector: item.sector,
                    side: 'BUY',
                    category: 'SWING_VCP',
                    title: `VCP Buy Trigger Crossed (₹${item.trigger.toFixed(2)})`,
                    detail: `Stop ₹${item.stop.toFixed(2)} · 3R Target ₹${item.target.toFixed(2)} · Risk ${item.riskPct.toFixed(1)}%`,
                    ltp: st.ltp,
                    pct: st.pct,
                    fromOpen: st.fromOpen,
                    source: sm.source,
                    instrumentType: 'EQUITY',
                    contractLabel: sym,
                    entryPrice: st.ltp,
                    stopLoss: Math.round(item.stop * 100) / 100,
                    target1: Math.round(item.target * 100) / 100,
                    target2: Math.round(item.target * 1.03 * 100) / 100,
                    lotSize: resolveLot(sym, st.ltp),
                  },
                  false,
                  true
                );
                if (c) {
                  newlyAdded.push(c);
                  newAlerts.push(c);
                }
              }
            } catch {
              // ignore transient swing summary error
            }
          }

          // 8c. ORB_VWAP (single stock directly — bypasses top-30 cap of getOrbBreakoutScan)
          if (!haveCats.has('ORB_VWAP') && fullTick && config.autoOrbVwap && isMarketAligned(dir)) {
            try {
              const bars5m = await fetchSession5mBars(sym);
              const sig = evaluateOrbForStock(fullTick, bars5m, { requireTodayIst: todayIst });
              if (
                sig &&
                sig.side === dir &&
                sig.highConviction &&
                sig.volSpike >= 1.8 &&
                Math.abs(sig.vwapDistPct) >= 0.15
              ) {
                const lv = computeEquityAdaptiveLevels({
                  side: sig.side,
                  entry: st.ltp,
                  mode: 'ORB_VWAP',
                  high: st.high,
                  low: st.low,
                  vwap: sig.vwap,
                  orbHigh: sig.orbHigh,
                  orbLow: sig.orbLow,
                });
                const levelText =
                  sig.side === 'BUY'
                    ? `15m ORB High ₹${sig.orbHigh.toLocaleString('en-IN')}`
                    : `15m ORB Low ₹${sig.orbLow.toLocaleString('en-IN')}`;
                const c = await emitAlert(
                  `orb:${sig.signal}:${sym}`,
                  {
                    sym,
                    name: st.name,
                    sector: st.sector,
                    side: sig.side,
                    category: 'ORB_VWAP',
                    title: `${sig.signalLabel} (${sig.volSpike.toFixed(1)}x Vol)`,
                    detail: `${levelText} · VWAP ₹${sig.vwap.toLocaleString('en-IN')} (${sig.vwapDistPct >= 0 ? '+' : ''}${sig.vwapDistPct.toFixed(2)}%) · ${lv.note}`,
                    ltp: st.ltp,
                    pct: sig.pct,
                    fromOpen: sig.fromOpen,
                    source: sm.source,
                    instrumentType: 'EQUITY',
                    contractLabel: sym,
                    entryPrice: st.ltp,
                    stopLoss: lv.stopLoss,
                    target1: lv.target1,
                    target2: lv.target2,
                    lotSize: resolveLot(sym, st.ltp),
                  },
                  false,
                  true
                );
                if (c) {
                  newlyAdded.push(c);
                  newAlerts.push(c);
                }
              }
            } catch {
              // ignore transient 5m bar fetch error
            }
          }

          // 8d. DS_ZONE (sub-second secondary check using pre-warmed RAM cache; bypasses top-40 & 5m throttle)
          let matchedZoneForChart: DemandSupplyZone | null = null;
          let candlesForChart: Candle[] | undefined;
          if (
            fullTick &&
            config.autoDemandSupply &&
            (!isIndexSymbol(sym) || resolveTelegramAlertMode() !== 'DZ_SZ_ANCHOR')
          ) {
            try {
              const dsRes = await getCachedDailyDsZones(sym, st.ltp);
              if (dsRes) {
                candlesForChart = dsRes.candles;
                const hit = findMatchingDsZone(
                  dsRes.zones,
                  dir,
                  st.ltp,
                  st.high,
                  st.low,
                  fullTick.open,
                  st.fromOpen,
                  minDsScore
                );
                if (hit) {
                  matchedZoneForChart = hit;
                  if (!haveCats.has('DS_ZONE')) {
                    const sl =
                      dir === 'BUY'
                        ? Math.round((hit.distal - dsRes.lastAtr * 0.25) * 100) / 100
                        : Math.round((hit.distal + dsRes.lastAtr * 0.25) * 100) / 100;
                    const risk = dir === 'BUY' ? st.ltp - sl : sl - st.ltp;
                    if (risk > 0 && risk / st.ltp <= 0.07) {
                      const c = await emitAlert(
                        `dszone:${dir}:${sym}`,
                        {
                          sym,
                          name: st.name,
                          sector: st.sector,
                          side: dir,
                          category: 'DS_ZONE',
                          title:
                            dir === 'BUY'
                              ? `Strong Demand Zone (${hit.score}/100 · ${hit.grade})`
                              : `Strong Supply Zone (${hit.score}/100 · ${hit.grade})`,
                          detail:
                            dir === 'BUY'
                              ? `Zone ₹${hit.distal.toFixed(2)}–₹${hit.proximal.toFixed(2)} · ${hit.status} · R:R 1:1.5 / 1:2.5`
                              : `Zone ₹${hit.proximal.toFixed(2)}–₹${hit.distal.toFixed(2)} · ${hit.status} · R:R 1:1.5 / 1:2.5`,
                          ltp: st.ltp,
                          pct: st.pct,
                          fromOpen: st.fromOpen,
                          source: sm.source,
                          instrumentType: 'EQUITY',
                          contractLabel: sym,
                          entryPrice: st.ltp,
                          stopLoss: sl,
                          target1: Math.round((dir === 'BUY' ? st.ltp + risk * 1.5 : st.ltp - risk * 1.5) * 100) / 100,
                          target2: Math.round((dir === 'BUY' ? st.ltp + risk * 2.5 : st.ltp - risk * 2.5) * 100) / 100,
                          lotSize: resolveLot(sym, st.ltp),
                        },
                        false,
                        true
                      );
                      if (c) {
                        newlyAdded.push(c);
                        newAlerts.push(c);
                      }
                    }
                  }
                }
              }
            } catch {
              // ignore transient daily candle fetch error
            }
          }

          // 8e. OPTION_OI (NIFTY / BANKNIFTY only)
          if (!haveCats.has('OPTION_OI') && config.autoOptionOi && (sym === 'NIFTY' || sym === 'BANKNIFTY') && isMarketAligned(dir)) {
            try {
              const chain = await getOptionChain(sym);
              const { summary, spot, expiry } = chain;
              const pcr = summary.pcrOi;
              if (pcr != null && spot) {
                const netPutWriting = summary.totalPutOiChg - summary.totalCallOiChg;
                const oiMatch =
                  dir === 'BUY'
                    ? (pcr >= 1.3 && netPutWriting > 0) || (summary.totalCallOiChg < -150000 && summary.totalPutOiChg > 150000)
                    : (pcr <= 0.68 && netPutWriting < 0) || (summary.totalPutOiChg < -150000 && summary.totalCallOiChg > 150000);
                if (oiMatch) {
                  const lv = computeEquityAdaptiveLevels({ side: dir, entry: spot, mode: 'OPTION_OI', high: st.high, low: st.low });
                  const c = await emitAlert(
                    `oi:${dir}:${sym}`,
                    {
                      sym,
                      name: `${sym} Options (${expiry})`,
                      sector: 'Option Chain',
                      side: dir,
                      category: 'OPTION_OI',
                      title: dir === 'BUY' ? `Bullish Option OI Shift (PCR ${pcr.toFixed(2)})` : `Bearish Option OI Shift (PCR ${pcr.toFixed(2)})`,
                      detail: `Max Pain ${summary.maxPain ?? '—'} · Put ${summary.maxPutOiStrike ?? '—'} · Call ${summary.maxCallOiStrike ?? '—'} · ${lv.note}`,
                      ltp: spot,
                      pct: st.pct,
                      fromOpen: st.fromOpen,
                      source: 'upstox',
                      instrumentType: 'EQUITY',
                      contractLabel: sym,
                      entryPrice: spot,
                      stopLoss: lv.stopLoss,
                      target1: lv.target1,
                      target2: lv.target2,
                      lotSize: resolveLot(sym, spot),
                    },
                    false,
                    true
                  );
                  if (c) {
                    newlyAdded.push(c);
                    newAlerts.push(c);
                  }
                }
              }
            } catch {
              // ignore transient option chain error
            }
          }

          // 8f. OPTION_SIGNAL (reuses cached option scan — bypasses slice(0, 12) limit)
          if (!haveCats.has('OPTION_SIGNAL') && config.autoOptionSignals && isMarketAligned(dir)) {
            try {
              const optScan = scanOptResult || (await getOptionBuySellSignals(false));
              scanOptResult = optScan;
              const optMatch = optScan.signals.find((sig) => {
                if (sig.sym.toUpperCase() !== sym || sig.conviction !== 'HIGH') return false;
                const minMove = sig.segment === 'INDEX' ? 0.35 : 1.5;
                if (Math.abs(sig.spotPct) < minMove) return false;
                const isBullishOpt =
                  (sig.action === 'BUY' && sig.optionType === 'CE') ||
                  (sig.action === 'SELL' && sig.optionType === 'PE');
                return (isBullishOpt ? 'BUY' : 'SELL') === dir;
              });
              if (optMatch) {
                const c = await emitAlert(
                  `optsig:${optMatch.segment}:${optMatch.sym}:${optMatch.action}:${optMatch.optionType}:${optMatch.strike}`,
                  {
                    sym: optMatch.sym,
                    name: optMatch.name,
                    sector: optMatch.segment === 'INDEX' ? 'Index Options' : `Stock Options · ${optMatch.sector}`,
                    side: optMatch.action,
                    category: 'OPTION_SIGNAL',
                    title: `${optMatch.action} ${optMatch.contractLabel} (${optMatch.conviction} · 1 Lot = ${optMatch.lotSize})`,
                    detail: `Entry ₹${optMatch.entryPrice} · SL ₹${optMatch.stopLoss} · T1 ₹${optMatch.target1} · T2 ₹${optMatch.target2} · ${optMatch.rationale}`,
                    ltp: optMatch.entryPrice,
                    pct: optMatch.spotPct,
                    fromOpen: optMatch.fromOpen,
                    source: optScan.source,
                    instrumentType: optMatch.segment === 'INDEX' ? 'INDEX_OPT' : 'STOCK_OPT',
                    contractLabel: optMatch.contractLabel,
                    optionType: optMatch.optionType,
                    strike: optMatch.strike,
                    expiry: optMatch.expiry,
                    optionInstrumentKey: optMatch.instrumentKey,
                    underlyingEntry: optMatch.spot,
                    entryPrice: optMatch.entryPrice,
                    stopLoss: optMatch.stopLoss,
                    target1: optMatch.target1,
                    target2: optMatch.target2,
                    lotSize: optMatch.lotSize,
                    delta: optMatch.delta ?? 0.5,
                  },
                  false,
                  true,
                  undefined,
                  { dte: optMatch.dte, timeStopMin: optMatch.timeStopMin, oneLotCapital: optMatch.oneLotCapital }
                );
                if (c) {
                  newlyAdded.push(c);
                  newAlerts.push(c);
                  foundMetaById.set(c.id, {
                    dte: optMatch.dte,
                    timeStopMin: optMatch.timeStopMin,
                    oneLotCapital: optMatch.oneLotCapital,
                  });
                }
              }
            } catch {
              // ignore transient option scan error
            }
          }

          // Re-evaluate confluence once ALL missing rules have been checked for this symbol
          if (newlyAdded.length > 0) {
            const cfAfter = evaluateTelegramConfluence(todayIst, sym, dir);
            if (cfAfter.allow) {
              // Pick the strongest rule for the single unified Draft 3 ticket (prefer structure rules with real levels)
              const priorityRank = (cat: AlertCategory) =>
                cat === 'DS_ZONE' ? 1 : cat === 'ORB_VWAP' ? 2 : cat === 'SWING_VCP' ? 3 : cat === 'OPTION_SIGNAL' ? 4 : 5;
              const best = [...cfAfter.activeSameDir].sort((a, b) => priorityRank(a.category) - priorityRank(b.category))[0];
              if (best) {
                const cap =
                  best.category === 'OPTION_SIGNAL' && best.instrumentType === 'INDEX_OPT'
                    ? DAILY_CAPS.INDEX_OPT
                    : DAILY_CAPS[best.category as keyof typeof DAILY_CAPS] ?? 99;
                const used =
                  best.category === 'OPTION_SIGNAL' && best.instrumentType === 'INDEX_OPT'
                    ? countToday('OPTION_SIGNAL', 'INDEX_OPT')
                    : countToday(best.category);
                if (used < cap) {
                  const prevTier = cfAfter.prevTier;
                  sentConfluenceTier.set(cfAfter.confluenceKey, cfAfter.grade);
                  dispatchTelegramDraft3Ticket(
                    best,
                    `Score: ${cfAfter.score} pts (${cfAfter.grade})`,
                    cfAfter.confluenceKey,
                    prevTier,
                    foundMetaById.get(best.id),
                    {
                      matchedRules: Array.from(cfAfter.sameDirCats),
                      zone: matchedZoneForChart,
                      candles: candlesForChart,
                    }
                  );
                }
              }
            }
          }
        }
      }
    }
  } finally {
    scanInProgress = false;
  }

  return { newAlerts };
}

export async function getLiveZoneChartPreview(
  sym: string,
  side: 'BUY' | 'SELL'
): Promise<Buffer | null> {
  const cleanSym = sym.trim().toUpperCase();
  if (!cleanSym) return null;
  const sm = await getSmartMoneySnapshot().catch(() => null);
  const tick = sm?.stocks.find((s) => s.sym.toUpperCase() === cleanSym);
  const ltp = tick?.ltp || 0;
  const dsRes = await getCachedDailyDsZones(cleanSym, ltp || 100);
  if (!dsRes || dsRes.candles.length < 15) return null;
  const entry = ltp || dsRes.candles[dsRes.candles.length - 1].close;
  const wantedType = side === 'BUY' ? 'demand' : 'supply';
  const zone =
    dsRes.zones
      .filter((z) => z.type === wantedType && (z.status === 'Fresh' || z.status === 'Tested'))
      .sort((a, b) => b.score - a.score)[0] ||
    dsRes.zones.sort((a, b) => b.score - a.score)[0];
  if (!zone) return null;
  const sl =
    side === 'BUY'
      ? Math.round((zone.distal - dsRes.lastAtr * 0.25) * 100) / 100
      : Math.round((zone.distal + dsRes.lastAtr * 0.25) * 100) / 100;
  const risk = Math.max(0.05, Math.abs(entry - sl));
  const t1 = Math.round((side === 'BUY' ? entry + risk * 1.5 : entry - risk * 1.5) * 100) / 100;
  const t2 = Math.round((side === 'BUY' ? entry + risk * 2.5 : entry - risk * 2.5) * 100) / 100;
  return renderZoneAlertChartPng({
    sym: cleanSym,
    side,
    candles: dsRes.candles,
    zone,
    entryPrice: entry,
    stopLoss: sl,
    target1: t1,
    target2: t2,
    scoreLine: 'LIVE PREVIEW',
    matchedRules: ['DS_ZONE'],
    contractLabel: cleanSym,
  });
}

export function startAlertScanner() {
  if (scannerStarted) return;
  scannerStarted = true;
  // Pre-warm daily Demand & Supply zones in background for sub-second instant checks
  prewarmDsZonesInBackground().catch(() => {});
  setInterval(() => {
    const status = getMarketStatus();
    if (status === 'open') {
      runAlertScan().catch(() => {});
    }
  }, 10000);
  // Refresh background zone cache every 45 min
  setInterval(() => {
    prewarmDsZonesInBackground().catch(() => {});
  }, 45 * 60 * 1000);

  startMorningScheduler(
    () => ({
      preMarketBattlePlan: config.preMarketBattlePlan,
      preMarketBattlePlanTime: config.preMarketBattlePlanTime,
      morningTokenCheck: config.morningTokenCheck,
      morningTokenCheckTime: config.morningTokenCheckTime,
      morningBrief: config.morningBrief,
      morningBriefTime: config.morningBriefTime,
      autoDemandSupply: config.autoDemandSupply,
      telegramEnabled: config.telegramEnabled,
    }),
    sendTelegramText,
    triggerPreMarketBattlePlanTelegram,
    triggerGapZoneWatchlistTelegram
  );

  startPostMarketScheduler(
    () => alerts,
    () => ({
      postMarketReport: config.postMarketReport,
      postMarketReportTime: config.postMarketReportTime,
      telegramEnabled: config.telegramEnabled,
    }),
    sendTelegramText
  );

  startTomorrowOutlookScheduler(
    () => ({
      tomorrowOutlook: config.tomorrowOutlook,
      tomorrowOutlookTime: config.tomorrowOutlookTime,
      telegramEnabled: config.telegramEnabled,
    }),
    triggerTomorrowOutlookTelegram
  );

  startOutcomeTrackerScheduler(
    () => alerts,
    () => ({ telegramEnabled: config.telegramEnabled }),
    (html) =>
      enqueueTelegramAlertMessage(html, undefined, {
        category: 'EXIT_SL_T1_T2',
        title: 'Trade Exit Alert (SL / T1 / T2)',
      })
  );

  // Run one immediate scan shortly after boot if the regular session is currently open
  setTimeout(() => {
    const status = getMarketStatus();
    if (status === 'open') {
      runAlertScan().catch(() => {});
    }
  }, 3000).unref();

  if (getTelegramCreds().token && !lastTelegramBotUsername) {
    probeTelegramBot().catch(() => {});
  }
}

let cronTickInFlight = false;

export async function runBackgroundCronTick(): Promise<{
  ok: boolean;
  skipped?: boolean;
  marketStatus: 'open' | 'pre-open' | 'closed';
  scanned: boolean;
  newAlerts: number;
  trackedOpen: number;
  notifiedHits: number;
  schedulesTriggered: string[];
  alertsCount: number;
  sentAlertsCount: number;
  timestamp: string;
}> {
  const marketStatus = getMarketStatus();
  if (cronTickInFlight) {
    return {
      ok: true,
      skipped: true,
      marketStatus,
      scanned: false,
      newAlerts: 0,
      trackedOpen: 0,
      notifiedHits: 0,
      schedulesTriggered: [],
      alertsCount: alerts.length,
      sentAlertsCount: alerts.filter((a) => a.telegramSent).length,
      timestamp: new Date().toISOString(),
    };
  }
  cronTickInFlight = true;
  try {
    await ensureAlertsHydrated();
    const schedulesTriggered: string[] = [];

    const morningFired = await runDueMorningSchedules(
      {
        preMarketBattlePlan: config.preMarketBattlePlan,
        preMarketBattlePlanTime: config.preMarketBattlePlanTime,
        morningTokenCheck: config.morningTokenCheck,
        morningTokenCheckTime: config.morningTokenCheckTime,
        morningBrief: config.morningBrief,
        morningBriefTime: config.morningBriefTime,
        autoDemandSupply: config.autoDemandSupply,
        telegramEnabled: config.telegramEnabled,
      },
      sendTelegramText,
      triggerPreMarketBattlePlanTelegram,
      triggerGapZoneWatchlistTelegram
    ).catch(() => [] as string[]);
    schedulesTriggered.push(...morningFired);

    let scanned = false;
    let newAlerts = 0;
    if (marketStatus === 'open') {
      scanned = true;
      const scanRes = await runAlertScan().catch(() => ({ newAlerts: [] as TriggeredAlert[] }));
      newAlerts = scanRes.newAlerts.length;
    }

    const trackRes = await runDueOutcomeTracker(
      alerts,
      { telegramEnabled: config.telegramEnabled },
      (html) =>
        enqueueTelegramAlertMessage(html, undefined, {
          category: 'EXIT_SL_T1_T2',
          title: 'Trade Exit Alert (SL / T1 / T2)',
        })
    ).catch(() => ({ checkedCount: 0, notifiedCount: 0 }));

    const pmFired = await runDuePostMarketSchedule(
      () => alerts,
      {
        postMarketReport: config.postMarketReport,
        postMarketReportTime: config.postMarketReportTime,
        telegramEnabled: config.telegramEnabled,
      },
      sendTelegramText
    ).catch(() => false);
    if (pmFired) schedulesTriggered.push('postMarketReport');

    const outlookFired = await runDueTomorrowOutlookSchedule(
      {
        tomorrowOutlook: config.tomorrowOutlook,
        tomorrowOutlookTime: config.tomorrowOutlookTime,
        telegramEnabled: config.telegramEnabled,
      },
      triggerTomorrowOutlookTelegram
    ).catch(() => false);
    if (outlookFired) schedulesTriggered.push('tomorrowOutlook');

    // Wait for individual Telegram alert messages, audit logs, and DB writes before Cloud Run suspends CPU
    await flushTelegramQueue(20_000);
    await flushPendingJournalDbWrites(10_000);
    if (pendingTelegramLogWrites.size > 0) {
      await Promise.race([
        Promise.allSettled([...pendingTelegramLogWrites]),
        new Promise((r) => setTimeout(r, 5_000)),
      ]);
    }

    return {
      ok: true,
      marketStatus,
      scanned,
      newAlerts,
      trackedOpen: trackRes.checkedCount,
      notifiedHits: trackRes.notifiedCount,
      schedulesTriggered,
      alertsCount: alerts.length,
      sentAlertsCount: alerts.filter((a) => a.telegramSent).length,
      timestamp: new Date().toISOString(),
    };
  } finally {
    cronTickInFlight = false;
  }
}

export function getAlertsState(): AlertsStateResponse {
  const creds = getTelegramCreds();
  return {
    config: { ...config },
    telegram: {
      configured: creds.configured,
      hasToken: Boolean(creds.token),
      hasChatId: creds.primaryChatIds.length > 0,
      primaryChatIdsCount: creds.primaryChatIds.length,
      activeRecipientsCount: creds.targetChatIds.length,
      recipients: creds.recipients,
      lastSentAt: lastTelegramSentAt,
      lastError: lastTelegramError,
    },
    morning: getMorningStatus(),
    rules: [...rules],
    alerts: [...alerts],
    lastScanAt,
    marketStatus: getMarketStatus(),
  };
}

export function getTelegramBotUsername(): string | null {
  return lastTelegramBotUsername;
}

export function addCustomAlertRule(input: {
  sym: string;
  side: AlertSide;
  condition: AlertCondition;
  targetPrice: number;
  note?: string;
}): CustomAlertRule {
  const sym = input.sym.trim().toUpperCase();
  const rule: CustomAlertRule = {
    id: crypto.randomUUID(),
    sym,
    side: input.side,
    condition: input.condition,
    targetPrice: Math.round(input.targetPrice * 100) / 100,
    note: String(input.note || '').trim().slice(0, 120),
    active: true,
    triggeredAt: null,
    createdAt: new Date().toISOString(),
  };
  rules.unshift(rule);
  if (rules.length > 50) rules.pop();
  dbUpsertCustomRule(rule).catch((err) => console.error('Rule save failed:', err));
  return rule;
}

export function deleteCustomAlertRule(id: string): boolean {
  const idx = rules.findIndex((r) => r.id === id);
  if (idx === -1) return false;
  rules.splice(idx, 1);
  dbDeleteCustomRule(id).catch((err) => console.error('Rule delete failed:', err));
  return true;
}

export function updateAlertConfig(patch: Partial<AlertScannerConfig>): AlertScannerConfig {
  if (typeof patch.autoBuySell === 'boolean') config.autoBuySell = patch.autoBuySell;
  if (typeof patch.autoSwing === 'boolean') config.autoSwing = patch.autoSwing;
  if (typeof patch.autoOptionOi === 'boolean') config.autoOptionOi = patch.autoOptionOi;
  if (typeof patch.autoOptionSignals === 'boolean') config.autoOptionSignals = patch.autoOptionSignals;
  if (typeof patch.autoOrbVwap === 'boolean') config.autoOrbVwap = patch.autoOrbVwap;
  if (typeof patch.autoDemandSupply === 'boolean') config.autoDemandSupply = patch.autoDemandSupply;
  if (
    patch.telegramAlertMode === 'ALL_RULES' ||
    patch.telegramAlertMode === 'DZ_SZ_ANCHOR' ||
    patch.telegramAlertMode === 'CONFLUENCE'
  ) {
    config.telegramAlertMode = patch.telegramAlertMode;
    config.requireDsZoneAnchor = patch.telegramAlertMode === 'DZ_SZ_ANCHOR';
  } else if (typeof patch.requireDsZoneAnchor === 'boolean') {
    config.requireDsZoneAnchor = patch.requireDsZoneAnchor;
    config.telegramAlertMode = patch.requireDsZoneAnchor ? 'DZ_SZ_ANCHOR' : 'ALL_RULES';
  }
  if (typeof patch.demandSupplyMinScore === 'number' && Number.isFinite(patch.demandSupplyMinScore)) {
    config.demandSupplyMinScore = Math.max(55, Math.min(95, Math.round(patch.demandSupplyMinScore)));
  }
  if (typeof patch.preMarketBattlePlan === 'boolean') config.preMarketBattlePlan = patch.preMarketBattlePlan;
  if (typeof patch.preMarketBattlePlanTime === 'string') {
    config.preMarketBattlePlanTime = sanitizeHhMm(patch.preMarketBattlePlanTime, config.preMarketBattlePlanTime);
  }
  if (typeof patch.morningTokenCheck === 'boolean') config.morningTokenCheck = patch.morningTokenCheck;
  if (typeof patch.morningTokenCheckTime === 'string') {
    config.morningTokenCheckTime = sanitizeHhMm(patch.morningTokenCheckTime, config.morningTokenCheckTime);
  }
  if (typeof patch.morningBrief === 'boolean') config.morningBrief = patch.morningBrief;
  if (typeof patch.morningBriefTime === 'string') {
    config.morningBriefTime = sanitizeHhMm(patch.morningBriefTime, config.morningBriefTime);
  }
  if (typeof patch.postMarketReport === 'boolean') config.postMarketReport = patch.postMarketReport;
  if (typeof patch.postMarketReportTime === 'string') {
    config.postMarketReportTime = sanitizeHhMm(patch.postMarketReportTime, config.postMarketReportTime);
  }
  if (typeof patch.tomorrowOutlook === 'boolean') config.tomorrowOutlook = patch.tomorrowOutlook;
  if (typeof patch.tomorrowOutlookTime === 'string') {
    config.tomorrowOutlookTime = sanitizeHhMm(patch.tomorrowOutlookTime, config.tomorrowOutlookTime);
  }
  if (typeof patch.telegramEnabled === 'boolean') config.telegramEnabled = patch.telegramEnabled;
  if (typeof patch.thresholdPct === 'number' && Number.isFinite(patch.thresholdPct)) {
    config.thresholdPct = Math.max(0.5, Math.min(10, Math.round(patch.thresholdPct * 10) / 10));
  }
  savePersistedAlertConfig(config);
  dbSetAppState('alert_config', { ...config } as unknown as Record<string, unknown>).catch((err) =>
    console.error('Alert config save failed:', err)
  );
  return { ...config };
}

export function clearAlertHistory() {
  alerts.length = 0;
  cooldowns.clear();
  clearAlertJournal();
}

export async function getPostMarketAudit(
  scope: 'today' | 'all' = 'today',
  deliveryFilter: 'sent' | 'all' = 'sent',
  forceRefresh = false
) {
  return runPostMarketAnalysis(alerts, scope, { deliveryFilter, forceRefresh });
}

export async function triggerPostMarketTelegramReport(deliveryFilter: 'sent' | 'all' = 'sent') {
  return sendPostMarketTelegramReport(alerts, sendTelegramText, undefined, { deliveryFilter });
}

export async function probeTelegramBot(): Promise<{
  ok: boolean;
  botUsername: string | null;
  botName: string | null;
  error?: string;
}> {
  const { token } = getTelegramCreds();
  if (!token) {
    return {
      ok: false,
      botUsername: null,
      botName: null,
      error: 'TELEGRAM_BOT_TOKEN is missing. Add it in AI Studio Settings → Secrets.',
    };
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/getMe`, {
      signal: AbortSignal.timeout(7000),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || !json?.ok) {
      const msg = String(json?.description || `Telegram HTTP ${res.status}`);
      lastTelegramError = msg;
      return { ok: false, botUsername: null, botName: null, error: msg };
    }
    const username = json?.result?.username ? `@${String(json.result.username)}` : null;
    const botName = json?.result?.first_name ? String(json.result.first_name) : null;
    lastTelegramBotUsername = username;
    return { ok: true, botUsername: username, botName };
  } catch (err: any) {
    return {
      ok: false,
      botUsername: null,
      botName: null,
      error: err?.message || 'Telegram getMe request failed',
    };
  }
}

export async function discoverTelegramSubscribers(): Promise<{
  ok: boolean;
  botUsername: string | null;
  chats: TelegramDiscoveredChat[];
  message: string;
}> {
  const { token, primaryChatIds, recipients } = getTelegramCreds();
  if (!token) {
    return {
      ok: false,
      botUsername: null,
      chats: [],
      message: 'TELEGRAM_BOT_TOKEN is missing in Settings → Secrets.',
    };
  }
  const probe = await probeTelegramBot();
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${encodeURIComponent(token)}/getUpdates?limit=60`,
      { signal: AbortSignal.timeout(8000) }
    );
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || !json?.ok) {
      const desc = String(json?.description || `Telegram HTTP ${res.status}`);
      return {
        ok: false,
        botUsername: probe.botUsername,
        chats: [],
        message: desc.toLowerCase().includes('webhook')
          ? 'Your bot currently has a webhook active, so auto-detect via getUpdates is unavailable. Paste numeric Chat IDs manually.'
          : desc,
      };
    }

    const updates: any[] = Array.isArray(json.result) ? json.result : [];
    const migratedOldIds = new Set<string>();
    for (const u of updates) {
      if (u?.message?.migrate_to_chat_id != null && u?.message?.chat?.id != null) {
        migratedOldIds.add(String(u.message.chat.id));
      }
    }

    const seen = new Map<string, TelegramDiscoveredChat>();
    const knownSet = new Set([
      ...primaryChatIds.map((c) => c.toLowerCase()),
      ...recipients.map((r) => r.chatId.toLowerCase()),
    ]);

    for (let i = updates.length - 1; i >= 0; i--) {
      const u = updates[i];
      const chat =
        u?.message?.chat ||
        u?.my_chat_member?.chat ||
        u?.chat_member?.chat ||
        u?.channel_post?.chat ||
        u?.edited_message?.chat ||
        u?.callback_query?.message?.chat;
      if (!chat || chat.id == null) continue;
      const chatId = String(chat.id);
      if (migratedOldIds.has(chatId)) continue;
      if (seen.has(chatId)) continue;

      const rawType = String(chat.type || 'private');
      const type: TelegramDiscoveredChat['type'] =
        rawType === 'group' || rawType === 'supergroup' || rawType === 'channel'
          ? rawType
          : 'private';

      const fullName = [chat.first_name, chat.last_name].filter(Boolean).join(' ').trim();
      const label =
        String(chat.title || fullName || (chat.username ? `@${chat.username}` : chatId)).trim().slice(0, 60);

      seen.set(chatId, {
        chatId,
        label,
        username: chat.username ? `@${String(chat.username)}` : null,
        type,
        alreadyAdded: knownSet.has(chatId.toLowerCase()),
      });
    }

    const chats = Array.from(seen.values());
    return {
      ok: true,
      botUsername: probe.botUsername,
      chats,
      message:
        chats.length > 0
          ? `Found ${chats.length} Telegram chat${chats.length > 1 ? 's' : ''} that recently interacted with your bot.`
          : `No recent chats found yet. Ask users to open ${probe.botUsername || 'your bot'} in Telegram and tap Start, then detect again.`,
    };
  } catch (err: any) {
    return {
      ok: false,
      botUsername: probe.botUsername,
      chats: [],
      message: err?.message || 'Could not query Telegram updates.',
    };
  }
}

export async function sendTestTelegramAlert(targetChatId?: string): Promise<{
  ok: boolean;
  botUsername: string | null;
  botName: string | null;
  deliveredCount?: number;
  totalTargets?: number;
  error?: string;
}> {
  const probe = await probeTelegramBot();
  const activeBroker = getAppSettings().activeBroker;
  const brokerName = BROKER_DEFINITIONS[activeBroker]?.name || activeBroker;
  const now = new Date().toISOString();
  const msg = [
    `<b>✅ Vin's Market · Telegram Connected</b>`,
    `Your Telegram Bot${probe.botUsername ? ` (${escapeHtml(probe.botUsername)})` : ''} is live and ready to deliver real-time <b>BUY</b>, <b>SELL</b> &amp; <b>Option CE/PE</b> alerts.`,
    `Active Broker: <b>${escapeHtml(brokerName)}</b> · Surge Threshold: ±${config.thresholdPct}% · ${istTimeLabel(now)}`,
  ].join('\n');
  const sent = await sendTelegramText(msg, {
    ...(targetChatId ? { targetChatId } : {}),
    logMeta: { category: 'TEST_MESSAGE', title: 'Telegram Connection Test' },
  });
  return {
    ok: sent.ok,
    botUsername: probe.botUsername,
    botName: probe.botName,
    deliveredCount: sent.deliveredCount,
    totalTargets: sent.totalTargets,
    error: sent.error,
  };
}

export async function verifyTelegramChatTarget(rawInput: string): Promise<
  | {
      ok: true;
      chatId: string;
      suggestedLabel?: string;
      type?: 'private' | 'group' | 'supergroup' | 'channel';
    }
  | { ok: false; error: string }
> {
  const normalized = normalizeTelegramChatId(rawInput);
  if (!normalized) {
    return {
      ok: false,
      error:
        'Enter a valid numeric Chat ID (e.g. 987654321 or -1001234567890) or a public @channelname. Phone numbers with + or spaces are not Telegram Chat IDs.',
    };
  }

  const { token } = getTelegramCreds();
  if (!token) {
    return { ok: true, chatId: normalized };
  }

  if (!lastTelegramBotUsername) {
    await probeTelegramBot().catch(() => {});
  }
  const botRef = lastTelegramBotUsername || 'your bot';
  const botHandle = botRef.replace(/^@/, '');

  try {
    const fetchChat = async (targetId: string) => {
      const res = await fetch(
        `https://api.telegram.org/bot${encodeURIComponent(token)}/getChat?chat_id=${encodeURIComponent(targetId)}`,
        { signal: AbortSignal.timeout(7000) }
      );
      const json: any = await res.json().catch(() => ({}));
      return { res, json };
    };

    let { res, json } = await fetchChat(normalized);
    if ((!res.ok || !json?.ok) && json?.parameters?.migrate_to_chat_id != null) {
      const migratedId = String(json.parameters.migrate_to_chat_id).trim();
      ({ res, json } = await fetchChat(migratedId));
    }

    if (res.ok && json?.ok && json.result) {
      const chat = json.result;
      const rawType = String(chat.type || 'private');
      const type: 'private' | 'group' | 'supergroup' | 'channel' =
        rawType === 'group' || rawType === 'supergroup' || rawType === 'channel'
          ? rawType
          : 'private';
      const fullName = [chat.first_name, chat.last_name].filter(Boolean).join(' ').trim();
      const suggestedLabel =
        String(chat.title || fullName || (chat.username ? `@${chat.username}` : '')).trim().slice(0, 60) || undefined;
      return {
        ok: true,
        chatId: String(chat.id ?? normalized),
        suggestedLabel,
        type,
      };
    }

    const rawErr = String(json?.description || `Telegram HTTP ${res.status}`);
    const lower = rawErr.toLowerCase();
    if (lower.includes('upgraded to a supergroup')) {
      return {
        ok: false,
        error:
          'This group was upgraded to a Supergroup, so its old Chat ID no longer works. Send a quick message inside the group, click "Detect Users Who Messaged Bot", and add the new -100... ID.',
      };
    }
    if (lower.includes('chat not found') || res.status === 400) {
      if (normalized.startsWith('@')) {
        return {
          ok: false,
          error: `Telegram couldn't reach "${normalized}" — bots can only send by @username to public Channels, NOT personal @usernames. Ask the user to open https://t.me/${botHandle} and tap Start, then click "Detect Users Who Messaged Bot".`,
        };
      }
      if (/^\d{10}$/.test(normalized)) {
        return {
          ok: false,
          error: `Chat not found for "${normalized}". Make sure this is their Telegram Chat ID (not a 10-digit mobile number), and ask them to open https://t.me/${botHandle} and tap Start first.`,
        };
      }
      if (normalized.startsWith('-')) {
        return {
          ok: false,
          error: `Group/Channel "${normalized}" not found — add ${botRef} to the group/channel first (promote to Admin for channels) and verify the -100 prefix.`,
        };
      }
      return {
        ok: false,
        error: `Chat not found for "${normalized}" — Telegram requires the user to open https://t.me/${botHandle} and tap Start before the bot can message them.`,
      };
    }
    return { ok: true, chatId: normalized };
  } catch {
    // Allow adding on transient network timeout so user isn't blocked offline
    return { ok: true, chatId: normalized };
  }
}

export async function triggerMorningTokenCheck(notifyTelegram = true) {
  return runTokenCheckAndNotify(sendTelegramText, { notifyTelegram });
}

export async function triggerOpeningBellBrief() {
  return sendOpeningBellBrief(sendTelegramText);
}

export async function triggerPreMarketBattlePlanTelegram() {
  const plan = await getPreMarketBattlePlan(true);
  const html = buildPreMarketTelegramHtml(plan);
  return sendTelegramText(html, {
    logMeta: { category: 'PRE_MARKET_BATTLE_PLAN', title: 'Pre-Market Battle Plan' },
  });
}

export async function triggerTomorrowOutlookTelegram() {
  const outlook = await getTomorrowOutlook(true);
  const html = buildTomorrowOutlookTelegramHtml(outlook);
  return sendTelegramText(html, {
    logMeta: { category: 'TOMORROW_OUTLOOK', title: 'Tomorrow Market Outlook' },
  });
}

export function getKnownSymbolList(): string[] {
  return ['NIFTY', 'BANKNIFTY', 'SENSEX', ...Object.keys(CORE_MAP)];
}
