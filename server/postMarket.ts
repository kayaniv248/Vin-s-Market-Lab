import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type {
  AlertCategory,
  AlertInstrumentType,
  PostMarketAnalysisResponse,
  PostMarketCategorySummary,
  PostMarketOutcome,
  PostMarketTradeAudit,
  TriggeredAlert,
} from '../src/types/market.ts';
import { getMarketStatus, getSmartMoneySnapshot } from './dataService.ts';
import { getOptionChain } from './options.ts';
import { FALLBACK_FNO_LOTS } from './optionSignals.ts';
import { getFnoLotSizeMap, isUpstoxConfigured } from './upstox.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const JOURNAL_FILE = path.join(DATA_DIR, 'alert-journal.json');
const MAX_JOURNAL_ENTRIES = 250;

let journal: TriggeredAlert[] = [];
let journalLoaded = false;
let lastReportSentAt: string | null = null;
let lastReportDateIst: string | null = null;
let postMarketSchedulerStarted = false;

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

function loadJournalOnce() {
  if (journalLoaded) return;
  journalLoaded = true;
  try {
    if (fs.existsSync(JOURNAL_FILE)) {
      const raw = fs.readFileSync(JOURNAL_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        journal = parsed.slice(0, MAX_JOURNAL_ENTRIES);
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

export function recordAlertInJournal(alert: TriggeredAlert) {
  loadJournalOnce();
  // Avoid duplicating the exact same alert id
  if (journal.some((a) => a.id === alert.id)) return;
  journal.unshift(alert);
  if (journal.length > MAX_JOURNAL_ENTRIES) {
    journal.length = MAX_JOURNAL_ENTRIES;
  }
  saveJournal();
}

export function clearAlertJournal() {
  loadJournalOnce();
  journal = [];
  saveJournal();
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
  // Standard ₹1,00,000 equivalent cash equity lot for non-F&O symbols
  if (ltp > 0) return Math.max(1, Math.round(100_000 / ltp));
  return 100;
}

function categoryBucketLabel(inst: AlertInstrumentType, cat: AlertCategory): { key: string; label: string } {
  if (inst === 'INDEX_OPT') return { key: 'INDEX_OPT', label: 'Index Options' };
  if (inst === 'STOCK_OPT') return { key: 'STOCK_OPT', label: 'Stock Options' };
  if (cat === 'ORB_VWAP') return { key: 'ORB_VWAP', label: '15m ORB / VWAP' };
  if (cat === 'SWING_VCP') return { key: 'SWING_VCP', label: 'Swing VCP' };
  if (cat === 'OPTION_OI') return { key: 'OPTION_OI', label: 'Option OI Shift' };
  if (cat === 'CUSTOM') return { key: 'CUSTOM', label: 'Custom Rules' };
  return { key: 'MOMENTUM', label: 'Equity Momentum' };
}

export async function runPostMarketAnalysis(
  alertsPool: TriggeredAlert[],
  scope: 'today' | 'all' = 'today'
): Promise<PostMarketAnalysisResponse> {
  loadJournalOnce();

  // Merge active in-memory alerts with persisted journal (deduped by id)
  const mergedMap = new Map<string, TriggeredAlert>();
  for (const a of alertsPool) mergedMap.set(a.id, a);
  for (const a of journal) {
    if (!mergedMap.has(a.id)) mergedMap.set(a.id, a);
  }

  const todayIst = getIstParts().dateStr;
  let allAlerts = [...mergedMap.values()].sort((a, b) => Date.parse(b.time) - Date.parse(a.time));

  // If scope === 'today' and today has alerts, filter to today; otherwise fall back to most recent session alerts
  const todayAlerts = allAlerts.filter((a) => toIstDateStr(a.time) === todayIst);
  const selectedAlerts = scope === 'today' && todayAlerts.length > 0 ? todayAlerts : allAlerts;

  const [sm, lotMap] = await Promise.all([
    getSmartMoneySnapshot(),
    getFnoLotSizeMap().catch(() => new Map<string, number>()),
  ]);

  // Quote lookup map for latest / closing price + day high/low
  const quoteBySym = new Map<string, { ltp: number; high: number; low: number; pct: number }>();
  for (const ix of sm.indices) {
    quoteBySym.set(ix.symbol, { ltp: ix.ltp, high: ix.high, low: ix.low, pct: ix.pct });
  }
  for (const st of sm.stocks) {
    quoteBySym.set(st.sym, { ltp: st.ltp, high: st.high, low: st.low, pct: st.pct });
  }

  // Pre-fetch live option chains for unique option underlyings if Upstox is active
  const optionUnderlyings = new Set<string>();
  for (const a of selectedAlerts) {
    if (a.optionType && a.strike) optionUnderlyings.add(a.sym);
  }

  const liveChains = new Map<string, Map<string, number>>(); // sym -> "strike:CE|PE" -> ltp
  if (isUpstoxConfigured() && optionUnderlyings.size > 0) {
    await Promise.all(
      [...optionUnderlyings].slice(0, 8).map(async (uSym) => {
        try {
          const chain = await getOptionChain(uSym);
          const legMap = new Map<string, number>();
          for (const r of chain.rows) {
            if (r.call.ltp > 0) legMap.set(`${r.strike}:CE`, r.call.ltp);
            if (r.put.ltp > 0) legMap.set(`${r.strike}:PE`, r.put.ltp);
          }
          liveChains.set(uSym, legMap);
        } catch {
          // Will use delta-adjusted spot move below
        }
      })
    );
  }

  const trades: PostMarketTradeAudit[] = [];

  for (const alert of selectedAlerts) {
    const instType = inferInstrumentType(alert);
    const q = quoteBySym.get(alert.sym);
    const entryPrice = round2(alert.entryPrice && alert.entryPrice > 0 ? alert.entryPrice : alert.ltp);
    if (!entryPrice || entryPrice <= 0) continue;

    const lotSize =
      alert.lotSize && alert.lotSize > 0
        ? alert.lotSize
        : defaultLotSizeFor(alert.sym, q?.ltp || entryPrice, lotMap);

    const isOption = instType === 'INDEX_OPT' || instType === 'STOCK_OPT';

    // Determine SL & Targets (use recorded levels or sensible standard risk levels)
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
        // Equity / Futures 1-lot standard intraday risk parameters: 1.0% SL, 1.5% T1, 2.5% T2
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

    // Re-price the trade at current / closing market price
    let currentPrice = entryPrice;
    let dayHigh: number | null = q?.high ?? null;
    let dayLow: number | null = q?.low ?? null;
    let priceMode: 'live_quote' | 'delta_estimated' = 'live_quote';

    if (isOption && alert.strike && alert.optionType) {
      const liveOptLtp = liveChains.get(alert.sym)?.get(`${alert.strike}:${alert.optionType}`);
      if (liveOptLtp && liveOptLtp > 0) {
        currentPrice = round2(liveOptLtp);
        dayHigh = null;
        dayLow = null;
        priceMode = 'live_quote';
      } else if (q && q.ltp > 0) {
        // Estimate current option premium using delta * underlying change since alert entry
        const baseSpot = alert.underlyingEntry && alert.underlyingEntry > 0 ? alert.underlyingEntry : q.ltp;
        const delta = alert.delta && alert.delta > 0 ? Math.min(0.85, alert.delta) : 0.5;
        const spotDiff = q.ltp - baseSpot;
        const optChg = alert.optionType === 'CE' ? spotDiff * delta : -spotDiff * delta;
        currentPrice = round2(Math.max(0.5, entryPrice + optChg));
        dayHigh = null;
        dayLow = null;
        priceMode = 'delta_estimated';
      }
    } else if (q && q.ltp > 0) {
      currentPrice = round2(q.ltp);
      priceMode = 'live_quote';
    }

    // Evaluate outcome at close/latest (checking if current/close reached T2, T1, or SL)
    let outcome: PostMarketOutcome = 'FLAT';
    let outcomeLabel = 'Flat';
    let exitPrice = currentPrice;

    if (alert.side === 'BUY') {
      if (currentPrice >= target2) {
        outcome = 'TARGET_2';
        outcomeLabel = 'Target 2 Hit';
        exitPrice = currentPrice;
      } else if (currentPrice >= target1) {
        outcome = 'TARGET_1';
        outcomeLabel = 'Target 1 Hit';
        exitPrice = currentPrice;
      } else if (currentPrice <= stopLoss) {
        outcome = 'SL_HIT';
        outcomeLabel = 'SL Hit';
        exitPrice = stopLoss; // assumes protective SL triggered
      } else if (currentPrice > entryPrice * 1.0005) {
        outcome = 'PROFIT';
        outcomeLabel = 'In Profit';
      } else if (currentPrice < entryPrice * 0.9995) {
        outcome = 'LOSS';
        outcomeLabel = 'In Loss';
      }
    } else {
      // SELL trade profits when price falls below entry
      if (currentPrice <= target2) {
        outcome = 'TARGET_2';
        outcomeLabel = 'Target 2 Hit';
        exitPrice = currentPrice;
      } else if (currentPrice <= target1) {
        outcome = 'TARGET_1';
        outcomeLabel = 'Target 1 Hit';
        exitPrice = currentPrice;
      } else if (currentPrice >= stopLoss) {
        outcome = 'SL_HIT';
        outcomeLabel = 'SL Hit';
        exitPrice = stopLoss;
      } else if (currentPrice < entryPrice * 0.9995) {
        outcome = 'PROFIT';
        outcomeLabel = 'In Profit';
      } else if (currentPrice > entryPrice * 1.0005) {
        outcome = 'LOSS';
        outcomeLabel = 'In Loss';
      }
    }

    const signedPoints =
      alert.side === 'BUY' ? round2(exitPrice - entryPrice) : round2(entryPrice - exitPrice);
    const pctMove = entryPrice > 0 ? round2((signedPoints / entryPrice) * 100) : 0;
    const oneLotPnl = Math.round(signedPoints * lotSize);

    // Capital required for 1 lot (Option Buy = premium * lot; Futures/Option Sell = ~20% margin)
    const oneLotCapital =
      isOption && alert.side === 'BUY'
        ? Math.max(1, Math.round(entryPrice * lotSize))
        : Math.max(1, Math.round((alert.underlyingEntry || entryPrice) * lotSize * 0.2));
    const oneLotRoiPct = round2((oneLotPnl / oneLotCapital) * 100);

    const contractLabel =
      alert.contractLabel ||
      (alert.optionType && alert.strike ? `${alert.sym} ${alert.strike} ${alert.optionType}` : alert.sym);

    let verdictNote = '';
    if (outcome === 'TARGET_2' || outcome === 'TARGET_1') {
      verdictNote = `Follow-through worked: 1 lot (${lotSize} qty) gained ₹${Math.abs(oneLotPnl).toLocaleString('en-IN')} (${pctMove >= 0 ? '+' : ''}${pctMove.toFixed(1)}%).`;
    } else if (outcome === 'SL_HIT') {
      verdictNote = `Reversed after alert — stop loss capped 1-lot risk at -₹${Math.abs(oneLotPnl).toLocaleString('en-IN')}.`;
    } else if (outcome === 'PROFIT') {
      verdictNote = `Moved in alert direction (+₹${Math.abs(oneLotPnl).toLocaleString('en-IN')} on 1 lot), shy of T1 (₹${target1.toLocaleString('en-IN')}).`;
    } else if (outcome === 'LOSS') {
      verdictNote = `Drifted against entry (-₹${Math.abs(oneLotPnl).toLocaleString('en-IN')} on 1 lot), still inside SL (₹${stopLoss.toLocaleString('en-IN')}).`;
    } else {
      verdictNote = `Closed near alert entry price (₹${entryPrice.toLocaleString('en-IN')}) — minimal follow-through.`;
    }

    trades.push({
      alertId: alert.id,
      time: alert.time,
      dateIst: toIstDateStr(alert.time),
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
      currentPrice,
      dayHigh,
      dayLow,
      exitPrice,
      pointsMove: signedPoints,
      pctMove,
      oneLotCapital,
      oneLotPnl,
      oneLotRoiPct,
      outcome,
      outcomeLabel,
      verdictNote,
      priceMode,
      title: alert.title,
    });
  }

  // Aggregate scorecard
  let winners = 0;
  let losers = 0;
  let flat = 0;
  let targetsHit = 0;
  let slHit = 0;
  let totalOneLotPnl = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let bestTrade: { label: string; pnl: number; pct: number } | null = null;
  let worstTrade: { label: string; pnl: number; pct: number } | null = null;

  const catAcc = new Map<string, PostMarketCategorySummary>();

  for (const t of trades) {
    totalOneLotPnl += t.oneLotPnl;
    if (t.oneLotPnl > 0) {
      winners++;
      grossProfit += t.oneLotPnl;
    } else if (t.oneLotPnl < 0) {
      losers++;
      grossLoss += Math.abs(t.oneLotPnl);
    } else {
      flat++;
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
    if (t.oneLotPnl > 0) existing.wins++;
    else if (t.oneLotPnl < 0) existing.losses++;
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

  return {
    analyzedAt: new Date().toISOString(),
    sessionDate: trades[0]?.dateIst || todayIst,
    marketStatus: getMarketStatus(),
    source: sm.source,
    summary: {
      totalAlerts: trades.length,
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
    trades,
    lastReportSentAt,
  };
}

function escapeHtml(str: string): string {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fmtSignedInr(n: number): string {
  const abs = Math.abs(Math.round(n)).toLocaleString('en-IN');
  return n >= 0 ? `+₹${abs}` : `-₹${abs}`;
}

export async function sendPostMarketTelegramReport(
  alertsPool: TriggeredAlert[],
  sendTelegramText: (html: string) => Promise<{ ok: boolean; error?: string }>
): Promise<{ ok: boolean; error?: string; analysis: PostMarketAnalysisResponse }> {
  const analysis = await runPostMarketAnalysis(alertsPool, 'today');
  const s = analysis.summary;

  if (s.totalAlerts === 0) {
    return {
      ok: false,
      error: 'No alerts have been logged yet today to audit. Run "Scan Market Now" first.',
      analysis,
    };
  }

  const topLines = analysis.trades.slice(0, 8).map((t) => {
    const icon = t.oneLotPnl > 0 ? '🟢' : t.oneLotPnl < 0 ? '🔴' : '⚪';
    return `${icon} <b>${t.side} ${escapeHtml(t.contractLabel)}</b> (1 Lot=${t.lotSize}) · ₹${t.entryPrice} → ₹${t.exitPrice} · <b>${fmtSignedInr(t.oneLotPnl)}</b> (${escapeHtml(t.outcomeLabel)})`;
  });

  const msg = [
    `<b>📊 POST-MARKET 1-LOT AUDIT · ${escapeHtml(analysis.sessionDate)}</b>`,
    `Net 1-Lot P&amp;L: <b>${fmtSignedInr(s.totalOneLotPnl)}</b> · Win Rate: <b>${s.winRate.toFixed(0)}%</b> (${s.winners}W / ${s.losers}L / ${s.flat}F)`,
    `Targets Hit: ${s.targetsHit} · SL Hit: ${s.slHit} · Alerts Audited: ${s.totalAlerts}`,
    '',
    ...topLines,
    analysis.trades.length > 8 ? `…and ${analysis.trades.length - 8} more trades in Vin's Market → Alerts → Post-Market.` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const sent = await sendTelegramText(msg);
  if (sent.ok) {
    lastReportSentAt = new Date().toISOString();
    lastReportDateIst = getIstParts().dateStr;
  }
  return { ok: sent.ok, error: sent.error, analysis };
}

export function startPostMarketScheduler(
  getAlertsPool: () => TriggeredAlert[],
  getConfig: () => { postMarketReport: boolean; telegramEnabled: boolean },
  sendTelegramText: (html: string) => Promise<{ ok: boolean; error?: string }>
) {
  if (postMarketSchedulerStarted) return;
  postMarketSchedulerStarted = true;

  setInterval(() => {
    const ist = getIstParts();
    if (ist.dayOfWeek === 0 || ist.dayOfWeek === 6) return;
    const mins = ist.hour * 60 + ist.minute;
    // Automatically run & send Post-Market 1-Lot Audit at 3:35 PM – 3:45 PM IST
    if (mins >= 15 * 60 + 35 && mins <= 15 * 60 + 45 && lastReportDateIst !== ist.dateStr) {
      const cfg = getConfig();
      if (cfg.postMarketReport && cfg.telegramEnabled) {
        lastReportDateIst = ist.dateStr;
        sendPostMarketTelegramReport(getAlertsPool(), sendTelegramText).catch(() => {});
      }
    }
  }, 30_000);
}
