import { useCallback, useEffect, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  ExternalLink,
  RefreshCw,
  Send,
  Sunrise,
} from 'lucide-react';
import type { PreMarketBattlePlanResponse, PreMarketMoverItem } from '../types/market';
import { authFetch } from '../utils/auth';
import { fmtAgo, fmtInr, fmtPct, fmtVol, moveTone, safeHref } from '../utils/format';

interface PreMarketBattlePlanPanelProps {
  onSelectSymbol: (sym: string, tf?: string) => void;
  onOpenOptions: () => void;
}

function fmtCr(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const sign = n > 0 ? '+' : n < 0 ? '-' : '';
  return `${sign}₹${Math.abs(Math.round(n)).toLocaleString('en-IN')} Cr`;
}

function playToneText(tone: 'bullish' | 'bearish' | 'neutral' | 'caution'): string {
  if (tone === 'bullish') return 'text-[#1b8a4b]';
  if (tone === 'bearish') return 'text-[#c93348]';
  if (tone === 'caution') return 'text-[#d97706]';
  return 'text-[#141a26]';
}

function MoverTable({
  title,
  subtitle,
  items,
  positive,
  onSelectSymbol,
}: {
  title: string;
  subtitle: string;
  items: PreMarketMoverItem[];
  positive: boolean;
  onSelectSymbol: (sym: string, tf?: string) => void;
}) {
  return (
    <div className="rounded-lg border border-[#d9dee6] bg-white overflow-hidden">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#eef1f5] px-4 py-3">
        <div className="flex items-center gap-1.5">
          {positive ? (
            <ArrowUpRight className="h-4 w-4 text-[#1b8a4b]" />
          ) : (
            <ArrowDownRight className="h-4 w-4 text-[#c93348]" />
          )}
          <h3 className="font-display text-lg font-bold text-[#141a26]">{title}</h3>
        </div>
        <span className="text-[11px] text-[#6b7385]">{subtitle}</span>
      </div>

      {items.length === 0 ? (
        <div className="p-4 text-xs text-[#6b7385]">No F&amp;O movers captured yet.</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#e5e9f0] bg-[#f8f9fb] text-[10.5px] font-semibold text-[#6b7385]">
                <th className="py-2 pl-4 pr-2 text-left">Symbol</th>
                <th className="py-2 px-2 text-right">LTP</th>
                <th className="py-2 px-2 text-right">Open Gap</th>
                <th className="py-2 px-2 text-right">Day %</th>
                <th className="hidden py-2 pl-2 pr-4 text-right sm:table-cell">Vol</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#eef1f5]">
              {items.map((m) => (
                <tr
                  key={m.sym}
                  onClick={() => onSelectSymbol(m.sym, '5m')}
                  className="cursor-pointer transition-colors hover:bg-[#f4f7fc]"
                >
                  <td className="py-2.5 pl-4 pr-2">
                    <div className="font-bold text-[#141a26]">{m.sym}</div>
                    <div className="text-[10.5px] text-[#6b7385] truncate max-w-[140px]">{m.sector}</div>
                  </td>
                  <td className="py-2.5 px-2 text-right font-mono font-semibold tabular-nums text-[#141a26]">
                    {fmtInr(m.ltp)}
                  </td>
                  <td className={`py-2.5 px-2 text-right font-mono font-bold tabular-nums ${moveTone(m.gapPct)}`}>
                    {fmtPct(m.gapPct)}
                  </td>
                  <td className={`py-2.5 px-2 text-right font-mono font-bold tabular-nums ${moveTone(m.pct)}`}>
                    {fmtPct(m.pct)}
                  </td>
                  <td className="hidden py-2.5 pl-2 pr-4 text-right font-mono tabular-nums text-[#525b6e] sm:table-cell">
                    {fmtVol(m.volume)}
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

export function PreMarketBattlePlanPanel({
  onSelectSymbol,
  onOpenOptions,
}: PreMarketBattlePlanPanelProps) {
  const [data, setData] = useState<PreMarketBattlePlanResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sendingTg, setSendingTg] = useState(false);
  const [tgMsg, setTgMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const loadPlan = useCallback(async (force = false) => {
    setLoading(true);
    setError(null);
    try {
      const res = await authFetch(`/api/premarket${force ? '?refresh=1' : ''}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      setData(json as PreMarketBattlePlanResponse);
    } catch (err: any) {
      setError(err?.message || 'Could not load 8:55 AM Pre-Market Battle Plan.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadPlan(false);
  }, [loadPlan]);

  const handleSendTelegram = async () => {
    setSendingTg(true);
    setTgMsg(null);
    try {
      const res = await authFetch('/api/premarket/send-telegram', { method: 'POST' });
      const json = await res.json();
      if (res.ok && json.ok) {
        setTgMsg({ ok: true, text: '8:55 AM Battle Plan sent to your Telegram!' });
      } else {
        setTgMsg({ ok: false, text: json?.error || 'Could not push Battle Plan to Telegram.' });
      }
    } catch (err: any) {
      setTgMsg({ ok: false, text: err?.message || 'Telegram push failed.' });
    } finally {
      setSendingTg(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="h-24 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-32 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
          ))}
        </div>
        <div className="h-64 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="rounded-lg border border-[#f5c2c7] bg-[#fdf2f4] p-5 text-center">
        <p className="text-xs font-semibold text-[#9b1c2c]">{error}</p>
        <button
          type="button"
          onClick={() => loadPlan(true)}
          className="mt-3 inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-[#141a26] px-4 text-xs font-semibold text-white hover:bg-[#263042]"
        >
          Try Again
        </button>
      </div>
    );
  }

  if (!data) return null;

  const gapTone =
    data.gapVerdict.impliedGapPct != null ? moveTone(data.gapVerdict.impliedGapPct) : 'text-[#141a26]';
  const vixTone =
    data.vixRegime.zone === 'CALM'
      ? 'text-[#1b8a4b]'
      : data.vixRegime.zone === 'FEAR'
        ? 'text-[#c93348]'
        : data.vixRegime.zone === 'ELEVATED'
          ? 'text-[#d97706]'
          : 'text-[#141a26]';

  return (
    <div className="space-y-4">
      {/* Top Action Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#d9dee6] bg-white px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Sunrise className="h-4 w-4 text-[#d97706]" />
            <span className="font-bold text-[#141a26]">{data.sessionLabel}</span>
            <span className="text-[#8a93a6]" aria-hidden="true">·</span>
            <span className="font-mono text-[11px] text-[#525b6e] tabular-nums">{data.istTimeLabel}</span>
            <span className="text-[#8a93a6]" aria-hidden="true">·</span>
            <span className="text-[11px] text-[#6b7385]">{data.feedName} · Updated {fmtAgo(data.updatedAt)}</span>
          </div>
          {tgMsg && (
            <p className={`mt-1 text-xs font-semibold ${tgMsg.ok ? 'text-[#1b8a4b]' : 'text-[#c93348]'}`}>
              {tgMsg.text}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleSendTelegram}
            disabled={sendingTg}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-[#141a26] bg-white px-3.5 py-1.5 text-xs font-semibold text-[#141a26] hover:bg-[#141a26] hover:text-white disabled:opacity-60 whitespace-nowrap"
          >
            <Send className="h-3.5 w-3.5" />
            {sendingTg ? 'Sending…' : 'Send Battle Plan to Telegram'}
          </button>

          <button
            type="button"
            onClick={() => loadPlan(true)}
            disabled={loading}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-[#141a26] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60 whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh Plan
          </button>
        </div>
      </div>

      {/* 4 Morning KPI Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {/* 1. Implied Open Gap */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
          <div className="flex items-center justify-between text-[11px] font-semibold text-[#6b7385]">
            <span>IMPLIED OPENING GAP</span>
            <span className={`font-mono font-bold ${gapTone}`}>{data.gapVerdict.label}</span>
          </div>
          <div className="mt-1.5 flex items-baseline gap-2 font-mono tabular-nums">
            <span className={`text-2xl font-bold ${gapTone}`}>
              {data.gapVerdict.impliedGapPts != null
                ? `${data.gapVerdict.impliedGapPts >= 0 ? '+' : ''}${Math.round(data.gapVerdict.impliedGapPts)} pts`
                : '—'}
            </span>
            {data.gapVerdict.impliedGapPct != null && (
              <span className={`text-xs font-bold ${gapTone}`}>
                ({fmtPct(data.gapVerdict.impliedGapPct)})
              </span>
            )}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[#525b6e] tabular-nums">
            GIFT {data.gapVerdict.giftPrice != null ? data.gapVerdict.giftPrice.toLocaleString('en-IN') : '—'}
            <span className="mx-1.5 text-[#cbd2de]" aria-hidden="true">·</span>
            Spot {data.gapVerdict.niftySpot != null ? data.gapVerdict.niftySpot.toLocaleString('en-IN') : '—'}
          </div>
        </div>

        {/* 2. VIX & Lot Sizing */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
          <div className="flex items-center justify-between text-[11px] font-semibold text-[#6b7385]">
            <span>INDIA VIX REGIME</span>
            <span className={`font-mono font-bold ${vixTone}`}>{data.vixRegime.zone}</span>
          </div>
          <div className="mt-1.5 flex items-baseline gap-2 font-mono tabular-nums">
            <span className={`text-2xl font-bold ${vixTone}`}>
              {data.vixRegime.value != null ? data.vixRegime.value.toFixed(2) : '—'}
            </span>
            {data.vixRegime.pct != null && (
              <span className={`text-xs font-bold ${data.vixRegime.pct > 0 ? 'text-[#c93348]' : 'text-[#1b8a4b]'}`}>
                {fmtPct(data.vixRegime.pct)}
              </span>
            )}
          </div>
          <p className="mt-1.5 text-[11px] font-semibold text-[#141a26]">{data.vixRegime.sizingLabel}</p>
        </div>

        {/* 3. Institutional Stance (Cash + Index Futures) */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
          <div className="flex items-center justify-between text-[11px] font-semibold text-[#6b7385]">
            <span>FII / DII &amp; FUTURES</span>
            <span className="font-mono text-[10.5px]">{data.institutionalStance.updatedLabel || 'Latest'}</span>
          </div>
          <div className="mt-1.5 text-sm font-bold text-[#141a26]">{data.institutionalStance.label}</div>
          <div className="mt-1.5 space-y-0.5 font-mono text-[11px] tabular-nums">
            <div className="flex justify-between">
              <span className="text-[#6b7385]">FII Cash / DII Cash</span>
              <span>
                <strong className={moveTone(data.institutionalStance.fiiCash)}>{fmtCr(data.institutionalStance.fiiCash)}</strong>
                {' · '}
                <strong className={moveTone(data.institutionalStance.diiCash)}>{fmtCr(data.institutionalStance.diiCash)}</strong>
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#6b7385]">FII Idx Fut / Stk Fut</span>
              <span>
                <strong className={moveTone(data.institutionalStance.fiiIdxFut)}>{fmtCr(data.institutionalStance.fiiIdxFut)}</strong>
                {' · '}
                <strong className={moveTone(data.institutionalStance.fiiStkFut)}>{fmtCr(data.institutionalStance.fiiStkFut)}</strong>
              </span>
            </div>
          </div>
        </div>

        {/* 4. Sector Leadership Preview */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
          <div className="flex items-center justify-between text-[11px] font-semibold text-[#6b7385]">
            <span>SECTOR ROTATION</span>
            <span>Top vs Lagging</span>
          </div>
          <div className="mt-1.5 space-y-1 text-xs">
            {data.leadSectors.slice(0, 2).map((s) => (
              <div key={s.name} className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[#141a26] truncate">{s.name}</span>
                <span className={`font-mono font-bold tabular-nums ${moveTone(s.avgPct)}`}>
                  {fmtPct(s.avgPct)}
                </span>
              </div>
            ))}
            {data.lagSectors.slice(0, 1).map((s) => (
              <div key={s.name} className="flex items-center justify-between gap-2 border-t border-[#eef1f5] pt-1">
                <span className="text-[#6b7385] truncate">{s.name} (Lag)</span>
                <span className={`font-mono font-bold tabular-nums ${moveTone(s.avgPct)}`}>
                  {fmtPct(s.avgPct)}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Main 2-Column Battle Plan: Morning Playbook + Key Index Levels */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* 8:55 AM Playbook Rules */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-7">
          <div className="flex items-baseline justify-between border-b border-[#eef1f5] pb-2.5">
            <h2 className="font-display text-xl font-bold text-[#141a26]">8:55 AM Opening Playbook</h2>
            <span className="text-[11px] text-[#6b7385]">4-point intraday execution plan</span>
          </div>

          <div className="mt-3 divide-y divide-[#eef1f5]">
            {data.playbook.map((rule, i) => (
              <div key={rule.id} className="py-3 first:pt-1 last:pb-0">
                <div className={`text-xs font-bold ${playToneText(rule.tone)}`}>
                  0{i + 1}. {rule.title}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-[#3a4252]">{rule.action}</p>
              </div>
            ))}
          </div>
        </div>

        {/* NIFTY & BANKNIFTY Key Opening & OI Levels */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-5">
          <div className="flex items-center justify-between border-b border-[#eef1f5] pb-2.5">
            <h2 className="font-display text-xl font-bold text-[#141a26]">Key Index Levels</h2>
            <button
              type="button"
              onClick={onOpenOptions}
              className="text-xs font-semibold text-[#2563eb] hover:underline whitespace-nowrap"
            >
              Open Option Chain
            </button>
          </div>

          <div className="mt-3 divide-y divide-[#eef1f5]">
            {data.keyLevels.map((lvl) => (
              <div key={lvl.sym} className="py-3 first:pt-1 last:pb-0">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onSelectSymbol(lvl.sym, '5m')}
                    className="font-display text-lg font-bold text-[#141a26] hover:text-[#2563eb]"
                  >
                    {lvl.sym}
                  </button>
                  <div className="text-right font-mono text-xs tabular-nums">
                    <span className="font-bold text-[#141a26]">
                      {lvl.spot != null ? lvl.spot.toLocaleString('en-IN') : '—'}
                    </span>
                    {lvl.impliedOpen != null && (
                      <span className="ml-2 text-[11px] text-[#6b7385]">
                        Est. Open {lvl.impliedOpen.toLocaleString('en-IN')}
                      </span>
                    )}
                  </div>
                </div>

                <div className="mt-2 grid grid-cols-4 gap-2 text-center font-mono text-[11px] tabular-nums">
                  <div className="rounded border border-[#eef1f5] bg-[#f8f9fb] px-2 py-1.5">
                    <div className="text-[10px] text-[#6b7385]">Put Sup</div>
                    <div className="font-bold text-[#1b8a4b]">
                      {lvl.support != null ? lvl.support.toLocaleString('en-IN') : '—'}
                    </div>
                  </div>
                  <div className="rounded border border-[#eef1f5] bg-[#f8f9fb] px-2 py-1.5">
                    <div className="text-[10px] text-[#6b7385]">Max Pain</div>
                    <div className="font-bold text-[#141a26]">
                      {lvl.maxPain != null ? lvl.maxPain.toLocaleString('en-IN') : '—'}
                    </div>
                  </div>
                  <div className="rounded border border-[#eef1f5] bg-[#f8f9fb] px-2 py-1.5">
                    <div className="text-[10px] text-[#6b7385]">Call Res</div>
                    <div className="font-bold text-[#c93348]">
                      {lvl.resistance != null ? lvl.resistance.toLocaleString('en-IN') : '—'}
                    </div>
                  </div>
                  <div className="rounded border border-[#eef1f5] bg-[#f8f9fb] px-2 py-1.5">
                    <div className="text-[10px] text-[#6b7385]">PCR</div>
                    <div className="font-bold text-[#141a26]">
                      {lvl.pcrOi != null ? lvl.pcrOi.toFixed(2) : '—'}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Pre-Open / Overnight Gap Watchlist */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <MoverTable
          title="BULLISH GAP & BUYING WATCHLIST"
          subtitle="Tap any stock to inspect 5m ORB / SMC levels"
          items={data.gapUps}
          positive
          onSelectSymbol={onSelectSymbol}
        />
        <MoverTable
          title="BEARISH GAP & SELLING WATCHLIST"
          subtitle="Tap any stock to inspect 5m ORB / SMC levels"
          items={data.gapDowns}
          positive={false}
          onSelectSymbol={onSelectSymbol}
        />
      </div>

      {/* Morning Catalysts Strip */}
      {data.catalysts.length > 0 && (
        <div className="rounded-lg border border-[#d9dee6] bg-white overflow-hidden">
          <div className="border-b border-[#eef1f5] px-4 py-3">
            <h2 className="font-display text-lg font-bold text-[#141a26]">PRE-MARKET NEWS CATALYSTS</h2>
          </div>
          <div className="grid grid-cols-1 divide-y divide-[#eef1f5] md:grid-cols-2 md:divide-y-0">
            {data.catalysts.map((item, idx) => {
              const href = safeHref(item.link);
              return (
                <a
                  key={`${item.link}-${idx}`}
                  href={href || '#'}
                  target={href ? '_blank' : undefined}
                  rel="noopener noreferrer"
                  className="group flex items-start justify-between gap-2 border-b border-[#eef1f5] px-4 py-3 hover:bg-[#f8faff] md:odd:border-r"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold leading-snug text-[#141a26] group-hover:text-[#2563eb]">
                      {item.title}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[#6b7385]">
                      <span>{item.source}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">{fmtAgo(item.time)}</span>
                      <span aria-hidden="true">·</span>
                      <span>{item.sectors.join(', ')}</span>
                    </div>
                  </div>
                  <ExternalLink className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#8a93a6] group-hover:text-[#2563eb]" />
                </a>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
