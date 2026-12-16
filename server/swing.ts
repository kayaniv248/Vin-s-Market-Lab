import type {
  Candle,
  StockSwingResponse,
  StrategyLeaderboardRow,
  SwingLabSummary,
  SwingRadarItem,
  SwingSetupState,
  SwingTrade,
} from '../src/types/market.ts';
import { calcAtr, calcEma, calcRsi } from './smc.ts';
import { CORE_MAP } from './universe.ts';

export const DELIVERY_COST = 0.0025; // 0.25% round-trip NSE delivery (STT + brokerage + stamp + slippage)

export const CANDIDATE_RULES = [
  'Universe: NSE Nifty 500 & liquid F&O stocks, delivery (CNC), longs only',
  'Market filter: buy only while Nifty 50 closes above its 200-day simple moving average',
  'Stock trend: close > 200 SMA, 50 SMA > 200 SMA, and 20 EMA > 50 SMA',
  'Setup: within 8% of the 52-week high, with the last 10-day range under 3.6 × ATR (volatility contraction)',
  'Trigger: close above the 10-day high on volume ≥ 1.3 × 50-day average; enter next trading day open',
  'Stop: under the 10-day low (−0.3 ATR); target 3 × risk; maximum holding period of 40 trading days',
  'Portfolio sizing: up to 10 equal-weight positions (10% each), prioritized by 63-day relative strength vs Nifty',
];

export const EXIT_MODES: { id: string; name: string }[] = [
  { id: 'rr3_40', name: '3R or 40 days' },
  { id: 'rr2_20', name: '2R or 20 days' },
  { id: 'trail3', name: '3-ATR trailing stop' },
  { id: 'ema20', name: 'Close under 20 EMA' },
  { id: 'time10', name: '10 trading days' },
];

export const STRATEGY_NAMES = [
  'VCP tightening break',
  '20-day breakout',
  '55-day breakout',
  '52-week high + volume',
  '20-EMA pullback',
  '50-SMA pullback',
  'RSI-2 oversold dip',
  '3-down days reversal',
] as const;

export type StrategyName = (typeof STRATEGY_NAMES)[number];

function r2(x: number): number {
  return Math.round(x * 100) / 100;
}

function rollingMean(arr: number[], window: number): (number | null)[] {
  const out: (number | null)[] = new Array(arr.length).fill(null);
  let sum = 0;
  for (let i = 0; i < arr.length; i++) {
    sum += arr[i];
    if (i >= window) sum -= arr[i - window];
    if (i >= window - 1) out[i] = sum / window;
  }
  return out;
}

function rollingMaxPrior(arr: number[], window: number): (number | null)[] {
  const out: (number | null)[] = new Array(arr.length).fill(null);
  for (let i = window; i < arr.length; i++) {
    let m = -Infinity;
    for (let j = i - window; j < i; j++) {
      if (arr[j] > m) m = arr[j];
    }
    out[i] = m;
  }
  return out;
}

function rollingMinInclusive(arr: number[], window: number): (number | null)[] {
  const out: (number | null)[] = new Array(arr.length).fill(null);
  for (let i = window - 1; i < arr.length; i++) {
    let m = Infinity;
    for (let j = i - window + 1; j <= i; j++) {
      if (arr[j] < m) m = arr[j];
    }
    out[i] = m;
  }
  return out;
}

function rollingMaxInclusive(arr: number[], window: number): (number | null)[] {
  const out: (number | null)[] = new Array(arr.length).fill(null);
  for (let i = window - 1; i < arr.length; i++) {
    let m = -Infinity;
    for (let j = i - window + 1; j <= i; j++) {
      if (arr[j] > m) m = arr[j];
    }
    out[i] = m;
  }
  return out;
}

function istDate(unixSec: number): string {
  return new Date((unixSec + 19800) * 1000).toISOString().slice(0, 10);
}

export interface NiftyTable {
  byDate: Map<string, { close: number; sma200: number | null; roc63: number | null; mktUp: boolean }>;
  dates: string[];
  latestClose: number | null;
  latestSma200: number | null;
  latestMktUp: boolean;
}

export function buildNiftyTable(candles: Candle[]): NiftyTable {
  const closes = candles.map((c) => c.close);
  const sma200 = rollingMean(closes, 200);
  const byDate = new Map<string, { close: number; sma200: number | null; roc63: number | null; mktUp: boolean }>();
  const dates: string[] = [];

  for (let i = 0; i < candles.length; i++) {
    const d = istDate(candles[i].time);
    const roc63 = i >= 63 && closes[i - 63] > 0 ? ((closes[i] / closes[i - 63]) - 1) * 100 : null;
    const s200 = sma200[i];
    const mktUp = s200 !== null ? closes[i] > s200 : true;
    byDate.set(d, { close: closes[i], sma200: s200, roc63, mktUp });
    dates.push(d);
  }
  const last = candles.length ? byDate.get(dates[dates.length - 1]) : undefined;
  return {
    byDate,
    dates,
    latestClose: last ? r2(last.close) : null,
    latestSma200: last?.sma200 ? r2(last.sma200) : null,
    latestMktUp: last ? last.mktUp : true,
  };
}

interface Features {
  n: number;
  dates: string[];
  times: number[];
  o: number[];
  h: number[];
  l: number[];
  c: number[];
  v: number[];
  atr: number[];
  ema20: number[];
  sma50: (number | null)[];
  sma200: (number | null)[];
  vavg: (number | null)[];
  rsi2: (number | null)[];
  hh10Prior: (number | null)[];
  hh10Inc: (number | null)[];
  ll10Inc: (number | null)[];
  hh20Prior: (number | null)[];
  hh55Prior: (number | null)[];
  hh252Prior: (number | null)[];
  hh252Inc: (number | null)[];
  uptrend: boolean[];
  mktUp: boolean[];
  rs63: (number | null)[];
}

function buildFeatures(candles: Candle[], nifty: NiftyTable): Features {
  const n = candles.length;
  const dates = candles.map((x) => istDate(x.time));
  const times = candles.map((x) => x.time);
  const o = candles.map((x) => x.open);
  const h = candles.map((x) => x.high);
  const l = candles.map((x) => x.low);
  const c = candles.map((x) => x.close);
  const v = candles.map((x) => x.volume);

  const atr = calcAtr(candles, 14);
  const ema20 = calcEma(c, 20);
  const sma50 = rollingMean(c, 50);
  const sma200 = rollingMean(c, 200);
  const vavg = rollingMean(v, 50);
  const rsi2 = calcRsi(c, 2);
  const hh10Prior = rollingMaxPrior(h, 10);
  const hh10Inc = rollingMaxInclusive(h, 10);
  const ll10Inc = rollingMinInclusive(l, 10);
  const hh20Prior = rollingMaxPrior(h, 20);
  const hh55Prior = rollingMaxPrior(h, 55);
  const hh252Prior = rollingMaxPrior(h, 252);
  const hh252Inc = rollingMaxInclusive(h, 252);

  const uptrend: boolean[] = new Array(n).fill(false);
  const mktUp: boolean[] = new Array(n).fill(true);
  const rs63: (number | null)[] = new Array(n).fill(null);

  let lastNiftyUp = true;
  let lastNiftyRoc: number | null = null;

  for (let i = 0; i < n; i++) {
    const s50 = sma50[i];
    const s200 = sma200[i];
    uptrend[i] = s50 !== null && s200 !== null && c[i] > s200 && s50 > s200 && ema20[i] > s50;

    const nx = nifty.byDate.get(dates[i]);
    if (nx) {
      lastNiftyUp = nx.mktUp;
      lastNiftyRoc = nx.roc63;
    }
    mktUp[i] = lastNiftyUp;

    if (i >= 63 && c[i - 63] > 0 && lastNiftyRoc !== null) {
      const stockRoc = ((c[i] / c[i - 63]) - 1) * 100;
      rs63[i] = stockRoc - lastNiftyRoc;
    }
  }

  return {
    n, dates, times, o, h, l, c, v, atr, ema20, sma50, sma200, vavg, rsi2,
    hh10Prior, hh10Inc, ll10Inc, hh20Prior, hh55Prior, hh252Prior, hh252Inc,
    uptrend, mktUp, rs63,
  };
}

function evalStrategy(f: Features, strat: StrategyName): { sig: boolean[]; stop: number[] } {
  const sig = new Array(f.n).fill(false);
  const stop = new Array(f.n).fill(NaN);

  for (let i = 220; i < f.n; i++) {
    const a = f.atr[i];
    if (!a || a <= 0) continue;

    if (strat === 'VCP tightening break') {
      const hh10p = f.hh10Prior[i];
      const ll10 = f.ll10Inc[i];
      const hh252 = f.hh252Inc[i];
      const va = f.vavg[i];
      if (hh10p !== null && ll10 !== null && hh252 !== null && va !== null && i >= 10) {
        // Prior 10-day range (excluding breakout bar)
        let prevHi = -Infinity;
        let prevLo = Infinity;
        for (let k = i - 10; k < i; k++) {
          if (f.h[k] > prevHi) prevHi = f.h[k];
          if (f.l[k] < prevLo) prevLo = f.l[k];
        }
        const tight = (prevHi - prevLo) < 3.6 * a;
        const nearHigh = f.c[i] >= 0.92 * hh252;
        const breakout = f.c[i] > hh10p && f.v[i] >= 1.3 * va;
        if (f.uptrend[i] && tight && nearHigh && breakout) {
          sig[i] = true;
          stop[i] = prevLo - 0.3 * a;
        }
      }
    } else if (strat === '20-day breakout') {
      if (f.hh20Prior[i] !== null && f.c[i] > f.hh20Prior[i]! && f.uptrend[i]) {
        sig[i] = true;
        stop[i] = f.c[i] - 2 * a;
      }
    } else if (strat === '55-day breakout') {
      if (f.hh55Prior[i] !== null && f.c[i] > f.hh55Prior[i]! && f.uptrend[i]) {
        sig[i] = true;
        stop[i] = f.c[i] - 2.5 * a;
      }
    } else if (strat === '52-week high + volume') {
      if (f.hh252Prior[i] !== null && f.vavg[i] !== null && f.c[i] > f.hh252Prior[i]! && f.v[i] > 1.5 * f.vavg[i]!) {
        sig[i] = true;
        stop[i] = f.c[i] - 2.5 * a;
      }
    } else if (strat === '20-EMA pullback') {
      const touch = f.l[i] <= f.ema20[i] && f.c[i] > f.ema20[i] && f.c[i] > f.o[i];
      if (touch && f.uptrend[i]) {
        sig[i] = true;
        stop[i] = Math.min(f.l[i], f.l[i - 1]) - 0.5 * a;
      }
    } else if (strat === '50-SMA pullback') {
      const s50 = f.sma50[i];
      const s200 = f.sma200[i];
      if (s50 !== null && s200 !== null && f.c[i] > s200 && s50 > s200 && f.l[i] <= s50 * 1.01 && f.c[i] > s50 && f.c[i] > f.o[i]) {
        sig[i] = true;
        stop[i] = f.l[i] - 0.5 * a;
      }
    } else if (strat === 'RSI-2 oversold dip') {
      if (f.rsi2[i] !== null && f.rsi2[i]! < 10 && f.sma200[i] !== null && f.c[i] > f.sma200[i]!) {
        sig[i] = true;
        stop[i] = f.c[i] - 2.5 * a;
      }
    } else if (strat === '3-down days reversal') {
      const d3 = f.c[i] < f.c[i - 1] && f.c[i - 1] < f.c[i - 2] && f.c[i - 2] < f.c[i - 3];
      if (d3 && f.uptrend[i]) {
        sig[i] = true;
        stop[i] = f.c[i] - 2.5 * a;
      }
    }
  }
  return { sig, stop };
}

function followTrade(f: Features, entryIdx: number, initStop: number, exitMode: string): { exitIdx: number; exitPx: number; isLive: boolean } {
  const e = f.o[entryIdx];
  const risk = e - initStop;
  const maxDaysMap: Record<string, number> = { rr3_40: 40, rr2_20: 20, trail3: 120, ema20: 120, time10: 10 };
  const maxDays = maxDaysMap[exitMode] || 40;
  const target = exitMode === 'rr3_40' ? e + 3 * risk : exitMode === 'rr2_20' ? e + 2 * risk : null;

  let curStop = initStop;
  let highSince = f.h[entryIdx];

  const endIdx = Math.min(f.n - 1, entryIdx + maxDays - 1);
  for (let j = entryIdx; j <= endIdx; j++) {
    // Check stop hit (gap down opens below stop, or intraday low breaches stop)
    if (f.o[j] <= curStop) return { exitIdx: j, exitPx: f.o[j], isLive: false };
    if (f.l[j] <= curStop) return { exitIdx: j, exitPx: curStop, isLive: false };

    // Target hit
    if (target !== null) {
      if (f.o[j] >= target) return { exitIdx: j, exitPx: f.o[j], isLive: false };
      if (f.h[j] >= target) return { exitIdx: j, exitPx: target, isLive: false };
    }

    // Trailing / EMA exits checked on close
    if (exitMode === 'trail3') {
      highSince = Math.max(highSince, f.h[j]);
      curStop = Math.max(curStop, highSince - 3 * f.atr[j]);
    } else if (exitMode === 'ema20' && j > entryIdx && f.c[j] < f.ema20[j]) {
      return { exitIdx: j, exitPx: f.c[j], isLive: false };
    }
  }

  const isLive = endIdx === f.n - 1 && (endIdx - entryIdx + 1) < maxDays;
  return { exitIdx: endIdx, exitPx: f.c[endIdx], isLive };
}

function computeVcpSetupState(f: Features): SwingSetupState {
  const i = f.n - 1;
  const hh10 = f.hh10Inc[i] ?? f.h[i];
  const ll10 = f.ll10Inc[i] ?? f.l[i];
  const hh252 = f.hh252Inc[i] ?? f.h[i];
  const a = f.atr[i] || 1;
  const c = f.c[i];
  const tight = (hh10 - ll10) < 3.6 * a;
  const nearHigh = hh252 > 0 ? c >= 0.92 * hh252 : false;
  const trend = f.uptrend[i];

  const base: SwingSetupState = {
    state: 'NONE',
    close: r2(c),
    atrPct: r2((a / c) * 100),
    rs63: f.rs63[i] !== null ? Math.round(f.rs63[i]! * 10) / 10 : null,
    fromHigh: hh252 > 0 ? Math.round(((c / hh252) - 1) * 1000) / 10 : null,
    trend,
    tight,
    nearHigh,
    mktUp: f.mktUp[i],
  };

  if (trend && nearHigh && tight) {
    const trig = hh10 + 0.05;
    const stop = ll10 - 0.3 * a;
    const risk = trig - stop;
    if (risk > 0) {
      return {
        ...base,
        state: 'FORMING',
        trigger: r2(trig),
        stop: r2(stop),
        target: r2(trig + 3 * risk),
        riskPct: r2((risk / trig) * 100),
        distPct: r2(((trig / c) - 1) * 100),
        volNeed: f.vavg[i] !== null ? Math.round(1.3 * f.vavg[i]!) : null,
      };
    }
  }
  return base;
}

export function computeStockSwingTrades(
  sym: string,
  candles: Candle[],
  nifty: NiftyTable,
  stratInput?: string,
  exitInput?: string
): StockSwingResponse {
  const strat: StrategyName = (STRATEGY_NAMES as readonly string[]).includes(stratInput || '')
    ? (stratInput as StrategyName)
    : 'VCP tightening break';
  const validExit = EXIT_MODES.find((e) => e.id === exitInput);
  const exitMode = validExit ? validExit.id : strat === 'VCP tightening break' ? 'rr3_40' : 'trail3';
  const exitName = EXIT_MODES.find((e) => e.id === exitMode)!.name;

  if (candles.length < 240) {
    return {
      sym,
      strat,
      exit: exitMode,
      exitName,
      costPct: r2(DELIVERY_COST * 100),
      state: null,
      trades: [],
      summary: { n: 0, win: null, avgR: null, profitFactor: null, avgDays: null },
      note: 'Needs at least 1 year of daily candles for swing backtest.',
    };
  }

  const f = buildFeatures(candles, nifty);
  const { sig, stop } = evalStrategy(f, strat);
  const trades: SwingTrade[] = [];
  let busy = -1;

  for (let i = 220; i < f.n; i++) {
    if (!sig[i] || i <= busy || !Number.isFinite(stop[i])) continue;
    if (i === f.n - 1) {
      const e = f.c[i];
      const r = e - stop[i];
      if (r > 0 && r / e <= 0.25) {
        const tgt = exitMode === 'rr3_40' ? e + 3 * r : exitMode === 'rr2_20' ? e + 2 * r : null;
        trades.push({
          side: 1,
          tIn: f.times[i] + 86400,
          pIn: r2(e),
          stop: r2(stop[i]),
          target: tgt ? r2(tgt) : null,
          status: 'SIGNAL',
          mktUp: f.mktUp[i],
          rs63: f.rs63[i] !== null ? Math.round(f.rs63[i]! * 10) / 10 : null,
        });
      }
      continue;
    }

    const ie = i + 1;
    const e = f.o[ie];
    const r = e - stop[i];
    if (r <= 0 || r / e > 0.25) continue;
    const { exitIdx, exitPx, isLive } = followTrade(f, ie, stop[i], exitMode);
    busy = exitIdx;
    const tgt = exitMode === 'rr3_40' ? e + 3 * r : exitMode === 'rr2_20' ? e + 2 * r : null;
    const gross = (exitPx - e) / e;
    const net = gross - DELIVERY_COST;

    trades.push({
      side: 1,
      tIn: f.times[ie],
      pIn: r2(e),
      stop: r2(stop[i]),
      target: tgt ? r2(tgt) : null,
      tOut: f.times[exitIdx],
      pOut: r2(exitPx),
      R: r2((net * e) / r),
      pct: r2(net * 100),
      days: exitIdx - ie + 1,
      status: isLive ? 'OPEN' : 'CLOSED',
      mktUp: f.mktUp[i],
      rs63: f.rs63[i] !== null ? Math.round(f.rs63[i]! * 10) / 10 : null,
    });
  }

  const closed = trades.filter((t) => t.status === 'CLOSED');
  const rs = closed.map((t) => t.R ?? 0);
  const wins = rs.filter((x) => x > 0);
  const losses = rs.filter((x) => x <= 0);
  const sumWin = wins.reduce((a, b) => a + b, 0);
  const sumLoss = Math.abs(losses.reduce((a, b) => a + b, 0));

  let state: SwingSetupState | null = strat === 'VCP tightening break' ? computeVcpSetupState(f) : null;
  const lastTrade = trades[trades.length - 1];
  if (state && lastTrade && (lastTrade.status === 'SIGNAL' || lastTrade.status === 'OPEN')) {
    state = {
      ...state,
      state: lastTrade.status,
      pIn: lastTrade.pIn,
      trigger: lastTrade.pIn,
      stop: lastTrade.stop,
      target: lastTrade.target ?? undefined,
      riskPct: r2(((lastTrade.pIn - lastTrade.stop) / lastTrade.pIn) * 100),
      distPct: 0,
    };
  }

  return {
    sym,
    strat,
    exit: exitMode,
    exitName,
    costPct: r2(DELIVERY_COST * 100),
    state,
    trades,
    summary: {
      n: closed.length,
      win: closed.length ? Math.round((wins.length / closed.length) * 1000) / 10 : null,
      avgR: closed.length ? r2(rs.reduce((a, b) => a + b, 0) / closed.length) : null,
      profitFactor: sumLoss > 0 ? r2(sumWin / sumLoss) : sumWin > 0 ? 9.99 : null,
      avgDays: closed.length ? Math.round(closed.reduce((a, b) => a + (b.days || 0), 0) / closed.length) : null,
    },
  };
}

interface PortfolioTrade {
  sym: string;
  dIn: string;
  dOut: string;
  netPct: number;
  R: number;
  rs63: number;
  mktUp: boolean;
}

function simulatePortfolio(
  trades: PortfolioTrade[],
  nifty: NiftyTable,
  useMarketFilter = true,
  maxPos = 10
) {
  const valid = trades
    .filter((t) => !useMarketFilter || t.mktUp)
    .sort((a, b) => (a.dIn < b.dIn ? -1 : a.dIn > b.dIn ? 1 : b.rs63 - a.rs63));

  const byIn = new Map<string, PortfolioTrade[]>();
  for (const t of valid) {
    const arr = byIn.get(t.dIn);
    if (arr) arr.push(t);
    else byIn.set(t.dIn, [t]);
  }

  const dates = nifty.dates.slice(220);
  if (dates.length < 20) {
    return { curve: [], cagr: 0, niftyCagr: 0, maxDd: 0, niftyMaxDd: 0, sharpe: 0, count: 0, winRate: 0 };
  }

  let cash = 100;
  const open: { sym: string; dOut: string; alloc: number; netPct: number }[] = [];
  const curve: { date: string; system: number; nifty: number; cash: boolean }[] = [];

  const firstNifty = nifty.byDate.get(dates[0])?.close || 1;
  let sysPeak = 100;
  let sysMaxDd = 0;
  let nifPeak = 100;
  let nifMaxDd = 0;
  const dailyRets: number[] = [];
  let prevEq = 100;
  let taken = 0;
  let wins = 0;

  for (let i = 0; i < dates.length; i++) {
    const d = dates[i];
    // Close exiting trades
    for (let k = open.length - 1; k >= 0; k--) {
      if (open[k].dOut <= d) {
        const pos = open.splice(k, 1)[0];
        cash += pos.alloc * (1 + pos.netPct / 100);
      }
    }
    // Open new trades
    const cands = byIn.get(d);
    if (cands) {
      const totalEq = cash + open.reduce((a, b) => a + b.alloc, 0);
      for (const c of cands) {
        if (open.length >= maxPos) break;
        if (open.some((p) => p.sym === c.sym)) continue;
        const alloc = Math.min(cash, totalEq / maxPos);
        if (alloc <= 1) break;
        cash -= alloc;
        open.push({ sym: c.sym, dOut: c.dOut, alloc, netPct: c.netPct });
        taken++;
        if (c.netPct > 0) wins++;
      }
    }

    const eq = cash + open.reduce((a, b) => a + b.alloc, 0);
    const nifClose = nifty.byDate.get(d)?.close || firstNifty;
    const nifNorm = (nifClose / firstNifty) * 100;

    if (eq > sysPeak) sysPeak = eq;
    const dd = ((eq / sysPeak) - 1) * 100;
    if (dd < sysMaxDd) sysMaxDd = dd;

    if (nifNorm > nifPeak) nifPeak = nifNorm;
    const ndd = ((nifNorm / nifPeak) - 1) * 100;
    if (ndd < nifMaxDd) nifMaxDd = ndd;

    if (i > 0 && prevEq > 0) dailyRets.push((eq / prevEq) - 1);
    prevEq = eq;

    // Sample every 3rd trading day (plus last day) to keep payload compact & crisp
    if (i % 3 === 0 || i === dates.length - 1) {
      curve.push({ date: d, system: r2(eq), nifty: r2(nifNorm), cash: open.length === 0 });
    }
  }

  const years = Math.max(dates.length / 252, 0.5);
  const finalEq = curve[curve.length - 1]?.system || 100;
  const finalNif = curve[curve.length - 1]?.nifty || 100;
  const cagr = (Math.pow(finalEq / 100, 1 / years) - 1) * 100;
  const niftyCagr = (Math.pow(finalNif / 100, 1 / years) - 1) * 100;

  const meanRet = dailyRets.reduce((a, b) => a + b, 0) / Math.max(dailyRets.length, 1);
  const variance = dailyRets.reduce((a, b) => a + (b - meanRet) ** 2, 0) / Math.max(dailyRets.length, 1);
  const std = Math.sqrt(variance);
  const sharpe = std > 0 ? (meanRet / std) * Math.sqrt(252) : 0;

  return {
    curve,
    cagr: r2(cagr),
    niftyCagr: r2(niftyCagr),
    maxDd: r2(sysMaxDd),
    niftyMaxDd: r2(nifMaxDd),
    sharpe: r2(sharpe),
    count: taken,
    winRate: taken ? Math.round((wins / taken) * 1000) / 10 : 0,
  };
}

export function buildSwingLabSummary(
  dailyMap: Map<string, Candle[]>,
  nifty: NiftyTable,
  totalCount: number
): SwingLabSummary {
  const signals: SwingRadarItem[] = [];
  const openItems: SwingRadarItem[] = [];
  const forming: SwingRadarItem[] = [];
  const leaderboard: StrategyLeaderboardRow[] = [];

  const candTrades: PortfolioTrade[] = [];

  const evalConfigs: { strat: StrategyName; exit: string }[] = [
    { strat: 'VCP tightening break', exit: 'rr3_40' },
    { strat: '20-day breakout', exit: 'trail3' },
    { strat: '55-day breakout', exit: 'trail3' },
    { strat: '52-week high + volume', exit: 'rr3_40' },
    { strat: '20-EMA pullback', exit: 'rr2_20' },
    { strat: '50-SMA pullback', exit: 'rr3_40' },
    { strat: 'RSI-2 oversold dip', exit: 'time10' },
    { strat: '3-down days reversal', exit: 'rr2_20' },
  ];

  // Evaluate candidate first for radar + equity curve
  for (const [sym, candles] of dailyMap.entries()) {
    const res = computeStockSwingTrades(sym, candles, nifty, 'VCP tightening break', 'rr3_40');
    const meta = CORE_MAP[sym];

    for (const t of res.trades) {
      if (t.status === 'CLOSED' && t.tOut && t.pct !== undefined && t.R !== undefined) {
        candTrades.push({
          sym,
          dIn: istDate(t.tIn),
          dOut: istDate(t.tOut),
          netPct: t.pct,
          R: t.R,
          rs63: t.rs63 ?? 0,
          mktUp: t.mktUp,
        });
      }
    }

    if (res.state && res.state.state !== 'NONE' && res.state.trigger && res.state.stop && res.state.target) {
      const item: SwingRadarItem = {
        sym,
        name: meta?.name || sym,
        sector: meta?.sector || 'NSE',
        state: res.state.state,
        close: res.state.close,
        trigger: res.state.trigger,
        stop: res.state.stop,
        target: res.state.target,
        riskPct: res.state.riskPct ?? 0,
        distPct: res.state.distPct ?? 0,
        rs63: res.state.rs63,
        fromHigh: res.state.fromHigh,
        atrPct: res.state.atrPct,
      };
      if (item.state === 'SIGNAL') signals.push(item);
      else if (item.state === 'OPEN') openItems.push(item);
      else if (item.state === 'FORMING') forming.push(item);
    }
  }

  signals.sort((a, b) => (b.rs63 ?? -999) - (a.rs63 ?? -999));
  openItems.sort((a, b) => (b.rs63 ?? -999) - (a.rs63 ?? -999));
  forming.sort((a, b) => a.distPct - b.distPct);

  const candSim = simulatePortfolio(candTrades, nifty, true, 10);

  // Build strategy leaderboard
  for (const cfg of evalConfigs) {
    const pTrades: PortfolioTrade[] = [];
    const allR: number[] = [];
    for (const [sym, candles] of dailyMap.entries()) {
      const res = computeStockSwingTrades(sym, candles, nifty, cfg.strat, cfg.exit);
      for (const t of res.trades) {
        if (t.status === 'CLOSED' && t.tOut && t.pct !== undefined && t.R !== undefined) {
          pTrades.push({
            sym,
            dIn: istDate(t.tIn),
            dOut: istDate(t.tOut),
            netPct: t.pct,
            R: t.R,
            rs63: t.rs63 ?? 0,
            mktUp: t.mktUp,
          });
          allR.push(t.R);
        }
      }
    }
    const sim = simulatePortfolio(pTrades, nifty, true, 10);
    const wins = allR.filter((x) => x > 0);
    const losses = allR.filter((x) => x <= 0);
    const sumW = wins.reduce((a, b) => a + b, 0);
    const sumL = Math.abs(losses.reduce((a, b) => a + b, 0));

    leaderboard.push({
      strat: cfg.strat,
      exit: cfg.exit,
      exitName: EXIT_MODES.find((e) => e.id === cfg.exit)?.name || cfg.exit,
      trades: allR.length,
      winRate: allR.length ? Math.round((wins.length / allR.length) * 1000) / 10 : 0,
      avgR: allR.length ? r2(allR.reduce((a, b) => a + b, 0) / allR.length) : 0,
      profitFactor: sumL > 0 ? r2(sumW / sumL) : sumW > 0 ? 9.99 : 0,
      cagr: sim.cagr,
      maxDd: sim.maxDd,
    });
  }

  leaderboard.sort((a, b) => b.cagr - a.cagr);

  return {
    updatedAt: new Date().toISOString(),
    loading: false,
    scannedCount: dailyMap.size,
    totalCount,
    costPct: r2(DELIVERY_COST * 100),
    mktUp: nifty.latestMktUp,
    niftyClose: nifty.latestClose,
    niftySma200: nifty.latestSma200,
    candidate: {
      strat: 'VCP tightening break',
      exit: 'rr3_40',
      label: 'VCP tightening break · Nifty above 200-DMA · 3R / 40 days',
      rules: CANDIDATE_RULES,
      cagr: candSim.cagr,
      niftyCagr: candSim.niftyCagr,
      maxDd: candSim.maxDd,
      niftyMaxDd: candSim.niftyMaxDd,
      sharpe: candSim.sharpe,
      trades: candSim.count,
      winRate: candSim.winRate,
    },
    equityCurve: candSim.curve,
    radar: {
      signals: signals.slice(0, 15),
      open: openItems.slice(0, 15),
      forming: forming.slice(0, 20),
    },
    leaderboard,
    strategies: [...STRATEGY_NAMES],
    exits: EXIT_MODES,
  };
}
