import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  CheckCircle2,
  AlertTriangle,
  ExternalLink,
  Globe,
  MinusCircle,
  Newspaper,
  RefreshCw,
  ShieldCheck,
  Sunrise,
  TrendingUp,
} from 'lucide-react';
import type {
  GlobalCueGroup,
  ImpactSentiment,
  MarketPulseResponse,
  NewsCategoryFilter,
} from '../types/market';
import { authFetch } from '../utils/auth';
import { fmtAgo, fmtPct, moveTone } from '../utils/format';
import { PreMarketBattlePlanPanel } from './PreMarketBattlePlanPanel';
import { TomorrowOutlookPanel } from './TomorrowOutlookPanel';

interface MarketPulseViewProps {
  onOpenOptions: () => void;
  onSelectSymbol: (sym: string, tf?: string) => void;
}

function fmtCr(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const sign = n > 0 ? '+' : n < 0 ? '-' : '';
  return `${sign}₹${Math.abs(Math.round(n)).toLocaleString('en-IN')} Cr`;
}

function fmtCuePrice(price: number | null, unit?: string): string {
  if (price == null) return '—';
  if (unit === '%') return `${price.toFixed(2)}%`;
  if (unit === '$') return `$${price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (unit === '₹') return `₹${price.toFixed(2)}`;
  return price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function sentimentTone(s: ImpactSentiment): string {
  if (s === 'positive') return 'text-[#1b8a4b]';
  if (s === 'negative') return 'text-[#c93348]';
  return 'text-[#6b7385]';
}

function sentimentLabel(s: ImpactSentiment): string {
  if (s === 'positive') return 'Positive';
  if (s === 'negative') return 'Negative';
  return 'Neutral';
}

function categoryLabel(c: Exclude<NewsCategoryFilter, 'ALL'>): string {
  if (c === 'POLICY') return 'Policy / RBI & Fed';
  if (c === 'EARNINGS') return 'Earnings & Deals';
  if (c === 'GLOBAL') return 'Global & Crude';
  return 'NSE Markets';
}

function countdownLabel(daysAway: number): string {
  if (daysAway <= 0) return 'Today';
  if (daysAway === 1) return 'Tomorrow';
  return `In ${daysAway}d`;
}

export function MarketPulseView({ onOpenOptions, onSelectSymbol }: MarketPulseViewProps) {
  const [pulseMode, setPulseMode] = useState<'pulse' | 'battleplan' | 'tomorrow'>(() => {
    // Auto-focus 8:55 AM Battle Plan during pre-market/opening bell window (08:30–09:30 IST)
    const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
    const day = ist.getUTCDay();
    const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    if (day >= 1 && day <= 5 && mins >= 510 && mins <= 570) return 'battleplan';
    return 'pulse';
  });
  const [data, setData] = useState<MarketPulseResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [cueFilter, setCueFilter] = useState<'all' | Exclude<GlobalCueGroup, 'india'>>('all');
  const [newsFilter, setNewsFilter] = useState<NewsCategoryFilter>('ALL');

  const loadPulse = useCallback(async (force = false, silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const res = await authFetch(`/api/pulse${force ? '?refresh=1' : ''}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      setData(json as MarketPulseResponse);
    } catch (err: any) {
      setError(err?.message || 'Failed to load Market Pulse.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadPulse(false, false);
    const id = window.setInterval(() => loadPulse(false, true), 60_000);
    return () => window.clearInterval(id);
  }, [loadPulse]);

  const filteredCues = useMemo(() => {
    if (!data) return [];
    if (cueFilter === 'all') return data.globalCues;
    return data.globalCues.filter((c) => c.group === cueFilter);
  }, [data, cueFilter]);

  const filteredNews = useMemo(() => {
    if (!data) return [];
    if (newsFilter === 'ALL') return data.news;
    return data.news.filter((n) => n.category === newsFilter);
  }, [data, newsFilter]);

  const verdictTone =
    data?.regime.verdict === 'RISK_ON'
      ? 'text-[#1b8a4b]'
      : data?.regime.verdict === 'DEFENSIVE'
        ? 'text-[#c93348]'
        : 'text-[#d97706]';

  const vixTone =
    data?.indiaVix.zone === 'CALM'
      ? 'text-[#1b8a4b]'
      : data?.indiaVix.zone === 'FEAR'
        ? 'text-[#c93348]'
        : data?.indiaVix.zone === 'ELEVATED'
          ? 'text-[#d97706]'
          : 'text-[#141a26]';

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-[#141a26] leading-none">
            MARKET <span className="text-[#1b8a4b]">PULSE</span> &amp; GLOBAL CUES
          </h1>
          <p className="mt-1.5 text-xs text-[#6b7385]">
            Live GIFT Nifty, India VIX, US/Asia &amp; Macro triggers, FII/DII flows, Market Regime rules, and India-impacting news
          </p>
        </div>

        <div className="flex max-w-full flex-wrap items-center gap-2">
          <div className="flex max-w-full items-center overflow-x-auto no-scrollbar rounded-md border border-[#d9dee6] bg-white p-0.5">
            <button
              type="button"
              onClick={() => setPulseMode('pulse')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                pulseMode === 'pulse' ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              <Globe className="h-3.5 w-3.5" />
              Global Pulse
            </button>
            <button
              type="button"
              onClick={() => setPulseMode('battleplan')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                pulseMode === 'battleplan' ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              <Sunrise className="h-3.5 w-3.5" />
              8:55 AM Battle Plan
            </button>
            <button
              type="button"
              onClick={() => setPulseMode('tomorrow')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                pulseMode === 'tomorrow' ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              <TrendingUp className="h-3.5 w-3.5" />
              Tomorrow Outlook
            </button>
          </div>

          {pulseMode === 'pulse' && (
            <>
              {data && (
                <span className="hidden font-mono text-[11px] text-[#6b7385] sm:inline">
                  Updated {fmtAgo(data.updatedAt)}
                </span>
              )}
              <button
                type="button"
                onClick={() => loadPulse(true, false)}
                disabled={loading}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-[#141a26] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60 whitespace-nowrap"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </>
          )}
        </div>
      </div>

      {pulseMode === 'battleplan' ? (
        <PreMarketBattlePlanPanel
          onSelectSymbol={onSelectSymbol}
          onOpenOptions={onOpenOptions}
        />
      ) : pulseMode === 'tomorrow' ? (
        <TomorrowOutlookPanel
          onSelectSymbol={onSelectSymbol}
          onOpenOptions={onOpenOptions}
        />
      ) : (
        <>
          {/* Error State */}
          {error && (
            <div className="rounded-lg border border-[#f5c2c7] bg-[#fdf2f4] p-4 text-xs text-[#9b1c2c]">
              <strong className="font-semibold">Market Pulse Unavailable:</strong> {error}
            </div>
          )}

          {/* Loading Skeleton */}
          {loading && !data && !error && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="h-28 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
              ))}
            </div>
          )}

      {data && (
        <>
          {/* 4-Card Top Summary Strip */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {/* 1. GIFT Nifty */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
              <div className="flex items-center justify-between text-[11px] font-semibold text-[#6b7385]">
                <span>GIFT NIFTY</span>
                <span className="font-mono text-[10.5px]">{data.giftNifty.lastUpdated || 'Live'}</span>
              </div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono text-2xl font-bold tabular-nums text-[#141a26]">
                  {data.giftNifty.price != null
                    ? data.giftNifty.price.toLocaleString('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
                    : '—'}
                </span>
                {data.giftNifty.pct != null && (
                  <span className={`font-mono text-xs font-bold tabular-nums ${moveTone(data.giftNifty.pct)}`}>
                    {data.giftNifty.change != null ? `${data.giftNifty.change >= 0 ? '+' : ''}${data.giftNifty.change.toFixed(1)} ` : ''}
                    ({fmtPct(data.giftNifty.pct)})
                  </span>
                )}
              </div>
              <div className="mt-1.5 font-mono text-[11px] text-[#525b6e] tabular-nums">
                {data.giftNifty.impliedGapPts != null ? (
                  <>
                    Implied vs Spot:{' '}
                    <strong className={moveTone(data.giftNifty.impliedGapPts)}>
                      {data.giftNifty.impliedGapPts >= 0 ? '+' : ''}
                      {Math.round(data.giftNifty.impliedGapPts)} pts
                    </strong>
                  </>
                ) : (
                  'Pre-market NSE handover'
                )}
              </div>
              {data.giftNifty.low != null && data.giftNifty.high != null && (
                <div className="mt-0.5 font-mono text-[10.5px] text-[#6b7385] tabular-nums">
                  Range {data.giftNifty.low.toLocaleString('en-IN')} – {data.giftNifty.high.toLocaleString('en-IN')}
                </div>
              )}
            </div>

            {/* 2. India VIX */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
              <div className="flex items-center justify-between text-[11px] font-semibold text-[#6b7385]">
                <span>INDIA VIX</span>
                <span className={`font-mono text-[10.5px] font-bold ${vixTone}`}>{data.indiaVix.zone}</span>
              </div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className={`font-mono text-2xl font-bold tabular-nums ${vixTone}`}>
                  {data.indiaVix.value != null ? data.indiaVix.value.toFixed(2) : '—'}
                </span>
                {data.indiaVix.pct != null && (
                  <span
                    className={`font-mono text-xs font-bold tabular-nums ${
                      data.indiaVix.pct > 0 ? 'text-[#c93348]' : 'text-[#1b8a4b]'
                    }`}
                  >
                    {fmtPct(data.indiaVix.pct)}
                  </span>
                )}
              </div>
              <p className="mt-1.5 text-[11px] leading-snug text-[#525b6e]">{data.indiaVix.guidance}</p>
            </div>

            {/* 3. FII / DII Cash Flow */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
              <div className="flex items-center justify-between text-[11px] font-semibold text-[#6b7385]">
                <span>FII / DII CASH FLOW</span>
                <span className="font-mono text-[10.5px]">{data.fiiDii.updatedLabel || 'Latest'}</span>
              </div>
              {data.fiiDii.latest ? (
                <>
                  <div className="mt-1.5 flex items-baseline justify-between font-mono text-xs tabular-nums">
                    <span className="font-semibold text-[#525b6e]">FII Net</span>
                    <strong className={moveTone(data.fiiDii.latest.fiiCash)}>
                      {fmtCr(data.fiiDii.latest.fiiCash)}
                    </strong>
                  </div>
                  <div className="mt-1 flex items-baseline justify-between font-mono text-xs tabular-nums">
                    <span className="font-semibold text-[#525b6e]">DII Net</span>
                    <strong className={moveTone(data.fiiDii.latest.diiCash)}>
                      {fmtCr(data.fiiDii.latest.diiCash)}
                    </strong>
                  </div>
                  <div className="mt-1.5 border-t border-[#eef1f5] pt-1.5 flex items-baseline justify-between font-mono text-[11px] tabular-nums">
                    <span className="text-[#6b7385]">5-Day Combined</span>
                    <strong className={moveTone(data.fiiDii.fiveDayNetCash)}>
                      {fmtCr(data.fiiDii.fiveDayNetCash)}
                    </strong>
                  </div>
                </>
              ) : (
                <p className="mt-2 text-xs text-[#6b7385]">Institutional cash flow updating.</p>
              )}
            </div>

            {/* 4. Market Regime Verdict */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
              <div className="flex items-center justify-between text-[11px] font-semibold text-[#6b7385]">
                <span>MARKET REGIME</span>
                <span className="font-mono text-[10.5px] text-[#525b6e] tabular-nums">
                  {data.regime.score.toFixed(1)} / {data.regime.maxScore}
                </span>
              </div>
              <div className={`mt-1 text-lg font-bold leading-snug ${verdictTone}`}>
                {data.regime.label}
              </div>
              <p className="mt-1 text-[11px] leading-snug text-[#525b6e]">{data.regime.sizingTip}</p>
            </div>
          </div>

          {/* Main 2-Column Workspace */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            {/* Left 7 cols: Global Cues + FII/DII History */}
            <div className="space-y-4 lg:col-span-7">
              {/* Global Cues & Macro Drivers */}
              <div className="rounded-lg border border-[#d9dee6] bg-white overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] px-4 py-3">
                  <div className="flex items-center gap-2">
                    <Globe className="h-4 w-4 text-[#141a26]" />
                    <h2 className="font-display text-lg font-bold text-[#141a26]">
                      GLOBAL CUES &amp; MACRO TRIGGERS
                    </h2>
                  </div>
                  <div className="flex items-center gap-1 rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                    {([
                      ['all', 'All'],
                      ['us', 'US'],
                      ['asia', 'Asia'],
                      ['macro', 'Macro'],
                    ] as const).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setCueFilter(key)}
                        className={`min-h-[32px] rounded px-2.5 text-xs font-semibold whitespace-nowrap transition-colors ${
                          cueFilter === key
                            ? 'bg-white text-[#141a26] shadow-xs'
                            : 'text-[#6b7385] hover:text-[#141a26]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-[#e5e9f0] bg-[#f8f9fb] text-[10.5px] font-semibold text-[#6b7385]">
                        <th className="py-2 pl-4 pr-2 text-left">Benchmark</th>
                        <th className="py-2 px-2 text-right">Last</th>
                        <th className="py-2 px-2 text-right">Change</th>
                        <th className="py-2 pl-2 pr-4 text-left">Impact on Indian Market</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#eef1f5]">
                      {filteredCues.map((cue) => (
                        <tr key={cue.key} className="hover:bg-[#f8faff]">
                          <td className="py-2.5 pl-4 pr-2 font-semibold text-[#141a26] whitespace-nowrap">
                            {cue.label}
                          </td>
                          <td className="py-2.5 px-2 text-right font-mono font-bold tabular-nums text-[#141a26] whitespace-nowrap">
                            {fmtCuePrice(cue.price, cue.unit)}
                          </td>
                          <td
                            className={`py-2.5 px-2 text-right font-mono font-bold tabular-nums whitespace-nowrap ${moveTone(
                              cue.pct
                            )}`}
                          >
                            {cue.pct != null ? fmtPct(cue.pct) : '—'}
                          </td>
                          <td className="py-2.5 pl-2 pr-4 text-[11.5px] text-[#3a4252]">
                            <span className={`font-semibold ${sentimentTone(cue.impactTone)}`}>
                              {sentimentLabel(cue.impactTone)}
                            </span>
                            <span className="mx-1.5 text-[#cbd2de]" aria-hidden="true">·</span>
                            <span>{cue.indiaImpact}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* FII / DII Cash & Derivatives Table */}
              <div className="rounded-lg border border-[#d9dee6] bg-white overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] px-4 py-3">
                  <div className="flex items-center gap-2">
                    <TrendingUp className="h-4 w-4 text-[#141a26]" />
                    <h2 className="font-display text-lg font-bold text-[#141a26]">
                      FII &amp; DII INSTITUTIONAL FLOWS (₹ CR)
                    </h2>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums text-[#525b6e]">
                    <span>
                      5D FII: <strong className={moveTone(data.fiiDii.fiveDayFiiCash)}>{fmtCr(data.fiiDii.fiveDayFiiCash)}</strong>
                    </span>
                    <span className="text-[#cbd2de]" aria-hidden="true">·</span>
                    <span>
                      5D DII: <strong className={moveTone(data.fiiDii.fiveDayDiiCash)}>{fmtCr(data.fiiDii.fiveDayDiiCash)}</strong>
                    </span>
                  </div>
                </div>

                {data.fiiDii.rows.length === 0 ? (
                  <div className="p-4 text-xs text-[#6b7385]">
                    FII/DII daily cash and derivatives data is temporarily unavailable. Tap Refresh to retry.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-[#e5e9f0] bg-[#f8f9fb] text-[10.5px] font-semibold text-[#6b7385]">
                          <th className="py-2 pl-4 pr-2 text-left">Session</th>
                          <th className="py-2 px-2 text-right">FII Cash</th>
                          <th className="py-2 px-2 text-right">DII Cash</th>
                          <th className="py-2 px-2 text-right">Combined</th>
                          <th className="hidden py-2 px-2 text-right sm:table-cell">FII Idx Fut</th>
                          <th className="py-2 pl-2 pr-4 text-right">Nifty</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#eef1f5] font-mono tabular-nums">
                        {data.fiiDii.rows.slice(0, 8).map((row) => (
                          <tr key={row.date} className="hover:bg-[#f8faff]">
                            <td className="py-2.5 pl-4 pr-2 font-sans text-xs font-medium text-[#141a26] whitespace-nowrap">
                              {row.label}
                            </td>
                            <td className={`py-2.5 px-2 text-right font-semibold whitespace-nowrap ${moveTone(row.fiiCash)}`}>
                              {fmtCr(row.fiiCash)}
                            </td>
                            <td className={`py-2.5 px-2 text-right font-semibold whitespace-nowrap ${moveTone(row.diiCash)}`}>
                              {fmtCr(row.diiCash)}
                            </td>
                            <td className={`py-2.5 px-2 text-right font-bold whitespace-nowrap ${moveTone(row.netCash)}`}>
                              {fmtCr(row.netCash)}
                            </td>
                            <td
                              className={`hidden py-2.5 px-2 text-right whitespace-nowrap sm:table-cell ${moveTone(
                                row.fiiIdxFut
                              )}`}
                            >
                              {fmtCr(row.fiiIdxFut)}
                            </td>
                            <td className="py-2.5 pl-2 pr-4 text-right whitespace-nowrap">
                              {row.niftyPct != null ? (
                                <span className={`font-semibold ${moveTone(row.niftyPct)}`}>
                                  {fmtPct(row.niftyPct)}
                                </span>
                              ) : (
                                '—'
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>

            {/* Right 5 cols: Market Regime Criteria Checklist + Event & Expiry Calendar */}
            <div className="space-y-4 lg:col-span-5">
              {/* 5-Rule Market Criteria Checklist */}
              <div className="rounded-lg border border-[#d9dee6] bg-white overflow-hidden">
                <div className="border-b border-[#eef1f5] px-4 py-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ShieldCheck className="h-4 w-4 text-[#141a26]" />
                      <h2 className="font-display text-lg font-bold text-[#141a26]">
                        MARKET CRITERIA CHECKLIST
                      </h2>
                    </div>
                    <span className={`text-xs font-bold ${verdictTone}`}>
                      {data.regime.verdict === 'RISK_ON'
                        ? 'Risk-On'
                        : data.regime.verdict === 'DEFENSIVE'
                          ? 'Defensive'
                          : 'Selective'}
                    </span>
                  </div>
                  <p className="mt-1 text-[11.5px] text-[#525b6e]">{data.regime.summary}</p>
                </div>

                <div className="divide-y divide-[#eef1f5]">
                  {data.regime.criteria.map((c) => {
                    const StatusIcon =
                      c.status === 'bullish'
                        ? CheckCircle2
                        : c.status === 'caution'
                          ? AlertTriangle
                          : MinusCircle;
                    const tone =
                      c.status === 'bullish'
                        ? 'text-[#1b8a4b]'
                        : c.status === 'caution'
                          ? 'text-[#c93348]'
                          : 'text-[#d97706]';
                    const statusText =
                      c.status === 'bullish' ? 'Favorable' : c.status === 'caution' ? 'Caution' : 'Neutral';

                    return (
                      <div key={c.id} className="px-4 py-3">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 text-xs font-bold text-[#141a26]">
                            <StatusIcon className={`h-3.5 w-3.5 shrink-0 ${tone}`} />
                            <span>{c.label}</span>
                          </div>
                          <span className={`text-[11px] font-bold ${tone}`}>{statusText}</span>
                        </div>
                        <div className="mt-1 font-mono text-[11.5px] font-semibold text-[#141a26] tabular-nums">
                          {c.value}
                        </div>
                        <p className="mt-0.5 text-[11px] leading-snug text-[#6b7385]">{c.note}</p>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* High-Impact NSE Expiry & Macro Calendar */}
              <div className="rounded-lg border border-[#d9dee6] bg-white overflow-hidden">
                <div className="flex items-center justify-between gap-2 border-b border-[#eef1f5] px-4 py-3">
                  <div className="flex items-center gap-2">
                    <Calendar className="h-4 w-4 text-[#141a26]" />
                    <h2 className="font-display text-lg font-bold text-[#141a26]">
                      EVENT &amp; EXPIRY CALENDAR
                    </h2>
                  </div>
                  <button
                    type="button"
                    onClick={onOpenOptions}
                    className="text-xs font-semibold text-[#2563eb] hover:underline whitespace-nowrap"
                  >
                    Open Option Chain
                  </button>
                </div>

                <div className="divide-y divide-[#eef1f5]">
                  {data.calendar.map((ev) => (
                    <div key={ev.id} className="px-4 py-2.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-xs font-bold text-[#141a26]">{ev.title}</span>
                        <span
                          className={`shrink-0 font-mono text-[11px] font-bold tabular-nums ${
                            ev.daysAway <= 1 ? 'text-[#c93348]' : ev.daysAway <= 4 ? 'text-[#d97706]' : 'text-[#525b6e]'
                          }`}
                        >
                          {countdownLabel(ev.daysAway)}
                        </span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[#6b7385]">
                        <span className="font-mono font-medium text-[#3a4252]">{ev.dateLabel}</span>
                        <span aria-hidden="true">·</span>
                        <span className={ev.impact === 'HIGH' ? 'font-bold text-[#c93348]' : 'font-semibold text-[#525b6e]'}>
                          {ev.impact === 'HIGH' ? 'High Impact' : 'Medium Impact'}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] leading-snug text-[#6b7385]">{ev.detail}</p>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* Full-Width Categorized India Market-Moving News & Sector Impact Feed */}
          <div className="rounded-lg border border-[#d9dee6] bg-white overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#eef1f5] px-4 py-3">
              <div className="flex items-center gap-2">
                <Newspaper className="h-4 w-4 text-[#141a26]" />
                <h2 className="font-display text-lg font-bold text-[#141a26]">
                  INDIA MARKET-MOVING NEWS &amp; SECTOR IMPACT
                </h2>
              </div>

              <div className="flex items-center gap-1 overflow-x-auto rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                {([
                  ['ALL', 'All News'],
                  ['POLICY', 'RBI & Fed'],
                  ['GLOBAL', 'Global & Crude'],
                  ['EARNINGS', 'Earnings & Deals'],
                  ['MARKETS', 'NSE Markets'],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setNewsFilter(key)}
                    className={`min-h-[32px] rounded px-2.5 text-xs font-semibold whitespace-nowrap transition-colors ${
                      newsFilter === key
                        ? 'bg-white text-[#141a26] shadow-xs'
                        : 'text-[#6b7385] hover:text-[#141a26]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {filteredNews.length === 0 ? (
              <div className="p-4 text-xs text-[#6b7385]">
                No headlines in this category right now. Switch to All News or tap Refresh.
              </div>
            ) : (
              <div className="grid grid-cols-1 divide-y divide-[#eef1f5] md:grid-cols-2 md:divide-y-0">
                {filteredNews.map((item, idx) => (
                  <a
                    key={`${item.link}-${idx}`}
                    href={item.link}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="group flex flex-col justify-between gap-1.5 border-b border-[#eef1f5] px-4 py-3 transition-colors hover:bg-[#f8faff] md:odd:border-r"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="text-xs font-semibold leading-snug text-[#141a26] group-hover:text-[#2563eb]">
                        {item.title}
                      </h3>
                      <ExternalLink className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#8a93a6] group-hover:text-[#2563eb]" />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[#6b7385]">
                      <span className="font-semibold text-[#3a4252]">{categoryLabel(item.category)}</span>
                      <span aria-hidden="true">·</span>
                      <span>{item.source}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">{fmtAgo(item.time)}</span>
                      <span aria-hidden="true">·</span>
                      <span className={`font-semibold ${sentimentTone(item.sentiment)}`}>
                        {sentimentLabel(item.sentiment)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="text-[#525b6e]">{item.sectors.join(', ')}</span>
                    </div>
                  </a>
                ))}
              </div>
            )}
          </div>
        </>
      )}
        </>
      )}
    </div>
  );
}
