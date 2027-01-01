import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, Pause, Play, RotateCcw, SlidersHorizontal } from 'lucide-react';
import type { SmartMoneySnapshot } from '../types/market';
import { authFetch } from '../utils/auth';
import { brokerDisplayName, fmtInr, fmtPct, fmtVol, moveTone } from '../utils/format';
import { Sparkline } from './Sparkline';
import { OrbBreakoutPanel } from './OrbBreakoutPanel';

type ReplayStep = NonNullable<SmartMoneySnapshot['replaySteps']>[number];

interface SmartMoneyViewProps {
  data: SmartMoneySnapshot | null;
  loading: boolean;
  error: string | null;
  onSelectSymbol: (sym: string, tf?: string) => void;
  onRefresh: () => void;
}

export function SmartMoneyView({ data, loading, error, onSelectSymbol, onRefresh }: SmartMoneyViewProps) {
  const [activeGroup, setActiveGroup] = useState<string>('ALL');
  const [sortBy, setSortBy] = useState<'pct' | 'fromOpen' | 'volume'>('pct');
  const [filterText, setFilterText] = useState('');

  // Intraday Replay state (loaded on demand from /api/sm/replay)
  const [replayOpen, setReplayOpen] = useState(false);
  const [replaySteps, setReplaySteps] = useState<ReplayStep[]>([]);
  const [replayLoading, setReplayLoading] = useState(false);
  const [replayError, setReplayError] = useState<string | null>(null);
  const [replayIdx, setReplayIdx] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<1 | 2 | 4 | 8>(2);

  const loadReplayFrames = useCallback(async () => {
    setReplayLoading(true);
    setReplayError(null);
    try {
      const r = await authFetch('/api/sm/replay');
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const json = (await r.json()) as { replaySteps?: ReplayStep[] };
      const frames = Array.isArray(json.replaySteps) ? json.replaySteps : [];
      setReplaySteps(frames);
      setReplayIdx(frames.length > 0 ? 0 : null);
      if (frames.length < 2) {
        setReplayError('Not enough intraday bars yet for Session Replay.');
      }
    } catch {
      setReplayError('Could not load replay frames. Please try again.');
    } finally {
      setReplayLoading(false);
    }
  }, []);

  const steps = replaySteps.length > 0 ? replaySteps : data?.replaySteps || [];
  const availableReplayCount = Math.max(steps.length, data?.replayCount ?? 0);
  const currentStep = replayOpen && steps.length > 0
    ? steps[Math.min(replayIdx ?? steps.length - 1, steps.length - 1)]
    : null;

  useEffect(() => {
    if (!playing || !replayOpen || steps.length < 2) return;
    const ms = Math.max(150, Math.round(900 / speed));
    const id = window.setInterval(() => {
      setReplayIdx((prev) => {
        const cur = prev ?? 0;
        if (cur >= steps.length - 1) {
          setPlaying(false);
          return steps.length - 1;
        }
        return cur + 1;
      });
    }, ms);
    return () => window.clearInterval(id);
  }, [playing, replayOpen, speed, steps.length]);

  const displayedStocks = useMemo(() => {
    if (!data) return [];
    const base = currentStep
      ? data.stocks.map((st) => {
          const frame = currentStep.stocks.find((f) => f.sym === st.sym);
          return frame ? { ...st, ltp: frame.ltp, pct: frame.pct } : st;
        })
      : data.stocks;

    const q = filterText.trim().toUpperCase();
    const filtered = base.filter((st) => {
      if (activeGroup !== 'ALL' && st.group !== activeGroup) return false;
      if (q && !st.sym.includes(q) && !st.name.toUpperCase().includes(q) && !st.sector.toUpperCase().includes(q)) {
        return false;
      }
      return true;
    });

    return [...filtered].sort((a, b) => {
      if (sortBy === 'fromOpen') return b.fromOpen - a.fromOpen;
      if (sortBy === 'volume') return b.volume - a.volume;
      return b.pct - a.pct;
    });
  }, [data, currentStep, activeGroup, filterText, sortBy]);

  const topGainers = useMemo(() => [...displayedStocks].sort((a, b) => b.pct - a.pct).slice(0, 8), [displayedStocks]);
  const topLosers = useMemo(() => [...displayedStocks].sort((a, b) => a.pct - b.pct).slice(0, 8), [displayedStocks]);
  const maxAbsMove = useMemo(() => {
    const vals = [...topGainers, ...topLosers].map((s) => Math.abs(s.pct));
    return Math.max(2, ...vals);
  }, [topGainers, topLosers]);

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-24 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
          ))}
        </div>
        <div className="h-72 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="rounded-lg border border-[#d9dee6] bg-white p-6 text-center">
        <p className="text-sm font-medium text-[#141a26]">Could not load live NSE market tape.</p>
        <p className="mt-1 text-xs text-[#6b7385]">{error}</p>
        <button
          onClick={onRefresh}
          className="mt-4 inline-flex min-h-[40px] items-center gap-2 rounded-md bg-[#141a26] px-4 py-2 text-xs font-semibold text-white hover:bg-[#263042]"
        >
          Try again
        </button>
      </div>
    );
  }

  if (!data) return null;

  const advPct = data.breadth.total ? (data.breadth.advances / data.breadth.total) * 100 : 50;
  const decPct = data.breadth.total ? (data.breadth.declines / data.breadth.total) * 100 : 50;

  return (
    <div className="space-y-5">
      {/* Section Header */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-[#141a26] leading-none">
            SMART <span className="text-[#1b8a4b]">MONEY</span>
          </h1>
          <p className="mt-1.5 text-xs text-[#6b7385]">
            NSE F&amp;O intraday flow · {data.stocks.length} liquid leaders ·{' '}
            {data.source !== 'yahoo' ? `${brokerDisplayName(data.source)} real-time feed` : 'Yahoo Finance public tape'} · Market{' '}
            <span className="font-semibold text-[#141a26]">{data.marketStatus}</span>
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              const next = !replayOpen;
              setReplayOpen(next);
              setPlaying(false);
              if (next) {
                if (steps.length >= 2) {
                  setReplayIdx(0);
                } else {
                  void loadReplayFrames();
                }
              }
            }}
            disabled={availableReplayCount < 2 && !replayOpen}
            className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-md border px-3.5 py-2 text-xs font-semibold transition-colors whitespace-nowrap ${
              replayOpen
                ? 'border-[#2563eb] bg-[#2563eb] text-white'
                : 'border-[#d9dee6] bg-white text-[#141a26] hover:bg-[#f6f8fa] disabled:opacity-40'
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            {replayOpen ? 'Exit Replay' : replayLoading ? 'Loading…' : 'Session Replay'}
          </button>
        </div>
      </div>

      {/* Intraday Session Replay Loading / Error */}
      {replayOpen && replayLoading && steps.length < 2 && (
        <div className="rounded-lg border border-[#c7d7f7] bg-white p-4 text-xs text-[#525b6e]">
          Loading intraday replay frames…
        </div>
      )}
      {replayOpen && !replayLoading && replayError && steps.length < 2 && (
        <div className="rounded-lg border border-[#f5c2c7] bg-[#fff5f5] p-3 text-xs text-[#b42336]">
          {replayError}
        </div>
      )}

      {/* Intraday Session Replay Controls */}
      {replayOpen && steps.length >= 2 && (
        <div className="rounded-lg border border-[#c7d7f7] bg-white p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  if ((replayIdx ?? 0) >= steps.length - 1) setReplayIdx(0);
                  setPlaying((p) => !p);
                }}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-[#2563eb] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#1d4ed8]"
              >
                {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                {playing ? 'Pause' : 'Play'}
              </button>
              <button
                onClick={() => {
                  setPlaying(false);
                  setReplayIdx(0);
                }}
                className="inline-flex min-h-[40px] items-center gap-1 rounded-md border border-[#d9dee6] bg-white px-3 py-2 text-xs font-medium text-[#141a26] hover:bg-[#f6f8fa]"
                aria-label="Reset replay"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset
              </button>
              <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                {([1, 2, 4, 8] as const).map((s) => (
                  <button
                    key={s}
                    onClick={() => setSpeed(s)}
                    className={`min-h-[34px] rounded px-2.5 text-xs font-mono font-semibold ${
                      speed === s ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                    }`}
                  >
                    {s}x
                  </button>
                ))}
              </div>
            </div>

            {currentStep && (
              <div className="flex items-center gap-4 font-mono text-xs tabular-nums">
                <span className="font-semibold text-[#141a26]">{currentStep.label} IST</span>
                <span className="text-[#6b7385]">
                  Nifty <strong className={moveTone(currentStep.niftyPct)}>{fmtPct(currentStep.niftyPct)}</strong>
                </span>
              </div>
            )}
          </div>

          <div className="mt-3 flex items-center gap-3">
            <span className="font-mono text-[11px] text-[#6b7385]">{steps[0]?.label}</span>
            <input
              type="range"
              min={0}
              max={steps.length - 1}
              value={replayIdx ?? steps.length - 1}
              onChange={(e) => {
                setPlaying(false);
                setReplayIdx(Number(e.target.value));
              }}
              aria-label="Replay minute slider"
              className="h-2 flex-1 cursor-pointer accent-[#2563eb]"
            />
            <span className="font-mono text-[11px] text-[#6b7385]">{steps[steps.length - 1]?.label}</span>
          </div>
        </div>
      )}

      {/* Index Strip + Market Breadth */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {data.indices.map((ix) => (
          <button
            key={ix.symbol}
            onClick={() => onSelectSymbol(ix.symbol, '5m')}
            className="flex items-center justify-between gap-3 rounded-lg border border-[#d9dee6] bg-white p-4 text-left transition-colors hover:border-[#9aa5b8]"
          >
            <div className="min-w-0">
              <div className="text-xs font-semibold text-[#6b7385]">{ix.label}</div>
              <div className="mt-1 font-mono text-lg font-bold text-[#141a26] tabular-nums">
                {ix.ltp.toLocaleString('en-IN', { maximumFractionDigits: 2 })}
              </div>
              <div className={`mt-0.5 flex items-center gap-1 font-mono text-xs font-semibold tabular-nums ${moveTone(ix.pct)}`}>
                {ix.pct >= 0 ? <ArrowUpRight className="h-3.5 w-3.5" /> : <ArrowDownRight className="h-3.5 w-3.5" />}
                {fmtPct(ix.pct)}
              </div>
            </div>
            <Sparkline values={ix.spark} prev={ix.prev} width={84} height={34} positive={ix.pct >= 0} />
          </button>
        ))}

        {/* Breadth Summary */}
        <div className="flex flex-col justify-between rounded-lg border border-[#d9dee6] bg-white p-4">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-[#6b7385]">Market Breadth</span>
            <span className="font-mono text-[#6b7385] tabular-nums">{data.breadth.total} stocks</span>
          </div>
          <div className="mt-2 flex items-baseline justify-between font-mono text-sm font-bold tabular-nums">
            <span className="text-[#1b8a4b]">{data.breadth.advances} Up</span>
            <span className="text-xs font-normal text-[#6b7385]">{data.breadth.unchanged} Flat</span>
            <span className="text-[#c93348]">{data.breadth.declines} Down</span>
          </div>
          <div className="mt-2.5 flex h-2 w-full overflow-hidden rounded-sm bg-[#e5e9f0]">
            <div className="bg-[#22a05a]" style={{ width: `${advPct}%` }} />
            <div className="ml-auto bg-[#dc3f54]" style={{ width: `${decPct}%` }} />
          </div>
        </div>
      </div>

      {/* Sector Group Filter Strip */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#eef1f5]">
          <h2 className="font-display text-lg font-bold tracking-tight text-[#141a26]">Sector Flow</h2>
          <span className="text-xs text-[#6b7385]">Tap a group to filter the tape</span>
        </div>
        <div className="mt-3 flex flex-wrap gap-1.5">
          <button
            onClick={() => setActiveGroup('ALL')}
            className={`min-h-[38px] rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
              activeGroup === 'ALL'
                ? 'border-[#141a26] bg-[#141a26] text-white'
                : 'border-[#d9dee6] bg-[#f8f9fb] text-[#141a26] hover:border-[#9aa5b8]'
            }`}
          >
            All ({data.stocks.length})
          </button>
          {data.groups.map((g) => {
            const active = activeGroup === g.name;
            return (
              <button
                key={g.name}
                onClick={() => setActiveGroup(active ? 'ALL' : g.name)}
                className={`min-h-[38px] rounded-md border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'border-[#2563eb] bg-[#eff5ff] text-[#1d4ed8]'
                    : 'border-[#d9dee6] bg-white text-[#141a26] hover:bg-[#f8f9fb]'
                }`}
              >
                <span className="font-semibold">{g.name}</span>{' '}
                <span className={`ml-1 font-mono tabular-nums font-semibold ${moveTone(g.avgPct)}`}>
                  {fmtPct(g.avgPct, 1)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 15m Opening Range Breakout (ORB), VWAP & Volume Spike Radar */}
      <OrbBreakoutPanel onSelectSymbol={onSelectSymbol} />

      {/* Strongest & Weakest Waterfall */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
          <div className="flex items-baseline justify-between border-b border-[#eef1f5] pb-2.5">
            <h2 className="font-display text-lg font-bold text-[#141a26]">Strongest Movers</h2>
            <span className="text-xs text-[#6b7385]">% vs previous close</span>
          </div>
          <div className="mt-2 divide-y divide-[#f1f3f7]">
            {topGainers.map((st) => {
              const barW = Math.min(100, (Math.max(0, st.pct) / maxAbsMove) * 100);
              return (
                <button
                  key={st.sym}
                  onClick={() => onSelectSymbol(st.sym, '1d')}
                  className="grid w-full min-h-[44px] grid-cols-[minmax(88px,1fr)_minmax(44px,1.1fr)_auto_auto] items-center gap-2 py-2 text-left hover:bg-[#f7f9fc] sm:grid-cols-[120px_1fr_80px_72px]"
                >
                  <div className="min-w-0">
                    <div className="truncate text-xs font-bold text-[#141a26]">{st.sym}</div>
                    <div className="truncate text-[11px] text-[#6b7385]">{st.sector}</div>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-xs bg-[#eef1f5]">
                    <div className="h-full bg-[#22a05a]" style={{ width: `${barW}%` }} />
                  </div>
                  <div className="text-right font-mono text-xs font-semibold text-[#141a26] tabular-nums whitespace-nowrap">
                    {fmtInr(st.ltp)}
                  </div>
                  <div className={`text-right font-mono text-xs font-bold tabular-nums whitespace-nowrap ${moveTone(st.pct)}`}>
                    {fmtPct(st.pct)}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
          <div className="flex items-baseline justify-between border-b border-[#eef1f5] pb-2.5">
            <h2 className="font-display text-lg font-bold text-[#141a26]">Weakest Movers</h2>
            <span className="text-xs text-[#6b7385]">% vs previous close</span>
          </div>
          <div className="mt-2 divide-y divide-[#f1f3f7]">
            {topLosers.map((st) => {
              const barW = Math.min(100, (Math.abs(Math.min(0, st.pct)) / maxAbsMove) * 100);
              return (
                <button
                  key={st.sym}
                  onClick={() => onSelectSymbol(st.sym, '1d')}
                  className="grid w-full min-h-[44px] grid-cols-[minmax(88px,1fr)_minmax(44px,1.1fr)_auto_auto] items-center gap-2 py-2 text-left hover:bg-[#f7f9fc] sm:grid-cols-[120px_1fr_80px_72px]"
                >
                  <div className="min-w-0">
                    <div className="truncate text-xs font-bold text-[#141a26]">{st.sym}</div>
                    <div className="truncate text-[11px] text-[#6b7385]">{st.sector}</div>
                  </div>
                  <div className="flex h-2 w-full justify-end overflow-hidden rounded-xs bg-[#eef1f5]">
                    <div className="h-full bg-[#dc3f54]" style={{ width: `${barW}%` }} />
                  </div>
                  <div className="text-right font-mono text-xs font-semibold text-[#141a26] tabular-nums whitespace-nowrap">
                    {fmtInr(st.ltp)}
                  </div>
                  <div className={`text-right font-mono text-xs font-bold tabular-nums whitespace-nowrap ${moveTone(st.pct)}`}>
                    {fmtPct(st.pct)}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Full Live F&O Tape */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#eef1f5] pb-3">
          <div>
            <h2 className="font-display text-lg font-bold text-[#141a26]">Live F&amp;O Tape</h2>
            <p className="text-xs text-[#6b7385]">
              Showing {displayedStocks.length} stocks · Tap any row for Candlestick Chart, Smart Money Zones &amp; Research Note
            </p>
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filter symbol or sector..."
              className="min-h-[38px] w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-xs text-[#141a26] placeholder-[#8a93a6] focus:border-[#2563eb] focus:bg-white focus:outline-none sm:w-48"
            />
            <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
              {([
                ['pct', 'Day %'],
                ['fromOpen', 'From Open'],
                ['volume', 'Volume'],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setSortBy(key)}
                  className={`min-h-[34px] rounded px-2.5 text-xs font-semibold whitespace-nowrap ${
                    sortBy === key ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="mt-2 overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#e5e9f0] text-left text-[11px] font-semibold text-[#6b7385]">
                <th className="py-2.5 pr-3">Symbol</th>
                <th className="py-2.5 px-2">Sector</th>
                <th className="py-2.5 px-2 text-right">LTP</th>
                <th className="py-2.5 px-2 text-right">Day %</th>
                <th className="py-2.5 px-2 text-right">From Open</th>
                <th className="py-2.5 px-2 text-right">Volume</th>
                <th className="py-2.5 pl-3 text-right">Intraday</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#f1f3f7]">
              {displayedStocks.map((st) => (
                <tr
                  key={st.sym}
                  onClick={() => onSelectSymbol(st.sym, '1d')}
                  className="cursor-pointer transition-colors hover:bg-[#f4f7fc]"
                >
                  <td className="py-2.5 pr-3">
                    <div className="font-bold text-[#141a26]">{st.sym}</div>
                    <div className="max-w-[180px] truncate text-[11px] text-[#6b7385]">{st.name}</div>
                  </td>
                  <td className="py-2.5 px-2 text-[#525b6e] whitespace-nowrap">{st.sector}</td>
                  <td className="py-2.5 px-2 text-right font-mono font-semibold text-[#141a26] tabular-nums">
                    {fmtInr(st.ltp)}
                  </td>
                  <td className={`py-2.5 px-2 text-right font-mono font-bold tabular-nums ${moveTone(st.pct)}`}>
                    {fmtPct(st.pct)}
                  </td>
                  <td className={`py-2.5 px-2 text-right font-mono tabular-nums ${moveTone(st.fromOpen)}`}>
                    {fmtPct(st.fromOpen)}
                  </td>
                  <td className="py-2.5 px-2 text-right font-mono text-[#525b6e] tabular-nums">
                    {fmtVol(st.volume)}
                  </td>
                  <td className="py-2.5 pl-3">
                    <div className="flex justify-end">
                      <Sparkline values={st.spark} prev={st.prev} width={76} height={24} positive={st.pct >= 0} />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
