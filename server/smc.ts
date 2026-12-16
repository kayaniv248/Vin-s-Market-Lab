import type { Candle, SmcRead, SmcZone, SrZone, StructureEvent } from '../src/types/market.ts';

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

export function calcAtr(candles: Candle[], n = 14): number[] {
  const out: number[] = new Array(candles.length).fill(0);
  if (!candles.length) return out;
  const alpha = 1 / n;
  let prevAtr = candles[0].high - candles[0].low;
  out[0] = prevAtr;
  for (let i = 1; i < candles.length; i++) {
    const tr = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low - candles[i - 1].close)
    );
    prevAtr = alpha * tr + (1 - alpha) * prevAtr;
    out[i] = prevAtr;
  }
  return out;
}

export function calcEma(values: number[], n: number): number[] {
  const out: number[] = new Array(values.length).fill(0);
  if (!values.length) return out;
  const k = 2 / (n + 1);
  let prev = values[0];
  out[0] = prev;
  for (let i = 1; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function calcRsi(values: number[], n = 14): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length < 2) return out;
  const alpha = 1 / n;
  let avgUp = 0;
  let avgDn = 0;
  for (let i = 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    const up = diff > 0 ? diff : 0;
    const dn = diff < 0 ? -diff : 0;
    if (i === 1) {
      avgUp = up;
      avgDn = dn;
    } else {
      avgUp = alpha * up + (1 - alpha) * avgUp;
      avgDn = alpha * dn + (1 - alpha) * avgDn;
    }
    if (i >= n) {
      out[i] = avgDn === 0 ? 100 : 100 - 100 / (1 + avgUp / avgDn);
    }
  }
  return out;
}

interface SwingPoint {
  idx: number;
  time: number;
  kind: 'H' | 'L';
  price: number;
  confirmedIdx: number;
  confirmedAt: number;
  label: string;
}

function findSwings(candles: Candle[], n = 3): SwingPoint[] {
  const raw: SwingPoint[] = [];
  for (let i = n; i < candles.length - n; i++) {
    let isHigh = true;
    let isLow = true;
    const hi = candles[i].high;
    const lo = candles[i].low;
    for (let j = i - n; j <= i + n; j++) {
      if (candles[j].high > hi) isHigh = false;
      if (candles[j].low < lo) isLow = false;
    }
    if (isHigh) {
      raw.push({
        idx: i,
        time: candles[i].time,
        kind: 'H',
        price: hi,
        confirmedIdx: i + n,
        confirmedAt: candles[i + n].time,
        label: 'H',
      });
    }
    if (isLow) {
      raw.push({
        idx: i,
        time: candles[i].time,
        kind: 'L',
        price: lo,
        confirmedIdx: i + n,
        confirmedAt: candles[i + n].time,
        label: 'L',
      });
    }
  }

  let lastH: number | null = null;
  let lastL: number | null = null;
  for (const s of raw) {
    if (s.kind === 'H') {
      s.label = lastH === null ? 'H' : s.price > lastH ? 'HH' : 'LH';
      lastH = s.price;
    } else {
      s.label = lastL === null ? 'L' : s.price > lastL ? 'HL' : 'LL';
      lastL = s.price;
    }
  }
  return raw;
}

function detectStructureEvents(candles: Candle[], swings: SwingPoint[]): { events: StructureEvent[]; trend: number } {
  const sorted = [...swings].sort((a, b) => a.confirmedAt - b.confirmedAt);
  const events: StructureEvent[] = [];
  let trend = 0;
  let hi: SwingPoint | null = null;
  let lo: SwingPoint | null = null;
  let usedHiTime: number | null = null;
  let usedLoTime: number | null = null;
  let j = 0;

  for (let i = 0; i < candles.length; i++) {
    const t = candles[i].time;
    while (j < sorted.length && sorted[j].confirmedAt <= t) {
      const s = sorted[j];
      if (s.kind === 'H') hi = s;
      else lo = s;
      j++;
    }
    const c = candles[i].close;
    if (hi && c > hi.price && usedHiTime !== hi.time) {
      events.push({ time: t, type: trend < 0 ? 'CHoCH' : 'BOS', dir: 'bull', level: r2(hi.price) });
      trend = 1;
      usedHiTime = hi.time;
    } else if (lo && c < lo.price && usedLoTime !== lo.time) {
      events.push({ time: t, type: trend > 0 ? 'CHoCH' : 'BOS', dir: 'bear', level: r2(lo.price) });
      trend = -1;
      usedLoTime = lo.time;
    }
  }
  return { events, trend };
}

function clusterZones(candles: Candle[], swings: SwingPoint[], atrVal: number, maxZones = 8): SrZone[] {
  if (!swings.length || !atrVal) return [];
  const price = candles[candles.length - 1].close;
  const end = candles[candles.length - 1].time;
  const span = Math.max(end - candles[0].time, 1);
  const recent = swings.slice(-120).sort((a, b) => a.price - b.price);

  const clusters: SwingPoint[][] = [];
  let cur: SwingPoint[] = [recent[0]];
  for (let i = 1; i < recent.length; i++) {
    const r = recent[i];
    if (r.price - cur[cur.length - 1].price <= atrVal * 0.5 && r.price - cur[0].price <= atrVal) {
      cur.push(r);
    } else {
      clusters.push(cur);
      cur = [r];
    }
  }
  clusters.push(cur);

  const zones: SrZone[] = [];
  for (const c of clusters) {
    if (c.length < 2) continue;
    const prices = c.map((x) => x.price);
    const low = Math.min(...prices);
    const high = Math.max(...prices);
    const mid = prices.reduce((a, b) => a + b, 0) / prices.length;
    const recency = Math.max(...c.map((x) => 1 - (end - x.time) / span));
    const score = c.length + 2 * recency;
    zones.push({
      low: r2(low),
      high: r2(high),
      mid: r2(mid),
      touches: c.length,
      score: r2(score),
      type: mid > price ? 'resistance' : 'support',
      distAtr: r2((mid - price) / atrVal),
    });
  }

  zones.sort((a, b) => {
    const aFar = Math.abs(a.distAtr) > 6 ? 1 : 0;
    const bFar = Math.abs(b.distAtr) > 6 ? 1 : 0;
    if (aFar !== bFar) return aFar - bFar;
    return b.score - a.score;
  });

  return zones.slice(0, maxZones).sort((a, b) => b.mid - a.mid);
}

function detectOrderBlocks(candles: Candle[], events: StructureEvent[]): SmcZone[] {
  const timeToIdx = new Map<number, number>();
  candles.forEach((c, i) => timeToIdx.set(c.time, i));

  const obs: SmcZone[] = [];
  const lastTime = candles[candles.length - 1].time;

  for (const ev of events.slice(-20)) {
    const idx = timeToIdx.get(ev.time);
    if (idx === undefined || idx < 2) continue;
    const start = Math.max(0, idx - 12);
    let obIdx = -1;
    for (let k = idx - 1; k >= start; k--) {
      const c = candles[k];
      if (ev.dir === 'bull' && c.close < c.open) {
        obIdx = k;
        break;
      }
      if (ev.dir === 'bear' && c.close > c.open) {
        obIdx = k;
        break;
      }
    }
    if (obIdx < 0) continue;
    const ob = candles[obIdx];
    // Check if mitigated afterwards
    let mitigated = false;
    for (let k = idx + 1; k < candles.length; k++) {
      if (ev.dir === 'bull' && candles[k].close < ob.low) {
        mitigated = true;
        break;
      }
      if (ev.dir === 'bear' && candles[k].close > ob.high) {
        mitigated = true;
        break;
      }
    }
    if (!mitigated) {
      obs.push({
        t1: ob.time,
        t2: lastTime,
        low: r2(ob.low),
        high: r2(ob.high),
        dir: ev.dir,
        mitigated: false,
      });
    }
  }
  return obs.slice(-6);
}

function detectFvgs(candles: Candle[], atr: number[]): SmcZone[] {
  const fvgs: SmcZone[] = [];
  const lastTime = candles[candles.length - 1].time;
  const start = Math.max(2, candles.length - 120);

  for (let i = start; i < candles.length; i++) {
    const a = candles[i - 2];
    const c = candles[i];
    const minGap = (atr[i] || 0) * 0.25;

    if (c.low > a.high + minGap) {
      let mitigated = false;
      let endT = lastTime;
      for (let k = i + 1; k < candles.length; k++) {
        if (candles[k].low <= a.high) {
          mitigated = true;
          endT = candles[k].time;
          break;
        }
      }
      if (!mitigated) {
        fvgs.push({ t1: candles[i - 1].time, t2: endT, low: r2(a.high), high: r2(c.low), dir: 'bull', mitigated });
      }
    } else if (c.high < a.low - minGap) {
      let mitigated = false;
      let endT = lastTime;
      for (let k = i + 1; k < candles.length; k++) {
        if (candles[k].high >= a.low) {
          mitigated = true;
          endT = candles[k].time;
          break;
        }
      }
      if (!mitigated) {
        fvgs.push({ t1: candles[i - 1].time, t2: endT, low: r2(c.high), high: r2(a.low), dir: 'bear', mitigated });
      }
    }
  }
  return fvgs.slice(-8);
}

function istDateKey(unixSec: number): string {
  // IST is UTC+05:30 (+19800s)
  const d = new Date((unixSec + 19800) * 1000);
  return d.toISOString().slice(0, 10);
}

function istTimeHm(unixSec: number): string {
  const d = new Date((unixSec + 19800) * 1000);
  return d.toISOString().slice(11, 16);
}

function computeVwapToday(candles: Candle[]): { time: number; value: number }[] {
  if (!candles.length) return [];
  const lastDay = istDateKey(candles[candles.length - 1].time);
  const today = candles.filter((c) => istDateKey(c.time) === lastDay);
  if (today.length < 2) return [];
  let pv = 0;
  let vol = 0;
  const out: { time: number; value: number }[] = [];
  for (const c of today) {
    const tp = (c.high + c.low + c.close) / 3;
    const v = Math.max(c.volume, 0);
    pv += tp * v;
    vol += v;
    if (vol > 0) {
      out.push({ time: c.time, value: r2(pv / vol) });
    }
  }
  return out;
}

function computeSessionLevels(candles: Candle[]): Record<string, { high?: number; low?: number; close?: number; pivot?: number; widthPct?: number }> {
  if (!candles.length) return {};
  const byDay = new Map<string, Candle[]>();
  for (const c of candles) {
    const k = istDateKey(c.time);
    const arr = byDay.get(k);
    if (arr) arr.push(c);
    else byDay.set(k, [c]);
  }
  const days = [...byDay.keys()].sort();
  const out: Record<string, { high?: number; low?: number; close?: number; pivot?: number; widthPct?: number }> = {};

  if (days.length >= 1) {
    const today = byDay.get(days[days.length - 1])!;
    out['Today'] = {
      high: r2(Math.max(...today.map((x) => x.high))),
      low: r2(Math.min(...today.map((x) => x.low))),
    };
  }
  if (days.length >= 2) {
    const prev = byDay.get(days[days.length - 2])!;
    const h = Math.max(...prev.map((x) => x.high));
    const l = Math.min(...prev.map((x) => x.low));
    const cl = prev[prev.length - 1].close;
    out['Prev day'] = { high: r2(h), low: r2(l), close: r2(cl) };
    const pv = (h + l + cl) / 3;
    const bc = (h + l) / 2;
    const tc = 2 * pv - bc;
    out['CPR'] = {
      high: r2(Math.max(tc, bc)),
      low: r2(Math.min(tc, bc)),
      pivot: r2(pv),
      widthPct: Math.round((Math.abs(tc - bc) / pv) * 100000) / 1000,
    };
  }
  return out;
}

export function analyseSmc(candles: Candle[], swingN = 3): SmcRead | null {
  if (candles.length < 25) return null;
  const closes = candles.map((c) => c.close);
  const atr = calcAtr(candles, 14);
  const ema50 = calcEma(closes, 50);
  const ema200 = calcEma(closes, 200);
  const rsi = calcRsi(closes, 14);

  const swings = findSwings(candles, swingN);
  const { events, trend } = detectStructureEvents(candles, swings);
  const obs = detectOrderBlocks(candles, events);
  const fvgs = detectFvgs(candles, atr);
  const lastIdx = candles.length - 1;
  const lastClose = closes[lastIdx];
  const lastAtr = atr[lastIdx] || 1;
  const lastRsi = rsi[lastIdx];

  const atrWindow = atr.slice(-260);
  const atrPctile = Math.round((atrWindow.filter((v) => v < lastAtr).length / Math.max(atrWindow.length, 1)) * 100);
  const volatility: 'low' | 'normal' | 'high' = atrPctile < 30 ? 'low' : atrPctile > 75 ? 'high' : 'normal';

  const e50 = ema50[lastIdx];
  const e50Prev = ema50[Math.max(0, lastIdx - 10)];
  const e200 = ema200[lastIdx];
  const slope = e50Prev ? ((e50 / e50Prev) - 1) * 100 : 0;
  const trendRegime: 'uptrend' | 'downtrend' | 'range' =
    lastClose > e50 && e50 > e200 && slope > 0
      ? 'uptrend'
      : lastClose < e50 && e50 < e200 && slope < 0
      ? 'downtrend'
      : 'range';

  const bias: 'bullish' | 'bearish' | 'neutral' = trend === 1 ? 'bullish' : trend === -1 ? 'bearish' : 'neutral';
  const zones = clusterZones(candles, swings, lastAtr);
  const vwap = computeVwapToday(candles);
  const sessionLevels = computeSessionLevels(candles);

  const recentEvents = events.slice(-12).map((ev) => ({
    time: istTimeHm(ev.time),
    text: `${ev.type} ${ev.dir === 'bull' ? 'bullish break above' : 'bearish break below'} ₹${ev.level.toFixed(2)}`,
  }));

  return {
    bias,
    price: r2(lastClose),
    atr: r2(lastAtr),
    rsi: lastRsi !== null ? Math.round(lastRsi * 10) / 10 : null,
    regime: {
      volatility,
      atrPctile,
      trend: trendRegime,
      ema50Slope: r2(slope),
    },
    lastEvent: events.length ? events[events.length - 1] : null,
    recentSwings: swings.slice(-6).map((s) => ({ time: s.time, label: s.label, price: r2(s.price) })),
    zones,
    sessionLevels,
    events: recentEvents.reverse(),
    chart: {
      events: events.slice(-36),
      obs,
      fvgs,
      vwap,
    },
  };
}
