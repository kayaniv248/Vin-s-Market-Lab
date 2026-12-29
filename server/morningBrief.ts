import type { MorningBriefStatus } from '../src/types/market.ts';
import { testBrokerConnection } from './brokers.ts';
import { getSmartMoneySnapshot } from './dataService.ts';
import { getOptionChain } from './options.ts';
import { getMarketPulse } from './pulse.ts';
import { BROKER_DEFINITIONS, getAppSettings } from './settings.ts';

const state: MorningBriefStatus = {
  tokenValid: null,
  tokenCheckedAt: null,
  tokenError: null,
  lastTokenPingDate: null,
  lastBriefSentAt: null,
  lastBriefDate: null,
};

function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getIstParts(): { dateStr: string; day: number; mins: number; timeLabel: string } {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
  const dateStr = ist.toISOString().slice(0, 10);
  const day = ist.getUTCDay(); // 0=Sun..6=Sat
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const timeLabel = `${ist.toISOString().slice(11, 16)} IST`;
  return { dateStr, day, mins, timeLabel };
}

function fmtSignedPct(v: number): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function fmtNum(v: number): string {
  return v.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

export function getMorningStatus(): MorningBriefStatus {
  return { ...state };
}

export async function verifyUpstoxTokenHealth(): Promise<{
  configured: boolean;
  valid: boolean;
  error: string | null;
  checkedAt: string;
}> {
  const settings = getAppSettings();
  const res = await testBrokerConnection(settings.activeBroker);
  state.tokenValid = res.ok;
  state.tokenCheckedAt = res.checkedAt;
  state.tokenError = res.ok ? null : res.message;
  return {
    configured: res.configured,
    valid: res.ok,
    error: state.tokenError,
    checkedAt: res.checkedAt,
  };
}

export async function runTokenCheckAndNotify(
  sendTelegram: (html: string) => Promise<{ ok: boolean; error?: string }>,
  options?: { notifyTelegram?: boolean }
): Promise<{
  tokenValid: boolean;
  tokenError: string | null;
  telegramSent: boolean;
  telegramError?: string;
}> {
  const settings = getAppSettings();
  const brokerDef = BROKER_DEFINITIONS[settings.activeBroker];
  const health = await verifyUpstoxTokenHealth();
  const { dateStr, timeLabel } = getIstParts();

  if (!options?.notifyTelegram) {
    return {
      tokenValid: health.valid,
      tokenError: health.error,
      telegramSent: false,
    };
  }

  const requiredEnvText = brokerDef.envSpec.map((e) => `<code>${e.envKey}</code>`).join(', ');
  const html = health.valid
    ? [
        `<b>✅ Vin's Market · 9:00 AM ${escapeHtml(brokerDef.name)} Check OK</b>`,
        `Your <b>${escapeHtml(brokerDef.name)}</b> feed is <b>active &amp; authenticated</b> for today's NSE session.`,
        `Live quotes and scanners are ready · ${timeLabel}`,
      ].join('\n')
    : [
        `<b>⚠️ Vin's Market · ${escapeHtml(brokerDef.name)} Token Issue</b>`,
        escapeHtml(health.error || `${brokerDef.name} token needs refreshing before 9:15 AM IST.`),
        requiredEnvText
          ? `Open <b>Settings → Secrets</b> and update ${requiredEnvText} · ${timeLabel}`
          : `Check Broker API configuration in Settings · ${timeLabel}`,
      ].join('\n');

  const sent = await sendTelegram(html);
  if (sent.ok) {
    state.lastTokenPingDate = dateStr;
  }
  return {
    tokenValid: health.valid,
    tokenError: health.error,
    telegramSent: sent.ok,
    telegramError: sent.error,
  };
}

export async function sendOpeningBellBrief(
  sendTelegram: (html: string) => Promise<{ ok: boolean; error?: string }>
): Promise<{ ok: boolean; error?: string; preview?: string }> {
  const { dateStr, timeLabel } = getIstParts();

  const [sm, niftyOc, bnfOc, pulse] = await Promise.all([
    getSmartMoneySnapshot(),
    getOptionChain('NIFTY').catch(() => null),
    getOptionChain('BANKNIFTY').catch(() => null),
    getMarketPulse().catch(() => null),
  ]);

  const nifty = sm.indices.find((i) => i.symbol === 'NIFTY');
  const bnf = sm.indices.find((i) => i.symbol === 'BANKNIFTY');
  const sensex = sm.indices.find((i) => i.symbol === 'SENSEX');

  const topGainers = [...sm.stocks].sort((a, b) => b.pct - a.pct).slice(0, 3);
  const topLosers = [...sm.stocks].sort((a, b) => a.pct - b.pct).slice(0, 3);
  const leadSectors = sm.groups.slice(0, 3);
  const weakSectors = [...sm.groups].reverse().slice(0, 2);

  const feedLabel = `${BROKER_DEFINITIONS[sm.source]?.name || 'Market'} Live`;

  const lines: string[] = [
    `<b>🔔 Vin's Market · Opening Bell Brief (${escapeHtml(dateStr)} · ${timeLabel})</b>`,
    '',
    `<b>Indices</b>`,
  ];

  if (nifty) lines.push(`• NIFTY 50: <b>${fmtNum(nifty.ltp)}</b> (${fmtSignedPct(nifty.pct)})`);
  if (bnf) lines.push(`• BANKNIFTY: <b>${fmtNum(bnf.ltp)}</b> (${fmtSignedPct(bnf.pct)})`);
  if (sensex) lines.push(`• SENSEX: <b>${fmtNum(sensex.ltp)}</b> (${fmtSignedPct(sensex.pct)})`);
  lines.push(
    `• Breadth: 🟢 ${sm.breadth.advances} Up / 🔴 ${sm.breadth.declines} Down (${escapeHtml(feedLabel)})`
  );

  if (pulse) {
    const sp = pulse.globalCues.find((c) => c.key === 'sp500');
    const ndq = pulse.globalCues.find((c) => c.key === 'nasdaq');
    const crude = pulse.globalCues.find((c) => c.key === 'crude');
    const inr = pulse.globalCues.find((c) => c.key === 'usdinr');

    lines.push('', `<b>Global Cues, FII/DII &amp; Regime</b>`);
    if (pulse.giftNifty.price != null) {
      lines.push(
        `• GIFT Nifty: <b>${fmtNum(pulse.giftNifty.price)}</b> (${pulse.giftNifty.pct != null ? fmtSignedPct(pulse.giftNifty.pct) : '—'})`
      );
    }
    if (pulse.indiaVix.value != null) {
      lines.push(
        `• India VIX: <b>${pulse.indiaVix.value.toFixed(2)}</b> (${pulse.indiaVix.zone})`
      );
    }
    if (sp?.pct != null || ndq?.pct != null) {
      lines.push(
        `• US: S&amp;P ${sp?.pct != null ? fmtSignedPct(sp.pct) : '—'} · Nasdaq ${ndq?.pct != null ? fmtSignedPct(ndq.pct) : '—'}`
      );
    }
    if (crude?.price != null || inr?.price != null) {
      lines.push(
        `• Macro: Brent $${crude?.price?.toFixed(1) ?? '—'} · USD/INR ₹${inr?.price?.toFixed(2) ?? '—'}`
      );
    }
    if (pulse.fiiDii.latest) {
      const f = pulse.fiiDii.latest;
      lines.push(
        `• FII/DII: FII <b>${f.fiiCash >= 0 ? '+' : ''}₹${Math.round(f.fiiCash).toLocaleString('en-IN')}Cr</b> · DII <b>${f.diiCash >= 0 ? '+' : ''}₹${Math.round(f.diiCash).toLocaleString('en-IN')}Cr</b>`
      );
    }
    lines.push(
      `• Regime: <b>${escapeHtml(pulse.regime.label)}</b> (${pulse.regime.score.toFixed(1)}/${pulse.regime.maxScore})`
    );
  }

  if (niftyOc?.summary || bnfOc?.summary) {
    lines.push('', `<b>Option Chain &amp; PCR</b>`);
    if (niftyOc?.summary) {
      const s = niftyOc.summary;
      lines.push(
        `• NIFTY (${escapeHtml(niftyOc.expiry)}): PCR <b>${s.pcrOi?.toFixed(2) ?? '—'}</b> (${escapeHtml(s.bias)}) · Max Pain ${s.maxPain ?? '—'} · Res ${s.maxCallOiStrike ?? '—'} / Sup ${s.maxPutOiStrike ?? '—'}`
      );
    }
    if (bnfOc?.summary) {
      const s = bnfOc.summary;
      lines.push(
        `• BANKNIFTY (${escapeHtml(bnfOc.expiry)}): PCR <b>${s.pcrOi?.toFixed(2) ?? '—'}</b> (${escapeHtml(s.bias)}) · Max Pain ${s.maxPain ?? '—'}`
      );
    }
  }

  if (leadSectors.length) {
    lines.push(
      '',
      `<b>Sector Flow</b>`,
      `• Leading: ${leadSectors.map((g) => `${escapeHtml(g.name)} (${fmtSignedPct(g.avgPct)})`).join(', ')}`,
      `• Lagging: ${weakSectors.map((g) => `${escapeHtml(g.name)} (${fmtSignedPct(g.avgPct)})`).join(', ')}`
    );
  }

  if (topGainers.length) {
    lines.push(
      '',
      `<b>Top Gap-Ups / Buying</b>`,
      ...topGainers.map(
        (st) => `🟢 <b>${escapeHtml(st.sym)}</b> ₹${fmtNum(st.ltp)} (${fmtSignedPct(st.pct)})`
      )
    );
  }

  if (topLosers.length) {
    lines.push(
      '',
      `<b>Top Gap-Downs / Selling</b>`,
      ...topLosers.map(
        (st) => `🔴 <b>${escapeHtml(st.sym)}</b> ₹${fmtNum(st.ltp)} (${fmtSignedPct(st.pct)})`
      )
    );
  }

  const html = lines.join('\n');
  const sent = await sendTelegram(html);
  if (sent.ok) {
    state.lastBriefSentAt = new Date().toISOString();
    state.lastBriefDate = dateStr;
  }
  return { ok: sent.ok, error: sent.error };
}

let schedulerStarted = false;
let lastBattlePlanKey: string | null = null;
let lastTokenPingKey: string | null = null;
let lastBriefKey: string | null = null;

function parseHhMmToMins(raw: string | undefined, fallbackMins: number): { mins: number; label: string } {
  const s = String(raw || '').trim();
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
  if (!m) {
    const h = Math.floor(fallbackMins / 60);
    const min = fallbackMins % 60;
    return { mins: fallbackMins, label: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}` };
  }
  return { mins: Number(m[1]) * 60 + Number(m[2]), label: `${m[1]}:${m[2]}` };
}

let lastGapWatchlistKey = '';

export async function runDueMorningSchedules(
  flags: {
    preMarketBattlePlan: boolean;
    preMarketBattlePlanTime: string;
    morningTokenCheck: boolean;
    morningTokenCheckTime: string;
    morningBrief: boolean;
    morningBriefTime: string;
    autoDemandSupply?: boolean;
    telegramEnabled: boolean;
  },
  sendTelegram: (html: string) => Promise<{ ok: boolean; error?: string }>,
  sendBattlePlan?: () => Promise<{ ok: boolean; error?: string }>,
  sendGapZoneWatchlist?: () => Promise<{ ok: boolean; error?: string }>
): Promise<string[]> {
  const triggered: string[] = [];
  const { dateStr, day, mins } = getIstParts();
  // Weekdays only (Mon=1 .. Fri=5)
  if (day === 0 || day === 6) return triggered;
  if (!flags.telegramEnabled) return triggered;

  const jobs: Promise<void>[] = [];

  // Pre-Market Battle Plan (default 08:55 IST, 5-min window)
  if (flags.preMarketBattlePlan && sendBattlePlan) {
    const target = parseHhMmToMins(flags.preMarketBattlePlanTime, 8 * 60 + 55);
    const runKey = `${dateStr}@${target.label}`;
    if (mins >= target.mins && mins <= target.mins + 4 && lastBattlePlanKey !== runKey) {
      lastBattlePlanKey = runKey;
      triggered.push('preMarketBattlePlan');
      jobs.push(sendBattlePlan().then(() => {}).catch(() => {}));
    }
  }

  // Daily Broker Token Expiry Check (default 09:00 IST, 5-min window)
  if (flags.morningTokenCheck) {
    const target = parseHhMmToMins(flags.morningTokenCheckTime, 9 * 60);
    const runKey = `${dateStr}@${target.label}`;
    if (mins >= target.mins && mins <= target.mins + 4 && lastTokenPingKey !== runKey) {
      lastTokenPingKey = runKey;
      state.lastTokenPingDate = dateStr;
      triggered.push('morningTokenCheck');
      jobs.push(runTokenCheckAndNotify(sendTelegram, { notifyTelegram: true }).then(() => {}).catch(() => {}));
    }
  }

  // Pre-Open Gap + Demand/Supply Zone Watchlist (09:10–09:14 IST, watch-only)
  if (flags.autoDemandSupply !== false && sendGapZoneWatchlist) {
    const gapTargetMins = 9 * 60 + 10;
    const runKey = `${dateStr}@09:10`;
    if (mins >= gapTargetMins && mins <= gapTargetMins + 4 && lastGapWatchlistKey !== runKey) {
      lastGapWatchlistKey = runKey;
      triggered.push('gapZoneWatchlist');
      jobs.push(sendGapZoneWatchlist().then(() => {}).catch(() => {}));
    }
  }

  // Opening Bell Market Brief (default 09:16 IST, 5-min window)
  if (flags.morningBrief) {
    const target = parseHhMmToMins(flags.morningBriefTime, 9 * 60 + 16);
    const runKey = `${dateStr}@${target.label}`;
    if (mins >= target.mins && mins <= target.mins + 4 && lastBriefKey !== runKey) {
      lastBriefKey = runKey;
      state.lastBriefDate = dateStr;
      triggered.push('morningBrief');
      jobs.push(sendOpeningBellBrief(sendTelegram).then(() => {}).catch(() => {}));
    }
  }

  if (jobs.length > 0) {
    await Promise.allSettled(jobs);
  }
  return triggered;
}

export function startMorningScheduler(
  getFlags: () => {
    preMarketBattlePlan: boolean;
    preMarketBattlePlanTime: string;
    morningTokenCheck: boolean;
    morningTokenCheckTime: string;
    morningBrief: boolean;
    morningBriefTime: string;
    autoDemandSupply?: boolean;
    telegramEnabled: boolean;
  },
  sendTelegram: (html: string) => Promise<{ ok: boolean; error?: string }>,
  sendBattlePlan?: () => Promise<{ ok: boolean; error?: string }>,
  sendGapZoneWatchlist?: () => Promise<{ ok: boolean; error?: string }>
) {
  if (schedulerStarted) return;
  schedulerStarted = true;

  // Run an initial silent token health check on boot so UI displays live Upstox token validity
  verifyUpstoxTokenHealth().catch(() => {});

  setInterval(() => {
    runDueMorningSchedules(getFlags(), sendTelegram, sendBattlePlan, sendGapZoneWatchlist).catch(() => {});
  }, 30000);
}
