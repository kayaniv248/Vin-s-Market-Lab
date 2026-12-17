import type {
  PreMarketBattlePlanResponse,
  PreMarketKeyLevel,
  PreMarketMoverItem,
  PreMarketPlaybookRule,
} from '../src/types/market.ts';
import { getSmartMoneySnapshot } from './dataService.ts';
import { getOptionChain } from './options.ts';
import { getMarketPulse } from './pulse.ts';
import { BROKER_DEFINITIONS } from './settings.ts';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getIstSessionContext(): {
  istTimeLabel: string;
  sessionPhase: PreMarketBattlePlanResponse['sessionPhase'];
  sessionLabel: string;
} {
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
  const day = ist.getUTCDay();
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const hhmm = ist.toISOString().slice(11, 16);
  const datePart = now.toLocaleDateString('en-IN', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    timeZone: 'Asia/Kolkata',
  });
  const istTimeLabel = `${datePart} · ${hhmm} IST`;

  if (day >= 1 && day <= 5) {
    if (mins >= 510 && mins < 555) {
      return {
        istTimeLabel,
        sessionPhase: 'PRE_OPEN',
        sessionLabel: 'Pre-Market & IEOP Window (08:30–09:15 IST)',
      };
    }
    if (mins >= 555 && mins < 585) {
      return {
        istTimeLabel,
        sessionPhase: 'OPENING_DRIVE',
        sessionLabel: 'Opening Bell Drive (09:15–09:45 IST)',
      };
    }
    if (mins >= 585 && mins <= 930) {
      return {
        istTimeLabel,
        sessionPhase: 'INTRADAY',
        sessionLabel: 'Live NSE Intraday Session',
      };
    }
  }

  return {
    istTimeLabel,
    sessionPhase: 'POST_MARKET',
    sessionLabel: 'Next-Session Pre-Market Prep',
  };
}

function classifyGap(gapPct: number | null): {
  classification: PreMarketBattlePlanResponse['gapVerdict']['classification'];
  label: string;
  guidance: string;
} {
  if (gapPct == null) {
    return {
      classification: 'FLAT',
      label: 'Awaiting GIFT Nifty Quote',
      guidance: 'Monitor GIFT Nifty vs Nifty Spot prior to 9:08 AM IEOP equilibrium match.',
    };
  }
  if (gapPct >= 0.6) {
    return {
      classification: 'GAP_UP_LARGE',
      label: 'Large Gap-Up Open',
      guidance: 'Wait 15 minutes for opening profit-booking to settle; buy only pullbacks holding above VWAP.',
    };
  }
  if (gapPct >= 0.2) {
    return {
      classification: 'GAP_UP',
      label: 'Constructive Gap-Up',
      guidance: 'Look for 15m Opening Range Breakout (ORB) continuation in leading sectors if breadth holds >55%.',
    };
  }
  if (gapPct <= -0.6) {
    return {
      classification: 'GAP_DOWN_LARGE',
      label: 'Sharp Gap-Down Open',
      guidance: 'Avoid catching falling knives in the first 15m; watch whether Nifty reclaims Put Support or breaks ORB Low.',
    };
  }
  if (gapPct <= -0.2) {
    return {
      classification: 'GAP_DOWN',
      label: 'Mild Gap-Down Open',
      guidance: 'Track initial reaction near Put OI Support; look for short-covering reversal if DIIs/VWAP hold.',
    };
  }
  return {
    classification: 'FLAT',
    label: 'Flat / Neutral Open',
    guidance: 'Ideal environment for pure 15m ORB + VWAP trend trades in sectors outperforming Nifty.',
  };
}

function classifyInstitutionalStance(
  fiiCash: number | null,
  diiCash: number | null,
  fiiIdxFut: number | null,
): {
  verdict: PreMarketBattlePlanResponse['institutionalStance']['verdict'];
  label: string;
  note: string;
} {
  if (fiiCash == null || diiCash == null) {
    return {
      verdict: 'MIXED',
      label: 'Institutional Flow Updating',
      note: 'Wait for daily NSE FII/DII cash and index futures print after market close.',
    };
  }

  const net = fiiCash + diiCash;
  const futLong = fiiIdxFut != null && fiiIdxFut > 300;
  const futShort = fiiIdxFut != null && fiiIdxFut < -500;

  if (fiiCash > 0 && diiCash > 0) {
    return {
      verdict: 'ACCUMULATION',
      label: futLong ? 'Strong Buying + Index Fut Longs' : 'Joint FII & DII Buying',
      note: 'Both foreign and domestic desks are net buyers — dip-buying setups carry high odds.',
    };
  }
  if (fiiCash < 0 && diiCash >= Math.abs(fiiCash) * 0.85) {
    return {
      verdict: 'DII_ABSORBING',
      label: futShort ? 'DII Support vs FII Index Shorts' : 'DIIs Absorbing FII Supply',
      note: 'Domestic inflows are cushioning foreign selling; expect range-bound or sector-rotation action.',
    };
  }
  if (net < -500 || (fiiCash < -1500 && futShort)) {
    return {
      verdict: 'DISTRIBUTION',
      label: futShort ? 'FII Selling + Index Fut Shorts' : 'Net Institutional Supply',
      note: 'Institutional supply dominates — respect intraday resistance walls and keep stops tight.',
    };
  }
  return {
    verdict: 'MIXED',
    label: 'Balanced / Stock-Specific Flows',
    note: 'Neither side dominates — focus strictly on top 2–3 relative strength sectors.',
  };
}

export async function getPreMarketBattlePlan(force = false): Promise<PreMarketBattlePlanResponse> {
  const [pulse, sm, niftyOc, bnfOc] = await Promise.all([
    getMarketPulse(force),
    getSmartMoneySnapshot(),
    getOptionChain('NIFTY').catch(() => null),
    getOptionChain('BANKNIFTY').catch(() => null),
  ]);

  const { istTimeLabel, sessionPhase, sessionLabel } = getIstSessionContext();
  const feedSource = sm.source;
  const feedName = BROKER_DEFINITIONS[feedSource]?.name || feedSource;

  const niftyIdx = sm.indices.find((i) => i.symbol === 'NIFTY');
  const bnfIdx = sm.indices.find((i) => i.symbol === 'BANKNIFTY');

  const gapMeta = classifyGap(pulse.giftNifty.impliedGapPct ?? pulse.giftNifty.pct);

  const vixVal = pulse.indiaVix.value;
  const sizingLabel =
    vixVal == null
      ? 'Standard 1-Lot Sizing'
      : vixVal < 13
        ? 'Full Standard Size (Low Vol)'
        : vixVal <= 17
          ? 'Normal 1-Lot Risk (0.75%–1%)'
          : vixVal <= 21
            ? 'Reduce Size by 25–30%'
            : 'Half Size Only · Widen Stops';

  const latestFii = pulse.fiiDii.latest;
  const inst = classifyInstitutionalStance(
    latestFii?.fiiCash ?? null,
    latestFii?.diiCash ?? null,
    latestFii?.fiiIdxFut ?? null,
  );

  // Key opening levels for NIFTY & BANKNIFTY
  const niftySpot = niftyIdx?.ltp ?? niftyOc?.spot ?? null;
  const niftyImpliedOpen =
    pulse.giftNifty.price != null
      ? round2(pulse.giftNifty.price)
      : niftySpot != null && pulse.giftNifty.impliedGapPts != null
        ? round2(niftySpot + pulse.giftNifty.impliedGapPts)
        : niftySpot;

  const bnfSpot = bnfIdx?.ltp ?? bnfOc?.spot ?? null;
  const gapRatio = pulse.giftNifty.impliedGapPct != null ? pulse.giftNifty.impliedGapPct / 100 : null;
  const bnfImpliedOpen =
    bnfSpot != null && gapRatio != null ? round2(bnfSpot * (1 + gapRatio)) : bnfSpot;

  const keyLevels: PreMarketKeyLevel[] = [
    {
      sym: 'NIFTY',
      spot: niftySpot,
      prevClose: niftyIdx?.prev ?? null,
      impliedOpen: niftyImpliedOpen,
      expiry: niftyOc?.expiry ?? null,
      pcrOi: niftyOc?.summary?.pcrOi ?? null,
      bias: niftyOc?.summary?.bias || 'NEUTRAL',
      support: niftyOc?.summary?.maxPutOiStrike ?? null,
      resistance: niftyOc?.summary?.maxCallOiStrike ?? null,
      maxPain: niftyOc?.summary?.maxPain ?? null,
    },
    {
      sym: 'BANKNIFTY',
      spot: bnfSpot,
      prevClose: bnfIdx?.prev ?? null,
      impliedOpen: bnfImpliedOpen,
      expiry: bnfOc?.expiry ?? null,
      pcrOi: bnfOc?.summary?.pcrOi ?? null,
      bias: bnfOc?.summary?.bias || 'NEUTRAL',
      support: bnfOc?.summary?.maxPutOiStrike ?? null,
      resistance: bnfOc?.summary?.maxCallOiStrike ?? null,
      maxPain: bnfOc?.summary?.maxPain ?? null,
    },
  ];

  // Compute open gap % and combine with total move for pre-open / overnight movers watchlist
  const movers: PreMarketMoverItem[] = sm.stocks.map((s) => {
    const gapPct = s.prev > 0 && s.open > 0 ? round2(((s.open - s.prev) / s.prev) * 100) : s.pct;
    return {
      sym: s.sym,
      name: s.name,
      sector: s.sector,
      ltp: s.ltp,
      open: s.open,
      prev: s.prev,
      gapPct,
      pct: s.pct,
      volume: s.volume,
    };
  });

  const gapUps = [...movers]
    .filter((m) => m.gapPct > 0 || m.pct > 0)
    .sort((a, b) => (b.gapPct * 0.55 + b.pct * 0.45) - (a.gapPct * 0.55 + a.pct * 0.45))
    .slice(0, 6);

  const gapDowns = [...movers]
    .filter((m) => m.gapPct < 0 || m.pct < 0)
    .sort((a, b) => (a.gapPct * 0.55 + a.pct * 0.45) - (b.gapPct * 0.55 + b.pct * 0.45))
    .slice(0, 6);

  const sortedSectors = [...sm.groups].sort((a, b) => b.avgPct - a.avgPct);
  const leadSectors = sortedSectors.slice(0, 3).map((g) => ({
    name: g.name,
    avgPct: g.avgPct,
    leader: g.leader,
  }));
  const lagSectors = [...sortedSectors]
    .reverse()
    .slice(0, 3)
    .map((g) => ({
      name: g.name,
      avgPct: g.avgPct,
      laggard: g.laggard,
    }));

  const niftyLvl = keyLevels[0];
  const playbook: PreMarketPlaybookRule[] = [
    {
      id: 'gap',
      title: '09:15 Opening Gap Play',
      action: gapMeta.guidance,
      tone:
        gapMeta.classification === 'GAP_UP' || gapMeta.classification === 'GAP_UP_LARGE'
          ? 'bullish'
          : gapMeta.classification === 'GAP_DOWN' || gapMeta.classification === 'GAP_DOWN_LARGE'
            ? 'bearish'
            : 'neutral',
    },
    {
      id: 'sectors',
      title: 'Sector Focus List',
      action:
        leadSectors.length > 0
          ? `Prioritize longs in ${leadSectors.map((s) => s.name).join(', ')}; watch ${lagSectors.map((s) => s.name).join(', ')} for relative weakness.`
          : 'Focus on top 2 sectors leading VWAP after 9:30 AM IST.',
      tone: 'neutral',
    },
    {
      id: 'levels',
      title: 'NIFTY Key OI Walls',
      action:
        niftyLvl.support != null && niftyLvl.resistance != null
          ? `Support at ${niftyLvl.support.toLocaleString('en-IN')} PE wall · Resistance at ${niftyLvl.resistance.toLocaleString('en-IN')} CE wall (PCR ${niftyLvl.pcrOi?.toFixed(2) ?? '—'} · Max Pain ${niftyLvl.maxPain?.toLocaleString('en-IN') ?? '—'}).`
          : `Watch NIFTY Spot ${niftySpot ? niftySpot.toLocaleString('en-IN') : 'open'} vs 15m ORB High/Low for directional confirmation.`,
      tone:
        niftyLvl.bias.includes('BULL')
          ? 'bullish'
          : niftyLvl.bias.includes('BEAR')
            ? 'bearish'
            : 'neutral',
    },
    {
      id: 'sizing',
      title: `VIX & Flow Risk Sizing (${sizingLabel})`,
      action: `${pulse.regime.sizingTip} ${inst.note}`,
      tone:
        pulse.indiaVix.zone === 'FEAR' || pulse.indiaVix.zone === 'ELEVATED'
          ? 'caution'
          : pulse.regime.verdict === 'RISK_ON'
            ? 'bullish'
            : 'neutral',
    },
  ];

  return {
    updatedAt: new Date().toISOString(),
    istTimeLabel,
    sessionPhase,
    sessionLabel,
    feedSource,
    feedName,
    gapVerdict: {
      classification: gapMeta.classification,
      label: gapMeta.label,
      impliedGapPts: pulse.giftNifty.impliedGapPts,
      impliedGapPct: pulse.giftNifty.impliedGapPct,
      giftPrice: pulse.giftNifty.price,
      niftySpot,
      guidance: gapMeta.guidance,
    },
    vixRegime: {
      value: pulse.indiaVix.value,
      pct: pulse.indiaVix.pct,
      zone: pulse.indiaVix.zone,
      sizingLabel,
      guidance: pulse.indiaVix.guidance,
    },
    institutionalStance: {
      updatedLabel: pulse.fiiDii.updatedLabel,
      verdict: inst.verdict,
      label: inst.label,
      fiiCash: latestFii?.fiiCash ?? null,
      diiCash: latestFii?.diiCash ?? null,
      netCash: latestFii?.netCash ?? null,
      fiiIdxFut: latestFii?.fiiIdxFut ?? null,
      fiiIdxOpt: latestFii?.fiiIdxOpt ?? null,
      fiiStkFut: latestFii?.fiiStkFut ?? null,
      fiveDayNetCash: pulse.fiiDii.fiveDayNetCash,
      note: inst.note,
    },
    keyLevels,
    gapUps,
    gapDowns,
    leadSectors,
    lagSectors,
    catalysts: pulse.news.slice(0, 6),
    playbook,
  };
}

export function buildPreMarketTelegramHtml(plan: PreMarketBattlePlanResponse): string {
  const fmtSigned = (v: number | null, suffix = '') =>
    v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}${suffix}`;

  const nifty = plan.keyLevels[0];
  const lines: string[] = [
    `<b>⚔️ Vin's Market · 8:55 AM Pre-Market Battle Plan</b>`,
    `<i>${escapeHtml(plan.istTimeLabel)} · ${escapeHtml(plan.sessionLabel)}</i>`,
    '',
    `<b>1. GIFT Nifty &amp; Implied Open</b>`,
    `• ${escapeHtml(plan.gapVerdict.label)}: GIFT <b>${plan.gapVerdict.giftPrice != null ? plan.gapVerdict.giftPrice.toLocaleString('en-IN') : '—'}</b> (${plan.gapVerdict.impliedGapPts != null ? `${plan.gapVerdict.impliedGapPts >= 0 ? '+' : ''}${Math.round(plan.gapVerdict.impliedGapPts)} pts` : '—'} / ${fmtSigned(plan.gapVerdict.impliedGapPct, '%')})`,
    '',
    `<b>2. Volatility &amp; Institutional Flow</b>`,
    `• India VIX: <b>${plan.vixRegime.value != null ? plan.vixRegime.value.toFixed(2) : '—'}</b> (${plan.vixRegime.zone}) → ${escapeHtml(plan.vixRegime.sizingLabel)}`,
    `• FII/DII: <b>${escapeHtml(plan.institutionalStance.label)}</b> · FII ${plan.institutionalStance.fiiCash != null ? `₹${Math.round(plan.institutionalStance.fiiCash).toLocaleString('en-IN')}Cr` : '—'} · DII ${plan.institutionalStance.diiCash != null ? `₹${Math.round(plan.institutionalStance.diiCash).toLocaleString('en-IN')}Cr` : '—'}`,
  ];

  if (nifty) {
    lines.push(
      '',
      `<b>3. NIFTY Opening Levels</b>`,
      `• Support <b>${nifty.support ?? '—'}</b> · Max Pain <b>${nifty.maxPain ?? '—'}</b> · Resistance <b>${nifty.resistance ?? '—'}</b> (PCR ${nifty.pcrOi?.toFixed(2) ?? '—'})`
    );
  }

  if (plan.gapUps.length > 0) {
    lines.push(
      '',
      `<b>4. Top Bullish Watchlist</b>`,
      ...plan.gapUps.slice(0, 3).map(
        (m) => `🟢 <b>${escapeHtml(m.sym)}</b> ₹${m.ltp.toLocaleString('en-IN')} (Gap ${fmtSigned(m.gapPct, '%')})`
      )
    );
  }

  if (plan.gapDowns.length > 0) {
    lines.push(
      '',
      `<b>5. Top Bearish Watchlist</b>`,
      ...plan.gapDowns.slice(0, 3).map(
        (m) => `🔴 <b>${escapeHtml(m.sym)}</b> ₹${m.ltp.toLocaleString('en-IN')} (Gap ${fmtSigned(m.gapPct, '%')})`
      )
    );
  }

  lines.push(
    '',
    `<b>Game Plan</b>: ${escapeHtml(plan.gapVerdict.guidance)}`
  );

  return lines.join('\n');
}
