import { useState } from 'react';
import { AlertTriangle, BellRing, ClipboardCheck, FileBarChart2, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { AlertCondition, AlertSide, AlertsStateResponse, SmartMoneySnapshot } from '../types/market';
import { authFetch } from '../utils/auth';
import { fmtAgo, fmtInr, fmtPct, moveTone } from '../utils/format';
import { playAlertChime } from '../utils/sound';
import { PostMarketAnalysisPanel } from './PostMarketAnalysisPanel';
import { ReportsPanel } from './ReportsPanel';
import { WhyLossPanel } from './WhyLossPanel';

interface AlertsViewProps {
  alertsState: AlertsStateResponse | null;
  smData: SmartMoneySnapshot | null;
  soundEnabled: boolean;
  onStateChange: (next: AlertsStateResponse) => void;
  onSelectSymbol: (sym: string, tf?: string) => void;
}

function getTodayIstDate(): string {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

function toAlertIstDate(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return getTodayIstDate();
  return new Date(ts + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

export function AlertsView({
  alertsState,
  smData,
  soundEnabled,
  onStateChange,
  onSelectSymbol,
}: AlertsViewProps) {
  const [viewMode, setViewMode] = useState<'live' | 'postmarket' | 'whyloss' | 'reports'>('live');
  const [dayFilter, setDayFilter] = useState<'today' | 'all'>('today');
  const [filterSide, setFilterSide] = useState<'ALL' | 'BUY' | 'SELL' | 'OPTIONS' | 'ZONES'>('ALL');
  const [symInput, setSymInput] = useState('');
  const [side, setSide] = useState<AlertSide>('BUY');
  const [condition, setCondition] = useState<AlertCondition>('ABOVE');
  const [priceInput, setPriceInput] = useState('');
  const [noteInput, setNoteInput] = useState('');
  const [formMsg, setFormMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const [scanning, setScanning] = useState(false);

  const liveLtpMap = new Map<string, number>();
  if (smData) {
    smData.indices.forEach((ix) => liveLtpMap.set(ix.symbol, ix.ltp));
    smData.stocks.forEach((st) => liveLtpMap.set(st.sym, st.ltp));
  }

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormMsg(null);
    const cleanSym = symInput.trim().toUpperCase();
    const target = Number(priceInput);
    if (!cleanSym) {
      setFormMsg({ tone: 'err', text: 'Enter an NSE symbol (e.g. RELIANCE, HAL, NIFTY).' });
      return;
    }
    if (!Number.isFinite(target) || target <= 0) {
      setFormMsg({ tone: 'err', text: 'Enter a valid target price in ₹.' });
      return;
    }

    const res = await authFetch('/api/alerts/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sym: cleanSym, side, condition, targetPrice: target, note: noteInput }),
    });
    const data = await res.json();
    if (!res.ok) {
      setFormMsg({ tone: 'err', text: data.error || 'Could not add alert rule.' });
      return;
    }
    if (data.state) onStateChange(data.state);
    setSymInput('');
    setPriceInput('');
    setNoteInput('');
    setFormMsg({ tone: 'ok', text: `Alert armed: ${cleanSym} ${side} ${condition} ₹${target.toLocaleString('en-IN')}.` });
  };

  const handleDeleteRule = async (id: string) => {
    const res = await authFetch(`/api/alerts/rules/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (res.ok) {
      const data = await res.json();
      if (data.state) onStateChange(data.state);
    }
  };

  const handleScanNow = async () => {
    setScanning(true);
    try {
      const res = await authFetch('/api/alerts/scan', { method: 'POST' });
      const data = await res.json();
      if (data.state) onStateChange(data.state);
      if (data.newCount > 0 && soundEnabled) {
        playAlertChime(data.newAlerts[0]?.side === 'SELL' ? 'SELL' : 'BUY');
      }
    } finally {
      setScanning(false);
    }
  };

  const totalAlertsCount = alertsState?.alerts?.length || 0;
  const sentAlertsCount = (alertsState?.alerts || []).filter((a) => a.telegramSent).length;
  const todayIst = getTodayIstDate();
  const visibleAlerts = (alertsState?.alerts || []).filter((a) => {
    if (dayFilter === 'today') {
      const d = a.sessionDate || toAlertIstDate(a.time);
      if (d !== todayIst) return false;
    }
    if (filterSide === 'ALL') return true;
    if (filterSide === 'OPTIONS') {
      return a.category === 'OPTION_SIGNAL' || a.category === 'OPTION_OI' || a.instrumentType === 'INDEX_OPT' || a.instrumentType === 'STOCK_OPT';
    }
    if (filterSide === 'ZONES') {
      return a.category === 'DS_ZONE';
    }
    return a.side === filterSide;
  });

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-[#141a26] leading-none">
            LIVE <span className="text-[#1b8a4b]">ALERTS</span> &amp; POST-MARKET
          </h1>
          <p className="mt-1.5 text-xs text-[#6b7385]">
            Index &amp; Stock Option BUY/SELL scanner, equity surge alerts, and 1-Lot Post-Market Audit (Telegram pushes &amp; settings in <strong>Settings</strong>)
          </p>
        </div>

        <div className="flex max-w-full flex-wrap items-center gap-2">
          <div className="flex max-w-full items-center overflow-x-auto no-scrollbar rounded-md border border-[#d9dee6] bg-white p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('live')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'live' ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              <BellRing className="h-3.5 w-3.5" />
              Live Alerts
            </button>
            <button
              type="button"
              onClick={() => setViewMode('postmarket')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'postmarket' ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              <ClipboardCheck className="h-3.5 w-3.5" />
              Post-Market 1-Lot
            </button>
            <button
              type="button"
              onClick={() => setViewMode('whyloss')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'whyloss' ? 'bg-[#c93348] text-white' : 'text-[#525b6e] hover:text-[#c93348]'
              }`}
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              Why Loss
            </button>
            <button
              type="button"
              onClick={() => setViewMode('reports')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'reports' ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              <FileBarChart2 className="h-3.5 w-3.5" />
              Reports
            </button>
          </div>

          <button
            onClick={handleScanNow}
            disabled={scanning}
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`} />
            {scanning ? 'Scanning…' : 'Scan Market Now'}
          </button>
        </div>
      </div>

      {viewMode === 'postmarket' ? (
        <PostMarketAnalysisPanel
          onSelectSymbol={onSelectSymbol}
          totalAlertsCount={totalAlertsCount}
          sentAlertsCount={sentAlertsCount}
        />
      ) : viewMode === 'whyloss' ? (
        <WhyLossPanel
          alerts={alertsState?.alerts || []}
          onSelectSymbol={onSelectSymbol}
          totalAlertsCount={totalAlertsCount}
          sentAlertsCount={sentAlertsCount}
        />
      ) : viewMode === 'reports' ? (
        <ReportsPanel onSelectSymbol={onSelectSymbol} />
      ) : (
        <>
      {/* Custom Price Alert Builder & Active Rules */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="border-b border-[#eef1f5] pb-2.5">
          <h2 className="font-display text-xl font-bold text-[#141a26]">Custom Buy / Sell Price Alerts</h2>
          <p className="text-xs text-[#6b7385]">
            Watch any NSE stock or index (NIFTY, BANKNIFTY, RELIANCE, HAL) for an exact breakout buy or sell trigger
          </p>
        </div>

        <form onSubmit={handleAddRule} className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-6">
          <input
            type="text"
            value={symInput}
            onChange={(e) => setSymInput(e.target.value.toUpperCase())}
            placeholder="Symbol (e.g. HAL)"
            className="min-h-[42px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 font-mono text-xs font-semibold uppercase text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
          />

          <select
            value={side}
            onChange={(e) => {
              const s = e.target.value as AlertSide;
              setSide(s);
              setCondition(s === 'BUY' ? 'ABOVE' : 'BELOW');
            }}
            aria-label="Alert side"
            className="min-h-[42px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-xs font-semibold text-[#141a26]"
          >
            <option value="BUY">BUY Alert</option>
            <option value="SELL">SELL Alert</option>
          </select>

          <select
            value={condition}
            onChange={(e) => setCondition(e.target.value as AlertCondition)}
            aria-label="Price condition"
            className="min-h-[42px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-xs font-semibold text-[#141a26]"
          >
            <option value="ABOVE">Crosses Above (≥)</option>
            <option value="BELOW">Drops Below (≤)</option>
          </select>

          <input
            type="number"
            step="0.05"
            min="0.05"
            value={priceInput}
            onChange={(e) => setPriceInput(e.target.value)}
            placeholder="Target ₹ Price"
            className="min-h-[42px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 font-mono text-xs text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
          />

          <input
            type="text"
            value={noteInput}
            onChange={(e) => setNoteInput(e.target.value)}
            placeholder="Note (e.g. Open CE buy)"
            className="min-h-[42px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-xs text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
          />

          <button
            type="submit"
            className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-md bg-[#141a26] px-4 text-xs font-semibold text-white hover:bg-[#263042]"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Alert
          </button>
        </form>

        {formMsg && (
          <p className={`mt-2 text-xs font-semibold ${formMsg.tone === 'ok' ? 'text-[#1b8a4b]' : 'text-[#c93348]'}`}>
            {formMsg.text}
          </p>
        )}

        {/* Active Rules Table */}
        {(alertsState?.rules?.length || 0) > 0 && (
          <div className="mt-4 overflow-x-auto border-t border-[#eef1f5] pt-3">
            <table className="w-full min-w-[540px] border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#e5e9f0] text-left text-[11px] font-semibold text-[#6b7385]">
                  <th className="py-2 pr-2">Symbol</th>
                  <th className="py-2 px-2">Trigger</th>
                  <th className="py-2 px-2 text-right">Live LTP</th>
                  <th className="py-2 px-2">Note</th>
                  <th className="py-2 px-2">Status</th>
                  <th className="py-2 pl-2 text-right">Remove</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#f1f3f7]">
                {alertsState!.rules.map((r) => {
                  const live = liveLtpMap.get(r.sym);
                  return (
                    <tr key={r.id} className="hover:bg-[#f7f9fc]">
                      <td className="py-2.5 pr-2">
                        <button
                          onClick={() => onSelectSymbol(r.sym, '5m')}
                          className="font-bold text-[#141a26] hover:text-[#2563eb]"
                        >
                          {r.sym}
                        </button>
                      </td>
                      <td className="py-2.5 px-2 font-mono tabular-nums">
                        <strong className={r.side === 'BUY' ? 'text-[#1b8a4b]' : 'text-[#c93348]'}>{r.side}</strong>{' '}
                        {r.condition === 'ABOVE' ? '≥' : '≤'} {fmtInr(r.targetPrice)}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-[#141a26]">
                        {live ? fmtInr(live) : '—'}
                      </td>
                      <td className="py-2.5 px-2 text-[#525b6e]">{r.note || '—'}</td>
                      <td className="py-2.5 px-2 font-mono text-[11px]">
                        {r.active ? (
                          <span className="font-semibold text-[#2563eb]">Watching</span>
                        ) : (
                          <span className="font-semibold text-[#1b8a4b]">
                            Triggered {r.triggeredAt ? fmtAgo(r.triggeredAt) : ''}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 pl-2 text-right">
                        <button
                          onClick={() => handleDeleteRule(r.id)}
                          aria-label={`Delete alert for ${r.sym}`}
                          className="inline-flex h-8 w-8 items-center justify-center rounded text-[#6b7385] hover:bg-[#fdecef] hover:text-[#c93348]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Live Triggered Alert Feed */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] pb-3">
          <div>
            <h2 className="font-display text-xl font-bold text-[#141a26]">Triggered Alert Feed</h2>
            <p className="text-xs text-[#6b7385]">
              {visibleAlerts.length} saved alert{visibleAlerts.length === 1 ? '' : 's'} ({dayFilter === 'today' ? 'Today' : 'All Days'}) · Auto-scans every 10s during market hours; tap any row for its chart
            </p>
          </div>
          <div className="flex max-w-full flex-wrap items-center gap-2">
            <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
              {([
                { key: 'today', label: 'Today' },
                { key: 'all', label: 'All Days' },
              ] as const).map((d) => (
                <button
                  key={d.key}
                  onClick={() => setDayFilter(d.key)}
                  className={`min-h-[34px] rounded px-2.5 text-xs font-semibold whitespace-nowrap shrink-0 ${
                    dayFilter === d.key ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                  }`}
                >
                  {d.label}
                </button>
              ))}
            </div>

            <div className="flex max-w-full items-center overflow-x-auto no-scrollbar rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
              {(['ALL', 'BUY', 'SELL', 'OPTIONS', 'ZONES'] as const).map((f) => (
                <button
                  key={f}
                  onClick={() => setFilterSide(f)}
                  className={`min-h-[34px] rounded px-2.5 text-xs font-semibold whitespace-nowrap shrink-0 ${
                    filterSide === f ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>
          </div>
        </div>

        {visibleAlerts.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-center">
            <BellRing className="h-6 w-6 text-[#8a93a6]" />
            <p className="mt-2 text-xs font-semibold text-[#141a26]">
              {dayFilter === 'today' ? 'No alerts saved for today yet' : 'No alerts saved yet'}
            </p>
            <p className="mt-1 max-w-md text-xs text-[#6b7385]">
              During market hours, signals are scanned automatically every 10 seconds and saved here for the day — no manual rescanning needed.
              {dayFilter === 'today' && totalAlertsCount > 0 ? (
                <>
                  {' '}
                  <strong>{totalAlertsCount}</strong> saved alert{totalAlertsCount === 1 ? ' is' : 's are'} available from earlier sessions.
                </>
              ) : null}
            </p>
            {dayFilter === 'today' && totalAlertsCount > 0 && (
              <button
                type="button"
                onClick={() => setDayFilter('all')}
                className="mt-3 inline-flex min-h-[36px] items-center rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#141a26] hover:border-[#141a26]"
              >
                Show All Days ({totalAlertsCount})
              </button>
            )}
          </div>
        ) : (
          <div className="mt-2 divide-y divide-[#f1f3f7]">
            {visibleAlerts.map((a) => (
              <button
                key={a.id}
                onClick={() => onSelectSymbol(a.sym, a.category === 'DS_ZONE' || a.category === 'SWING_VCP' ? '1d' : '5m')}
                className="flex w-full flex-wrap items-center justify-between gap-3 py-3 text-left transition-colors hover:bg-[#f4f7fc]"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                    <span className={`font-mono font-bold ${a.side === 'BUY' ? 'text-[#1b8a4b]' : 'text-[#c93348]'}`}>
                      {a.side}
                    </span>
                    <span className="font-bold text-[#141a26]">{a.contractLabel || a.sym}</span>
                    {a.category === 'DS_ZONE' && (
                      <span className="font-mono text-[10.5px] font-semibold text-[#1d4ed8]">
                        · D&amp;S Zone
                      </span>
                    )}
                    {(a.instrumentType === 'INDEX_OPT' || a.instrumentType === 'STOCK_OPT') && (
                      <span className="font-mono text-[10.5px] font-semibold text-[#525b6e]">
                        · {a.instrumentType === 'INDEX_OPT' ? 'Index Opt' : 'Stock Opt'}
                      </span>
                    )}
                    {a.lotSize && (
                      <span className="font-mono text-[10.5px] text-[#525b6e]">· 1 Lot = {a.lotSize}</span>
                    )}
                    <span className="text-[#6b7385]">· {a.sector}</span>
                    <span className="text-[#6b7385]">· {fmtAgo(a.time)}</span>
                    {a.telegramSent && <span className="text-[#2563eb] font-medium">· Sent to Telegram</span>}
                    {a.savedOutcome && (
                      <span
                        className={`font-mono text-[10.5px] font-semibold tabular-nums ${
                          a.savedOutcome.t2HitTime || a.savedOutcome.t1HitTime
                            ? 'text-[#17603a]'
                            : a.savedOutcome.slHitTime
                              ? 'text-[#b42336]'
                              : 'text-[#525b6e]'
                        }`}
                      >
                        ·{' '}
                        {a.savedOutcome.t2HitTime
                          ? `T2 Hit · ${a.savedOutcome.t2HitTime}`
                          : a.savedOutcome.t1HitTime
                            ? `T1 Hit · ${a.savedOutcome.t1HitTime}`
                            : a.savedOutcome.slHitTime
                              ? `SL Hit · ${a.savedOutcome.slHitTime}`
                              : a.savedOutcome.finalized
                                ? a.savedOutcome.outcomeLabel
                                : 'Open'}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-xs font-semibold text-[#141a26]">{a.title}</div>
                  <div className="mt-0.5 text-[11px] text-[#6b7385]">{a.detail}</div>
                </div>

                <div className="text-right font-mono tabular-nums">
                  <div className="text-xs font-bold text-[#141a26]">{fmtInr(a.ltp)}</div>
                  <div className={`text-xs font-bold ${moveTone(a.pct)}`}>{fmtPct(a.pct)}</div>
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
