import crypto from 'crypto';
import type {
  AlertCategory,
  AlertCondition,
  AlertScannerConfig,
  AlertSide,
  AlertsStateResponse,
  CustomAlertRule,
  TriggeredAlert,
} from '../src/types/market.ts';
import { fetchCandles, getMarketStatus, getSmartMoneySnapshot, getSwingLabSummary } from './dataService.ts';
import { getOptionChain } from './options.ts';
import { FALLBACK_FNO_LOTS, getOptionBuySellSignals } from './optionSignals.ts';
import { getOrbBreakoutScan } from './orb.ts';
import {
  clearAlertJournal,
  getJournalAlerts,
  recordAlertInJournal,
  runPostMarketAnalysis,
  sendPostMarketTelegramReport,
  startPostMarketScheduler,
} from './postMarket.ts';
import {
  getMorningStatus,
  runTokenCheckAndNotify,
  sendOpeningBellBrief,
  startMorningScheduler,
} from './morningBrief.ts';
import { buildPreMarketTelegramHtml, getPreMarketBattlePlan } from './premarket.ts';
import {
  BROKER_DEFINITIONS,
  getAppSettings,
  getPersistedAlertOverrides,
  savePersistedAlertConfig,
} from './settings.ts';
import { CORE_MAP } from './universe.ts';
import { getFnoLotSizeMap } from './upstox.ts';

const MAX_ALERTS = 300;
const COOLDOWN_MS = 30 * 60 * 1000; // 30 min cooldown per (symbol + ruleKey) to avoid spam

const config: AlertScannerConfig = {
  autoBuySell: true,
  autoSwing: true,
  autoOptionOi: true,
  autoOptionSignals: true,
  autoOrbVwap: true,
  morningTokenCheck: true,
  morningBrief: true,
  postMarketReport: true,
  thresholdPct: 2.0,
  telegramEnabled: true,
  ...getPersistedAlertOverrides(),
};

const lastOptionPcr = new Map<string, number>();

const rules: CustomAlertRule[] = [];
const alerts: TriggeredAlert[] = getJournalAlerts().slice(0, MAX_ALERTS);
const cooldowns = new Map<string, number>();

let lastScanAt: string | null = null;
let lastTelegramSentAt: string | null = null;
let lastTelegramError: string | null = null;
let lastTelegramBotUsername: string | null = null;
let scannerStarted = false;
let scanInProgress = false;

function getTelegramCreds() {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  return { token, chatId, configured: Boolean(token && chatId) };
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

export async function sendTelegramText(htmlText: string): Promise<{ ok: boolean; error?: string }> {
  const { token, chatId, configured } = getTelegramCreds();
  if (!configured) {
    return { ok: false, error: 'Add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Settings → Secrets first.' };
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(8000),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) {
      const msg = String(json?.description || `Telegram HTTP ${res.status}`);
      lastTelegramError = msg;
      return { ok: false, error: msg };
    }
    lastTelegramSentAt = new Date().toISOString();
    lastTelegramError = null;
    return { ok: true };
  } catch (err: any) {
    const msg = err?.message || 'Telegram request failed';
    lastTelegramError = msg;
    return { ok: false, error: msg };
  }
}

async function emitAlert(
  dedupeKey: string,
  payload: Omit<TriggeredAlert, 'id' | 'time' | 'telegramSent'>,
  bypassCooldown = false,
  skipLiveTelegram = false,
  customTimeIso?: string
): Promise<TriggeredAlert | null> {
  const now = Date.now();
  const prev = cooldowns.get(dedupeKey);
  if (!bypassCooldown && prev && now - prev < COOLDOWN_MS) {
    return null;
  }
  cooldowns.set(dedupeKey, now);

  const time = customTimeIso || new Date(now).toISOString();
  let telegramSent = false;

  if (!skipLiveTelegram && config.telegramEnabled && getTelegramCreds().configured) {
    const isOpt = payload.instrumentType === 'INDEX_OPT' || payload.instrumentType === 'STOCK_OPT';
    const badge = isOpt
      ? payload.side === 'BUY'
        ? `🟢 OPTION BUY · ${payload.optionType || ''}`
        : `🔴 OPTION SELL · ${payload.optionType || ''}`
      : payload.side === 'BUY'
        ? '🟢 BUY ALERT'
        : '🔴 SELL ALERT';
    const displayLabel = payload.contractLabel || payload.sym;
    const pctStr = `${payload.pct >= 0 ? '+' : ''}${payload.pct.toFixed(2)}%`;
    const openStr = `${payload.fromOpen >= 0 ? '+' : ''}${payload.fromOpen.toFixed(2)}% from Open`;
    const levelLine =
      payload.stopLoss && payload.target1
        ? `SL: ₹${payload.stopLoss.toLocaleString('en-IN')} · T1: ₹${payload.target1.toLocaleString('en-IN')}${payload.target2 ? ` · T2: ₹${payload.target2.toLocaleString('en-IN')}` : ''}${payload.lotSize ? ` · 1 Lot: ${payload.lotSize}` : ''}`
        : '';
    const brokerLabel = BROKER_DEFINITIONS[payload.source]?.name || 'Market';
    const msg = [
      `<b>${badge} · ${escapeHtml(displayLabel)}</b>`,
      `${isOpt ? 'Premium' : 'Price'}: <b>₹${payload.ltp.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b> (${pctStr} | ${openStr})`,
      levelLine,
      `Trigger: ${escapeHtml(payload.title)}`,
      payload.detail ? escapeHtml(payload.detail) : '',
      `Sector: ${escapeHtml(payload.sector)} · ${escapeHtml(brokerLabel)} Feed · ${istTimeLabel(time)}`,
    ]
      .filter(Boolean)
      .join('\n');

    const sent = await sendTelegramText(msg);
    telegramSent = sent.ok;
  }

  const item: TriggeredAlert = {
    id: crypto.randomUUID(),
    ...payload,
    time,
    telegramSent,
  };

  const label = item.contractLabel || item.sym;
  const dupExists = alerts.some(
    (a) => a.time === item.time && (a.contractLabel || a.sym) === label && a.side === item.side
  );
  if (dupExists) return null;

  alerts.unshift(item);
  if (alerts.length > MAX_ALERTS) alerts.length = MAX_ALERTS;
  recordAlertInJournal(item);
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

export async function runAlertScan(options?: { manual?: boolean }): Promise<{ newAlerts: TriggeredAlert[] }> {
  if (scanInProgress) return { newAlerts: [] };
  scanInProgress = true;
  const newAlerts: TriggeredAlert[] = [];
  const marketClosedManual = Boolean(options?.manual) && getMarketStatus() === 'closed';
  let offHoursSessionDate: string | null = null;
  const anchorCache = new Map<string, { timeIso: string; price: number } | null>();

  const getAnchor = async (sym: string) => {
    if (!marketClosedManual || !offHoursSessionDate) return null;
    if (!anchorCache.has(sym)) {
      anchorCache.set(sym, await resolveSession0930Anchor(sym, offHoursSessionDate));
    }
    return anchorCache.get(sym) || null;
  };

  let tgBurstCount = 0;
  const shouldThrottleLiveTg = () => {
    if (marketClosedManual) return true;
    tgBurstCount++;
    return tgBurstCount > 6;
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

    // 2. Evaluate Intraday Momentum Buying & Selling Surges across F&O tape
    if (config.autoBuySell) {
      const thresh = Math.max(0.5, config.thresholdPct);
      const buyCands: typeof sm.stocks = [];
      const sellCands: typeof sm.stocks = [];

      for (const st of sm.stocks) {
        const nearHigh = st.high > 0 && st.ltp >= st.high * 0.992;
        const nearLow = st.low > 0 && st.ltp <= st.low * 1.008;

        if (st.pct >= thresh && st.fromOpen >= Math.min(0.8, thresh * 0.45) && nearHigh) {
          buyCands.push(st);
        } else if (st.pct <= -thresh && st.fromOpen <= -Math.min(0.8, thresh * 0.45) && nearLow) {
          sellCands.push(st);
        }
      }

      // Log all qualifying intraday momentum movers (up to 25 each side) so Post-Market captures full breadth
      buyCands.sort((a, b) => b.pct - a.pct);
      sellCands.sort((a, b) => a.pct - b.pct);

      for (const st of buyCands.slice(0, 25)) {
        const anchor = await getAnchor(st.sym);
        const entry = anchor?.price ?? st.ltp;
        const created = await emitAlert(
          `mom:BUY:${st.sym}`,
          {
            sym: st.sym,
            name: st.name,
            sector: st.sector,
            side: 'BUY',
            category: 'MOMENTUM',
            title: `Strong Open Buying Surge (≥ +${thresh}%)`,
            detail: `Trading near Day High (₹${st.high.toFixed(2)}) with +${st.fromOpen.toFixed(2)}% move since open`,
            ltp: entry,
            pct: st.pct,
            fromOpen: st.fromOpen,
            source: sm.source,
            instrumentType: 'EQUITY',
            contractLabel: st.sym,
            entryPrice: entry,
            stopLoss: Math.round(entry * 0.99 * 100) / 100,
            target1: Math.round(entry * 1.015 * 100) / 100,
            target2: Math.round(entry * 1.025 * 100) / 100,
            lotSize: resolveLot(st.sym, entry),
          },
          Boolean(options?.manual),
          shouldThrottleLiveTg(),
          anchor?.timeIso
        );
        if (created) newAlerts.push(created);
      }

      for (const st of sellCands.slice(0, 25)) {
        const anchor = await getAnchor(st.sym);
        const entry = anchor?.price ?? st.ltp;
        const created = await emitAlert(
          `mom:SELL:${st.sym}`,
          {
            sym: st.sym,
            name: st.name,
            sector: st.sector,
            side: 'SELL',
            category: 'MOMENTUM',
            title: `Heavy Open Selling Breakdown (≤ -${thresh}%)`,
            detail: `Trading near Day Low (₹${st.low.toFixed(2)}) with ${st.fromOpen.toFixed(2)}% drop since open`,
            ltp: entry,
            pct: st.pct,
            fromOpen: st.fromOpen,
            source: sm.source,
            instrumentType: 'EQUITY',
            contractLabel: st.sym,
            entryPrice: entry,
            stopLoss: Math.round(entry * 1.01 * 100) / 100,
            target1: Math.round(entry * 0.985 * 100) / 100,
            target2: Math.round(entry * 0.975 * 100) / 100,
            lotSize: resolveLot(st.sym, entry),
          },
          Boolean(options?.manual),
          shouldThrottleLiveTg(),
          anchor?.timeIso
        );
        if (created) newAlerts.push(created);
      }
    }

    // 3. Evaluate Swing Lab VCP Buy Triggers / Stop / Target hits (non-blocking if swing summary ready)
    if (config.autoSwing) {
      try {
        const sw = await getSwingLabSummary();
        for (const item of sw.radar.forming) {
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
              shouldThrottleLiveTg(),
              anchor?.timeIso
            );
            if (created) newAlerts.push(created);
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
              },
              Boolean(options?.manual),
              shouldThrottleLiveTg(),
              anchor?.timeIso
            );
            if (created) newAlerts.push(created);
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
              },
              Boolean(options?.manual),
              shouldThrottleLiveTg(),
              anchor?.timeIso
            );
            if (created) newAlerts.push(created);
          }
        }
      } catch {
        // Ignore if Swing Lab hasn't completed initial history load yet
      }
    }

    // 4. Evaluate NIFTY & BANKNIFTY Option Chain PCR / OI Buildup & Unwinding Shifts
    if (config.autoOptionOi) {
      const formatLakh = (n: number) => `${(n / 100000).toFixed(1)}L`;
      for (const idxSym of ['NIFTY', 'BANKNIFTY']) {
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
            (pcr >= 1.22 && netPutWriting > 0) ||
            pcrShift >= 0.12 ||
            (summary.totalCallOiChg < -100000 && summary.totalPutOiChg > 100000)
          ) {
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
                detail: `Max Pain ${summary.maxPain ?? '—'} · Put Support ${summary.maxPutOiStrike ?? '—'} · Call Resistance ${summary.maxCallOiStrike ?? '—'}`,
                ltp: entry,
                pct,
                fromOpen,
                source: 'upstox',
                instrumentType: 'EQUITY',
                contractLabel: idxSym,
                entryPrice: entry,
                stopLoss: Math.round(entry * 0.994 * 100) / 100,
                target1: Math.round(entry * 1.008 * 100) / 100,
                target2: Math.round(entry * 1.014 * 100) / 100,
                lotSize: resolveLot(idxSym, entry),
              },
              Boolean(options?.manual),
              shouldThrottleLiveTg(),
              anchor?.timeIso
            );
            if (created) newAlerts.push(created);
          } else if (
            // Bearish Call Writing Surge or sharp downward PCR drop / Put Unwinding
            (pcr <= 0.74 && netPutWriting < 0) ||
            pcrShift <= -0.12 ||
            (summary.totalPutOiChg < -100000 && summary.totalCallOiChg > 100000)
          ) {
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
                detail: `Max Pain ${summary.maxPain ?? '—'} · Call Resistance ${summary.maxCallOiStrike ?? '—'} · Put Support ${summary.maxPutOiStrike ?? '—'}`,
                ltp: entry,
                pct,
                fromOpen,
                source: 'upstox',
                instrumentType: 'EQUITY',
                contractLabel: idxSym,
                entryPrice: entry,
                stopLoss: Math.round(entry * 1.006 * 100) / 100,
                target1: Math.round(entry * 0.992 * 100) / 100,
                target2: Math.round(entry * 0.986 * 100) / 100,
                lotSize: resolveLot(idxSym, entry),
              },
              Boolean(options?.manual),
              shouldThrottleLiveTg(),
              anchor?.timeIso
            );
            if (created) newAlerts.push(created);
          }
        } catch {
          // Ignore when Upstox token unavailable or outside contract window
        }
      }
    }

    // 5. Evaluate 15m Opening Range Breakout (ORB), VWAP Cross & Volume Spike signals (all qualifying signals)
    if (config.autoOrbVwap) {
      try {
        const orbScan = await getOrbBreakoutScan(Boolean(options?.manual));
        const topSignals = orbScan.signals.slice(0, 25);

        for (const sig of topSignals) {
          const anchor = await getAnchor(sig.sym);
          const entry = anchor?.price ?? sig.ltp;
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
              detail: `${levelText} · VWAP ₹${sig.vwap.toLocaleString('en-IN')} (${sig.vwapDistPct >= 0 ? '+' : ''}${sig.vwapDistPct.toFixed(2)}%)`,
              ltp: entry,
              pct: sig.pct,
              fromOpen: sig.fromOpen,
              source: orbScan.source,
              instrumentType: 'EQUITY',
              contractLabel: sig.sym,
              entryPrice: entry,
              stopLoss:
                sig.side === 'BUY'
                  ? Math.round(entry * 0.99 * 100) / 100
                  : Math.round(entry * 1.01 * 100) / 100,
              target1:
                sig.side === 'BUY'
                  ? Math.round(entry * 1.015 * 100) / 100
                  : Math.round(entry * 0.985 * 100) / 100,
              target2:
                sig.side === 'BUY'
                  ? Math.round(entry * 1.025 * 100) / 100
                  : Math.round(entry * 0.975 * 100) / 100,
              lotSize: resolveLot(sig.sym, entry),
            },
            Boolean(options?.manual),
            shouldThrottleLiveTg(),
            anchor?.timeIso
          );
          if (created) newAlerts.push(created);
        }
      } catch {
        // Tolerate intraday bar load failure
      }
    }

    // 6. Evaluate Index Option & Stock Option BUY/SELL suggestions (ALL HIGH & MEDIUM conviction signals)
    if (config.autoOptionSignals) {
      try {
        const optScan = await getOptionBuySellSignals(Boolean(options?.manual));
        const allOptSignals = optScan.signals.slice(0, 25);

        for (const sig of allOptSignals) {
          const anchor = await getAnchor(sig.sym);
          const delta = sig.delta ?? 0.5;
          let entry = sig.entryPrice;
          let sl = sig.stopLoss;
          let t1 = sig.target1;
          let t2 = sig.target2;
          let underlyingEntry = sig.spot;

          if (anchor && anchor.price > 0 && sig.spot > 0) {
            const spotDiff = anchor.price - sig.spot;
            const optDiff = sig.optionType === 'CE' ? spotDiff * delta : -spotDiff * delta;
            const minOpt = Math.max(1, Math.round(sig.entryPrice * 0.35 * 20) / 20);
            entry = Math.max(minOpt, Math.round((sig.entryPrice + optDiff) * 20) / 20);
            underlyingEntry = anchor.price;
            if (sig.action === 'BUY') {
              sl = Math.max(0.25, Math.min(Math.round((entry - 0.15) * 20) / 20, Math.round(entry * 0.75 * 20) / 20));
              t1 = Math.round(entry * 1.38 * 20) / 20;
              t2 = Math.round(entry * 1.7 * 20) / 20;
            } else {
              sl = Math.round(entry * 1.32 * 20) / 20;
              t1 = Math.max(0.25, Math.round(entry * 0.62 * 20) / 20);
              t2 = Math.max(0.25, Math.round(entry * 0.35 * 20) / 20);
            }
          }

          const created = await emitAlert(
            `optsig:${sig.segment}:${sig.sym}:${sig.action}:${sig.optionType}:${sig.strike}`,
            {
              sym: sig.sym,
              name: sig.name,
              sector: sig.segment === 'INDEX' ? 'Index Options' : `Stock Options · ${sig.sector}`,
              side: sig.action,
              category: 'OPTION_SIGNAL',
              title: `${sig.action} ${sig.contractLabel} (${sig.conviction} · 1 Lot = ${sig.lotSize})`,
              detail: `Entry ₹${entry} · SL ₹${sl} · T1 ₹${t1} · T2 ₹${t2} · ${sig.rationale}`,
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
            shouldThrottleLiveTg(),
            anchor?.timeIso
          );
          if (created) newAlerts.push(created);
        }
      } catch {
        // Tolerate transient option scanner errors
      }
    }

    // If excess signals fired during a live burst scan, deliver one consolidated Telegram summary
    if (!marketClosedManual && newAlerts.length > 6 && config.telegramEnabled && getTelegramCreds().configured) {
      const remainder = newAlerts.slice(6);
      const summaryLines = remainder.map((a) => {
        const lbl = escapeHtml(a.contractLabel || a.sym);
        return `• <b>${a.side} ${lbl}</b> @ ₹${a.ltp.toLocaleString('en-IN')}${a.stopLoss ? ` · SL ₹${a.stopLoss}` : ''}${a.target1 ? ` · T1 ₹${a.target1}` : ''}`;
      });
      await sendTelegramText(
        [`<b>📡 +${remainder.length} Additional Scan Signals Logged</b>`, ...summaryLines.slice(0, 20)].join('\n')
      );
    }
  } finally {
    scanInProgress = false;
  }

  return { newAlerts };
}

export function startAlertScanner() {
  if (scannerStarted) return;
  scannerStarted = true;
  setInterval(() => {
    const status = getMarketStatus();
    if (status === 'open' || status === 'pre-open') {
      runAlertScan().catch(() => {});
    }
  }, 10000);

  startMorningScheduler(
    () => ({
      morningTokenCheck: config.morningTokenCheck,
      morningBrief: config.morningBrief,
      telegramEnabled: config.telegramEnabled,
    }),
    sendTelegramText
  );

  startPostMarketScheduler(
    () => alerts,
    () => ({
      postMarketReport: config.postMarketReport,
      telegramEnabled: config.telegramEnabled,
    }),
    sendTelegramText
  );
}

export function getAlertsState(): AlertsStateResponse {
  const creds = getTelegramCreds();
  return {
    config: { ...config },
    telegram: {
      configured: creds.configured,
      hasToken: Boolean(creds.token),
      hasChatId: Boolean(creds.chatId),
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
  return rule;
}

export function deleteCustomAlertRule(id: string): boolean {
  const idx = rules.findIndex((r) => r.id === id);
  if (idx === -1) return false;
  rules.splice(idx, 1);
  return true;
}

export function updateAlertConfig(patch: Partial<AlertScannerConfig>): AlertScannerConfig {
  if (typeof patch.autoBuySell === 'boolean') config.autoBuySell = patch.autoBuySell;
  if (typeof patch.autoSwing === 'boolean') config.autoSwing = patch.autoSwing;
  if (typeof patch.autoOptionOi === 'boolean') config.autoOptionOi = patch.autoOptionOi;
  if (typeof patch.autoOptionSignals === 'boolean') config.autoOptionSignals = patch.autoOptionSignals;
  if (typeof patch.autoOrbVwap === 'boolean') config.autoOrbVwap = patch.autoOrbVwap;
  if (typeof patch.morningTokenCheck === 'boolean') config.morningTokenCheck = patch.morningTokenCheck;
  if (typeof patch.morningBrief === 'boolean') config.morningBrief = patch.morningBrief;
  if (typeof patch.postMarketReport === 'boolean') config.postMarketReport = patch.postMarketReport;
  if (typeof patch.telegramEnabled === 'boolean') config.telegramEnabled = patch.telegramEnabled;
  if (typeof patch.thresholdPct === 'number' && Number.isFinite(patch.thresholdPct)) {
    config.thresholdPct = Math.max(0.5, Math.min(10, Math.round(patch.thresholdPct * 10) / 10));
  }
  savePersistedAlertConfig(config);
  return { ...config };
}

export function clearAlertHistory() {
  alerts.length = 0;
  cooldowns.clear();
  clearAlertJournal();
}

export async function getPostMarketAudit(scope: 'today' | 'all' = 'today') {
  return runPostMarketAnalysis(alerts, scope);
}

export async function triggerPostMarketTelegramReport() {
  return sendPostMarketTelegramReport(alerts, sendTelegramText);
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

export async function sendTestTelegramAlert(): Promise<{
  ok: boolean;
  botUsername: string | null;
  botName: string | null;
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
  const sent = await sendTelegramText(msg);
  return {
    ok: sent.ok,
    botUsername: probe.botUsername,
    botName: probe.botName,
    error: sent.error,
  };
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
  return sendTelegramText(html);
}

export function getKnownSymbolList(): string[] {
  return ['NIFTY', 'BANKNIFTY', 'SENSEX', ...Object.keys(CORE_MAP)];
}
