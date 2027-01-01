import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Flag,
  Layers,
  RefreshCw,
  Search,
  Send,
  XCircle,
} from 'lucide-react';
import type {
  AlertCategory,
  PostMarketAnalysisResponse,
  PostMarketTradeAudit,
  TelegramLogEntry,
  TriggeredAlert,
} from '../types/market';
import { authFetch } from '../utils/auth';
import { fmtInr } from '../utils/format';

interface WhyLossPanelProps {
  alerts: TriggeredAlert[];
  onSelectSymbol: (sym: string, tf?: string) => void;
  totalAlertsCount?: number;
  sentAlertsCount?: number;
}

const ALL_SYSTEM_RULES: AlertCategory[] = [
  'DS_ZONE',
  'ORB_VWAP',
  'SWING_VCP',
  'MOMENTUM',
  'OPTION_OI',
  'OPTION_SIGNAL',
];

const RULE_WEIGHT: Record<AlertCategory, number> = {
  DS_ZONE: 2,
  ORB_VWAP: 2,
  SWING_VCP: 2,
  MOMENTUM: 1,
  OPTION_OI: 1,
  OPTION_SIGNAL: 1,
  CUSTOM: 0,
};

const RULE_LABELS: Record<AlertCategory, string> = {
  DS_ZONE: 'Demand & Supply Zone',
  ORB_VWAP: '15m ORB / VWAP',
  SWING_VCP: 'Swing VCP',
  MOMENTUM: 'Momentum Surge',
  OPTION_OI: 'Option Chain OI/PCR',
  OPTION_SIGNAL: 'Option Signal',
  CUSTOM: 'Custom Price Alert',
};

function fmtSignedInr(n: number): string {
  const abs = Math.abs(Math.round(n)).toLocaleString('en-IN');
  if (n > 0) return `+₹${abs}`;
  if (n < 0) return `-₹${abs}`;
  return '₹0';
}

function getTodayIstDate(): string {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

function alertIstDate(a: TriggeredAlert): string {
  if (a.sessionDate) return a.sessionDate;
  const ts = Date.parse(a.time);
  if (Number.isNaN(ts)) return getTodayIstDate();
  return new Date(ts + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

function parseIstMins(label?: string | null): number | null {
  if (!label) return null;
  const m = /(\d{1,2}):(\d{2})/.exec(label);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

function fmtIstTimeSec(iso?: string | null): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '—';
  const ist = new Date(ts + 5.5 * 3600 * 1000);
  const hh = String(ist.getUTCHours()).padStart(2, '0');
  const mm = String(ist.getUTCMinutes()).padStart(2, '0');
  const ss = String(ist.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss} IST`;
}

function resolveDirectionalBias(a: {
  side: 'BUY' | 'SELL';
  instrumentType?: string;
  optionType?: 'CE' | 'PE';
}): 'BUY' | 'SELL' {
  const isOpt = a.instrumentType === 'INDEX_OPT' || a.instrumentType === 'STOCK_OPT';
  if (isOpt && a.optionType) {
    if (a.optionType === 'CE') return a.side === 'BUY' ? 'BUY' : 'SELL';
    if (a.optionType === 'PE') return a.side === 'BUY' ? 'SELL' : 'BUY';
  }
  return a.side;
}

function calcCalendarDte(tradeDateIst: string, expiryIso?: string): number | null {
  if (!expiryIso || !/^\d{4}-\d{2}-\d{2}$/.test(expiryIso) || !/^\d{4}-\d{2}-\d{2}$/.test(tradeDateIst)) {
    return null;
  }
  const tMs = Date.parse(`${tradeDateIst}T00:00:00Z`);
  const eMs = Date.parse(`${expiryIso}T00:00:00Z`);
  if (!Number.isFinite(tMs) || !Number.isFinite(eMs)) return null;
  return Math.round((eMs - tMs) / (24 * 3600 * 1000));
}

function extractVolMultiple(text: string): number | null {
  const m = /([0-9]+(?:\.[0-9]+)?)x\s*Vol/i.exec(text || '');
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) ? v : null;
}

interface TimelineRuleStep {
  alert: TriggeredAlert;
  pointsAdded: number;
  runningScore: number;
  runningRuleCount: number;
  isFirst: boolean;
  isDuplicateCategory: boolean;
  isOptionContract: boolean;
}

interface LossDiagnostic {
  trade: PostMarketTradeAudit;
  dirBias: 'BUY' | 'SELL';
  primaryAlert: TriggeredAlert | null;
  firstRule: TimelineRuleStep | null;
  subsequentRules: TimelineRuleStep[];
  matchingRules: TriggeredAlert[];
  oppositeRules: TriggeredAlert[];
  notTriggeredRules: AlertCategory[];
  distinctCats: AlertCategory[];
  confluenceScore: number;
  confluenceGrade: 'A+' | 'A' | 'Low' | 'N/A';
  hasConflict: boolean;
  doubleExposure: boolean;
  slRiskPct: number;
  dte: number | null;
  minsHeld: number | null;
  telegramLogsForTrade: TelegramLogEntry[];
  reasons: string[];
}

export function WhyLossPanel({
  alerts,
  onSelectSymbol,
  totalAlertsCount = 0,
  sentAlertsCount = 0,
}: WhyLossPanelProps) {
  const [scope, setScope] = useState<'today' | 'all'>('today');
  const [deliveryFilter, setDeliveryFilter] = useState<'sent' | 'all'>('sent');
  const [ruleFilter, setRuleFilter] = useState<'ALL' | AlertCategory>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [data, setData] = useState<PostMarketAnalysisResponse | null>(null);
  const [historyAlerts, setHistoryAlerts] = useState<TriggeredAlert[]>([]);
  const [tgLogs, setTgLogs] = useState<TelegramLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(
    async (targetScope: 'today' | 'all', targetDelivery: 'sent' | 'all', refreshOpen = false) => {
      setLoading(true);
      setError(null);
      try {
        const refreshQs = refreshOpen ? '&refresh=1' : '';
        const todayIst = getTodayIstDate();
        const tgQs =
          targetScope === 'today'
            ? `?category=TRADE_ALERT&from=${todayIst}&to=${todayIst}&limit=500`
            : '?category=TRADE_ALERT&limit=500';

        const [auditRes, histRes, tgRes] = await Promise.all([
          authFetch(`/api/postmarket/analysis?scope=${targetScope}&delivery=${targetDelivery}${refreshQs}`),
          authFetch(`/api/alerts/history?scope=${targetScope}`).catch(() => null),
          authFetch(`/api/reports/telegram-logs${tgQs}`).catch(() => null),
        ]);

        const json = await auditRes.json();
        if (!auditRes.ok) throw new Error(json?.error || `HTTP ${auditRes.status}`);
        setData(json as PostMarketAnalysisResponse);

        if (histRes && histRes.ok) {
          const hJson = await histRes.json();
          if (Array.isArray(hJson?.alerts)) {
            setHistoryAlerts(hJson.alerts as TriggeredAlert[]);
          }
        }
        if (tgRes && tgRes.ok) {
          const tJson = await tgRes.json();
          if (Array.isArray(tJson?.logs)) {
            setTgLogs(tJson.logs as TelegramLogEntry[]);
          }
        }
      } catch (err: any) {
        setError(err?.message || 'Could not load loss breakdown.');
      } finally {
        setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    loadData(scope, deliveryFilter, false);
  }, [scope, deliveryFilter, totalAlertsCount, sentAlertsCount, loadData]);

  // Merge full journal history with live alerts prop (deduped by id)
  const mergedAlerts = useMemo(() => {
    const byId = new Map<string, TriggeredAlert>();
    for (const a of historyAlerts) byId.set(a.id, a);
    for (const a of alerts) byId.set(a.id, a);
    return Array.from(byId.values());
  }, [historyAlerts, alerts]);

  const diagnostics = useMemo<LossDiagnostic[]>(() => {
    const allTrades = data?.trades || [];
    const losses = allTrades.filter(
      (t) => t.outcome === 'SL_HIT' || t.outcome === 'LOSS' || t.oneLotPnl < 0
    );

    const alertById = new Map<string, TriggeredAlert>();
    const alertsByDaySym = new Map<string, TriggeredAlert[]>();
    for (const a of mergedAlerts) {
      alertById.set(a.id, a);
      if (a.isExitAlert || a.category === 'CUSTOM') continue;
      const dKey = `${alertIstDate(a)}:${(a.sym || '').toUpperCase()}`;
      const list = alertsByDaySym.get(dKey) || [];
      list.push(a);
      alertsByDaySym.set(dKey, list);
    }

    // Index real Telegram delivery logs by alertId and by day+symbol
    const tgByAlertId = new Map<string, TelegramLogEntry[]>();
    const tgByDaySym = new Map<string, TelegramLogEntry[]>();
    for (const log of tgLogs) {
      if (log.relatedAlertId) {
        const list = tgByAlertId.get(log.relatedAlertId) || [];
        list.push(log);
        tgByAlertId.set(log.relatedAlertId, list);
      }
      if (log.symbol) {
        const k = `${log.sessionDate}:${log.symbol.toUpperCase()}`;
        const list = tgByDaySym.get(k) || [];
        list.push(log);
        tgByDaySym.set(k, list);
      }
    }

    // Detect same-day equity + option double exposure across all audited trades
    const instByDaySym = new Map<string, Set<string>>();
    for (const t of allTrades) {
      const k = `${t.dateIst}:${t.sym.toUpperCase()}`;
      const set = instByDaySym.get(k) || new Set<string>();
      set.add(t.instrumentType === 'EQUITY' ? 'EQ' : 'OPT');
      instByDaySym.set(k, set);
    }

    return losses
      .map((trade): LossDiagnostic => {
        const isOpt = trade.instrumentType === 'INDEX_OPT' || trade.instrumentType === 'STOCK_OPT';
        const dirBias = resolveDirectionalBias(trade);
        const primaryAlert =
          alertById.get(trade.alertId) ||
          (trade.parentAlertId ? alertById.get(trade.parentAlertId) : undefined) ||
          null;

        const dKey = `${trade.dateIst}:${trade.sym.toUpperCase()}`;
        const sameDaySymAlerts = (alertsByDaySym.get(dKey) || []).sort(
          (a, b) => Date.parse(a.time) - Date.parse(b.time)
        );
        const sameDirAlerts = sameDaySymAlerts.filter((a) => resolveDirectionalBias(a) === dirBias);
        const oppositeRules = sameDaySymAlerts.filter((a) => resolveDirectionalBias(a) !== dirBias);

        // Build chronological step-by-step rule timeline with running Confluence score
        const seenCats = new Set<AlertCategory>();
        let runningScore = 0;
        const timeline: TimelineRuleStep[] = sameDirAlerts.map((a, idx) => {
          const isDup = seenCats.has(a.category);
          const pts = isDup ? 0 : RULE_WEIGHT[a.category] ?? 0;
          if (!isDup) {
            seenCats.add(a.category);
            runningScore += pts;
          }
          return {
            alert: a,
            pointsAdded: pts,
            runningScore,
            runningRuleCount: seenCats.size,
            isFirst: idx === 0,
            isDuplicateCategory: isDup,
            isOptionContract: a.instrumentType === 'INDEX_OPT' || a.instrumentType === 'STOCK_OPT',
          };
        });

        const firstRule = timeline.length > 0 ? timeline[0] : null;
        const subsequentRules = timeline.length > 1 ? timeline.slice(1) : [];

        // One representative row per category for filter chips / summaries
        const catMap = new Map<AlertCategory, TriggeredAlert>();
        for (const a of sameDirAlerts) {
          if (!catMap.has(a.category)) catMap.set(a.category, a);
        }
        const matchingRules = Array.from(catMap.values());
        const distinctCats = matchingRules.length > 0 ? matchingRules.map((r) => r.category) : [trade.category];
        const notTriggeredRules = ALL_SYSTEM_RULES.filter((c) => !distinctCats.includes(c));

        let confluenceScore = 0;
        for (const c of distinctCats) confluenceScore += RULE_WEIGHT[c] ?? 0;

        const hasFullRuleHistory = sameDaySymAlerts.length > 0;
        const confluenceGrade: LossDiagnostic['confluenceGrade'] = !hasFullRuleHistory
          ? 'N/A'
          : distinctCats.length >= 2 && confluenceScore >= 4
            ? 'A+'
            : distinctCats.length >= 2 && confluenceScore >= 3
              ? 'A'
              : 'Low';

        const hasConflict = hasFullRuleHistory && oppositeRules.length > 0;
        const doubleExposure = (instByDaySym.get(dKey)?.size || 0) > 1;
        const slRiskPct =
          trade.entryPrice > 0 && trade.stopLoss > 0
            ? Math.abs(((trade.entryPrice - trade.stopLoss) / trade.entryPrice) * 100)
            : 0;
        const dte = isOpt ? calcCalendarDte(trade.dateIst, primaryAlert?.expiry) : null;

        // Match real Telegram delivery records chronologically
        const exactTgIds = new Set<string>();
        const tgMatched: TelegramLogEntry[] = [];
        for (const a of sameDirAlerts) {
          for (const l of tgByAlertId.get(a.id) || []) {
            if (!exactTgIds.has(l.id)) {
              exactTgIds.add(l.id);
              tgMatched.push(l);
            }
          }
        }
        if (tgMatched.length === 0) {
          for (const l of tgByDaySym.get(dKey) || []) {
            if (
              l.contractLabel === trade.contractLabel ||
              l.symbol?.toUpperCase() === trade.sym.toUpperCase()
            ) {
              if (!exactTgIds.has(l.id)) {
                exactTgIds.add(l.id);
                tgMatched.push(l);
              }
            }
          }
        }
        tgMatched.sort((a, b) => Date.parse(a.sentAt) - Date.parse(b.sentAt));

        const reasons: string[] = [];
        const entryMins = parseIstMins(trade.recommendedAtIst);
        const slMins = parseIstMins(trade.slHitTime);
        const minsHeld =
          trade.outcome === 'SL_HIT' && entryMins != null && slMins != null && slMins >= entryMins
            ? slMins - entryMins
            : null;

        if (entryMins != null && entryMins < 9 * 60 + 15) {
          reasons.push(`Pre-open entry (${trade.recommendedAtIst}) before 09:15 market open`);
        } else if (entryMins != null && entryMins < 9 * 60 + 30) {
          reasons.push(`Early opening-range entry (${trade.recommendedAtIst}) during first 15m volatility`);
        }

        if (dte != null && dte <= 3) {
          reasons.push(
            dte <= 0
              ? 'Expiry-day option (0 DTE) — heavy theta decay'
              : `Near-expiry option (${dte} DTE) — fast theta decay`
          );
        }

        if (isOpt && trade.entryPrice > 0 && trade.entryPrice < 20) {
          reasons.push(`Low-premium option (₹${trade.entryPrice.toFixed(2)}) — small move hits SL%`);
        }

        if (!isOpt && slRiskPct > 3.0) {
          reasons.push(`Wide stop loss (${slRiskPct.toFixed(1)}%) for an intraday entry`);
        } else if (isOpt && slRiskPct > 22) {
          reasons.push(`Wide option stop loss (${slRiskPct.toFixed(1)}%)`);
        }

        if (minsHeld != null && minsHeld <= 15) {
          reasons.push(`Quick stop-out (${minsHeld} min after entry) — immediate rejection`);
        }

        const volCheckText = [trade.title, ...matchingRules.map((r) => r.title)].join(' · ');
        const volX = extractVolMultiple(volCheckText);
        if (volX != null && volX < 1.5 && distinctCats.includes('ORB_VWAP')) {
          reasons.push(`Low-volume ORB breakout (${volX.toFixed(1)}x vol)`);
        }

        if (doubleExposure) {
          reasons.push(`Double exposure — both Equity & Option traded on ${trade.sym} same day`);
        }

        if (hasConflict) {
          reasons.push(
            `Conflicting signals — opposite ${dirBias === 'BUY' ? 'SELL' : 'BUY'} rule also fired same day`
          );
        }

        if (confluenceGrade === 'Low') {
          reasons.push(`Single/low confluence (${distinctCats.length} rule · ${confluenceScore} pts)`);
        }

        if (reasons.length === 0) {
          if (trade.outcome === 'SL_HIT') {
            reasons.push('Price reversed against setup and hit Stop Loss');
          } else {
            reasons.push('Closed/trading below entry price without hitting target');
          }
        }

        return {
          trade,
          dirBias,
          primaryAlert,
          firstRule,
          subsequentRules,
          matchingRules,
          oppositeRules,
          notTriggeredRules,
          distinctCats,
          confluenceScore,
          confluenceGrade,
          hasConflict,
          doubleExposure,
          slRiskPct,
          dte,
          minsHeld,
          telegramLogsForTrade: tgMatched,
          reasons,
        };
      })
      .sort((a, b) => a.trade.oneLotPnl - b.trade.oneLotPnl);
  }, [data, mergedAlerts, tgLogs]);

  const ruleSummary = useMemo(() => {
    const map = new Map<AlertCategory, { cat: AlertCategory; count: number; totalLoss: number }>();
    for (const d of diagnostics) {
      for (const cat of d.distinctCats) {
        const cur = map.get(cat) || { cat, count: 0, totalLoss: 0 };
        cur.count += 1;
        cur.totalLoss += d.trade.oneLotPnl;
        map.set(cat, cur);
      }
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count || a.totalLoss - b.totalLoss);
  }, [diagnostics]);

  const firstRuleSummary = useMemo(() => {
    const map = new Map<AlertCategory, { cat: AlertCategory; count: number; totalLoss: number }>();
    for (const d of diagnostics) {
      const firstCat = d.firstRule?.alert.category || d.trade.category;
      const cur = map.get(firstCat) || { cat: firstCat, count: 0, totalLoss: 0 };
      cur.count += 1;
      cur.totalLoss += d.trade.oneLotPnl;
      map.set(firstCat, cur);
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count || a.totalLoss - b.totalLoss);
  }, [diagnostics]);

  const factorSummary = useMemo(() => {
    const counts = new Map<string, number>();
    const bucket = (label: string) => counts.set(label, (counts.get(label) || 0) + 1);
    for (const d of diagnostics) {
      for (const r of d.reasons) {
        if (r.startsWith('Pre-open')) bucket('Pre-open entry');
        else if (r.startsWith('Early opening-range')) bucket('First-15m chop');
        else if (r.includes('DTE')) bucket('Near-expiry theta decay (≤3 DTE)');
        else if (r.startsWith('Low-premium')) bucket('Low-premium option (<₹20)');
        else if (r.startsWith('Wide stop') || r.startsWith('Wide option')) bucket('Wide stop loss');
        else if (r.startsWith('Quick stop-out')) bucket('Quick SL hit (≤15 min)');
        else if (r.startsWith('Low-volume')) bucket('Low-volume breakout');
        else if (r.startsWith('Double exposure')) bucket('Same-stock Equity + Option');
        else if (r.startsWith('Conflicting')) bucket('Conflicting BUY/SELL rules');
        else if (r.startsWith('Single/low confluence')) bucket('Single/low confluence');
        else bucket('Normal reversal / SL');
      }
    }
    return Array.from(counts.entries())
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count);
  }, [diagnostics]);

  const visibleRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return diagnostics.filter((d) => {
      if (ruleFilter !== 'ALL' && !d.distinctCats.includes(ruleFilter)) return false;
      if (q) {
        const hay = [
          d.trade.sym,
          d.trade.contractLabel,
          d.trade.title,
          d.trade.category,
          ...d.reasons,
          ...d.matchingRules.map((r) => `${r.category} ${r.title} ${r.detail}`),
          ...d.telegramLogsForTrade.map((l) => l.messagePreview),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [diagnostics, ruleFilter, searchQuery]);

  const totals = useMemo(() => {
    const totalLoss = visibleRows.reduce((s, d) => s + d.trade.oneLotPnl, 0);
    const slCount = visibleRows.filter((d) => d.trade.outcome === 'SL_HIT').length;
    const buyLosses = visibleRows.filter((d) => d.dirBias === 'BUY').length;
    const sellLosses = visibleRows.filter((d) => d.dirBias === 'SELL').length;
    const optLosses = visibleRows.filter(
      (d) => d.trade.instrumentType === 'INDEX_OPT' || d.trade.instrumentType === 'STOCK_OPT'
    ).length;
    return { totalLoss, slCount, buyLosses, sellLosses, optLosses };
  }, [visibleRows]);

  return (
    <div className="space-y-4">
      {/* Header & Controls */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#eef1f5] pb-3">
          <div>
            <h2 className="font-display text-xl font-bold text-[#141a26]">
              Why <span className="text-[#c93348]">Loss</span> Audit (App Only)
            </h2>
            <p className="text-xs text-[#6b7385]">
              Full step-by-step trace for every losing stock: <strong>First Selected Rule → Rules Applied → Sent on Telegram → Outcome</strong> (never sent to Telegram)
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
              {([
                { key: 'today', label: 'Today' },
                { key: 'all', label: 'All Days' },
              ] as const).map((s) => (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => setScope(s.key)}
                  className={`min-h-[34px] rounded px-2.5 text-xs font-semibold whitespace-nowrap shrink-0 ${
                    scope === s.key ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>

            <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
              {([
                { key: 'sent', label: 'Telegram Sent' },
                { key: 'all', label: 'All Alerts' },
              ] as const).map((d) => (
                <button
                  key={d.key}
                  type="button"
                  onClick={() => setDeliveryFilter(d.key)}
                  className={`min-h-[34px] rounded px-2.5 text-xs font-semibold whitespace-nowrap shrink-0 ${
                    deliveryFilter === d.key ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                  }`}
                >
                  {d.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => loadData(scope, deliveryFilter, true)}
              disabled={loading}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>

        {(deliveryFilter === 'all' || (sentAlertsCount === 0 && totalAlertsCount > 0)) && (
          <p className="mt-2.5 rounded-md border border-[#f2d398] bg-[#fff8ea] px-3 py-2 text-[11px] font-medium text-[#8a5700]">
            {deliveryFilter === 'all'
              ? 'Showing All Alerts (including unsent or dev-only scans). Switch to Telegram Sent to inspect live sent trades only.'
              : 'No Telegram-sent alerts found on this environment yet (dev logs stay separate from your published live URL).'}
          </p>
        )}

        {/* Summary KPI Strip */}
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-md border border-[#eef1f5] bg-[#f8f9fb] p-3">
            <div className="text-[11px] font-semibold text-[#6b7385]">Losing Trades</div>
            <div className="mt-1 font-mono text-lg font-bold tabular-nums text-[#b42336]">
              {visibleRows.length}
              <span className="ml-1.5 text-xs font-medium text-[#6b7385]">({totals.slCount} SL)</span>
            </div>
          </div>

          <div className="rounded-md border border-[#eef1f5] bg-[#f8f9fb] p-3">
            <div className="text-[11px] font-semibold text-[#6b7385]">Total 1-Lot Loss</div>
            <div className="mt-1 font-mono text-lg font-bold tabular-nums text-[#b42336]">
              {fmtSignedInr(totals.totalLoss)}
            </div>
          </div>

          <div className="rounded-md border border-[#eef1f5] bg-[#f8f9fb] p-3">
            <div className="text-[11px] font-semibold text-[#6b7385]">Direction Split</div>
            <div className="mt-1 font-mono text-sm font-bold tabular-nums text-[#141a26]">
              <span className="text-[#1b8a4b]">{totals.buyLosses} BUY</span>
              <span className="mx-1.5 text-[#b5bdc9]">/</span>
              <span className="text-[#c93348]">{totals.sellLosses} SELL</span>
            </div>
          </div>

          <div className="rounded-md border border-[#eef1f5] bg-[#f8f9fb] p-3">
            <div className="text-[11px] font-semibold text-[#6b7385]">Asset Split</div>
            <div className="mt-1 font-mono text-sm font-bold tabular-nums text-[#141a26]">
              {totals.optLosses} Opt <span className="text-[#b5bdc9]">/</span> {visibleRows.length - totals.optLosses} Eq
            </div>
          </div>
        </div>

        {/* First Rule + All Rules + Failure Factors */}
        {diagnostics.length > 0 && (
          <div className="mt-4 grid grid-cols-1 gap-3 border-t border-[#eef1f5] pt-3 lg:grid-cols-3">
            <div>
              <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#6b7385]">
                First Rule That Selected Stock
              </div>
              <div className="divide-y divide-[#f1f3f7] rounded-md border border-[#e5e9f0] bg-white">
                {firstRuleSummary.map((r) => (
                  <div key={r.cat} className="flex items-center justify-between px-3 py-2 text-xs">
                    <span className="font-semibold text-[#141a26]">{RULE_LABELS[r.cat] || r.cat}</span>
                    <span className="font-mono tabular-nums">
                      <span className="mr-2 font-semibold text-[#141a26]">{r.count}</span>
                      <span className="text-[#b42336]">{fmtSignedInr(r.totalLoss)}</span>
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div>
              <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#6b7385]">
                All Rules Applied (tap to filter)
              </div>
              <div className="divide-y divide-[#f1f3f7] rounded-md border border-[#e5e9f0] bg-white">
                {ruleSummary.map((r) => {
                  const active = ruleFilter === r.cat;
                  return (
                    <button
                      key={r.cat}
                      type="button"
                      onClick={() => setRuleFilter(active ? 'ALL' : r.cat)}
                      className={`flex w-full items-center justify-between px-3 py-2 text-left text-xs transition-colors ${
                        active ? 'bg-[#eef4ff]' : 'hover:bg-[#f7f9fc]'
                      }`}
                    >
                      <span className="font-semibold text-[#141a26]">
                        {RULE_LABELS[r.cat] || r.cat}
                        <span className="ml-1.5 font-mono text-[10.5px] font-normal text-[#6b7385]">
                          ({RULE_WEIGHT[r.cat] ?? 0} pt)
                        </span>
                      </span>
                      <span className="font-mono tabular-nums">
                        <span className="mr-2 font-semibold text-[#141a26]">{r.count}</span>
                        <span className="text-[#b42336]">{fmtSignedInr(r.totalLoss)}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#6b7385]">
                Common Failure Patterns
              </div>
              <div className="divide-y divide-[#f1f3f7] rounded-md border border-[#e5e9f0] bg-white">
                {factorSummary.slice(0, 6).map((f) => (
                  <div key={f.label} className="flex items-center justify-between px-3 py-2 text-xs">
                    <span className="text-[#141a26]">{f.label}</span>
                    <span className="font-mono font-bold tabular-nums text-[#b42336]">{f.count}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Losing Trades Deep Timeline Ledger */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] pb-3">
          <div>
            <h3 className="font-display text-lg font-bold text-[#141a26]">
              Deep Stock-by-Stock Journey
            </h3>
            <p className="text-xs text-[#6b7385]">
              Tap any losing stock to trace: First rule → Rules applied → Not triggered → Sent on Telegram → Why it lost
            </p>
          </div>

          <div className="flex items-center gap-2">
            {ruleFilter !== 'ALL' && (
              <button
                type="button"
                onClick={() => setRuleFilter('ALL')}
                className="min-h-[34px] rounded-md border border-[#2563eb] bg-[#eef4ff] px-2.5 text-xs font-semibold text-[#1d4ed8]"
              >
                {RULE_LABELS[ruleFilter]} ×
              </button>
            )}
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#8a93a6]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search stock or rule…"
                className="min-h-[34px] w-48 rounded-md border border-[#d9dee6] bg-[#f8f9fb] pl-8 pr-2.5 text-xs text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none sm:w-56"
              />
            </div>
          </div>
        </div>

        {loading && !data ? (
          <div className="py-10 text-center text-xs text-[#6b7385]">Loading full rule history &amp; Telegram logs…</div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center py-10 text-center">
            <AlertTriangle className="h-6 w-6 text-[#c93348]" />
            <p className="mt-2 text-xs font-semibold text-[#b42336]">{error}</p>
          </div>
        ) : visibleRows.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-center">
            <XCircle className="h-6 w-6 text-[#8a93a6]" />
            <p className="mt-2 text-xs font-semibold text-[#141a26]">
              {scope === 'today' ? 'No losing trades found for today' : 'No losing trades match this filter'}
            </p>
            <p className="mt-1 max-w-md text-xs text-[#6b7385]">
              Switch to <strong>All Days</strong> or <strong>All Alerts</strong> above to inspect past sessions and held-back signals.
            </p>
          </div>
        ) : (
          <div className="mt-2 divide-y divide-[#eef1f5]">
            {visibleRows.map((d) => {
              const t = d.trade;
              const isOpen = expandedId === t.alertId;
              const isOpt = t.instrumentType === 'INDEX_OPT' || t.instrumentType === 'STOCK_OPT';
              const firstRuleLabel = d.firstRule
                ? RULE_LABELS[d.firstRule.alert.category] || d.firstRule.alert.category
                : RULE_LABELS[t.category] || t.category;

              return (
                <div key={`${t.alertId}-${t.legNumber}`} className="py-3">
                  <button
                    type="button"
                    onClick={() => setExpandedId(isOpen ? null : t.alertId)}
                    className="flex w-full flex-wrap items-start justify-between gap-3 text-left transition-colors hover:bg-[#f8f9fb]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                        <span className={`font-mono font-bold ${t.side === 'BUY' ? 'text-[#1b8a4b]' : 'text-[#c93348]'}`}>
                          {t.side}
                        </span>
                        <span className="font-bold text-[#141a26]">{t.contractLabel}</span>
                        <span className="font-mono text-[11px] text-[#6b7385]">
                          · {t.dateIst} {t.recommendedAtIst}
                        </span>
                        <span className="font-mono text-[11px] font-semibold text-[#b42336]">
                          · {t.outcomeLabel}
                          {t.slHitTime ? ` (${t.slHitTime})` : ''}
                        </span>
                        {d.confluenceGrade !== 'N/A' && (
                          <span className="font-mono text-[10.5px] font-semibold text-[#1d4ed8]">
                            · {d.confluenceScore} pts ({d.confluenceGrade})
                          </span>
                        )}
                      </div>

                      <div className="mt-1 text-xs text-[#525b6e]">
                        First selected by <strong className="text-[#141a26]">{firstRuleLabel}</strong>
                        {d.distinctCats.length > 1 && (
                          <>
                            {' → '}
                            <span className="font-semibold text-[#141a26]">
                              {d.distinctCats.map((c) => RULE_LABELS[c] || c).join(' + ')}
                            </span>
                          </>
                        )}
                        {' → '}
                        <span className="font-medium text-[#2563eb]">
                          {d.telegramLogsForTrade.length > 0
                            ? `Telegram (${d.telegramLogsForTrade.length})`
                            : d.primaryAlert?.telegramSent
                              ? 'Telegram Sent'
                              : 'Not Sent'}
                        </span>
                      </div>

                      <div className="mt-0.5 text-[11.5px] text-[#525b6e]">
                        Why: <span className="text-[#141a26]">{d.reasons.join(' · ')}</span>
                      </div>
                    </div>

                    <div className="flex items-start gap-3">
                      <div className="text-right font-mono tabular-nums">
                        <div className="text-xs font-bold text-[#b42336]">{fmtSignedInr(t.oneLotPnl)}</div>
                        <div className="text-[11px] text-[#6b7385]">
                          {fmtInr(t.entryPrice)} → {fmtInr(t.exitPrice)}
                        </div>
                      </div>
                      <span className="mt-0.5 text-[#8a93a6]">
                        {isOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                      </span>
                    </div>
                  </button>

                  {isOpen && (
                    <div className="mt-3 space-y-3 rounded-md border border-[#d9dee6] bg-[#f8f9fb] p-3.5 text-xs">
                      {/* Step 1: First Selected By */}
                      <div className="flex gap-3">
                        <div className="flex flex-col items-center">
                          <div className="flex h-6 w-6 items-center justify-center rounded-full bg-[#141a26] text-white">
                            <Flag className="h-3 w-3" />
                          </div>
                          <div className="mt-1 h-full w-px bg-[#d9dee6]" />
                        </div>
                        <div className="min-w-0 flex-1 pb-2">
                          <div className="text-[11px] font-bold uppercase tracking-wide text-[#141a26]">
                            1. First Selected By
                          </div>
                          {d.firstRule ? (
                            <div className="mt-1 rounded border border-[#e5e9f0] bg-white px-3 py-2">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-bold text-[#141a26]">
                                  {RULE_LABELS[d.firstRule.alert.category] || d.firstRule.alert.category}
                                  <span className="ml-1.5 font-mono text-[10.5px] font-semibold text-[#1d4ed8]">
                                    +{d.firstRule.pointsAdded} pt (Total: {d.firstRule.runningScore} pt)
                                  </span>
                                </span>
                                <span className="font-mono text-[10.5px] text-[#6b7385]">
                                  {fmtIstTimeSec(d.firstRule.alert.time)} ·{' '}
                                  {d.firstRule.alert.telegramSent ? 'Sent on Telegram' : 'Saved (waiting for confluence)'}
                                </span>
                              </div>
                              <div className="mt-1 text-[11.5px] font-medium text-[#141a26]">
                                {d.firstRule.alert.title}
                              </div>
                              <div className="mt-0.5 text-[11px] text-[#6b7385]">
                                {d.firstRule.alert.detail}
                              </div>
                              <div className="mt-1 font-mono text-[10.5px] text-[#525b6e] tabular-nums">
                                Side: <strong>{d.firstRule.alert.side}</strong> · Trigger Price:{' '}
                                <strong>{fmtInr(d.firstRule.alert.entryPrice || d.firstRule.alert.ltp)}</strong>
                              </div>
                            </div>
                          ) : (
                            <div className="mt-1 rounded border border-[#e5e9f0] bg-white px-3 py-2">
                              <div className="font-bold text-[#141a26]">
                                {RULE_LABELS[t.category] || t.category}
                              </div>
                              <div className="mt-0.5 text-[11.5px] text-[#141a26]">{t.title}</div>
                              <div className="mt-0.5 text-[11px] text-[#6b7385]">
                                {t.dateIst} {t.recommendedAtIst} · Entry {fmtInr(t.entryPrice)}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Step 2: Other Rules Applied & Cross-Checked */}
                      <div className="flex gap-3">
                        <div className="flex flex-col items-center">
                          <div className="flex h-6 w-6 items-center justify-center rounded-full bg-[#1d4ed8] text-white">
                            <Layers className="h-3 w-3" />
                          </div>
                          <div className="mt-1 h-full w-px bg-[#d9dee6]" />
                        </div>
                        <div className="min-w-0 flex-1 pb-2">
                          <div className="text-[11px] font-bold uppercase tracking-wide text-[#141a26]">
                            2. Rules Applied &amp; Cross-Checked
                          </div>

                          {d.subsequentRules.length > 0 ? (
                            <div className="mt-1 space-y-1.5">
                              {d.subsequentRules.map((step) => (
                                <div
                                  key={step.alert.id}
                                  className="rounded border border-[#e5e9f0] bg-white px-3 py-2"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="font-semibold text-[#141a26]">
                                      {RULE_LABELS[step.alert.category] || step.alert.category}
                                      {step.isOptionContract ? ` · ${step.alert.contractLabel}` : ''}
                                      <span className="ml-1.5 font-mono text-[10.5px] font-semibold text-[#1d4ed8]">
                                        {step.isDuplicateCategory
                                          ? '(same rule · +0 pt)'
                                          : `+${step.pointsAdded} pt (Score: ${step.runningScore} pts)`}
                                      </span>
                                    </span>
                                    <span className="font-mono text-[10.5px] text-[#6b7385]">
                                      {fmtIstTimeSec(step.alert.time)} ·{' '}
                                      {step.alert.telegramSent ? 'Sent on Telegram' : 'Saved'}
                                    </span>
                                  </div>
                                  <div className="mt-0.5 text-[11.5px] font-medium text-[#141a26]">
                                    {step.alert.title}
                                  </div>
                                  <div className="mt-0.5 text-[11px] text-[#6b7385]">{step.alert.detail}</div>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <div className="mt-1 rounded border border-[#e5e9f0] bg-white px-3 py-2 text-[11.5px] text-[#6b7385]">
                              No additional agreeing rules recorded for {t.sym} on {t.dateIst}.
                            </div>
                          )}

                          {d.oppositeRules.length > 0 && (
                            <div className="mt-1.5 rounded border border-[#f5c2c7] bg-[#fdf2f4] px-3 py-2">
                              <div className="text-[11px] font-bold text-[#9b1c2c]">
                                Opposing Signal Conflict ({d.oppositeRules.length} opposite rule
                                {d.oppositeRules.length === 1 ? '' : 's'} fired same day):
                              </div>
                              <div className="mt-1 space-y-0.5 text-[11px] text-[#9b1c2c]">
                                {d.oppositeRules.map((o) => (
                                  <div key={o.id}>
                                    • <strong>{o.side}</strong> {RULE_LABELS[o.category] || o.category} ({fmtIstTimeSec(o.time)}):{' '}
                                    {o.title}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          <div className="mt-1.5 text-[11px] text-[#6b7385]">
                            <strong>Not triggered:</strong>{' '}
                            {d.notTriggeredRules.length > 0
                              ? d.notTriggeredRules.map((c) => RULE_LABELS[c] || c).join(' · ')
                              : 'None — all 6 rules fired'}
                          </div>
                        </div>
                      </div>

                      {/* Step 3: Sent on Telegram */}
                      <div className="flex gap-3">
                        <div className="flex flex-col items-center">
                          <div className="flex h-6 w-6 items-center justify-center rounded-full bg-[#2563eb] text-white">
                            <Send className="h-3 w-3" />
                          </div>
                          <div className="mt-1 h-full w-px bg-[#d9dee6]" />
                        </div>
                        <div className="min-w-0 flex-1 pb-2">
                          <div className="text-[11px] font-bold uppercase tracking-wide text-[#141a26]">
                            3. Sent on Telegram
                          </div>
                          {d.telegramLogsForTrade.length > 0 ? (
                            <div className="mt-1 space-y-1.5">
                              {d.telegramLogsForTrade.map((log, idx) => (
                                <div
                                  key={log.id}
                                  className="rounded border border-[#bfdbfe] bg-[#eff6ff] px-3 py-2"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="font-semibold text-[#1e3a8a]">
                                      {idx > 0 ? `Message #${idx + 1} (Upgrade / Follow-up)` : 'Telegram Trade Ticket'} ·{' '}
                                      {log.contractLabel || log.symbol || t.contractLabel}
                                    </span>
                                    <span className="font-mono text-[10.5px] text-[#1d4ed8]">
                                      {fmtIstTimeSec(log.sentAt)} · {log.ok ? 'Delivered' : 'Failed'}
                                    </span>
                                  </div>
                                  <div className="mt-1 whitespace-pre-wrap font-mono text-[11px] text-[#141a26]">
                                    {log.messagePreview}
                                  </div>
                                </div>
                              ))}
                            </div>
                          ) : d.primaryAlert?.telegramSent ? (
                            <div className="mt-1 rounded border border-[#bfdbfe] bg-[#eff6ff] px-3 py-2 text-[11.5px] text-[#1e3a8a]">
                              Sent at <strong>{fmtIstTimeSec(d.primaryAlert.time)}</strong> · Ticket:{' '}
                              <strong>
                                {t.side} {t.contractLabel}
                              </strong>{' '}
                              · Entry {fmtInr(t.entryPrice)} · SL {fmtInr(t.stopLoss)} · T1 {fmtInr(t.target1)} · T2{' '}
                              {fmtInr(t.target2)}
                            </div>
                          ) : (
                            <div className="mt-1 rounded border border-[#e5e9f0] bg-white px-3 py-2 text-[11.5px] text-[#6b7385]">
                              Not sent to Telegram (saved inside app only).
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Step 4: Final Outcome & Root Cause */}
                      <div className="flex gap-3">
                        <div className="flex flex-col items-center">
                          <div className="flex h-6 w-6 items-center justify-center rounded-full bg-[#c93348] text-white">
                            <CheckCircle2 className="h-3 w-3" />
                          </div>
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="text-[11px] font-bold uppercase tracking-wide text-[#141a26]">
                            4. Final Outcome &amp; Why It Lost
                          </div>
                          <div className="mt-1 rounded border border-[#f5c2c7] bg-white px-3 py-2.5">
                            <div className="grid grid-cols-2 gap-2 border-b border-[#f1f3f7] pb-2 sm:grid-cols-4 font-mono tabular-nums">
                              <div>
                                <div className="text-[10.5px] text-[#6b7385]">Entry → Exit</div>
                                <div className="font-semibold text-[#141a26]">
                                  {fmtInr(t.entryPrice)} → {fmtInr(t.exitPrice)}
                                </div>
                              </div>
                              <div>
                                <div className="text-[10.5px] text-[#6b7385]">SL (Risk %)</div>
                                <div className="font-semibold text-[#b42336]">
                                  {fmtInr(t.stopLoss)} ({d.slRiskPct.toFixed(2)}%)
                                </div>
                              </div>
                              <div>
                                <div className="text-[10.5px] text-[#6b7385]">Result / Hold</div>
                                <div className="font-semibold text-[#b42336]">
                                  {t.outcomeLabel}
                                  {d.minsHeld != null ? ` (${d.minsHeld}m)` : ''}
                                </div>
                              </div>
                              <div>
                                <div className="text-[10.5px] text-[#6b7385]">1-Lot P&amp;L</div>
                                <div className="font-bold text-[#b42336]">
                                  {fmtSignedInr(t.oneLotPnl)} ({t.pctMove >= 0 ? '+' : ''}
                                  {t.pctMove.toFixed(2)}%)
                                </div>
                              </div>
                            </div>

                            <ul className="mt-2 space-y-1 text-[11.5px] text-[#141a26]">
                              {d.reasons.map((reason, idx) => (
                                <li key={idx} className="flex items-start gap-1.5">
                                  <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-[#c93348]" />
                                  <span>{reason}</span>
                                </li>
                              ))}
                            </ul>

                            <div className="mt-2.5 flex justify-end">
                              <button
                                type="button"
                                onClick={() =>
                                  onSelectSymbol(
                                    t.sym,
                                    t.category === 'DS_ZONE' || t.category === 'SWING_VCP' ? '1d' : '5m'
                                  )
                                }
                                className="min-h-[34px] rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#141a26] hover:border-[#141a26]"
                              >
                                Open {t.sym} {isOpt ? 'Underlying ' : ''}Chart
                              </button>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
