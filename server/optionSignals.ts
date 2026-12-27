import type {
  AlertSide,
  OptionBuildup,
  OptionChainResponse,
  OptionSignalItem,
  OptionSignalsResponse,
  OptionStrikeRow,
  OrbSignalItem,
} from '../src/types/market.ts';
import { getMarketStatus, getSmartMoneySnapshot } from './dataService.ts';
import { getOptionChain } from './options.ts';
import { getOrbBreakoutScan } from './orb.ts';
import { getFnoLotSizeMap, isUpstoxConfigured } from './upstox.ts';

const SIGNAL_CACHE_TTL_MS = 15_000;
let cachedSignals: { data: OptionSignalsResponse; ts: number } | null = null;

export const FALLBACK_FNO_LOTS: Record<string, number> = {
  NIFTY: 75,
  BANKNIFTY: 30,
  FINNIFTY: 65,
  MIDCPNIFTY: 120,
  SENSEX: 20,
  RELIANCE: 500,
  HDFCBANK: 550,
  ICICIBANK: 700,
  SBIN: 750,
  INFY: 400,
  TCS: 175,
  AXISBANK: 625,
  KOTAKBANK: 400,
  LT: 150,
  BHARTIARTL: 475,
  BAJFINANCE: 125,
  TATAMOTORS: 550,
  TATASTEEL: 5500,
  HAL: 150,
  BEL: 2850,
  ITC: 1600,
  MARUTI: 50,
  M_M: 200,
  'M&M': 200,
  SUNPHARMA: 350,
  HINDALCO: 1400,
  JSWSTEEL: 675,
  NTPC: 1500,
  POWERGRID: 1800,
  ONGC: 2250,
  ADANIENT: 300,
  ADANIPORTS: 475,
  TRENT: 100,
  DLF: 825,
  INDIGO: 150,
  TITAN: 175,
  ASIANPAINT: 250,
  HCLTECH: 350,
  WIPRO: 3000,
  TECHM: 600,
  COALINDIA: 1350,
  BPCL: 1800,
  BAJAJFINSV: 500,
  SHRIRAMFIN: 300,
  CHOLAFIN: 625,
  REC: 1000,
  RECLTD: 1000,
  PFC: 1300,
  ZOMATO: 2000,
  JIOFIN: 2350,
  SIEMENS: 125,
  ABB: 125,
  BHEL: 2625,
  BANKBARODA: 2925,
  PNB: 8000,
  CANBK: 6750,
};

const INDEX_STRIKE_STEPS: Record<string, number> = {
  NIFTY: 50,
  BANKNIFTY: 100,
  FINNIFTY: 50,
  MIDCPNIFTY: 25,
  SENSEX: 100,
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function roundOptionPrice(n: number): number {
  // NSE options tick size is ₹0.05
  return Math.max(0.5, Math.round(n * 20) / 20);
}

function inferStrikeStep(sym: string, spot: number): number {
  if (INDEX_STRIKE_STEPS[sym]) return INDEX_STRIKE_STEPS[sym];
  if (spot >= 10000) return 200;
  if (spot >= 4000) return 100;
  if (spot >= 2000) return 50;
  if (spot >= 1000) return 20;
  if (spot >= 500) return 10;
  if (spot >= 200) return 5;
  if (spot >= 100) return 2.5;
  return 1;
}

function nearestStrike(spot: number, step: number): number {
  return Math.round(spot / step) * step;
}

function nextWeeklyOrMonthlyExpiry(isIndex: boolean): string {
  const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
  if (isIndex) {
    // Next Thursday (or today if before 15:30)
    const day = istNow.getUTCDay(); // 0=Sun..4=Thu..6=Sat
    const mins = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
    let addDays = (4 - day + 7) % 7;
    if (addDays === 0 && mins > 15 * 60 + 30) addDays = 7;
    const exp = new Date(istNow.getTime() + addDays * 86400_000);
    return exp.toISOString().slice(0, 10);
  }
  // Monthly stock option expiry: last Thursday of current (or next) month
  const y = istNow.getUTCFullYear();
  const m = istNow.getUTCMonth();
  const lastDay = new Date(Date.UTC(y, m + 1, 0));
  const offset = (lastDay.getUTCDay() - 4 + 7) % 7;
  const lastThu = new Date(Date.UTC(y, m + 1, 0 - offset));
  if (lastThu.toISOString().slice(0, 10) < istNow.toISOString().slice(0, 10)) {
    const nextLastDay = new Date(Date.UTC(y, m + 2, 0));
    const nextOffset = (nextLastDay.getUTCDay() - 4 + 7) % 7;
    return new Date(Date.UTC(y, m + 2, 0 - nextOffset)).toISOString().slice(0, 10);
  }
  return lastThu.toISOString().slice(0, 10);
}

function estimateAtmPremium(spot: number, isIndex: boolean, dayRangePct: number): number {
  // Realistic near-expiry ATM premium estimate when live Upstox chain is unavailable
  const basePct = isIndex ? 0.0085 : 0.022;
  const volBoost = Math.min(0.015, Math.max(0, (dayRangePct - 1.2) * 0.004));
  return roundOptionPrice(Math.max(isIndex ? 45 : 4, spot * (basePct + volBoost)));
}

function pickBestStrikeRow(
  chain: OptionChainResponse,
  optionType: 'CE' | 'PE',
  action: AlertSide
): OptionStrikeRow | null {
  if (!chain.rows.length) return null;
  const atmIdx = Math.max(
    0,
    chain.rows.findIndex((r) => r.isAtm)
  );

  // For BUY options: prefer ATM or 1-step ITM (Delta ~0.48–0.62) with strong liquidity
  // For SELL options (credit/writing): prefer 1–2 steps OTM near heavy writing wall
  let candidateIndices: number[];
  if (action === 'BUY') {
    candidateIndices =
      optionType === 'CE'
        ? [atmIdx, Math.max(0, atmIdx - 1), Math.min(chain.rows.length - 1, atmIdx + 1)]
        : [atmIdx, Math.min(chain.rows.length - 1, atmIdx + 1), Math.max(0, atmIdx - 1)];
  } else {
    candidateIndices =
      optionType === 'CE'
        ? [Math.min(chain.rows.length - 1, atmIdx + 2), Math.min(chain.rows.length - 1, atmIdx + 1), atmIdx]
        : [Math.max(0, atmIdx - 2), Math.max(0, atmIdx - 1), atmIdx];
  }

  for (const idx of candidateIndices) {
    const row = chain.rows[idx];
    if (!row) continue;
    const leg = optionType === 'CE' ? row.call : row.put;
    if (leg.ltp > 0.5) return row;
  }
  return chain.rows[atmIdx] || null;
}

export function computeDaysToExpiry(expiryIso: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(expiryIso || '').trim());
  if (!m) return 5;
  const nowIst = new Date(Date.now() + 19800 * 1000);
  const todayUtcMs = Date.UTC(nowIst.getUTCFullYear(), nowIst.getUTCMonth(), nowIst.getUTCDate());
  const expUtcMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const calDays = Math.round((expUtcMs - todayUtcMs) / 86400000);
  if (calDays <= 0) {
    const minsLeft = Math.max(30, 15 * 60 + 30 - (nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes()));
    return Math.round(Math.max(0.2, minsLeft / 375) * 100) / 100;
  }
  return calDays;
}

export function buildLevelsAndEconomics(params: {
  action: AlertSide;
  entryPrice: number;
  lotSize: number;
  spot: number;
  isIndex: boolean;
  delta?: number | null;
  gamma?: number | null;
  theta?: number | null;
  expiry?: string;
  spotRangePct?: number;
}) {
  const { action, entryPrice, lotSize, spot, isIndex, expiry } = params;
  const dte = expiry ? computeDaysToExpiry(expiry) : isIndex ? 3 : 12;
  const absDelta = Math.max(0.22, Math.min(0.82, Math.abs(params.delta || (action === 'SELL' ? 0.3 : 0.52))));
  const absGamma = Math.max(0, Math.min(0.05, Math.abs(params.gamma || 0)));

  // Real intraday underlying volatility (clamped to realistic single-session bands)
  const rawRangePct = Number.isFinite(params.spotRangePct) && (params.spotRangePct || 0) > 0
    ? Number(params.spotRangePct)
    : isIndex
      ? 0.9
      : 2.0;
  const spotRiskPct = isIndex
    ? Math.max(0.0028, Math.min(0.0075, (rawRangePct / 100) * 0.42))
    : Math.max(0.0055, Math.min(0.016, (rawRangePct / 100) * 0.4));
  const spotRiskPts = spot * spotRiskPct;

  // Daily theta decay: prefer live Upstox Greek theta, otherwise approximate from time value / DTE
  const liveThetaAbs = params.theta != null && Number.isFinite(params.theta) && params.theta !== 0
    ? Math.abs(params.theta)
    : null;
  const estDailyTheta = liveThetaAbs ?? Math.min(entryPrice * 0.35, entryPrice / Math.max(1.5, dte * 1.6));
  const isExpiryDay = dte <= 0.9;
  const isShortDated = dte <= 3;

  // Expected intraday holding fraction (faster exits required as expiry approaches)
  const buyHoldFrac = isExpiryDay ? 0.25 : isShortDated ? 0.32 : 0.4;
  const sellHoldFrac = isExpiryDay ? 0.45 : isShortDated ? 0.5 : 0.55;
  const thetaDragBuy = Math.min(entryPrice * 0.14, estDailyTheta * buyHoldFrac);
  const thetaGainSell = Math.min(entryPrice * 0.25, estDailyTheta * sellHoldFrac);

  let stopLoss: number;
  let target1: number;
  let target2: number;
  let oneLotCapital: number;
  let timeStopMin: number | null = null;
  let levelMethod: string;

  if (action === 'BUY') {
    // Delta + Gamma maps spot invalidation move to option premium move; theta slightly adds bleed risk
    const gammaOffset = 0.5 * absGamma * spotRiskPts * spotRiskPts;
    const rawSlMove = absDelta * spotRiskPts - gammaOffset + thetaDragBuy * 0.35;
    const minSlPct = isExpiryDay ? 0.14 : 0.16;
    const maxSlPct = isExpiryDay ? 0.22 : isIndex ? 0.26 : 0.28;
    const slMove = Math.max(entryPrice * minSlPct, Math.min(entryPrice * maxSlPct, rawSlMove));

    // Underlying 1.5R / 2.5R mapped with favorable Gamma convexity, minus expected theta decay
    const spotT1 = spotRiskPts * 1.55;
    const spotT2 = spotRiskPts * 2.6;
    const rawT1Move = absDelta * spotT1 + 0.5 * absGamma * spotT1 * spotT1 - thetaDragBuy;
    const rawT2Move = absDelta * spotT2 + 0.5 * absGamma * spotT2 * spotT2 - thetaDragBuy * 1.55;

    const t1Move = Math.max(slMove * 1.35, Math.min(entryPrice * 0.9, rawT1Move));
    const t2Move = Math.max(slMove * 2.15, Math.min(entryPrice * 1.5, rawT2Move));

    stopLoss = roundOptionPrice(Math.max(0.5, entryPrice - slMove));
    target1 = roundOptionPrice(entryPrice + t1Move);
    target2 = roundOptionPrice(entryPrice + t2Move);
    oneLotCapital = Math.round(entryPrice * lotSize);
    timeStopMin = isExpiryDay ? 45 : isShortDated ? 90 : 180;
    levelMethod = liveThetaAbs != null
      ? `Delta+Theta (DTE ${dte < 1 ? '0d' : `${Math.round(dte)}d`})`
      : `Delta+DTE (${dte < 1 ? '0d' : `${Math.round(dte)}d`})`;
  } else {
    // Option SELL (writing): adverse gamma accelerates spike risk; theta contributes to target decay
    const gammaOffset = 0.5 * absGamma * spotRiskPts * spotRiskPts;
    const rawSlMove = absDelta * spotRiskPts + gammaOffset;
    const minSlPct = isExpiryDay ? 0.22 : 0.24;
    const maxSlPct = isExpiryDay ? 0.30 : 0.38;
    const slMove = Math.max(entryPrice * minSlPct, Math.min(entryPrice * maxSlPct, rawSlMove));

    const t1Decay = Math.max(entryPrice * 0.28, Math.min(entryPrice * 0.45, absDelta * spotRiskPts * 1.3 + thetaGainSell));
    const t2Decay = Math.max(t1Decay * 1.4, Math.min(entryPrice * 0.68, absDelta * spotRiskPts * 2.2 + thetaGainSell * 1.7));

    stopLoss = roundOptionPrice(entryPrice + slMove);
    target1 = roundOptionPrice(Math.max(0.5, entryPrice - t1Decay));
    target2 = roundOptionPrice(Math.max(0.5, entryPrice - t2Decay));
    // Approximate SPAN + Exposure margin for 1 lot option selling (~18% of contract value)
    oneLotCapital = Math.round(spot * lotSize * 0.18);
    timeStopMin = isExpiryDay ? 90 : null;
    levelMethod = liveThetaAbs != null
      ? `Writer Δ+Γ+Θ (DTE ${dte < 1 ? '0d' : `${Math.round(dte)}d`})`
      : `Writer Δ+DTE (${dte < 1 ? '0d' : `${Math.round(dte)}d`})`;
  }

  const riskPts = Math.abs(entryPrice - stopLoss);
  const t1Pts = Math.abs(target1 - entryPrice);
  const t2Pts = Math.abs(target2 - entryPrice);
  const rr = riskPts > 0 ? round2(t1Pts / riskPts) : 1.5;

  return {
    stopLoss,
    target1,
    target2,
    oneLotCapital,
    oneLotMaxRisk: Math.round(riskPts * lotSize),
    oneLotTarget1Profit: Math.round(t1Pts * lotSize),
    oneLotTarget2Profit: Math.round(t2Pts * lotSize),
    riskReward: `1 : ${rr.toFixed(1)}`,
    dte: dte < 1 ? 0 : Math.round(dte),
    theta: liveThetaAbs != null ? round2(params.theta!) : null,
    timeStopMin,
    levelMethod,
  };
}

export async function getOptionBuySellSignals(force = false): Promise<OptionSignalsResponse> {
  if (!force && cachedSignals && Date.now() - cachedSignals.ts < SIGNAL_CACHE_TTL_MS) {
    return cachedSignals.data;
  }

  const [sm, lotMap, orbScan] = await Promise.all([
    getSmartMoneySnapshot(),
    getFnoLotSizeMap().catch(() => new Map<string, number>()),
    getOrbBreakoutScan(false).catch(() => null),
  ]);

  const orbBySym = new Map<string, OrbSignalItem>();
  if (orbScan) {
    for (const s of orbScan.signals) {
      orbBySym.set(s.sym, s);
    }
  }

  const resolveLotSize = (sym: string): number => {
    return lotMap.get(sym) || FALLBACK_FNO_LOTS[sym] || 0;
  };

  const upstoxReady = isUpstoxConfigured();
  let liveChainActive = false;
  const signals: OptionSignalItem[] = [];
  const nowIso = new Date().toISOString();

  // 1. INDEX OPTIONS (NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, SENSEX)
  const indexTargets = sm.indices.filter((ix) =>
    ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'].includes(ix.symbol)
  );

  // Fetch live chains for NIFTY, BANKNIFTY, FINNIFTY, SENSEX in parallel if Upstox is active
  const indexChains = new Map<string, OptionChainResponse>();
  if (upstoxReady) {
    await Promise.all(
      indexTargets.slice(0, 4).map(async (ix) => {
        try {
          const chain = await getOptionChain(ix.symbol);
          indexChains.set(ix.symbol, chain);
          liveChainActive = true;
        } catch {
          // Fallback to spot-based signal below
        }
      })
    );
  }

  const breadthRatio = sm.breadth.total > 0 ? sm.breadth.advances / sm.breadth.total : 0.5;

  for (const ix of indexTargets) {
    if (!ix.ltp || ix.ltp <= 0) continue;
    const chain = indexChains.get(ix.symbol);
    const lotSize = chain?.lotSize || resolveLotSize(ix.symbol) || 50;
    const pcr = chain?.summary.pcrOi ?? null;
    const netPutWriting = chain ? chain.summary.totalPutOiChg - chain.summary.totalCallOiChg : 0;

    let bullScore = 0;
    const reasons: string[] = [];

    if (ix.pct >= 0.45) {
      bullScore += 2;
      reasons.push(`Spot strong ${ix.pct >= 0 ? '+' : ''}${ix.pct.toFixed(2)}%`);
    } else if (ix.pct >= 0.15) {
      bullScore += 1;
      reasons.push(`Spot up +${ix.pct.toFixed(2)}%`);
    } else if (ix.pct <= -0.45) {
      bullScore -= 2;
      reasons.push(`Spot weak ${ix.pct.toFixed(2)}%`);
    } else if (ix.pct <= -0.15) {
      bullScore -= 1;
      reasons.push(`Spot down ${ix.pct.toFixed(2)}%`);
    }

    if (pcr != null) {
      if (pcr >= 1.15) {
        bullScore += 2;
        reasons.push(`Bullish PCR ${pcr.toFixed(2)}`);
      } else if (pcr >= 1.02) {
        bullScore += 1;
        reasons.push(`Supportive PCR ${pcr.toFixed(2)}`);
      } else if (pcr <= 0.78) {
        bullScore -= 2;
        reasons.push(`Bearish PCR ${pcr.toFixed(2)}`);
      } else if (pcr <= 0.92) {
        bullScore -= 1;
        reasons.push(`Soft PCR ${pcr.toFixed(2)}`);
      }
    }

    if (netPutWriting > 150_000) {
      bullScore += 1;
      reasons.push(`Put writing leads (+${(netPutWriting / 100_000).toFixed(1)}L ΔOI)`);
    } else if (netPutWriting < -150_000) {
      bullScore -= 1;
      reasons.push(`Call writing leads (+${(Math.abs(netPutWriting) / 100_000).toFixed(1)}L ΔOI)`);
    }

    if (breadthRatio >= 0.62) {
      bullScore += 1;
      reasons.push(`Broad advance (${sm.breadth.advances}/${sm.breadth.total})`);
    } else if (breadthRatio <= 0.38) {
      bullScore -= 1;
      reasons.push(`Broad decline (${sm.breadth.declines}/${sm.breadth.total})`);
    }

    // Decide primary directional BUY CE / BUY PE signal (and secondary SELL option when pinned near Max Pain)
    const isBullish = bullScore >= 0;
    const isRangeBound = Math.abs(bullScore) <= 1 && Math.abs(ix.pct) < 0.35;

    let action: AlertSide = 'BUY';
    let optionType: 'CE' | 'PE' = isBullish ? 'CE' : 'PE';

    // When rangebound with clear OI wall, suggest SELL PE (bullish support write) or SELL CE (call resistance write)
    if (isRangeBound && chain && pcr != null) {
      action = 'SELL';
      optionType = pcr >= 1.0 ? 'PE' : 'CE';
      const wall = optionType === 'PE' ? chain.summary.maxPutOiStrike : chain.summary.maxCallOiStrike;
      reasons.push(
        `Rangebound near Max Pain ${chain.summary.maxPain ?? ix.ltp.toFixed(0)} · ${optionType} writing wall at ${wall ?? 'OTM'}`
      );
    } else if (!reasons.length) {
      reasons.push(isBullish ? 'Positive bias near ATM support' : 'Soft momentum below opening level');
    }

    let strike: number;
    let expiry: string;
    let entryPrice: number;
    let instrumentKey: string | undefined;
    let iv: number | null = null;
    let delta: number | null = 0.5;
    let gamma: number | null = null;
    let theta: number | null = null;
    let buildup: OptionBuildup = 'Neutral';
    let priceSource: 'upstox_live' | 'estimated' = 'estimated';
    const idxRangePct = ix.low > 0 ? ((ix.high - ix.low) / ix.low) * 100 : Math.abs(ix.pct);

    if (chain) {
      const picked = pickBestStrikeRow(chain, optionType, action);
      if (picked) {
        const leg = optionType === 'CE' ? picked.call : picked.put;
        strike = picked.strike;
        expiry = chain.expiry;
        entryPrice = leg.ltp > 0 ? leg.ltp : estimateAtmPremium(ix.ltp, true, Math.abs(ix.pct));
        instrumentKey = leg.instrumentKey || undefined;
        iv = leg.iv > 0 ? leg.iv : null;
        delta = leg.delta !== 0 ? Math.abs(leg.delta) : 0.5;
        gamma = leg.gamma !== 0 ? leg.gamma : null;
        theta = leg.theta !== 0 ? leg.theta : null;
        buildup = leg.buildup;
        priceSource = leg.ltp > 0 ? 'upstox_live' : 'estimated';
      } else {
        const step = inferStrikeStep(ix.symbol, ix.ltp);
        strike = nearestStrike(ix.ltp, step);
        expiry = chain.expiry;
        entryPrice = estimateAtmPremium(ix.ltp, true, idxRangePct || 1.0);
        delta = 0.52;
      }
    } else {
      const step = inferStrikeStep(ix.symbol, ix.ltp);
      const offsetSteps = action === 'SELL' ? (optionType === 'CE' ? 2 : -2) : 0;
      strike = nearestStrike(ix.ltp, step) + offsetSteps * step;
      expiry = nextWeeklyOrMonthlyExpiry(true);
      entryPrice = estimateAtmPremium(ix.ltp, true, idxRangePct || 1.0) * (action === 'SELL' ? 0.55 : 1);
      entryPrice = roundOptionPrice(entryPrice);
      delta = action === 'SELL' ? 0.3 : 0.52;
    }

    const econ = buildLevelsAndEconomics({
      action,
      entryPrice,
      lotSize,
      spot: ix.ltp,
      isIndex: true,
      delta,
      gamma,
      theta,
      expiry,
      spotRangePct: idxRangePct,
    });

    const absScore = Math.min(100, Math.max(45, 50 + Math.abs(bullScore) * 12));
    const conviction: 'HIGH' | 'MEDIUM' = absScore >= 72 ? 'HIGH' : 'MEDIUM';
    const decayTag = econ.timeStopMin ? ` · ${econ.timeStopMin}m time-stop` : '';

    signals.push({
      id: `idx:${ix.symbol}:${strike}:${optionType}:${action}`,
      sym: ix.symbol,
      name: ix.label,
      sector: 'Index Options',
      segment: 'INDEX',
      action,
      optionType,
      strike,
      expiry,
      contractLabel: `${ix.symbol} ${strike} ${optionType}`,
      instrumentKey,
      spot: ix.ltp,
      spotPct: ix.pct,
      fromOpen: ix.pct,
      entryPrice,
      stopLoss: econ.stopLoss,
      target1: econ.target1,
      target2: econ.target2,
      lotSize,
      oneLotCapital: econ.oneLotCapital,
      oneLotMaxRisk: econ.oneLotMaxRisk,
      oneLotTarget1Profit: econ.oneLotTarget1Profit,
      oneLotTarget2Profit: econ.oneLotTarget2Profit,
      riskReward: econ.riskReward,
      iv,
      delta,
      theta: econ.theta,
      dte: econ.dte,
      timeStopMin: econ.timeStopMin,
      levelMethod: econ.levelMethod,
      pcr,
      buildup,
      conviction,
      score: absScore,
      rationale: `${reasons.slice(0, 2).join(' · ')} · ${econ.levelMethod}${decayTag}`,
      priceSource,
      updatedAt: nowIso,
    });
  }

  // 2. STOCK OPTIONS (Top NSE F&O bullish & bearish movers + ORB/VWAP breakouts)
  const fnoStocks = sm.stocks.filter((st) => st.ltp > 0 && resolveLotSize(st.sym) > 0);

  const scoredStocks = fnoStocks
    .map((st) => {
      const orb = orbBySym.get(st.sym);
      const nearHigh = st.high > 0 && st.ltp >= st.high * 0.992;
      const nearLow = st.low > 0 && st.ltp <= st.low * 1.008;

      let score = 0;
      const reasons: string[] = [];

      if (st.pct >= 1.2) {
        score += 2;
        reasons.push(`Up +${st.pct.toFixed(2)}%`);
      } else if (st.pct <= -1.2) {
        score -= 2;
        reasons.push(`Down ${st.pct.toFixed(2)}%`);
      }

      if (st.fromOpen >= 0.8) {
        score += 1;
        reasons.push(`+${st.fromOpen.toFixed(2)}% from Open`);
      } else if (st.fromOpen <= -0.8) {
        score -= 1;
        reasons.push(`${st.fromOpen.toFixed(2)}% from Open`);
      }

      if (nearHigh && st.pct > 0.6) {
        score += 1;
        reasons.push('Near Day High');
      } else if (nearLow && st.pct < -0.6) {
        score -= 1;
        reasons.push('Near Day Low');
      }

      if (orb) {
        if (orb.side === 'BUY') {
          score += orb.highConviction ? 2 : 1;
          reasons.push(`${orb.signalLabel} (${orb.volSpike.toFixed(1)}x vol)`);
        } else {
          score -= orb.highConviction ? 2 : 1;
          reasons.push(`${orb.signalLabel} (${orb.volSpike.toFixed(1)}x vol)`);
        }
      }

      const absMagnitude = Math.abs(score) * 10 + Math.abs(st.pct) * 2.5 + Math.abs(st.fromOpen);
      return { st, score, absMagnitude, reasons, orb };
    })
    .filter((item) => Math.abs(item.score) >= 2 || Math.abs(item.st.pct) >= 1.5);

  const topBullStocks = scoredStocks
    .filter((x) => x.score > 0 || (x.score === 0 && x.st.pct > 0))
    .sort((a, b) => b.absMagnitude - a.absMagnitude)
    .slice(0, 6);

  const topBearStocks = scoredStocks
    .filter((x) => x.score < 0 || (x.score === 0 && x.st.pct < 0))
    .sort((a, b) => b.absMagnitude - a.absMagnitude)
    .slice(0, 6);

  const selectedStockCands = [...topBullStocks, ...topBearStocks];

  // Fetch live Upstox option chains for the top 6 stock option candidates when Upstox is active
  const stockChains = new Map<string, OptionChainResponse>();
  if (upstoxReady && selectedStockCands.length > 0) {
    const priority = [...selectedStockCands]
      .sort((a, b) => b.absMagnitude - a.absMagnitude)
      .slice(0, 6);
    await Promise.all(
      priority.map(async (c) => {
        try {
          const chain = await getOptionChain(c.st.sym);
          stockChains.set(c.st.sym, chain);
          liveChainActive = true;
        } catch {
          // Fallback to estimated option pricing below
        }
      })
    );
  }

  for (const cand of selectedStockCands) {
    const { st, score, reasons } = cand;
    const isBullish = score > 0 || (score === 0 && st.pct >= 0);
    const chain = stockChains.get(st.sym);
    const lotSize = chain?.lotSize || resolveLotSize(st.sym);
    if (!lotSize) continue;

    // Strong directional moves => BUY CE / BUY PE; moderate exhaustion near resistance/support with high IV => SELL option
    const action: AlertSide = 'BUY';
    const optionType: 'CE' | 'PE' = isBullish ? 'CE' : 'PE';
    const pcr = chain?.summary.pcrOi ?? null;

    let strike: number;
    let expiry: string;
    let entryPrice: number;
    let instrumentKey: string | undefined;
    let iv: number | null = null;
    let delta: number | null = null;
    let gammaVal: number | null = null;
    let thetaVal: number | null = null;
    let buildup: OptionBuildup = isBullish ? 'Long Buildup' : 'Short Buildup';
    let priceSource: 'upstox_live' | 'estimated' = 'estimated';

    if (chain) {
      const picked = pickBestStrikeRow(chain, optionType, action);
      if (picked) {
        const leg = optionType === 'CE' ? picked.call : picked.put;
        strike = picked.strike;
        expiry = chain.expiry;
        entryPrice = leg.ltp > 0 ? leg.ltp : estimateAtmPremium(st.ltp, false, Math.abs(st.pct));
        instrumentKey = leg.instrumentKey || undefined;
        iv = leg.iv > 0 ? leg.iv : null;
        delta = leg.delta !== 0 ? Math.abs(leg.delta) : 0.52;
        gammaVal = leg.gamma !== 0 ? leg.gamma : null;
        thetaVal = leg.theta !== 0 ? leg.theta : null;
        buildup = leg.buildup;
        priceSource = leg.ltp > 0 ? 'upstox_live' : 'estimated';
        if (pcr != null) reasons.push(`PCR ${pcr.toFixed(2)}`);
      } else {
        const step = inferStrikeStep(st.sym, st.ltp);
        strike = nearestStrike(st.ltp, step);
        expiry = chain.expiry;
        const rangePct = st.low > 0 ? ((st.high - st.low) / st.low) * 100 : Math.abs(st.pct);
        entryPrice = estimateAtmPremium(st.ltp, false, rangePct);
        delta = 0.52;
      }
    } else {
      const step = inferStrikeStep(st.sym, st.ltp);
      strike = nearestStrike(st.ltp, step);
      expiry = nextWeeklyOrMonthlyExpiry(false);
      const rangePct = st.low > 0 ? ((st.high - st.low) / st.low) * 100 : Math.abs(st.pct);
      entryPrice = estimateAtmPremium(st.ltp, false, rangePct);
      delta = 0.52;
    }

    const stockRangePct = st.low > 0 ? ((st.high - st.low) / st.low) * 100 : Math.abs(st.pct);
    const econ = buildLevelsAndEconomics({
      action,
      entryPrice,
      lotSize,
      spot: st.ltp,
      isIndex: false,
      delta,
      gamma: gammaVal,
      theta: thetaVal,
      expiry,
      spotRangePct: stockRangePct,
    });

    const convictionScore = Math.min(98, Math.max(55, Math.round(52 + Math.abs(score) * 8 + Math.abs(st.pct) * 3)));
    const conviction: 'HIGH' | 'MEDIUM' = convictionScore >= 76 ? 'HIGH' : 'MEDIUM';
    const decayTag = econ.timeStopMin ? ` · ${econ.timeStopMin}m time-stop` : '';

    signals.push({
      id: `stk:${st.sym}:${strike}:${optionType}:${action}`,
      sym: st.sym,
      name: st.name,
      sector: st.sector,
      segment: 'STOCK',
      action,
      optionType,
      strike,
      expiry,
      contractLabel: `${st.sym} ${strike} ${optionType}`,
      instrumentKey,
      spot: st.ltp,
      spotPct: st.pct,
      fromOpen: st.fromOpen,
      entryPrice,
      stopLoss: econ.stopLoss,
      target1: econ.target1,
      target2: econ.target2,
      lotSize,
      oneLotCapital: econ.oneLotCapital,
      oneLotMaxRisk: econ.oneLotMaxRisk,
      oneLotTarget1Profit: econ.oneLotTarget1Profit,
      oneLotTarget2Profit: econ.oneLotTarget2Profit,
      riskReward: econ.riskReward,
      iv,
      delta,
      theta: econ.theta,
      dte: econ.dte,
      timeStopMin: econ.timeStopMin,
      levelMethod: econ.levelMethod,
      pcr,
      buildup,
      conviction,
      score: convictionScore,
      rationale: `${reasons.slice(0, 2).join(' · ')} · ${econ.levelMethod}${decayTag}`,
      priceSource,
      updatedAt: nowIso,
    });
  }

  // Sort: Index options first (by conviction/score), then Stock options (by conviction/score)
  signals.sort((a, b) => {
    if (a.segment !== b.segment) return a.segment === 'INDEX' ? -1 : 1;
    return b.score - a.score;
  });

  const data: OptionSignalsResponse = {
    updatedAt: nowIso,
    marketStatus: getMarketStatus(),
    source: sm.source,
    liveChainActive,
    counts: {
      total: signals.length,
      index: signals.filter((s) => s.segment === 'INDEX').length,
      stock: signals.filter((s) => s.segment === 'STOCK').length,
      buy: signals.filter((s) => s.action === 'BUY').length,
      sell: signals.filter((s) => s.action === 'SELL').length,
    },
    signals,
  };

  cachedSignals = { data, ts: Date.now() };
  return data;
}
