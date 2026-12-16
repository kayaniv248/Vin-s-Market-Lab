import { useCallback, useEffect, useMemo, useState } from 'react';
import { Flame, RefreshCw } from 'lucide-react';
import type { OrbScanResponse } from '../types/market';
import { fmtAgo, fmtInr, fmtPct, moveTone } from '../utils/format';

interface OrbBreakoutPanelProps {
  onSelectSymbol: (sym: string, tf?: string) => void;
}

type OrbFilter = 'ALL' | 'ORB_UP' | 'ORB_DOWN' | 'VWAP' | 'VOL';

export function OrbBreakoutPanel({ onSelectSymbol }: OrbBreakoutPanelProps) {
  const [data, setData] = useState<OrbScanResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<OrbFilter>('ALL');
  const [highVolOnly, setHighVolOnly] = useState(false);

  const loadScan = useCallback(async (force = false, silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const res = await fetch(force ? '/api/scanner/orb?refresh=1' : '/api/scanner/orb');
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      setData(json as OrbScanResponse);
    } catch (err: any) {
      setError(err?.message || 'Failed to load ORB scanner');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadScan(false, false);
    const id = window.setInterval(() => loadScan(false, true), 45000);
    return () => window.clearInterval(id);
  }, [loadScan]);

  const filteredSignals = useMemo(() => {
    if (!data) return [];
    return data.signals.filter((s) => {
      if (highVolOnly && !s.highConviction) return false;
      if (filter === 'ORB_UP') return s.signal === 'ORB_UP';
      if (filter === 'ORB_DOWN') return s.signal === 'ORB_DOWN';
      if (filter === 'VWAP') return s.signal === 'VWAP_UP' || s.signal === 'VWAP_DOWN' || s.vwapCross !== null;
      if (filter === 'VOL') return s.volSpike >= 1.8;
      return true;
    });
  }, [data, filter, highVolOnly]);

  return (
    <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#eef1f5] pb-3">
        <div>
          <div className="flex items-center gap-2">
            <Flame className="h-4 w-4 text-[#1b8a4b]" />
            <h2 className="font-display text-lg font-bold tracking-tight text-[#141a26]">
              15m ORB, VWAP &amp; Volume Spike Radar
            </h2>
          </div>
          <p className="mt-0.5 text-xs text-[#6b7385]">
            Breaks above/below 09:15–09:30 IST range with VWAP alignment &amp; intraday volume surge · Tap any stock for 5m chart
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => setHighVolOnly((v) => !v)}
            className={`min-h-[36px] rounded-md border px-2.5 text-xs font-semibold whitespace-nowrap ${
              highVolOnly
                ? 'border-[#141a26] bg-[#141a26] text-white'
                : 'border-[#d9dee6] bg-[#f8f9fb] text-[#525b6e] hover:text-[#141a26]'
            }`}
          >
            {highVolOnly ? 'High Conviction Only' : 'All Confirmed'}
          </button>

          <button
            onClick={() => loadScan(true, false)}
            disabled={loading}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#141a26] hover:bg-[#f6f8fa] disabled:opacity-60 whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            {loading ? 'Scanning…' : 'Rescan'}
          </button>
        </div>
      </div>

      {/* Filter Bar + Stats */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1 overflow-x-auto rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
          {([
            ['ALL', `All (${data?.signals.length ?? 0})`],
            ['ORB_UP', `ORB Buy (${data?.counts.orbUp ?? 0})`],
            ['ORB_DOWN', `ORB Sell (${data?.counts.orbDown ?? 0})`],
            ['VWAP', `VWAP Cross (${data?.counts.vwapCross ?? 0})`],
            ['VOL', `Vol 1.8x+ (${data?.counts.volSpike ?? 0})`],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              onClick={() => setFilter(key)}
              className={`min-h-[34px] rounded px-2.5 text-xs font-semibold whitespace-nowrap ${
                filter === key ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {data && (
          <span className="font-mono text-[11px] text-[#6b7385]">
            Scanned {data.scannedCount} active F&amp;O leaders · {fmtAgo(data.updatedAt)}
          </span>
        )}
      </div>

      {error && (
        <p className="mt-3 text-xs text-[#c93348]">Scanner error: {error}</p>
      )}

      {loading && !data && (
        <div className="mt-3 space-y-2">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-11 animate-pulse rounded bg-[#f4f6f9]" />
          ))}
        </div>
      )}

      {data && !loading && filteredSignals.length === 0 && (
        <div className="py-8 text-center text-xs text-[#6b7385]">
          No stocks match this filter right now. Try switching to <strong>All Confirmed</strong> or click <strong>Rescan</strong>.
        </div>
      )}

      {filteredSignals.length > 0 && (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[620px] border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#e5e9f0] text-left text-[11px] font-semibold text-[#6b7385]">
                <th className="py-2 pr-2">Stock &amp; Signal</th>
                <th className="py-2 px-2 text-right">LTP / Day %</th>
                <th className="py-2 px-2 text-right">15m ORB Level</th>
                <th className="py-2 px-2 text-right">VWAP</th>
                <th className="py-2 pl-2 text-right">Vol Spike</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#f1f3f7]">
              {filteredSignals.slice(0, 14).map((sig) => (
                <tr
                  key={`${sig.sym}-${sig.signal}`}
                  onClick={() => onSelectSymbol(sig.sym, '5m')}
                  className="cursor-pointer transition-colors hover:bg-[#f4f7fc]"
                >
                  <td className="py-2.5 pr-2">
                    <div className="flex items-center gap-2">
                      <span
                        className={`font-mono text-[11px] font-bold ${
                          sig.side === 'BUY' ? 'text-[#1b8a4b]' : 'text-[#c93348]'
                        }`}
                      >
                        {sig.side}
                      </span>
                      <span className="font-bold text-[#141a26]">{sig.sym}</span>
                      <span className="text-[11px] text-[#6b7385]">{sig.sector}</span>
                    </div>
                    <div className="mt-0.5 text-[11px] font-medium text-[#374151]">
                      {sig.signalLabel}
                      {sig.highConviction && (
                        <span className="ml-1.5 font-mono text-[10px] font-bold text-[#2563eb]">· HIGH CONVICTION</span>
                      )}
                    </div>
                  </td>

                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                    <div className="font-bold text-[#141a26]">{fmtInr(sig.ltp)}</div>
                    <div className={`text-[11px] font-bold ${moveTone(sig.pct)}`}>{fmtPct(sig.pct)}</div>
                  </td>

                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                    <div className="font-semibold text-[#141a26]">
                      {sig.side === 'BUY' ? `H ${fmtInr(sig.orbHigh)}` : `L ${fmtInr(sig.orbLow)}`}
                    </div>
                    <div className={`text-[10.5px] ${sig.orbBreakPct >= 0 ? 'text-[#1b8a4b]' : 'text-[#c93348]'}`}>
                      {sig.orbBreakPct >= 0 ? '+' : ''}
                      {sig.orbBreakPct.toFixed(2)}% vs ORB
                    </div>
                  </td>

                  <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                    <div className="font-semibold text-[#141a26]">{fmtInr(sig.vwap)}</div>
                    <div className={`text-[10.5px] ${sig.vwapDistPct >= 0 ? 'text-[#1b8a4b]' : 'text-[#c93348]'}`}>
                      {sig.vwapDistPct >= 0 ? '+' : ''}
                      {sig.vwapDistPct.toFixed(2)}%
                    </div>
                  </td>

                  <td className="py-2.5 pl-2 text-right font-mono tabular-nums">
                    <span
                      className={`font-bold ${
                        sig.volSpike >= 2.2
                          ? 'text-[#1b8a4b]'
                          : sig.volSpike >= 1.8
                            ? 'text-[#2563eb]'
                            : 'text-[#525b6e]'
                      }`}
                    >
                      {sig.volSpike.toFixed(1)}x
                    </span>
                    <div className="text-[10px] text-[#6b7385]">vs 5m median</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
