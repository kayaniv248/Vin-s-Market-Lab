import crypto from 'crypto';
import type {
  ImpactNewsItem,
  TomorrowAiNewsSummary,
  TomorrowIndexRange,
  TomorrowOutlookPillar,
  TomorrowOutlookResponse,
  TomorrowScenario,
  TomorrowSignal,
  TomorrowVerdict,
} from '../src/types/market.ts';
import { getSmartMoneySnapshot } from './dataService.ts';
import { getGeminiClient } from './gemini.ts';
import { getOptionChain } from './options.ts';
import { getMarketPulse } from './pulse.ts';

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function roundInt(n: number): number {
  return Math.round(n);
}

function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function scoreToSignal(score: number): TomorrowSignal {
  if (score >= 15) return 'BULLISH';
  if (score <= -15) return 'BEARISH';
  return 'NEUTRAL';
}

function classifyVerdict(score: number): { verdict: TomorrowVerdict; label: string } {
  if (score >= 38) return { verdict: 'BULLISH', label: 'Bullish Continuation Bias' };
  if (score >= 14) return { verdict: 'MILDLY_BULLISH', label: 'Mildly Bullish · Buy Dips' };
  if (score <= -38) return { verdict: 'BEARISH', label: 'Bearish Pressure Bias' };
  if (score <= -14) return { verdict: 'MILDLY_BEARISH', label: 'Mildly Bearish · Sell Rallies' };
  return { verdict: 'SIDEWAYS', label: 'Range-Bound · Stock-Specific' };
}

function getIstParts(date = new Date()) {
  const ist = new Date(date.getTime() + 5.5 * 3600 * 1000);
  const dateStr = ist.toISOString().slice(0, 10);
  const day = ist.getUTCDay(); // 0=Sun .. 6=Sat
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const hhmm = ist.toISOString().slice(11, 16);
  const istLabel = `${date.toLocaleDateString('en-IN', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    timeZone: 'Asia/Kolkata',
  })} · ${hhmm} IST`;
  return { dateStr, day, mins, hhmm, istLabel };
}

function getNextTradingSessionLabel(now = new Date()): string {
  const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const day = ist.getUTCDay();

  // Move forward at least 1 calendar day if market has opened/closed on a weekday; if before 09:00 IST on a weekday, target is today's upcoming session
  const cursor = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
  if (!(day >= 1 && day <= 5 && mins < 9 * 60)) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  while (cursor.getUTCDay() === 0 || cursor.getUTCDay() === 6) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return cursor.toLocaleDateString('en-IN', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function scoreNewsBucket(items: ImpactNewsItem[]): {
  score: number;
  positive: number;
  negative: number;
  neutral: number;
} {
  if (!items.length) return { score: 0, positive: 0, negative: 0, neutral: 0 };
  let sum = 0;
  let positive = 0;
  let negative = 0;
  let neutral = 0;
  for (const item of items) {
    if (item.sentiment === 'positive') {
      sum += 1;
      positive += 1;
    } else if (item.sentiment === 'negative') {
      sum -= 1;
      negative += 1;
    } else {
      neutral += 1;
    }
  }
  const score = clamp(Math.round((sum / Math.max(items.length, 3)) * 100), -100, 100);
  return { score, positive, negative, neutral };
}

function computeProbabilities(
  compositeScore: number,
  vix: number | null
): { bullish: number; sideways: number; bearish: number } {
  const abs = Math.abs(compositeScore);
  // Higher VIX widens directional odds slightly; calm VIX keeps sideways odds higher
  const volBoost = vix != null ? clamp((vix - 14) * 1.1, -6, 10) : 0;
  let sideways = Math.round(clamp(50 - abs * 0.48 - volBoost, 16, 62));
  const remaining = 100 - sideways;
  const bullShare = clamp(0.5 + compositeScore / 130, 0.12, 0.88);
  let bullish = Math.round(remaining * bullShare);
  let bearish = 100 - sideways - bullish;
  if (bearish < 8) {
    const diff = 8 - bearish;
    bearish = 8;
    if (bullish >= sideways) bullish = Math.max(8, bullish - diff);
    else sideways = Math.max(12, sideways - diff);
  }
  if (bullish < 8) {
    const diff = 8 - bullish;
    bullish = 8;
    if (bearish >= sideways) bearish = Math.max(8, bearish - diff);
    else sideways = Math.max(12, sideways - diff);
  }
  return { bullish, sideways, bearish };
}

// ---------------------------------------------------------------------------
// Cached Gemini AI News & Earnings Impact Synthesis
// ---------------------------------------------------------------------------
interface AiCacheEntry {
  fingerprint: string;
  ts: number;
  summary: TomorrowAiNewsSummary;
}

const AI_CACHE_TTL_MS = 20 * 60 * 1000; // 20 minutes
let aiCache: AiCacheEntry | null = null;

function buildAiSchema() {
  return {
    type: 'object',
    properties: {
      executiveSummary: {
        type: 'string',
        description:
          '2-3 crisp plain-English sentences synthesizing how today’s NSE move, global cues, news headlines, and earnings shape tomorrow’s session outlook.',
      },
      newsImpact: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            headline: { type: 'string', description: 'Short cleaned headline from the input list.' },
            category: { type: 'string', description: 'One of Policy, Global, Macro, or Market.' },
            impact: { type: 'string', enum: ['POSITIVE', 'NEGATIVE', 'MIXED', 'NEUTRAL'] },
            sectors: {
              type: 'array',
              items: { type: 'string' },
              description: 'Up to 3 impacted NSE sectors (e.g., Banks, IT, Oil & Gas, Autos).',
            },
            takeaway: { type: 'string', description: 'One concise sentence on expected next-day impact.' },
          },
          required: ['headline', 'category', 'impact', 'sectors', 'takeaway'],
        },
        description: 'Top 4 most market-moving macro/policy/global/NSE news items from the provided headlines.',
      },
      earningsImpact: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            companyOrTheme: { type: 'string', description: 'Company name, order win, deal, or earnings theme.' },
            impact: { type: 'string', enum: ['POSITIVE', 'NEGATIVE', 'MIXED', 'WATCH'] },
            takeaway: { type: 'string', description: 'One concise sentence on expected stock/sector reaction tomorrow.' },
          },
          required: ['companyOrTheme', 'impact', 'takeaway'],
        },
        description: 'Up to 4 earnings, quarterly result, order win, or block deal takeaways from the provided headlines.',
      },
      watchPoints: {
        type: 'array',
        items: { type: 'string' },
        description: '3 concrete things to watch at the open tomorrow (levels, global triggers, sector cues).',
      },
      riskFlag: {
        type: 'string',
        description: 'One concise sentence naming the biggest risk that could invalidate tomorrow’s base outlook.',
      },
    },
    required: ['executiveSummary', 'newsImpact', 'earningsImpact', 'watchPoints', 'riskFlag'],
  };
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const m = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return m ? m[1].trim() : trimmed;
}

async function generateAiNewsAndEarningsSummary(input: {
  targetSessionLabel: string;
  compositeScore: number;
  verdictLabel: string;
  marketSnapshotText: string;
  macroNews: ImpactNewsItem[];
  earningsNews: ImpactNewsItem[];
  force: boolean;
}): Promise<{ summary: TomorrowAiNewsSummary | null; error: string | null }> {
  const ai = getGeminiClient();
  if (!ai) {
    return {
      summary: null,
      error: 'AI summary unavailable because GEMINI_API_KEY is not configured in Settings → Secrets.',
    };
  }

  const fingerprint = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        t: input.targetSessionLabel,
        m: input.macroNews.slice(0, 10).map((n) => n.title),
        e: input.earningsNews.slice(0, 8).map((n) => n.title),
        s: Math.round(input.compositeScore / 5),
      })
    )
    .digest('hex');

  if (!input.force && aiCache && aiCache.fingerprint === fingerprint && Date.now() - aiCache.ts < AI_CACHE_TTL_MS) {
    return { summary: aiCache.summary, error: null };
  }

  const macroLines = input.macroNews.slice(0, 10).map(
    (n, i) => `${i + 1}. [${n.category} | ${n.sentiment.toUpperCase()}] ${n.title} (${n.source})`
  );
  const earningsLines = input.earningsNews.slice(0, 8).map(
    (n, i) => `${i + 1}. [EARNINGS | ${n.sentiment.toUpperCase()}] ${n.title} (${n.source})`
  );

  const prompt = [
    `Target NSE Session: ${input.targetSessionLabel}`,
    `Rule-Based Outlook Score: ${input.compositeScore >= 0 ? '+' : ''}${input.compositeScore}/100 (${input.verdictLabel})`,
    '',
    'Live Market Snapshot:',
    input.marketSnapshotText,
    '',
    'Macro, Policy, Global & Market News Headlines:',
    macroLines.length ? macroLines.join('\n') : '(No recent headlines returned)',
    '',
    'Earnings, Results, Order Wins & Block Deal Headlines:',
    earningsLines.length ? earningsLines.join('\n') : '(No recent earnings/result headlines returned)',
  ].join('\n');

  try {
    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      input: prompt,
      system_instruction:
        'You are a disciplined Indian equity market analyst preparing a factual next-session outlook for NSE traders. ' +
        'Base every single statement strictly on the provided live metrics and headlines—never invent numbers, dates, companies, or results. ' +
        'Keep language concise, objective, and practical. Do not give guaranteed predictions or buy/sell investment advice; frame impacts as probable market reactions.',
      generation_config: { thinking_level: 'low' },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: buildAiSchema(),
      },
      store: false,
    });

    const rawText = interaction.output_text?.trim();
    if (!rawText) {
      return { summary: null, error: 'AI summary returned an empty response. Try refreshing again.' };
    }

    const parsed = JSON.parse(stripCodeFence(rawText));
    const summary: TomorrowAiNewsSummary = {
      executiveSummary: String(parsed.executiveSummary || '').trim(),
      newsImpact: Array.isArray(parsed.newsImpact)
        ? parsed.newsImpact.slice(0, 4).map((item: any) => ({
            headline: String(item?.headline || '').trim(),
            category: String(item?.category || 'Market').trim(),
            impact: ['POSITIVE', 'NEGATIVE', 'MIXED', 'NEUTRAL'].includes(item?.impact)
              ? item.impact
              : 'NEUTRAL',
            sectors: Array.isArray(item?.sectors)
              ? item.sectors.slice(0, 3).map((s: any) => String(s).trim()).filter(Boolean)
              : [],
            takeaway: String(item?.takeaway || '').trim(),
          }))
        : [],
      earningsImpact: Array.isArray(parsed.earningsImpact)
        ? parsed.earningsImpact.slice(0, 4).map((item: any) => ({
            companyOrTheme: String(item?.companyOrTheme || '').trim(),
            impact: ['POSITIVE', 'NEGATIVE', 'MIXED', 'WATCH'].includes(item?.impact)
              ? item.impact
              : 'WATCH',
            takeaway: String(item?.takeaway || '').trim(),
          }))
        : [],
      watchPoints: Array.isArray(parsed.watchPoints)
        ? parsed.watchPoints.slice(0, 4).map((w: any) => String(w).trim()).filter(Boolean)
        : [],
      riskFlag: String(parsed.riskFlag || '').trim(),
      generatedAt: new Date().toISOString(),
    };

    aiCache = { fingerprint, ts: Date.now(), summary };
    return { summary, error: null };
  } catch (err: any) {
    const msg = String(err?.message || 'Unknown Gemini API error');
    if (/403|PERMISSION_DENIED|API_KEY_INVALID/i.test(msg)) {
      return {
        summary: null,
        error: 'Gemini API rejected the key. Please check GEMINI_API_KEY in Settings → Secrets.',
      };
    }
    if (/429|RESOURCE_EXHAUSTED/i.test(msg)) {
      return {
        summary: null,
        error: 'Gemini API quota temporarily reached (429). Rule-based outlook is still live below.',
      };
    }
    return {
      summary: null,
      error: `AI news synthesis unavailable: ${msg.slice(0, 140)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Main Tomorrow's Market Outlook Builder
// ---------------------------------------------------------------------------
export async function getTomorrowOutlook(force = false): Promise<TomorrowOutlookResponse> {
  const [pulse, sm, niftyOc, bnfOc] = await Promise.all([
    getMarketPulse(force),
    getSmartMoneySnapshot(),
    getOptionChain('NIFTY').catch(() => null),
    getOptionChain('BANKNIFTY').catch(() => null),
  ]);

  const { istLabel } = getIstParts();
  const targetSessionLabel = getNextTradingSessionLabel();

  // ---- Pillar 1: Today's Market Movement (35%) ----
  const niftyIdx = sm.indices.find((i) => i.symbol === 'NIFTY');
  const bnfIdx = sm.indices.find((i) => i.symbol === 'BANKNIFTY');
  const niftyPct = niftyIdx?.pct ?? 0;
  const advances = sm.stocks.filter((s) => s.pct > 0).length;
  const totalStocks = sm.stocks.length || 1;
  const breadthPct = (advances / totalStocks) * 100;
  const latestFii = pulse.fiiDii.latest;
  const fiiCash = latestFii?.fiiCash ?? null;
  const diiCash = latestFii?.diiCash ?? null;
  const fiiFut = latestFii?.fiiIdxFut ?? null;
  const niftyPcr = niftyOc?.summary?.pcrOi ?? null;
  const vix = pulse.indiaVix.value;

  let domScore = 0;
  domScore += clamp(niftyPct * 28, -32, 32);
  domScore += clamp((breadthPct - 50) * 0.75, -24, 24);
  if (fiiCash != null && diiCash != null) {
    const netFlow = fiiCash + diiCash;
    domScore += clamp(netFlow / 180, -20, 20);
  }
  if (fiiFut != null) {
    domScore += clamp(fiiFut / 120, -10, 10);
  }
  if (niftyPcr != null) {
    domScore += clamp((niftyPcr - 1) * 45, -18, 18);
  }
  if (vix != null) {
    if (vix >= 20) domScore -= 12;
    else if (vix >= 17) domScore -= 5;
    else if (vix < 13) domScore += 5;
  }
  domScore = clamp(Math.round(domScore), -100, 100);

  const domDetails: string[] = [
    `NIFTY ${niftyPct >= 0 ? '+' : ''}${niftyPct.toFixed(2)}% · Breadth ${Math.round(breadthPct)}% advancing (${advances}/${sm.stocks.length})`,
  ];
  if (fiiCash != null || diiCash != null) {
    domDetails.push(
      `FII ${fiiCash != null ? `${fiiCash >= 0 ? '+' : ''}₹${Math.round(fiiCash).toLocaleString('en-IN')}Cr` : '—'} · DII ${diiCash != null ? `${diiCash >= 0 ? '+' : ''}₹${Math.round(diiCash).toLocaleString('en-IN')}Cr` : '—'}`
    );
  }
  if (niftyPcr != null || vix != null) {
    domDetails.push(
      `PCR ${niftyPcr != null ? niftyPcr.toFixed(2) : '—'} · India VIX ${vix != null ? vix.toFixed(2) : '—'} (${pulse.indiaVix.zone})`
    );
  }

  const domesticPillar: TomorrowOutlookPillar = {
    id: 'domestic',
    title: "Today's Market Movement",
    weightPct: 35,
    score: domScore,
    signal: scoreToSignal(domScore),
    headline:
      domScore >= 15
        ? 'Healthy domestic trend & positioning'
        : domScore <= -15
          ? 'Weak close or institutional supply'
          : 'Mixed domestic momentum & flows',
    details: domDetails,
  };

  // ---- Pillar 2: World Market Observation (25%) ----
  const findCue = (k: string) => pulse.globalCues.find((c) => c.key === k);
  const sp = findCue('sp500');
  const ndq = findCue('nasdaq');
  const dow = findCue('dow');
  const usfut = findCue('usfut');
  const nikkei = findCue('nikkei');
  const hs = findCue('hangseng');
  const crude = findCue('crude');
  const usdinr = findCue('usdinr');
  const us10y = findCue('us10y');
  const giftPct = pulse.giftNifty.impliedGapPct ?? pulse.giftNifty.pct;

  let globScore = 0;
  if (giftPct != null) globScore += clamp(giftPct * 42, -35, 35);
  const usMoves = [sp?.pct, ndq?.pct, dow?.pct, usfut?.pct].filter((x): x is number => x != null);
  if (usMoves.length) {
    const avgUs = usMoves.reduce((a, b) => a + b, 0) / usMoves.length;
    globScore += clamp(avgUs * 26, -28, 28);
  }
  const asiaMoves = [nikkei?.pct, hs?.pct].filter((x): x is number => x != null);
  if (asiaMoves.length) {
    const avgAsia = asiaMoves.reduce((a, b) => a + b, 0) / asiaMoves.length;
    globScore += clamp(avgAsia * 14, -15, 15);
  }
  if (crude?.pct != null) globScore += clamp(-crude.pct * 5.5, -14, 14);
  if (usdinr?.pct != null) globScore += clamp(-usdinr.pct * 16, -12, 12);
  if (us10y?.pct != null) globScore += clamp(-us10y.pct * 6, -10, 10);
  globScore = clamp(Math.round(globScore), -100, 100);

  const globDetails: string[] = [];
  if (pulse.giftNifty.price != null) {
    globDetails.push(
      `GIFT Nifty ${pulse.giftNifty.price.toLocaleString('en-IN')} (${giftPct != null ? `${giftPct >= 0 ? '+' : ''}${giftPct.toFixed(2)}%` : '—'})`
    );
  }
  if (sp?.pct != null || ndq?.pct != null) {
    globDetails.push(
      `S&P ${sp?.pct != null ? `${sp.pct >= 0 ? '+' : ''}${sp.pct.toFixed(2)}%` : '—'} · Nasdaq ${ndq?.pct != null ? `${ndq.pct >= 0 ? '+' : ''}${ndq.pct.toFixed(2)}%` : '—'}`
    );
  }
  if (crude?.price != null || usdinr?.price != null) {
    globDetails.push(
      `Brent ${crude?.price != null ? `$${crude.price.toFixed(1)}` : '—'} · USD/INR ${usdinr?.price != null ? `₹${usdinr.price.toFixed(2)}` : '—'}`
    );
  }

  const globalPillar: TomorrowOutlookPillar = {
    id: 'global',
    title: 'World Market Observation',
    weightPct: 25,
    score: globScore,
    signal: scoreToSignal(globScore),
    headline:
      globScore >= 15
        ? 'Supportive global & GIFT Nifty cues'
        : globScore <= -15
          ? 'Global macro or US handover headwinds'
          : 'Neutral overseas handover',
    details: globDetails.length ? globDetails : ['Awaiting updated global index quotes.'],
  };

  // ---- Pillar 3: News Impact (20%) ----
  const macroNews = pulse.news.filter((n) => n.category !== 'EARNINGS');
  const newsStats = scoreNewsBucket(macroNews);
  const newsPillar: TomorrowOutlookPillar = {
    id: 'news',
    title: 'News & Macro Impact',
    weightPct: 20,
    score: newsStats.score,
    signal: scoreToSignal(newsStats.score),
    headline: macroNews.length
      ? `${newsStats.positive} positive · ${newsStats.negative} negative · ${newsStats.neutral} neutral`
      : 'No fresh macro headlines',
    details: macroNews.slice(0, 2).map((n) => n.title),
  };

  // ---- Pillar 4: Results & Earnings Impact (20%) ----
  const earningsNews = pulse.news.filter((n) => n.category === 'EARNINGS');
  const earnStats = scoreNewsBucket(earningsNews);
  const earningsPillar: TomorrowOutlookPillar = {
    id: 'earnings',
    title: 'Results & Earnings Impact',
    weightPct: 20,
    score: earnStats.score,
    signal: scoreToSignal(earnStats.score),
    headline: earningsNews.length
      ? `${earningsNews.length} tracked · ${earnStats.positive} upbeat · ${earnStats.negative} cautious`
      : 'Quiet earnings newsflow',
    details: earningsNews.slice(0, 2).map((n) => n.title),
  };

  const pillars = [domesticPillar, globalPillar, newsPillar, earningsPillar];
  const compositeScore = clamp(
    Math.round(
      domesticPillar.score * 0.35 +
        globalPillar.score * 0.25 +
        newsPillar.score * 0.2 +
        earningsPillar.score * 0.2
    ),
    -100,
    100
  );
  const { verdict, label: verdictLabel } = classifyVerdict(compositeScore);
  const probabilities = computeProbabilities(compositeScore, vix);

  // ---- Expected Ranges (VIX 1-Day Move + Option OI Walls) ----
  const dailyVolPct = (vix != null && vix > 0 ? vix : 14) / Math.sqrt(252);
  const gapRatio = giftPct != null ? giftPct / 100 : null;

  const buildRange = (
    sym: 'NIFTY' | 'BANKNIFTY',
    spot: number | null,
    oc: Awaited<ReturnType<typeof getOptionChain>> | null
  ): TomorrowIndexRange => {
    if (spot == null || !Number.isFinite(spot)) {
      return {
        sym,
        spot: null,
        expectedGapPts: null,
        support: oc?.summary?.maxPutOiStrike ?? null,
        pivot: null,
        resistance: oc?.summary?.maxCallOiStrike ?? null,
        expectedLow: null,
        expectedHigh: null,
        pcrOi: oc?.summary?.pcrOi ?? null,
        maxPain: oc?.summary?.maxPain ?? null,
      };
    }
    const sigmaPts = spot * (dailyVolPct / 100);
    const expectedGapPts =
      sym === 'NIFTY' && pulse.giftNifty.impliedGapPts != null
        ? roundInt(pulse.giftNifty.impliedGapPts)
        : gapRatio != null
          ? roundInt(spot * gapRatio)
          : null;
    const pivot = roundInt(spot + (expectedGapPts ?? 0) * 0.5);
    const rawLow = roundInt(spot - sigmaPts);
    const rawHigh = roundInt(spot + sigmaPts);
    const putWall = oc?.summary?.maxPutOiStrike ?? null;
    const callWall = oc?.summary?.maxCallOiStrike ?? null;
    return {
      sym,
      spot: round1(spot),
      expectedGapPts,
      support: putWall,
      pivot,
      resistance: callWall,
      expectedLow: putWall != null && Math.abs(putWall - spot) <= sigmaPts * 2.2 ? Math.min(rawLow, putWall) : rawLow,
      expectedHigh: callWall != null && Math.abs(callWall - spot) <= sigmaPts * 2.2 ? Math.max(rawHigh, callWall) : rawHigh,
      pcrOi: oc?.summary?.pcrOi ?? null,
      maxPain: oc?.summary?.maxPain ?? null,
    };
  };

  const niftyRange = buildRange('NIFTY', niftyIdx?.ltp ?? niftyOc?.spot ?? null, niftyOc);
  const bnfRange = buildRange('BANKNIFTY', bnfIdx?.ltp ?? bnfOc?.spot ?? null, bnfOc);
  const indexRanges = [niftyRange, bnfRange];

  const sortedSectors = [...sm.groups].sort((a, b) => b.avgPct - a.avgPct);
  const bullishSectors = sortedSectors.slice(0, 3).map((g) => ({
    name: g.name,
    avgPct: g.avgPct,
    leader: g.leader,
  }));
  const bearishSectors = [...sortedSectors]
    .reverse()
    .slice(0, 3)
    .map((g) => ({
      name: g.name,
      avgPct: g.avgPct,
      laggard: g.laggard,
    }));

  const fmtLvl = (n: number | null) => (n != null ? n.toLocaleString('en-IN') : 'opening high/low');
  const scenarios: TomorrowScenario[] = [
    {
      id: 'bull',
      label: 'Bullish Scenario',
      probabilityPct: probabilities.bullish,
      trigger: `NIFTY sustains above ${fmtLvl(niftyRange.pivot)} and breaks first 15m ORB high`,
      expectation: `Move toward ${fmtLvl(niftyRange.resistance ?? niftyRange.expectedHigh)} resistance wall with expanding breadth.`,
      focus: bullishSectors.length
        ? `Watch leaders: ${bullishSectors.map((s) => s.name).join(', ')}`
        : 'Prioritize relative-strength sector leaders above VWAP.',
    },
    {
      id: 'base',
      label: 'Range-Bound Scenario',
      probabilityPct: probabilities.sideways,
      trigger: `NIFTY oscillates between ${fmtLvl(niftyRange.support ?? niftyRange.expectedLow)} and ${fmtLvl(niftyRange.resistance ?? niftyRange.expectedHigh)}`,
      expectation: 'Mean-reverting index action driven by Put/Call OI writers around Max Pain.',
      focus: 'Favor news/earnings stock setups over broad index chasing.',
    },
    {
      id: 'bear',
      label: 'Bearish Scenario',
      probabilityPct: probabilities.bearish,
      trigger: `NIFTY slips below ${fmtLvl(niftyRange.support ?? niftyRange.expectedLow)} Put wall on weak global/VIX spike`,
      expectation: `Test lower band near ${fmtLvl(niftyRange.expectedLow)} with supply on bounce retries.`,
      focus: bearishSectors.length
        ? `Cautious on: ${bearishSectors.map((s) => s.name).join(', ')}`
        : 'Keep sizes light and honor stop-losses strictly.',
    },
  ];

  // ---- Real Server-Side Gemini Synthesis of News & Earnings ----
  const marketSnapshotText = [
    `NIFTY Spot: ${niftyRange.spot ?? '—'} (${niftyPct >= 0 ? '+' : ''}${niftyPct.toFixed(2)}%) · Expected Range: ${niftyRange.expectedLow ?? '—'} – ${niftyRange.expectedHigh ?? '—'}`,
    `BANKNIFTY Spot: ${bnfRange.spot ?? '—'} · Put Wall: ${bnfRange.support ?? '—'} · Call Wall: ${bnfRange.resistance ?? '—'}`,
    `Breadth: ${advances}/${sm.stocks.length} advancing (${Math.round(breadthPct)}%)`,
    `India VIX: ${vix != null ? vix.toFixed(2) : '—'} (${pulse.indiaVix.zone}) · NIFTY PCR: ${niftyPcr != null ? niftyPcr.toFixed(2) : '—'}`,
    `FII Cash: ${fiiCash != null ? `₹${Math.round(fiiCash)} Cr` : '—'} · DII Cash: ${diiCash != null ? `₹${Math.round(diiCash)} Cr` : '—'} · FII Idx Fut: ${fiiFut != null ? `₹${Math.round(fiiFut)} Cr` : '—'}`,
    `Global: ${globDetails.join(' | ')}`,
    `Leading Sectors: ${bullishSectors.map((s) => `${s.name} (${s.avgPct >= 0 ? '+' : ''}${s.avgPct.toFixed(2)}%)`).join(', ') || '—'}`,
    `Lagging Sectors: ${bearishSectors.map((s) => `${s.name} (${s.avgPct >= 0 ? '+' : ''}${s.avgPct.toFixed(2)}%)`).join(', ') || '—'}`,
  ].join('\n');

  const aiResult = await generateAiNewsAndEarningsSummary({
    targetSessionLabel,
    compositeScore,
    verdictLabel,
    marketSnapshotText,
    macroNews,
    earningsNews,
    force,
  });

  return {
    updatedAt: new Date().toISOString(),
    targetSessionLabel,
    istTimeLabel: istLabel,
    verdict,
    verdictLabel,
    compositeScore,
    probabilities,
    pillars,
    indexRanges,
    scenarios,
    sectorFocus: {
      bullish: bullishSectors,
      bearish: bearishSectors,
    },
    sourceNewsCount: macroNews.length,
    sourceEarningsCount: earningsNews.length,
    aiSummary: aiResult.summary,
    aiError: aiResult.error,
  };
}

// ---------------------------------------------------------------------------
// Telegram Broadcast Formatter
// ---------------------------------------------------------------------------
export function buildTomorrowOutlookTelegramHtml(outlook: TomorrowOutlookResponse): string {
  const arrow =
    outlook.compositeScore >= 15 ? '🟢' : outlook.compositeScore <= -15 ? '🔴' : '🟡';
  const nifty = outlook.indexRanges[0];
  const bnf = outlook.indexRanges[1];

  const lines: string[] = [
    `<b>${arrow} Vin's Market · Tomorrow's Market Outlook</b>`,
    `<i>For ${escapeHtml(outlook.targetSessionLabel)} · Generated ${escapeHtml(outlook.istTimeLabel)}</i>`,
    '',
    `<b>Verdict:</b> ${escapeHtml(outlook.verdictLabel)} (Score <b>${outlook.compositeScore >= 0 ? '+' : ''}${outlook.compositeScore}/100</b>)`,
    `• Odds: Bullish <b>${outlook.probabilities.bullish}%</b> · Range <b>${outlook.probabilities.sideways}%</b> · Bearish <b>${outlook.probabilities.bearish}%</b>`,
    '',
    `<b>4-Pillar Rule Breakdown</b>`,
    ...outlook.pillars.map((p) => {
      const icon = p.signal === 'BULLISH' ? '🟢' : p.signal === 'BEARISH' ? '🔴' : '⚪';
      return `${icon} ${escapeHtml(p.title)} (${p.weightPct}%): <b>${p.score >= 0 ? '+' : ''}${p.score}</b>`;
    }),
  ];

  if (nifty?.spot != null) {
    lines.push(
      '',
      `<b>Expected Ranges</b>`,
      `• <b>NIFTY</b> ${nifty.spot.toLocaleString('en-IN')} · Range <b>${nifty.expectedLow?.toLocaleString('en-IN') ?? '—'}–${nifty.expectedHigh?.toLocaleString('en-IN') ?? '—'}</b> (Pivot ${nifty.pivot?.toLocaleString('en-IN') ?? '—'})`
    );
  }
  if (bnf?.spot != null) {
    lines.push(
      `• <b>BANKNIFTY</b> ${bnf.spot.toLocaleString('en-IN')} · Range <b>${bnf.expectedLow?.toLocaleString('en-IN') ?? '—'}–${bnf.expectedHigh?.toLocaleString('en-IN') ?? '—'}</b>`
    );
  }

  if (outlook.aiSummary) {
    lines.push('', `<b>AI News &amp; Earnings Brief</b>`, escapeHtml(outlook.aiSummary.executiveSummary));
    if (outlook.aiSummary.earningsImpact.length) {
      lines.push(
        '',
        `<b>Earnings / Results Impact</b>`,
        ...outlook.aiSummary.earningsImpact.slice(0, 3).map(
          (e) => `• <b>${escapeHtml(e.companyOrTheme)}</b> (${escapeHtml(e.impact)}): ${escapeHtml(e.takeaway)}`
        )
      );
    }
    if (outlook.aiSummary.riskFlag) {
      lines.push('', `<b>Key Risk:</b> ${escapeHtml(outlook.aiSummary.riskFlag)}`);
    }
  }

  lines.push('', `<i>Probability-based educational outlook — not investment advice.</i>`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Daily Weekday IST Scheduler (default 19:30 IST)
// ---------------------------------------------------------------------------
let outlookSchedulerStarted = false;
let lastOutlookRunKey: string | null = null;

function parseHhMm(raw: string | undefined, fallbackMins: number): { mins: number; label: string } {
  const s = String(raw || '').trim();
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
  if (!m) {
    const h = Math.floor(fallbackMins / 60);
    const min = fallbackMins % 60;
    return { mins: fallbackMins, label: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}` };
  }
  return { mins: Number(m[1]) * 60 + Number(m[2]), label: `${m[1]}:${m[2]}` };
}

export async function runDueTomorrowOutlookSchedule(
  cfg: { tomorrowOutlook: boolean; tomorrowOutlookTime?: string; telegramEnabled: boolean },
  sendOutlook: () => Promise<{ ok: boolean; error?: string }>
): Promise<boolean> {
  const { dateStr, day, mins } = getIstParts();
  if (day === 0 || day === 6) return false;
  if (!cfg.telegramEnabled || !cfg.tomorrowOutlook) return false;

  const target = parseHhMm(cfg.tomorrowOutlookTime, 19 * 60 + 30);
  const runKey = `${dateStr}@${target.label}`;
  if (mins >= target.mins && mins <= target.mins + 9 && lastOutlookRunKey !== runKey) {
    lastOutlookRunKey = runKey;
    await sendOutlook().catch(() => {});
    return true;
  }
  return false;
}

export function startTomorrowOutlookScheduler(
  getConfig: () => { tomorrowOutlook: boolean; tomorrowOutlookTime?: string; telegramEnabled: boolean },
  sendOutlook: () => Promise<{ ok: boolean; error?: string }>
) {
  if (outlookSchedulerStarted) return;
  outlookSchedulerStarted = true;

  setInterval(() => {
    runDueTomorrowOutlookSchedule(getConfig(), sendOutlook).catch(() => {});
  }, 30000);
}
