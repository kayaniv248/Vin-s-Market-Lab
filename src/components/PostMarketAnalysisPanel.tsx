import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  MinusCircle,
  RefreshCw,
  RotateCcw,
  Search,
  X,
  XCircle,
} from 'lucide-react';
import type { AlertCategory, PostMarketAnalysisResponse, PostMarketOutcome, PostMarketTradeAudit } from '../types/market';
import { authFetch } from '../utils/auth';
import { fmtAgo, fmtInr } from '../utils/format';

interface PostMarketAnalysisPanelProps {
  onSelectSymbol: (sym: string, tf?: string) => void;
  totalAlertsCount?: number;
  sentAlertsCount?: number;
}

function fmtSignedInr(n: number): string {
  const abs = Math.abs(Math.round(n)).toLocaleString('en-IN');
  if (n > 0) return `+₹${abs}`;
  if (n < 0) return `-₹${abs}`;
  return '₹0';
}

function outcomeTextClass(outcome: PostMarketOutcome): string {
  if (outcome === 'TARGET_2' || outcome === 'TARGET_1') return 'text-[#17603a] font-bold';
  if (outcome === 'PROFIT') return 'text-[#1b8a4b] font-semibold';
  if (outcome === 'SL_HIT') return 'text-[#b42336] font-bold';
  if (outcome === 'LOSS') return 'text-[#c93348] font-semibold';
  return 'text-[#525b6e] font-medium';
}

function isSucceededOutcome(t: PostMarketTradeAudit): boolean {
  return t.outcome === 'TARGET_2' || t.outcome === 'TARGET_1' || t.outcome === 'PROFIT' || t.oneLotPnl > 0;
}

function isFailedOutcome(t: PostMarketTradeAudit): boolean {
  return t.outcome === 'SL_HIT' || t.outcome === 'LOSS' || t.oneLotPnl < 0;
}

interface ComputedStockAvg {
  rowCount: number;
  wins: number;
  losses: number;
  avgEntry: number;
  avgExit: number;
  avgPct: number;
  avgPnl: number;
  netPnl: number;
}

const CORE_RULES: AlertCategory[] = [
  'DS_ZONE',
  'ORB_VWAP',
  'SWING_VCP',
  'MOMENTUM',
  'OPTION_OI',
  'OPTION_SIGNAL',
];

const RULE_LABELS: Record<AlertCategory, string> = {
  DS_ZONE: 'Demand & Supply Zone',
  ORB_VWAP: '15m ORB / VWAP',
  SWING_VCP: 'Swing VCP',
  MOMENTUM: 'Momentum Surge',
  OPTION_OI: 'Option Chain OI / PCR',
  OPTION_SIGNAL: 'Option Signal (CE / PE)',
  CUSTOM: 'Custom Price Alert',
};

interface RuleChartRow {
  category: AlertCategory;
  label: string;
  total: number;
  wins: number;
  losses: number;
  flat: number;
  winRate: number;
  netPnl: number;
  status: 'Strong' | 'Mixed' | 'Low' | 'Pending' | 'No Trades';
}

export function PostMarketAnalysisPanel({
  onSelectSymbol,
  totalAlertsCount = 0,
  sentAlertsCount = 0,
}: PostMarketAnalysisPanelProps) {
  const [scope, setScope] = useState<'today' | 'all'>('today');
  const [deliveryFilter, setDeliveryFilter] = useState<'sent' | 'all'>('sent');
  const [instFilter, setInstFilter] = useState<'ALL' | 'EQUITY' | 'INDEX_OPT' | 'STOCK_OPT'>('ALL');
  const [outcomeFilter, setOutcomeFilter] = useState<'ALL' | 'SUCCEEDED' | 'FAILED' | 'FLAT'>('ALL');
  const [ruleFilter, setRuleFilter] = useState<'ALL' | AlertCategory>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [data, setData] = useState<PostMarketAnalysisResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadAnalysis = useCallback(
    async (targetScope: 'today' | 'all', targetDelivery: 'sent' | 'all', refreshOpen = false) => {
      setLoading(true);
      setError(null);
      try {
        const refreshQs = refreshOpen ? '&refresh=1' : '';
        const res = await authFetch(
          `/api/postmarket/analysis?scope=${targetScope}&delivery=${targetDelivery}${refreshQs}`
        );
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
        setData(json as PostMarketAnalysisResponse);
      } catch (err: any) {
        setError(err?.message || 'Could not load Post-Market 1-Lot Analysis.');
      } finally {
        setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    loadAnalysis(scope, deliveryFilter, false);
  }, [scope, deliveryFilter, totalAlertsCount, sentAlertsCount, loadAnalysis]);

  const filteredTrades = useMemo(() => {
    if (!data) return [];
    const q = searchQuery.trim().toUpperCase();
    return data.trades.filter((t) => {
      if (instFilter !== 'ALL' && t.instrumentType !== instFilter) return false;
      if (ruleFilter !== 'ALL' && t.category !== ruleFilter) return false;
      if (outcomeFilter === 'SUCCEEDED' && !isSucceededOutcome(t)) return false;
      if (outcomeFilter === 'FAILED' && !isFailedOutcome(t)) return false;
      if (outcomeFilter === 'FLAT' && (isSucceededOutcome(t) || isFailedOutcome(t))) return false;
      if (q && !t.contractLabel.toUpperCase().includes(q) && !t.sym.toUpperCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [data, instFilter, ruleFilter, outcomeFilter, searchQuery]);

  // Compute live per-stock averages across consecutive rows of the same contractLabel
  const groupAverages = useMemo(() => {
    const groups = new Map<string, PostMarketTradeAudit[]>();
    for (const t of filteredTrades) {
      const arr = groups.get(t.contractLabel) || [];
      arr.push(t);
      groups.set(t.contractLabel, arr);
    }
    const out = new Map<string, ComputedStockAvg>();
    for (const [label, rows] of groups.entries()) {
      if (rows.length < 2) continue;
      const n = rows.length;
      let wins = 0;
      let losses = 0;
      let sumEntry = 0;
      let sumExit = 0;
      let sumPct = 0;
      let sumPnl = 0;
      for (const r of rows) {
        sumEntry += r.entryPrice;
        sumExit += r.exitPrice;
        sumPct += r.pctMove;
        sumPnl += r.oneLotPnl;
        if (isSucceededOutcome(r)) wins++;
        else if (isFailedOutcome(r)) losses++;
      }
      out.set(label, {
        rowCount: n,
        wins,
        losses,
        avgEntry: Math.round((sumEntry / n) * 100) / 100,
        avgExit: Math.round((sumExit / n) * 100) / 100,
        avgPct: Math.round((sumPct / n) * 100) / 100,
        avgPnl: Math.round(sumPnl / n),
        netPnl: sumPnl,
      });
    }
    return out;
  }, [filteredTrades]);

  const ruleChartData = useMemo(() => {
    const map = new Map<AlertCategory, { category: AlertCategory; total: number; wins: number; losses: number; flat: number; netPnl: number }>();
    const ensure = (cat: AlertCategory) => {
      let row = map.get(cat);
      if (!row) {
        row = { category: cat, total: 0, wins: 0, losses: 0, flat: 0, netPnl: 0 };
        map.set(cat, row);
      }
      return row;
    };
    for (const cat of CORE_RULES) ensure(cat);

    const q = searchQuery.trim().toUpperCase();
    for (const t of data?.trades || []) {
      if (instFilter !== 'ALL' && t.instrumentType !== instFilter) continue;
      if (q && !t.contractLabel.toUpperCase().includes(q) && !t.sym.toUpperCase().includes(q)) continue;
      const r = ensure(t.category);
      r.total += 1;
      if (isSucceededOutcome(t)) r.wins += 1;
      else if (isFailedOutcome(t)) r.losses += 1;
      else r.flat += 1;
      r.netPnl += t.oneLotPnl;
    }

    const rows: RuleChartRow[] = Array.from(map.values())
      .map((r) => {
        const decided = r.wins + r.losses;
        const winRate = decided > 0 ? (r.wins / decided) * 100 : 0;
        const status: RuleChartRow['status'] =
          r.total === 0
            ? 'No Trades'
            : decided === 0
              ? 'Pending'
              : r.netPnl < 0 || winRate < 40
                ? 'Low'
                : r.netPnl > 0 && winRate >= 60
                  ? 'Strong'
                  : 'Mixed';
        return {
          category: r.category,
          label: RULE_LABELS[r.category] || r.category,
          total: r.total,
          wins: r.wins,
          losses: r.losses,
          flat: r.flat,
          winRate,
          netPnl: r.netPnl,
          status,
        };
      })
      .sort((a, b) => {
        if (a.total > 0 && b.total === 0) return -1;
        if (a.total === 0 && b.total > 0) return 1;
        if (b.netPnl !== a.netPnl) return b.netPnl - a.netPnl;
        return a.label.localeCompare(b.label);
      });

    const maxCount = Math.max(1, ...rows.map((r) => Math.max(r.wins, r.losses, r.flat)));
    return { rows, maxCount };
  }, [data, instFilter, searchQuery]);

  const s = data?.summary;

  return (
    <div className="space-y-4">
      {/* Header & Actions */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <ClipboardCheck className="h-5 w-5 text-[#1b8a4b]" />
              <h2 className="font-display text-2xl font-bold text-[#141a26] leading-none">
                POST-MARKET <span className="text-[#1b8a4b]">1-LOT</span> AUDIT TABLE
              </h2>
            </div>
            <p className="mt-1.5 text-xs text-[#6b7385]">
              Saved outcomes load instantly with exact SL, Target 1 &amp; Target 2 hit times, sideways Re-Entry rows, and per-stock averages. Auto-pushes at your scheduled IST time (set in <strong>Settings → Scanners &amp; Schedule</strong>, manual send in <strong>Telegram Bot</strong>).
            </p>
            {data && s && s.totalAlerts > 0 && (
              <p className="mt-1 font-mono text-[11px] font-medium text-[#525b6e] tabular-nums">
                {data.finalizedCount ?? 0} finalized · {data.openCount ?? 0} open
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => loadAnalysis(scope, deliveryFilter, true)}
              disabled={loading}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60 whitespace-nowrap"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh Open Trades
            </button>
          </div>
        </div>

        {data && (
          <div className="mt-3 flex flex-col gap-2.5 border-t border-[#eef1f5] pt-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                {([
                  ['today', 'Today'],
                  ['all', 'All Dates'],
                ] as const).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setScope(val)}
                    className={`min-h-[34px] rounded px-2.5 text-xs font-semibold whitespace-nowrap ${
                      scope === val ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                {([
                  ['sent', 'Sent Only'],
                  ['all', 'All Logged'],
                ] as const).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setDeliveryFilter(val)}
                    className={`min-h-[34px] rounded px-2.5 text-xs font-semibold whitespace-nowrap ${
                      deliveryFilter === val ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5 overflow-x-auto max-w-full no-scrollbar">
                {([
                  ['ALL', 'All'],
                  ['EQUITY', 'Stocks & ORB'],
                  ['INDEX_OPT', 'Index Opt'],
                  ['STOCK_OPT', 'Stock Opt'],
                ] as const).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setInstFilter(val)}
                    className={`min-h-[34px] rounded px-2.5 text-xs font-semibold whitespace-nowrap shrink-0 ${
                      instFilter === val ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5 overflow-x-auto max-w-full no-scrollbar">
                {([
                  ['ALL', 'All'],
                  ['SUCCEEDED', 'Succeeded'],
                  ['FAILED', 'Failed'],
                  ['FLAT', 'Flat'],
                ] as const).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setOutcomeFilter(val)}
                    className={`min-h-[34px] rounded px-2.5 text-xs font-semibold whitespace-nowrap shrink-0 ${
                      outcomeFilter === val ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative flex-1 sm:w-44 sm:flex-initial">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#8a93a6]" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter stock…"
                  className="h-9 w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] pl-8 pr-2.5 font-mono text-xs text-[#141a26] placeholder:text-[#8a93a6] focus:border-[#141a26] focus:bg-white focus:outline-none"
                />
              </div>
              <span className="font-mono text-[11px] text-[#6b7385] whitespace-nowrap">
                Session {data.sessionDate} · {fmtAgo(data.analyzedAt)}
              </span>
            </div>
          </div>
        )}

        {deliveryFilter === 'all' && (
          <p className="mt-2.5 rounded-md border border-[#f2d398] bg-[#fff8ea] px-3 py-2 text-[11px] font-medium text-[#8a5700]">
            Showing <strong>All Logged</strong> signals (including unsent or dev-only scans). Switch to <strong>Sent Only</strong> to match live Telegram-sent trades.
          </p>
        )}

        {data && ((data.excludedUnsentCount || 0) > 0 || (data.excludedExitCount || 0) > 0) && (
          <p className="mt-2.5 border-t border-[#eef1f5] pt-2 text-[11px] font-medium text-[#525b6e]">
            {[
              (data.excludedUnsentCount || 0) > 0
                ? `${data.excludedUnsentCount} unsent/after-hours signal${data.excludedUnsentCount === 1 ? '' : 's'} hidden (switch to All Logged to preview)`
                : null,
              (data.excludedExitCount || 0) > 0
                ? `${data.excludedExitCount} exit update${data.excludedExitCount === 1 ? '' : 's'} excluded from new recommendations`
                : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-[#f5c2c7] bg-[#fdf2f4] p-4 text-xs text-[#9b1c2c]">
          <strong className="font-semibold">Audit Error:</strong> {error}
        </div>
      )}

      {loading && !data && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="h-24 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
          ))}
        </div>
      )}

      {/* Empty State */}
      {data && s && s.totalAlerts === 0 && (
        <div className="rounded-lg border border-[#d9dee6] bg-white p-8 text-center">
          <BarChart3 className="mx-auto h-7 w-7 text-[#8a93a6]" />
          <h3 className="mt-2.5 text-sm font-bold text-[#141a26]">
            {deliveryFilter === 'sent' && (data.excludedUnsentCount || 0) > 0
              ? 'No Telegram-Sent Signals for This Date'
              : 'No Recommended Stocks or Options Logged Yet'}
          </h3>
          <p className="mx-auto mt-1 max-w-md text-xs text-[#6b7385]">
            {deliveryFilter === 'sent' && (data.excludedUnsentCount || 0) > 0 ? (
              <>
                <strong>{data.excludedUnsentCount}</strong> unsent or after-hours scan signal
                {data.excludedUnsentCount === 1 ? ' is' : 's are'} hidden so this report strictly matches what went to Telegram. Switch to <strong>All Logged</strong> to inspect them.
              </>
            ) : (
              <>
                Telegram-sent alerts are logged and tracked automatically during market hours with real intraday SL, T1 &amp; T2 hit times and sideways Re-Entry detection.
              </>
            )}
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            {deliveryFilter === 'sent' && (data.excludedUnsentCount || 0) > 0 && (
              <button
                type="button"
                onClick={() => setDeliveryFilter('all')}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-4 text-xs font-semibold text-[#141a26] hover:border-[#141a26]"
              >
                Show All Logged ({data.excludedUnsentCount})
              </button>
            )}
            {scope === 'today' && totalAlertsCount > 0 && (
              <button
                type="button"
                onClick={() => setScope('all')}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-4 text-xs font-semibold text-[#141a26] hover:border-[#141a26]"
              >
                Show All Days ({totalAlertsCount})
              </button>
            )}
            <button
              type="button"
              onClick={() => loadAnalysis(scope, deliveryFilter, true)}
              disabled={loading}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-4 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              {loading ? 'Refreshing…' : 'Refresh Open Trades'}
            </button>
          </div>
        </div>
      )}

      {/* TOP HEAD COUNTS & 1-LOT SCORECARD */}
      {data && s && s.totalAlerts > 0 && (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {/* 1. Total Recommended */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#6b7385]">
                Total Recommended
              </div>
              <div className="mt-1 flex items-baseline gap-2 font-mono tabular-nums">
                <span className="text-2xl font-bold text-[#141a26]">{s.uniqueInstruments}</span>
                <span className="text-xs font-semibold text-[#6b7385]">({s.totalAlerts} rows)</span>
              </div>
              <div className="mt-1 font-mono text-[11px] text-[#525b6e] tabular-nums">
                Stk {s.stocksCount} · Opt {s.optionsCount}
                {s.reentryCount > 0 ? ` · ${s.reentryCount} Re-Entry` : ''}
              </div>
            </div>

            {/* 2. Succeeded */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
              <div className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-[#17603a]">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Succeeded
              </div>
              <div className="mt-1 font-mono text-2xl font-bold tabular-nums text-[#1b8a4b]">
                {s.succeededCount}
              </div>
              <div className="mt-1 font-mono text-[11px] text-[#525b6e] tabular-nums">
                Stk {s.succeededStocks} · Opt {s.succeededOptions} · {s.targetsHit} Tgt Hit
              </div>
            </div>

            {/* 3. Failed */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
              <div className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-[#b42336]">
                <XCircle className="h-3.5 w-3.5" />
                Failed
              </div>
              <div className="mt-1 font-mono text-2xl font-bold tabular-nums text-[#c93348]">
                {s.failedCount}
              </div>
              <div className="mt-1 font-mono text-[11px] text-[#525b6e] tabular-nums">
                Stk {s.failedStocks} · Opt {s.failedOptions} · {s.slHit} SL Hit
              </div>
            </div>

            {/* 4. Win Rate & Open/Flat */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#6b7385]">
                Win Rate &amp; Flat
              </div>
              <div className="mt-1 font-mono text-2xl font-bold tabular-nums text-[#141a26]">
                {s.winRate.toFixed(0)}%
              </div>
              <div className="mt-1 font-mono text-[11px] text-[#525b6e] tabular-nums">
                Open/Flat {s.openFlatCount} · PF {s.profitFactor != null ? `${s.profitFactor.toFixed(2)}x` : '—'}
              </div>
            </div>

            {/* 5. Net 1-Lot P&L */}
            <div className="col-span-2 rounded-lg border border-[#d9dee6] bg-white p-3.5 sm:col-span-1">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#6b7385]">
                Net 1-Lot P&amp;L
              </div>
              <div
                className={`mt-1 font-mono text-2xl font-bold tabular-nums ${
                  s.totalOneLotPnl > 0
                    ? 'text-[#1b8a4b]'
                    : s.totalOneLotPnl < 0
                      ? 'text-[#c93348]'
                      : 'text-[#141a26]'
                }`}
              >
                {fmtSignedInr(s.totalOneLotPnl)}
              </div>
              <div className="mt-1 font-mono text-[10.5px] tabular-nums text-[#525b6e]">
                <span className="text-[#1b8a4b]">+₹{s.grossProfit.toLocaleString('en-IN')}</span>
                {' / '}
                <span className="text-[#c93348]">-₹{s.grossLoss.toLocaleString('en-IN')}</span>
              </div>
            </div>
          </div>

          {/* RULE PERFORMANCE BAR CHART (PROFIT vs LOSS COUNTS PER RULE) */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
            <div className="flex flex-col gap-2 border-b border-[#eef1f5] pb-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <div className="flex items-center gap-2">
                  <BarChart3 className="h-4 w-4 text-[#141a26]" />
                  <h3 className="font-display text-lg font-bold text-[#141a26] leading-none">
                    RULE PERFORMANCE: PROFIT vs LOSS COUNTS
                  </h3>
                </div>
                <p className="mt-1 text-[11px] text-[#6b7385]">
                  Click any rule to filter the trade table below and spot low-performing rules to pause.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-[11px] font-semibold text-[#525b6e]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-xs bg-[#1b8a4b]" />
                  Profit
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-xs bg-[#c93348]" />
                  Loss
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-xs bg-[#cbd2de]" />
                  Flat / Open
                </span>
                {ruleFilter !== 'ALL' && (
                  <button
                    type="button"
                    onClick={() => setRuleFilter('ALL')}
                    className="rounded border border-[#d9dee6] bg-[#f8f9fb] px-2 py-0.5 text-[11px] font-semibold text-[#141a26] hover:border-[#141a26]"
                  >
                    Clear Rule Filter
                  </button>
                )}
              </div>
            </div>

            <div className="mt-3 space-y-2.5">
              {ruleChartData.rows.map((r) => {
                const isSelected = ruleFilter === r.category;
                const decided = r.wins + r.losses;
                const winPct = (r.wins / ruleChartData.maxCount) * 100;
                const lossPct = (r.losses / ruleChartData.maxCount) * 100;
                const flatPct = (r.flat / ruleChartData.maxCount) * 100;
                const statusClass =
                  r.status === 'Strong'
                    ? 'text-[#17603a]'
                    : r.status === 'Low'
                      ? 'text-[#b42336]'
                      : r.status === 'Mixed'
                        ? 'text-[#92540a]'
                        : 'text-[#8a93a6]';

                return (
                  <button
                    key={r.category}
                    type="button"
                    onClick={() => setRuleFilter((prev) => (prev === r.category ? 'ALL' : r.category))}
                    className={`w-full rounded-md border px-3 py-2.5 text-left transition-colors ${
                      isSelected
                        ? 'border-[#141a26] bg-[#f4f7fc]'
                        : 'border-[#eef1f5] bg-[#fbfcfe] hover:border-[#cbd2de] hover:bg-[#f4f6f9]'
                    }`}
                  >
                    <div className="grid grid-cols-1 gap-2 md:grid-cols-[200px_1fr_140px] md:items-center md:gap-4">
                      {/* Rule label & status */}
                      <div className="min-w-0">
                        <div className="flex items-center justify-between gap-2 md:justify-start">
                          <span className="truncate text-xs font-bold text-[#141a26]">{r.label}</span>
                          <span className={`font-mono text-[10px] font-bold uppercase ${statusClass}`}>
                            {r.status}
                          </span>
                        </div>
                        <div className="mt-0.5 font-mono text-[10.5px] text-[#6b7385] tabular-nums">
                          {r.total} trade{r.total === 1 ? '' : 's'}
                          {decided > 0 ? ` · ${r.winRate.toFixed(0)}% win` : ''}
                        </div>
                      </div>

                      {/* Horizontal grouped Profit / Loss / Flat bars */}
                      <div className="space-y-1.5">
                        {/* Profit bar */}
                        <div className="flex items-center gap-2">
                          <div className="relative h-3 flex-1 overflow-hidden rounded-xs bg-[#eef1f5]">
                            {r.wins > 0 && (
                              <div
                                className="h-full rounded-xs bg-[#1b8a4b] transition-all duration-300"
                                style={{ width: `${Math.max(3, winPct)}%` }}
                              />
                            )}
                          </div>
                          <span className="w-8 text-right font-mono text-[11px] font-bold tabular-nums text-[#1b8a4b]">
                            {r.wins}
                          </span>
                        </div>

                        {/* Loss bar */}
                        <div className="flex items-center gap-2">
                          <div className="relative h-3 flex-1 overflow-hidden rounded-xs bg-[#eef1f5]">
                            {r.losses > 0 && (
                              <div
                                className="h-full rounded-xs bg-[#c93348] transition-all duration-300"
                                style={{ width: `${Math.max(3, lossPct)}%` }}
                              />
                            )}
                          </div>
                          <span className="w-8 text-right font-mono text-[11px] font-bold tabular-nums text-[#c93348]">
                            {r.losses}
                          </span>
                        </div>

                        {/* Flat / Open bar (only show when flat count > 0) */}
                        {r.flat > 0 && (
                          <div className="flex items-center gap-2">
                            <div className="relative h-2.5 flex-1 overflow-hidden rounded-xs bg-[#eef1f5]">
                              <div
                                className="h-full rounded-xs bg-[#aeb6c4] transition-all duration-300"
                                style={{ width: `${Math.max(3, flatPct)}%` }}
                              />
                            </div>
                            <span className="w-8 text-right font-mono text-[10.5px] font-semibold tabular-nums text-[#6b7385]">
                              {r.flat}
                            </span>
                          </div>
                        )}
                      </div>

                      {/* Net P&L summary */}
                      <div className="flex items-center justify-between border-t border-[#eef1f5] pt-1.5 font-mono tabular-nums md:block md:border-t-0 md:pt-0 md:text-right">
                        <span className="text-[10.5px] text-[#6b7385] md:hidden">Net 1-Lot P&amp;L</span>
                        <div>
                          <div
                            className={`text-sm font-bold ${
                              r.total === 0
                                ? 'text-[#8a93a6]'
                                : r.netPnl > 0
                                  ? 'text-[#1b8a4b]'
                                  : r.netPnl < 0
                                    ? 'text-[#c93348]'
                                    : 'text-[#525b6e]'
                            }`}
                          >
                            {r.total > 0 ? fmtSignedInr(r.netPnl) : '₹0'}
                          </div>
                          <div className="hidden text-[10px] text-[#6b7385] md:block">
                            {r.wins}W · {r.losses}L{r.flat > 0 ? ` · ${r.flat}F` : ''}
                          </div>
                        </div>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* FULL TABULAR LIST ORDERED BY STOCK WITH PER-STOCK AVERAGE ROW */}
          <div className="overflow-hidden rounded-lg border border-[#d9dee6] bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] px-4 py-3">
              <div>
                <h3 className="font-display text-lg font-bold text-[#141a26]">
                  STOCK-BY-STOCK AUDIT TABLE ({filteredTrades.length} rows
                  {ruleFilter !== 'ALL' ? ` · ${RULE_LABELS[ruleFilter]}` : ''}
                  {groupAverages.size > 0 ? ` · ${groupAverages.size} multi-entry averages` : ''})
                </h3>
                <p className="text-[11px] text-[#6b7385]">
                  Rows are ordered by stock/option. When SL hits first, Targets show —; if price later returns to Open, a Re-Entry row appears directly underneath with an Average calculation row.
                </p>
              </div>
              {ruleFilter !== 'ALL' && (
                <button
                  type="button"
                  onClick={() => setRuleFilter('ALL')}
                  className="inline-flex min-h-[32px] items-center gap-1 rounded border border-[#d9dee6] bg-[#f8f9fb] px-2.5 text-[11px] font-semibold text-[#141a26] hover:border-[#141a26]"
                >
                  <X className="h-3 w-3" />
                  All Rules
                </button>
              )}
            </div>

            {filteredTrades.length === 0 ? (
              <div className="p-8 text-center text-xs text-[#6b7385]">
                No recommendations match your active filters.
              </div>
            ) : (
              <>
                {/* Desktop / Tablet Full Data Table */}
                <div className="hidden overflow-x-auto md:block">
                  <table className="w-full border-collapse text-left">
                    <thead>
                      <tr className="border-b border-[#d9dee6] bg-[#f8f9fb] font-mono text-[10.5px] font-bold uppercase tracking-wider text-[#525b6e]">
                        <th className="py-2.5 pl-4 pr-2">#</th>
                        <th className="px-2.5 py-2.5">Time (IST)</th>
                        <th className="px-2.5 py-2.5">Stock / Option</th>
                        <th className="px-2.5 py-2.5 text-right">Open / Entry</th>
                        <th className="px-2.5 py-2.5 text-right">SL &amp; Hit Time</th>
                        <th className="px-2.5 py-2.5 text-right">Target 1 &amp; Time</th>
                        <th className="px-2.5 py-2.5 text-right">Target 2 &amp; Time</th>
                        <th className="px-2.5 py-2.5 text-right">Exit / Close</th>
                        <th className="px-2.5 py-2.5 text-right">1-Lot P&amp;L</th>
                        <th className="py-2.5 pl-2.5 pr-4 text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#eef1f5] text-xs">
                      {filteredTrades.map((t, idx) => {
                        const next = filteredTrades[idx + 1];
                        const isLastInStock = !next || next.contractLabel !== t.contractLabel;
                        const avg = isLastInStock ? groupAverages.get(t.contractLabel) : undefined;

                        return (
                          <Fragment key={t.alertId}>
                            <tr
                              onClick={() => onSelectSymbol(t.sym, '5m')}
                              className={`cursor-pointer transition-colors hover:bg-[#f4f7fc] ${
                                t.isReentry ? 'bg-[#fbfcfe]' : ''
                              }`}
                            >
                              <td className="py-2.5 pl-4 pr-2 font-mono text-[11px] text-[#6b7385] tabular-nums">
                                {idx + 1}
                              </td>
                              <td className="px-2.5 py-2.5 font-mono text-[11px] text-[#525b6e] whitespace-nowrap tabular-nums">
                                <div className="font-semibold text-[#141a26]">{t.recommendedAtIst}</div>
                                {t.isReentry ? (
                                  <div className="mt-0.5 inline-flex items-center gap-1 text-[10px] font-bold text-[#2563eb]">
                                    <RotateCcw className="h-2.5 w-2.5" />
                                    Re-Entry
                                  </div>
                                ) : scope === 'all' ? (
                                  <div className="text-[10px] text-[#8a93a6]">{t.dateIst}</div>
                                ) : null}
                              </td>
                              <td className="px-2.5 py-2.5">
                                <div className="flex items-center gap-1.5 whitespace-nowrap">
                                  <span
                                    className={`font-mono text-[11px] font-bold ${
                                      t.side === 'BUY' ? 'text-[#1b8a4b]' : 'text-[#c93348]'
                                    }`}
                                  >
                                    {t.side}
                                  </span>
                                  <span className="font-bold text-[#141a26]">{t.contractLabel}</span>
                                </div>
                                <div className="mt-0.5 font-mono text-[10px] text-[#6b7385] tabular-nums">
                                  {t.instrumentType === 'INDEX_OPT'
                                    ? 'Index Opt'
                                    : t.instrumentType === 'STOCK_OPT'
                                      ? 'Stock Opt'
                                      : t.category === 'ORB_VWAP'
                                        ? 'ORB/VWAP'
                                        : t.category === 'SWING_VCP'
                                          ? 'Swing VCP'
                                          : t.category === 'DS_ZONE'
                                            ? 'D&S Zone'
                                            : 'Equity'}{' '}
                                  · Lot {t.lotSize}
                                  {deliveryFilter === 'all' && (
                                    <span
                                      className={`ml-1.5 font-semibold ${
                                        t.telegramSent ? 'text-[#1b8a4b]' : 'text-[#92540a]'
                                      }`}
                                    >
                                      · {t.telegramSent ? 'TG Sent' : 'Unsent'}
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="px-2.5 py-2.5 text-right font-mono font-semibold text-[#141a26] whitespace-nowrap tabular-nums">
                                {fmtInr(t.entryPrice)}
                              </td>
                              <td className="px-2.5 py-2.5 text-right font-mono whitespace-nowrap tabular-nums">
                                <div className="text-[#141a26]">{fmtInr(t.stopLoss)}</div>
                                {t.slHitTime ? (
                                  <div className="mt-0.5 inline-flex items-center gap-0.5 text-[10.5px] font-bold text-[#c93348]">
                                    <Clock className="h-2.5 w-2.5" />
                                    {t.slHitTime}
                                  </div>
                                ) : (
                                  <div className="text-[10px] text-[#9aa3b2]">—</div>
                                )}
                              </td>
                              <td className="px-2.5 py-2.5 text-right font-mono whitespace-nowrap tabular-nums">
                                <div className={t.slHitTime ? 'text-[#9aa3b2]' : 'text-[#141a26]'}>
                                  {fmtInr(t.target1)}
                                </div>
                                {t.t1HitTime && !t.slHitTime ? (
                                  <div className="mt-0.5 inline-flex items-center gap-0.5 text-[10.5px] font-bold text-[#1b8a4b]">
                                    <Clock className="h-2.5 w-2.5" />
                                    {t.t1HitTime}
                                  </div>
                                ) : (
                                  <div className="text-[10px] text-[#9aa3b2]">—</div>
                                )}
                              </td>
                              <td className="px-2.5 py-2.5 text-right font-mono whitespace-nowrap tabular-nums">
                                <div className={t.slHitTime ? 'text-[#9aa3b2]' : 'text-[#141a26]'}>
                                  {fmtInr(t.target2)}
                                </div>
                                {t.t2HitTime && !t.slHitTime ? (
                                  <div className="mt-0.5 inline-flex items-center gap-0.5 text-[10.5px] font-bold text-[#17603a]">
                                    <Clock className="h-2.5 w-2.5" />
                                    {t.t2HitTime}
                                  </div>
                                ) : (
                                  <div className="text-[10px] text-[#9aa3b2]">—</div>
                                )}
                              </td>
                              <td className="px-2.5 py-2.5 text-right font-mono whitespace-nowrap tabular-nums">
                                <div className="font-semibold text-[#141a26]">{fmtInr(t.exitPrice)}</div>
                                {Math.abs(t.currentPrice - t.exitPrice) > 0.05 && (
                                  <div className="text-[10px] text-[#6b7385]">Close {fmtInr(t.currentPrice)}</div>
                                )}
                              </td>
                              <td className="px-2.5 py-2.5 text-right font-mono whitespace-nowrap tabular-nums">
                                <div
                                  className={`font-bold ${
                                    t.oneLotPnl > 0
                                      ? 'text-[#1b8a4b]'
                                      : t.oneLotPnl < 0
                                        ? 'text-[#c93348]'
                                        : 'text-[#525b6e]'
                                  }`}
                                >
                                  {fmtSignedInr(t.oneLotPnl)}
                                </div>
                                <div className="text-[10px] text-[#6b7385]">
                                  {t.pctMove >= 0 ? '+' : ''}
                                  {t.pctMove.toFixed(1)}%
                                </div>
                              </td>
                              <td className="py-2.5 pl-2.5 pr-4 text-right whitespace-nowrap">
                                <span className={`inline-flex items-center gap-1 text-[11px] ${outcomeTextClass(t.outcome)}`}>
                                  {isSucceededOutcome(t) ? (
                                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                                  ) : isFailedOutcome(t) ? (
                                    <XCircle className="h-3.5 w-3.5 shrink-0" />
                                  ) : (
                                    <MinusCircle className="h-3.5 w-3.5 shrink-0" />
                                  )}
                                  {t.outcomeLabel}
                                </span>
                              </td>
                            </tr>

                            {/* Per-Stock Average Row placed directly underneath multi-entry stocks */}
                            {avg && (
                              <tr className="bg-[#f3f6fa] font-mono text-[11px] tabular-nums">
                                <td className="py-2 pl-4 pr-2 text-[#6b7385]">↳</td>
                                <td className="px-2.5 py-2 font-bold text-[#141a26] whitespace-nowrap">
                                  AVG ({avg.rowCount} rows)
                                </td>
                                <td className="px-2.5 py-2 font-semibold text-[#525b6e] whitespace-nowrap">
                                  {t.contractLabel} Average ({avg.wins}W / {avg.losses}L)
                                </td>
                                <td className="px-2.5 py-2 text-right font-semibold text-[#141a26] whitespace-nowrap">
                                  Avg {fmtInr(avg.avgEntry)}
                                </td>
                                <td colSpan={3} className="px-2.5 py-2 text-right text-[#525b6e] whitespace-nowrap">
                                  Combined 1-Lot Net:{' '}
                                  <strong className={avg.netPnl >= 0 ? 'text-[#1b8a4b]' : 'text-[#c93348]'}>
                                    {fmtSignedInr(avg.netPnl)}
                                  </strong>
                                </td>
                                <td className="px-2.5 py-2 text-right font-semibold text-[#141a26] whitespace-nowrap">
                                  Avg {fmtInr(avg.avgExit)}
                                </td>
                                <td className="px-2.5 py-2 text-right whitespace-nowrap">
                                  <span
                                    className={`font-bold ${
                                      avg.avgPnl >= 0 ? 'text-[#1b8a4b]' : 'text-[#c93348]'
                                    }`}
                                  >
                                    {fmtSignedInr(avg.avgPnl)}
                                  </span>
                                  <div className="text-[10px] text-[#6b7385]">
                                    avg ({avg.avgPct >= 0 ? '+' : ''}
                                    {avg.avgPct.toFixed(1)}%)
                                  </div>
                                </td>
                                <td className="py-2 pl-2.5 pr-4 text-right text-[10.5px] font-bold text-[#141a26] whitespace-nowrap">
                                  Per-Trade Avg
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Mobile Responsive Compact Ledger */}
                <div className="divide-y divide-[#eef1f5] md:hidden">
                  {filteredTrades.map((t, idx) => {
                    const next = filteredTrades[idx + 1];
                    const isLastInStock = !next || next.contractLabel !== t.contractLabel;
                    const avg = isLastInStock ? groupAverages.get(t.contractLabel) : undefined;

                    return (
                      <div key={t.alertId}>
                        <button
                          type="button"
                          onClick={() => onSelectSymbol(t.sym, '5m')}
                          className={`w-full px-3.5 py-3 text-left transition-colors hover:bg-[#f4f7fc] ${
                            t.isReentry ? 'bg-[#fbfcfe]' : ''
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                                <span className="font-mono text-[10.5px] text-[#8a93a6]">#{idx + 1}</span>
                                <span
                                  className={`font-mono font-bold ${
                                    t.side === 'BUY' ? 'text-[#1b8a4b]' : 'text-[#c93348]'
                                  }`}
                                >
                                  {t.side}
                                </span>
                                <span className="font-bold text-[#141a26] truncate">{t.contractLabel}</span>
                                {t.isReentry && (
                                  <span className="inline-flex items-center gap-0.5 font-mono text-[10px] font-bold text-[#2563eb]">
                                    <RotateCcw className="h-2.5 w-2.5" />
                                    Re-Entry
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 font-mono text-[10.5px] text-[#6b7385] tabular-nums">
                                {t.recommendedAtIst} · Lot {t.lotSize} · Exit {fmtInr(t.exitPrice)}
                              </div>
                            </div>

                            <div className="shrink-0 text-right font-mono tabular-nums">
                              <div
                                className={`text-sm font-bold ${
                                  t.oneLotPnl > 0
                                    ? 'text-[#1b8a4b]'
                                    : t.oneLotPnl < 0
                                      ? 'text-[#c93348]'
                                      : 'text-[#525b6e]'
                                }`}
                              >
                                {fmtSignedInr(t.oneLotPnl)}
                              </div>
                              <div className={`text-[10.5px] ${outcomeTextClass(t.outcome)}`}>
                                {t.outcomeLabel}
                              </div>
                            </div>
                          </div>

                          <div className="mt-2 grid grid-cols-4 gap-2 border-t border-[#f1f3f7] pt-2 font-mono text-[10.5px] tabular-nums">
                            <div>
                              <div className="text-[9.5px] uppercase text-[#8a93a6]">Open</div>
                              <div className="font-semibold text-[#141a26]">{fmtInr(t.entryPrice)}</div>
                            </div>
                            <div>
                              <div className="text-[9.5px] uppercase text-[#8a93a6]">SL</div>
                              <div className="text-[#141a26]">{fmtInr(t.stopLoss)}</div>
                              {t.slHitTime && (
                                <div className="text-[9.5px] font-bold text-[#c93348]">{t.slHitTime}</div>
                              )}
                            </div>
                            <div>
                              <div className="text-[9.5px] uppercase text-[#8a93a6]">Target 1</div>
                              <div className={t.slHitTime ? 'text-[#9aa3b2]' : 'text-[#141a26]'}>
                                {fmtInr(t.target1)}
                              </div>
                              {t.t1HitTime && !t.slHitTime && (
                                <div className="text-[9.5px] font-bold text-[#1b8a4b]">{t.t1HitTime}</div>
                              )}
                            </div>
                            <div>
                              <div className="text-[9.5px] uppercase text-[#8a93a6]">Target 2</div>
                              <div className={t.slHitTime ? 'text-[#9aa3b2]' : 'text-[#141a26]'}>
                                {fmtInr(t.target2)}
                              </div>
                              {t.t2HitTime && !t.slHitTime && (
                                <div className="text-[9.5px] font-bold text-[#17603a]">{t.t2HitTime}</div>
                              )}
                            </div>
                          </div>
                        </button>

                        {avg && (
                          <div className="border-t border-[#d9dee6] bg-[#f3f6fa] px-3.5 py-2 font-mono text-[11px] tabular-nums">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-bold text-[#141a26]">
                                ↳ {t.contractLabel} AVG ({avg.rowCount} rows · {avg.wins}W/{avg.losses}L)
                              </span>
                              <span className={`font-bold ${avg.avgPnl >= 0 ? 'text-[#1b8a4b]' : 'text-[#c93348]'}`}>
                                Avg {fmtSignedInr(avg.avgPnl)}
                              </span>
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center justify-between gap-2 text-[10px] text-[#525b6e]">
                              <span>
                                Avg Open {fmtInr(avg.avgEntry)} → Avg Exit {fmtInr(avg.avgExit)} ({avg.avgPct >= 0 ? '+' : ''}
                                {avg.avgPct.toFixed(1)}%)
                              </span>
                              <span>
                                Net{' '}
                                <strong className={avg.netPnl >= 0 ? 'text-[#1b8a4b]' : 'text-[#c93348]'}>
                                  {fmtSignedInr(avg.netPnl)}
                                </strong>
                              </span>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
