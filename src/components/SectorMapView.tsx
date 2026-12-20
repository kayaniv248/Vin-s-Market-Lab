import { useEffect, useState } from 'react';
import { ExternalLink, ChevronRight } from 'lucide-react';
import type { HorizonRange, SectorDetailResponse, SectorHorizonResponse } from '../types/market';
import { authFetch } from '../utils/auth';
import { fmtAgo, fmtInr, fmtPct, moveTone, safeHref } from '../utils/format';

interface SectorMapViewProps {
  onSelectSymbol: (sym: string, tf?: string) => void;
}

const RANGES: { id: HorizonRange; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: 'w1', label: '1 Week' },
  { id: 'm1', label: '1 Month' },
  { id: 'm3', label: '3 Months' },
];

export function SectorMapView({ onSelectSymbol }: SectorMapViewProps) {
  const [range, setRange] = useState<HorizonRange>('today');
  const [horizon, setHorizon] = useState<SectorHorizonResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedSector, setSelectedSector] = useState<string>('Bank');
  const [detail, setDetail] = useState<SectorDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    authFetch(`/api/sector/horizon?range=${encodeURIComponent(range)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: SectorHorizonResponse) => {
        if (!active) return;
        setHorizon(d);
        setLoading(false);
        if (d.sectors.length && !d.sectors.some((s) => s.name === selectedSector)) {
          setSelectedSector(d.sectors[0].name);
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(err.message);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [range]);

  useEffect(() => {
    if (!selectedSector) return;
    let active = true;
    setDetailLoading(true);
    authFetch(`/api/sector/detail?name=${encodeURIComponent(selectedSector)}&range=${encodeURIComponent(range)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: SectorDetailResponse) => {
        if (!active) return;
        setDetail(d);
        setDetailLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setDetailLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedSector, range]);

  const niftyV = horizon?.nifty.v ?? 0;
  const maxSpread = Math.max(
    1.5,
    ...(horizon?.sectors || []).map((s) => Math.abs((s.v ?? 0) - niftyV))
  );

  return (
    <div className="space-y-5">
      {/* Header & Range Switcher */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-[#141a26] leading-none">
            SECTOR <span className="text-[#2563eb]">MAP</span>
          </h1>
          <p className="mt-1.5 text-xs text-[#6b7385]">
            20 NSE sectors ranked against Nifty 50 · Benchmark{' '}
            <strong className={`font-mono ${moveTone(horizon?.nifty.v)}`}>
              Nifty {fmtPct(horizon?.nifty.v)}
            </strong>{' '}
            ({RANGES.find((r) => r.id === range)?.label})
          </p>
        </div>

        <div className="flex max-w-full items-center overflow-x-auto no-scrollbar rounded-md border border-[#d9dee6] bg-white p-1">
          {RANGES.map((r) => (
            <button
              key={r.id}
              onClick={() => setRange(r.id)}
              className={`min-h-[36px] rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                range === r.id ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {error && !horizon && (
        <div className="rounded-lg border border-[#d9dee6] bg-white p-5 text-sm text-[#c93348]">
          Unable to load Sector Map: {error}
        </div>
      )}

      {/* Horizon Relative Strength Grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-5">
          <div className="flex items-baseline justify-between border-b border-[#eef1f5] pb-2.5">
            <h2 className="font-display text-lg font-bold text-[#141a26]">Relative Strength vs Nifty</h2>
            <span className="text-xs text-[#6b7385]">Tap any sector to inspect</span>
          </div>

          {loading && !horizon ? (
            <div className="mt-3 space-y-2">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <div key={i} className="h-10 animate-pulse rounded bg-[#f1f3f7]" />
              ))}
            </div>
          ) : (
            <div className="mt-2 divide-y divide-[#f1f3f7]">
              {(horizon?.sectors || []).map((sec) => {
                const rel = (sec.v ?? 0) - niftyV;
                const widthPct = Math.min(100, (Math.abs(rel) / maxSpread) * 100);
                const isSelected = sec.name === selectedSector;
                return (
                  <button
                    key={sec.name}
                    onClick={() => setSelectedSector(sec.name)}
                    className={`grid w-full min-h-[44px] grid-cols-[20px_minmax(86px,1fr)_minmax(44px,0.9fr)_58px_16px] items-center gap-2 px-1.5 py-2 text-left transition-colors sm:grid-cols-[24px_112px_1fr_64px_18px] ${
                      isSelected ? 'bg-[#eff5ff]' : 'hover:bg-[#f7f9fc]'
                    }`}
                  >
                    <span className="font-mono text-[11px] font-semibold text-[#8a93a6] tabular-nums">
                      {sec.rank ?? '—'}
                    </span>
                    <div className="min-w-0">
                      <div className={`truncate text-xs font-bold ${isSelected ? 'text-[#1d4ed8]' : 'text-[#141a26]'}`}>
                        {sec.name}
                      </div>
                      <div className="truncate text-[10.5px] text-[#6b7385]">{sec.group}</div>
                    </div>

                    {/* Diverging relative bar around center Nifty 0 line */}
                    <div className="grid grid-cols-2 items-center gap-0.5">
                      <div className="flex h-2 justify-end overflow-hidden rounded-l-xs bg-[#eef1f5]">
                        {rel < 0 && <div className="h-full bg-[#dc3f54]" style={{ width: `${widthPct}%` }} />}
                      </div>
                      <div className="flex h-2 justify-start overflow-hidden rounded-r-xs bg-[#eef1f5]">
                        {rel >= 0 && <div className="h-full bg-[#22a05a]" style={{ width: `${widthPct}%` }} />}
                      </div>
                    </div>

                    <div className={`text-right font-mono text-xs font-bold tabular-nums ${moveTone(sec.v)}`}>
                      {fmtPct(sec.v)}
                    </div>
                    <ChevronRight className={`h-3.5 w-3.5 ${isSelected ? 'text-[#2563eb]' : 'text-[#b4bccb]'}`} />
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Sector Drill-Down Panel */}
        <div className="space-y-4 lg:col-span-7">
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-3">
              <div>
                <h2 className="font-display text-2xl font-bold text-[#141a26]">
                  {detail?.name || selectedSector}
                </h2>
                <p className="text-xs text-[#6b7385]">
                  {detail?.index || 'NSE Sector'} · {detail?.group || ''} · Median today{' '}
                  <strong className={`font-mono ${moveTone(detail?.middle)}`}>{fmtPct(detail?.middle)}</strong>
                </p>
              </div>
              {detail && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#525b6e] font-mono tabular-nums">
                  <span>Above 50-DMA: <strong>{detail.inside.above50}/{detail.inside.n}</strong></span>
                  <span>Near 52W High: <strong>{detail.inside.nearHigh}</strong></span>
                  <span>High Vol: <strong>{detail.inside.busy}</strong></span>
                </div>
              )}
            </div>

            {detailLoading && !detail ? (
              <div className="mt-3 space-y-2">
                {[0, 1, 2, 3, 4].map((i) => (
                  <div key={i} className="h-10 animate-pulse rounded bg-[#f1f3f7]" />
                ))}
              </div>
            ) : (
              <div className="mt-2 overflow-x-auto">
                <table className="w-full min-w-[560px] border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[#e5e9f0] text-left text-[11px] font-semibold text-[#6b7385]">
                      <th className="py-2 pr-2">Stock</th>
                      <th className="py-2 px-2 text-right">LTP</th>
                      <th className="py-2 px-2 text-right">Today</th>
                      <th className="py-2 px-2 text-right">1W</th>
                      <th className="py-2 px-2 text-right">1M</th>
                      <th className="py-2 px-2 text-right">3M</th>
                      <th className="py-2 pl-2 text-right">50-DMA</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#f1f3f7]">
                    {(detail?.stocks || []).map((st) => (
                      <tr
                        key={st.sym}
                        onClick={() => onSelectSymbol(st.sym, '1d')}
                        className="cursor-pointer transition-colors hover:bg-[#f4f7fc]"
                      >
                        <td className="py-2.5 pr-2">
                          <div className="font-bold text-[#141a26]">{st.sym}</div>
                          <div className="max-w-[160px] truncate text-[11px] text-[#6b7385]">{st.name}</div>
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono font-semibold text-[#141a26] tabular-nums">
                          {fmtInr(st.ltp)}
                        </td>
                        <td className={`py-2.5 px-2 text-right font-mono font-bold tabular-nums ${moveTone(st.pct)}`}>
                          {fmtPct(st.pct)}
                        </td>
                        <td className={`py-2.5 px-2 text-right font-mono tabular-nums ${moveTone(st.w1)}`}>
                          {fmtPct(st.w1, 1)}
                        </td>
                        <td className={`py-2.5 px-2 text-right font-mono tabular-nums ${moveTone(st.m1)}`}>
                          {fmtPct(st.m1, 1)}
                        </td>
                        <td className={`py-2.5 px-2 text-right font-mono tabular-nums ${moveTone(st.m3)}`}>
                          {fmtPct(st.m3, 1)}
                        </td>
                        <td className="py-2.5 pl-2 text-right font-mono text-[11px] tabular-nums">
                          {st.above50 === null ? (
                            <span className="text-[#8a93a6]">—</span>
                          ) : st.above50 ? (
                            <span className="font-semibold text-[#1b8a4b]">Above</span>
                          ) : (
                            <span className="font-semibold text-[#c93348]">Below</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Sector & Market Headlines */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
            <div className="flex items-baseline justify-between border-b border-[#eef1f5] pb-2.5">
              <h3 className="font-display text-lg font-bold text-[#141a26]">
                {detail?.name || selectedSector} Headlines
              </h3>
              <span className="text-xs text-[#6b7385]">Google News India · Results / Policy / News</span>
            </div>
            <div className="mt-2 divide-y divide-[#f1f3f7]">
              {((detail?.news && detail.news.length ? detail.news : horizon?.news) || []).map((item, idx) => {
                const href = safeHref(item.link);
                return (
                  <div key={idx} className="py-2.5">
                    <div className="flex items-center gap-2 text-[11px] text-[#6b7385]">
                      <span
                        className={`font-mono font-bold ${
                          item.tag === 'RESULTS'
                            ? 'text-[#1b8a4b]'
                            : item.tag === 'POLICY'
                            ? 'text-[#2563eb]'
                            : 'text-[#525b6e]'
                        }`}
                      >
                        {item.tag}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{item.source}</span>
                      <span aria-hidden="true">·</span>
                      <span>{fmtAgo(item.time)}</span>
                    </div>
                    {href ? (
                      <a
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="mt-1 inline-flex items-start gap-1.5 text-xs font-semibold text-[#141a26] hover:text-[#2563eb]"
                      >
                        <span>{item.title}</span>
                        <ExternalLink className="mt-0.5 h-3 w-3 shrink-0 text-[#8a93a6]" />
                      </a>
                    ) : (
                      <p className="mt-1 text-xs font-semibold text-[#141a26]">{item.title}</p>
                    )}
                  </div>
                );
              })}
              {!(detail?.news?.length || horizon?.news?.length) && (
                <p className="py-4 text-xs text-[#6b7385]">No recent headlines found for this sector.</p>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
