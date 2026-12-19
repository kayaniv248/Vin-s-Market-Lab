import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Eye,
  MinusCircle,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  X,
  XCircle,
} from 'lucide-react';
import type { PostMarketAnalysisResponse, PostMarketOutcome, PostMarketTradeAudit } from '../types/market';
import { fmtAgo, fmtInr } from '../utils/format';

interface PostMarketAnalysisPanelProps {
  onSelectSymbol: (sym: string, tf?: string) => void;
  onScanNow: () => Promise<void>;
  scanning: boolean;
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

export function PostMarketAnalysisPanel({
  onSelectSymbol,
  onScanNow,
  scanning,
}: PostMarketAnalysisPanelProps) {
  const [scope, setScope] = useState<'today' | 'all'>('today');
  const [deliveryFilter, setDeliveryFilter] = useState<'sent' | 'all'>('sent');
  const [instFilter, setInstFilter] = useState<'ALL' | 'EQUITY' | 'INDEX_OPT' | 'STOCK_OPT'>('ALL');
  const [outcomeFilter, setOutcomeFilter] = useState<'ALL' | 'SUCCEEDED' | 'FAILED' | 'FLAT'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [data, setData] = useState<PostMarketAnalysisResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sendingReport, setSendingReport] = useState(false);
  const [reportFeedback, setReportFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [showImagePreview, setShowImagePreview] = useState(false);
  const [previewTarget, setPreviewTarget] = useState<'summary' | string>('summary');
  const [previewNonce, setPreviewNonce] = useState(0);

  const loadAnalysis = useCallback(async (targetScope: 'today' | 'all', targetDelivery: 'sent' | 'all') => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/postmarket/analysis?scope=${targetScope}&delivery=${targetDelivery}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      setData(json as PostMarketAnalysisResponse);
    } catch (err: any) {
      setError(err?.message || 'Could not run Post-Market 1-Lot Analysis.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAnalysis(scope, deliveryFilter);
  }, [scope, deliveryFilter, loadAnalysis]);

  const handleSendTelegramReport = async () => {
    setSendingReport(true);
    setReportFeedback(null);
    try {
      const res = await fetch('/api/postmarket/send-telegram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delivery: deliveryFilter }),
      });
      const json = await res.json();
      if (json.analysis) setData(json.analysis);
      if (res.ok && json.ok) {
        const countLabel =
          json.imagesSent && json.totalImages
            ? `Sent 1 Summary + ${Math.max(0, json.imagesSent - 1)} individual stock images (${json.imagesSent}/${json.totalImages} delivered) to Telegram!`
            : 'Complete Post-Market 1-Lot Summary & Stock Images delivered to your Telegram!';
        setReportFeedback({
          tone: 'ok',
          text: countLabel,
        });
      } else {
        setReportFeedback({ tone: 'err', text: json.error || 'Could not send Telegram report.' });
      }
    } finally {
      setSendingReport(false);
    }
  };

  const handleScanAndAnalyze = async () => {
    await onScanNow();
    await loadAnalysis(scope, deliveryFilter);
  };

  const filteredTrades = useMemo(() => {
    if (!data) return [];
    const q = searchQuery.trim().toUpperCase();
    return data.trades.filter((t) => {
      if (instFilter !== 'ALL' && t.instrumentType !== instFilter) return false;
      if (outcomeFilter === 'SUCCEEDED' && !isSucceededOutcome(t)) return false;
      if (outcomeFilter === 'FAILED' && !isFailedOutcome(t)) return false;
      if (outcomeFilter === 'FLAT' && (isSucceededOutcome(t) || isFailedOutcome(t))) return false;
      if (q && !t.contractLabel.toUpperCase().includes(q) && !t.sym.toUpperCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [data, instFilter, outcomeFilter, searchQuery]);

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

  const uniqueContracts = useMemo(() => {
    if (!data) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const t of data.trades) {
      if (!seen.has(t.contractLabel)) {
        seen.add(t.contractLabel);
        out.push(t.contractLabel);
      }
    }
    return out;
  }, [data]);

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
              Ordered by stock/option with exact SL, Target 1 &amp; Target 2 hit times, sideways Re-Entry rows when price returns to Open after SL, per-stock averages, and <strong>4:00 PM IST</strong> Telegram push.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleScanAndAnalyze}
              disabled={scanning || loading}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60 whitespace-nowrap"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`} />
              {scanning ? 'Scanning…' : 'Scan & Log Now'}
            </button>

            <button
              type="button"
              onClick={() => loadAnalysis(scope, deliveryFilter)}
              disabled={loading}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60 whitespace-nowrap"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Re-Analyze
            </button>

            <button
              type="button"
              onClick={() => {
                setPreviewNonce((n) => n + 1);
                setShowImagePreview((v) => !v);
              }}
              disabled={!s?.totalAlerts}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-50 whitespace-nowrap"
            >
              <Eye className="h-3.5 w-3.5" />
              {showImagePreview ? 'Hide Image Preview' : 'Preview Images'}
            </button>

            <button
              type="button"
              onClick={handleSendTelegramReport}
              disabled={sendingReport || !s?.totalAlerts}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-[#141a26] px-3.5 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-50 whitespace-nowrap"
            >
              <Send className="h-3.5 w-3.5" />
              {sendingReport
                ? 'Sending Images…'
                : s?.uniqueInstruments
                  ? `Send ${1 + s.uniqueInstruments} Images to Telegram`
                  : 'Send Images to Telegram'}
            </button>
          </div>
        </div>

        {reportFeedback && (
          <p
            className={`mt-2.5 text-xs font-semibold ${
              reportFeedback.tone === 'ok' ? 'text-[#1b8a4b]' : 'text-[#c93348]'
            }`}
          >
            {reportFeedback.text}
          </p>
        )}

        {showImagePreview && s && s.totalAlerts > 0 && (
          <div className="mt-3 border-t border-[#eef1f5] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setPreviewTarget('summary');
                    setPreviewNonce((n) => n + 1);
                  }}
                  className={`min-h-[34px] rounded-md px-3 text-xs font-semibold ${
                    previewTarget === 'summary'
                      ? 'bg-[#141a26] text-white'
                      : 'border border-[#d9dee6] bg-white text-[#141a26] hover:border-[#141a26]'
                  }`}
                >
                  Image 1 · Summary Scorecard
                </button>

                <select
                  aria-label="Preview individual stock image"
                  value={previewTarget === 'summary' ? '' : previewTarget}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v) {
                      setPreviewTarget(v);
                      setPreviewNonce((n) => n + 1);
                    }
                  }}
                  className="min-h-[34px] rounded-md border border-[#d9dee6] bg-white px-2.5 text-xs font-semibold text-[#141a26]"
                >
                  <option value="">Inspect Stock Image ({uniqueContracts.length})…</option>
                  {uniqueContracts.map((label, idx) => (
                    <option key={label} value={label}>
                      Image {idx + 2} · {label}
                    </option>
                  ))}
                </select>
              </div>

              <button
                type="button"
                onClick={() => setShowImagePreview(false)}
                aria-label="Close image preview"
                className="inline-flex h-8 w-8 items-center justify-center rounded border border-[#d9dee6] text-[#6b7385] hover:text-[#141a26]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="overflow-x-auto rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-2">
              <img
                src={
                  previewTarget === 'summary'
                    ? `/api/postmarket/image?type=summary&delivery=${deliveryFilter}&v=${previewNonce}`
                    : `/api/postmarket/image?type=stock&label=${encodeURIComponent(previewTarget)}&delivery=${deliveryFilter}&v=${previewNonce}`
                }
                alt={previewTarget === 'summary' ? 'Post-Market 1-Lot Summary PNG' : `${previewTarget} Post-Market Card PNG`}
                className="mx-auto block h-auto max-w-full rounded"
              />
            </div>
          </div>
        )}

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
                Tap <strong>Scan &amp; Log Now</strong> to audit qualifying Stocks, 15m ORB, Index Options, and Stock Options with real intraday SL, T1 &amp; T2 hit times and sideways Re-Entry detection.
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
            <button
              type="button"
              onClick={handleScanAndAnalyze}
              disabled={scanning}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-[#141a26] px-4 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`} />
              {scanning ? 'Scanning Market…' : 'Scan Market Now & Log Signals'}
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

          {/* FULL TABULAR LIST ORDERED BY STOCK WITH PER-STOCK AVERAGE ROW */}
          <div className="overflow-hidden rounded-lg border border-[#d9dee6] bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] px-4 py-3">
              <div>
                <h3 className="font-display text-lg font-bold text-[#141a26]">
                  STOCK-BY-STOCK AUDIT TABLE ({filteredTrades.length} rows
                  {groupAverages.size > 0 ? ` · ${groupAverages.size} multi-entry averages` : ''})
                </h3>
                <p className="text-[11px] text-[#6b7385]">
                  Rows are ordered by stock/option. When SL hits first, Targets show —; if price later returns to Open, a Re-Entry row appears directly underneath with an Average calculation row.
                </p>
              </div>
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
                                          : 'Equity'}{' '}
                                  · Lot {t.lotSize}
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
