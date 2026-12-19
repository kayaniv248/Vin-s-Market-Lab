import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { Resvg } from '@resvg/resvg-js';
import type {
  PostMarketAnalysisResponse,
  PostMarketOutcome,
  PostMarketStockAverage,
  PostMarketTradeAudit,
} from '../src/types/market.ts';
import { EMBEDDED_FONTS } from './embeddedFonts.ts';

export interface PostMarketStockGroup {
  contractLabel: string;
  rows: PostMarketTradeAudit[];
  avg?: PostMarketStockAverage;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = path.resolve(__dirname, 'fonts');

let cachedFontFiles: string[] | null = null;

function resolveReliableFontFiles(): string[] {
  if (cachedFontFiles && cachedFontFiles.every((f) => fs.existsSync(f))) {
    return cachedFontFiles;
  }

  const diskPaths = EMBEDDED_FONTS.map((f) => path.join(FONTS_DIR, f.filename));
  if (diskPaths.every((p) => fs.existsSync(p))) {
    cachedFontFiles = diskPaths;
    return cachedFontFiles;
  }

  // Fallback for single-file server bundles / Cloud Run where server/fonts/*.ttf isn't copied:
  // materialize the embedded fonts directly into writable os.tmpdir()
  const tmpDir = path.join(os.tmpdir(), 'vins-market-fonts');
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpPaths: string[] = [];
    for (const f of EMBEDDED_FONTS) {
      const target = path.join(tmpDir, f.filename);
      if (!fs.existsSync(target) || fs.statSync(target).size < 1000) {
        fs.writeFileSync(target, Buffer.from(f.base64, 'base64'));
      }
      tmpPaths.push(target);
    }
    cachedFontFiles = tmpPaths;
    return cachedFontFiles;
  } catch {
    return diskPaths.filter((p) => fs.existsSync(p));
  }
}

const FONT_SANS = 'DejaVu Sans';
const FONT_MONO = 'DejaVu Sans Mono';

function escXml(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function fmtInrNum(n: number): string {
  const rounded = Math.round(n * 100) / 100;
  return `₹${rounded.toLocaleString('en-IN', {
    minimumFractionDigits: rounded >= 1000 ? 1 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtSignedInr(n: number): string {
  const abs = Math.abs(Math.round(n)).toLocaleString('en-IN');
  if (n > 0) return `+₹${abs}`;
  if (n < 0) return `-₹${abs}`;
  return '₹0';
}

function fmtCompactPrice(n: number): string {
  return n >= 1000
    ? `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}`
    : `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function truncateText(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return `${str.slice(0, Math.max(1, maxLen - 1))}…`;
}

function outcomeColors(outcome: PostMarketOutcome): { bg: string; fg: string; border: string; short: string } {
  switch (outcome) {
    case 'TARGET_2':
      return { bg: '#dcfce7', fg: '#166534', border: '#86efac', short: 'T2 HIT' };
    case 'TARGET_1':
      return { bg: '#e8f6ee', fg: '#17603a', border: '#b7e0c6', short: 'T1 HIT' };
    case 'PROFIT':
      return { bg: '#ecfdf5', fg: '#15803d', border: '#bbf7d0', short: 'PROFIT' };
    case 'SL_HIT':
      return { bg: '#fee2e2', fg: '#b42336', border: '#fca5a5', short: 'SL HIT' };
    case 'LOSS':
      return { bg: '#fef2f2', fg: '#c93348', border: '#fecaca', short: 'LOSS' };
    default:
      return { bg: '#f1f5f9', fg: '#475569', border: '#cbd5e1', short: 'FLAT' };
  }
}

function renderSvgToPng(svg: string): Buffer {
  const fontFiles = resolveReliableFontFiles();
  const resvg = new Resvg(svg, {
    background: '#f4f6f9',
    textRendering: 1,
    font: {
      fontFiles,
      loadSystemFonts: fontFiles.length === 0,
      defaultFontFamily: 'DejaVu Sans',
      sansSerifFamily: 'DejaVu Sans',
      monospaceFamily: 'DejaVu Sans Mono',
    },
  });
  return Buffer.from(resvg.render().asPng());
}

export function groupTradesByContract(analysis: PostMarketAnalysisResponse): PostMarketStockGroup[] {
  const avgByContract = new Map<string, PostMarketStockAverage>();
  for (const avg of analysis.stockAverages) {
    avgByContract.set(avg.contractLabel, avg);
  }

  const map = new Map<string, PostMarketTradeAudit[]>();
  for (const t of analysis.trades) {
    const arr = map.get(t.contractLabel) || [];
    arr.push(t);
    map.set(t.contractLabel, arr);
  }

  const groups: PostMarketStockGroup[] = [];
  for (const [contractLabel, rows] of map.entries()) {
    groups.push({
      contractLabel,
      rows,
      avg: avgByContract.get(contractLabel),
    });
  }
  return groups;
}

export function renderPostMarketSummaryPng(
  analysis: PostMarketAnalysisResponse,
  groups: PostMarketStockGroup[]
): Buffer {
  const W = 1200;
  const s = analysis.summary;
  const twoCol = groups.length > 16;
  const maxShown = twoCol ? 60 : 16;
  const shownGroups = groups.slice(0, maxShown);
  const overflowCount = Math.max(0, groups.length - shownGroups.length);
  const rowsInTable = twoCol ? Math.ceil(shownGroups.length / 2) : shownGroups.length;
  const rowH = twoCol ? 34 : 38;
  const tableHeaderY = 304;
  const tableBodyY = tableHeaderY + 34;
  const tableHeight = Math.max(1, rowsInTable) * rowH;
  const overflowBarH = overflowCount > 0 ? 30 : 0;
  const footerY = tableBodyY + tableHeight + overflowBarH + 18;
  const H = footerY + 52;

  const netPos = s.totalOneLotPnl >= 0;
  const pfLabel = s.profitFactor != null ? `${s.profitFactor.toFixed(2)}x` : '—';

  const kpis: { label: string; value: string; sub: string; valColor: string; accent: string }[] = [
    {
      label: 'RECOMMENDED',
      value: String(s.uniqueInstruments),
      sub: `${s.totalAlerts} rows · ${s.stocksCount} Stk / ${s.optionsCount} Opt`,
      valColor: '#141a26',
      accent: '#141a26',
    },
    {
      label: 'SUCCEEDED',
      value: String(s.succeededCount),
      sub: `Tgt ${s.targetsHit} · Stk ${s.succeededStocks} / Opt ${s.succeededOptions}`,
      valColor: '#17603a',
      accent: '#16a34a',
    },
    {
      label: 'FAILED',
      value: String(s.failedCount),
      sub: `SL ${s.slHit} · Stk ${s.failedStocks} / Opt ${s.failedOptions}`,
      valColor: '#b42336',
      accent: '#dc2626',
    },
    {
      label: 'OPEN / FLAT',
      value: String(s.openFlatCount),
      sub: s.reentryCount > 0 ? `Includes ${s.reentryCount} Re-Entries` : 'No SL or Target yet',
      valColor: '#475569',
      accent: '#64748b',
    },
    {
      label: 'WIN RATE',
      value: `${s.winRate.toFixed(0)}%`,
      sub: `Profit Factor: ${pfLabel}`,
      valColor: s.winRate >= 50 ? '#17603a' : '#b42336',
      accent: '#2563eb',
    },
    {
      label: 'NET 1-LOT P&L',
      value: fmtSignedInr(s.totalOneLotPnl),
      sub: `Avg ${fmtSignedInr(s.avgPnlPerTrade)} / trade`,
      valColor: netPos ? '#17603a' : '#b42336',
      accent: netPos ? '#16a34a' : '#dc2626',
    },
  ];

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`
  );
  parts.push(`<rect width="${W}" height="${H}" fill="#f4f6f9"/>`);

  // Top Header Banner
  parts.push(`<rect x="0" y="0" width="${W}" height="86" fill="#141a26"/>`);
  parts.push(`<rect x="0" y="82" width="${W}" height="4" fill="#1b8a4b"/>`);
  parts.push(
    `<text x="32" y="38" font-family="${FONT_SANS}" font-size="24" font-weight="700" fill="#ffffff">VIN'S MARKET · POST-MARKET 1-LOT SUMMARY</text>`
  );
  parts.push(
    `<text x="32" y="64" font-family="${FONT_SANS}" font-size="13" fill="#94a3b8">Full day equity &amp; F&amp;O 1-lot scorecard · Individual stock &amp; option breakdown images follow below</text>`
  );
  parts.push(
    `<rect x="932" y="20" width="236" height="44" rx="6" fill="#1e293b" stroke="#334155" stroke-width="1"/>`
  );
  parts.push(
    `<text x="1050" y="39" text-anchor="middle" font-family="${FONT_MONO}" font-size="13" font-weight="700" fill="#f8fafc">${escXml(analysis.sessionDate)} · 4:00 PM IST</text>`
  );
  parts.push(
    `<text x="1050" y="56" text-anchor="middle" font-family="${FONT_SANS}" font-size="11" fill="#86efac">Feed: ${escXml(analysis.source.toUpperCase())} · 1-Lot Audit</text>`
  );

  // 6 KPI Cards
  const cardW = 179;
  const cardGap = 12;
  for (let i = 0; i < kpis.length; i++) {
    const k = kpis[i];
    const x = 32 + i * (cardW + cardGap);
    parts.push(
      `<rect x="${x}" y="102" width="${cardW}" height="98" rx="6" fill="#ffffff" stroke="#d9dee6" stroke-width="1"/>`
    );
    parts.push(`<rect x="${x}" y="102" width="${cardW}" height="3" rx="2" fill="${k.accent}"/>`);
    parts.push(
      `<text x="${x + 12}" y="125" font-family="${FONT_SANS}" font-size="10.5" font-weight="700" fill="#64748b">${escXml(k.label)}</text>`
    );
    parts.push(
      `<text x="${x + 12}" y="160" font-family="${FONT_MONO}" font-size="${k.value.length > 9 ? '18' : '23'}" font-weight="700" fill="${k.valColor}">${escXml(k.value)}</text>`
    );
    parts.push(
      `<text x="${x + 12}" y="186" font-family="${FONT_SANS}" font-size="10.5" fill="#64748b">${escXml(truncateText(k.sub, 27))}</text>`
    );
  }

  // Category & Best/Worst Strip
  parts.push(
    `<rect x="32" y="214" width="1136" height="44" rx="6" fill="#ffffff" stroke="#d9dee6" stroke-width="1"/>`
  );
  const catText = analysis.byCategory
    .slice(0, 4)
    .map((c) => `${c.label}: ${c.trades} (${c.wins}W/${c.losses}L ${fmtSignedInr(c.netPnl)})`)
    .join('   ·   ');
  parts.push(
    `<text x="46" y="241" font-family="${FONT_SANS}" font-size="12" font-weight="600" fill="#334155">${escXml(
      catText || 'All recommended intraday & option calls audited on 1 lot'
    )}</text>`
  );

  // Ledger Section Title
  parts.push(
    `<text x="32" y="288" font-family="${FONT_SANS}" font-size="14" font-weight="700" fill="#141a26">ALL RECOMMENDED INSTRUMENTS (${groups.length}) · ORDERED A–Z</text>`
  );
  parts.push(
    `<text x="1168" y="288" text-anchor="end" font-family="${FONT_SANS}" font-size="12" fill="#64748b">Summary view — full SL / T1 / T2 hit timestamps on each stock image next</text>`
  );

  // Outer Ledger Container
  parts.push(
    `<rect x="32" y="${tableHeaderY}" width="1136" height="${34 + tableHeight + overflowBarH}" rx="6" fill="#ffffff" stroke="#d9dee6" stroke-width="1"/>`
  );

  const renderLedgerRow = (
    g: PostMarketStockGroup,
    idx: number,
    colX: number,
    colW: number,
    rowY: number,
    compact: boolean
  ) => {
    const first = g.rows[0];
    const last = g.rows[g.rows.length - 1];
    const netPnl = g.rows.reduce((acc, r) => acc + r.oneLotPnl, 0);
    const wins = g.rows.filter((r) => r.outcome === 'TARGET_2' || r.outcome === 'TARGET_1' || r.outcome === 'PROFIT' || r.oneLotPnl > 0).length;
    const losses = g.rows.filter((r) => r.outcome === 'SL_HIT' || r.outcome === 'LOSS' || r.oneLotPnl < 0).length;

    // Pick representative outcome for summary badge
    let badge = outcomeColors(last.outcome);
    let timeHint =
      last.t2HitTime || last.t1HitTime || last.slHitTime || '';
    if (g.rows.length > 1) {
      const anyT2 = g.rows.find((r) => r.outcome === 'TARGET_2');
      const anyT1 = g.rows.find((r) => r.outcome === 'TARGET_1');
      if (anyT2) {
        badge = outcomeColors('TARGET_2');
        timeHint = anyT2.t2HitTime || '';
      } else if (anyT1) {
        badge = outcomeColors('TARGET_1');
        timeHint = anyT1.t1HitTime || '';
      }
    }
    const cleanTime = timeHint ? timeHint.replace(' IST', '') : '';
    const outcomeText = cleanTime ? `${badge.short} ${cleanTime}` : badge.short;

    if (idx % 2 === 1) {
      parts.push(`<rect x="${colX + 1}" y="${rowY}" width="${colW - 2}" height="${rowH}" fill="#f8fafc"/>`);
    }
    parts.push(`<line x1="${colX}" y1="${rowY + rowH}" x2="${colX + colW}" y2="${rowY + rowH}" stroke="#eef1f5" stroke-width="1"/>`);

    const midY = rowY + Math.round(rowH * 0.63);
    const sideColor = first.side === 'BUY' ? '#17603a' : '#b42336';
    const sideLabel = first.side === 'BUY' ? 'B' : 'S';
    const pnlColor = netPnl > 0 ? '#17603a' : netPnl < 0 ? '#b42336' : '#475569';

    if (compact) {
      // Width 568px
      parts.push(
        `<text x="${colX + 12}" y="${midY}" font-family="${FONT_MONO}" font-size="11.5" fill="#64748b">${idx + 1}.</text>`
      );
      parts.push(
        `<text x="${colX + 44}" y="${midY}" font-family="${FONT_SANS}" font-size="12" font-weight="700" fill="#141a26">${escXml(truncateText(g.contractLabel, 19))}</text>`
      );
      const legText = g.rows.length > 1 ? `${sideLabel} · ${g.rows.length}x (${wins}W/${losses}L)` : first.side;
      parts.push(
        `<text x="${colX + 258}" y="${midY}" font-family="${FONT_MONO}" font-size="11" font-weight="700" fill="${sideColor}">${escXml(legText)}</text>`
      );
      parts.push(
        `<text x="${colX + 448}" y="${midY}" text-anchor="end" font-family="${FONT_MONO}" font-size="11" font-weight="700" fill="${badge.fg}">${escXml(outcomeText)}</text>`
      );
      parts.push(
        `<text x="${colX + colW - 14}" y="${midY}" text-anchor="end" font-family="${FONT_MONO}" font-size="12" font-weight="700" fill="${pnlColor}">${escXml(fmtSignedInr(netPnl))}</text>`
      );
    } else {
      // Full width 1136px
      parts.push(
        `<text x="${colX + 16}" y="${midY}" font-family="${FONT_MONO}" font-size="12" fill="#64748b">${idx + 1}.</text>`
      );
      parts.push(
        `<text x="${colX + 54}" y="${midY}" font-family="${FONT_SANS}" font-size="13" font-weight="700" fill="#141a26">${escXml(truncateText(g.contractLabel, 24))}</text>`
      );
      parts.push(
        `<text x="${colX + 340}" y="${midY}" font-family="${FONT_MONO}" font-size="12" font-weight="700" fill="${sideColor}">${escXml(first.side)}${g.rows.length > 1 ? ` · ${g.rows.length} rows (${wins}W/${losses}L)` : ''}</text>`
      );
      parts.push(
        `<text x="${colX + 610}" y="${midY}" text-anchor="end" font-family="${FONT_MONO}" font-size="12.5" fill="#334155">Open ${escXml(fmtCompactPrice(g.avg ? g.avg.avgEntryPrice : first.entryPrice))}</text>`
      );
      parts.push(
        `<text x="${colX + 805}" y="${midY}" text-anchor="end" font-family="${FONT_MONO}" font-size="12.5" fill="#334155">Exit ${escXml(fmtCompactPrice(g.avg ? g.avg.avgExitPrice : last.exitPrice))}</text>`
      );
      parts.push(
        `<text x="${colX + 965}" y="${midY}" text-anchor="end" font-family="${FONT_MONO}" font-size="12" font-weight="700" fill="${badge.fg}">${escXml(outcomeText)}</text>`
      );
      parts.push(
        `<text x="${colX + colW - 18}" y="${midY}" text-anchor="end" font-family="${FONT_MONO}" font-size="13" font-weight="700" fill="${pnlColor}">${escXml(fmtSignedInr(netPnl))}</text>`
      );
    }
  };

  if (twoCol) {
    // 2 columns: left 568px, right 568px
    for (const startX of [32, 600]) {
      parts.push(`<rect x="${startX}" y="${tableHeaderY}" width="568" height="34" fill="#f1f5f9"/>`);
      parts.push(
        `<text x="${startX + 12}" y="${tableHeaderY + 21}" font-family="${FONT_SANS}" font-size="10.5" font-weight="700" fill="#475569">#</text>`
      );
      parts.push(
        `<text x="${startX + 44}" y="${tableHeaderY + 21}" font-family="${FONT_SANS}" font-size="10.5" font-weight="700" fill="#475569">INSTRUMENT</text>`
      );
      parts.push(
        `<text x="${startX + 258}" y="${tableHeaderY + 21}" font-family="${FONT_SANS}" font-size="10.5" font-weight="700" fill="#475569">SIDE / LEGS</text>`
      );
      parts.push(
        `<text x="${startX + 448}" y="${tableHeaderY + 21}" text-anchor="end" font-family="${FONT_SANS}" font-size="10.5" font-weight="700" fill="#475569">RESULT</text>`
      );
      parts.push(
        `<text x="${startX + 554}" y="${tableHeaderY + 21}" text-anchor="end" font-family="${FONT_SANS}" font-size="10.5" font-weight="700" fill="#475569">1-LOT P&amp;L</text>`
      );
    }
    parts.push(`<line x1="600" y1="${tableHeaderY}" x2="600" y2="${tableBodyY + tableHeight}" stroke="#cbd5e1" stroke-width="1.5"/>`);
    parts.push(`<line x1="32" y1="${tableBodyY}" x2="1168" y2="${tableBodyY}" stroke="#cbd5e1" stroke-width="1"/>`);

    for (let idx = 0; idx < shownGroups.length; idx++) {
      const isRight = idx >= rowsInTable;
      const rIdx = isRight ? idx - rowsInTable : idx;
      const colX = isRight ? 600 : 32;
      renderLedgerRow(shownGroups[idx], idx, colX, 568, tableBodyY + rIdx * rowH, true);
    }
  } else {
    parts.push(`<rect x="32" y="${tableHeaderY}" width="1136" height="34" rx="6" fill="#f1f5f9"/>`);
    parts.push(`<text x="48" y="${tableHeaderY + 21}" font-family="${FONT_SANS}" font-size="11" font-weight="700" fill="#475569">#</text>`);
    parts.push(`<text x="86" y="${tableHeaderY + 21}" font-family="${FONT_SANS}" font-size="11" font-weight="700" fill="#475569">INSTRUMENT</text>`);
    parts.push(`<text x="372" y="${tableHeaderY + 21}" font-family="${FONT_SANS}" font-size="11" font-weight="700" fill="#475569">SIDE / ROWS</text>`);
    parts.push(`<text x="642" y="${tableHeaderY + 21}" text-anchor="end" font-family="${FONT_SANS}" font-size="11" font-weight="700" fill="#475569">OPEN</text>`);
    parts.push(`<text x="837" y="${tableHeaderY + 21}" text-anchor="end" font-family="${FONT_SANS}" font-size="11" font-weight="700" fill="#475569">EXIT</text>`);
    parts.push(`<text x="997" y="${tableHeaderY + 21}" text-anchor="end" font-family="${FONT_SANS}" font-size="11" font-weight="700" fill="#475569">OUTCOME</text>`);
    parts.push(`<text x="1150" y="${tableHeaderY + 21}" text-anchor="end" font-family="${FONT_SANS}" font-size="11" font-weight="700" fill="#475569">1-LOT P&amp;L</text>`);
    parts.push(`<line x1="32" y1="${tableBodyY}" x2="1168" y2="${tableBodyY}" stroke="#cbd5e1" stroke-width="1"/>`);

    for (let idx = 0; idx < shownGroups.length; idx++) {
      renderLedgerRow(shownGroups[idx], idx, 32, 1136, tableBodyY + idx * rowH, false);
    }
  }

  if (overflowCount > 0) {
    parts.push(
      `<text x="600" y="${tableBodyY + tableHeight + 20}" text-anchor="middle" font-family="${FONT_SANS}" font-size="11.5" font-weight="600" fill="#475569">+ ${overflowCount} more instruments shown in the individual stock cards below</text>`
    );
  }

  // Footer
  parts.push(
    `<text x="32" y="${footerY + 18}" font-family="${FONT_SANS}" font-size="12" font-weight="600" fill="#334155">Summary Image 1 of ${groups.length + 1} · Individual stock cards with Open, SL, Target 1 &amp; Target 2 hit times follow →</text>`
  );
  parts.push(
    `<text x="1168" y="${footerY + 18}" text-anchor="end" font-family="${FONT_MONO}" font-size="11.5" fill="#64748b">Vin's Market</text>`
  );
  parts.push(`</svg>`);

  return renderSvgToPng(parts.join(''));
}

export function renderStockAuditPng(params: {
  group: PostMarketStockGroup;
  indexNum: number;
  totalStocks: number;
  sessionDate: string;
}): Buffer {
  const { group, indexNum, totalStocks, sessionDate } = params;
  const { contractLabel, rows, avg } = group;
  const first = rows[0];
  const last = rows[rows.length - 1];
  const netPnl = rows.reduce((acc, r) => acc + r.oneLotPnl, 0);
  const netColor = netPnl > 0 ? '#4ade80' : netPnl < 0 ? '#f87171' : '#e2e8f0';
  const topStripe = netPnl > 0 ? '#16a34a' : netPnl < 0 ? '#dc2626' : '#475569';

  const W = 1200;
  const headerH = 92;
  const tableHeaderY = 110;
  const rowH = 62;
  const tableBodyY = tableHeaderY + 34;
  const rowsH = rows.length * rowH;
  const avgH = avg ? 52 : 0;
  const verdictH = 54;
  const H = tableBodyY + rowsH + avgH + verdictH + 22;

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`
  );
  parts.push(`<rect width="${W}" height="${H}" fill="#f4f6f9"/>`);

  // Header Banner
  parts.push(`<rect x="0" y="0" width="${W}" height="${headerH}" fill="#141a26"/>`);
  parts.push(`<rect x="0" y="${headerH - 4}" width="${W}" height="4" fill="${topStripe}"/>`);

  // Stock Index + Name + Side Pill
  const idxText = `#${indexNum}/${totalStocks}`;
  parts.push(
    `<text x="32" y="38" font-family="${FONT_MONO}" font-size="15" font-weight="700" fill="#94a3b8">${escXml(idxText)}</text>`
  );
  const titleX = 32 + idxText.length * 10 + 16;
  const safeContract = truncateText(contractLabel, 26);
  parts.push(
    `<text x="${titleX}" y="41" font-family="${FONT_SANS}" font-size="26" font-weight="700" fill="#ffffff">${escXml(safeContract)}</text>`
  );
  const sideBadgeX = titleX + safeContract.length * 16 + 18;
  const sideBg = first.side === 'BUY' ? '#16a34a' : '#dc2626';
  parts.push(`<rect x="${sideBadgeX}" y="19" width="66" height="26" rx="5" fill="${sideBg}"/>`);
  parts.push(
    `<text x="${sideBadgeX + 33}" y="37" text-anchor="middle" font-family="${FONT_SANS}" font-size="12.5" font-weight="700" fill="#ffffff">${escXml(first.side)}</text>`
  );

  // Sub-line: Sector · Lot Size · Entry Count
  const instTypeLabel =
    first.instrumentType === 'INDEX_OPT'
      ? 'Index Option'
      : first.instrumentType === 'STOCK_OPT'
        ? 'Stock Option'
        : 'NSE Equity';
  const entrySummary =
    rows.length > 1 ? `${rows.length} Entries (Incl. Sideways Re-Entry)` : '1 Entry Logged';
  parts.push(
    `<text x="32" y="70" font-family="${FONT_SANS}" font-size="13" fill="#cbd5e1">${escXml(instTypeLabel)} · ${escXml(first.sector)} · 1 Lot = ${first.lotSize} qty · ${escXml(entrySummary)}</text>`
  );

  // Right side: Net Stock P&L + Date
  parts.push(
    `<text x="1168" y="42" text-anchor="end" font-family="${FONT_MONO}" font-size="27" font-weight="700" fill="${netColor}">${escXml(fmtSignedInr(netPnl))}</text>`
  );
  parts.push(
    `<text x="1168" y="69" text-anchor="end" font-family="${FONT_SANS}" font-size="12.5" fill="#94a3b8">${escXml(sessionDate)} · 4:00 PM IST · Stock Net 1-Lot P&amp;L</text>`
  );

  // Main Table Card
  const cardH = 34 + rowsH + avgH;
  parts.push(
    `<rect x="32" y="${tableHeaderY}" width="1136" height="${cardH}" rx="6" fill="#ffffff" stroke="#d9dee6" stroke-width="1"/>`
  );

  // Table Columns Header
  parts.push(`<rect x="32" y="${tableHeaderY}" width="1136" height="34" rx="6" fill="#f1f5f9"/>`);
  parts.push(`<line x1="32" y1="${tableBodyY}" x2="1168" y2="${tableBodyY}" stroke="#cbd5e1" stroke-width="1"/>`);

  const colHeaders: { label: string; x: number; anchor: 'start' | 'end' }[] = [
    { label: 'LEG & ENTRY TIME', x: 48, anchor: 'start' },
    { label: 'OPEN PRICE', x: 280, anchor: 'end' },
    { label: 'STOP LOSS (TIME)', x: 438, anchor: 'end' },
    { label: 'TARGET 1 (TIME)', x: 602, anchor: 'end' },
    { label: 'TARGET 2 (TIME)', x: 766, anchor: 'end' },
    { label: 'EXIT PRICE', x: 882, anchor: 'end' },
    { label: '1-LOT P&L', x: 1030, anchor: 'end' },
    { label: 'RESULT', x: 1152, anchor: 'end' },
  ];
  for (const ch of colHeaders) {
    parts.push(
      `<text x="${ch.x}" y="${tableHeaderY + 21}" text-anchor="${ch.anchor}" font-family="${FONT_SANS}" font-size="11" font-weight="700" fill="#475569">${escXml(ch.label)}</text>`
    );
  }

  // Trade Rows
  for (let i = 0; i < rows.length; i++) {
    const t = rows[i];
    const y = tableBodyY + i * rowH;
    const rowBg = i % 2 === 1 ? '#f8fafc' : '#ffffff';
    parts.push(`<rect x="33" y="${y}" width="1134" height="${rowH}" fill="${rowBg}"/>`);
    parts.push(`<line x1="32" y1="${y + rowH}" x2="1168" y2="${y + rowH}" stroke="#eef1f5" stroke-width="1"/>`);

    const line1Y = y + 26;
    const line2Y = y + 47;

    // Col 1: Leg & Recommended Time
    const legTitle = t.isReentry ? `Leg #${t.legNumber} · RE-ENTRY` : `Leg #${t.legNumber} · Initial Call`;
    const legColor = t.isReentry ? '#b45309' : '#141a26';
    parts.push(
      `<text x="48" y="${line1Y}" font-family="${FONT_SANS}" font-size="13" font-weight="700" fill="${legColor}">${escXml(legTitle)}</text>`
    );
    parts.push(
      `<text x="48" y="${line2Y}" font-family="${FONT_MONO}" font-size="11.5" fill="#64748b">Entry @ ${escXml(t.recommendedAtIst)}</text>`
    );

    // Col 2: Open Price
    parts.push(
      `<text x="280" y="${line1Y}" text-anchor="end" font-family="${FONT_MONO}" font-size="14" font-weight="700" fill="#141a26">${escXml(fmtInrNum(t.entryPrice))}</text>`
    );
    parts.push(
      `<text x="280" y="${line2Y}" text-anchor="end" font-family="${FONT_SANS}" font-size="11" fill="#64748b">${t.lotSize} qty</text>`
    );

    // Col 3: Stop Loss + Hit Time
    parts.push(
      `<text x="438" y="${line1Y}" text-anchor="end" font-family="${FONT_MONO}" font-size="13.5" font-weight="700" fill="${t.slHitTime ? '#b42336' : '#334155'}">${escXml(fmtInrNum(t.stopLoss))}</text>`
    );
    parts.push(
      `<text x="438" y="${line2Y}" text-anchor="end" font-family="${FONT_MONO}" font-size="11.5" font-weight="${t.slHitTime ? '700' : '400'}" fill="${t.slHitTime ? '#b42336' : '#94a3b8'}">${t.slHitTime ? `Hit ${escXml(t.slHitTime)}` : 'Not Hit'}</text>`
    );

    // Col 4: Target 1 + Hit Time (never hit if SL hit first)
    const t1Blocked = Boolean(t.slHitTime);
    parts.push(
      `<text x="602" y="${line1Y}" text-anchor="end" font-family="${FONT_MONO}" font-size="13.5" font-weight="700" fill="${t.t1HitTime ? '#17603a' : t1Blocked ? '#94a3b8' : '#334155'}">${escXml(fmtInrNum(t.target1))}</text>`
    );
    parts.push(
      `<text x="602" y="${line2Y}" text-anchor="end" font-family="${FONT_MONO}" font-size="11.5" font-weight="${t.t1HitTime ? '700' : '400'}" fill="${t.t1HitTime ? '#17603a' : '#94a3b8'}">${t1Blocked ? '— (SL Hit)' : t.t1HitTime ? `Hit ${escXml(t.t1HitTime)}` : 'Pending'}</text>`
    );

    // Col 5: Target 2 + Hit Time
    const t2Blocked = Boolean(t.slHitTime);
    parts.push(
      `<text x="766" y="${line1Y}" text-anchor="end" font-family="${FONT_MONO}" font-size="13.5" font-weight="700" fill="${t.t2HitTime ? '#17603a' : t2Blocked ? '#94a3b8' : '#334155'}">${escXml(fmtInrNum(t.target2))}</text>`
    );
    parts.push(
      `<text x="766" y="${line2Y}" text-anchor="end" font-family="${FONT_MONO}" font-size="11.5" font-weight="${t.t2HitTime ? '700' : '400'}" fill="${t.t2HitTime ? '#17603a' : '#94a3b8'}">${t2Blocked ? '— (SL Hit)' : t.t2HitTime ? `Hit ${escXml(t.t2HitTime)}` : 'Pending'}</text>`
    );

    // Col 6: Exit Price
    parts.push(
      `<text x="882" y="${line1Y}" text-anchor="end" font-family="${FONT_MONO}" font-size="13.5" font-weight="700" fill="#141a26">${escXml(fmtInrNum(t.exitPrice))}</text>`
    );
    parts.push(
      `<text x="882" y="${line2Y}" text-anchor="end" font-family="${FONT_MONO}" font-size="11" fill="#64748b">${t.pointsMove >= 0 ? '+' : ''}${t.pointsMove.toFixed(2)} pts</text>`
    );

    // Col 7: 1-Lot P&L + %
    const pColor = t.oneLotPnl > 0 ? '#17603a' : t.oneLotPnl < 0 ? '#b42336' : '#475569';
    parts.push(
      `<text x="1030" y="${line1Y}" text-anchor="end" font-family="${FONT_MONO}" font-size="14" font-weight="700" fill="${pColor}">${escXml(fmtSignedInr(t.oneLotPnl))}</text>`
    );
    parts.push(
      `<text x="1030" y="${line2Y}" text-anchor="end" font-family="${FONT_MONO}" font-size="11.5" fill="${pColor}">${t.pctMove >= 0 ? '+' : ''}${t.pctMove.toFixed(2)}%</text>`
    );

    // Col 8: Outcome Pill
    const oc = outcomeColors(t.outcome);
    parts.push(
      `<rect x="1062" y="${y + 17}" width="90" height="28" rx="5" fill="${oc.bg}" stroke="${oc.border}" stroke-width="1"/>`
    );
    parts.push(
      `<text x="1107" y="${y + 36}" text-anchor="middle" font-family="${FONT_SANS}" font-size="11.5" font-weight="700" fill="${oc.fg}">${escXml(oc.short)}</text>`
    );
  }

  // Per-Stock Average Row (if >= 2 legs)
  if (avg) {
    const avgY = tableBodyY + rowsH;
    parts.push(`<rect x="33" y="${avgY}" width="1134" height="${avgH}" fill="#fffbeb"/>`);
    parts.push(`<line x1="32" y1="${avgY + avgH}" x2="1168" y2="${avgY + avgH}" stroke="#fde68a" stroke-width="1"/>`);
    const textY = avgY + 31;
    parts.push(
      `<text x="48" y="${textY}" font-family="${FONT_SANS}" font-size="12.5" font-weight="700" fill="#92400e">STOCK AVG (${avg.rowCount} rows · ${avg.wins}W / ${avg.losses}L)</text>`
    );
    parts.push(
      `<text x="380" y="${textY}" font-family="${FONT_MONO}" font-size="12.5" font-weight="700" fill="#78350f">Avg Open: ${escXml(fmtInrNum(avg.avgEntryPrice))}</text>`
    );
    parts.push(
      `<text x="610" y="${textY}" font-family="${FONT_MONO}" font-size="12.5" font-weight="700" fill="#78350f">Avg Exit: ${escXml(fmtInrNum(avg.avgExitPrice))}</text>`
    );
    const avgColor = avg.avgOneLotPnl >= 0 ? '#17603a' : '#b42336';
    parts.push(
      `<text x="860" y="${textY}" font-family="${FONT_MONO}" font-size="12.5" font-weight="700" fill="${avgColor}">Avg/Row: ${escXml(fmtSignedInr(avg.avgOneLotPnl))} (${avg.avgPctMove >= 0 ? '+' : ''}${avg.avgPctMove.toFixed(1)}%)</text>`
    );
    const totColor = avg.totalOneLotPnl >= 0 ? '#17603a' : '#b42336';
    parts.push(
      `<text x="1152" y="${textY}" text-anchor="end" font-family="${FONT_MONO}" font-size="13.5" font-weight="700" fill="${totColor}">Net: ${escXml(fmtSignedInr(avg.totalOneLotPnl))}</text>`
    );
  }

  // Bottom Verdict & Day Range Strip
  const verdictY = tableBodyY + rowsH + avgH + 14;
  parts.push(
    `<rect x="32" y="${verdictY}" width="1136" height="40" rx="6" fill="#ffffff" stroke="#d9dee6" stroke-width="1"/>`
  );
  const rightMeta =
    first.dayHigh != null && first.dayLow != null
      ? `H ${fmtInrNum(first.dayHigh)} · L ${fmtInrNum(first.dayLow)} · Close ${fmtInrNum(last.currentPrice)}`
      : `Close ${fmtInrNum(last.currentPrice)}`;
  const verdictDisplay = truncateText(last.verdictNote, 96);
  parts.push(
    `<text x="48" y="${verdictY + 25}" font-family="${FONT_SANS}" font-size="12" font-weight="600" fill="#334155">${escXml(verdictDisplay)}</text>`
  );
  parts.push(
    `<text x="1152" y="${verdictY + 25}" text-anchor="end" font-family="${FONT_MONO}" font-size="11.5" fill="#64748b">${escXml(rightMeta)}</text>`
  );
  parts.push(`</svg>`);

  return renderSvgToPng(parts.join(''));
}
