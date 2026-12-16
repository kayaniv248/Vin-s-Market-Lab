import { useCallback, useEffect, useMemo, useState } from 'react';
import { BarChart3, CheckCircle2, ClipboardCheck, RefreshCw, Send, XCircle } from 'lucide-react';
import type { PostMarketAnalysisResponse, PostMarketOutcome } from '../types/market';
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

function outcomeBadgeClass(outcome: PostMarketOutcome): string {
  if (outcome === 'TARGET_2' || outcome === 'TARGET_1') {
    return 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]';
  }
  if (outcome === 'PROFIT') {
    return 'border-[#ccebd8] bg-[#f2fbf5] text-[#1b8a4b]';
  }
  if (outcome === 'SL_HIT') {
    return 'border-[#f5c2c7] bg-[#fdecef] text-[#b42336]';
  }
  if (outcome === 'LOSS') {
    return 'border-[#f8d7da] bg-[#fff5f6] text-[#c93348]';
  }
  return 'border-[#e5e9f0] bg-[#f8f9fb] text-[#525b6e]';
}

function fmtIstTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '—';
  const ist = new Date(ts + 5.5 * 3600 * 1000);
  return `${ist.toISOString().slice(11, 16)} IST`;
}

export function PostMarketAnalysisPanel({
  onSelectSymbol,
  onScanNow,
  scanning,
}: PostMarketAnalysisPanelProps) {
  const [scope, setScope] = useState<'today' | 'all'>('today');
  const [instFilter, setInstFilter] = useState<'ALL' | 'INDEX_OPT' | 'STOCK_OPT' | 'EQUITY'>('ALL');
  const [outcomeFilter, setOutcomeFilter] = useState<'ALL' | 'WIN' | 'LOSS'>('ALL');
  const [data, setData] = useState<PostMarketAnalysisResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sendingReport, setSendingReport] = useState(false);
  const [reportFeedback, setReportFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const loadAnalysis = useCallback(async (targetScope: 'today' | 'all') => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/postmarket/analysis?scope=${targetScope}`);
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
    loadAnalysis(scope);
  }, [scope, loadAnalysis]);

  const handleSendTelegramReport = async () => {
    setSendingReport(true);
    setReportFeedback(null);
    try {
      const res = await fetch('/api/postmarket/send-telegram', { method: 'POST' });
      const json = await res.json();
      if (json.analysis) setData(json.analysis);
      if (res.ok && json.ok) {
        setReportFeedback({ tone: 'ok', text: 'Post-Market 1-Lot Scorecard delivered to your Telegram!' });
      } else {
        setReportFeedback({ tone: 'err', text: json.error || 'Could not send Telegram report.' });
      }
    } finally {
      setSendingReport(false);
    }
  };

  const handleScanAndAnalyze = async () => {
    await onScanNow();
    await loadAnalysis(scope);
  };

  const filteredTrades = useMemo(() => {
    if (!data) return [];
    return data.trades.filter((t) => {
      if (instFilter !== 'ALL' && t.instrumentType !== instFilter) return false;
      if (outcomeFilter === 'WIN' && t.oneLotPnl <= 0) return false;
      if (outcomeFilter === 'LOSS' && t.oneLotPnl >= 0) return false;
      return true;
    });
  }, [data, instFilter, outcomeFilter]);

  const s = data?.summary;

  return (
    <div className="space-y-4">
      {/* Header & Controls */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ClipboardCheck className="h-5 w-5 text-[#1b8a4b]" />
              <h2 className="font-display text-2xl font-bold text-[#141a26] leading-none">
                POST-MARKET <span className="text-[#1b8a4b]">1-LOT</span> RE-ANALYSIS
              </h2>
            </div>
            <p className="mt-1.5 text-xs text-[#6b7385]">
              Re-analyzes every BUY/SELL notification sent by Vin&apos;s Market against closing/latest prices on <strong>1 standard NSE Lot</strong> — verifying what happened after each alert.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => loadAnalysis(scope)}
              disabled={loading}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Re-Analyze Now
            </button>

            <button
              onClick={handleSendTelegramReport}
              disabled={sendingReport || !s?.totalAlerts}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-[#141a26] px-3 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              {sendingReport ? 'Sending…' : 'Send 1-Lot Report to Telegram'}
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

        {data && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#eef1f5] pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                {([
                  ['today', 'Today'],
                  ['all', 'All Logged'],
                ] as const).map(([val, label]) => (
                  <button
                    key={val}
                    onClick={() => setScope(val)}
                    className={`min-h-[34px] rounded px-2.5 text-xs font-semibold ${
                      scope === val ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                {([
                  ['ALL', 'All'],
                  ['INDEX_OPT', 'Index Opt'],
                  ['STOCK_OPT', 'Stock Opt'],
                  ['EQUITY', 'Stocks/ORB'],
                ] as const).map(([val, label]) => (
                  <button
                    key={val}
                    onClick={() => setInstFilter(val)}
                    className={`min-h-[34px] rounded px-2.5 text-xs font-semibold ${
                      instFilter === val ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                {([
                  ['ALL', 'All'],
                  ['WIN', 'Profit'],
                  ['LOSS', 'Loss'],
                ] as const).map(([val, label]) => (
                  <button
                    key={val}
                    onClick={() => setOutcomeFilter(val)}
                    className={`min-h-[34px] rounded px-2.5 text-xs font-semibold ${
                      outcomeFilter === val ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <span className="font-mono text-[11px] text-[#6b7385]">
              Session {data.sessionDate} · Audited {fmtAgo(data.analyzedAt)}
            </span>
          </div>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-[#f5c2c7] bg-[#fdf2f4] p-4 text-xs text-[#9b1c2c]">
          <strong className="font-semibold">Audit Error:</strong> {error}
        </div>
      )}

      {loading && !data && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-24 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
          ))}
        </div>
      )}

      {/* Empty State when no notifications have been sent yet */}
      {data && s && s.totalAlerts === 0 && (
        <div className="rounded-lg border border-[#d9dee6] bg-white p-8 text-center">
          <BarChart3 className="mx-auto h-7 w-7 text-[#8a93a6]" />
          <h3 className="mt-2.5 text-sm font-bold text-[#141a26]">No Sent Alerts Logged Yet</h3>
          <p className="mx-auto mt-1 max-w-md text-xs text-[#6b7385]">
            Once Vin&apos;s Market triggers Equity, ORB/VWAP, Index Option, or Stock Option notifications, every alert is saved in your session journal and automatically re-analyzed on 1 lot here and at 3:35 PM IST.
          </p>
          <button
            onClick={handleScanAndAnalyze}
            disabled={scanning}
            className="mt-4 inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-[#2563eb] px-4 text-xs font-semibold text-white hover:bg-[#1d4ed8] disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`} />
            {scanning ? 'Scanning Market…' : 'Scan Market Now & Log Signals'}
          </button>
        </div>
      )}

      {/* Scorecard KPIs */}
      {data && s && s.totalAlerts > 0 && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
              <div className="text-[11px] font-semibold text-[#6b7385]">NET 1-LOT P&amp;L</div>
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
              <div className="mt-1 font-mono text-[11px] text-[#6b7385] tabular-nums">
                Avg {fmtSignedInr(s.avgPnlPerTrade)} / alert
              </div>
            </div>

            <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
              <div className="text-[11px] font-semibold text-[#6b7385]">WIN RATE &amp; ACCURACY</div>
              <div className="mt-1 font-mono text-2xl font-bold tabular-nums text-[#141a26]">
                {s.winRate.toFixed(0)}%
              </div>
              <div className="mt-1 flex items-center gap-2 font-mono text-[11px] tabular-nums">
                <span className="font-semibold text-[#1b8a4b]">{s.winners}W</span>
                <span className="font-semibold text-[#c93348]">{s.losers}L</span>
                <span className="text-[#6b7385]">{s.flat}F</span>
                <span className="text-[#6b7385]">· {s.targetsHit} Tgt / {s.slHit} SL</span>
              </div>
            </div>

            <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
              <div className="text-[11px] font-semibold text-[#6b7385]">PROFIT FACTOR (1 LOT)</div>
              <div className="mt-1 font-mono text-2xl font-bold tabular-nums text-[#141a26]">
                {s.profitFactor != null ? `${s.profitFactor.toFixed(2)}x` : '—'}
              </div>
              <div className="mt-1 font-mono text-[10.5px] tabular-nums text-[#525b6e]">
                <span className="text-[#1b8a4b]">+₹{s.grossProfit.toLocaleString('en-IN')}</span>
                {' / '}
                <span className="text-[#c93348]">-₹{s.grossLoss.toLocaleString('en-IN')}</span>
              </div>
            </div>

            <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
              <div className="text-[11px] font-semibold text-[#6b7385]">BEST / WORST (1 LOT)</div>
              {s.bestTrade && (
                <div className="mt-1 flex items-baseline justify-between gap-2 font-mono text-xs tabular-nums">
                  <span className="truncate font-semibold text-[#141a26]">{s.bestTrade.label}</span>
                  <span className="shrink-0 font-bold text-[#1b8a4b]">{fmtSignedInr(s.bestTrade.pnl)}</span>
                </div>
              )}
              {s.worstTrade && (
                <div className="mt-1 flex items-baseline justify-between gap-2 font-mono text-xs tabular-nums">
                  <span className="truncate font-semibold text-[#141a26]">{s.worstTrade.label}</span>
                  <span className="shrink-0 font-bold text-[#c93348]">{fmtSignedInr(s.worstTrade.pnl)}</span>
                </div>
              )}
            </div>
          </div>

          {/* Category Performance Breakdown */}
          {data.byCategory.length > 0 && (
            <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
              <h3 className="font-display text-lg font-bold text-[#141a26]">
                1-LOT PERFORMANCE BY SIGNAL TYPE
              </h3>
              <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                {data.byCategory.map((cat) => (
                  <div
                    key={cat.key}
                    className="flex items-center justify-between rounded-md border border-[#eef1f5] bg-[#f8f9fb] px-3 py-2.5"
                  >
                    <div>
                      <div className="text-xs font-bold text-[#141a26]">{cat.label}</div>
                      <div className="font-mono text-[10.5px] text-[#6b7385]">
                        {cat.trades} alerts · {cat.wins}W/{cat.losses}L ({cat.winRate.toFixed(0)}%)
                      </div>
                    </div>
                    <div
                      className={`font-mono text-xs font-bold tabular-nums ${
                        cat.netPnl > 0 ? 'text-[#1b8a4b]' : cat.netPnl < 0 ? 'text-[#c93348]' : 'text-[#525b6e]'
                      }`}
                    >
                      {fmtSignedInr(cat.netPnl)}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Individual Alert 1-Lot Audit Table */}
          <div className="overflow-hidden rounded-lg border border-[#d9dee6] bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] px-4 py-3">
              <div>
                <h3 className="font-display text-lg font-bold text-[#141a26]">
                  ALERT-BY-ALERT 1-LOT AUDIT ({filteredTrades.length})
                </h3>
                <p className="text-[11px] text-[#6b7385]">
                  Tap any row to open the symbol&apos;s chart and inspect post-alert price action
                </p>
              </div>
            </div>

            {filteredTrades.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#6b7385]">
                No trades match your selected filter.
              </div>
            ) : (
              <div className="divide-y divide-[#eef1f5]">
                {filteredTrades.map((t) => (
                  <button
                    key={t.alertId}
                    type="button"
                    onClick={() => onSelectSymbol(t.sym, '5m')}
                    className="flex w-full flex-col gap-2 px-4 py-3 text-left transition-colors hover:bg-[#f4f7fc] sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span
                          className={`font-mono font-bold ${
                            t.side === 'BUY' ? 'text-[#1b8a4b]' : 'text-[#c93348]'
                          }`}
                        >
                          {t.side}
                        </span>
                        <span className="font-bold text-[#141a26]">{t.contractLabel}</span>
                        <span className="rounded border border-[#e5e9f0] bg-[#f8f9fb] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#525b6e]">
                          1 Lot = {t.lotSize}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold ${outcomeBadgeClass(
                            t.outcome
                          )}`}
                        >
                          {t.oneLotPnl > 0 ? (
                            <CheckCircle2 className="h-3 w-3" />
                          ) : t.oneLotPnl < 0 ? (
                            <XCircle className="h-3 w-3" />
                          ) : null}
                          {t.outcomeLabel}
                        </span>
                        <span className="font-mono text-[10.5px] text-[#6b7385]">· {fmtIstTime(t.time)}</span>
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] tabular-nums text-[#374151]">
                        <span>
                          Entry <strong>{fmtInr(t.entryPrice)}</strong> → Close/Now{' '}
                          <strong>{fmtInr(t.exitPrice)}</strong>
                        </span>
                        <span className="text-[#6b7385]">
                          SL {fmtInr(t.stopLoss)} · T1 {fmtInr(t.target1)}
                        </span>
                        {t.priceMode === 'delta_estimated' && (
                          <span className="text-[10px] text-[#6b7385]">(Δ-estimated option move)</span>
                        )}
                      </div>

                      <p className="mt-1 text-[11px] text-[#6b7385]">{t.verdictNote}</p>
                    </div>

                    <div className="shrink-0 text-left font-mono tabular-nums sm:text-right">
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
                      <div
                        className={`text-[11px] font-semibold ${
                          t.pctMove > 0
                            ? 'text-[#1b8a4b]'
                            : t.pctMove < 0
                              ? 'text-[#c93348]'
                              : 'text-[#6b7385]'
                        }`}
                      >
                        {t.pctMove >= 0 ? '+' : ''}
                        {t.pctMove.toFixed(2)}% ({t.pointsMove >= 0 ? '+' : ''}
                        {t.pointsMove.toFixed(1)} pts)
                      </div>
                      <div className="text-[10px] text-[#6b7385]">
                        1-Lot Cap ₹{t.oneLotCapital.toLocaleString('en-IN')}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
