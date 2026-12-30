import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ColorType,
  createChart,
  LineSeries,
  LineStyle,
  type IChartApi,
  type UTCTimestamp,
} from 'lightweight-charts';
import { Activity, TrendingDown, TrendingUp } from 'lucide-react';
import type {
  OptionBuildup,
  OptionStraddlePulseResponse,
  StraddlePoint,
  StraddleRegime,
  StrikeOiPulseRow,
} from '../types/market';
import { authFetch } from '../utils/auth';
import { fmtAgo, fmtInr } from '../utils/format';

interface OptionStraddlePanelProps {
  sym: string;
  expiry: string;
  refreshSignal: number;
  onSyncExpiries?: (expiries: string[], activeExpiry: string) => void;
}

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

function fmtIstTime(unixSec: number): string {
  return new Date(unixSec * 1000).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Kolkata',
  });
}

function fmtWindowLabel(sec: number | null): string {
  if (sec == null) return 'Live Window';
  if (sec < 60) return `${sec}s Pulse`;
  return `${Math.max(1, Math.round(sec / 60))}m Pulse`;
}

function regimeTone(verdict: StraddleRegime): string {
  if (verdict === 'THETA_DECAY') return 'text-[#1b8a4b]';
  if (verdict === 'SHORT_COVERING') return 'text-[#c93348]';
  if (verdict === 'BREAKOUT_RISK') return 'text-[#d97706]';
  return 'text-[#2563eb]';
}

function buildupTone(b: OptionBuildup): string {
  if (b === 'Long Buildup') return 'text-[#1b8a4b]';
  if (b === 'Short Covering') return 'text-[#2563eb]';
  if (b === 'Short Buildup') return 'text-[#c93348]';
  if (b === 'Long Unwinding') return 'text-[#d97706]';
  return 'text-[#8a93a6]';
}

function writerBiasDisplay(bias: StrikeOiPulseRow['writerBias']): { label: string; cls: string } {
  if (bias === 'BOTH_WRITING') return { label: 'Both Writing', cls: 'text-[#1b8a4b]' };
  if (bias === 'PUT_HEAVY') return { label: 'Put Writing', cls: 'text-[#1b8a4b]' };
  if (bias === 'CALL_HEAVY') return { label: 'Call Writing', cls: 'text-[#c93348]' };
  if (bias === 'UNWINDING') return { label: 'OI Unwinding', cls: 'text-[#d97706]' };
  return { label: 'Balanced', cls: 'text-[#6b7385]' };
}

export function OptionStraddlePanel({
  sym,
  expiry,
  refreshSignal,
  onSyncExpiries,
}: OptionStraddlePanelProps) {
  const [data, setData] = useState<OptionStraddlePulseResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [hoverPoint, setHoverPoint] = useState<StraddlePoint | null>(null);

  const chartHostRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const onSyncExpiriesRef = useRef(onSyncExpiries);
  onSyncExpiriesRef.current = onSyncExpiries;

  const loadStraddle = useCallback(
    async (targetSym: string, targetExpiry?: string, silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams({ sym: targetSym });
        if (targetExpiry) qs.set('expiry', targetExpiry);
        const res = await authFetch(`/api/options/straddle?${qs.toString()}`);
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json?.error || `HTTP ${res.status}`);
        }
        const payload = json as OptionStraddlePulseResponse;
        setData(payload);
        if (payload.expiries?.length && onSyncExpiriesRef.current) {
          onSyncExpiriesRef.current(payload.expiries, payload.expiry);
        }
      } catch (err: any) {
        setError(err?.message || 'Could not load ATM Straddle data.');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    setHoverPoint(null);
    loadStraddle(sym, expiry || undefined, false);
  }, [sym, expiry, refreshSignal, loadStraddle]);

  // Auto-refresh every 6s to keep live Straddle Decay & recent ΔOI pulsing
  useEffect(() => {
    const id = window.setInterval(() => {
      loadStraddle(sym, expiry || undefined, true);
    }, 6000);
    return () => window.clearInterval(id);
  }, [sym, expiry, loadStraddle]);

  // Render Dual Line Chart (Straddle LTP vs. Straddle VWAP)
  useEffect(() => {
    const host = chartHostRef.current;
    if (!host || !data || data.series.length < 2) {
      if (chartRef.current) {
        chartRef.current.remove();
        chartRef.current = null;
      }
      return;
    }

    if (chartRef.current) {
      chartRef.current.remove();
      chartRef.current = null;
    }

    const pointByTime = new Map<number, StraddlePoint>();
    for (const p of data.series) {
      pointByTime.set(p.time, p);
    }

    const chart = createChart(host, {
      width: host.clientWidth,
      height: host.clientHeight || 290,
      layout: {
        background: { type: ColorType.Solid, color: '#ffffff' },
        textColor: '#525b6e',
        fontFamily: '"JetBrains Mono", monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: '#f1f3f7' },
        horzLines: { color: '#f1f3f7' },
      },
      rightPriceScale: {
        borderColor: '#e5e9f0',
        autoScale: true,
      },
      handleScroll: {
        vertTouchDrag: false,
        horzTouchDrag: true,
        mouseWheel: true,
        pressedMouseMove: true,
      },
      handleScale: {
        axisPressedMouseMove: {
          time: true,
          price: false,
        },
        mouseWheel: true,
        pinch: true,
      },
      timeScale: {
        borderColor: '#e5e9f0',
        timeVisible: true,
        secondsVisible: false,
        tickMarkFormatter: (time: number) => fmtIstTime(Number(time)),
      },
      localization: {
        timeFormatter: (time: number) => `${fmtIstTime(Number(time))} IST`,
        priceFormatter: (price: number) => `₹${price.toFixed(1)}`,
      },
      crosshair: {
        vertLine: { color: '#94a3b8', width: 1, style: LineStyle.Dashed },
        horzLine: { color: '#94a3b8', width: 1, style: LineStyle.Dashed },
      },
    });
    chartRef.current = chart;

    const straddleColor =
      data.vwapDiffPts != null && data.vwapDiffPts < 0 ? '#1b8a4b' : '#c93348';

    const straddleSeries = chart.addSeries(LineSeries, {
      color: straddleColor,
      lineWidth: 2,
      priceLineVisible: true,
      lastValueVisible: true,
      title: 'Straddle',
    });
    straddleSeries.setData(
      data.series.map((p) => ({
        time: p.time as UTCTimestamp,
        value: p.straddle,
      }))
    );

    const vwapSeries = chart.addSeries(LineSeries, {
      color: '#2563eb',
      lineWidth: 2,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: true,
      title: 'VWAP',
    });
    vwapSeries.setData(
      data.series.map((p) => ({
        time: p.time as UTCTimestamp,
        value: p.vwap,
      }))
    );

    if (data.straddleOpen != null) {
      straddleSeries.createPriceLine({
        price: data.straddleOpen,
        color: '#8a93a6',
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: 'Open',
      });
    }

    chart.timeScale().fitContent();

    chart.subscribeCrosshairMove((param) => {
      if (!param.time) {
        setHoverPoint(null);
        return;
      }
      const pt = pointByTime.get(Number(param.time));
      setHoverPoint(pt || null);
    });

    const ro = new ResizeObserver(() => {
      if (!chartRef.current || !chartHostRef.current) return;
      const w = chartHostRef.current.clientWidth;
      if (w <= 0) return;
      chartRef.current.applyOptions({
        width: w,
        height: chartHostRef.current.clientHeight || 290,
      });
    });
    ro.observe(host);

    return () => {
      ro.disconnect();
      if (chartRef.current) {
        chartRef.current.remove();
        chartRef.current = null;
      }
    };
  }, [data]);

  if (error) {
    return (
      <div className="rounded-lg border border-[#f5c2c7] bg-[#fdf2f4] p-4 text-xs text-[#9b1c2c]">
        <strong className="font-semibold">ATM Straddle Pulse Unavailable:</strong> {error}
      </div>
    );
  }

  if (loading && !data) {
    return (
      <div className="space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-28 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
          ))}
        </div>
        <div className="h-72 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
      </div>
    );
  }

  if (!data) return null;

  const activePoint = hoverPoint || (data.series.length ? data.series[data.series.length - 1] : null);
  const spreadVsVwap =
    activePoint ? Math.round((activePoint.straddle - activePoint.vwap) * 100) / 100 : data.vwapDiffPts;

  const maxStrikeDeltaMag = Math.max(
    1,
    ...data.nearStrikes.map((r) => Math.max(Math.abs(r.callOiChg), Math.abs(r.putOiChg)))
  );

  return (
    <div className="space-y-4">
      {/* Top 4 KPI Summary Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {/* 1. ATM Combined Straddle */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
          <div className="flex items-center justify-between text-[11px] font-semibold text-[#6b7385]">
            <span>ATM {fmtStrike(data.atmStrike)} STRADDLE</span>
            <span className="font-mono text-[10.5px]">
              Spot {fmtInr(data.spot)} · {fmtAgo(data.updatedAt)}
            </span>
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-bold tabular-nums text-[#141a26]">
              ₹{data.currentStraddle.toFixed(1)}
            </span>
            {data.decayFromClosePct != null && (
              <span
                className={`inline-flex items-center gap-0.5 font-mono text-xs font-bold tabular-nums ${
                  data.decayFromClosePct <= 0 ? 'text-[#1b8a4b]' : 'text-[#c93348]'
                }`}
              >
                {data.decayFromClosePct <= 0 ? (
                  <TrendingDown className="h-3.5 w-3.5" />
                ) : (
                  <TrendingUp className="h-3.5 w-3.5" />
                )}
                {data.straddleChgPts != null && data.straddleChgPts >= 0 ? '+' : ''}
                {data.straddleChgPts?.toFixed(1)} ({data.decayFromClosePct >= 0 ? '+' : ''}
                {data.decayFromClosePct.toFixed(1)}%)
              </span>
            )}
          </div>
          <div className="mt-1.5 flex items-center justify-between font-mono text-[11px] text-[#525b6e] tabular-nums">
            <span>CE ₹{data.callLtp.toFixed(1)} + PE ₹{data.putLtp.toFixed(1)}</span>
            {data.decayFromOpenPct != null && (
              <span className={data.decayFromOpenPct <= 0 ? 'text-[#1b8a4b]' : 'text-[#c93348]'}>
                Open {data.decayFromOpenPct >= 0 ? '+' : ''}{data.decayFromOpenPct.toFixed(1)}%
              </span>
            )}
          </div>
        </div>

        {/* 2. Straddle vs Intraday VWAP */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
          <div className="flex items-center justify-between text-[11px] font-semibold text-[#6b7385]">
            <span>STRADDLE VS. VWAP</span>
            <span className="font-mono text-[10.5px]">{data.expiry}</span>
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-bold tabular-nums text-[#2563eb]">
              {data.straddleVwap != null ? `₹${data.straddleVwap.toFixed(1)}` : '—'}
            </span>
            {data.vwapDiffPts != null && data.vwapDiffPct != null && (
              <span
                className={`font-mono text-xs font-bold tabular-nums ${
                  data.vwapDiffPts <= 0 ? 'text-[#1b8a4b]' : 'text-[#c93348]'
                }`}
              >
                {data.vwapDiffPts <= 0 ? 'Below' : 'Above'} ({data.vwapDiffPts >= 0 ? '+' : ''}
                {data.vwapDiffPts.toFixed(1)} · {data.vwapDiffPct >= 0 ? '+' : ''}
                {data.vwapDiffPct.toFixed(1)}%)
              </span>
            )}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[#525b6e] tabular-nums">
            {data.straddleHigh != null && data.straddleLow != null
              ? `Day High ₹${data.straddleHigh.toFixed(1)} · Low ₹${data.straddleLow.toFixed(1)}`
              : 'Waiting for intraday high/low range'}
          </div>
        </div>

        {/* 3. Writer / Breakout Regime Verdict */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
          <div className="text-[11px] font-semibold text-[#6b7385]">DECAY REGIME VERDICT</div>
          <div className={`mt-1 text-xs font-bold tracking-wide ${regimeTone(data.regimeVerdict)}`}>
            {data.regimeLabel}
          </div>
          <div className="mt-0.5 text-xs font-semibold text-[#141a26] leading-snug">
            {data.regimeHeadline}
          </div>
          <p className="mt-1 text-[10.5px] leading-snug text-[#6b7385] line-clamp-2" title={data.regimeDetail}>
            {data.regimeDetail}
          </p>
        </div>

        {/* 4. Theta Decay, IV & Implied Range */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-3.5">
          <div className="flex items-center justify-between text-[11px] font-semibold text-[#6b7385]">
            <span>1-LOT THETA &amp; IV</span>
            <span className="font-mono text-[10.5px]">Lot {data.lotSize}</span>
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-bold tabular-nums text-[#1b8a4b]">
              {data.netThetaPerDay > 0 ? `+₹${data.netThetaPerDay.toLocaleString('en-IN')}` : '—'}
            </span>
            <span className="font-mono text-[11px] text-[#6b7385] tabular-nums">
              /day ({data.netThetaPts.toFixed(1)} pts)
            </span>
          </div>
          <div className="mt-1.5 flex items-center justify-between font-mono text-[11px] text-[#525b6e] tabular-nums">
            <span>Avg IV {data.avgIv > 0 ? `${data.avgIv.toFixed(1)}%` : '—'}</span>
            <span>
              Range{' '}
              {data.expectedLow != null && data.expectedHigh != null
                ? `${Math.round(data.expectedLow).toLocaleString('en-IN')}–${Math.round(data.expectedHigh).toLocaleString('en-IN')}`
                : '—'}
            </span>
          </div>
        </div>
      </div>

      {/* Intraday Straddle vs. VWAP Chart */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
          <div>
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-[#141a26]" />
              <h2 className="font-display text-lg font-bold text-[#141a26]">
                ATM STRADDLE DECAY VS. VWAP ({data.sym} {fmtStrike(data.atmStrike)})
              </h2>
            </div>
            <p className="mt-0.5 font-mono text-[11px] text-[#6b7385]">
              {data.seriesIntervalLabel}
              {activePoint && (
                <>
                  {' · '}
                  <span className="text-[#141a26] font-semibold">
                    {fmtIstTime(activePoint.time)} IST
                  </span>
                  {' · '}Straddle ₹{activePoint.straddle.toFixed(1)} (CE ₹{activePoint.ceLtp.toFixed(1)} + PE ₹{activePoint.peLtp.toFixed(1)})
                  {' · '}VWAP ₹{activePoint.vwap.toFixed(1)}
                  {spreadVsVwap != null && (
                    <span className={spreadVsVwap <= 0 ? ' text-[#1b8a4b] font-semibold' : ' text-[#c93348] font-semibold'}>
                      {' '}({spreadVsVwap >= 0 ? '+' : ''}{spreadVsVwap.toFixed(1)})
                    </span>
                  )}
                </>
              )}
            </p>
          </div>

          <div className="flex items-center gap-4 text-[11px] font-semibold">
            <span className="flex items-center gap-1.5 text-[#141a26]">
              <span
                className={`h-0.5 w-4 ${
                  data.vwapDiffPts != null && data.vwapDiffPts < 0 ? 'bg-[#1b8a4b]' : 'bg-[#c93348]'
                }`}
              />
              ATM Straddle (CE + PE)
            </span>
            <span className="flex items-center gap-1.5 text-[#2563eb]">
              <span className="h-0.5 w-4 border-t-2 border-dashed border-[#2563eb]" />
              Straddle VWAP
            </span>
          </div>
        </div>

        {data.series.length >= 2 ? (
          <div ref={chartHostRef} className="mt-3 h-[290px] w-full" />
        ) : (
          <div className="mt-3 flex h-[220px] flex-col items-center justify-center rounded-md border border-dashed border-[#d9dee6] bg-[#f8f9fb] px-4 text-center">
            <p className="text-xs font-semibold text-[#141a26]">
              Intraday curve is collecting live ticks for {data.sym} {fmtStrike(data.atmStrike)}
            </p>
            <p className="mt-1 max-w-md text-[11px] text-[#6b7385]">
              {data.marketStatus === 'open'
                ? '1-minute option candles were unavailable for this contract; live ticks accumulate every 10 seconds while open.'
                : 'No completed intraday option candles returned for this contract yet. Live Strike ΔOI & Option Chain Greeks remain active below.'}
            </p>
          </div>
        )}
      </div>

      {/* Live ATM ±5 Strike ΔOI Pulse Table */}
      <div className="rounded-lg border border-[#d9dee6] bg-white overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] px-4 py-3">
          <div>
            <h2 className="font-display text-lg font-bold text-[#141a26]">
              ATM ±5 STRIKE LIVE ΔOI PULSE
            </h2>
            <p className="text-[11px] text-[#6b7385]">
              Session Call vs. Put OI additions plus rolling short-interval OI velocity across nearest 11 strikes
            </p>
          </div>
          <span className="font-mono text-[11px] text-[#525b6e] tabular-nums">
            {data.snapshotWindowSec != null
              ? `Velocity vs ${fmtWindowLabel(data.snapshotWindowSec)} ago`
              : 'Calibrating rolling velocity…'}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#e5e9f0] bg-[#f8f9fb] text-[10.5px] font-bold uppercase text-[#6b7385]">
                <th className="py-2 pl-4 pr-2 text-left">Strike</th>
                <th className="py-2 px-2 text-right">CE + PE</th>
                <th className="hidden py-2 px-2 text-right md:table-cell">Call OI</th>
                <th className="py-2 px-2 text-right text-[#c93348]">Call Day ΔOI</th>
                <th className="hidden py-2 px-2 text-right sm:table-cell">{fmtWindowLabel(data.snapshotWindowSec)} CE</th>
                <th className="py-2 px-2 text-right text-[#1b8a4b]">Put Day ΔOI</th>
                <th className="hidden py-2 px-2 text-right sm:table-cell">{fmtWindowLabel(data.snapshotWindowSec)} PE</th>
                <th className="hidden py-2 px-2 text-right md:table-cell">Put OI</th>
                <th className="py-2 pl-2 pr-4 text-right">Writer Pressure</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#eef1f5]">
              {data.nearStrikes.map((row) => {
                const ceBar = Math.min(100, Math.round((Math.abs(row.callOiChg) / maxStrikeDeltaMag) * 100));
                const peBar = Math.min(100, Math.round((Math.abs(row.putOiChg) / maxStrikeDeltaMag) * 100));
                const biasInfo = writerBiasDisplay(row.writerBias);

                return (
                  <tr
                    key={row.strike}
                    className={row.isAtm ? 'bg-[#eef4ff]' : 'bg-white hover:bg-[#f8f9fb]'}
                  >
                    {/* Strike */}
                    <td className="py-2.5 pl-4 pr-2 font-mono tabular-nums">
                      <div className="flex items-center gap-1.5">
                        <span className={`font-bold ${row.isAtm ? 'text-[#141a26]' : 'text-[#2b3345]'}`}>
                          {fmtStrike(row.strike)}
                        </span>
                        {row.isAtm && (
                          <span className="text-[9.5px] font-bold text-[#2563eb]">ATM</span>
                        )}
                      </div>
                      <div className="text-[10px] text-[#8a93a6]">
                        {row.distFromAtm === 0
                          ? 'Spot Center'
                          : `${row.distFromAtm > 0 ? `+${row.distFromAtm}` : row.distFromAtm} step`}
                      </div>
                    </td>

                    {/* Combined Straddle at this strike */}
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                      <div className="font-bold text-[#141a26]">₹{row.combinedPremium.toFixed(1)}</div>
                      <div className="text-[10px] text-[#6b7385]">
                        {row.callLtp.toFixed(0)} + {row.putLtp.toFixed(0)}
                      </div>
                    </td>

                    {/* Call Total OI */}
                    <td className="hidden py-2.5 px-2 text-right font-mono text-[11px] text-[#3a4252] tabular-nums md:table-cell">
                      <div>{fmtOi(row.callOi)}</div>
                      <div className={`text-[10px] font-sans font-semibold ${buildupTone(row.callBuildup)}`}>
                        {row.callBuildup === 'Neutral' ? '—' : row.callBuildup}
                      </div>
                    </td>

                    {/* Call Session ΔOI */}
                    <td
                      className={`py-2.5 px-2 text-right font-mono text-[11px] font-semibold tabular-nums ${
                        row.callOiChg > 0 ? 'text-[#c93348]' : row.callOiChg < 0 ? 'text-[#1b8a4b]' : 'text-[#8a93a6]'
                      }`}
                    >
                      {fmtSignedOi(row.callOiChg)}
                    </td>

                    {/* Call Recent Velocity ΔOI */}
                    <td
                      className={`hidden py-2.5 px-2 text-right font-mono text-[11px] tabular-nums sm:table-cell ${
                        row.callRecentOiDelta == null
                          ? 'text-[#9aa2b2]'
                          : row.callRecentOiDelta > 0
                            ? 'text-[#c93348] font-semibold'
                            : row.callRecentOiDelta < 0
                              ? 'text-[#1b8a4b] font-semibold'
                              : 'text-[#8a93a6]'
                      }`}
                    >
                      {row.callRecentOiDelta == null ? '—' : fmtSignedOi(row.callRecentOiDelta)}
                    </td>

                    {/* Put Session ΔOI */}
                    <td
                      className={`py-2.5 px-2 text-right font-mono text-[11px] font-semibold tabular-nums ${
                        row.putOiChg > 0 ? 'text-[#1b8a4b]' : row.putOiChg < 0 ? 'text-[#c93348]' : 'text-[#8a93a6]'
                      }`}
                    >
                      {fmtSignedOi(row.putOiChg)}
                    </td>

                    {/* Put Recent Velocity ΔOI */}
                    <td
                      className={`hidden py-2.5 px-2 text-right font-mono text-[11px] tabular-nums sm:table-cell ${
                        row.putRecentOiDelta == null
                          ? 'text-[#9aa2b2]'
                          : row.putRecentOiDelta > 0
                            ? 'text-[#1b8a4b] font-semibold'
                            : row.putRecentOiDelta < 0
                              ? 'text-[#c93348] font-semibold'
                              : 'text-[#8a93a6]'
                      }`}
                    >
                      {row.putRecentOiDelta == null ? '—' : fmtSignedOi(row.putRecentOiDelta)}
                    </td>

                    {/* Put Total OI */}
                    <td className="hidden py-2.5 px-2 text-right font-mono text-[11px] text-[#3a4252] tabular-nums md:table-cell">
                      <div>{fmtOi(row.putOi)}</div>
                      <div className={`text-[10px] font-sans font-semibold ${buildupTone(row.putBuildup)}`}>
                        {row.putBuildup === 'Neutral' ? '—' : row.putBuildup}
                      </div>
                    </td>

                    {/* Writer Pressure Bar */}
                    <td className="py-2.5 pl-2 pr-4 text-right">
                      <div className="ml-auto flex w-28 items-center justify-end gap-1">
                        <div className="flex h-2 w-12 justify-end overflow-hidden rounded-xs bg-[#f1f3f7]">
                          <div
                            className="h-full bg-[#e11d48]/75"
                            style={{ width: `${row.callOiChg > 0 ? ceBar : 0}%` }}
                          />
                        </div>
                        <div className="flex h-2 w-12 overflow-hidden rounded-xs bg-[#f1f3f7]">
                          <div
                            className="h-full bg-[#16a34a]/75"
                            style={{ width: `${row.putOiChg > 0 ? peBar : 0}%` }}
                          />
                        </div>
                      </div>
                      <div className={`mt-0.5 text-[10px] font-semibold ${biasInfo.cls}`}>
                        {biasInfo.label}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
