import type { Candle, DemandSupplyZone, SmcRead, SmcZone, SrZone, StructureEvent } from '../src/types/market.ts';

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

/**
 * Deterministic Demand & Supply Zone Detection Engine.
 * Scans ALL provided candles (no 50/100/200 cap), detects basing clusters
 * preceding strong displacement legs, scores 0-100 (normalizing out missing volume),
 * and tracks lifecycle strictly forward after confirmation (zero look-ahead bias).
 */
export function detectDemandSupplyZones(
  candles: Candle[],
  atrInput?: number[],
  eventsInput?: StructureEvent[],
  swingsInput?: SwingPoint[]
): DemandSupplyZone[] {
  const n = candles.length;
  if (n < 20) return [];

  const atr = atrInput && atrInput.length === n ? atrInput : calcAtr(candles, 14);
  const swings = swingsInput ?? findSwings(candles, 3);
  const events = eventsInput ?? detectStructureEvents(candles, swings).events;
  const lastTime = candles[n - 1].time;

  // Check whether real volume exists in the dataset
  const hasVolumeData = candles.some((c) => c.volume > 0);

  // Rolling 20-bar average volume
  const avgVol: number[] = new Array(n).fill(0);
  if (hasVolumeData) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += candles[i].volume;
      if (i >= 20) sum -= candles[i - 20].volume;
      avgVol[i] = sum / Math.min(i + 1, 20);
    }
  }

  // Index structure events by candle timestamp for fast BOS/CHoCH lookup
  const eventsByTime = new Map<number, StructureEvent[]>();
  for (const ev of events) {
    const arr = eventsByTime.get(ev.time);
    if (arr) arr.push(ev);
    else eventsByTime.set(ev.time, [ev]);
  }

  const rawZones: DemandSupplyZone[] = [];

  for (let i = 4; i < n - 3; i++) {
    const curAtr = atr[i] > 0 ? atr[i] : Math.max(candles[i].high - candles[i].low, candles[i].close * 0.01);
    const bar = candles[i];
    const barRange = bar.high - bar.low;
    const barBody = Math.abs(bar.close - bar.open);
    const isBullBar = bar.close > bar.open;
    const isBearBar = bar.close < bar.open;

    // Require meaningful expansion candle (body >= 0.75 ATR and >= 45% of range)
    if (barBody < curAtr * 0.75 || barRange <= 0 || barBody / barRange < 0.45) continue;
    const type: 'demand' | 'supply' = isBullBar ? 'demand' : isBearBar ? 'supply' : 'demand';

    // Measure 3-bar departure leg move from base edge
    const confirmIdx = Math.min(n - 1, i + 2);
    const legEndIdx = Math.min(n - 1, i + 3);
    const depExtreme =
      type === 'demand'
        ? Math.max(...candles.slice(i, legEndIdx + 1).map((c) => c.high))
        : Math.min(...candles.slice(i, legEndIdx + 1).map((c) => c.low));

    // Find 1-3 preceding base / consolidation candles
    let baseEnd = i - 1;
    let baseStart = baseEnd;
    for (let k = baseEnd - 1; k >= Math.max(0, baseEnd - 2); k--) {
      const bc = candles[k];
      const bcBody = Math.abs(bc.close - bc.open);
      const bcRange = bc.high - bc.low;
      if (bcRange <= curAtr * 1.3 && bcBody <= curAtr * 0.85) {
        baseStart = k;
      } else {
        break;
      }
    }

    const baseSlice = candles.slice(baseStart, baseEnd + 1);
    const baseHigh = Math.max(...baseSlice.map((c) => c.high));
    const baseLow = Math.min(...baseSlice.map((c) => c.low));
    const baseBodyHigh = Math.max(...baseSlice.map((c) => Math.max(c.open, c.close)));
    const baseBodyLow = Math.min(...baseSlice.map((c) => Math.min(c.open, c.close)));
    const baseHeight = baseHigh - baseLow;
    if (baseHeight <= 0 || baseHeight > curAtr * 2.2) continue;

    // Keep boundaries tight & actionable
    const distal = type === 'demand' ? baseLow : baseHigh;
    const proximal =
      type === 'demand'
        ? baseHeight <= curAtr * 1.15
          ? baseHigh
          : baseBodyHigh
        : baseHeight <= curAtr * 1.15
          ? baseLow
          : baseBodyLow;

    if (type === 'demand' && proximal <= distal) continue;
    if (type === 'supply' && proximal >= distal) continue;

    const moveDist = type === 'demand' ? depExtreme - proximal : proximal - depExtreme;
    const departureAtr = moveDist / curAtr;
    if (departureAtr < 1.6) continue;

    // 1. Structure confirmation (BOS/CHoCH during departure leg)
    let hasBos = false;
    for (let k = i; k <= legEndIdx; k++) {
      const evs = eventsByTime.get(candles[k].time);
      if (evs && evs.some((ev) => (type === 'demand' ? ev.dir === 'bull' : ev.dir === 'bear'))) {
        hasBos = true;
        break;
      }
    }

    // 2. Fair Value Gap created inside the departure leg
    let hasFvg = false;
    const minGap = curAtr * 0.2;
    for (let k = i; k <= legEndIdx; k++) {
      if (k < 2) continue;
      const a = candles[k - 2];
      const c = candles[k];
      if (type === 'demand' && c.low > a.high + minGap) hasFvg = true;
      if (type === 'supply' && c.high < a.low - minGap) hasFvg = true;
    }

    // 3. Liquidity sweep prior to / inside the base (sweeping prior 15-bar extreme)
    const lookbackStart = Math.max(0, baseStart - 15);
    let hasSweep = false;
    if (baseStart > lookbackStart + 2) {
      const priorSlice = candles.slice(lookbackStart, baseStart);
      if (type === 'demand') {
        const priorLow = Math.min(...priorSlice.map((c) => c.low));
        hasSweep = baseSlice.some((c) => c.low < priorLow && c.close > priorLow);
      } else {
        const priorHigh = Math.max(...priorSlice.map((c) => c.high));
        hasSweep = baseSlice.some((c) => c.high > priorHigh && c.close < priorHigh);
      }
    }

    // 4. Volume confirmation at departure (strictly null if dataset has no volume)
    let volumeConfirmed: boolean | null = null;
    let volPoints: number | null = null;
    if (hasVolumeData) {
      const baseAvg = avgVol[i - 1] || avgVol[i] || 0;
      const depVol = Math.max(bar.volume, candles[Math.min(n - 1, i + 1)].volume);
      if (baseAvg > 0) {
        const ratio = depVol / baseAvg;
        volumeConfirmed = ratio >= 1.25;
        volPoints = ratio >= 1.8 ? 15 : ratio >= 1.35 ? 11 : ratio >= 1.1 ? 6 : 2;
      }
    }

    // 5. Strict forward lifecycle & retest tracking (starts strictly after confirmIdx — no look-ahead)
    const zoneWidth = Math.max(Math.abs(proximal - distal), curAtr * 0.05);
    let status: DemandSupplyZone['status'] = 'Fresh';
    let retests = 0;
    let insideVisit = false;
    let maxPenetration = 0;
    let endTime = lastTime;

    for (let k = confirmIdx + 1; k < n; k++) {
      const kc = candles[k];
      const kAtr = atr[k] > 0 ? atr[k] : curAtr;
      const invBuffer = kAtr * 0.25;

      // Candle-close invalidation with ATR volatility buffer (wicks alone don't invalidate)
      if (type === 'demand' && kc.close < distal - invBuffer) {
        status = 'Invalidated';
        endTime = kc.time;
        break;
      }
      if (type === 'supply' && kc.close > distal + invBuffer) {
        status = 'Invalidated';
        endTime = kc.time;
        break;
      }

      const entered =
        type === 'demand' ? kc.low <= proximal && kc.high >= distal : kc.high >= proximal && kc.low <= distal;
      if (entered) {
        const pen =
          type === 'demand'
            ? (proximal - Math.max(kc.low, distal)) / zoneWidth
            : (Math.min(kc.high, distal) - proximal) / zoneWidth;
        if (pen > maxPenetration) maxPenetration = pen;
        if (!insideVisit) {
          retests += 1;
          insideVisit = true;
        }
      } else {
        insideVisit = false;
      }
    }

    if (status !== 'Invalidated') {
      if (retests === 0) status = 'Fresh';
      else if (maxPenetration >= 0.85 || retests >= 3) status = 'Mitigated';
      else status = 'Tested';
    }

    // 6. Weighted 0-100 Score (normalized when volume is unavailable)
    const depPoints = departureAtr >= 3.5 ? 30 : departureAtr >= 2.6 ? 24 : departureAtr >= 2.0 ? 18 : 12;
    const structPoints = hasBos ? 20 : 6;
    const freshPoints =
      status === 'Fresh' ? 20 : status === 'Tested' ? (retests === 1 ? 14 : 9) : status === 'Mitigated' ? 4 : 0;
    const confluencePoints = (hasFvg ? 9 : 0) + (hasSweep ? 6 : 0);

    const rawEarned = depPoints + structPoints + freshPoints + confluencePoints + (volPoints ?? 0);
    const rawMax = volPoints !== null ? 100 : 85;
    const score = Math.max(0, Math.min(100, Math.round((rawEarned / rawMax) * 100)));
    const grade: DemandSupplyZone['grade'] =
      score >= 85 ? 'Very Strong' : score >= 70 ? 'Strong' : score >= 55 ? 'Moderate' : 'Weak';

    rawZones.push({
      id: `${type}:${candles[baseStart].time}`,
      type,
      proximal: r2(proximal),
      distal: r2(distal),
      t1: candles[baseStart].time,
      t2: endTime,
      confirmedAt: candles[confirmIdx].time,
      score,
      grade,
      status,
      retests,
      volumeConfirmed,
      hasBos,
      hasFvg,
      hasSweep,
      departureAtr: r2(departureAtr),
      widthPct: r2((Math.abs(proximal - distal) / Math.max(proximal, 1)) * 100),
      breakdown: {
        departure: depPoints,
        volume: volPoints,
        structure: structPoints,
        freshness: freshPoints,
        fvgOrSweep: confluencePoints,
      },
    });
  }

  // Deduplicate overlapping zones of same type (keep higher score, then fresher/more recent)
  const kept: DemandSupplyZone[] = [];
  const sorted = [...rawZones].sort((a, b) => {
    const aActive = a.status === 'Invalidated' ? 0 : 1;
    const bActive = b.status === 'Invalidated' ? 0 : 1;
    if (aActive !== bActive) return bActive - aActive;
    if (b.score !== a.score) return b.score - a.score;
    return b.t1 - a.t1;
  });

  for (const z of sorted) {
    const overlaps = kept.some((e) => {
      if (e.type !== z.type) return false;
      if ((e.status === 'Invalidated') !== (z.status === 'Invalidated')) return false;
      const eLow = Math.min(e.distal, e.proximal);
      const eHigh = Math.max(e.distal, e.proximal);
      const zLow = Math.min(z.distal, z.proximal);
      const zHigh = Math.max(z.distal, z.proximal);
      const overlap = Math.min(eHigh, zHigh) - Math.max(eLow, zLow);
      const minH = Math.max(0.01, Math.min(eHigh - eLow, zHigh - zLow));
      return overlap / minH >= 0.45;
    });
    if (!overlaps) kept.push(z);
  }

  // Keep up to 18 active zones + 4 most recent invalidated zones
  const active = kept.filter((z) => z.status !== 'Invalidated').slice(0, 18);
  const broken = kept
    .filter((z) => z.status === 'Invalidated')
    .sort((a, b) => b.t2 - a.t2)
    .slice(0, 4);

  return [...active, ...broken].sort((a, b) => b.score - a.score || b.t1 - a.t1);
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
  const demandSupply = detectDemandSupplyZones(candles, atr, events, swings);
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
      demandSupply,
    },
  };
}
