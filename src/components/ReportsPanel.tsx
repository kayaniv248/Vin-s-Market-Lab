import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  RefreshCw,
  Search,
  Send,
} from 'lucide-react';
import type {
  PostMarketOutcome,
  ReportDeliveryScope,
  ReportSummaryResponse,
  ReportTradeRow,
  TelegramLogCategory,
  TelegramLogsResponse,
} from '../types/market';
import { authFetch } from '../utils/auth';
import { fmtInr } from '../utils/format';

interface ReportsPanelProps {
  onSelectSymbol: (sym: string, tf?: string) => void;
}

type ReportTab = 'daily' | 'monthly' | 'yearly' | 'telegram';
type ExportFormat = 'pdf' | 'jpg' | 'csv';

const TELEGRAM_CATEGORIES: Array<{ value: TelegramLogCategory | 'ALL'; label: string }> = [
  { value: 'ALL', label: 'All Categories' },
  { value: 'TRADE_ALERT', label: 'Trade Alerts' },
  { value: 'EXIT_SL_T1_T2', label: 'SL / T1 / T2 Exits' },
  { value: 'CUSTOM_ALERT', label: 'Custom Rules' },
  { value: 'MORNING_TOKEN_CHECK', label: '9 AM Token Check' },
  { value: 'OPENING_BELL_BRIEF', label: 'Opening Bell Brief' },
  { value: 'PRE_MARKET_BATTLE_PLAN', label: 'Pre-Market Plan' },
  { value: 'TOMORROW_OUTLOOK', label: 'Tomorrow Outlook' },
  { value: 'POST_MARKET_REPORT', label: 'Post-Market Report' },
  { value: 'DEDICATED_REPORT', label: 'Report Exports' },
  { value: 'TEST_MESSAGE', label: 'Test Messages' },
  { value: 'OTP_AUTH', label: 'Login OTP (Redacted)' },
  { value: 'OTHER', label: 'Other' },
];

function getTodayIst(): string {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

function fmtSignedInr(n: number): string {
  const abs = Math.abs(Math.round(n)).toLocaleString('en-IN');
  if (n > 0) return `+₹${abs}`;
  if (n < 0) return `-₹${abs}`;
  return '₹0';
}

function fmtIstDateTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const ist = new Date(ts + 5.5 * 3600 * 1000).toISOString();
  return `${ist.slice(0, 10)} ${ist.slice(11, 19)}`;
}

function outcomeClass(outcome: PostMarketOutcome, pnl: number): string {
  if (outcome === 'TARGET_2' || outcome === 'TARGET_1' || pnl > 0) return 'text-[#1b8a4b] font-semibold';
  if (outcome === 'SL_HIT' || outcome === 'LOSS' || pnl < 0) return 'text-[#b42336] font-semibold';
  return 'text-[#525b6e] font-medium';
}

function categoryLabel(cat: TelegramLogCategory): string {
  return TELEGRAM_CATEGORIES.find((c) => c.value === cat)?.label || cat;
}

function fmtLevelPrice(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return '—';
  return fmtInr(price);
}

export function ReportsPanel({ onSelectSymbol }: ReportsPanelProps) {
  const todayIst = useMemo(() => getTodayIst(), []);
  const [activeTab, setActiveTab] = useState<ReportTab>('daily');
  const [periodDate, setPeriodDate] = useState<string>(todayIst);
  const [periodMonth, setPeriodMonth] = useState<string>(todayIst.slice(0, 7));
  const [periodYear, setPeriodYear] = useState<string>(todayIst.slice(0, 4));
  const [delivery, setDelivery] = useState<ReportDeliveryScope>('sent');
  const [instFilter, setInstFilter] = useState<'ALL' | 'EQUITY' | 'INDEX_OPT' | 'STOCK_OPT'>('ALL');
  const [outcomeFilter, setOutcomeFilter] = useState<'ALL' | 'SUCCEEDED' | 'FAILED' | 'FLAT'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  // Telegram Logs filters
  const [tgFrom, setTgFrom] = useState('');
  const [tgTo, setTgTo] = useState('');
  const [tgCategory, setTgCategory] = useState<TelegramLogCategory | 'ALL'>('ALL');
  const [tgStatus, setTgStatus] = useState<'ALL' | 'SENT' | 'FAILED'>('ALL');
  const [tgSearch, setTgSearch] = useState('');

  const [report, setReport] = useState<ReportSummaryResponse | null>(null);
  const [tgData, setTgData] = useState<TelegramLogsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());

  const [exportingFmt, setExportingFmt] = useState<ExportFormat | null>(null);
  const [sendFmt, setSendFmt] = useState<ExportFormat>('jpg');
  const [sendingTg, setSendingTg] = useState(false);
  const [actionNotice, setActionNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const reqSeqRef = useRef(0);

  const activePeriodKey =
    activeTab === 'daily' ? periodDate : activeTab === 'monthly' ? periodMonth : periodYear;

  const loadData = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      if (activeTab === 'telegram') {
        const qs = new URLSearchParams();
        if (tgFrom) qs.set('from', tgFrom);
        if (tgTo) qs.set('to', tgTo);
        if (tgCategory !== 'ALL') qs.set('category', tgCategory);
        if (tgStatus !== 'ALL') qs.set('status', tgStatus);
        if (tgSearch.trim()) qs.set('search', tgSearch.trim());
        qs.set('limit', '300');
        const res = await authFetch(`/api/reports/telegram-logs?${qs.toString()}`);
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
        if (seq === reqSeqRef.current) setTgData(json as TelegramLogsResponse);
      } else {
        const qs = new URLSearchParams({
          mode: activeTab,
          period: activePeriodKey,
          delivery,
        });
        if (instFilter !== 'ALL') qs.set('inst', instFilter);
        if (outcomeFilter !== 'ALL') qs.set('outcome', outcomeFilter);
        if (searchQuery.trim()) qs.set('search', searchQuery.trim());
        const res = await authFetch(`/api/reports/summary?${qs.toString()}`);
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
        if (seq === reqSeqRef.current) setReport(json as ReportSummaryResponse);
      }
    } catch (err: any) {
      if (seq === reqSeqRef.current) {
        setError(err?.message || 'Failed to load report data.');
      }
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [
    activeTab,
    activePeriodKey,
    delivery,
    instFilter,
    outcomeFilter,
    searchQuery,
    tgFrom,
    tgTo,
    tgCategory,
    tgStatus,
    tgSearch,
  ]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const toggleExpand = (id: string) => {
    setExpandedRows((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleExport = async (format: ExportFormat) => {
    setExportingFmt(format);
    setActionNotice(null);
    try {
      const qs = new URLSearchParams({ tab: activeTab, format });
      if (activeTab === 'telegram') {
        if (tgFrom) qs.set('from', tgFrom);
        if (tgTo) qs.set('to', tgTo);
        if (tgCategory !== 'ALL') qs.set('category', tgCategory);
        if (tgStatus !== 'ALL') qs.set('status', tgStatus);
        if (tgSearch.trim()) qs.set('search', tgSearch.trim());
      } else {
        qs.set('period', activePeriodKey);
        qs.set('delivery', delivery);
        if (instFilter !== 'ALL') qs.set('inst', instFilter);
        if (outcomeFilter !== 'ALL') qs.set('outcome', outcomeFilter);
        if (searchQuery.trim()) qs.set('search', searchQuery.trim());
      }

      const res = await authFetch(`/api/reports/export?${qs.toString()}`);
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson?.error || `Export failed (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') || '';
      const match = /filename="([^"]+)"/.exec(cd);
      const filename =
        match?.[1] ||
        (activeTab === 'telegram'
          ? `vins-market-telegram-logs-${todayIst}.${format}`
          : `vins-market-report-${activeTab}-${activePeriodKey}.${format}`);

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setActionNotice({ tone: 'ok', text: `Downloaded ${filename}` });
    } catch (err: any) {
      setActionNotice({ tone: 'err', text: err?.message || `Could not export ${format.toUpperCase()}.` });
    } finally {
      setExportingFmt(null);
    }
  };

  const handleSendTelegram = async () => {
    setSendingTg(true);
    setActionNotice(null);
    try {
      const payload =
        activeTab === 'telegram'
          ? {
              tab: 'telegram',
              format: sendFmt,
              from: tgFrom || undefined,
              to: tgTo || undefined,
              category: tgCategory !== 'ALL' ? tgCategory : undefined,
              status: tgStatus !== 'ALL' ? tgStatus : undefined,
              search: tgSearch.trim() || undefined,
            }
          : {
              tab: activeTab,
              format: sendFmt,
              period: activePeriodKey,
              delivery,
              inst: instFilter !== 'ALL' ? instFilter : undefined,
              outcome: outcomeFilter !== 'ALL' ? outcomeFilter : undefined,
              search: searchQuery.trim() || undefined,
            };

      const res = await authFetch('/api/reports/send-telegram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok || !json?.ok) {
        throw new Error(json?.error || `Telegram send failed (HTTP ${res.status})`);
      }
      setActionNotice({
        tone: 'ok',
        text: `Sent ${json.filename || `${sendFmt.toUpperCase()} report`} to Telegram (${json.deliveredCount ?? 1}/${json.totalTargets ?? 1}).`,
      });
      if (activeTab === 'telegram') {
        loadData();
      }
    } catch (err: any) {
      setActionNotice({ tone: 'err', text: err?.message || 'Could not send report to Telegram.' });
    } finally {
      setSendingTg(false);
    }
  };

  const handleDrillDown = (key: string) => {
    if (activeTab === 'yearly') {
      setPeriodMonth(key);
      setActiveTab('monthly');
    } else if (activeTab === 'monthly') {
      setPeriodDate(key);
      setActiveTab('daily');
    }
  };

  const maxRollupAbs = useMemo(() => {
    if (!report?.rollups?.length) return 1;
    return Math.max(1, ...report.rollups.map((r) => Math.abs(r.netPnl)));
  }, [report]);

  const s = report?.summary;
  const yearOptions = useMemo(() => {
    const set = new Set<string>([todayIst.slice(0, 4), periodYear, ...(report?.availableYears || [])]);
    return [...set].sort((a, b) => b.localeCompare(a));
  }, [todayIst, periodYear, report?.availableYears]);

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Segmented report mode tabs */}
          <div className="flex max-w-full items-center overflow-x-auto no-scrollbar rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
            {(
              [
                ['daily', 'Daily'],
                ['monthly', 'Monthly'],
                ['yearly', 'Yearly'],
                ['telegram', 'Telegram Logs'],
              ] as Array<[ReportTab, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => {
                  setActionNotice(null);
                  setActiveTab(key);
                }}
                className={`min-h-[34px] rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === key
                    ? 'bg-[#141a26] text-white'
                    : 'text-[#525b6e] hover:text-[#141a26]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Export & Send to Telegram */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center overflow-hidden rounded-md border border-[#d9dee6] bg-white">
              {(['pdf', 'jpg', 'csv'] as ExportFormat[]).map((fmt, idx) => (
                <button
                  key={fmt}
                  type="button"
                  disabled={exportingFmt !== null}
                  onClick={() => handleExport(fmt)}
                  className={`inline-flex min-h-[36px] items-center gap-1 px-2.5 text-xs font-semibold text-[#141a26] hover:bg-[#f4f6f9] disabled:opacity-50 whitespace-nowrap shrink-0 ${
                    idx > 0 ? 'border-l border-[#d9dee6]' : ''
                  }`}
                >
                  <Download className="h-3.5 w-3.5 text-[#525b6e]" />
                  {exportingFmt === fmt ? '…' : fmt.toUpperCase()}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1">
              <select
                value={sendFmt}
                onChange={(e) => setSendFmt(e.target.value as ExportFormat)}
                aria-label="Telegram report format"
                className="min-h-[36px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2 text-xs font-semibold text-[#141a26]"
              >
                <option value="jpg">JPG</option>
                <option value="pdf">PDF</option>
                <option value="csv">CSV</option>
              </select>
              <button
                type="button"
                disabled={sendingTg}
                onClick={handleSendTelegram}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md bg-[#141a26] px-3 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60 whitespace-nowrap shrink-0"
              >
                <Send className="h-3.5 w-3.5" />
                {sendingTg ? 'Sending…' : 'Send to Telegram'}
              </button>
            </div>

            <button
              type="button"
              onClick={loadData}
              disabled={loading}
              aria-label="Refresh report"
              className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md border border-[#d9dee6] bg-white text-[#525b6e] hover:border-[#141a26] hover:text-[#141a26] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Filter Row */}
        {activeTab === 'telegram' ? (
          <div className="mt-3 grid grid-cols-1 gap-2 border-t border-[#eef1f5] pt-3 sm:grid-cols-2 lg:grid-cols-5">
            <label className="flex flex-col gap-1 text-[11px] font-medium text-[#6b7385]">
              From Date (IST)
              <input
                type="date"
                value={tgFrom}
                onChange={(e) => setTgFrom(e.target.value)}
                className="min-h-[36px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs text-[#141a26]"
              />
            </label>
            <label className="flex flex-col gap-1 text-[11px] font-medium text-[#6b7385]">
              To Date (IST)
              <input
                type="date"
                value={tgTo}
                onChange={(e) => setTgTo(e.target.value)}
                className="min-h-[36px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs text-[#141a26]"
              />
            </label>
            <label className="flex flex-col gap-1 text-[11px] font-medium text-[#6b7385]">
              Category
              <select
                value={tgCategory}
                onChange={(e) => setTgCategory(e.target.value as TelegramLogCategory | 'ALL')}
                className="min-h-[36px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 text-xs text-[#141a26]"
              >
                {TELEGRAM_CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[11px] font-medium text-[#6b7385]">
              Delivery Status
              <select
                value={tgStatus}
                onChange={(e) => setTgStatus(e.target.value as 'ALL' | 'SENT' | 'FAILED')}
                className="min-h-[36px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 text-xs text-[#141a26]"
              >
                <option value="ALL">All (Sent &amp; Failed)</option>
                <option value="SENT">Sent Only</option>
                <option value="FAILED">Failed Only</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[11px] font-medium text-[#6b7385]">
              Search
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6b7385]" />
                <input
                  type="text"
                  value={tgSearch}
                  onChange={(e) => setTgSearch(e.target.value)}
                  placeholder="Symbol, title, error…"
                  className="min-h-[36px] w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] pl-8 pr-2.5 text-xs text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
                />
              </div>
            </label>
          </div>
        ) : (
          <div className="mt-3 flex flex-wrap items-end gap-2.5 border-t border-[#eef1f5] pt-3">
            {activeTab === 'daily' && (
              <label className="flex flex-col gap-1 text-[11px] font-medium text-[#6b7385]">
                Session Date (IST)
                <input
                  type="date"
                  value={periodDate}
                  onChange={(e) => e.target.value && setPeriodDate(e.target.value)}
                  className="min-h-[36px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs text-[#141a26]"
                />
              </label>
            )}
            {activeTab === 'monthly' && (
              <label className="flex flex-col gap-1 text-[11px] font-medium text-[#6b7385]">
                Month
                <input
                  type="month"
                  value={periodMonth}
                  onChange={(e) => e.target.value && setPeriodMonth(e.target.value)}
                  className="min-h-[36px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs text-[#141a26]"
                />
              </label>
            )}
            {activeTab === 'yearly' && (
              <label className="flex flex-col gap-1 text-[11px] font-medium text-[#6b7385]">
                Year
                <select
                  value={periodYear}
                  onChange={(e) => setPeriodYear(e.target.value)}
                  className="min-h-[36px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs text-[#141a26]"
                >
                  {yearOptions.map((y) => (
                    <option key={y} value={y}>
                      {y}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <div className="flex flex-col gap-1 text-[11px] font-medium text-[#6b7385]">
              Trade Scope
              <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                <button
                  type="button"
                  onClick={() => setDelivery('sent')}
                  className={`min-h-[30px] rounded px-2.5 text-xs font-semibold whitespace-nowrap shrink-0 ${
                    delivery === 'sent' ? 'bg-white text-[#141a26]' : 'text-[#525b6e] hover:text-[#141a26]'
                  }`}
                >
                  Telegram-Sent
                </button>
                <button
                  type="button"
                  onClick={() => setDelivery('all')}
                  className={`min-h-[30px] rounded px-2.5 text-xs font-semibold whitespace-nowrap shrink-0 ${
                    delivery === 'all' ? 'bg-white text-[#141a26]' : 'text-[#525b6e] hover:text-[#141a26]'
                  }`}
                >
                  All Alerts
                </button>
              </div>
            </div>

            <label className="flex flex-col gap-1 text-[11px] font-medium text-[#6b7385]">
              Instrument
              <select
                value={instFilter}
                onChange={(e) => setInstFilter(e.target.value as any)}
                className="min-h-[36px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 text-xs text-[#141a26]"
              >
                <option value="ALL">All Types</option>
                <option value="EQUITY">Equity</option>
                <option value="INDEX_OPT">Index Options</option>
                <option value="STOCK_OPT">Stock Options</option>
              </select>
            </label>

            <label className="flex flex-col gap-1 text-[11px] font-medium text-[#6b7385]">
              Outcome
              <select
                value={outcomeFilter}
                onChange={(e) => setOutcomeFilter(e.target.value as any)}
                className="min-h-[36px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 text-xs text-[#141a26]"
              >
                <option value="ALL">All Outcomes</option>
                <option value="SUCCEEDED">Succeeded / Profit</option>
                <option value="FAILED">SL / Loss</option>
                <option value="FLAT">Flat / Pending</option>
              </select>
            </label>

            <label className="flex min-w-[180px] flex-1 flex-col gap-1 text-[11px] font-medium text-[#6b7385]">
              Search Symbol
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6b7385]" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="NIFTY, RELIANCE, HAL…"
                  className="min-h-[36px] w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] pl-8 pr-2.5 text-xs text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
                />
              </div>
            </label>
          </div>
        )}

        {actionNotice && (
          <p
            className={`mt-2.5 text-xs font-semibold ${
              actionNotice.tone === 'ok' ? 'text-[#1b8a4b]' : 'text-[#b42336]'
            }`}
          >
            {actionNotice.text}
          </p>
        )}
      </div>

      {/* Error State */}
      {error && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#f2c6cc] bg-[#fef2f2] px-4 py-3 text-xs text-[#b42336]">
          <span>{error}</span>
          <button
            type="button"
            onClick={loadData}
            className="rounded border border-[#b42336] px-2.5 py-1 text-xs font-semibold hover:bg-[#b42336] hover:text-white"
          >
            Retry
          </button>
        </div>
      )}

      {/* Telegram Logs Tab */}
      {activeTab === 'telegram' ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { label: 'Total Logged Sends', val: tgData ? String(tgData.summary.total) : '—', color: 'text-[#141a26]' },
              { label: 'Delivered (Sent)', val: tgData ? String(tgData.summary.succeeded) : '—', color: 'text-[#1b8a4b]' },
              { label: 'Failed Attempts', val: tgData ? String(tgData.summary.failed) : '—', color: tgData?.summary.failed ? 'text-[#b42336]' : 'text-[#141a26]' },
              { label: 'Success Rate', val: tgData ? `${tgData.summary.successRate.toFixed(1)}%` : '—', color: 'text-[#141a26]' },
            ].map((k) => (
              <div key={k.label} className="rounded-lg border border-[#d9dee6] bg-white px-4 py-3">
                <div className="text-[11px] font-medium text-[#6b7385]">{k.label}</div>
                <div className={`mt-1 font-mono text-xl font-bold tabular-nums ${k.color}`}>{k.val}</div>
              </div>
            ))}
          </div>

          <div className="rounded-lg border border-[#d9dee6] bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] px-4 py-3">
              <div>
                <h2 className="font-display text-lg font-bold text-[#141a26]">Telegram Sent &amp; Failure Audit</h2>
                <p className="text-xs text-[#6b7385]">
                  Every outbound send including trade alerts, SL/T1/T2 exits, morning briefs, outlooks, reports, and failures · Login OTP codes are redacted
                </p>
              </div>
              {tgData && (
                <span className="font-mono text-xs text-[#525b6e] tabular-nums">
                  Showing {tgData.logs.length} of {tgData.total}
                </span>
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[920px] border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#e5e9f0] bg-[#f8f9fb] text-left text-[11px] font-semibold text-[#525b6e]">
                    <th className="px-3 py-2.5">IST Time</th>
                    <th className="px-3 py-2.5">Category</th>
                    <th className="px-3 py-2.5">Type</th>
                    <th className="px-3 py-2.5">Status</th>
                    <th className="px-3 py-2.5 text-right">Delivered</th>
                    <th className="px-3 py-2.5">Recipient</th>
                    <th className="px-3 py-2.5">Title / Contract</th>
                    <th className="px-3 py-2.5">Message Preview / Error</th>
                  </tr>
                </thead>
                <tbody>
                  {loading ? (
                    Array.from({ length: 5 }).map((_, i) => (
                      <tr key={i} className="border-b border-[#eef1f5]">
                        <td colSpan={8} className="px-3 py-3">
                          <div className="h-4 w-full animate-pulse rounded bg-[#eef1f5]" />
                        </td>
                      </tr>
                    ))
                  ) : !tgData || tgData.logs.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-4 py-10 text-center text-xs text-[#6b7385]">
                        No Telegram delivery logs match your filter yet. Every outbound alert, brief, exit, report, and failure from now on is recorded here automatically.
                      </td>
                    </tr>
                  ) : (
                    tgData.logs.map((l) => (
                      <tr key={l.id} className="border-b border-[#eef1f5] hover:bg-[#f8f9fb]">
                        <td className="px-3 py-2.5 font-mono text-[11px] text-[#525b6e] whitespace-nowrap tabular-nums">
                          {fmtIstDateTime(l.sentAt)}
                        </td>
                        <td className="px-3 py-2.5 text-[#141a26] whitespace-nowrap">
                          {categoryLabel(l.category)}
                        </td>
                        <td className="px-3 py-2.5 font-mono text-[11px] text-[#525b6e] whitespace-nowrap">
                          {l.deliveryType.toUpperCase()}
                        </td>
                        <td
                          className={`px-3 py-2.5 font-mono text-[11px] font-bold whitespace-nowrap ${
                            l.ok ? 'text-[#1b8a4b]' : 'text-[#b42336]'
                          }`}
                        >
                          {l.ok ? 'SENT' : 'FAILED'}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono text-[11px] text-[#141a26] whitespace-nowrap tabular-nums">
                          {l.deliveredCount}/{l.totalTargets}
                        </td>
                        <td className="px-3 py-2.5 font-mono text-[11px] text-[#525b6e] whitespace-nowrap">
                          {l.recipientMask}
                        </td>
                        <td className="max-w-[210px] truncate px-3 py-2.5 font-semibold text-[#141a26]" title={l.title}>
                          {l.contractLabel ? `${l.contractLabel} · ${l.title}` : l.title}
                        </td>
                        <td className="max-w-[340px] px-3 py-2.5 text-[11px]">
                          {l.errorMessage ? (
                            <span className="font-medium text-[#b42336]">{l.errorMessage}</span>
                          ) : (
                            <span className="text-[#525b6e]">{l.messagePreview}</span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : (
        /* Daily / Monthly / Yearly Report Views */
        <div className="space-y-4">
          {/* KPI Strip */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {[
              {
                label: 'Total Trades',
                val: s ? String(s.totalTrades) : '—',
                sub: s ? `${s.uniqueInstruments} instruments · ${s.reentryLegs} RE` : '',
                color: 'text-[#141a26]',
              },
              {
                label: 'Wins / Loss / Flat',
                val: s ? `${s.wins} / ${s.losses} / ${s.flat}` : '—',
                sub: report ? report.periodLabel : '',
                color: 'text-[#141a26]',
              },
              {
                label: 'Win Rate',
                val: s ? `${s.winRate.toFixed(1)}%` : '—',
                sub: s ? `T1 ${s.t1Hits} · T2 ${s.t2Hits} · SL ${s.slHits}` : '',
                color: s && s.winRate >= 50 ? 'text-[#1b8a4b]' : s && s.wins + s.losses > 0 ? 'text-[#b42336]' : 'text-[#141a26]',
              },
              {
                label: 'Net 1-Lot P&L',
                val: s ? fmtSignedInr(s.netPnl) : '—',
                sub: s ? `Avg ${fmtSignedInr(s.avgPnl)}` : '',
                color: s && s.netPnl > 0 ? 'text-[#1b8a4b]' : s && s.netPnl < 0 ? 'text-[#b42336]' : 'text-[#525b6e]',
              },
              {
                label: 'Best / Worst',
                val: s ? fmtSignedInr(s.bestTradePnl) : '—',
                sub: s ? `Worst ${fmtSignedInr(s.worstTradePnl)}` : '',
                color: 'text-[#141a26]',
              },
              {
                label: 'Telegram Audit',
                val: s ? `${s.telegramDeliveryOk}/${s.telegramDeliveryTotal}` : '—',
                sub: s ? `${s.telegramDeliveryFailed} failed · ${s.telegramSuccessRate.toFixed(0)}% ok` : '',
                color: s && s.telegramDeliveryFailed > 0 ? 'text-[#b42336]' : 'text-[#1b8a4b]',
              },
            ].map((k) => (
              <div key={k.label} className="rounded-lg border border-[#d9dee6] bg-white px-3.5 py-3">
                <div className="text-[11px] font-medium text-[#6b7385]">{k.label}</div>
                <div className={`mt-1 font-mono text-lg font-bold tabular-nums ${k.color}`}>{k.val}</div>
                {k.sub && <div className="mt-0.5 truncate text-[10px] text-[#6b7385] tabular-nums">{k.sub}</div>}
              </div>
            ))}
          </div>

          {/* Rollup Breakdown (Monthly & Yearly only) */}
          {activeTab !== 'daily' && report && report.rollups.length > 0 && (
            <div className="rounded-lg border border-[#d9dee6] bg-white">
              <div className="border-b border-[#eef1f5] px-4 py-3">
                <h2 className="font-display text-lg font-bold text-[#141a26]">
                  {activeTab === 'monthly' ? 'Day-by-Day Breakdown' : 'Month-by-Month Breakdown'}
                </h2>
                <p className="text-xs text-[#6b7385]">
                  Click any row to drill directly into that {activeTab === 'monthly' ? 'daily' : 'monthly'} report
                </p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[720px] border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#e5e9f0] bg-[#f8f9fb] text-[11px] font-semibold text-[#525b6e]">
                      <th className="px-3 py-2 text-left">Period</th>
                      <th className="px-3 py-2 text-right">Trades</th>
                      <th className="px-3 py-2 text-right">W / L / F</th>
                      <th className="px-3 py-2 text-right">Win %</th>
                      <th className="px-3 py-2 text-right">T1 / T2 / SL</th>
                      <th className="px-3 py-2 text-left">P&amp;L Bar</th>
                      <th className="px-3 py-2 text-right">Avg P&amp;L</th>
                      <th className="px-3 py-2 text-right">Net 1-Lot P&amp;L</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.rollups.map((r) => {
                      const pctWidth = Math.max(4, Math.round((Math.abs(r.netPnl) / maxRollupAbs) * 100));
                      return (
                        <tr
                          key={r.key}
                          onClick={() => handleDrillDown(r.key)}
                          className="cursor-pointer border-b border-[#eef1f5] hover:bg-[#f4f6f9]"
                        >
                          <td className="px-3 py-2 font-semibold text-[#141a26] whitespace-nowrap">
                            {r.label}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums text-[#141a26]">
                            {r.totalTrades}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums text-[#525b6e]">
                            {r.wins} / {r.losses} / {r.flat}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums text-[#141a26]">
                            {r.winRate.toFixed(1)}%
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums text-[#525b6e]">
                            {r.t1Hits} / {r.t2Hits} / {r.slHits}
                          </td>
                          <td className="w-[140px] px-3 py-2">
                            <div className="h-2.5 w-full overflow-hidden rounded-sm bg-[#eef1f5]">
                              <div
                                className={`h-full rounded-sm ${
                                  r.netPnl > 0 ? 'bg-[#1b8a4b]' : r.netPnl < 0 ? 'bg-[#b42336]' : 'bg-[#94a3b8]'
                                }`}
                                style={{ width: `${pctWidth}%` }}
                              />
                            </div>
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums text-[#525b6e]">
                            {fmtSignedInr(r.avgPnl)}
                          </td>
                          <td
                            className={`px-3 py-2 text-right font-mono font-bold tabular-nums whitespace-nowrap ${
                              r.netPnl > 0 ? 'text-[#1b8a4b]' : r.netPnl < 0 ? 'text-[#b42336]' : 'text-[#525b6e]'
                            }`}
                          >
                            {fmtSignedInr(r.netPnl)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Detailed Trade Ledger */}
          <div className="rounded-lg border border-[#d9dee6] bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] px-4 py-3">
              <div>
                <h2 className="font-display text-lg font-bold text-[#141a26]">
                  Trade Ledger · {report?.periodLabel || activePeriodKey}
                </h2>
                <p className="text-xs text-[#6b7385]">
                  Complete entry, SL with hit time, TGT1 with hit time, TGT2 with hit time, exit, and 1-Lot P&amp;L (all times IST)
                </p>
              </div>
              {report && (
                <span className="text-xs text-[#525b6e] tabular-nums">
                  {report.trades.length} trades · {report.delivery === 'sent' ? 'Telegram-Sent Only' : 'All Triggered Alerts'}
                </span>
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[1160px] border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#e5e9f0] bg-[#f8f9fb] text-[11px] font-semibold text-[#525b6e]">
                    <th className="w-7 px-2 py-2.5" aria-label="Expand legs" />
                    <th className="px-2.5 py-2.5 text-left">Date · Time</th>
                    <th className="px-2.5 py-2.5 text-left">Instrument</th>
                    <th className="px-2 py-2.5 text-left">Side</th>
                    <th className="px-2.5 py-2.5 text-right">Entry</th>
                    <th className="px-2.5 py-2.5 text-right">SL (Time)</th>
                    <th className="px-2.5 py-2.5 text-right">TGT1 (Time)</th>
                    <th className="px-2.5 py-2.5 text-right">TGT2 (Time)</th>
                    <th className="px-2.5 py-2.5 text-right">Exit</th>
                    <th className="px-2.5 py-2.5 text-right">1-Lot P&amp;L</th>
                    <th className="px-2.5 py-2.5 text-left">Outcome</th>
                    <th className="px-2.5 py-2.5 text-left">Telegram</th>
                  </tr>
                </thead>
                <tbody>
                  {loading ? (
                    Array.from({ length: 6 }).map((_, i) => (
                      <tr key={i} className="border-b border-[#eef1f5]">
                        <td colSpan={12} className="px-3 py-3">
                          <div className="h-4 w-full animate-pulse rounded bg-[#eef1f5]" />
                        </td>
                      </tr>
                    ))
                  ) : !report || report.trades.length === 0 ? (
                    <tr>
                      <td colSpan={12} className="px-4 py-10 text-center text-xs text-[#6b7385]">
                        <p>
                          No {delivery === 'sent' ? 'Telegram-sent ' : ''}trades found for{' '}
                          <strong>{report?.periodLabel || activePeriodKey}</strong>.
                        </p>
                        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                          {delivery === 'sent' && (
                            <button
                              type="button"
                              onClick={() => setDelivery('all')}
                              className="rounded-md border border-[#d9dee6] bg-white px-3 py-1.5 text-xs font-semibold text-[#141a26] hover:border-[#141a26]"
                            >
                              Show All Alerts
                            </button>
                          )}
                          {report?.availableDates?.[0] && activeTab === 'daily' && report.availableDates[0] !== periodDate && (
                            <button
                              type="button"
                              onClick={() => setPeriodDate(report.availableDates[0])}
                              className="rounded-md border border-[#d9dee6] bg-white px-3 py-1.5 text-xs font-semibold text-[#141a26] hover:border-[#141a26]"
                            >
                              Jump to Latest ({report.availableDates[0]})
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ) : (
                    report.trades.map((t: ReportTradeRow) => {
                      const hasLegs = t.legs.length > 1;
                      const expanded = expandedRows.has(t.alertId);
                      return (
                        <Fragment key={t.alertId}>
                          <tr className="border-b border-[#eef1f5] hover:bg-[#f8f9fb]">
                            <td className="px-2 py-2.5 text-center">
                              {hasLegs ? (
                                <button
                                  type="button"
                                  onClick={() => toggleExpand(t.alertId)}
                                  aria-label={`Toggle ${t.legs.length} legs for ${t.contractLabel}`}
                                  className="inline-flex h-6 w-6 items-center justify-center rounded text-[#525b6e] hover:bg-[#eef1f5] hover:text-[#141a26]"
                                >
                                  {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                                </button>
                              ) : null}
                            </td>
                            <td className="px-2.5 py-2.5 font-mono text-[11px] text-[#525b6e] whitespace-nowrap tabular-nums">
                              {t.sessionDate} · {t.entryTimeIst}
                            </td>
                            <td className="px-2.5 py-2.5 whitespace-nowrap">
                              <button
                                type="button"
                                onClick={() => onSelectSymbol(t.sym, '5m')}
                                className="font-semibold text-[#141a26] hover:text-[#2563eb] hover:underline"
                              >
                                {t.contractLabel}
                              </button>
                              <div className="text-[10px] text-[#6b7385] tabular-nums">
                                {t.instrumentType === 'INDEX_OPT'
                                  ? 'Idx Opt'
                                  : t.instrumentType === 'STOCK_OPT'
                                    ? 'Stk Opt'
                                    : 'Equity'}{' '}
                                · Lot {t.lotSize}
                                {hasLegs ? ` · ${t.legs.length} legs` : ''}
                              </div>
                            </td>
                            <td
                              className={`px-2 py-2.5 font-mono text-[11px] font-bold whitespace-nowrap ${
                                t.side === 'BUY' ? 'text-[#1b8a4b]' : 'text-[#b42336]'
                              }`}
                            >
                              {t.side}
                            </td>
                            <td className="px-2.5 py-2.5 text-right font-mono tabular-nums text-[#141a26] whitespace-nowrap">
                              {fmtLevelPrice(t.entryPrice)}
                            </td>
                            <td className="px-2.5 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                              <div className={t.slHitTime ? 'font-semibold text-[#b42336]' : 'text-[#525b6e]'}>
                                {fmtLevelPrice(t.stopLoss)}
                              </div>
                              <div className={`text-[10px] ${t.slHitTime ? 'font-semibold text-[#b42336]' : 'text-[#8b93a5]'}`}>
                                {t.slHitTime ? `hit ${t.slHitTime}` : 'not hit'}
                              </div>
                            </td>
                            <td className="px-2.5 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                              <div className={t.t1HitTime ? 'font-semibold text-[#1b8a4b]' : 'text-[#525b6e]'}>
                                {fmtLevelPrice(t.target1)}
                              </div>
                              <div className={`text-[10px] ${t.t1HitTime ? 'font-semibold text-[#1b8a4b]' : 'text-[#8b93a5]'}`}>
                                {t.t1HitTime ? `hit ${t.t1HitTime}` : 'not hit'}
                              </div>
                            </td>
                            <td className="px-2.5 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                              <div className={t.t2HitTime ? 'font-semibold text-[#166534]' : 'text-[#525b6e]'}>
                                {fmtLevelPrice(t.target2)}
                              </div>
                              <div className={`text-[10px] ${t.t2HitTime ? 'font-semibold text-[#166534]' : 'text-[#8b93a5]'}`}>
                                {t.t2HitTime ? `hit ${t.t2HitTime}` : 'not hit'}
                              </div>
                            </td>
                            <td className="px-2.5 py-2.5 text-right font-mono tabular-nums text-[#141a26] whitespace-nowrap">
                              <div>{fmtLevelPrice(t.exitPrice)}</div>
                              <div className="text-[10px] text-[#6b7385]">
                                {t.pctMove >= 0 ? '+' : ''}
                                {t.pctMove.toFixed(1)}%
                              </div>
                            </td>
                            <td
                              className={`px-2.5 py-2.5 text-right font-mono font-bold tabular-nums whitespace-nowrap ${
                                t.oneLotPnl > 0 ? 'text-[#1b8a4b]' : t.oneLotPnl < 0 ? 'text-[#b42336]' : 'text-[#525b6e]'
                              }`}
                            >
                              <div>{fmtSignedInr(t.oneLotPnl)}</div>
                              <div className="text-[10px] font-normal text-[#6b7385]">
                                {t.oneLotRoiPct >= 0 ? '+' : ''}
                                {t.oneLotRoiPct.toFixed(1)}% ROI
                              </div>
                            </td>
                            <td className={`px-2.5 py-2.5 whitespace-nowrap ${outcomeClass(t.outcome, t.oneLotPnl)}`}>
                              <div>{t.outcomeLabel}</div>
                              <div className="text-[10px] font-normal text-[#6b7385]">
                                {t.finalized ? 'Finalized' : 'Open / Live'}
                              </div>
                            </td>
                            <td
                              className={`px-2.5 py-2.5 font-mono text-[11px] font-semibold whitespace-nowrap ${
                                t.telegramSent ? 'text-[#1b8a4b]' : 'text-[#6b7385]'
                              }`}
                            >
                              {t.telegramSent ? 'Sent' : 'Not sent'}
                            </td>
                          </tr>
                          {hasLegs &&
                            expanded &&
                            t.legs.map((leg) => (
                              <tr
                                key={`${t.alertId}-leg-${leg.legNumber}`}
                                className="border-b border-[#e5e9f0] bg-[#f8f9fb] text-[11px]"
                              >
                                <td />
                                <td className="px-2.5 py-2 font-mono text-[#6b7385] tabular-nums whitespace-nowrap">
                                  ↳ {leg.recommendedAtIst}
                                </td>
                                <td className="px-2.5 py-2 font-medium text-[#525b6e] whitespace-nowrap">
                                  {leg.isReentry ? `Re-entry #${leg.legNumber}` : 'Entry #1'}
                                </td>
                                <td className="px-2 py-2 font-mono text-[#525b6e]">{t.side}</td>
                                <td className="px-2.5 py-2 text-right font-mono tabular-nums text-[#525b6e]">
                                  {fmtLevelPrice(leg.entryPrice)}
                                </td>
                                <td className="px-2.5 py-2 text-right font-mono tabular-nums">
                                  <span className={leg.slHitTime ? 'text-[#b42336]' : 'text-[#6b7385]'}>
                                    {fmtLevelPrice(leg.stopLoss)} · {leg.slHitTime || '—'}
                                  </span>
                                </td>
                                <td className="px-2.5 py-2 text-right font-mono tabular-nums">
                                  <span className={leg.t1HitTime ? 'text-[#1b8a4b]' : 'text-[#6b7385]'}>
                                    {fmtLevelPrice(leg.target1)} · {leg.t1HitTime || '—'}
                                  </span>
                                </td>
                                <td className="px-2.5 py-2 text-right font-mono tabular-nums">
                                  <span className={leg.t2HitTime ? 'text-[#166534]' : 'text-[#6b7385]'}>
                                    {fmtLevelPrice(leg.target2)} · {leg.t2HitTime || '—'}
                                  </span>
                                </td>
                                <td className="px-2.5 py-2 text-right font-mono tabular-nums text-[#525b6e]">
                                  {fmtLevelPrice(leg.exitPrice)}
                                </td>
                                <td
                                  className={`px-2.5 py-2 text-right font-mono font-semibold tabular-nums ${
                                    leg.oneLotPnl > 0 ? 'text-[#1b8a4b]' : leg.oneLotPnl < 0 ? 'text-[#b42336]' : 'text-[#525b6e]'
                                  }`}
                                >
                                  {fmtSignedInr(leg.oneLotPnl)}
                                </td>
                                <td className="px-2.5 py-2 text-[#525b6e] whitespace-nowrap">{leg.outcomeLabel}</td>
                                <td />
                              </tr>
                            ))}
                        </Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
