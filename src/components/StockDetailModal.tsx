import { useEffect, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  HistogramSeries,
  LineSeries,
  LineStyle,
  TickMarkType,
  type IChartApi,
  type ISeriesApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { Bell, Calculator, ExternalLink, X } from 'lucide-react';
import type { AlertSide, BrokerId, ChartResponse, DemandSupplyZone, ResearchNoteResponse } from '../types/market';
import { authFetch } from '../utils/auth';
import { DemandSupplyZonesPrimitive } from '../utils/dsZonesPrimitive';
import { brokerDisplayName, fmtAgo, fmtInr, fmtNum, fmtPct, moveTone, safeHref } from '../utils/format';
import { RiskCalculator } from './RiskCalculator';

const IST_TIME_FMT = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const IST_DAY_FMT = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
});

const IST_MONTH_FMT = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  month: 'short',
});

const IST_YEAR_FMT = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
});

const IST_DATE_FMT = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

const IST_DATETIME_FMT = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatIstTick(time: Time, tickMarkType: TickMarkType): string {
  if (typeof time !== 'number') return '';
  const d = new Date(time * 1000);
  if (tickMarkType === TickMarkType.Year) return IST_YEAR_FMT.format(d);
  if (tickMarkType === TickMarkType.Month) return IST_MONTH_FMT.format(d);
  if (tickMarkType === TickMarkType.DayOfMonth) return IST_DAY_FMT.format(d);
  return IST_TIME_FMT.format(d);
}

function formatIstCrosshair(time: Time, tf: string): string {
  if (typeof time !== 'number') return '';
  const d = new Date(time * 1000);
  if (tf === '1d') return IST_DATE_FMT.format(d);
  return `${IST_DATETIME_FMT.format(d)} IST`;
}

interface StockDetailModalProps {
  sym: string;
  initialTf?: string;
  initialStrat?: string;
  initialExit?: string;
  onClose: () => void;
  onSelectSymbol: (sym: string, tf?: string) => void;
}

const TIMEFRAMES = [
  { id: '1m', label: '1m' },
  { id: '5m', label: '5m' },
  { id: '15m', label: '15m' },
  { id: '60m', label: '1H' },
  { id: '1d', label: '1D' },
];

const STRATEGIES = [
  'VCP tightening break',
  '20-day breakout',
  '55-day breakout',
  '52-week high + volume',
  '20-EMA pullback',
  '50-SMA pullback',
  'RSI-2 oversold dip',
  '3-down days reversal',
];

const INDEX_SET = new Set(['NIFTY', 'BANKNIFTY', 'SENSEX']);

export function StockDetailModal({
  sym,
  initialTf = '1d',
  initialStrat = 'VCP tightening break',
  initialExit = 'rr3_40',
  onClose,
  onSelectSymbol,
}: StockDetailModalProps) {
  const isIndex = INDEX_SET.has(sym);
  const [tf, setTf] = useState(isIndex ? (initialTf || '5m') : initialTf);
  const [strat, setStrat] = useState(initialStrat);
  const [exitMode] = useState(initialExit);

  const [layers, setLayers] = useState({
    structure: true,
    dsZones: true,
    ob: false,
    fvg: false,
    vwap: true,
    swing: true,
  });
  const [zoneFilter, setZoneFilter] = useState<'all' | 'strong' | 'fresh' | 'demand' | 'supply'>('strong');

  const [chartData, setChartData] = useState<ChartResponse | null>(null);
  const [chartLoading, setChartLoading] = useState(true);
  const [chartError, setChartError] = useState<string | null>(null);
  const [liveTick, setLiveTick] = useState<{ ltp: number | null; pct: number | null; source: BrokerId } | null>(null);

  const [research, setResearch] = useState<ResearchNoteResponse | null>(null);
  const [researchLoading, setResearchLoading] = useState(false);

  const [alertOpen, setAlertOpen] = useState(false);
  const [alertSide, setAlertSide] = useState<AlertSide>('BUY');
  const [alertPrice, setAlertPrice] = useState('');
  const [alertStatus, setAlertStatus] = useState<string | null>(null);
  const [calcOpen, setCalcOpen] = useState(false);

  const chartHostRef = useRef<HTMLDivElement | null>(null);
  const chartInstanceRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const dsPrimitiveRef = useRef<DemandSupplyZonesPrimitive | null>(null);
  const filteredZonesRef = useRef<DemandSupplyZone[]>([]);
  const lastCandleTimeRef = useRef<number>(0);

  // Sync timeframe when switching symbol
  useEffect(() => {
    setTf(INDEX_SET.has(sym) ? '5m' : initialTf || '1d');
  }, [sym, initialTf]);

  // Escape key closes modal
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Fetch chart + SMC + Swing trades
  useEffect(() => {
    let active = true;
    setChartLoading(true);
    setChartError(null);
    const params = new URLSearchParams({ sym, tf });
    if (tf === '1d' && !isIndex) {
      params.set('strat', strat);
      params.set('exit', exitMode);
    }
    authFetch(`/api/chart?${params.toString()}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: ChartResponse) => {
        if (!active) return;
        setChartData(d);
        setLiveTick({ ltp: d.ltp, pct: d.pct, source: d.source || 'yahoo' });
        setChartLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setChartError(err.message);
        setChartLoading(false);
      });
    return () => {
      active = false;
    };
  }, [sym, tf, strat, exitMode, isIndex]);

  // Fetch Research Note for stocks
  useEffect(() => {
    if (isIndex) {
      setResearch(null);
      return;
    }
    let active = true;
    setResearchLoading(true);
    authFetch(`/api/research?sym=${encodeURIComponent(sym)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: ResearchNoteResponse) => {
        if (!active) return;
        setResearch(d);
        setResearchLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setResearchLoading(false);
      });
    return () => {
      active = false;
    };
  }, [sym, isIndex]);

  // Render TradingView Lightweight Chart
  useEffect(() => {
    const el = chartHostRef.current;
    if (!el || !chartData || !chartData.candles.length) return;

    if (chartInstanceRef.current) {
      chartInstanceRef.current.remove();
      chartInstanceRef.current = null;
    }

    const chart = createChart(el, {
      width: el.clientWidth,
      height: el.clientHeight || 380,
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
        timeVisible: tf !== '1d',
        secondsVisible: false,
        tickMarkFormatter: (time: Time, tickMarkType: TickMarkType) => formatIstTick(time, tickMarkType),
      },
      localization: {
        timeFormatter: (time: Time) => formatIstCrosshair(time, tf),
      },
    });
    chartInstanceRef.current = chart;

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#22a05a',
      downColor: '#dc3f54',
      borderVisible: false,
      wickUpColor: '#22a05a',
      wickDownColor: '#dc3f54',
    });

    candleSeriesRef.current = candleSeries;
    candleSeries.setData(
      chartData.candles.map((c) => ({
        time: c.time as UTCTimestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      }))
    );
    lastCandleTimeRef.current = chartData.candles[chartData.candles.length - 1]?.time || 0;

    // Demand & Supply Zone translucent rectangles (ISeriesPrimitive)
    const allDsZones = chartData.smc?.chart.demandSupply || [];
    const filteredDsZones = allDsZones.filter((z) => {
      if (zoneFilter === 'all') return z.status !== 'Invalidated';
      if (zoneFilter === 'strong') return z.status !== 'Invalidated' && z.score >= 70;
      if (zoneFilter === 'fresh') return z.status === 'Fresh';
      if (zoneFilter === 'demand') return z.status !== 'Invalidated' && z.type === 'demand';
      if (zoneFilter === 'supply') return z.status !== 'Invalidated' && z.type === 'supply';
      return true;
    });
    filteredZonesRef.current = filteredDsZones;
    if (layers.dsZones && filteredDsZones.length > 0) {
      const primitive = new DemandSupplyZonesPrimitive(filteredDsZones, lastCandleTimeRef.current);
      candleSeries.attachPrimitive(primitive);
      dsPrimitiveRef.current = primitive;
    } else {
      dsPrimitiveRef.current = null;
    }

    // Volume histogram on bottom 18%
    const volSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: '',
    });
    volSeriesRef.current = volSeries;
    volSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.82, bottom: 0 },
    });
    volSeries.setData(
      chartData.candles.map((c) => ({
        time: c.time as UTCTimestamp,
        value: c.volume,
        color: c.close >= c.open ? 'rgba(34, 160, 90, 0.22)' : 'rgba(220, 63, 84, 0.22)',
      }))
    );

    // Intraday VWAP line
    if (layers.vwap && tf !== '1d' && chartData.smc?.chart.vwap.length) {
      const vwapSeries = chart.addSeries(LineSeries, {
        color: '#2563eb',
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: true,
        title: 'VWAP',
      });
      vwapSeries.setData(
        chartData.smc.chart.vwap.map((pt) => ({
          time: pt.time as UTCTimestamp,
          value: pt.value,
        }))
      );
    }

    // Order Block price lines (top 2 unmitigated)
    if (layers.ob && chartData.smc?.chart.obs.length) {
      for (const ob of chartData.smc.chart.obs.slice(-2)) {
        candleSeries.createPriceLine({
          price: ob.dir === 'bull' ? ob.high : ob.low,
          color: ob.dir === 'bull' ? '#1b8a4b' : '#dc3f54',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: ob.dir === 'bull' ? 'Bull OB' : 'Bear OB',
        });
      }
    }

    // Fair Value Gap price lines (latest 2 unmitigated)
    if (layers.fvg && chartData.smc?.chart.fvgs.length) {
      for (const fvg of chartData.smc.chart.fvgs.slice(-2)) {
        const mid = Math.round(((fvg.high + fvg.low) / 2) * 100) / 100;
        candleSeries.createPriceLine({
          price: mid,
          color: '#d97706',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: fvg.dir === 'bull' ? 'Bull FVG' : 'Bear FVG',
        });
      }
    }

    // Active / Forming Swing Setup levels (Trigger / Stop / 3R Target)
    const swingState = chartData.swing?.state;
    if (layers.swing && tf === '1d' && swingState && swingState.state !== 'NONE') {
      if (swingState.trigger) {
        candleSeries.createPriceLine({
          price: swingState.trigger,
          color: '#2563eb',
          lineWidth: 2,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: swingState.state === 'OPEN' ? 'Entry' : 'Trigger',
        });
      }
      if (swingState.stop) {
        candleSeries.createPriceLine({
          price: swingState.stop,
          color: '#dc3f54',
          lineWidth: 2,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: 'Stop',
        });
      }
      if (swingState.target) {
        candleSeries.createPriceLine({
          price: swingState.target,
          color: '#1b8a4b',
          lineWidth: 2,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: '3R Target',
        });
      }
    }

    // Build sorted chart markers (BOS/CHoCH + Swing entries/exits)
    const candleTimes = new Set(chartData.candles.map((c) => c.time));
    const markers: SeriesMarker<Time>[] = [];

    if (layers.structure && chartData.smc?.chart.events.length) {
      for (const ev of chartData.smc.chart.events.slice(-16)) {
        if (!candleTimes.has(ev.time)) continue;
        markers.push({
          time: ev.time as UTCTimestamp,
          position: ev.dir === 'bull' ? 'belowBar' : 'aboveBar',
          color: ev.dir === 'bull' ? '#1b8a4b' : '#dc3f54',
          shape: ev.dir === 'bull' ? 'arrowUp' : 'arrowDown',
          text: ev.type,
        });
      }
    }

    if (layers.swing && tf === '1d' && chartData.swing?.trades.length) {
      for (const tr of chartData.swing.trades.slice(-14)) {
        if (candleTimes.has(tr.tIn)) {
          markers.push({
            time: tr.tIn as UTCTimestamp,
            position: 'belowBar',
            color: '#2563eb',
            shape: 'circle',
            text: tr.status === 'OPEN' ? 'OPEN' : 'BUY',
          });
        }
        if (tr.tOut && tr.status === 'CLOSED' && candleTimes.has(tr.tOut)) {
          const win = (tr.R ?? 0) > 0;
          markers.push({
            time: tr.tOut as UTCTimestamp,
            position: 'aboveBar',
            color: win ? '#1b8a4b' : '#dc3f54',
            shape: 'square',
            text: `${win ? '+' : ''}${(tr.R ?? 0).toFixed(1)}R`,
          });
        }
      }
    }

    markers.sort((a, b) => Number(a.time) - Number(b.time));
    if (markers.length) {
      createSeriesMarkers(candleSeries, markers);
    }

    chart.timeScale().fitContent();

    const ro = new ResizeObserver(() => {
      if (el && el.clientWidth > 0 && chartInstanceRef.current) {
        chartInstanceRef.current.applyOptions({ width: el.clientWidth });
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      if (dsPrimitiveRef.current && candleSeriesRef.current) {
        try {
          candleSeriesRef.current.detachPrimitive(dsPrimitiveRef.current);
        } catch {
          // ignore if series disposed
        }
      }
      dsPrimitiveRef.current = null;
      candleSeriesRef.current = null;
      volSeriesRef.current = null;
      if (chartInstanceRef.current) {
        chartInstanceRef.current.remove();
        chartInstanceRef.current = null;
      }
    };
  }, [chartData, layers, tf, zoneFilter]);

  // Real-time live candle & LTP updater (3s when real-time broker is active, 8s on Yahoo)
  useEffect(() => {
    if (!chartData || !chartData.candles.length) return;
    let active = true;
    const intervalMs = chartData.source && chartData.source !== 'yahoo' ? 3000 : 8000;

    const pollTick = () => {
      authFetch(`/api/chart/tick?sym=${encodeURIComponent(sym)}&tf=${encodeURIComponent(tf)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((tick) => {
          if (!active || !tick) return;
          if (tick.ltp !== null) {
            setLiveTick({ ltp: tick.ltp, pct: tick.pct, source: tick.source || 'yahoo' });
          }
          const c = tick.candle;
          if (c && candleSeriesRef.current && c.time >= lastCandleTimeRef.current) {
            lastCandleTimeRef.current = c.time;
            candleSeriesRef.current.update({
              time: c.time as UTCTimestamp,
              open: c.open,
              high: c.high,
              low: c.low,
              close: c.close,
            });
            if (dsPrimitiveRef.current) {
              dsPrimitiveRef.current.setZones(filteredZonesRef.current, c.time);
            }
            if (volSeriesRef.current && c.volume > 0) {
              volSeriesRef.current.update({
                time: c.time as UTCTimestamp,
                value: c.volume,
                color: c.close >= c.open ? 'rgba(34, 160, 90, 0.22)' : 'rgba(220, 63, 84, 0.22)',
              });
            }
          }
        })
        .catch(() => {});
    };

    const id = window.setInterval(pollTick, intervalMs);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [sym, tf, chartData]);

  const toggleLayer = (k: keyof typeof layers) => setLayers((prev) => ({ ...prev, [k]: !prev[k] }));
  const smc = chartData?.smc;
  const swing = chartData?.swing;
  const shownLtp = liveTick?.ltp ?? chartData?.ltp ?? null;
  const shownPct = liveTick?.pct ?? chartData?.pct ?? null;
  const shownSource = liveTick?.source ?? chartData?.source ?? 'yahoo';

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-[#0f172a]/55 p-2 sm:p-5"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="my-2 w-full max-w-6xl rounded-xl border border-[#d9dee6] bg-[#edf0f3] shadow-2xl">
        {/* Modal Sticky Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-t-xl border-b border-[#d9dee6] bg-white px-4 py-3 sm:px-6">
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h2 className="font-display text-2xl font-bold text-[#141a26]">{sym}</h2>
              <span className="truncate text-xs text-[#6b7385]">{chartData?.name || research?.name || ''}</span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-3 font-mono text-sm tabular-nums">
              <strong className="text-[#141a26]">{fmtInr(shownLtp)}</strong>
              <span className={`font-bold ${moveTone(shownPct)}`}>{fmtPct(shownPct)}</span>
              <span className="text-xs font-sans text-[#6b7385]">
                {shownSource !== 'yahoo'
                  ? `${brokerDisplayName(shownSource)} Real-Time (3s)`
                  : 'Yahoo Public (8s)'}
              </span>
              {smc && (
                <span className="text-xs text-[#6b7385]">
                  Bias <strong className={smc.bias === 'bullish' ? 'text-[#1b8a4b]' : smc.bias === 'bearish' ? 'text-[#c93348]' : 'text-[#141a26]'}>{smc.bias}</strong> · RSI {smc.rsi ?? '—'} · ATR {fmtInr(smc.atr)}
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setCalcOpen((o) => !o)}
              className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-md border px-3 text-xs font-semibold whitespace-nowrap ${
                calcOpen
                  ? 'border-[#2563eb] bg-[#eff5ff] text-[#1d4ed8]'
                  : 'border-[#d9dee6] bg-white text-[#141a26] hover:bg-[#f4f6f9]'
              }`}
            >
              <Calculator className="h-3.5 w-3.5" />
              Size / R:R
            </button>
            <button
              onClick={() => {
                setAlertOpen((o) => !o);
                setAlertStatus(null);
                if (!alertPrice && shownLtp) {
                  setAlertPrice(String(Math.round(shownLtp * (alertSide === 'BUY' ? 1.01 : 0.99) * 100) / 100));
                }
              }}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#141a26] hover:bg-[#f4f6f9] whitespace-nowrap"
            >
              <Bell className="h-3.5 w-3.5" />
              Set Alert
            </button>
            <button
              onClick={onClose}
              aria-label="Close chart modal"
              className="inline-flex h-10 w-10 items-center justify-center rounded-md border border-[#d9dee6] bg-white text-[#141a26] hover:bg-[#f4f6f9]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Quick 2-tap Price Alert Bar */}
        {alertOpen && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const target = Number(alertPrice);
              if (!Number.isFinite(target) || target <= 0) {
                setAlertStatus('Enter a valid ₹ price.');
                return;
              }
              const res = await authFetch('/api/alerts/rules', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  sym,
                  side: alertSide,
                  condition: alertSide === 'BUY' ? 'ABOVE' : 'BELOW',
                  targetPrice: target,
                  note: `Set from ${sym} chart`,
                }),
              });
              if (res.ok) {
                setAlertStatus(`Armed: ${alertSide} ${sym} ${alertSide === 'BUY' ? '≥' : '≤'} ₹${target.toLocaleString('en-IN')}`);
              } else {
                setAlertStatus('Could not save alert.');
              }
            }}
            className="flex flex-wrap items-center gap-2 border-b border-[#d9dee6] bg-[#f8f9fb] px-4 py-2.5 sm:px-6 text-xs"
          >
            <select
              value={alertSide}
              onChange={(e) => {
                const s = e.target.value as AlertSide;
                setAlertSide(s);
                if (shownLtp) setAlertPrice(String(Math.round(shownLtp * (s === 'BUY' ? 1.01 : 0.99) * 100) / 100));
              }}
              aria-label="Quick alert side"
              className="min-h-[36px] rounded-md border border-[#d9dee6] bg-white px-2.5 font-semibold text-[#141a26]"
            >
              <option value="BUY">BUY Above (≥)</option>
              <option value="SELL">SELL Below (≤)</option>
            </select>
            <input
              type="number"
              step="0.05"
              value={alertPrice}
              onChange={(e) => setAlertPrice(e.target.value)}
              placeholder="Target ₹"
              className="min-h-[36px] w-32 rounded-md border border-[#d9dee6] bg-white px-2.5 font-mono text-xs text-[#141a26]"
            />
            <button
              type="submit"
              className="min-h-[36px] rounded-md bg-[#141a26] px-3 font-semibold text-white hover:bg-[#263042]"
            >
              Save Alert
            </button>
            {alertStatus && <span className="font-semibold text-[#1b8a4b]">{alertStatus}</span>}
          </form>
        )}

        {/* Chart & SMC Controls */}
        <div className="space-y-4 p-3 sm:p-5">
          {calcOpen && (
            <RiskCalculator
              key={`${sym}-${swing?.state?.stop ?? 'no-stop'}`}
              title={sym}
              sym={sym}
              defaultEntry={swing?.state?.trigger || shownLtp}
              defaultStop={swing?.state?.stop ?? null}
              atr={smc?.atr ?? null}
              defaultMode={isIndex ? 'fno' : 'equity'}
              onClose={() => setCalcOpen(false)}
            />
          )}

          <div className="rounded-lg border border-[#d9dee6] bg-white p-3 sm:p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#eef1f5]">
              {/* Timeframe Buttons */}
              <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                {TIMEFRAMES.map((t) => (
                  <button
                    key={t.id}
                    onClick={() => setTf(t.id)}
                    className={`min-h-[34px] rounded px-2.5 text-xs font-mono font-semibold ${
                      tf === t.id ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {/* Layer Toggle Buttons */}
              <div className="flex flex-wrap items-center gap-1.5">
                {([
                  ['dsZones', 'D&S Zones'],
                  ['structure', 'BOS / CHoCH'],
                  ['ob', 'Order Blocks'],
                  ['fvg', 'FVG'],
                  ...(tf !== '1d' ? [['vwap', 'VWAP'] as const] : []),
                  ...(tf === '1d' && !isIndex ? [['swing', 'Swing Signals'] as const] : []),
                ] as [keyof typeof layers, string][]).map(([key, label]) => (
                  <button
                    key={key}
                    onClick={() => toggleLayer(key)}
                    className={`min-h-[34px] rounded-md border px-2.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                      layers[key]
                        ? 'border-[#2563eb] bg-[#eff5ff] text-[#1d4ed8]'
                        : 'border-[#d9dee6] bg-white text-[#6b7385] hover:text-[#141a26]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* Demand & Supply Zone Filter Strip */}
            {layers.dsZones && chartData?.smc?.chart.demandSupply && (
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <div className="flex flex-wrap items-center gap-1">
                  <span className="mr-1 font-semibold text-[#525b6e]">Zones:</span>
                  {([
                    ['strong', 'Strong (70+)'],
                    ['all', 'All Active'],
                    ['fresh', 'Fresh'],
                    ['demand', 'Demand Only'],
                    ['supply', 'Supply Only'],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setZoneFilter(key)}
                      className={`min-h-[28px] rounded border px-2 font-semibold whitespace-nowrap transition-colors ${
                        zoneFilter === key
                          ? 'border-[#141a26] bg-[#141a26] text-white'
                          : 'border-[#d9dee6] bg-[#f8f9fb] text-[#525b6e] hover:text-[#141a26]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-3 font-mono text-[#6b7385]">
                  <span className="inline-flex items-center gap-1">
                    <span className="inline-block h-2.5 w-2.5 rounded-xs border border-[#1b8a4b]/70 bg-[#1b8a4b]/20" />
                    Demand ({chartData.smc.chart.demandSupply.filter((z) => z.status !== 'Invalidated' && z.type === 'demand').length})
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="inline-block h-2.5 w-2.5 rounded-xs border border-[#dc3f54]/70 bg-[#dc3f54]/20" />
                    Supply ({chartData.smc.chart.demandSupply.filter((z) => z.status !== 'Invalidated' && z.type === 'supply').length})
                  </span>
                </div>
              </div>
            )}

            {/* Chart Viewport */}
            <div className="relative mt-3 h-[340px] w-full sm:h-[420px]">
              {chartLoading && (
                <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/80 text-xs font-medium text-[#525b6e]">
                  Loading {sym} ({tf}) candles…
                </div>
              )}
              {chartError && (
                <div className="flex h-full items-center justify-center text-xs text-[#c93348]">
                  Could not load chart: {chartError}
                </div>
              )}
              <div ref={chartHostRef} className="h-full w-full" />
            </div>

            {/* Swing Signal Bar (Daily stock view) */}
            {tf === '1d' && !isIndex && swing && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-[#eef1f5] pt-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <label htmlFor="strat-select" className="font-semibold text-[#525b6e]">
                    Swing Rule:
                  </label>
                  <select
                    id="strat-select"
                    value={strat}
                    onChange={(e) => setStrat(e.target.value)}
                    className="min-h-[36px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 text-xs font-semibold text-[#141a26]"
                  >
                    {STRATEGIES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs tabular-nums text-[#141a26]">
                  <span>Past trades: <strong>{swing.summary.n}</strong></span>
                  <span>Win: <strong>{swing.summary.win !== null ? `${swing.summary.win}%` : '—'}</strong></span>
                  <span>Avg R: <strong className={moveTone(swing.summary.avgR)}>{swing.summary.avgR !== null ? `${swing.summary.avgR}R` : '—'}</strong></span>
                  <span>PF: <strong>{swing.summary.profitFactor ?? '—'}</strong></span>
                </div>
              </div>
            )}

            {/* Active / Forming Setup Box */}
            {tf === '1d' && !isIndex && swing?.state && swing.state.state !== 'NONE' && (
              <div className="mt-3 rounded-md border border-[#c7d7f7] bg-[#f4f8ff] p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-[#1d4ed8]">
                    VCP Setup Status: {swing.state.state}
                  </span>
                  <span className="font-mono tabular-nums text-[#525b6e]">
                    Risk {swing.state.riskPct?.toFixed(1)}% · RS63 vs Nifty {fmtPct(swing.state.rs63, 1)}
                  </span>
                </div>
                <div className="mt-1.5 flex flex-wrap gap-x-5 gap-y-1 font-mono tabular-nums text-[#141a26]">
                  <span>Trigger: <strong>{fmtInr(swing.state.trigger)}</strong></span>
                  <span>Stop: <strong className="text-[#c93348]">{fmtInr(swing.state.stop)}</strong></span>
                  <span>3R Target: <strong className="text-[#1b8a4b]">{fmtInr(swing.state.target)}</strong></span>
                </div>
              </div>
            )}
          </div>

          {/* SMC Structure & Key Levels Grid */}
          {smc && (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
                <h3 className="font-display text-lg font-bold text-[#141a26]">Market Structure</h3>
                <dl className="mt-2 space-y-1.5 text-xs">
                  <div className="flex justify-between">
                    <dt className="text-[#6b7385]">Trend Regime</dt>
                    <dd className="font-mono font-semibold capitalize text-[#141a26]">{smc.regime.trend}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-[#6b7385]">Volatility (ATR %ile)</dt>
                    <dd className="font-mono font-semibold capitalize text-[#141a26]">
                      {smc.regime.volatility} ({smc.regime.atrPctile}%)
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-[#6b7385]">Last Break</dt>
                    <dd className="font-mono font-semibold text-[#141a26]">
                      {smc.lastEvent ? `${smc.lastEvent.type} ${smc.lastEvent.dir} @ ${fmtInr(smc.lastEvent.level)}` : '—'}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-[#6b7385]">Unmitigated OB / FVG</dt>
                    <dd className="font-mono font-semibold text-[#141a26]">
                      {smc.chart.obs.length} OB · {smc.chart.fvgs.length} FVG
                    </dd>
                  </div>
                </dl>
              </div>

              <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
                <h3 className="font-display text-lg font-bold text-[#141a26]">Key S/R Zones</h3>
                <div className="mt-2 space-y-1.5 text-xs font-mono tabular-nums">
                  {smc.zones.slice(0, 5).map((z, i) => (
                    <div key={i} className="flex items-center justify-between">
                      <span className={z.type === 'resistance' ? 'font-semibold text-[#c93348]' : 'font-semibold text-[#1b8a4b]'}>
                        {z.type === 'resistance' ? 'RES' : 'SUP'} {fmtInr(z.low)}–{fmtInr(z.high)}
                      </span>
                      <span className="text-[11px] text-[#6b7385]">{z.touches}×</span>
                    </div>
                  ))}
                  {!smc.zones.length && <p className="font-sans text-[#6b7385]">No clustered S/R zones on this timeframe.</p>}
                </div>
              </div>

              <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
                <h3 className="font-display text-lg font-bold text-[#141a26]">Session &amp; Pivot Levels</h3>
                <div className="mt-2 space-y-1.5 text-xs font-mono tabular-nums">
                  {Object.entries(smc.sessionLevels).map(([label, val]) => (
                    <div key={label} className="flex items-center justify-between gap-2">
                      <span className="font-sans text-[#6b7385]">{label}</span>
                      <span className="font-semibold text-[#141a26]">
                        {val.pivot !== undefined
                          ? `P ${fmtNum(val.pivot)} (${val.widthPct}%)`
                          : `${fmtNum(val.low)} – ${fmtNum(val.high)}`}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Active Demand & Supply Zones Detail Card */}
          {smc?.chart.demandSupply && smc.chart.demandSupply.length > 0 && (
            <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-2">
                <h3 className="font-display text-lg font-bold text-[#141a26]">Demand &amp; Supply Zones ({tf.toUpperCase()})</h3>
                <span className="text-[11px] text-[#6b7385]">
                  Scored 0–100 on departure, BOS/CHoCH, freshness, volume &amp; FVG/sweep · Wick touches do not invalidate
                </span>
              </div>
              <div className="mt-2.5 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#eef1f5] text-[10.5px] font-semibold uppercase text-[#6b7385]">
                      <th className="py-1.5 pr-3">Zone</th>
                      <th className="py-1.5 pr-3 text-right">Range (₹)</th>
                      <th className="py-1.5 pr-3 text-right">Score</th>
                      <th className="py-1.5 pr-3">Status</th>
                      <th className="py-1.5 pr-3">Confluence</th>
                      <th className="py-1.5 text-right">Move</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#f1f3f7] font-mono tabular-nums">
                    {smc.chart.demandSupply
                      .filter((z) => z.status !== 'Invalidated')
                      .slice(0, 8)
                      .map((z) => (
                        <tr key={z.id}>
                          <td className="py-2 pr-3 font-sans font-bold">
                            <span className={z.type === 'demand' ? 'text-[#1b8a4b]' : 'text-[#c93348]'}>
                              {z.type === 'demand' ? 'DEMAND' : 'SUPPLY'}
                            </span>
                          </td>
                          <td className="py-2 pr-3 text-right font-semibold text-[#141a26] whitespace-nowrap">
                            {fmtInr(Math.min(z.distal, z.proximal))} – {fmtInr(Math.max(z.distal, z.proximal))}
                          </td>
                          <td className="py-2 pr-3 text-right whitespace-nowrap">
                            <strong className={z.score >= 85 ? 'text-[#1b8a4b]' : z.score >= 70 ? 'text-[#1d4ed8]' : 'text-[#525b6e]'}>
                              {z.score}
                            </strong>
                            <span className="ml-1 font-sans text-[10.5px] text-[#6b7385]">{z.grade}</span>
                          </td>
                          <td className="py-2 pr-3 font-sans text-[11px] whitespace-nowrap text-[#3d4556]">
                            {z.status}
                            {z.retests > 0 ? ` (${z.retests}×)` : ''}
                          </td>
                          <td className="py-2 pr-3 font-sans text-[10.5px] text-[#525b6e]">
                            {[
                              z.hasBos ? 'BOS' : null,
                              z.hasFvg ? 'FVG' : null,
                              z.hasSweep ? 'Sweep' : null,
                              z.volumeConfirmed === true ? 'Vol+' : z.volumeConfirmed === null ? 'No Vol' : null,
                            ]
                              .filter(Boolean)
                              .join(' · ') || 'Base'}
                          </td>
                          <td className="py-2 text-right text-[#141a26] whitespace-nowrap">{z.departureAtr}× ATR</td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Plain-Language Company Research Note */}
          {!isIndex && (
            <div className="rounded-lg border border-[#d9dee6] bg-white p-4 sm:p-5">
              <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-3">
                <div>
                  <h3 className="font-display text-2xl font-bold text-[#141a26]">Company Research Note</h3>
                  <p className="text-xs text-[#6b7385]">
                    {research ? `${research.name} · ${research.sector} · Rules-based read from public data` : 'Loading company note…'}
                  </p>
                </div>
                {research && (
                  <div className="text-right font-mono tabular-nums">
                    <span className="text-xs text-[#6b7385]">Technical Score </span>
                    <strong className="text-lg text-[#141a26]">{research.score.total}/100</strong>
                  </div>
                )}
              </div>

              {researchLoading && !research ? (
                <div className="mt-4 h-36 animate-pulse rounded bg-[#f1f3f7]" />
              ) : research ? (
                <div className="mt-4 space-y-5">
                  {/* Wikipedia plain-language summary */}
                  {research.wiki && (
                    <p className="text-xs leading-relaxed text-[#3d4556]">
                      {research.wiki.text}{' '}
                      {safeHref(research.wiki.url) && (
                        <a
                          href={safeHref(research.wiki.url)!}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-0.5 font-semibold text-[#2563eb] hover:underline"
                        >
                          Wikipedia <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </p>
                  )}

                  {/* Key Metrics Strip */}
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
                    {[
                      ['1W Return', fmtPct(research.metrics.w1, 1), moveTone(research.metrics.w1)],
                      ['1M Return', fmtPct(research.metrics.m1, 1), moveTone(research.metrics.m1)],
                      ['3M Return', fmtPct(research.metrics.m3, 1), moveTone(research.metrics.m3)],
                      ['1Y Return', fmtPct(research.metrics.m12, 1), moveTone(research.metrics.m12)],
                      ['vs 52W High', fmtPct(research.metrics.fromHigh52, 1), moveTone(research.metrics.fromHigh52)],
                      ['RS63 vs Nifty', fmtPct(research.metrics.rs63VsNifty, 1), moveTone(research.metrics.rs63VsNifty)],
                    ].map(([label, val, tone]) => (
                      <div key={label} className="rounded-md border border-[#eef1f5] bg-[#f8f9fb] p-2.5">
                        <div className="text-[11px] text-[#6b7385]">{label}</div>
                        <div className={`mt-0.5 font-mono text-sm font-bold tabular-nums ${tone}`}>{val}</div>
                      </div>
                    ))}
                  </div>

                  {/* Strengths & Weaknesses */}
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <div>
                      <h4 className="text-xs font-bold text-[#1b8a4b]">Strengths (from price &amp; trend)</h4>
                      <ul className="mt-2 list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-[#3d4556]">
                        {research.strengths.map((s, i) => (
                          <li key={i}>{s}</li>
                        ))}
                      </ul>
                    </div>
                    <div>
                      <h4 className="text-xs font-bold text-[#c93348]">Watchouts &amp; Weaknesses</h4>
                      <ul className="mt-2 list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-[#3d4556]">
                        {research.weaknesses.map((w, i) => (
                          <li key={i}>{w}</li>
                        ))}
                      </ul>
                    </div>
                  </div>

                  {/* Peers & Macro Backdrop */}
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <div>
                      <h4 className="text-xs font-bold text-[#141a26]">Sector Peers ({research.sector})</h4>
                      <div className="mt-2 divide-y divide-[#f1f3f7] rounded-md border border-[#eef1f5]">
                        {research.peers.map((p) => (
                          <button
                            key={p.sym}
                            onClick={() => onSelectSymbol(p.sym, '1d')}
                            className="flex w-full min-h-[40px] items-center justify-between px-3 py-2 text-left text-xs hover:bg-[#f4f7fc]"
                          >
                            <span className="font-bold text-[#141a26]">{p.sym}</span>
                            <span className="font-mono tabular-nums">
                              {fmtInr(p.ltp)}{' '}
                              <strong className={`ml-2 ${moveTone(p.pct)}`}>{fmtPct(p.pct)}</strong>
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <h4 className="text-xs font-bold text-[#141a26]">Macro Backdrop (1M Move)</h4>
                      <div className="mt-2 divide-y divide-[#f1f3f7] rounded-md border border-[#eef1f5]">
                        {research.macro.map((m) => (
                          <div key={m.key} className="px-3 py-2 text-xs">
                            <div className="flex items-center justify-between font-mono tabular-nums">
                              <span className="font-sans font-semibold text-[#141a26]">{m.label}</span>
                              <span>
                                {fmtNum(m.price)}{' '}
                                <strong className={`ml-1.5 ${moveTone(m.m1Pct)}`}>{fmtPct(m.m1Pct, 1)}</strong>
                              </span>
                            </div>
                            <p className="mt-0.5 text-[11px] text-[#6b7385]">{m.impact}</p>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Stock News */}
                  {research.news.length > 0 && (
                    <div>
                      <h4 className="text-xs font-bold text-[#141a26]">Recent Headlines</h4>
                      <div className="mt-2 divide-y divide-[#f1f3f7]">
                        {research.news.slice(0, 6).map((n, i) => {
                          const href = safeHref(n.link);
                          return (
                            <div key={i} className="py-2 text-xs">
                              <div className="text-[11px] text-[#6b7385]">
                                <span className="font-mono font-bold text-[#141a26]">{n.tag}</span> · {n.source} · {fmtAgo(n.time)}
                              </div>
                              {href ? (
                                <a
                                  href={href}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="mt-0.5 inline-flex items-start gap-1 font-semibold text-[#141a26] hover:text-[#2563eb]"
                                >
                                  <span>{n.title}</span>
                                  <ExternalLink className="mt-0.5 h-3 w-3 shrink-0 text-[#8a93a6]" />
                                </a>
                              ) : (
                                <p className="mt-0.5 font-semibold text-[#141a26]">{n.title}</p>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
