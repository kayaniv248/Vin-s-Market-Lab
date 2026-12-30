import { Resvg } from '@resvg/resvg-js';
import type { Candle, DemandSupplyZone } from '../src/types/market.ts';

function esc(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtPx(v: number): string {
  if (!Number.isFinite(v)) return '—';
  return v >= 1000
    ? v.toLocaleString('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
    : v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtIstNowLabel(): string {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][ist.getUTCMonth()];
  const hh = String(ist.getUTCHours()).padStart(2, '0');
  const mm = String(ist.getUTCMinutes()).padStart(2, '0');
  return `${dd} ${mon} · ${hh}:${mm} IST`;
}

export interface ZoneAlertChartParams {
  sym: string;
  side: 'BUY' | 'SELL';
  candles: Candle[];
  zone: DemandSupplyZone;
  entryPrice: number;
  stopLoss?: number;
  target1?: number;
  target2?: number;
  scoreLine?: string | null;
  matchedRules?: string[];
  contractLabel?: string;
}

/**
 * Renders a crisp 960x520 PNG candlestick chart highlighting the active
 * Demand / Supply zone plus Entry, SL, T1, and T2 lines for live Telegram delivery.
 */
export function renderZoneAlertChartPng(params: ZoneAlertChartParams): Buffer {
  const W = 960;
  const H = 520;
  const padLeft = 24;
  const padRight = 104;
  const padTop = 76;
  const padBottom = 42;
  const chartW = W - padLeft - padRight;
  const chartH = H - padTop - padBottom;

  const slice = params.candles.slice(-48);
  const isBuy = params.side === 'BUY';
  const accent = isBuy ? '#1b8a4b' : '#c93348';
  const zoneFill = params.zone.type === 'demand' ? 'rgba(27,138,75,0.16)' : 'rgba(201,51,72,0.16)';
  const zoneStroke = params.zone.type === 'demand' ? '#1b8a4b' : '#c93348';
  const zoneLabel = params.zone.type === 'demand' ? 'DEMAND ZONE' : 'SUPPLY ZONE';

  let minP = Infinity;
  let maxP = -Infinity;
  for (const c of slice) {
    if (c.low > 0 && c.low < minP) minP = c.low;
    if (c.high > 0 && c.high > maxP) maxP = c.high;
  }

  const levels = [
    params.zone.distal,
    params.zone.proximal,
    params.entryPrice,
    params.stopLoss,
    params.target1,
    params.target2,
  ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);

  for (const lv of levels) {
    if (lv < minP) minP = lv;
    if (lv > maxP) maxP = lv;
  }

  if (!Number.isFinite(minP) || !Number.isFinite(maxP) || maxP <= minP) {
    minP = Math.max(0.05, params.entryPrice * 0.96);
    maxP = params.entryPrice * 1.04;
  }

  const rangePad = (maxP - minP) * 0.08;
  minP -= rangePad;
  maxP += rangePad;
  const span = Math.max(0.01, maxP - minP);

  const yOf = (price: number) => padTop + ((maxP - price) / span) * chartH;
  const count = Math.max(1, slice.length);
  const stepX = chartW / count;
  const bodyW = Math.max(4, Math.min(11, stepX * 0.58));

  // Horizontal grid lines (5 levels)
  const gridLines: string[] = [];
  for (let i = 0; i <= 4; i++) {
    const p = minP + (span * i) / 4;
    const y = yOf(p);
    gridLines.push(
      `<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${padLeft + chartW}" y2="${y.toFixed(1)}" stroke="#eef1f5" stroke-width="1" />`,
      `<text x="${padLeft + chartW + 8}" y="${(y + 4).toFixed(1)}" font-family="DejaVu Sans Mono, monospace" font-size="11" fill="#6b7385">${esc(fmtPx(p))}</text>`
    );
  }

  // Highlighted Demand / Supply zone rectangle
  const zTopPrice = Math.max(params.zone.proximal, params.zone.distal);
  const zBotPrice = Math.min(params.zone.proximal, params.zone.distal);
  const zY = yOf(zTopPrice);
  const zH = Math.max(6, yOf(zBotPrice) - zY);
  const firstIdx = slice.findIndex((c) => c.time >= params.zone.t1);
  const zStartX = firstIdx >= 0 ? padLeft + firstIdx * stepX : padLeft;
  const zW = Math.max(40, padLeft + chartW - zStartX);

  const zoneSvg = `
    <rect x="${zStartX.toFixed(1)}" y="${zY.toFixed(1)}" width="${zW.toFixed(1)}" height="${zH.toFixed(1)}"
      fill="${zoneFill}" stroke="${zoneStroke}" stroke-width="1.2" stroke-dasharray="4 3" />
    <text x="${(zStartX + 6).toFixed(1)}" y="${(zY + (zH > 20 ? 14 : -5)).toFixed(1)}"
      font-family="DejaVu Sans, sans-serif" font-size="10.5" font-weight="700" fill="${zoneStroke}">
      ${esc(`${zoneLabel} ${params.zone.score}/100 · ${params.zone.grade} (${fmtPx(zBotPrice)}–${fmtPx(zTopPrice)})`)}
    </text>
  `;

  // Candlesticks
  const candleSvg = slice
    .map((c, idx) => {
      const cx = padLeft + idx * stepX + stepX / 2;
      const isBull = c.close >= c.open;
      const col = isBull ? '#1b8a4b' : '#c93348';
      const yHigh = yOf(c.high);
      const yLow = yOf(c.low);
      const yOpen = yOf(c.open);
      const yClose = yOf(c.close);
      const bodyTop = Math.min(yOpen, yClose);
      const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));
      return (
        `<line x1="${cx.toFixed(1)}" y1="${yHigh.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yLow.toFixed(1)}" stroke="${col}" stroke-width="1.3" />` +
        `<rect x="${(cx - bodyW / 2).toFixed(1)}" y="${bodyTop.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${bodyH.toFixed(1)}" fill="${col}" rx="1" />`
      );
    })
    .join('');

  // Price level lines with right-axis tags
  const drawLevel = (price: number | undefined, label: string, color: string, dashed = true) => {
    if (!price || !Number.isFinite(price) || price <= 0) return '';
    const y = yOf(price);
    const dashAttr = dashed ? 'stroke-dasharray="5 4"' : '';
    return `
      <line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${padLeft + chartW}" y2="${y.toFixed(1)}" stroke="${color}" stroke-width="1.6" ${dashAttr} />
      <rect x="${padLeft + chartW + 2}" y="${(y - 9).toFixed(1)}" width="94" height="18" rx="3" fill="${color}" />
      <text x="${padLeft + chartW + 49}" y="${(y + 4).toFixed(1)}" text-anchor="middle"
        font-family="DejaVu Sans Mono, monospace" font-size="10" font-weight="700" fill="#ffffff">
        ${esc(`${label} ${fmtPx(price)}`)}
      </text>
    `;
  };

  const levelSvg = [
    drawLevel(params.target2, 'T2', '#17603a', true),
    drawLevel(params.target1, 'T1', '#1b8a4b', true),
    drawLevel(params.entryPrice, 'IN', '#1d4ed8', false),
    drawLevel(params.stopLoss, 'SL', '#b42336', true),
  ].join('');

  const heading = `${params.side} · ${params.contractLabel || params.sym}`;
  const subParts = [
    params.scoreLine || null,
    params.matchedRules && params.matchedRules.length > 0 ? params.matchedRules.join(' + ') : null,
    `Zone ${params.zone.score}/100 (${params.zone.status})`,
  ].filter(Boolean);
  const subLine = subParts.join('  ·  ');

  const firstBarDate = slice[0]?.time
    ? new Date((slice[0].time + 5.5 * 3600) * 1000).toISOString().slice(0, 10)
    : '';
  const lastBarDate = slice[slice.length - 1]?.time
    ? new Date((slice[slice.length - 1].time + 5.5 * 3600) * 1000).toISOString().slice(0, 10)
    : '';

  const svg = `
  <svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    <rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff" />
    <rect x="0" y="0" width="${W}" height="62" fill="#f8f9fb" />
    <line x1="0" y1="62" x2="${W}" y2="62" stroke="#d9dee6" stroke-width="1" />
    <rect x="0" y="0" width="6" height="62" fill="${accent}" />

    <text x="24" y="29" font-family="DejaVu Sans, sans-serif" font-size="20" font-weight="700" fill="#141a26">${esc(heading)}</text>
    <text x="24" y="49" font-family="DejaVu Sans, sans-serif" font-size="11.5" font-weight="600" fill="#525b6e">${esc(subLine)}</text>
    <text x="${W - 22}" y="29" text-anchor="end" font-family="DejaVu Sans Mono, monospace" font-size="12" font-weight="700" fill="${accent}">LIVE ENTRY ₹${esc(fmtPx(params.entryPrice))}</text>
    <text x="${W - 22}" y="49" text-anchor="end" font-family="DejaVu Sans Mono, monospace" font-size="10.5" fill="#6b7385">${esc(fmtIstNowLabel())}</text>

    <rect x="${padLeft}" y="${padTop}" width="${chartW}" height="${chartH}" fill="#ffffff" stroke="#e5e9f0" stroke-width="1" />
    ${gridLines.join('\n')}
    ${zoneSvg}
    ${candleSvg}
    ${levelSvg}

    <text x="${padLeft}" y="${H - 16}" font-family="DejaVu Sans Mono, monospace" font-size="10" fill="#6b7385">${esc(firstBarDate)}</text>
    <text x="${padLeft + chartW / 2}" y="${H - 16}" text-anchor="middle" font-family="DejaVu Sans, sans-serif" font-size="10" fill="#8a93a6">Daily Chart (Last ${slice.length} sessions) · Real Data</text>
    <text x="${padLeft + chartW}" y="${H - 16}" text-anchor="end" font-family="DejaVu Sans Mono, monospace" font-size="10" fill="#6b7385">${esc(lastBarDate)}</text>
  </svg>
  `;

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: W },
  });
  return Buffer.from(resvg.render().asPng());
}
