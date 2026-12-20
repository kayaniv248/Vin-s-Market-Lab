import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, BarChart3, Calculator, ChevronDown, ChevronUp, LineChart, RefreshCw, Search, Sparkles, X } from 'lucide-react';
import type {
  OptionBuildup,
  OptionChainResponse,
  OptionSignalItem,
  OptionStrikeRow,
  OptionUnderlyingItem,
} from '../types/market';
import { authFetch } from '../utils/auth';
import { fmtAgo, fmtInr } from '../utils/format';
import { getClientPrefs } from '../utils/prefs';
import { OptionSignalsPanel } from './OptionSignalsPanel';
import { OptionStraddlePanel } from './OptionStraddlePanel';
import { FNO_LOT_SIZES, RiskCalculator } from './RiskCalculator';

interface OptionChainViewProps {
  onSelectSymbol: (sym: string, tf?: string) => void;
}

const INDEX_SYMBOLS = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'] as const;
const POPULAR_FNO_STOCKS = [
  'RELIANCE',
  'HDFCBANK',
  'SBIN',
  'ICICIBANK',
  'TCS',
  'INFY',
  'HAL',
  'BAJFINANCE',
  'TATASTEEL',
  'LT',
] as const;
const STRIKE_WINDOWS = [10, 15, 999] as const;

function fmtOi(n: number): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 1e7) return `${sign}${(abs / 1e7).toFixed(2)}Cr`;
  if (abs >= 1e5) return `${sign}${(abs / 1e5).toFixed(2)}L`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K`;
  return String(n);
}

function fmtSignedOi(n: number): string {
  if (n === 0) return '0';
  return `${n > 0 ? '+' : ''}${fmtOi(n)}`;
}

function fmtStrike(n: number): string {
  return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

function fmtExpiryLabel(iso: string, index: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  const label = d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return index === 0 ? `${label} (Nearest)` : label;
}

function buildupTone(b: OptionBuildup): string {
  if (b === 'Long Buildup') return 'text-[#1b8a4b]';
  if (b === 'Short Covering') return 'text-[#2563eb]';
  if (b === 'Short Buildup') return 'text-[#c93348]';
  if (b === 'Long Unwinding') return 'text-[#d97706]';
  return 'text-[#8a93a6]';
}

function biasTone(bias: OptionChainResponse['summary']['bias']): string {
  if (bias === 'Bullish' || bias === 'Mildly Bullish') return 'text-[#1b8a4b]';
  if (bias === 'Bearish' || bias === 'Mildly Bearish') return 'text-[#c93348]';
  return 'text-[#525b6e]';
}

export function OptionChainView({ onSelectSymbol }: OptionChainViewProps) {
  const [viewMode, setViewMode] = useState<'signals' | 'straddle' | 'chain'>('signals');
  const [sym, setSym] = useState<string>('NIFTY');
  const [customInput, setCustomInput] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchResults, setSearchResults] = useState<OptionUnderlyingItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [expiry, setExpiry] = useState<string>('');
  const [straddleExpiries, setStraddleExpiries] = useState<string[]>([]);
  const [straddleRefreshTick, setStraddleRefreshTick] = useState(0);
  const [windowSize, setWindowSize] = useState<number>(() => getClientPrefs().defaultStrikeWindow);
  const [data, setData] = useState<OptionChainResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedStrike, setExpandedStrike] = useState<number | null>(null);
  const [calcOption, setCalcOption] = useState<{
    sym: string;
    title: string;
    ltp: number;
    lotSize: number;
  } | null>(null);
  const calcRef = useRef<HTMLDivElement | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (calcOption) {
      calcRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [calcOption]);

  // Close F&O autocomplete dropdown on outside click/tap
  useEffect(() => {
    if (!searchOpen) return;
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
    };
  }, [searchOpen]);

  // Live F&O stock autocomplete query
  useEffect(() => {
    if (!searchOpen) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const res = await authFetch(`/api/options/search?q=${encodeURIComponent(customInput.trim())}`);
        if (!res.ok) return;
        const json = await res.json();
        const list = Array.isArray(json?.results) ? json.results : Array.isArray(json?.items) ? json.items : [];
        if (!cancelled) {
          setSearchResults(list as OptionUnderlyingItem[]);
        }
      } catch {
        // Ignore transient search errors
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 140);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [customInput, searchOpen]);

  const loadChain = useCallback(
    async (targetSym: string, targetExpiry?: string, silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams({ sym: targetSym });
        if (targetExpiry) qs.set('expiry', targetExpiry);
        const res = await authFetch(`/api/options/chain?${qs.toString()}`);
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json?.error || `HTTP ${res.status}`);
        }
        setData(json as OptionChainResponse);
        setExpiry((prev) => (prev && json.expiries?.includes(prev) ? prev : json.expiry));
      } catch (err: any) {
        setError(err?.message || 'Could not load Option Chain.');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    if (viewMode !== 'chain') return;
    loadChain(sym, expiry || undefined, false);
  }, [sym, expiry, viewMode, loadChain]);

  // Live 6-second refresh while on the Option Chain view
  useEffect(() => {
    if (viewMode !== 'chain') return;
    const id = window.setInterval(() => {
      loadChain(sym, expiry || undefined, true);
    }, 6000);
    return () => window.clearInterval(id);
  }, [sym, expiry, viewMode, loadChain]);

  const handleSelectUnderlying = (nextSym: string) => {
    const clean = nextSym.trim().toUpperCase();
    if (!clean) return;
    setExpandedStrike(null);
    setCalcOption(null);
    setExpiry('');
    setSym(clean);
    setSearchOpen(false);
    setCustomInput('');
    searchInputRef.current?.blur();
  };

  const handleCustomSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const q = customInput.trim().toUpperCase();
    if (!q) {
      setSearchOpen(true);
      searchInputRef.current?.focus();
      return;
    }
    const exactMatch = searchResults.find((item) => item.sym.toUpperCase() === q);
    if (exactMatch) {
      handleSelectUnderlying(exactMatch.sym);
      return;
    }
    if (searchResults.length > 0) {
      handleSelectUnderlying(searchResults[0].sym);
      return;
    }
    handleSelectUnderlying(q);
  };

  // Slice strikes around ATM for fast, focused scanning
  const { visibleRows, radarRows, maxVisibleOi } = useMemo(() => {
    if (!data || !data.rows.length) {
      return { visibleRows: [] as OptionStrikeRow[], radarRows: [] as OptionStrikeRow[], maxVisibleOi: 1 };
    }
    const atmIdx = Math.max(
      0,
      data.rows.findIndex((r) => r.isAtm)
    );
    const start = windowSize >= 999 ? 0 : Math.max(0, atmIdx - windowSize);
    const end = windowSize >= 999 ? data.rows.length : Math.min(data.rows.length, atmIdx + windowSize + 1);
    const slice = data.rows.slice(start, end);

    const rStart = Math.max(0, atmIdx - 5);
    const rEnd = Math.min(data.rows.length, atmIdx + 6);
    const radar = data.rows.slice(rStart, rEnd);

    let maxOi = 1;
    for (const r of slice) {
      if (r.call.oi > maxOi) maxOi = r.call.oi;
      if (r.put.oi > maxOi) maxOi = r.put.oi;
    }

    return { visibleRows: slice, radarRows: radar, maxVisibleOi: maxOi };
  }, [data, windowSize]);

  const s = data?.summary;
  const maxPainDiff = s?.maxPain && data?.spot ? Math.round(s.maxPain - data.spot) : null;
  const netOiChg = s ? s.totalPutOiChg - s.totalCallOiChg : 0;

  return (
    <div className="space-y-4">
      {/* Header & Mode Switcher */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-[#141a26] leading-none">
            OPTIONS <span className="text-[#1b8a4b]">BUY/SELL</span> &amp; LIVE CHAIN
          </h1>
          <p className="mt-1.5 text-xs text-[#6b7385]">
            Index &amp; Stock Option BUY/SELL ideas with 1-lot SL/Targets, plus live Call/Put OI, PCR, Max Pain &amp; Greeks
          </p>
        </div>

        <div className="flex max-w-full flex-wrap items-center gap-2">
          <div className="flex max-w-full items-center overflow-x-auto no-scrollbar rounded-md border border-[#d9dee6] bg-white p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('signals')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'signals' ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              <Sparkles className="h-3.5 w-3.5" />
              Buy / Sell Ideas
            </button>
            <button
              type="button"
              onClick={() => setViewMode('straddle')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'straddle' ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              <Activity className="h-3.5 w-3.5" />
              Straddle &amp; ΔOI
            </button>
            <button
              type="button"
              onClick={() => setViewMode('chain')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'chain' ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              <BarChart3 className="h-3.5 w-3.5" />
              Option Chain
            </button>
          </div>

          {viewMode !== 'signals' && (
            <>
              <button
                onClick={() => onSelectSymbol(sym, '5m')}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 py-1.5 text-xs font-semibold text-[#141a26] hover:border-[#2563eb] hover:text-[#2563eb] whitespace-nowrap"
              >
                <LineChart className="h-3.5 w-3.5" />
                {sym} Chart
              </button>
              <button
                onClick={() => {
                  if (viewMode === 'straddle') {
                    setStraddleRefreshTick((n) => n + 1);
                  } else {
                    loadChain(sym, expiry || undefined, false);
                  }
                }}
                disabled={viewMode === 'chain' && loading}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-[#141a26] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60 whitespace-nowrap"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${viewMode === 'chain' && loading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </>
          )}
        </div>
      </div>

      {/* Shared 1-Lot Option Calculator when opened from Buy/Sell Ideas */}
      {viewMode === 'signals' && calcOption && (
        <div ref={calcRef}>
          <RiskCalculator
            key={`${calcOption.sym}-${calcOption.lotSize}-${calcOption.title}-${calcOption.ltp}`}
            title={calcOption.title}
            sym={calcOption.sym}
            defaultEntry={calcOption.ltp}
            defaultMode="fno"
            defaultLotSize={calcOption.lotSize}
            isOption
            onClose={() => setCalcOption(null)}
          />
        </div>
      )}

      {viewMode === 'signals' && (
        <OptionSignalsPanel
          onSelectSymbol={onSelectSymbol}
          onOpenChain={(targetSym) => {
            handleSelectUnderlying(targetSym);
            setViewMode('chain');
          }}
          onCalcOption={(sig: OptionSignalItem) => {
            setCalcOption({
              sym: sig.sym,
              title: `${sig.action} ${sig.contractLabel}`,
              ltp: sig.entryPrice,
              lotSize: sig.lotSize,
            });
          }}
        />
      )}

      {(viewMode === 'chain' || viewMode === 'straddle') && (
        <>

      {/* Selector Bar: Index Tabs + F&O Stock Lookup + Expiry + Strike Window */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* Index Tabs (single clean segmented row) */}
          <div className="flex max-w-full items-center gap-1 overflow-x-auto no-scrollbar rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
            {INDEX_SYMBOLS.map((idx) => {
              const active = sym === idx;
              return (
                <button
                  key={idx}
                  onClick={() => handleSelectUnderlying(idx)}
                  className={`min-h-[36px] rounded px-3 font-mono text-xs font-bold transition-colors whitespace-nowrap ${
                    active ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
                  }`}
                >
                  {idx}
                </button>
              );
            })}
          </div>

          {/* F&O Stock Search (with live dropdown + Go button) + Expiry + Range */}
          <div className="flex w-full flex-wrap items-center gap-2 lg:w-auto">
            <div ref={searchBoxRef} className="relative flex-1 min-w-[220px] sm:flex-initial sm:w-64">
              <form onSubmit={handleCustomSubmit} className="flex items-center gap-1.5">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#8a93a6]" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={customInput}
                    onFocus={() => setSearchOpen(true)}
                    onChange={(e) => {
                      setCustomInput(e.target.value);
                      if (!searchOpen) setSearchOpen(true);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setSearchOpen(false);
                        searchInputRef.current?.blur();
                      }
                    }}
                    placeholder="Search F&O stock (RELIANCE, HAL...)"
                    aria-label="Search NSE F&O stock option chain"
                    autoComplete="off"
                    className="min-h-[38px] w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] pl-8 pr-7 text-xs font-medium text-[#141a26] placeholder-[#8a93a6] focus:border-[#2563eb] focus:bg-white focus:outline-none"
                  />
                  {customInput && (
                    <button
                      type="button"
                      onClick={() => {
                        setCustomInput('');
                        searchInputRef.current?.focus();
                      }}
                      aria-label="Clear stock search"
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-[#8a93a6] hover:text-[#141a26]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <button
                  type="submit"
                  className="min-h-[38px] shrink-0 rounded-md bg-[#2563eb] px-3 text-xs font-semibold text-white hover:bg-[#1d4ed8]"
                >
                  Go
                </button>
              </form>

              {searchOpen && (
                <div className="absolute left-0 right-0 top-full z-30 mt-1.5 max-h-72 overflow-y-auto rounded-lg border border-[#d9dee6] bg-white shadow-lg">
                  <div className="flex items-center justify-between border-b border-[#eef1f5] bg-[#f8f9fb] px-3 py-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-[#6b7385]">
                    <span>{customInput.trim() ? 'Matching NSE F&O Contracts' : 'Popular NSE F&O Stocks'}</span>
                    {searching && <span className="font-mono normal-case text-[#2563eb]">Searching…</span>}
                  </div>
                  {searchResults.length === 0 && !searching ? (
                    <div className="px-3 py-3 text-xs text-[#6b7385]">
                      No NSE F&amp;O option chain found for &ldquo;{customInput.trim()}&rdquo;. Only SEBI-approved F&amp;O stocks have option chains.
                    </div>
                  ) : (
                    <div className="divide-y divide-[#eef1f5]">
                      {searchResults.map((item) => {
                        const isActive = sym === item.sym;
                        return (
                          <button
                            key={item.sym}
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => handleSelectUnderlying(item.sym)}
                            className={`flex min-h-[44px] w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors ${
                              isActive ? 'bg-[#eff5ff]' : 'hover:bg-[#f4f6f9]'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="font-mono text-xs font-bold text-[#141a26]">{item.sym}</span>
                                <span className="text-[10px] font-semibold uppercase text-[#6b7385]">
                                  {item.type === 'index' ? 'INDEX' : item.sector || 'F&O'}
                                </span>
                              </div>
                              <div className="truncate text-[11px] text-[#6b7385]">{item.name}</div>
                            </div>
                            <span className="shrink-0 font-mono text-[11px] font-semibold text-[#525b6e] tabular-nums">
                              Lot {item.lotSize}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            {(data?.expiries?.length ? data.expiries : straddleExpiries).length > 0 && (
              <select
                value={expiry || data?.expiry || straddleExpiries[0] || ''}
                onChange={(e) => {
                  setExpandedStrike(null);
                  setExpiry(e.target.value);
                }}
                aria-label="Option Expiry Date"
                className="min-h-[38px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs font-semibold text-[#141a26] focus:border-[#2563eb] focus:outline-none"
              >
                {(data?.expiries?.length ? data.expiries : straddleExpiries).slice(0, 8).map((exp, i) => (
                  <option key={exp} value={exp}>
                    {fmtExpiryLabel(exp, i)}
                  </option>
                ))}
              </select>
            )}

            {viewMode === 'chain' && (
              <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                {STRIKE_WINDOWS.map((w) => (
                  <button
                    key={w}
                    onClick={() => setWindowSize(w)}
                    className={`min-h-[34px] rounded px-2.5 font-mono text-xs font-semibold ${
                      windowSize === w ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                    }`}
                  >
                    {w >= 999 ? 'All' : `±${w}`}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* One-tap Popular F&O Stocks Strip */}
        <div className="mt-2.5 flex items-center gap-1.5 overflow-x-auto border-t border-[#eef1f5] pt-2.5">
          <span className="shrink-0 pr-1 text-[10.5px] font-bold uppercase tracking-wide text-[#6b7385]">
            F&amp;O Stocks
          </span>
          {!INDEX_SYMBOLS.includes(sym as (typeof INDEX_SYMBOLS)[number]) &&
            !POPULAR_FNO_STOCKS.includes(sym as (typeof POPULAR_FNO_STOCKS)[number]) && (
              <button
                type="button"
                onClick={() => handleSelectUnderlying(sym)}
                className="min-h-[32px] shrink-0 rounded border border-[#141a26] bg-[#141a26] px-2.5 font-mono text-[11px] font-bold text-white"
              >
                {sym}
              </button>
            )}
          {POPULAR_FNO_STOCKS.map((stockSym) => {
            const active = sym === stockSym;
            return (
              <button
                key={stockSym}
                type="button"
                onClick={() => handleSelectUnderlying(stockSym)}
                className={`min-h-[32px] shrink-0 rounded border px-2.5 font-mono text-[11px] font-semibold transition-colors ${
                  active
                    ? 'border-[#141a26] bg-[#141a26] text-white'
                    : 'border-[#e5e9f0] bg-[#f8f9fb] text-[#3a4252] hover:border-[#2563eb] hover:text-[#2563eb]'
                }`}
              >
                {stockSym}
              </button>
            );
          })}
        </div>
      </div>

      {viewMode === 'straddle' && (
        <OptionStraddlePanel
          sym={sym}
          expiry={expiry}
          refreshSignal={straddleRefreshTick}
          onSyncExpiries={(exps, activeExp) => {
            setStraddleExpiries(exps);
            setExpiry((prev) => (prev && exps.includes(prev) ? prev : activeExp));
          }}
        />
      )}

      {viewMode === 'chain' && (
        <>
      {/* Error State */}
      {error && (
        <div className="rounded-lg border border-[#f5c2c7] bg-[#fdf2f4] p-4 text-xs text-[#9b1c2c]">
          <strong className="font-semibold">Option Chain Unavailable:</strong> {error}
        </div>
      )}

      {/* Loading Skeleton */}
      {loading && !data && !error && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="h-24 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
          ))}
        </div>
      )}

      {/* Institutional Summary Strip */}
      {data && s && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            {/* 1. Spot & Bias */}
            <div className="col-span-2 rounded-lg border border-[#d9dee6] bg-white p-3.5 lg:col-span-1">
              <div className="flex items-center justify-between text-[11px] font-semibold text-[#6b7385]">
                <span>{data.sym} SPOT</span>
                <span className="font-mono text-[10.5px]">
                  {data.lotSize > 0 ? `Lot ${data.lotSize} · ` : ''}
                  {fmtAgo(data.updatedAt)}
                </span>
              </div>
              <div className="mt-1 font-mono text-xl font-bold tabular-nums text-[#141a26]">
                {fmtInr(data.spot)}
              </div>
              <div className={`mt-1 text-xs font-bold ${biasTone(s.bias)}`}>
                {s.bias} Bias
              </div>
              <p className="mt-0.5 truncate text-[10.5px] text-[#6b7385]" title={s.biasReason}>
                {s.biasReason}
              </p>
            </div>

            {/* 2. PCR (OI) & Net Writing */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
              <div className="text-[11px] font-semibold text-[#6b7385]">PCR (PUT / CALL OI)</div>
              <div
                className={`mt-1 font-mono text-xl font-bold tabular-nums ${
                  s.pcrOi == null
                    ? 'text-[#141a26]'
                    : s.pcrOi >= 1.1
                      ? 'text-[#1b8a4b]'
                      : s.pcrOi <= 0.85
                        ? 'text-[#c93348]'
                        : 'text-[#141a26]'
                }`}
              >
                {s.pcrOi != null ? s.pcrOi.toFixed(2) : '—'}
              </div>
              <div className="mt-1 font-mono text-[10.5px] text-[#525b6e] tabular-nums">
                PE {fmtOi(s.totalPutOi)} · CE {fmtOi(s.totalCallOi)}
              </div>
              <div
                className={`mt-0.5 font-mono text-[10.5px] font-semibold tabular-nums ${
                  netOiChg >= 0 ? 'text-[#1b8a4b]' : 'text-[#c93348]'
                }`}
              >
                Net ΔOI: {netOiChg >= 0 ? `Put +${fmtOi(netOiChg)}` : `Call +${fmtOi(Math.abs(netOiChg))}`}
              </div>
            </div>

            {/* 3. Max Pain */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
              <div className="text-[11px] font-semibold text-[#6b7385]">MAX PAIN STRIKE</div>
              <div className="mt-1 font-mono text-xl font-bold tabular-nums text-[#141a26]">
                {s.maxPain != null ? fmtStrike(s.maxPain) : '—'}
              </div>
              <div className="mt-1 font-mono text-[10.5px] text-[#525b6e] tabular-nums">
                ATM Strike: <strong>{fmtStrike(data.atmStrike)}</strong>
              </div>
              {maxPainDiff != null && (
                <div className="mt-0.5 font-mono text-[10.5px] text-[#6b7385] tabular-nums">
                  {maxPainDiff === 0
                    ? 'Pinned at Spot'
                    : `${Math.abs(maxPainDiff)} pts ${maxPainDiff > 0 ? 'above' : 'below'} Spot`}
                </div>
              )}
            </div>

            {/* 4. Resistance & Support OI Walls */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
              <div className="text-[11px] font-semibold text-[#6b7385]">KEY OI WALLS</div>
              <div className="mt-1.5 flex items-baseline justify-between font-mono text-xs tabular-nums">
                <span className="font-semibold text-[#c93348]">CE Res</span>
                <strong className="text-[#141a26]">
                  {s.maxCallOiStrike ? fmtStrike(s.maxCallOiStrike) : '—'}
                </strong>
                <span className="text-[10.5px] text-[#6b7385]">{fmtOi(s.maxCallOi)}</span>
              </div>
              <div className="mt-1 flex items-baseline justify-between font-mono text-xs tabular-nums">
                <span className="font-semibold text-[#1b8a4b]">PE Sup</span>
                <strong className="text-[#141a26]">
                  {s.maxPutOiStrike ? fmtStrike(s.maxPutOiStrike) : '—'}
                </strong>
                <span className="text-[10.5px] text-[#6b7385]">{fmtOi(s.maxPutOi)}</span>
              </div>
              <div className="mt-1.5 truncate font-mono text-[10px] text-[#6b7385] tabular-nums">
                Fresh ΔOI: CE {s.topCallAddStrike ? fmtStrike(s.topCallAddStrike) : '—'} · PE{' '}
                {s.topPutAddStrike ? fmtStrike(s.topPutAddStrike) : '—'}
              </div>
            </div>

            {/* 5. ATM Straddle & Expected Range */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
              <div className="text-[11px] font-semibold text-[#6b7385]">ATM STRADDLE</div>
              <div className="mt-1 font-mono text-xl font-bold tabular-nums text-[#141a26]">
                {s.atmStraddle != null ? `₹${s.atmStraddle.toFixed(1)}` : '—'}
              </div>
              <div className="mt-1 text-[10.5px] text-[#6b7385]">Implied Expiry Range</div>
              <div className="mt-0.5 font-mono text-[10.5px] font-semibold text-[#141a26] tabular-nums">
                {s.expectedLow != null && s.expectedHigh != null
                  ? `${Math.round(s.expectedLow).toLocaleString('en-IN')} – ${Math.round(s.expectedHigh).toLocaleString('en-IN')}`
                  : '—'}
              </div>
            </div>
          </div>

          {/* Visual OI Wall Radar (ATM ±5 strikes) */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
              <div className="flex items-center gap-2">
                <BarChart3 className="h-4 w-4 text-[#141a26]" />
                <h2 className="font-display text-lg font-bold text-[#141a26]">
                  ATM OI WALL RADAR ({data.sym} · {data.expiry})
                </h2>
              </div>
              <div className="flex items-center gap-4 text-[11px] font-semibold">
                <span className="flex items-center gap-1.5 text-[#c93348]">
                  <span className="h-2.5 w-2.5 rounded-xs bg-[#e11d48]/80" />
                  Call OI (Resistance)
                </span>
                <span className="flex items-center gap-1.5 text-[#1b8a4b]">
                  <span className="h-2.5 w-2.5 rounded-xs bg-[#16a34a]/80" />
                  Put OI (Support)
                </span>
              </div>
            </div>

            <div className="mt-3 space-y-1.5">
              {radarRows.map((r) => {
                const ceW = Math.max(2, Math.round((r.call.oi / maxVisibleOi) * 100));
                const peW = Math.max(2, Math.round((r.put.oi / maxVisibleOi) * 100));
                return (
                  <div
                    key={r.strike}
                    className={`grid grid-cols-[1fr_76px_1fr] items-center gap-2 rounded px-1.5 py-1 text-[11px] ${
                      r.isAtm ? 'bg-[#eef4ff] font-bold' : ''
                    }`}
                  >
                    {/* Call OI bar growing right-to-left */}
                    <div className="flex items-center justify-end gap-2">
                      <span className="hidden font-mono text-[10.5px] text-[#6b7385] tabular-nums sm:inline">
                        {fmtOi(r.call.oi)}
                      </span>
                      <div className="flex h-3 w-full max-w-[260px] justify-end overflow-hidden rounded-xs bg-[#f4f6f9]">
                        <div
                          className="h-full rounded-xs bg-[#e11d48]/75 transition-all"
                          style={{ width: `${ceW}%` }}
                        />
                      </div>
                    </div>

                    {/* Center Strike */}
                    <div className="text-center font-mono text-xs font-bold tabular-nums text-[#141a26]">
                      {fmtStrike(r.strike)}
                      {r.isAtm && <span className="ml-1 text-[9px] text-[#2563eb]">ATM</span>}
                    </div>

                    {/* Put OI bar growing left-to-right */}
                    <div className="flex items-center gap-2">
                      <div className="flex h-3 w-full max-w-[260px] overflow-hidden rounded-xs bg-[#f4f6f9]">
                        <div
                          className="h-full rounded-xs bg-[#16a34a]/75 transition-all"
                          style={{ width: `${peW}%` }}
                        />
                      </div>
                      <span className="hidden font-mono text-[10.5px] text-[#6b7385] tabular-nums sm:inline">
                        {fmtOi(r.put.oi)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Option Lot-Size & Risk-Reward Calculator (opened from any CE / PE strike) */}
          {calcOption && (
            <div ref={calcRef}>
              <RiskCalculator
                key={`${calcOption.sym}-${calcOption.lotSize}-${calcOption.title}-${calcOption.ltp}`}
                title={calcOption.title}
                sym={calcOption.sym}
                defaultEntry={calcOption.ltp}
                defaultMode="fno"
                defaultLotSize={calcOption.lotSize || data.lotSize || FNO_LOT_SIZES[data.sym] || 25}
                isOption
                onClose={() => setCalcOption(null)}
              />
            </div>
          )}

          {/* Full Option Chain Table (Responsive: clean compact ladder on Android, full columns on Desktop) */}
          <div className="rounded-lg border border-[#d9dee6] bg-white overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] px-4 py-3">
              <div>
                <h2 className="font-display text-lg font-bold text-[#141a26]">
                  LIVE OPTION CHAIN LADDER
                </h2>
                <p className="text-[11px] text-[#6b7385]">
                  Tap any strike row to inspect full Option Greeks (Delta, Theta, Gamma, Vega, Bid/Ask, Volume)
                </p>
              </div>
              <span className="font-mono text-[11px] text-[#6b7385]">
                Showing {visibleRows.length} of {data.rows.length} strikes
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#e5e9f0] bg-[#f8f9fb] text-[10.5px] font-bold uppercase text-[#6b7385]">
                    <th colSpan={5} className="hidden border-r border-[#e5e9f0] py-1.5 text-center text-[#c93348] md:table-cell">
                      CALLS (CE)
                    </th>
                    <th colSpan={3} className="border-r border-[#e5e9f0] py-1.5 text-center text-[#c93348] md:hidden">
                      CALLS (CE)
                    </th>
                    <th className="border-r border-[#e5e9f0] bg-[#eef1f5] py-1.5 text-center text-[#141a26]">
                      STRIKE
                    </th>
                    <th colSpan={5} className="hidden py-1.5 text-center text-[#1b8a4b] md:table-cell">
                      PUTS (PE)
                    </th>
                    <th colSpan={3} className="py-1.5 text-center text-[#1b8a4b] md:hidden">
                      PUTS (PE)
                    </th>
                  </tr>
                  <tr className="border-b border-[#e5e9f0] bg-[#fcfcfd] text-[10.5px] font-semibold text-[#6b7385]">
                    {/* Call headers */}
                    <th className="hidden py-2 pl-3 pr-1.5 text-left md:table-cell">Buildup</th>
                    <th className="hidden py-2 px-1.5 text-right md:table-cell">IV</th>
                    <th className="py-2 px-1.5 text-right">ΔOI</th>
                    <th className="py-2 px-1.5 text-right">OI</th>
                    <th className="border-r border-[#e5e9f0] py-2 px-2 text-right">LTP</th>

                    {/* Strike header */}
                    <th className="border-r border-[#e5e9f0] bg-[#f4f6f9] py-2 px-2 text-center font-mono text-[#141a26]">
                      Price
                    </th>

                    {/* Put headers */}
                    <th className="py-2 px-2 text-left">LTP</th>
                    <th className="py-2 px-1.5 text-left">OI</th>
                    <th className="py-2 px-1.5 text-left">ΔOI</th>
                    <th className="hidden py-2 px-1.5 text-left md:table-cell">IV</th>
                    <th className="hidden py-2 pl-1.5 pr-3 text-right md:table-cell">Buildup</th>
                  </tr>
                </thead>

                <tbody className="divide-y divide-[#eef1f5]">
                  {visibleRows.map((r) => {
                    const isExpanded = expandedStrike === r.strike;
                    const callItm = r.strike < data.spot;
                    const putItm = r.strike > data.spot;
                    const ceBarPct = Math.min(100, Math.round((r.call.oi / maxVisibleOi) * 100));
                    const peBarPct = Math.min(100, Math.round((r.put.oi / maxVisibleOi) * 100));

                    return (
                      <StrikeLadderRow
                        key={r.strike}
                        row={r}
                        callItm={callItm}
                        putItm={putItm}
                        ceBarPct={ceBarPct}
                        peBarPct={peBarPct}
                        isExpanded={isExpanded}
                        isMaxCall={s.maxCallOiStrike === r.strike}
                        isMaxPut={s.maxPutOiStrike === r.strike}
                        isMaxPain={s.maxPain === r.strike}
                        onToggle={() => setExpandedStrike(isExpanded ? null : r.strike)}
                        onCalcOption={(optType, ltp) => {
                          setCalcOption({
                            sym: data.sym,
                            title: `${data.sym} ${fmtStrike(r.strike)} ${optType}`,
                            ltp,
                            lotSize: data.lotSize || FNO_LOT_SIZES[data.sym] || 25,
                          });
                        }}
                      />
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
        </>
      )}
        </>
      )}
    </div>
  );
}

interface StrikeLadderRowProps {
  row: OptionStrikeRow;
  callItm: boolean;
  putItm: boolean;
  ceBarPct: number;
  peBarPct: number;
  isExpanded: boolean;
  isMaxCall: boolean;
  isMaxPut: boolean;
  isMaxPain: boolean;
  onToggle: () => void;
  onCalcOption: (optType: 'CE' | 'PE', ltp: number) => void;
}

function StrikeLadderRow({
  row,
  callItm,
  putItm,
  ceBarPct,
  peBarPct,
  isExpanded,
  isMaxCall,
  isMaxPut,
  isMaxPain,
  onToggle,
  onCalcOption,
}: StrikeLadderRowProps) {
  const { call, put } = row;
  const callBg = row.isAtm ? 'bg-[#eef4ff]' : callItm ? 'bg-[#fffaf0]' : 'bg-white';
  const putBg = row.isAtm ? 'bg-[#eef4ff]' : putItm ? 'bg-[#fffaf0]' : 'bg-white';

  return (
    <>
      <tr
        onClick={onToggle}
        className="cursor-pointer transition-colors hover:bg-[#f4f7fc]"
      >
        {/* CALL SIDE */}
        <td className={`hidden py-2.5 pl-3 pr-1.5 text-[11px] font-semibold md:table-cell ${callBg} ${buildupTone(call.buildup)}`}>
          {call.buildup === 'Neutral' ? '—' : call.buildup}
        </td>
        <td className={`hidden py-2.5 px-1.5 text-right font-mono text-[11px] text-[#525b6e] tabular-nums md:table-cell ${callBg}`}>
          {call.iv > 0 ? `${call.iv.toFixed(1)}%` : '—'}
        </td>
        <td
          className={`py-2.5 px-1.5 text-right font-mono text-[11px] tabular-nums ${callBg} ${
            call.oiChg > 0 ? 'text-[#c93348]' : call.oiChg < 0 ? 'text-[#1b8a4b]' : 'text-[#8a93a6]'
          }`}
        >
          {fmtSignedOi(call.oiChg)}
        </td>
        <td className={`relative py-2.5 px-1.5 text-right font-mono text-[11px] tabular-nums ${callBg}`}>
          <div
            className="pointer-events-none absolute inset-y-1 right-0 bg-[#e11d48]/10"
            style={{ width: `${ceBarPct}%` }}
          />
          <span className={`relative font-semibold ${isMaxCall ? 'text-[#c93348] underline' : 'text-[#141a26]'}`}>
            {fmtOi(call.oi)}
          </span>
        </td>
        <td className={`border-r border-[#e5e9f0] py-2.5 px-2 text-right font-mono tabular-nums ${callBg}`}>
          <div className="font-bold text-[#141a26]">{call.ltp > 0 ? call.ltp.toFixed(1) : '—'}</div>
          <div className={`text-[10px] ${call.chg >= 0 ? 'text-[#1b8a4b]' : 'text-[#c93348]'}`}>
            {call.chg >= 0 ? '+' : ''}
            {call.chg.toFixed(1)}
          </div>
        </td>

        {/* CENTER STRIKE */}
        <td
          className={`border-r border-[#e5e9f0] py-2.5 px-2 text-center font-mono tabular-nums ${
            row.isAtm ? 'bg-[#141a26] text-white' : 'bg-[#f4f6f9] text-[#141a26]'
          }`}
        >
          <div className="flex items-center justify-center gap-0.5 text-xs font-bold">
            <span>{fmtStrike(row.strike)}</span>
            {isExpanded ? <ChevronUp className="h-3 w-3 opacity-70" /> : <ChevronDown className="h-3 w-3 opacity-40" />}
          </div>
          <div className={`text-[9.5px] font-semibold ${row.isAtm ? 'text-[#93c5fd]' : 'text-[#6b7385]'}`}>
            {row.isAtm ? 'ATM' : isMaxPain ? 'MAX PAIN' : row.pcr != null ? `PCR ${row.pcr.toFixed(1)}` : ''}
          </div>
        </td>

        {/* PUT SIDE */}
        <td className={`py-2.5 px-2 text-left font-mono tabular-nums ${putBg}`}>
          <div className="font-bold text-[#141a26]">{put.ltp > 0 ? put.ltp.toFixed(1) : '—'}</div>
          <div className={`text-[10px] ${put.chg >= 0 ? 'text-[#1b8a4b]' : 'text-[#c93348]'}`}>
            {put.chg >= 0 ? '+' : ''}
            {put.chg.toFixed(1)}
          </div>
        </td>
        <td className={`relative py-2.5 px-1.5 text-left font-mono text-[11px] tabular-nums ${putBg}`}>
          <div
            className="pointer-events-none absolute inset-y-1 left-0 bg-[#16a34a]/12"
            style={{ width: `${peBarPct}%` }}
          />
          <span className={`relative font-semibold ${isMaxPut ? 'text-[#1b8a4b] underline' : 'text-[#141a26]'}`}>
            {fmtOi(put.oi)}
          </span>
        </td>
        <td
          className={`py-2.5 px-1.5 text-left font-mono text-[11px] tabular-nums ${putBg} ${
            put.oiChg > 0 ? 'text-[#1b8a4b]' : put.oiChg < 0 ? 'text-[#c93348]' : 'text-[#8a93a6]'
          }`}
        >
          {fmtSignedOi(put.oiChg)}
        </td>
        <td className={`hidden py-2.5 px-1.5 text-left font-mono text-[11px] text-[#525b6e] tabular-nums md:table-cell ${putBg}`}>
          {put.iv > 0 ? `${put.iv.toFixed(1)}%` : '—'}
        </td>
        <td className={`hidden py-2.5 pl-1.5 pr-3 text-right text-[11px] font-semibold md:table-cell ${putBg} ${buildupTone(put.buildup)}`}>
          {put.buildup === 'Neutral' ? '—' : put.buildup}
        </td>
      </tr>

      {/* Expandable Greeks & Depth Drawer (works identically on Android & Desktop) */}
      {isExpanded && (
        <tr className="bg-[#f8faff]">
          <td colSpan={11} className="px-3 py-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-md border border-[#e5e9f0] bg-white p-2.5">
                <div className="flex items-center justify-between text-[11px]">
                  <strong className="text-[#c93348]">{fmtStrike(row.strike)} CE · Call Greeks</strong>
                  <span className={`font-semibold ${buildupTone(call.buildup)}`}>{call.buildup}</span>
                </div>
                <div className="mt-2 grid grid-cols-4 gap-2 font-mono text-[11px] tabular-nums">
                  <div>
                    <div className="text-[9.5px] text-[#6b7385]">Delta</div>
                    <div className="font-bold text-[#141a26]">{call.delta.toFixed(3)}</div>
                  </div>
                  <div>
                    <div className="text-[9.5px] text-[#6b7385]">Theta</div>
                    <div className="font-bold text-[#141a26]">{call.theta.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-[9.5px] text-[#6b7385]">IV / Vega</div>
                    <div className="font-bold text-[#141a26]">
                      {call.iv.toFixed(1)}% / {call.vega.toFixed(1)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[9.5px] text-[#6b7385]">Vol</div>
                    <div className="font-bold text-[#141a26]">{fmtOi(call.volume)}</div>
                  </div>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px] text-[#6b7385] tabular-nums">
                  <span>
                    Bid ₹{call.bidPrice.toFixed(2)} · Ask ₹{call.askPrice.toFixed(2)} · Gamma {call.gamma.toFixed(4)}
                  </span>
                  {call.ltp > 0 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCalcOption('CE', call.ltp);
                      }}
                      className="inline-flex min-h-[30px] items-center gap-1 rounded border border-[#2563eb] bg-[#eff5ff] px-2 font-sans text-[11px] font-semibold text-[#1d4ed8] hover:bg-[#dbeafe]"
                    >
                      <Calculator className="h-3 w-3" />
                      Calc CE Lots
                    </button>
                  )}
                </div>
              </div>

              <div className="rounded-md border border-[#e5e9f0] bg-white p-2.5">
                <div className="flex items-center justify-between text-[11px]">
                  <strong className="text-[#1b8a4b]">{fmtStrike(row.strike)} PE · Put Greeks</strong>
                  <span className={`font-semibold ${buildupTone(put.buildup)}`}>{put.buildup}</span>
                </div>
                <div className="mt-2 grid grid-cols-4 gap-2 font-mono text-[11px] tabular-nums">
                  <div>
                    <div className="text-[9.5px] text-[#6b7385]">Delta</div>
                    <div className="font-bold text-[#141a26]">{put.delta.toFixed(3)}</div>
                  </div>
                  <div>
                    <div className="text-[9.5px] text-[#6b7385]">Theta</div>
                    <div className="font-bold text-[#141a26]">{put.theta.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-[9.5px] text-[#6b7385]">IV / Vega</div>
                    <div className="font-bold text-[#141a26]">
                      {put.iv.toFixed(1)}% / {put.vega.toFixed(1)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[9.5px] text-[#6b7385]">Vol</div>
                    <div className="font-bold text-[#141a26]">{fmtOi(put.volume)}</div>
                  </div>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px] text-[#6b7385] tabular-nums">
                  <span>
                    Bid ₹{put.bidPrice.toFixed(2)} · Ask ₹{put.askPrice.toFixed(2)} · Gamma {put.gamma.toFixed(4)}
                  </span>
                  {put.ltp > 0 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCalcOption('PE', put.ltp);
                      }}
                      className="inline-flex min-h-[30px] items-center gap-1 rounded border border-[#2563eb] bg-[#eff5ff] px-2 font-sans text-[11px] font-semibold text-[#1d4ed8] hover:bg-[#dbeafe]"
                    >
                      <Calculator className="h-3 w-3" />
                      Calc PE Lots
                    </button>
                  )}
                </div>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
