import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Newspaper,
  RefreshCw,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import type { TomorrowOutlookResponse, TomorrowSignal } from '../types/market';
import { authFetch } from '../utils/auth';
import { fmtAgo, fmtPct, moveTone } from '../utils/format';

interface TomorrowOutlookPanelProps {
  onSelectSymbol: (sym: string, tf?: string) => void;
  onOpenOptions: () => void;
}

function signalTone(signal: TomorrowSignal | string): string {
  const s = signal.toUpperCase();
  if (s === 'BULLISH' || s === 'POSITIVE') return 'text-[#1b8a4b]';
  if (s === 'BEARISH' || s === 'NEGATIVE') return 'text-[#c93348]';
  if (s === 'MIXED' || s === 'WATCH') return 'text-[#d97706]';
  return 'text-[#6b7385]';
}

function signalLabel(signal: TomorrowSignal | string): string {
  const s = signal.toUpperCase();
  if (s === 'BULLISH') return 'Bullish';
  if (s === 'BEARISH') return 'Bearish';
  if (s === 'POSITIVE') return 'Positive';
  if (s === 'NEGATIVE') return 'Negative';
  if (s === 'MIXED') return 'Mixed';
  if (s === 'WATCH') return 'Watch';
  return 'Neutral';
}

function fmtSignedScore(score: number): string {
  return `${score > 0 ? '+' : ''}${score}`;
}

export function TomorrowOutlookPanel({
  onSelectSymbol,
  onOpenOptions,
}: TomorrowOutlookPanelProps) {
  const [data, setData] = useState<TomorrowOutlookResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadOutlook = useCallback(async (force = false) => {
    if (force) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const res = await authFetch(`/api/outlook/tomorrow${force ? '?refresh=1' : ''}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      setData(json as TomorrowOutlookResponse);
    } catch (err: any) {
      setError(err?.message || 'Could not load Tomorrow Market Outlook.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadOutlook(false);
  }, [loadOutlook]);

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="h-28 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-32 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
          ))}
        </div>
        <div className="h-56 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="rounded-lg border border-[#f5c2c7] bg-[#fdf2f4] p-5 text-xs text-[#9b1c2c]">
        <div className="font-semibold">Tomorrow Outlook Unavailable</div>
        <p className="mt-1">{error}</p>
        <button
          type="button"
          onClick={() => loadOutlook(true)}
          className="mt-3 inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-[#141a26] px-4 text-xs font-semibold text-white hover:bg-[#263042]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Retry Outlook
        </button>
      </div>
    );
  }

  if (!data) return null;

  const verdictTone =
    data.compositeScore >= 14
      ? 'text-[#1b8a4b]'
      : data.compositeScore <= -14
        ? 'text-[#c93348]'
        : 'text-[#d97706]';

  return (
    <div className="space-y-4">
      {/* 1. Primary Verdict & Probability Strip */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4 sm:p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-semibold text-[#6b7385]">
              <span>Next Session · {data.targetSessionLabel}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono">{data.istTimeLabel}</span>
              <span aria-hidden="true">·</span>
              <span>Updated {fmtAgo(data.updatedAt)}</span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-baseline gap-3">
              <h2 className={`font-display text-2xl font-bold tracking-tight sm:text-3xl ${verdictTone}`}>
                {data.verdictLabel}
              </h2>
              <span className="font-mono text-lg font-bold tabular-nums text-[#141a26]">
                {fmtSignedScore(data.compositeScore)}/100
              </span>
            </div>
            <p className="mt-1 text-xs text-[#525b6e]">
              Weighted across today&apos;s market movement (35%), world cues (25%), news impact (20%), and earnings/results (20%).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onOpenOptions}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 text-xs font-semibold text-[#141a26] hover:border-[#141a26] whitespace-nowrap"
            >
              Option Walls
            </button>
            <button
              type="button"
              onClick={() => loadOutlook(true)}
              disabled={refreshing}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-[#141a26] px-3.5 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60 whitespace-nowrap"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              {refreshing ? 'Refreshing…' : 'Refresh Outlook'}
            </button>
          </div>
        </div>

        {/* Clean Probability Distribution Bar */}
        <div className="mt-4 border-t border-[#eef1f5] pt-3.5">
          <div className="flex h-2.5 w-full overflow-hidden rounded-sm bg-[#eef1f5]">
            <div
              className="bg-[#1b8a4b] transition-all duration-300"
              style={{ width: `${data.probabilities.bullish}%` }}
            />
            <div
              className="bg-[#d97706] transition-all duration-300"
              style={{ width: `${data.probabilities.sideways}%` }}
            />
            <div
              className="bg-[#c93348] transition-all duration-300"
              style={{ width: `${data.probabilities.bearish}%` }}
            />
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
            <span className="font-semibold text-[#1b8a4b]">
              Bullish <span className="font-mono">{data.probabilities.bullish}%</span>
            </span>
            <span className="font-semibold text-[#d97706]">
              Range-Bound <span className="font-mono">{data.probabilities.sideways}%</span>
            </span>
            <span className="font-semibold text-[#c93348]">
              Bearish <span className="font-mono">{data.probabilities.bearish}%</span>
            </span>
          </div>
        </div>
      </div>

      {/* 2. Four-Pillar Rule-Based Breakdown */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {data.pillars.map((pillar) => (
          <div key={pillar.id} className="flex flex-col rounded-lg border border-[#d9dee6] bg-white p-4">
            <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-[#6b7385]">
              <span className="truncate">{pillar.title}</span>
              <span className="font-mono shrink-0">{pillar.weightPct}% wt</span>
            </div>
            <div className="mt-1.5 flex items-baseline justify-between gap-2">
              <span className={`font-mono text-2xl font-bold tabular-nums ${signalTone(pillar.signal)}`}>
                {fmtSignedScore(pillar.score)}
              </span>
              <span className={`text-xs font-semibold ${signalTone(pillar.signal)}`}>
                {signalLabel(pillar.signal)}
              </span>
            </div>
            <div className="mt-1 text-xs font-semibold text-[#141a26]">{pillar.headline}</div>
            <div className="mt-2.5 space-y-1 border-t border-[#eef1f5] pt-2 text-[11px] leading-relaxed text-[#525b6e]">
              {pillar.details.map((line, idx) => (
                <div key={idx} className="line-clamp-2">
                  {line}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      {/* 3. Expected Ranges & 3 If/Then Scenarios */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left 5 Columns: NIFTY & BANKNIFTY Expected Ranges */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-5">
          <div className="border-b border-[#eef1f5] pb-2.5">
            <h3 className="font-display text-lg font-bold text-[#141a26]">Expected Index Ranges</h3>
            <p className="text-xs text-[#6b7385]">
              Blended from India VIX 1-day range and active Option OI walls
            </p>
          </div>
          <div className="divide-y divide-[#eef1f5]">
            {data.indexRanges.map((idx) => (
              <div key={idx.sym} className="py-3.5">
                <div className="flex items-baseline justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onSelectSymbol(idx.sym)}
                    className="font-display text-lg font-bold text-[#141a26] hover:text-[#1b8a4b] hover:underline"
                  >
                    {idx.sym}
                  </button>
                  <div className="text-right font-mono text-xs tabular-nums">
                    <span className="font-bold text-[#141a26]">
                      {idx.spot != null ? idx.spot.toLocaleString('en-IN') : '—'}
                    </span>
                    {idx.expectedGapPts != null && (
                      <span className={`ml-2 font-semibold ${moveTone(idx.expectedGapPts)}`}>
                        Gap {idx.expectedGapPts >= 0 ? '+' : ''}
                        {idx.expectedGapPts} pts
                      </span>
                    )}
                  </div>
                </div>
                <div className="mt-2.5 grid grid-cols-3 gap-2 text-xs tabular-nums">
                  <div>
                    <div className="text-[11px] text-[#6b7385]">Support / Low</div>
                    <div className="font-mono font-semibold text-[#1b8a4b]">
                      {idx.expectedLow != null ? idx.expectedLow.toLocaleString('en-IN') : '—'}
                    </div>
                  </div>
                  <div className="text-center">
                    <div className="text-[11px] text-[#6b7385]">Pivot / Pain</div>
                    <div className="font-mono font-semibold text-[#141a26]">
                      {idx.pivot != null ? idx.pivot.toLocaleString('en-IN') : '—'}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-[11px] text-[#6b7385]">Resist / High</div>
                    <div className="font-mono font-semibold text-[#c93348]">
                      {idx.expectedHigh != null ? idx.expectedHigh.toLocaleString('en-IN') : '—'}
                    </div>
                  </div>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 text-[11px] font-mono text-[#6b7385] tabular-nums">
                  <span>Put Wall {idx.support != null ? idx.support.toLocaleString('en-IN') : '—'}</span>
                  <span aria-hidden="true">·</span>
                  <span>Call Wall {idx.resistance != null ? idx.resistance.toLocaleString('en-IN') : '—'}</span>
                  <span aria-hidden="true">·</span>
                  <span>PCR {idx.pcrOi != null ? idx.pcrOi.toFixed(2) : '—'}</span>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Right 7 Columns: 3 Conditional Scenarios */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-7">
          <div className="border-b border-[#eef1f5] pb-2.5">
            <h3 className="font-display text-lg font-bold text-[#141a26]">Tomorrow&apos;s Playbook Scenarios</h3>
            <p className="text-xs text-[#6b7385]">
              If/then execution plans anchored to opening range and OI walls
            </p>
          </div>
          <div className="divide-y divide-[#eef1f5]">
            {data.scenarios.map((sc) => {
              const tone =
                sc.id === 'bull'
                  ? 'text-[#1b8a4b]'
                  : sc.id === 'bear'
                    ? 'text-[#c93348]'
                    : 'text-[#d97706]';
              return (
                <div key={sc.id} className="py-3.5">
                  <div className="flex items-baseline justify-between gap-2">
                    <div className={`text-xs font-bold ${tone}`}>{sc.label}</div>
                    <span className="font-mono text-xs font-bold tabular-nums text-[#141a26]">
                      {sc.probabilityPct}% odds
                    </span>
                  </div>
                  <div className="mt-1 text-xs font-semibold text-[#141a26]">{sc.trigger}</div>
                  <p className="mt-0.5 text-xs leading-relaxed text-[#525b6e]">{sc.expectation}</p>
                  <p className="mt-1 text-[11px] font-medium text-[#6b7385]">{sc.focus}</p>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* 4. AI News & Earnings Impact Brief */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4 sm:p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
          <div>
            <h3 className="flex items-center gap-2 font-display text-lg font-bold text-[#141a26]">
              <Newspaper className="h-4 w-4 text-[#1b8a4b]" />
              AI News &amp; Earnings Impact Summary
            </h3>
            <p className="text-xs text-[#6b7385]">
              Synthesized from {data.sourceNewsCount} macro/market headlines and {data.sourceEarningsCount} earnings/result items
            </p>
          </div>
          {data.aiSummary && (
            <span className="font-mono text-[11px] text-[#6b7385]">
              Generated {fmtAgo(data.aiSummary.generatedAt)}
            </span>
          )}
        </div>

        {data.aiError && !data.aiSummary && (
          <div className="mt-3 flex items-start gap-2 rounded-md border border-[#f2d7a4] bg-[#fff8eb] px-3.5 py-3 text-xs text-[#7a4b00]">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{data.aiError}</span>
          </div>
        )}

        {data.aiSummary && (
          <div className="mt-3 space-y-5">
            <p className="max-w-4xl text-sm leading-relaxed text-[#141a26]">
              {data.aiSummary.executiveSummary}
            </p>

            {/* News Impact Table */}
            {data.aiSummary.newsImpact.length > 0 && (
              <div>
                <div className="mb-2 text-xs font-bold text-[#141a26]">Macro &amp; Market News Impact</div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[640px] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#d9dee6] text-[11px] font-semibold text-[#6b7385]">
                        <th className="py-2 pr-3">Headline</th>
                        <th className="py-2 pr-3 whitespace-nowrap">Type</th>
                        <th className="py-2 pr-3 whitespace-nowrap">Impact</th>
                        <th className="py-2 pr-3">Sectors</th>
                        <th className="py-2">Tomorrow&apos;s Takeaway</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#eef1f5]">
                      {data.aiSummary.newsImpact.map((item, idx) => (
                        <tr key={idx} className="align-top hover:bg-[#f8f9fb]">
                          <td className="py-2.5 pr-3 font-medium text-[#141a26]">{item.headline}</td>
                          <td className="py-2.5 pr-3 text-[#6b7385] whitespace-nowrap">{item.category}</td>
                          <td className={`py-2.5 pr-3 font-semibold whitespace-nowrap ${signalTone(item.impact)}`}>
                            {signalLabel(item.impact)}
                          </td>
                          <td className="py-2.5 pr-3 text-[#525b6e]">
                            {item.sectors.length ? item.sectors.join(' · ') : 'Broad Market'}
                          </td>
                          <td className="py-2.5 text-[#525b6e]">{item.takeaway}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Earnings / Results Impact + Watch Points */}
            <div className="grid grid-cols-1 gap-4 border-t border-[#eef1f5] pt-4 lg:grid-cols-12">
              <div className="lg:col-span-7">
                <div className="mb-2 text-xs font-bold text-[#141a26]">Results &amp; Earnings Impact</div>
                {data.aiSummary.earningsImpact.length > 0 ? (
                  <div className="divide-y divide-[#eef1f5]">
                    {data.aiSummary.earningsImpact.map((item, idx) => (
                      <div key={idx} className="py-2.5">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <span className="text-xs font-bold text-[#141a26]">{item.companyOrTheme}</span>
                          <span className={`text-[11px] font-semibold ${signalTone(item.impact)}`}>
                            {signalLabel(item.impact)}
                          </span>
                        </div>
                        <p className="mt-0.5 text-xs leading-relaxed text-[#525b6e]">{item.takeaway}</p>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-[#6b7385]">No major earnings headlines reported in the latest feed.</p>
                )}
              </div>

              <div className="lg:col-span-5">
                <div className="mb-2 text-xs font-bold text-[#141a26]">Open Watch Points</div>
                <ul className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-[#525b6e]">
                  {data.aiSummary.watchPoints.map((pt, idx) => (
                    <li key={idx}>{pt}</li>
                  ))}
                </ul>
                {data.aiSummary.riskFlag && (
                  <div className="mt-3 rounded-md border border-[#f5c2c7] bg-[#fdf2f4] px-3 py-2 text-xs text-[#9b1c2c]">
                    <strong className="font-semibold">Key Risk:</strong> {data.aiSummary.riskFlag}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 5. Sector Focus Strip */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
          <div className="flex items-center gap-1.5 border-b border-[#eef1f5] pb-2 text-xs font-bold text-[#1b8a4b]">
            <TrendingUp className="h-3.5 w-3.5" />
            Leading Sectors to Watch for Continuation
          </div>
          <div className="divide-y divide-[#eef1f5]">
            {data.sectorFocus.bullish.map((sec) => (
              <div key={sec.name} className="flex items-center justify-between gap-2 py-2.5 text-xs">
                <div className="min-w-0">
                  <span className="font-semibold text-[#141a26]">{sec.name}</span>
                  <span className="mx-1.5 text-[#9aa3b2]" aria-hidden="true">·</span>
                  <button
                    type="button"
                    onClick={() => onSelectSymbol(sec.leader)}
                    className="font-mono font-semibold text-[#1b8a4b] hover:underline"
                  >
                    {sec.leader}
                  </button>
                </div>
                <span className={`font-mono font-bold tabular-nums ${moveTone(sec.avgPct)}`}>
                  {fmtPct(sec.avgPct)}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
          <div className="flex items-center gap-1.5 border-b border-[#eef1f5] pb-2 text-xs font-bold text-[#c93348]">
            <TrendingDown className="h-3.5 w-3.5" />
            Lagging Sectors to Watch for Weakness
          </div>
          <div className="divide-y divide-[#eef1f5]">
            {data.sectorFocus.bearish.map((sec) => (
              <div key={sec.name} className="flex items-center justify-between gap-2 py-2.5 text-xs">
                <div className="min-w-0">
                  <span className="font-semibold text-[#141a26]">{sec.name}</span>
                  <span className="mx-1.5 text-[#9aa3b2]" aria-hidden="true">·</span>
                  <button
                    type="button"
                    onClick={() => onSelectSymbol(sec.laggard)}
                    className="font-mono font-semibold text-[#c93348] hover:underline"
                  >
                    {sec.laggard}
                  </button>
                </div>
                <span className={`font-mono font-bold tabular-nums ${moveTone(sec.avgPct)}`}>
                  {fmtPct(sec.avgPct)}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <p className="text-[11px] text-[#6b7385]">
        Tomorrow&apos;s Outlook combines fixed rule-based scoring with AI synthesis of live news and earnings headlines for educational preparation. Automated Telegram delivery time is configured in <strong>Settings → Scanners &amp; Schedule</strong>.
      </p>
    </div>
  );
}
