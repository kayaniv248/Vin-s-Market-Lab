import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import PDFDocument from 'pdfkit';
import jpeg from 'jpeg-js';
import { Resvg } from '@resvg/resvg-js';
import type {
  AlertCategory,
  AlertInstrumentType,
  PostMarketOutcome,
  ReportDeliveryScope,
  ReportLegItem,
  ReportPeriodMode,
  ReportPeriodRollup,
  ReportSummaryResponse,
  ReportSummaryStats,
  ReportTradeRow,
  TelegramLogCategory,
  TelegramLogEntry,
  TelegramLogsResponse,
  TriggeredAlert,
} from '../src/types/market.ts';
import {
  dbGetAvailableAlertDates,
  dbGetTelegramStatsForPeriod,
  dbQueryAlertsByPeriod,
  dbQueryTelegramLogs,
} from '../src/db/reports.ts';
import { EMBEDDED_FONTS } from './embeddedFonts.ts';
import { FALLBACK_FNO_LOTS } from './optionSignals.ts';
import { sendTelegramDocument, sendTelegramPhoto } from './alerts.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = path.resolve(__dirname, 'fonts');

let cachedFontPaths: { sans: string; sansBold: string; mono: string; monoBold: string; all: string[] } | null = null;

function resolveFontPaths() {
  if (cachedFontPaths && cachedFontPaths.all.every((p) => fs.existsSync(p))) {
    return cachedFontPaths;
  }

  const pick = (name: string) => {
    const disk = path.join(FONTS_DIR, name);
    if (fs.existsSync(disk)) return disk;
    const tmpDir = path.join(os.tmpdir(), 'vins-market-fonts');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, name);
    const embedded = EMBEDDED_FONTS.find((f) => f.filename === name);
    if (embedded && (!fs.existsSync(tmp) || fs.statSync(tmp).size < 1000)) {
      fs.writeFileSync(tmp, Buffer.from(embedded.base64, 'base64'));
    }
    return tmp;
  };

  const sans = pick('DejaVuSans.ttf');
  const sansBold = pick('DejaVuSans-Bold.ttf');
  const mono = pick('DejaVuSansMono.ttf');
  const monoBold = pick('DejaVuSansMono-Bold.ttf');
  cachedFontPaths = { sans, sansBold, mono, monoBold, all: [sans, sansBold, mono, monoBold] };
  return cachedFontPaths;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function getTodayIst(): string {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

function toIstDateStr(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return getTodayIst();
  return new Date(ts + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

function fmtIstHHMM(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '—';
  return new Date(ts + 5.5 * 3600 * 1000).toISOString().slice(11, 16);
}

function fmtIstDateTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const ist = new Date(ts + 5.5 * 3600 * 1000).toISOString();
  return `${ist.slice(0, 10)} ${ist.slice(11, 19)}`;
}

function fmtPeriodLabel(mode: ReportPeriodMode, periodKey: string): string {
  if (mode === 'daily') {
    const [y, m, d] = periodKey.split('-').map(Number);
    if (y && m && d) return `${d} ${MONTH_NAMES[m - 1] || m} ${y}`;
    return periodKey;
  }
  if (mode === 'monthly') {
    const [y, m] = periodKey.split('-').map(Number);
    if (y && m) return `${MONTH_NAMES[m - 1] || m} ${y}`;
    return periodKey;
  }
  return periodKey;
}

function fmtShortDateLabel(dateStr: string): string {
  const [, m, d] = dateStr.split('-').map(Number);
  if (m && d) return `${d} ${MONTH_NAMES[m - 1] || m}`;
  return dateStr;
}

function fmtInr(n: number): string {
  if (!Number.isFinite(n)) return '—';
  const r = round2(n);
  return `₹${r.toLocaleString('en-IN', {
    minimumFractionDigits: Math.abs(r) >= 1000 ? 1 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtSignedInr(n: number): string {
  const abs = Math.abs(Math.round(n)).toLocaleString('en-IN');
  if (n > 0) return `+₹${abs}`;
  if (n < 0) return `-₹${abs}`;
  return '₹0';
}

function fmtLevelWithTime(price: number, hitTime: string | null): string {
  const p = fmtInr(price);
  return hitTime ? `${p} (${hitTime})` : `${p} (—)`;
}

function escXml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function csvCell(v: unknown): string {
  let s = String(v ?? '').replace(/\r?\n/g, ' ');
  // Guard against spreadsheet formula execution without altering numeric values (e.g. -1250.50)
  const isNumericLiteral = typeof v === 'number' || /^[-+]?\d+(\.\d+)?%?$/.test(s.trim());
  if (!isNumericLiteral && /^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function inferInstType(alert: TriggeredAlert): AlertInstrumentType {
  if (alert.instrumentType) return alert.instrumentType;
  if (alert.optionType || alert.strike) {
    return alert.sym === 'NIFTY' || alert.sym === 'BANKNIFTY' || alert.sym === 'SENSEX'
      ? 'INDEX_OPT'
      : 'STOCK_OPT';
  }
  return 'EQUITY';
}

function isWinOutcome(o: PostMarketOutcome, pnl: number): boolean {
  return o === 'TARGET_2' || o === 'TARGET_1' || o === 'PROFIT' || pnl > 0;
}

function isLossOutcome(o: PostMarketOutcome, pnl: number): boolean {
  return o === 'SL_HIT' || o === 'LOSS' || pnl < 0;
}

function normalizePeriodKey(mode: ReportPeriodMode, raw?: string): string {
  const today = getTodayIst();
  const s = String(raw || '').trim();
  if (mode === 'daily') {
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : today;
  }
  if (mode === 'monthly') {
    return /^\d{4}-\d{2}$/.test(s) ? s : today.slice(0, 7);
  }
  return /^\d{4}$/.test(s) ? s : today.slice(0, 4);
}

function mapAlertToReportRow(alert: TriggeredAlert): ReportTradeRow {
  const instType = inferInstType(alert);
  const entryPrice = round2(alert.entryPrice && alert.entryPrice > 0 ? alert.entryPrice : alert.ltp || 0);
  const isOpt = instType === 'INDEX_OPT' || instType === 'STOCK_OPT';

  let stopLoss = alert.stopLoss ?? 0;
  let target1 = alert.target1 ?? 0;
  let target2 = alert.target2 ?? 0;
  if (!stopLoss || !target1) {
    if (isOpt) {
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

  const lotSize =
    alert.lotSize && alert.lotSize > 0
      ? alert.lotSize
      : alert.savedOutcome?.lotSize && alert.savedOutcome.lotSize > 0
        ? alert.savedOutcome.lotSize
        : FALLBACK_FNO_LOTS[alert.sym] || (entryPrice > 0 ? Math.max(1, Math.round(100000 / entryPrice)) : 1);

  const saved = alert.savedOutcome;
  const contractLabel =
    alert.contractLabel ||
    (isOpt && alert.strike && alert.optionType ? `${alert.sym} ${alert.strike} ${alert.optionType}` : alert.sym);

  const legs: ReportLegItem[] =
    saved?.legs && saved.legs.length > 0
      ? saved.legs.map((l) => ({
          legNumber: l.legNumber,
          isReentry: Boolean(l.isReentry),
          recommendedAtIst: l.recommendedAtIst || fmtIstHHMM(l.time),
          entryPrice: round2(l.entryPrice),
          stopLoss: round2(l.stopLoss),
          target1: round2(l.target1),
          target2: round2(l.target2),
          slHitTime: l.slHitTime ?? null,
          t1HitTime: l.t1HitTime ?? null,
          t2HitTime: l.t2HitTime ?? null,
          exitPrice: round2(l.exitPrice),
          pointsMove: round2(l.pointsMove),
          pctMove: round2(l.pctMove),
          oneLotCapital: round2(l.oneLotCapital),
          oneLotPnl: round2(l.oneLotPnl),
          oneLotRoiPct: round2(l.oneLotRoiPct),
          outcome: l.outcome,
          outcomeLabel: l.outcomeLabel,
        }))
      : [];

  const totalPnl =
    legs.length > 1
      ? round2(legs.reduce((acc, l) => acc + l.oneLotPnl, 0))
      : round2(saved?.oneLotPnl ?? 0);
  const oneLotCapital = round2(saved?.oneLotCapital ?? entryPrice * lotSize);

  return {
    alertId: alert.id,
    sessionDate: alert.sessionDate || toIstDateStr(alert.time),
    timeIso: alert.time,
    entryTimeIst: fmtIstHHMM(alert.time),
    sym: alert.sym,
    name: alert.name || alert.sym,
    sector: alert.sector || '',
    category: alert.category,
    instrumentType: instType,
    contractLabel,
    side: alert.side,
    optionType: alert.optionType,
    strike: alert.strike,
    lotSize,
    entryPrice,
    stopLoss: round2(stopLoss),
    target1: round2(target1),
    target2: round2(target2),
    slHitTime: saved?.slHitTime ?? null,
    t1HitTime: saved?.t1HitTime ?? null,
    t2HitTime: saved?.t2HitTime ?? null,
    exitPrice: round2(saved?.exitPrice ?? entryPrice),
    currentPrice: round2(saved?.currentPrice ?? entryPrice),
    pointsMove: round2(saved?.pointsMove ?? 0),
    pctMove: round2(saved?.pctMove ?? 0),
    oneLotCapital,
    oneLotPnl: totalPnl,
    oneLotRoiPct: oneLotCapital > 0 ? round2((totalPnl / oneLotCapital) * 100) : 0,
    outcome: saved?.status ?? 'FLAT',
    outcomeLabel: saved?.outcomeLabel ?? 'Pending / Flat',
    finalized: Boolean(saved?.finalized),
    telegramSent: Boolean(alert.telegramSent),
    verdictNote: saved?.verdictNote ?? 'Awaiting outcome update',
    legCount: Math.max(1, legs.length),
    legs,
  };
}

export interface ReportFilterOptions {
  inst?: string;
  outcome?: string;
  search?: string;
}

function applyTradeFilters(rows: ReportTradeRow[], filters?: ReportFilterOptions): ReportTradeRow[] {
  if (!filters) return rows;
  const inst = (filters.inst || 'ALL').toUpperCase();
  const outcome = (filters.outcome || 'ALL').toUpperCase();
  const q = (filters.search || '').trim().toUpperCase();
  return rows.filter((t) => {
    if (inst !== 'ALL' && t.instrumentType !== inst) return false;
    if (outcome === 'SUCCEEDED' && !isWinOutcome(t.outcome, t.oneLotPnl)) return false;
    if (outcome === 'FAILED' && !isLossOutcome(t.outcome, t.oneLotPnl)) return false;
    if (outcome === 'FLAT' && (isWinOutcome(t.outcome, t.oneLotPnl) || isLossOutcome(t.outcome, t.oneLotPnl))) {
      return false;
    }
    if (
      q &&
      !t.contractLabel.toUpperCase().includes(q) &&
      !t.sym.toUpperCase().includes(q) &&
      !t.name.toUpperCase().includes(q)
    ) {
      return false;
    }
    return true;
  });
}

function buildRollups(mode: ReportPeriodMode, rows: ReportTradeRow[]): ReportPeriodRollup[] {
  if (mode === 'daily') return [];
  const bucket = new Map<string, ReportTradeRow[]>();
  for (const r of rows) {
    const key = mode === 'monthly' ? r.sessionDate : r.sessionDate.slice(0, 7);
    const list = bucket.get(key) || [];
    list.push(r);
    bucket.set(key, list);
  }
  return [...bucket.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, list]) => {
      let wins = 0;
      let losses = 0;
      let flat = 0;
      let t1Hits = 0;
      let t2Hits = 0;
      let slHits = 0;
      let netPnl = 0;
      let telegramSentCount = 0;
      for (const t of list) {
        if (isWinOutcome(t.outcome, t.oneLotPnl)) wins++;
        else if (isLossOutcome(t.outcome, t.oneLotPnl)) losses++;
        else flat++;
        if (t.t1HitTime) t1Hits++;
        if (t.t2HitTime) t2Hits++;
        if (t.slHitTime) slHits++;
        netPnl += t.oneLotPnl;
        if (t.telegramSent) telegramSentCount++;
      }
      const decided = wins + losses;
      return {
        key,
        label: mode === 'monthly' ? fmtShortDateLabel(key) : fmtPeriodLabel('monthly', key),
        totalTrades: list.length,
        wins,
        losses,
        flat,
        winRate: decided > 0 ? round2((wins / decided) * 100) : 0,
        t1Hits,
        t2Hits,
        slHits,
        netPnl: round2(netPnl),
        avgPnl: list.length > 0 ? round2(netPnl / list.length) : 0,
        telegramSentCount,
      };
    });
}

function buildSummaryStats(
  rows: ReportTradeRow[],
  tgStats: { total: number; ok: number; failed: number }
): ReportSummaryStats {
  const uniqueSet = new Set<string>();
  let reentryLegs = 0;
  let wins = 0;
  let losses = 0;
  let flat = 0;
  let t1Hits = 0;
  let t2Hits = 0;
  let slHits = 0;
  let netPnl = 0;
  let bestTradePnl = rows.length ? rows[0].oneLotPnl : 0;
  let worstTradePnl = rows.length ? rows[0].oneLotPnl : 0;
  let telegramSentTrades = 0;

  for (const t of rows) {
    uniqueSet.add(t.contractLabel);
    if (t.legCount > 1) reentryLegs += t.legCount - 1;
    if (isWinOutcome(t.outcome, t.oneLotPnl)) wins++;
    else if (isLossOutcome(t.outcome, t.oneLotPnl)) losses++;
    else flat++;
    if (t.t1HitTime) t1Hits++;
    if (t.t2HitTime) t2Hits++;
    if (t.slHitTime) slHits++;
    netPnl += t.oneLotPnl;
    if (t.oneLotPnl > bestTradePnl) bestTradePnl = t.oneLotPnl;
    if (t.oneLotPnl < worstTradePnl) worstTradePnl = t.oneLotPnl;
    if (t.telegramSent) telegramSentTrades++;
  }
  const decided = wins + losses;
  return {
    totalTrades: rows.length,
    uniqueInstruments: uniqueSet.size,
    reentryLegs,
    wins,
    losses,
    flat,
    winRate: decided > 0 ? round2((wins / decided) * 100) : 0,
    t1Hits,
    t2Hits,
    slHits,
    netPnl: round2(netPnl),
    avgPnl: rows.length > 0 ? round2(netPnl / rows.length) : 0,
    bestTradePnl: round2(bestTradePnl),
    worstTradePnl: round2(worstTradePnl),
    telegramSentTrades,
    telegramDeliveryTotal: tgStats.total,
    telegramDeliveryOk: tgStats.ok,
    telegramDeliveryFailed: tgStats.failed,
    telegramSuccessRate: tgStats.total > 0 ? round2((tgStats.ok / tgStats.total) * 100) : 0,
  };
}

export async function getReportSummary(params: {
  mode: ReportPeriodMode;
  periodKey?: string;
  delivery?: ReportDeliveryScope;
  filters?: ReportFilterOptions;
}): Promise<ReportSummaryResponse> {
  const mode: ReportPeriodMode =
    params.mode === 'monthly' || params.mode === 'yearly' ? params.mode : 'daily';
  const periodKey = normalizePeriodKey(mode, params.periodKey);
  const delivery: ReportDeliveryScope = params.delivery === 'all' ? 'all' : 'sent';

  const [alerts, availDates, tgStats] = await Promise.all([
    dbQueryAlertsByPeriod({ mode, periodKey, delivery }),
    dbGetAvailableAlertDates(),
    dbGetTelegramStatsForPeriod({ mode, periodKey }),
  ]);

  const mapped = alerts.map(mapAlertToReportRow);
  const trades = applyTradeFilters(mapped, params.filters);

  const today = getTodayIst();
  const dateSet = new Set<string>([today, ...availDates]);
  const availableDates = [...dateSet].sort((a, b) => b.localeCompare(a));
  const availableMonths = [...new Set(availableDates.map((d) => d.slice(0, 7)))].sort((a, b) =>
    b.localeCompare(a)
  );
  const availableYears = [...new Set(availableDates.map((d) => d.slice(0, 4)))].sort((a, b) =>
    b.localeCompare(a)
  );

  return {
    mode,
    periodKey,
    periodLabel: fmtPeriodLabel(mode, periodKey),
    delivery,
    generatedAt: new Date().toISOString(),
    availableDates,
    availableMonths,
    availableYears,
    summary: buildSummaryStats(trades, tgStats),
    rollups: buildRollups(mode, trades),
    trades,
  };
}

export async function getTelegramLogsReport(params: {
  fromDate?: string;
  toDate?: string;
  category?: string;
  status?: string;
  search?: string;
  limit?: number;
  offset?: number;
}): Promise<TelegramLogsResponse> {
  const limit = Math.min(500, Math.max(1, Number(params.limit) || 200));
  const offset = Math.max(0, Number(params.offset) || 0);
  const status =
    params.status === 'SENT' || params.status === 'FAILED' ? params.status : 'ALL';
  const category = (params.category || 'ALL') as TelegramLogCategory | 'ALL';

  const res = await dbQueryTelegramLogs({
    fromDate: params.fromDate && /^\d{4}-\d{2}-\d{2}$/.test(params.fromDate) ? params.fromDate : undefined,
    toDate: params.toDate && /^\d{4}-\d{2}-\d{2}$/.test(params.toDate) ? params.toDate : undefined,
    category,
    status,
    search: params.search,
    limit,
    offset,
  });

  return {
    generatedAt: new Date().toISOString(),
    total: res.total,
    limit,
    offset,
    summary: {
      total: res.total,
      succeeded: res.succeeded,
      failed: res.failed,
      successRate: res.total > 0 ? round2((res.succeeded / res.total) * 100) : 0,
    },
    logs: res.logs,
  };
}

// ==========================================
// CSV Exporters (UTF-8 BOM for Excel ₹ support)
// ==========================================

export function buildTradesCsv(report: ReportSummaryResponse): Buffer {
  const header = [
    'Date (IST)',
    'Entry Time (IST)',
    'Leg',
    'Symbol',
    'Contract',
    'Type',
    'Side',
    'Lot Size',
    'Entry Price (₹)',
    'Stop Loss (₹)',
    'SL Hit Time (IST)',
    'TGT1 (₹)',
    'TGT1 Hit Time (IST)',
    'TGT2 (₹)',
    'TGT2 Hit Time (IST)',
    'Exit Price (₹)',
    'Points Move',
    'Move %',
    '1-Lot Capital (₹)',
    '1-Lot P&L (₹)',
    'ROI %',
    'Outcome',
    'Telegram Sent',
    'Finalized',
    'Note',
  ];

  const lines = [header.map(csvCell).join(',')];

  for (const t of report.trades) {
    if (t.legs.length > 1) {
      for (const leg of t.legs) {
        lines.push(
          [
            t.sessionDate,
            leg.recommendedAtIst,
            leg.isReentry ? `RE #${leg.legNumber}` : 'Entry #1',
            t.sym,
            t.contractLabel,
            t.instrumentType,
            t.side,
            t.lotSize,
            leg.entryPrice.toFixed(2),
            leg.stopLoss.toFixed(2),
            leg.slHitTime || '',
            leg.target1.toFixed(2),
            leg.t1HitTime || '',
            leg.target2.toFixed(2),
            leg.t2HitTime || '',
            leg.exitPrice.toFixed(2),
            leg.pointsMove.toFixed(2),
            leg.pctMove.toFixed(2),
            leg.oneLotCapital.toFixed(2),
            leg.oneLotPnl.toFixed(2),
            leg.oneLotRoiPct.toFixed(2),
            leg.outcomeLabel,
            t.telegramSent ? 'Yes' : 'No',
            t.finalized ? 'Yes' : 'No',
            t.verdictNote,
          ]
            .map(csvCell)
            .join(',')
        );
      }
    } else {
      lines.push(
        [
          t.sessionDate,
          t.entryTimeIst,
          'Entry #1',
          t.sym,
          t.contractLabel,
          t.instrumentType,
          t.side,
          t.lotSize,
          t.entryPrice.toFixed(2),
          t.stopLoss.toFixed(2),
          t.slHitTime || '',
          t.target1.toFixed(2),
          t.t1HitTime || '',
          t.target2.toFixed(2),
          t.t2HitTime || '',
          t.exitPrice.toFixed(2),
          t.pointsMove.toFixed(2),
          t.pctMove.toFixed(2),
          t.oneLotCapital.toFixed(2),
          t.oneLotPnl.toFixed(2),
          t.oneLotRoiPct.toFixed(2),
          t.outcomeLabel,
          t.telegramSent ? 'Yes' : 'No',
          t.finalized ? 'Yes' : 'No',
          t.verdictNote,
        ]
          .map(csvCell)
          .join(',')
      );
    }
  }

  return Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf8');
}

export function buildTelegramLogsCsv(logsRes: TelegramLogsResponse): Buffer {
  const header = [
    'Date (IST)',
    'Time (IST)',
    'Category',
    'Delivery Type',
    'Symbol / Contract',
    'Title',
    'Status',
    'Delivered',
    'Total Targets',
    'Recipient',
    'Message Preview',
    'Error Message',
  ];
  const lines = [header.map(csvCell).join(',')];
  for (const l of logsRes.logs) {
    lines.push(
      [
        l.sessionDate,
        fmtIstDateTime(l.sentAt).slice(11, 19),
        l.category,
        l.deliveryType,
        l.contractLabel || l.symbol || '',
        l.title,
        l.ok ? 'SENT' : 'FAILED',
        l.deliveredCount,
        l.totalTargets,
        l.recipientMask,
        l.messagePreview,
        l.errorMessage || '',
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf8');
}

// ==========================================
// PDF Exporters (pdfkit + Embedded DejaVu TTF for ₹)
// ==========================================

const PDF_CORE_RULES: AlertCategory[] = [
  'DS_ZONE',
  'ORB_VWAP',
  'SWING_VCP',
  'MOMENTUM',
  'OPTION_OI',
  'OPTION_SIGNAL',
];

const PDF_RULE_LABELS: Record<AlertCategory, string> = {
  DS_ZONE: 'Demand & Supply Zone',
  ORB_VWAP: '15m ORB / VWAP',
  SWING_VCP: 'Swing VCP',
  MOMENTUM: 'Momentum Surge',
  OPTION_OI: 'Option Chain OI / PCR',
  OPTION_SIGNAL: 'Option Signal (CE / PE)',
  CUSTOM: 'Custom Price Alert',
};

interface PdfRuleStatRow {
  category: AlertCategory;
  label: string;
  totalTrades: number;
  wins: number;
  losses: number;
  flat: number;
  winRate: number;
  t1Hits: number;
  t2Hits: number;
  slHits: number;
  netPnl: number;
  avgPnl: number;
}

function buildRuleBreakdownForPdf(rows: ReportTradeRow[]): PdfRuleStatRow[] {
  const map = new Map<AlertCategory, PdfRuleStatRow>();
  const ensure = (cat: AlertCategory): PdfRuleStatRow => {
    let r = map.get(cat);
    if (!r) {
      r = {
        category: cat,
        label: PDF_RULE_LABELS[cat] || cat,
        totalTrades: 0,
        wins: 0,
        losses: 0,
        flat: 0,
        winRate: 0,
        t1Hits: 0,
        t2Hits: 0,
        slHits: 0,
        netPnl: 0,
        avgPnl: 0,
      };
      map.set(cat, r);
    }
    return r;
  };

  for (const cat of PDF_CORE_RULES) ensure(cat);

  for (const t of rows) {
    const r = ensure(t.category);
    r.totalTrades++;
    if (isWinOutcome(t.outcome, t.oneLotPnl)) r.wins++;
    else if (isLossOutcome(t.outcome, t.oneLotPnl)) r.losses++;
    else r.flat++;
    if (t.t1HitTime) r.t1Hits++;
    if (t.t2HitTime) r.t2Hits++;
    if (t.slHitTime) r.slHits++;
    r.netPnl = round2(r.netPnl + t.oneLotPnl);
  }

  const out = Array.from(map.values()).map((r) => {
    const decided = r.wins + r.losses;
    return {
      ...r,
      winRate: decided > 0 ? round2((r.wins / decided) * 100) : 0,
      avgPnl: r.totalTrades > 0 ? round2(r.netPnl / r.totalTrades) : 0,
    };
  });

  // Active rules sorted best-to-worst by Net 1-Lot P&L; quiet 0-trade rules at the bottom
  return out.sort((a, b) => {
    if (a.totalTrades > 0 && b.totalTrades === 0) return -1;
    if (a.totalTrades === 0 && b.totalTrades > 0) return 1;
    if (b.netPnl !== a.netPnl) return b.netPnl - a.netPnl;
    return a.label.localeCompare(b.label);
  });
}

export async function buildTradesPdf(report: ReportSummaryResponse): Promise<Buffer> {
  const fonts = resolveFontPaths();
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: 28,
      info: {
        Title: `Vin's Market ${report.mode.toUpperCase()} Report - ${report.periodLabel}`,
        Author: "Vin's Market",
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.registerFont('Sans', fonts.sans);
    doc.registerFont('SansBold', fonts.sansBold);
    doc.registerFont('Mono', fonts.mono);
    doc.registerFont('MonoBold', fonts.monoBold);

    const pageW = doc.page.width;
    const left = 28;
    const usableW = pageW - left * 2;
    const s = report.summary;

    // Header
    doc.font('SansBold').fontSize(15).fillColor('#141a26')
      .text(`VIN'S MARKET · ${report.mode.toUpperCase()} REPORT · ${report.periodLabel}`, left, 26);
    doc.font('Sans').fontSize(8.5).fillColor('#525b6e')
      .text(
        `Scope: ${report.delivery === 'sent' ? 'Telegram-Sent Trades Only' : 'All Triggered Alerts'}  ·  Generated ${fmtIstDateTime(report.generatedAt)} IST`,
        left,
        45
      );

    // KPI Row
    const kpiY = 62;
    const kpiW = usableW / 6;
    const kpis = [
      { label: 'Total Trades', value: String(s.totalTrades), sub: `${s.uniqueInstruments} instruments`, color: '#141a26' },
      { label: 'Wins / Losses / Flat', value: `${s.wins} / ${s.losses} / ${s.flat}`, sub: `Re-entries: ${s.reentryLegs}`, color: '#141a26' },
      { label: 'Win Rate', value: `${s.winRate.toFixed(1)}%`, sub: `T1: ${s.t1Hits} · T2: ${s.t2Hits} · SL: ${s.slHits}`, color: s.winRate >= 50 ? '#1b8a4b' : '#b42336' },
      { label: 'Net 1-Lot P&L', value: fmtSignedInr(s.netPnl), sub: `Avg: ${fmtSignedInr(s.avgPnl)}`, color: s.netPnl > 0 ? '#1b8a4b' : s.netPnl < 0 ? '#b42336' : '#525b6e' },
      { label: 'Best / Worst', value: fmtSignedInr(s.bestTradePnl), sub: `Worst: ${fmtSignedInr(s.worstTradePnl)}`, color: '#141a26' },
      { label: 'Telegram Audit', value: `${s.telegramDeliveryOk}/${s.telegramDeliveryTotal}`, sub: `${s.telegramDeliveryFailed} failed`, color: s.telegramDeliveryFailed > 0 ? '#b42336' : '#1b8a4b' },
    ];

    doc.rect(left, kpiY, usableW, 42).fillAndStroke('#f4f6f9', '#d9dee6');
    kpis.forEach((k, idx) => {
      const x = left + idx * kpiW + 8;
      if (idx > 0) {
        doc.moveTo(left + idx * kpiW, kpiY + 6).lineTo(left + idx * kpiW, kpiY + 36).stroke('#d9dee6');
      }
      doc.font('Sans').fontSize(6.8).fillColor('#6b7385').text(k.label, x, kpiY + 6, { width: kpiW - 12 });
      doc.font('MonoBold').fontSize(10).fillColor(k.color).text(k.value, x, kpiY + 16, { width: kpiW - 12 });
      doc.font('Sans').fontSize(6.5).fillColor('#525b6e').text(k.sub, x, kpiY + 30, { width: kpiW - 12 });
    });

    let y = kpiY + 54;

    // Rollup table for Monthly / Yearly
    if (report.rollups.length > 0) {
      doc.font('SansBold').fontSize(9.5).fillColor('#141a26')
        .text(report.mode === 'monthly' ? 'Day-by-Day Breakdown' : 'Month-by-Month Breakdown', left, y);
      y += 14;
      const rCols = [
        { label: 'Period', w: 110, align: 'left' as const },
        { label: 'Trades', w: 60, align: 'right' as const },
        { label: 'Wins', w: 55, align: 'right' as const },
        { label: 'Losses', w: 55, align: 'right' as const },
        { label: 'Flat', w: 50, align: 'right' as const },
        { label: 'Win %', w: 70, align: 'right' as const },
        { label: 'T1 / T2 / SL', w: 110, align: 'right' as const },
        { label: 'Avg P&L', w: 115, align: 'right' as const },
        { label: 'Net 1-Lot P&L', w: usableW - 625, align: 'right' as const },
      ];
      doc.rect(left, y, usableW, 16).fill('#141a26');
      let rx = left + 4;
      for (const c of rCols) {
        doc.font('SansBold').fontSize(7).fillColor('#ffffff').text(c.label, rx, y + 4.5, { width: c.w - 8, align: c.align });
        rx += c.w;
      }
      y += 16;

      for (let i = 0; i < report.rollups.length; i++) {
        if (y > doc.page.height - 50) {
          doc.addPage();
          y = 30;
        }
        const r = report.rollups[i];
        doc.rect(left, y, usableW, 14).fill(i % 2 === 1 ? '#f8f9fb' : '#ffffff');
        rx = left + 4;
        const vals = [
          r.label,
          String(r.totalTrades),
          String(r.wins),
          String(r.losses),
          String(r.flat),
          `${r.winRate.toFixed(1)}%`,
          `${r.t1Hits} / ${r.t2Hits} / ${r.slHits}`,
          fmtSignedInr(r.avgPnl),
          fmtSignedInr(r.netPnl),
        ];
        rCols.forEach((c, ci) => {
          const color = ci === 8 ? (r.netPnl > 0 ? '#1b8a4b' : r.netPnl < 0 ? '#b42336' : '#525b6e') : '#141a26';
          doc.font(ci === 8 ? 'MonoBold' : 'Mono').fontSize(7).fillColor(color).text(vals[ci], rx, y + 3.5, { width: c.w - 8, align: c.align });
          rx += c.w;
        });
        y += 14;
      }
      y += 12;
    }

    // Rule Performance Breakdown (all 6 core rules + CUSTOM if present)
    const ruleStats = buildRuleBreakdownForPdf(report.trades);
    if (y > doc.page.height - 140) {
      doc.addPage();
      y = 30;
    }
    doc.font('SansBold').fontSize(9.5).fillColor('#141a26')
      .text('Rule Performance Breakdown (Profit & Loss Stocks per Rule)', left, y);
    y += 14;
    const ruleCols = [
      { label: 'Rule', w: 170, align: 'left' as const },
      { label: 'Trades', w: 48, align: 'right' as const },
      { label: 'Profit', w: 48, align: 'right' as const },
      { label: 'Loss', w: 48, align: 'right' as const },
      { label: 'Flat', w: 44, align: 'right' as const },
      { label: 'Win %', w: 58, align: 'right' as const },
      { label: 'T1 / T2 / SL', w: 86, align: 'right' as const },
      { label: 'Avg P&L', w: 82, align: 'right' as const },
      { label: 'Net 1-Lot P&L', w: 96, align: 'right' as const },
      { label: 'Status', w: usableW - 680, align: 'center' as const },
    ];
    doc.rect(left, y, usableW, 16).fill('#141a26');
    let rux = left + 4;
    for (const c of ruleCols) {
      doc.font('SansBold').fontSize(7).fillColor('#ffffff').text(c.label, rux, y + 4.5, { width: c.w - 8, align: c.align });
      rux += c.w;
    }
    y += 16;

    for (let i = 0; i < ruleStats.length; i++) {
      if (y > doc.page.height - 50) {
        doc.addPage();
        y = 30;
      }
      const rs = ruleStats[i];
      doc.rect(left, y, usableW, 14).fill(i % 2 === 1 ? '#f8f9fb' : '#ffffff');
      rux = left + 4;
      const decided = rs.wins + rs.losses;
      const statusText =
        rs.totalTrades === 0
          ? 'No Trades'
          : decided === 0
            ? 'Pending'
            : rs.netPnl < 0 || rs.winRate < 40
              ? 'Low'
              : rs.netPnl > 0 && rs.winRate >= 60
                ? 'Strong'
                : 'Mixed';
      const vals = [
        rs.label,
        String(rs.totalTrades),
        String(rs.wins),
        String(rs.losses),
        String(rs.flat),
        decided > 0 ? `${rs.winRate.toFixed(1)}%` : '—',
        `${rs.t1Hits} / ${rs.t2Hits} / ${rs.slHits}`,
        rs.totalTrades > 0 ? fmtSignedInr(rs.avgPnl) : '—',
        rs.totalTrades > 0 ? fmtSignedInr(rs.netPnl) : '₹0',
        statusText,
      ];
      ruleCols.forEach((c, ci) => {
        let color = rs.totalTrades === 0 ? '#8c95a6' : '#141a26';
        let font = ci === 0 ? 'SansBold' : 'Mono';
        if (rs.totalTrades > 0) {
          if (ci === 2 && rs.wins > 0) color = '#1b8a4b';
          else if (ci === 3 && rs.losses > 0) color = '#b42336';
          else if (ci === 5 && decided > 0) color = rs.winRate >= 50 ? '#1b8a4b' : '#b42336';
          else if (ci === 8) {
            color = rs.netPnl > 0 ? '#1b8a4b' : rs.netPnl < 0 ? '#b42336' : '#525b6e';
            font = 'MonoBold';
          } else if (ci === 9) {
            font = 'SansBold';
            color =
              statusText === 'Strong'
                ? '#1b8a4b'
                : statusText === 'Low'
                  ? '#b42336'
                  : statusText === 'Mixed'
                    ? '#92540a'
                    : '#525b6e';
          }
        }
        doc.font(font).fontSize(7).fillColor(color).text(vals[ci], rux, y + 3.5, { width: c.w - 8, align: c.align });
        rux += c.w;
      });
      y += 14;
    }

    // Total reconciliation row
    if (y > doc.page.height - 50) {
      doc.addPage();
      y = 30;
    }
    doc.rect(left, y, usableW, 15).fillAndStroke('#eef1f5', '#d9dee6');
    rux = left + 4;
    const totDecided = s.wins + s.losses;
    const totVals = [
      'Total (All Rules)',
      String(s.totalTrades),
      String(s.wins),
      String(s.losses),
      String(s.flat),
      totDecided > 0 ? `${s.winRate.toFixed(1)}%` : '—',
      `${s.t1Hits} / ${s.t2Hits} / ${s.slHits}`,
      s.totalTrades > 0 ? fmtSignedInr(s.avgPnl) : '—',
      fmtSignedInr(s.netPnl),
      '',
    ];
    ruleCols.forEach((c, ci) => {
      let color = '#141a26';
      if (ci === 2 && s.wins > 0) color = '#1b8a4b';
      else if (ci === 3 && s.losses > 0) color = '#b42336';
      else if (ci === 8) color = s.netPnl > 0 ? '#1b8a4b' : s.netPnl < 0 ? '#b42336' : '#525b6e';
      doc.font(ci === 0 ? 'SansBold' : 'MonoBold').fontSize(7).fillColor(color)
        .text(totVals[ci], rux, y + 4, { width: c.w - 8, align: c.align });
      rux += c.w;
    });
    y += 26;

    // Trade Ledger
    const cols = [
      { label: 'Date/Time', w: 72, align: 'left' as const },
      { label: 'Instrument', w: 120, align: 'left' as const },
      { label: 'Side', w: 32, align: 'left' as const },
      { label: 'Entry', w: 58, align: 'right' as const },
      { label: 'SL (Time)', w: 94, align: 'right' as const },
      { label: 'TGT1 (Time)', w: 94, align: 'right' as const },
      { label: 'TGT2 (Time)', w: 94, align: 'right' as const },
      { label: 'Exit', w: 58, align: 'right' as const },
      { label: '1-Lot P&L', w: 68, align: 'right' as const },
      { label: 'Status', w: 56, align: 'left' as const },
      { label: 'TG', w: usableW - 746, align: 'left' as const },
    ];

    const drawTradeHeader = () => {
      doc.font('SansBold').fontSize(9.5).fillColor('#141a26')
        .text(`Detailed Trade Ledger (${report.trades.length} rows)`, left, y);
      y += 14;
      doc.rect(left, y, usableW, 17).fill('#141a26');
      let cx = left + 3;
      for (const c of cols) {
        doc.font('SansBold').fontSize(6.5).fillColor('#ffffff').text(c.label, cx, y + 5, { width: c.w - 5, align: c.align });
        cx += c.w;
      }
      y += 17;
    };

    if (y > doc.page.height - 90) {
      doc.addPage();
      y = 30;
    }
    drawTradeHeader();

    if (report.trades.length === 0) {
      doc.font('Sans').fontSize(8.5).fillColor('#6b7385').text('No trades found for this period and filter.', left + 4, y + 10);
    } else {
      let rowIdx = 0;
      const emitRow = (vals: string[], pnl: number, isSubLeg = false) => {
        if (y > doc.page.height - 36) {
          doc.addPage();
          y = 30;
          drawTradeHeader();
        }
        const rowH = isSubLeg ? 12.5 : 14.5;
        doc.rect(left, y, usableW, rowH).fill(isSubLeg ? '#f1f5f9' : rowIdx % 2 === 1 ? '#f8f9fb' : '#ffffff');
        let cx = left + 3;
        cols.forEach((c, ci) => {
          let color = '#141a26';
          if (ci === 2) color = vals[ci] === 'BUY' ? '#1b8a4b' : '#b42336';
          if (ci === 8) color = pnl > 0 ? '#1b8a4b' : pnl < 0 ? '#b42336' : '#525b6e';
          if (ci === 10) color = vals[ci] === 'Sent' ? '#1b8a4b' : '#6b7385';
          const font = ci === 8 ? 'MonoBold' : ci === 1 ? (isSubLeg ? 'Sans' : 'SansBold') : 'Mono';
          doc.font(font).fontSize(isSubLeg ? 5.8 : 6.2).fillColor(color)
            .text(vals[ci], cx, y + (isSubLeg ? 3 : 3.8), { width: c.w - 5, align: c.align, lineBreak: false, ellipsis: true });
          cx += c.w;
        });
        doc.moveTo(left, y + rowH).lineTo(left + usableW, y + rowH).strokeColor('#e5e9f0').lineWidth(0.4).stroke();
        y += rowH;
      };

      for (const t of report.trades) {
        emitRow(
          [
            `${t.sessionDate.slice(5)} ${t.entryTimeIst}`,
            t.contractLabel,
            t.side,
            fmtInr(t.entryPrice),
            fmtLevelWithTime(t.stopLoss, t.slHitTime),
            fmtLevelWithTime(t.target1, t.t1HitTime),
            fmtLevelWithTime(t.target2, t.t2HitTime),
            fmtInr(t.exitPrice),
            fmtSignedInr(t.oneLotPnl),
            t.outcomeLabel,
            t.telegramSent ? 'Sent' : 'No',
          ],
          t.oneLotPnl,
          false
        );
        rowIdx++;

        if (t.legs.length > 1) {
          for (const leg of t.legs) {
            emitRow(
              [
                `  ↳ ${leg.recommendedAtIst}`,
                leg.isReentry ? `RE-ENTRY #${leg.legNumber}` : 'Entry #1',
                t.side,
                fmtInr(leg.entryPrice),
                fmtLevelWithTime(leg.stopLoss, leg.slHitTime),
                fmtLevelWithTime(leg.target1, leg.t1HitTime),
                fmtLevelWithTime(leg.target2, leg.t2HitTime),
                fmtInr(leg.exitPrice),
                fmtSignedInr(leg.oneLotPnl),
                leg.outcomeLabel,
                '',
              ],
              leg.oneLotPnl,
              true
            );
          }
        }
      }
    }

    doc.end();
  });
}

export async function buildTelegramLogsPdf(logsRes: TelegramLogsResponse, subtitle = 'All Logged Sends'): Promise<Buffer> {
  const fonts = resolveFontPaths();
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: 28,
      info: { Title: `Vin's Market Telegram Logs - ${subtitle}`, Author: "Vin's Market" },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.registerFont('Sans', fonts.sans);
    doc.registerFont('SansBold', fonts.sansBold);
    doc.registerFont('Mono', fonts.mono);
    doc.registerFont('MonoBold', fonts.monoBold);

    const left = 28;
    const usableW = doc.page.width - left * 2;
    doc.font('SansBold').fontSize(15).fillColor('#141a26')
      .text("VIN'S MARKET · TELEGRAM SENT & FAILURE LOGS", left, 26);
    doc.font('Sans').fontSize(8.5).fillColor('#525b6e')
      .text(
        `${subtitle}  ·  Total: ${logsRes.summary.total}  ·  Sent: ${logsRes.summary.succeeded}  ·  Failed: ${logsRes.summary.failed}  ·  Success Rate: ${logsRes.summary.successRate.toFixed(1)}%`,
        left,
        45
      );

    let y = 66;
    const cols = [
      { label: 'IST Time', w: 92 },
      { label: 'Category', w: 105 },
      { label: 'Type', w: 46 },
      { label: 'Status', w: 50 },
      { label: 'Delivered', w: 48 },
      { label: 'Recipient', w: 68 },
      { label: 'Title / Contract', w: 140 },
      { label: 'Preview / Error', w: usableW - 549 },
    ];

    const drawHdr = () => {
      doc.rect(left, y, usableW, 17).fill('#141a26');
      let cx = left + 3;
      for (const c of cols) {
        doc.font('SansBold').fontSize(6.5).fillColor('#ffffff').text(c.label, cx, y + 5, { width: c.w - 5 });
        cx += c.w;
      }
      y += 17;
    };
    drawHdr();

    if (logsRes.logs.length === 0) {
      doc.font('Sans').fontSize(8.5).fillColor('#6b7385').text('No Telegram logs recorded for this filter yet.', left + 4, y + 10);
    } else {
      logsRes.logs.forEach((l, i) => {
        if (y > doc.page.height - 38) {
          doc.addPage();
          y = 30;
          drawHdr();
        }
        const rowH = 16;
        doc.rect(left, y, usableW, rowH).fill(i % 2 === 1 ? '#f8f9fb' : '#ffffff');
        const detail = l.errorMessage ? `ERR: ${l.errorMessage}` : l.messagePreview;
        const vals = [
          fmtIstDateTime(l.sentAt),
          l.category,
          l.deliveryType.toUpperCase(),
          l.ok ? 'SENT' : 'FAILED',
          `${l.deliveredCount}/${l.totalTargets}`,
          l.recipientMask,
          l.contractLabel ? `${l.contractLabel} · ${l.title}` : l.title,
          detail,
        ];
        let cx = left + 3;
        cols.forEach((c, ci) => {
          const color = ci === 3 ? (l.ok ? '#1b8a4b' : '#b42336') : ci === 7 && l.errorMessage ? '#b42336' : '#141a26';
          doc.font(ci === 0 || ci === 4 ? 'Mono' : ci === 3 ? 'MonoBold' : 'Sans').fontSize(6.2).fillColor(color)
            .text(vals[ci], cx, y + 4.2, { width: c.w - 6, lineBreak: false, ellipsis: true });
          cx += c.w;
        });
        doc.moveTo(left, y + rowH).lineTo(left + usableW, y + rowH).strokeColor('#e5e9f0').lineWidth(0.4).stroke();
        y += rowH;
      });
    }

    doc.end();
  });
}

// ==========================================
// JPG Exporters (SVG -> @resvg/resvg-js RGBA -> jpeg-js)
// ==========================================

function renderSvgToJpg(svg: string, quality = 90): Buffer {
  const fonts = resolveFontPaths();
  const resvg = new Resvg(svg, {
    background: '#f4f6f9',
    textRendering: 1,
    font: {
      fontFiles: fonts.all,
      loadSystemFonts: false,
      defaultFontFamily: 'DejaVu Sans',
      sansSerifFamily: 'DejaVu Sans',
      monospaceFamily: 'DejaVu Sans Mono',
    },
  });
  const rendered = resvg.render();
  const jpg = jpeg.encode(
    {
      data: rendered.pixels,
      width: rendered.width,
      height: rendered.height,
    },
    quality
  );
  return jpg.data;
}

export function buildTradesJpg(report: ReportSummaryResponse): Buffer {
  const W = 1280;
  const PAD = 32;
  const s = report.summary;
  const maxRows = 30;
  const visibleRows = report.trades.slice(0, maxRows);
  const extraCount = Math.max(0, report.trades.length - maxRows);
  const rollups = report.rollups.slice(0, 12);

  const headerH = 90;
  const kpiH = 88;
  const chartH = rollups.length > 0 ? 150 : 0;
  const rowH = 30;
  const tableHeaderH = 34;
  const footerH = 44;
  const bodyRowsH = Math.max(1, visibleRows.length) * rowH + (extraCount > 0 ? 24 : 0);
  const H = PAD * 2 + headerH + kpiH + chartH + 28 + tableHeaderH + bodyRowsH + footerH;

  const kpiCards = [
    { label: 'TOTAL TRADES', val: String(s.totalTrades), sub: `${s.uniqueInstruments} instruments`, color: '#141a26' },
    { label: 'WINS / LOSS / FLAT', val: `${s.wins} / ${s.losses} / ${s.flat}`, sub: `${s.reentryLegs} re-entry legs`, color: '#141a26' },
    { label: 'WIN RATE', val: `${s.winRate.toFixed(1)}%`, sub: `T1:${s.t1Hits} · T2:${s.t2Hits} · SL:${s.slHits}`, color: s.winRate >= 50 ? '#1b8a4b' : '#b42336' },
    { label: 'NET 1-LOT P&L', val: fmtSignedInr(s.netPnl), sub: `Avg ${fmtSignedInr(s.avgPnl)}`, color: s.netPnl > 0 ? '#1b8a4b' : s.netPnl < 0 ? '#b42336' : '#525b6e' },
    { label: 'TELEGRAM AUDIT', val: `${s.telegramDeliveryOk}/${s.telegramDeliveryTotal}`, sub: `${s.telegramDeliveryFailed} failed`, color: s.telegramDeliveryFailed > 0 ? '#b42336' : '#1b8a4b' },
  ];

  const kpiW = (W - PAD * 2 - 4 * 12) / 5;
  const kpiSvg = kpiCards
    .map((k, i) => {
      const x = PAD + i * (kpiW + 12);
      const y = PAD + headerH;
      return `
        <rect x="${x}" y="${y}" width="${kpiW}" height="74" rx="6" fill="#ffffff" stroke="#d9dee6" stroke-width="1"/>
        <text x="${x + 14}" y="${y + 20}" font-family="DejaVu Sans" font-size="10" font-weight="bold" fill="#6b7385">${escXml(k.label)}</text>
        <text x="${x + 14}" y="${y + 46}" font-family="DejaVu Sans Mono" font-size="20" font-weight="bold" fill="${k.color}">${escXml(k.val)}</text>
        <text x="${x + 14}" y="${y + 64}" font-family="DejaVu Sans" font-size="10" fill="#525b6e">${escXml(k.sub)}</text>
      `;
    })
    .join('');

  let chartSvg = '';
  if (rollups.length > 0) {
    const cy = PAD + headerH + kpiH + 10;
    const cw = W - PAD * 2;
    const maxAbs = Math.max(1, ...rollups.map((r) => Math.abs(r.netPnl)));
    const barGap = Math.floor((cw - 40) / rollups.length);
    const barW = Math.max(16, Math.min(48, barGap - 10));
    const midY = cy + 78;
    const bars = rollups
      .map((r, idx) => {
        const bx = PAD + 20 + idx * barGap + (barGap - barW) / 2;
        const bh = Math.max(4, Math.round((Math.abs(r.netPnl) / maxAbs) * 44));
        const by = r.netPnl >= 0 ? midY - bh : midY;
        const color = r.netPnl > 0 ? '#1b8a4b' : r.netPnl < 0 ? '#b42336' : '#94a3b8';
        return `
          <rect x="${bx}" y="${by}" width="${barW}" height="${bh}" rx="2" fill="${color}"/>
          <text x="${bx + barW / 2}" y="${cy + 132}" text-anchor="middle" font-family="DejaVu Sans" font-size="9.5" fill="#525b6e">${escXml(r.label.slice(0, 7))}</text>
        `;
      })
      .join('');
    chartSvg = `
      <rect x="${PAD}" y="${cy}" width="${cw}" height="140" rx="6" fill="#ffffff" stroke="#d9dee6" stroke-width="1"/>
      <text x="${PAD + 14}" y="${cy + 20}" font-family="DejaVu Sans" font-size="11" font-weight="bold" fill="#141a26">${report.mode === 'monthly' ? 'Daily P&amp;L Breakdown' : 'Monthly P&amp;L Breakdown'}</text>
      <line x1="${PAD + 16}" y1="${midY}" x2="${W - PAD - 16}" y2="${midY}" stroke="#cbd5e1" stroke-width="1"/>
      ${bars}
    `;
  }

  const ty = PAD + headerH + kpiH + chartH + 20;
  const colX = [PAD + 10, PAD + 104, PAD + 294, PAD + 344, PAD + 432, PAD + 580, PAD + 728, PAD + 876, PAD + 964, PAD + 1066, PAD + 1152];
  const headerLabels = ['DATE/TIME', 'INSTRUMENT', 'SIDE', 'ENTRY', 'SL (TIME)', 'TGT1 (TIME)', 'TGT2 (TIME)', 'EXIT', '1-LOT P&L', 'STATUS', 'TG'];

  const headerText = headerLabels
    .map(
      (lbl, idx) =>
        `<text x="${colX[idx]}" y="${ty + 21}" font-family="DejaVu Sans" font-size="10" font-weight="bold" fill="#ffffff">${escXml(lbl)}</text>`
    )
    .join('');

  const rowsSvg =
    visibleRows.length === 0
      ? `<rect x="${PAD}" y="${ty + tableHeaderH}" width="${W - PAD * 2}" height="${rowH}" fill="#ffffff" stroke="#d9dee6" stroke-width="0.6"/>
         <text x="${W / 2}" y="${ty + tableHeaderH + 19}" text-anchor="middle" font-family="DejaVu Sans" font-size="12" fill="#6b7385">No trades recorded for this period and filter.</text>`
      : visibleRows
          .map((t, i) => {
            const ry = ty + tableHeaderH + i * rowH;
            const bg = i % 2 === 1 ? '#f8f9fb' : '#ffffff';
            const pnlColor = t.oneLotPnl > 0 ? '#1b8a4b' : t.oneLotPnl < 0 ? '#b42336' : '#525b6e';
            const sideColor = t.side === 'BUY' ? '#1b8a4b' : '#b42336';
            const label = t.contractLabel.length > 22 ? `${t.contractLabel.slice(0, 21)}…` : t.contractLabel;
            return `
              <rect x="${PAD}" y="${ry}" width="${W - PAD * 2}" height="${rowH}" fill="${bg}" stroke="#e5e9f0" stroke-width="0.6"/>
              <text x="${colX[0]}" y="${ry + 19}" font-family="DejaVu Sans Mono" font-size="10" fill="#525b6e">${escXml(`${t.sessionDate.slice(5)} ${t.entryTimeIst}`)}</text>
              <text x="${colX[1]}" y="${ry + 19}" font-family="DejaVu Sans" font-size="10.5" font-weight="bold" fill="#141a26">${escXml(label)}</text>
              <text x="${colX[2]}" y="${ry + 19}" font-family="DejaVu Sans Mono" font-size="10" font-weight="bold" fill="${sideColor}">${t.side}</text>
              <text x="${colX[3]}" y="${ry + 19}" font-family="DejaVu Sans Mono" font-size="10" fill="#141a26">${escXml(fmtInr(t.entryPrice))}</text>
              <text x="${colX[4]}" y="${ry + 19}" font-family="DejaVu Sans Mono" font-size="9.5" fill="${t.slHitTime ? '#b42336' : '#525b6e'}">${escXml(fmtLevelWithTime(t.stopLoss, t.slHitTime))}</text>
              <text x="${colX[5]}" y="${ry + 19}" font-family="DejaVu Sans Mono" font-size="9.5" fill="${t.t1HitTime ? '#1b8a4b' : '#525b6e'}">${escXml(fmtLevelWithTime(t.target1, t.t1HitTime))}</text>
              <text x="${colX[6]}" y="${ry + 19}" font-family="DejaVu Sans Mono" font-size="9.5" fill="${t.t2HitTime ? '#166534' : '#525b6e'}">${escXml(fmtLevelWithTime(t.target2, t.t2HitTime))}</text>
              <text x="${colX[7]}" y="${ry + 19}" font-family="DejaVu Sans Mono" font-size="10" fill="#141a26">${escXml(fmtInr(t.exitPrice))}</text>
              <text x="${colX[8]}" y="${ry + 19}" font-family="DejaVu Sans Mono" font-size="10.5" font-weight="bold" fill="${pnlColor}">${escXml(fmtSignedInr(t.oneLotPnl))}</text>
              <text x="${colX[9]}" y="${ry + 19}" font-family="DejaVu Sans" font-size="9.5" font-weight="bold" fill="${pnlColor}">${escXml(t.outcomeLabel.slice(0, 12))}</text>
              <text x="${colX[10]}" y="${ry + 19}" font-family="DejaVu Sans" font-size="9.5" fill="${t.telegramSent ? '#1b8a4b' : '#6b7385'}">${t.telegramSent ? 'Sent' : 'No'}</text>
            `;
          })
          .join('');

  const extraSvg =
    extraCount > 0
      ? `<text x="${PAD + 10}" y="${ty + tableHeaderH + visibleRows.length * rowH + 16}" font-family="DejaVu Sans" font-size="10.5" fill="#525b6e">+ ${extraCount} more rows not shown in JPG preview — download PDF or CSV for the complete ledger.</text>`
      : '';

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect x="0" y="0" width="${W}" height="${H}" fill="#f4f6f9"/>
  <text x="${PAD}" y="${PAD + 28}" font-family="DejaVu Sans" font-size="24" font-weight="bold" fill="#141a26">VIN'S MARKET · ${escXml(report.mode.toUpperCase())} REPORT · ${escXml(report.periodLabel)}</text>
  <text x="${PAD}" y="${PAD + 52}" font-family="DejaVu Sans" font-size="12" fill="#525b6e">${escXml(report.delivery === 'sent' ? 'Telegram-Sent Trades Only' : 'All Triggered Alerts')}  ·  Entry, SL, TGT1, TGT2 &amp; Hit Times (IST)  ·  Generated ${escXml(fmtIstDateTime(report.generatedAt))} IST</text>
  ${kpiSvg}
  ${chartSvg}
  <rect x="${PAD}" y="${ty}" width="${W - PAD * 2}" height="${tableHeaderH}" rx="4" fill="#141a26"/>
  ${headerText}
  ${rowsSvg}
  ${extraSvg}
  <text x="${PAD}" y="${H - 18}" font-family="DejaVu Sans" font-size="10" fill="#6b7385">Vin's Market Reports · 1-Lot simulated audit from persisted Cloud SQL trade records</text>
</svg>`;

  return renderSvgToJpg(svg, 90);
}

export function buildTelegramLogsJpg(logsRes: TelegramLogsResponse, subtitle = 'All Logged Sends'): Buffer {
  const W = 1280;
  const PAD = 32;
  const maxRows = 30;
  const visible = logsRes.logs.slice(0, maxRows);
  const rowH = 30;
  const headerH = 88;
  const tableHeaderH = 34;
  const H = PAD * 2 + headerH + tableHeaderH + Math.max(1, visible.length) * rowH + 48;

  const colX = [PAD + 10, PAD + 148, PAD + 318, PAD + 382, PAD + 448, PAD + 518, PAD + 606, PAD + 860];
  const hdrs = ['IST TIME', 'CATEGORY', 'TYPE', 'STATUS', 'COUNT', 'TARGET', 'TITLE / CONTRACT', 'PREVIEW / ERROR'];
  const headerText = hdrs
    .map((h, i) => `<text x="${colX[i]}" y="${PAD + headerH + 21}" font-family="DejaVu Sans" font-size="10" font-weight="bold" fill="#ffffff">${h}</text>`)
    .join('');

  const rowsSvg =
    visible.length === 0
      ? `<rect x="${PAD}" y="${PAD + headerH + tableHeaderH}" width="${W - PAD * 2}" height="${rowH}" fill="#ffffff" stroke="#d9dee6" stroke-width="0.6"/>
         <text x="${W / 2}" y="${PAD + headerH + tableHeaderH + 19}" text-anchor="middle" font-family="DejaVu Sans" font-size="12" fill="#6b7385">No Telegram logs recorded yet.</text>`
      : visible
          .map((l, i) => {
            const ry = PAD + headerH + tableHeaderH + i * rowH;
            const bg = i % 2 === 1 ? '#f8f9fb' : '#ffffff';
            const rawPreview = l.errorMessage ? `ERR: ${l.errorMessage}` : l.messagePreview;
            const preview = rawPreview.length > 52 ? `${rawPreview.slice(0, 51)}…` : rawPreview;
            const t = (l.contractLabel ? `${l.contractLabel} · ${l.title}` : l.title);
            const title = t.length > 34 ? `${t.slice(0, 33)}…` : t;
            return `
              <rect x="${PAD}" y="${ry}" width="${W - PAD * 2}" height="${rowH}" fill="${bg}" stroke="#e5e9f0" stroke-width="0.6"/>
              <text x="${colX[0]}" y="${ry + 19}" font-family="DejaVu Sans Mono" font-size="9.5" fill="#525b6e">${escXml(fmtIstDateTime(l.sentAt))}</text>
              <text x="${colX[1]}" y="${ry + 19}" font-family="DejaVu Sans" font-size="9.5" font-weight="bold" fill="#141a26">${escXml(l.category)}</text>
              <text x="${colX[2]}" y="${ry + 19}" font-family="DejaVu Sans Mono" font-size="9.5" fill="#525b6e">${escXml(l.deliveryType.toUpperCase())}</text>
              <text x="${colX[3]}" y="${ry + 19}" font-family="DejaVu Sans Mono" font-size="9.5" font-weight="bold" fill="${l.ok ? '#1b8a4b' : '#b42336'}">${l.ok ? 'SENT' : 'FAILED'}</text>
              <text x="${colX[4]}" y="${ry + 19}" font-family="DejaVu Sans Mono" font-size="9.5" fill="#141a26">${l.deliveredCount}/${l.totalTargets}</text>
              <text x="${colX[5]}" y="${ry + 19}" font-family="DejaVu Sans Mono" font-size="9.5" fill="#525b6e">${escXml(l.recipientMask)}</text>
              <text x="${colX[6]}" y="${ry + 19}" font-family="DejaVu Sans" font-size="9.5" fill="#141a26">${escXml(title)}</text>
              <text x="${colX[7]}" y="${ry + 19}" font-family="DejaVu Sans" font-size="9.2" fill="${l.errorMessage ? '#b42336' : '#525b6e'}">${escXml(preview)}</text>
            `;
          })
          .join('');

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect x="0" y="0" width="${W}" height="${H}" fill="#f4f6f9"/>
  <text x="${PAD}" y="${PAD + 28}" font-family="DejaVu Sans" font-size="23" font-weight="bold" fill="#141a26">VIN'S MARKET · TELEGRAM SENT &amp; FAILURE LOGS</text>
  <text x="${PAD}" y="${PAD + 52}" font-family="DejaVu Sans" font-size="12" fill="#525b6e">${escXml(subtitle)}  ·  Total: ${logsRes.summary.total}  ·  Sent: ${logsRes.summary.succeeded}  ·  Failed: ${logsRes.summary.failed}  ·  Success: ${logsRes.summary.successRate.toFixed(1)}%</text>
  <rect x="${PAD}" y="${PAD + headerH}" width="${W - PAD * 2}" height="${tableHeaderH}" rx="4" fill="#141a26"/>
  ${headerText}
  ${rowsSvg}
  <text x="${PAD}" y="${H - 18}" font-family="DejaVu Sans" font-size="10" fill="#6b7385">OTP verification codes are automatically redacted from all audit logs and exports.</text>
</svg>`;

  return renderSvgToJpg(svg, 90);
}

// ==========================================
// Send Report Directly to Telegram
// ==========================================

export async function dispatchReportToTelegram(params: {
  tab: 'daily' | 'monthly' | 'yearly' | 'telegram';
  format: 'jpg' | 'pdf' | 'csv';
  periodKey?: string;
  delivery?: ReportDeliveryScope;
  filters?: ReportFilterOptions;
  tgFilters?: { fromDate?: string; toDate?: string; category?: string; status?: string; search?: string };
}): Promise<{ ok: boolean; error?: string; filename?: string; deliveredCount?: number; totalTargets?: number }> {
  if (params.tab === 'telegram') {
    const logsRes = await getTelegramLogsReport({ ...params.tgFilters, limit: 500 });
    const subtitle = params.tgFilters?.fromDate || params.tgFilters?.toDate
      ? `${params.tgFilters.fromDate || 'start'} to ${params.tgFilters.toDate || 'today'}`
      : 'All Logged Sends';
    const caption = [
      `<b>📨 Vin's Market · Telegram Audit Logs (${params.format.toUpperCase()})</b>`,
      `Total: <b>${logsRes.summary.total}</b> · Sent: <b>${logsRes.summary.succeeded}</b> · Failed: <b>${logsRes.summary.failed}</b> (${logsRes.summary.successRate.toFixed(1)}%)`,
    ].join('\n');
    const stamp = getTodayIst();
    if (params.format === 'jpg') {
      const buf = buildTelegramLogsJpg(logsRes, subtitle);
      const filename = `vins-market-telegram-logs-${stamp}.jpg`;
      const res = await sendTelegramPhoto(buf, caption, {
        filename,
        mimeType: 'image/jpeg',
        logMeta: { category: 'DEDICATED_REPORT', title: `Telegram Logs Report (JPG)` },
      });
      return { ...res, filename };
    }
    if (params.format === 'csv') {
      const buf = buildTelegramLogsCsv(logsRes);
      const filename = `vins-market-telegram-logs-${stamp}.csv`;
      const res = await sendTelegramDocument(buf, caption, {
        filename,
        mimeType: 'text/csv; charset=utf-8',
        logMeta: { category: 'DEDICATED_REPORT', title: `Telegram Logs Report (CSV)` },
      });
      return { ...res, filename };
    }
    const buf = await buildTelegramLogsPdf(logsRes, subtitle);
    const filename = `vins-market-telegram-logs-${stamp}.pdf`;
    const res = await sendTelegramDocument(buf, caption, {
      filename,
      mimeType: 'application/pdf',
      logMeta: { category: 'DEDICATED_REPORT', title: `Telegram Logs Report (PDF)` },
    });
    return { ...res, filename };
  }

  const report = await getReportSummary({
    mode: params.tab,
    periodKey: params.periodKey,
    delivery: params.delivery,
    filters: params.filters,
  });
  const s = report.summary;
  const caption = [
    `<b>📊 Vin's Market · ${report.mode.toUpperCase()} Report · ${report.periodLabel} (${params.format.toUpperCase()})</b>`,
    `Trades: <b>${s.totalTrades}</b> (${s.wins}W / ${s.losses}L / ${s.flat}F) · Win Rate: <b>${s.winRate.toFixed(1)}%</b>`,
    `T1: <b>${s.t1Hits}</b> · T2: <b>${s.t2Hits}</b> · SL: <b>${s.slHits}</b> · Net 1-Lot P&amp;L: <b>${fmtSignedInr(s.netPnl)}</b>`,
    `Scope: ${report.delivery === 'sent' ? 'Telegram-Sent Only' : 'All Triggered Alerts'}`,
  ].join('\n');

  const baseName = `vins-market-report-${report.mode}-${report.periodKey}`;
  if (params.format === 'jpg') {
    const buf = buildTradesJpg(report);
    const filename = `${baseName}.jpg`;
    const res = await sendTelegramPhoto(buf, caption, {
      filename,
      mimeType: 'image/jpeg',
      logMeta: { category: 'DEDICATED_REPORT', title: `${report.mode.toUpperCase()} Report ${report.periodLabel} (JPG)` },
    });
    return { ...res, filename };
  }
  if (params.format === 'csv') {
    const buf = buildTradesCsv(report);
    const filename = `${baseName}.csv`;
    const res = await sendTelegramDocument(buf, caption, {
      filename,
      mimeType: 'text/csv; charset=utf-8',
      logMeta: { category: 'DEDICATED_REPORT', title: `${report.mode.toUpperCase()} Report ${report.periodLabel} (CSV)` },
    });
    return { ...res, filename };
  }
  const buf = await buildTradesPdf(report);
  const filename = `${baseName}.pdf`;
  const res = await sendTelegramDocument(buf, caption, {
    filename,
    mimeType: 'application/pdf',
    logMeta: { category: 'DEDICATED_REPORT', title: `${report.mode.toUpperCase()} Report ${report.periodLabel} (PDF)` },
  });
  return { ...res, filename };
}
