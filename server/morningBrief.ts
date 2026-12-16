import type { MorningBriefStatus } from '../src/types/market.ts';
import { getSmartMoneySnapshot } from './dataService.ts';
import { getOptionChain } from './options.ts';
import { getMarketPulse } from './pulse.ts';
import { getUpstoxToken } from './upstox.ts';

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
  const token = getUpstoxToken();
  const checkedAt = new Date().toISOString();

  if (!token) {
    state.tokenValid = false;
    state.tokenCheckedAt = checkedAt;
    state.tokenError = 'UPSTOX_ACCESS_TOKEN is not set in Settings → Secrets.';
    return { configured: false, valid: false, error: state.tokenError, checkedAt };
  }

  try {
    // Lightweight authenticated Upstox v2 market-quote LTP probe (works for both standard & analytics tokens)
    const res = await fetch(
      'https://api.upstox.com/v2/market-quote/ltp?instrument_key=NSE_INDEX%7CNifty%2050',
      {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(8000),
      }
    );

    if (res.ok) {
      state.tokenValid = true;
      state.tokenCheckedAt = checkedAt;
      state.tokenError = null;
      return { configured: true, valid: true, error: null, checkedAt };
    }

    const errMsg =
      res.status === 401
        ? 'Upstox token expired or invalid (HTTP 401). Generate a new daily token and update UPSTOX_ACCESS_TOKEN.'
        : `Upstox token check returned HTTP ${res.status}.`;
    state.tokenValid = false;
    state.tokenCheckedAt = checkedAt;
    state.tokenError = errMsg;
    return { configured: true, valid: false, error: errMsg, checkedAt };
  } catch (err: any) {
    const errMsg = `Upstox health check failed: ${err?.message || 'network timeout'}`;
    state.tokenValid = false;
    state.tokenCheckedAt = checkedAt;
    state.tokenError = errMsg;
    return { configured: true, valid: false, error: errMsg, checkedAt };
  }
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
  const health = await verifyUpstoxTokenHealth();
  const { dateStr, timeLabel } = getIstParts();

  if (!options?.notifyTelegram) {
    return {
      tokenValid: health.valid,
      tokenError: health.error,
      telegramSent: false,
    };
  }

  const html = health.valid
    ? [
        `<b>✅ Vin's Market · 9:00 AM Upstox Check OK</b>`,
        `Your Upstox real-time feed is <b>active &amp; authenticated</b> for today's NSE session.`,
        `Live quotes, 15m ORB/VWAP scanner, and NIFTY/BANKNIFTY Option Chain are ready · ${timeLabel}`,
      ].join('\n')
    : [
        `<b>⚠️ Vin's Market · Upstox Token Expired</b>`,
        escapeHtml(health.error || 'Upstox access token needs refreshing before 9:15 AM IST.'),
        `Open AI Studio → <b>Settings → Secrets</b> → update <code>UPSTOX_ACCESS_TOKEN</code> for real-time feed &amp; Option Chain · ${timeLabel}`,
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

  const lines: string[] = [
    `<b>🔔 Vin's Market · Opening Bell Brief (${escapeHtml(dateStr)} · ${timeLabel})</b>`,
    '',
    `<b>Indices</b>`,
  ];

  if (nifty) lines.push(`• NIFTY 50: <b>${fmtNum(nifty.ltp)}</b> (${fmtSignedPct(nifty.pct)})`);
  if (bnf) lines.push(`• BANKNIFTY: <b>${fmtNum(bnf.ltp)}</b> (${fmtSignedPct(bnf.pct)})`);
  if (sensex) lines.push(`• SENSEX: <b>${fmtNum(sensex.ltp)}</b> (${fmtSignedPct(sensex.pct)})`);
  lines.push(
    `• Breadth: 🟢 ${sm.breadth.advances} Up / 🔴 ${sm.breadth.declines} Down (${sm.source === 'upstox' ? 'Upstox Live' : 'Yahoo'})`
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

export function startMorningScheduler(
  getFlags: () => { morningTokenCheck: boolean; morningBrief: boolean; telegramEnabled: boolean },
  sendTelegram: (html: string) => Promise<{ ok: boolean; error?: string }>
) {
  if (schedulerStarted) return;
  schedulerStarted = true;

  // Run an initial silent token health check on boot so UI displays live Upstox token validity
  verifyUpstoxTokenHealth().catch(() => {});

  setInterval(() => {
    const { dateStr, day, mins } = getIstParts();
    // Weekdays only (Mon=1 .. Fri=5)
    if (day === 0 || day === 6) return;

    const flags = getFlags();
    if (!flags.telegramEnabled) return;

    // 09:00 - 09:04 IST: Daily Upstox Token Expiry Check
    if (flags.morningTokenCheck && mins >= 540 && mins <= 544 && state.lastTokenPingDate !== dateStr) {
      state.lastTokenPingDate = dateStr;
      runTokenCheckAndNotify(sendTelegram, { notifyTelegram: true }).catch(() => {});
    }

    // 09:16 - 09:20 IST: Opening Bell Market Brief
    if (flags.morningBrief && mins >= 556 && mins <= 560 && state.lastBriefDate !== dateStr) {
      state.lastBriefDate = dateStr;
      sendOpeningBellBrief(sendTelegram).catch(() => {});
    }
  }, 30000);
}
