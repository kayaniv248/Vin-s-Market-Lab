import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { SwingLabSummary, SwingRadarItem } from '../types/market';
import { authFetch } from '../utils/auth';
import { fmtInr, fmtNum, fmtPct, moveTone } from '../utils/format';

interface SwingLabViewProps {
  onSelectSymbol: (sym: string, tf?: string, strat?: string, exit?: string) => void;
}

function EquityCurveChart({
  points,
}: {
  points: { date: string; system: number; nifty: number; cash: boolean }[];
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (points.length < 2) {
    return (
      <div className="flex h-56 items-center justify-center text-xs text-[#6b7385]">
        Insufficient daily history to render equity curve.
      </div>
    );
  }

  const w = 720;
  const h = 230;
  const padL = 44;
  const padR = 12;
  const padT = 14;
  const padB = 26;
  const innerW = w - padL - padR;
  const innerH = h - padT - padB;

  const vals = points.flatMap((p) => [p.system, p.nifty]);
  const minV = Math.min(...vals) * 0.96;
  const maxV = Math.max(...vals) * 1.04;
  const span = maxV - minV || 1;

  const xOf = (i: number) => padL + (i / (points.length - 1)) * innerW;
  const yOf = (v: number) => padT + (1 - (v - minV) / span) * innerH;

  const sysPath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p.system).toFixed(1)}`)
    .join(' ');
  const nifPath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p.nifty).toFixed(1)}`)
    .join(' ');

  // Group contiguous cash segments for subtle shading
  const cashSpans: { x1: number; x2: number }[] = [];
  let start: number | null = null;
  for (let i = 0; i < points.length; i++) {
    if (points[i].cash && start === null) start = i;
    if ((!points[i].cash || i === points.length - 1) && start !== null) {
      cashSpans.push({ x1: xOf(start), x2: xOf(i) });
      start = null;
    }
  }

  const ticks = 4;
  const yTicks = Array.from({ length: ticks + 1 }, (_, i) => minV + (span * i) / ticks);
  const activePt = hoverIdx !== null ? points[hoverIdx] : points[points.length - 1];

  return (
    <div className="mt-2">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-4 text-[#525b6e]">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-3.5 bg-[#1b8a4b]" />
            VCP System
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-3.5 bg-[#6b7385]" />
            Nifty 50
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-3 border border-dashed border-[#c3c9d4] bg-[#f1f3f7]" />
            Cash periods
          </span>
        </div>
        {activePt && (
          <div className="font-mono text-[11px] tabular-nums text-[#141a26]">
            {activePt.date} · System <strong className="text-[#1b8a4b]">{activePt.system.toFixed(0)}</strong> · Nifty{' '}
            <strong>{activePt.nifty.toFixed(0)}</strong>
          </div>
        )}
      </div>

      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="h-56 w-full select-none"
        onMouseLeave={() => setHoverIdx(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const relX = ((e.clientX - rect.left) / rect.width) * w;
          const idx = Math.round(((relX - padL) / innerW) * (points.length - 1));
          if (idx >= 0 && idx < points.length) setHoverIdx(idx);
        }}
      >
        {/* Cash period bands */}
        {cashSpans.map((sp, i) => (
          <rect
            key={i}
            x={sp.x1}
            y={padT}
            width={Math.max(1, sp.x2 - sp.x1)}
            height={innerH}
            fill="#f1f3f7"
          />
        ))}

        {/* Grid lines */}
        {yTicks.map((val, i) => {
          const y = yOf(val);
          return (
            <g key={i}>
              <line x1={padL} y1={y} x2={w - padR} y2={y} stroke="#eef1f5" strokeWidth="1" />
              <text
                x={padL - 6}
                y={y + 3.5}
                textAnchor="end"
                className="fill-[#6b7385] text-[10px] font-mono"
              >
                {Math.round(val)}
              </text>
            </g>
          );
        })}

        {/* X axis start / mid / end dates */}
        {[0, Math.floor(points.length / 2), points.length - 1].map((idx) => (
          <text
            key={idx}
            x={xOf(idx)}
            y={h - 6}
            textAnchor={idx === 0 ? 'start' : idx === points.length - 1 ? 'end' : 'middle'}
            className="fill-[#6b7385] text-[10px] font-mono"
          >
            {points[idx].date.slice(0, 7)}
          </text>
        ))}

        <path d={nifPath} fill="none" stroke="#8a93a6" strokeWidth="1.6" />
        <path d={sysPath} fill="none" stroke="#1b8a4b" strokeWidth="2.2" />

        {hoverIdx !== null && (
          <g>
            <line
              x1={xOf(hoverIdx)}
              y1={padT}
              x2={xOf(hoverIdx)}
              y2={padT + innerH}
              stroke="#2563eb"
              strokeDasharray="3 3"
              strokeWidth="1"
            />
            <circle cx={xOf(hoverIdx)} cy={yOf(points[hoverIdx].system)} r="3.5" fill="#1b8a4b" />
            <circle cx={xOf(hoverIdx)} cy={yOf(points[hoverIdx].nifty)} r="3" fill="#6b7385" />
          </g>
        )}
      </svg>
    </div>
  );
}

function RadarColumn({
  title,
  subtitle,
  items,
  tone,
  emptyText,
  onPick,
}: {
  title: string;
  subtitle: string;
  items: SwingRadarItem[];
  tone: 'blue' | 'green' | 'neutral';
  emptyText: string;
  onPick: (sym: string) => void;
}) {
  return (
    <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
      <div className="flex items-baseline justify-between border-b border-[#eef1f5] pb-2.5">
        <h3 className="font-display text-lg font-bold text-[#141a26]">{title}</h3>
        <span className="font-mono text-xs text-[#6b7385] tabular-nums">{items.length}</span>
      </div>
      <p className="mt-1 text-[11px] text-[#6b7385]">{subtitle}</p>

      {!items.length ? (
        <p className="py-6 text-xs text-[#6b7385]">{emptyText}</p>
      ) : (
        <div className="mt-2 max-h-80 divide-y divide-[#f1f3f7] overflow-y-auto">
          {items.map((item) => {
            const distBar = Math.max(0, Math.min(100, 100 - item.distPct * 12));
            return (
              <button
                key={item.sym}
                onClick={() => onPick(item.sym)}
                className="block w-full py-2.5 text-left transition-colors hover:bg-[#f4f7fc]"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <div className="min-w-0">
                    <span className="text-xs font-bold text-[#141a26]">{item.sym}</span>
                    <span className="ml-2 text-[11px] text-[#6b7385]">{item.sector}</span>
                  </div>
                  <div className="font-mono text-xs font-semibold text-[#141a26] tabular-nums">
                    {fmtInr(item.close)}
                  </div>
                </div>

                <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 font-mono text-[11px] text-[#525b6e] tabular-nums">
                  <span>
                    Trig <strong className={tone === 'blue' ? 'text-[#2563eb]' : 'text-[#141a26]'}>{fmtInr(item.trigger)}</strong>
                  </span>
                  <span>Stop {fmtInr(item.stop)}</span>
                  <span className="text-[#1b8a4b]">3R {fmtInr(item.target)}</span>
                </div>

                <div className="mt-1 flex items-center justify-between font-mono text-[10.5px] text-[#6b7385] tabular-nums">
                  <span>Risk {item.riskPct.toFixed(1)}% · Dist {item.distPct.toFixed(1)}%</span>
                  <span className={moveTone(item.rs63)}>RS63 {fmtPct(item.rs63, 1)}</span>
                </div>

                {item.state === 'FORMING' && (
                  <div className="mt-1.5 h-1 w-full overflow-hidden rounded-xs bg-[#eef1f5]">
                    <div className="h-full bg-[#2563eb]" style={{ width: `${distBar}%` }} />
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function SwingLabView({ onSelectSymbol }: SwingLabViewProps) {
  const [data, setData] = useState<SwingLabSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    setError(null);
    authFetch('/api/lab/swing')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: SwingLabSummary) => {
        setData(d);
        setLoading(false);
      })
      .catch((err) => {
        setError(err.message);
        setLoading(false);
      });
  };

  useEffect(() => {
    load();
  }, []);

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="rounded-lg border border-[#d9dee6] bg-white p-6">
          <p className="font-display text-xl font-bold text-[#141a26]">Running 5-Year NSE Swing Backtest &amp; VCP Radar…</p>
          <p className="mt-1 text-xs text-[#6b7385]">
            Fetching 5 years of daily bars across liquid NSE F&amp;O leaders and evaluating 8 delivery strategies after 0.25% round-trip costs. This first scan takes about 5–10 seconds and is then cached.
          </p>
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-28 animate-pulse rounded bg-[#f1f3f7]" />
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="rounded-lg border border-[#d9dee6] bg-white p-6 text-center">
        <p className="text-sm font-semibold text-[#141a26]">Swing Lab scan failed</p>
        <p className="mt-1 text-xs text-[#6b7385]">{error}</p>
        <button
          onClick={load}
          className="mt-4 inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-[#141a26] px-4 py-2 text-xs font-semibold text-white"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Retry Scan
        </button>
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-[#141a26] leading-none">
            SWING <span className="text-[#1b8a4b]">LAB</span>
          </h1>
          <p className="mt-1.5 text-xs text-[#6b7385]">
            Delivery holds of 2–40 trading days tested on 5 years of NSE daily bars after {data.costPct}% round-trip costs ({data.scannedCount} liquid leaders scanned)
          </p>
        </div>

        {/* Market Filter Readout */}
        <div
          className={`rounded-md border px-3.5 py-2 text-xs font-semibold ${
            data.mktUp
              ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
              : 'border-[#f4c6cd] bg-[#fdecef] text-[#9b1c2e]'
          }`}
        >
          Market Filter {data.mktUp ? 'ON — New Buys Allowed' : 'OFF — Cash Mode'} · Nifty{' '}
          <span className="font-mono tabular-nums">{fmtNum(data.niftyClose, 0)}</span> vs 200-DMA{' '}
          <span className="font-mono tabular-nums">{fmtNum(data.niftySma200, 0)}</span>
        </div>
      </div>

      {/* Equity Curve + Rules Split */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-7">
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
            <h2 className="font-display text-xl font-bold text-[#141a26]">
              VCP Tightening Break vs Nifty 50
            </h2>
            <span className="text-xs text-[#6b7385]">Indexed to 100 · after delivery costs</span>
          </div>

          <EquityCurveChart points={data.equityCurve} />

          <div className="mt-3 overflow-x-auto border-t border-[#eef1f5] pt-3">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="text-left text-[11px] font-semibold text-[#6b7385]">
                  <th className="py-1.5">Portfolio</th>
                  <th className="py-1.5 text-right">CAGR</th>
                  <th className="py-1.5 text-right">Max Drawdown</th>
                  <th className="py-1.5 text-right">Sharpe</th>
                  <th className="py-1.5 text-right">Trades</th>
                  <th className="py-1.5 text-right">Win Rate</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#f1f3f7] font-mono tabular-nums">
                <tr className="bg-[#f2f9f5]">
                  <td className="py-2 font-sans font-bold text-[#141a26]">VCP System (3R / 40d)</td>
                  <td className={`py-2 text-right font-bold ${moveTone(data.candidate.cagr)}`}>
                    {fmtPct(data.candidate.cagr, 1)}
                  </td>
                  <td className="py-2 text-right text-[#c93348]">{fmtPct(data.candidate.maxDd, 1)}</td>
                  <td className="py-2 text-right font-semibold text-[#141a26]">{data.candidate.sharpe.toFixed(2)}</td>
                  <td className="py-2 text-right text-[#141a26]">{data.candidate.trades}</td>
                  <td className="py-2 text-right text-[#141a26]">{data.candidate.winRate.toFixed(1)}%</td>
                </tr>
                <tr>
                  <td className="py-2 font-sans font-semibold text-[#525b6e]">Nifty 50 Buy &amp; Hold</td>
                  <td className={`py-2 text-right ${moveTone(data.candidate.niftyCagr)}`}>
                    {fmtPct(data.candidate.niftyCagr, 1)}
                  </td>
                  <td className="py-2 text-right text-[#c93348]">{fmtPct(data.candidate.niftyMaxDd, 1)}</td>
                  <td className="py-2 text-right text-[#6b7385]">—</td>
                  <td className="py-2 text-right text-[#6b7385]">—</td>
                  <td className="py-2 text-right text-[#6b7385]">—</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-5">
          <div className="border-b border-[#eef1f5] pb-2.5">
            <h2 className="font-display text-xl font-bold text-[#141a26]">Exact System Rules</h2>
            <p className="text-xs text-[#6b7385]">Fixed rules, zero curve-fitted overrides</p>
          </div>
          <ol className="mt-3 list-decimal space-y-2 pl-5 text-xs leading-relaxed text-[#3d4556]">
            {data.candidate.rules.map((rule, i) => (
              <li key={i}>{rule}</li>
            ))}
          </ol>
          <p className="mt-4 rounded-md bg-[#f6f8fa] p-3 text-[11px] leading-relaxed text-[#525b6e]">
            Flat segments on the equity curve are intentional cash periods when Nifty 50 closes under its 200-day moving average or no stocks satisfy the contraction criteria.
          </p>
        </div>
      </div>

      {/* Live VCP Setup Radar */}
      <div>
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-display text-2xl font-bold text-[#141a26]">Live Swing Radar</h2>
          <span className="text-xs text-[#6b7385]">Tap any stock to inspect its daily chart with stop &amp; 3R target levels</span>
        </div>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <RadarColumn
            title="Triggered Signals"
            subtitle="Broke 10-day high on ≥1.3× volume at latest close"
            items={data.radar.signals}
            tone="blue"
            emptyText="No fresh VCP breakouts triggered on the latest close."
            onPick={(sym) => onSelectSymbol(sym, '1d', 'VCP tightening break', 'rr3_40')}
          />
          <RadarColumn
            title="Active Open Positions"
            subtitle="In-flight VCP trades still within stop, 3R target & 40-day window"
            items={data.radar.open}
            tone="green"
            emptyText="No currently open VCP model positions."
            onPick={(sym) => onSelectSymbol(sym, '1d', 'VCP tightening break', 'rr3_40')}
          />
          <RadarColumn
            title="Forming Tight Setups"
            subtitle="Uptrend + within 8% of 52W high + 10-day range < 3.6× ATR"
            items={data.radar.forming}
            tone="neutral"
            emptyText="No stocks currently meet the VCP tightness threshold."
            onPick={(sym) => onSelectSymbol(sym, '1d', 'VCP tightening break', 'rr3_40')}
          />
        </div>
      </div>

      {/* 8-Strategy Leaderboard */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
          <h2 className="font-display text-xl font-bold text-[#141a26]">Strategy Comparison Leaderboard</h2>
          <span className="text-xs text-[#6b7385]">Tested on identical 5-year NSE daily data · Nifty 200-DMA filter active</span>
        </div>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#e5e9f0] text-left text-[11px] font-semibold text-[#6b7385]">
                <th className="py-2 pr-3">Strategy</th>
                <th className="py-2 px-2">Exit Rule</th>
                <th className="py-2 px-2 text-right">Signals</th>
                <th className="py-2 px-2 text-right">Win Rate</th>
                <th className="py-2 px-2 text-right">Avg R</th>
                <th className="py-2 px-2 text-right">Profit Factor</th>
                <th className="py-2 px-2 text-right">Portfolio CAGR</th>
                <th className="py-2 pl-2 text-right">Max DD</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#f1f3f7] font-mono tabular-nums">
              {data.leaderboard.map((row) => (
                <tr key={row.strat} className="hover:bg-[#f7f9fc]">
                  <td className="py-2.5 pr-3 font-sans font-bold text-[#141a26]">{row.strat}</td>
                  <td className="py-2.5 px-2 font-sans text-[#525b6e]">{row.exitName}</td>
                  <td className="py-2.5 px-2 text-right text-[#141a26]">{row.trades}</td>
                  <td className="py-2.5 px-2 text-right text-[#141a26]">{row.winRate.toFixed(1)}%</td>
                  <td className={`py-2.5 px-2 text-right font-semibold ${moveTone(row.avgR)}`}>
                    {row.avgR > 0 ? `+${row.avgR.toFixed(2)}R` : `${row.avgR.toFixed(2)}R`}
                  </td>
                  <td className="py-2.5 px-2 text-right font-semibold text-[#141a26]">{row.profitFactor.toFixed(2)}</td>
                  <td className={`py-2.5 px-2 text-right font-bold ${moveTone(row.cagr)}`}>
                    {fmtPct(row.cagr, 1)}
                  </td>
                  <td className="py-2.5 pl-2 text-right text-[#c93348]">{fmtPct(row.maxDd, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
