import { useCallback, useEffect, useMemo, useState } from 'react';
import { Calculator, Layers, LineChart, RefreshCw, TrendingDown, TrendingUp } from 'lucide-react';
import type { OptionSignalItem, OptionSignalsResponse } from '../types/market';
import { fmtAgo, fmtInr, fmtPct, moveTone } from '../utils/format';

interface OptionSignalsPanelProps {
  onSelectSymbol: (sym: string, tf?: string) => void;
  onOpenChain: (sym: string) => void;
  onCalcOption: (sig: OptionSignalItem) => void;
}

export function OptionSignalsPanel({
  onSelectSymbol,
  onOpenChain,
  onCalcOption,
}: OptionSignalsPanelProps) {
  const [data, setData] = useState<OptionSignalsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [segmentFilter, setSegmentFilter] = useState<'ALL' | 'INDEX' | 'STOCK'>('ALL');
  const [actionFilter, setActionFilter] = useState<'ALL' | 'BUY' | 'SELL'>('ALL');
  const [typeFilter, setTypeFilter] = useState<'ALL' | 'CE' | 'PE'>('ALL');

  const loadSignals = useCallback(async (force = false, silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/options/signals${force ? '?refresh=1' : ''}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      setData(json as OptionSignalsResponse);
    } catch (err: any) {
      setError(err?.message || 'Failed to load option suggestions.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSignals(false, false);
    const id = window.setInterval(() => loadSignals(false, true), 15000);
    return () => window.clearInterval(id);
  }, [loadSignals]);

  const filtered = useMemo(() => {
    if (!data) return [];
    return data.signals.filter((s) => {
      if (segmentFilter !== 'ALL' && s.segment !== segmentFilter) return false;
      if (actionFilter !== 'ALL' && s.action !== actionFilter) return false;
      if (typeFilter !== 'ALL' && s.optionType !== typeFilter) return false;
      return true;
    });
  }, [data, segmentFilter, actionFilter, typeFilter]);

  return (
    <div className="space-y-4">
      {/* Summary & Filters Card */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div>
            <h2 className="font-display text-xl font-bold text-[#141a26]">
              INDEX &amp; STOCK OPTION <span className="text-[#1b8a4b]">BUY / SELL</span> SUGGESTIONS
            </h2>
            <p className="mt-0.5 text-xs text-[#6b7385]">
              {data
                ? `${data.counts.index} Index Option & ${data.counts.stock} Stock Option setups · 1-Lot Entry, SL & Targets · Updated ${fmtAgo(data.updatedAt)}`
                : 'Scanning live NSE indices and top F&O movers for liquid CE / PE setups…'}
            </p>
          </div>

          <button
            onClick={() => loadSignals(true, false)}
            disabled={loading}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-[#141a26] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60 whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            {loading ? 'Scanning…' : 'Refresh Ideas'}
          </button>
        </div>

        {/* Filter Controls */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#eef1f5] pt-3">
          <div className="flex flex-wrap items-center gap-2">
            {/* Segment */}
            <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
              {([
                ['ALL', `All (${data?.counts.total ?? 0})`],
                ['INDEX', `Index (${data?.counts.index ?? 0})`],
                ['STOCK', `Stock (${data?.counts.stock ?? 0})`],
              ] as const).map(([val, label]) => (
                <button
                  key={val}
                  onClick={() => setSegmentFilter(val)}
                  className={`min-h-[34px] rounded px-2.5 text-xs font-semibold transition-colors ${
                    segmentFilter === val ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {/* Action */}
            <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
              {(['ALL', 'BUY', 'SELL'] as const).map((val) => (
                <button
                  key={val}
                  onClick={() => setActionFilter(val)}
                  className={`min-h-[34px] rounded px-2.5 font-mono text-xs font-semibold transition-colors ${
                    actionFilter === val ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                  }`}
                >
                  {val}
                </button>
              ))}
            </div>

            {/* Option Type */}
            <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
              {(['ALL', 'CE', 'PE'] as const).map((val) => (
                <button
                  key={val}
                  onClick={() => setTypeFilter(val)}
                  className={`min-h-[34px] rounded px-2.5 font-mono text-xs font-semibold transition-colors ${
                    typeFilter === val ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                  }`}
                >
                  {val}
                </button>
              ))}
            </div>
          </div>

          {data && !data.liveChainActive && (
            <span className="text-[11px] text-[#6b7385]">
              Estimated ATM premiums (add Upstox token for live exchange LTP &amp; Greeks)
            </span>
          )}
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-[#f5c2c7] bg-[#fdf2f4] p-4 text-xs text-[#9b1c2c]">
          <strong className="font-semibold">Option Scanner Error:</strong> {error}
        </div>
      )}

      {loading && !data && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-44 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
          ))}
        </div>
      )}

      {data && filtered.length === 0 && (
        <div className="rounded-lg border border-[#d9dee6] bg-white p-8 text-center text-xs text-[#6b7385]">
          No option suggestions match your current filter. Try switching to <strong>All</strong>.
        </div>
      )}

      {/* Suggestion Cards Grid */}
      {filtered.length > 0 && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {filtered.map((sig) => {
            const isBuy = sig.action === 'BUY';
            const isCe = sig.optionType === 'CE';
            return (
              <div
                key={sig.id}
                className="flex flex-col justify-between rounded-lg border border-[#d9dee6] bg-white p-4 transition-colors hover:border-[#b8c2d1]"
              >
                <div>
                  {/* Card Top Row */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-mono text-[11px] font-bold ${
                            isBuy
                              ? 'bg-[#e8f6ee] text-[#17603a]'
                              : 'bg-[#fdecef] text-[#b42336]'
                          }`}
                        >
                          {isBuy ? <TrendingUp className="h-3 w-3" /> : <TrendingDown className="h-3 w-3" />}
                          {sig.action} {sig.optionType}
                        </span>
                        <span className="font-mono text-sm font-bold text-[#141a26]">
                          {sig.contractLabel}
                        </span>
                        <span className="rounded border border-[#e5e9f0] bg-[#f8f9fb] px-1.5 py-0.5 text-[10px] font-semibold text-[#525b6e]">
                          {sig.segment === 'INDEX' ? 'INDEX OPT' : 'STOCK OPT'}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[#6b7385]">
                        <span>
                          Spot <strong className="font-mono text-[#141a26]">{fmtInr(sig.spot)}</strong>{' '}
                          <span className={`font-mono font-semibold ${moveTone(sig.spotPct)}`}>
                            ({fmtPct(sig.spotPct)})
                          </span>
                        </span>
                        <span>· Exp {sig.expiry}</span>
                        <span>· 1 Lot = <strong className="font-mono text-[#141a26]">{sig.lotSize}</strong></span>
                      </div>
                    </div>

                    <div className="shrink-0 text-right">
                      <span
                        className={`inline-block rounded px-2 py-0.5 font-mono text-[10px] font-bold ${
                          sig.conviction === 'HIGH'
                            ? 'bg-[#141a26] text-white'
                            : 'bg-[#eef1f5] text-[#525b6e]'
                        }`}
                      >
                        {sig.conviction}
                      </span>
                      <div className="mt-1 font-mono text-[10px] text-[#6b7385]">
                        {sig.priceSource === 'upstox_live' ? 'Live Chain' : 'Est. Premium'}
                      </div>
                    </div>
                  </div>

                  {/* Entry / SL / T1 / T2 Levels */}
                  <div className="mt-3 grid grid-cols-4 gap-2 rounded-md border border-[#eef1f5] bg-[#f8f9fb] p-2.5 font-mono tabular-nums">
                    <div>
                      <div className="text-[10px] font-sans font-semibold text-[#6b7385]">Entry</div>
                      <div className="text-xs font-bold text-[#141a26]">₹{sig.entryPrice.toFixed(1)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans font-semibold text-[#c93348]">Stop Loss</div>
                      <div className="text-xs font-bold text-[#c93348]">₹{sig.stopLoss.toFixed(1)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans font-semibold text-[#1b8a4b]">Target 1</div>
                      <div className="text-xs font-bold text-[#1b8a4b]">₹{sig.target1.toFixed(1)}</div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans font-semibold text-[#1b8a4b]">Target 2</div>
                      <div className="text-xs font-bold text-[#1b8a4b]">₹{sig.target2.toFixed(1)}</div>
                    </div>
                  </div>

                  {/* 1-Lot Economics */}
                  <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                    <span className="text-[#525b6e]">
                      1-Lot {isBuy ? 'Cost' : 'Margin'}:{' '}
                      <strong className="text-[#141a26]">₹{sig.oneLotCapital.toLocaleString('en-IN')}</strong>
                    </span>
                    <span className="text-[#c93348]">
                      Risk: <strong>-₹{sig.oneLotMaxRisk.toLocaleString('en-IN')}</strong>
                    </span>
                    <span className="text-[#1b8a4b]">
                      T1: <strong>+₹{sig.oneLotTarget1Profit.toLocaleString('en-IN')}</strong>
                    </span>
                    <span className="text-[#525b6e]">R:R {sig.riskReward}</span>
                  </div>

                  {/* Rationale */}
                  <p className="mt-2 text-[11.5px] leading-relaxed text-[#525b6e]">
                    <span className={`font-semibold ${isCe ? 'text-[#1b8a4b]' : 'text-[#c93348]'}`}>
                      {sig.buildup !== 'Neutral' ? `${sig.buildup} · ` : ''}
                    </span>
                    {sig.rationale}
                    {sig.delta != null ? ` · Δ ${sig.delta.toFixed(2)}` : ''}
                    {sig.iv != null ? ` · IV ${sig.iv.toFixed(1)}%` : ''}
                  </p>
                </div>

                {/* Actions */}
                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[#f1f3f7] pt-2.5">
                  <button
                    type="button"
                    onClick={() => onSelectSymbol(sig.sym, '5m')}
                    className="inline-flex min-h-[34px] items-center gap-1 rounded border border-[#d9dee6] bg-white px-2.5 text-[11px] font-semibold text-[#141a26] hover:border-[#2563eb] hover:text-[#2563eb]"
                  >
                    <LineChart className="h-3.5 w-3.5" />
                    Chart
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenChain(sig.sym)}
                    className="inline-flex min-h-[34px] items-center gap-1 rounded border border-[#d9dee6] bg-white px-2.5 text-[11px] font-semibold text-[#141a26] hover:border-[#141a26]"
                  >
                    <Layers className="h-3.5 w-3.5" />
                    Option Chain
                  </button>
                  <button
                    type="button"
                    onClick={() => onCalcOption(sig)}
                    className="inline-flex min-h-[34px] items-center gap-1 rounded border border-[#2563eb] bg-[#eff5ff] px-2.5 text-[11px] font-semibold text-[#1d4ed8] hover:bg-[#dbeafe]"
                  >
                    <Calculator className="h-3.5 w-3.5" />
                    Calc 1 Lot
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
