import type {
  FiiDiiDayRow,
  GiftNiftySnapshot,
  GlobalCueGroup,
  GlobalCueItem,
  ImpactNewsItem,
  ImpactSentiment,
  MarketCalendarEvent,
  MarketPulseResponse,
  MarketRegimeCriterion,
} from '../src/types/market.ts';
import { getSmartMoneySnapshot, getMarketStatus } from './dataService.ts';
import { getOptionChain } from './options.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

interface CacheEntry<T> {
  ts: number;
  data: T;
}

const MAX_PULSE_CACHE_ENTRIES = 120;
const MAX_PULSE_CACHE_AGE_MS = 6 * 60 * 60 * 1000;
const cache = new Map<string, CacheEntry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();

setInterval(() => {
  const now = Date.now();
  for (const [k, entry] of cache.entries()) {
    if (now - entry.ts > MAX_PULSE_CACHE_AGE_MS) cache.delete(k);
  }
}, 10 * 60 * 1000).unref();

async function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const hit = cache.get(key) as CacheEntry<T> | undefined;
  if (hit && Date.now() - hit.ts < ttlMs) return hit.data;
  const running = inflight.get(key) as Promise<T> | undefined;
  if (running) return running;
  const p = fn()
    .then((data) => {
      if (cache.has(key)) cache.delete(key);
      else if (cache.size >= MAX_PULSE_CACHE_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      cache.set(key, { ts: Date.now(), data });
      inflight.delete(key);
      return data;
    })
    .catch((err) => {
      inflight.delete(key);
      if (hit) return hit.data;
      throw err;
    });
  inflight.set(key, p);
  return p;
}

function parseNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string') return null;
  const cleaned = v.replace(/,/g, '').trim();
  if (!cleaned || cleaned === '-' || cleaned === '--') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ---------------------------------------------------------------------------
// 1. Live GIFT Nifty (Moneycontrol __NEXT_DATA__)
// ---------------------------------------------------------------------------
async function fetchGiftNiftyRaw(): Promise<Omit<GiftNiftySnapshot, 'niftySpot' | 'impliedGapPts' | 'impliedGapPct'>> {
  try {
    const res = await fetch('https://www.moneycontrol.com/live-index/gift-nifty?symbol=in%3Bgsx', {
      headers: { 'User-Agent': UA, Accept: 'text/html' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!m) throw new Error('Missing GIFT Nifty payload');
    const nd = JSON.parse(m[1]);
    const sd = nd?.props?.pageProps?.consumptionData?.stockData;
    if (!sd) throw new Error('Missing GIFT Nifty stockData');

    const price = parseNum(sd.lastprice);
    const prevClose = parseNum(sd.prevclose);
    const change = parseNum(sd.change) ?? (price != null && prevClose != null ? round2(price - prevClose) : null);
    const pct =
      parseNum(sd.percentchange) ??
      (price != null && prevClose && prevClose > 0 ? round2(((price - prevClose) / prevClose) * 100) : null);

    return {
      price,
      prevClose,
      change,
      pct,
      open: parseNum(sd.open),
      high: parseNum(sd.high),
      low: parseNum(sd.low),
      lastUpdated: typeof sd.lastupdated === 'string' ? sd.lastupdated : null,
    };
  } catch {
    return {
      price: null,
      prevClose: null,
      change: null,
      pct: null,
      open: null,
      high: null,
      low: null,
      lastUpdated: null,
    };
  }
}

// ---------------------------------------------------------------------------
// 2. Live Global Cues & India VIX (Yahoo Finance v8 chart)
// ---------------------------------------------------------------------------
interface YahooQuote {
  price: number | null;
  prev: number | null;
  chg: number | null;
  pct: number | null;
}

async function fetchYahooQuote(sym: string): Promise<YahooQuote> {
  try {
    const res = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=5d`,
      {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(7000),
      }
    );
    if (!res.ok) return { price: null, prev: null, chg: null, pct: null };
    const json = await res.json();
    const result = json?.chart?.result?.[0];
    const meta = result?.meta;
    const closes: number[] = (result?.indicators?.quote?.[0]?.close || []).filter(
      (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
    );
    const price =
      typeof meta?.regularMarketPrice === 'number'
        ? meta.regularMarketPrice
        : closes.length > 0
          ? closes[closes.length - 1]
          : null;
    const prev =
      typeof meta?.chartPreviousClose === 'number' && closes.length <= 1
        ? meta.chartPreviousClose
        : closes.length >= 2
          ? closes[closes.length - 2]
          : typeof meta?.previousClose === 'number'
            ? meta.previousClose
            : typeof meta?.chartPreviousClose === 'number'
              ? meta.chartPreviousClose
              : null;

    if (price == null) return { price: null, prev: null, chg: null, pct: null };
    const chg = prev != null ? round2(price - prev) : null;
    const pct = prev != null && prev > 0 ? round2(((price - prev) / prev) * 100) : null;
    return { price: round2(price), prev: prev != null ? round2(prev) : null, chg, pct };
  } catch {
    return { price: null, prev: null, chg: null, pct: null };
  }
}

interface CueSpec {
  key: string;
  label: string;
  sym: string;
  group: GlobalCueGroup;
  unit?: string;
  impactFn: (pct: number | null, price: number | null) => { text: string; tone: ImpactSentiment };
}

const GLOBAL_CUE_SPECS: CueSpec[] = [
  {
    key: 'sp500',
    label: 'S&P 500',
    sym: '^GSPC',
    group: 'us',
    impactFn: (pct) => {
      if (pct == null) return { text: 'Global large-cap risk appetite benchmark for FII flows.', tone: 'neutral' };
      if (pct >= 0.4) return { text: 'Risk-on US close supports FII buying in Nifty large-caps.', tone: 'positive' };
      if (pct <= -0.5) return { text: 'Weak US close can trigger early FII risk-off selling.', tone: 'negative' };
      return { text: 'Flat US handover — domestic flows will drive Nifty.', tone: 'neutral' };
    },
  },
  {
    key: 'nasdaq',
    label: 'Nasdaq 100 / Comp',
    sym: '^IXIC',
    group: 'us',
    impactFn: (pct) => {
      if (pct == null) return { text: 'Direct cue for Indian IT majors (TCS, INFY, HCLTECH).', tone: 'neutral' };
      if (pct >= 0.5) return { text: 'Tech rally is a direct tailwind for Nifty IT stocks.', tone: 'positive' };
      if (pct <= -0.6) return { text: 'US tech weakness pressures Nifty IT & mid-cap tech.', tone: 'negative' };
      return { text: 'Steady US tech — stock-specific action in Nifty IT.', tone: 'neutral' };
    },
  },
  {
    key: 'dow',
    label: 'Dow Jones',
    sym: '^DJI',
    group: 'us',
    impactFn: (pct) => {
      if (pct == null) return { text: 'Broad US industrial & banking sentiment cue.', tone: 'neutral' };
      if (pct >= 0.4) return { text: 'Constructive global cyclicals & financials backdrop.', tone: 'positive' };
      if (pct <= -0.5) return { text: 'Defensive global tone — watch Metals & Banks.', tone: 'negative' };
      return { text: 'Muted Dow move — neutral opening handover.', tone: 'neutral' };
    },
  },
  {
    key: 'usfut',
    label: 'S&P 500 Futures',
    sym: 'ES=F',
    group: 'us',
    impactFn: (pct) => {
      if (pct == null) return { text: 'Live overnight US futures signal during Indian hours.', tone: 'neutral' };
      if (pct >= 0.25) return { text: 'Green US futures aid intraday Nifty dip-buying.', tone: 'positive' };
      if (pct <= -0.25) return { text: 'Red US futures can cap afternoon rallies in NSE.', tone: 'negative' };
      return { text: 'Calm US futures — low overnight global friction.', tone: 'neutral' };
    },
  },
  {
    key: 'nikkei',
    label: 'Nikkei 225',
    sym: '^N225',
    group: 'asia',
    impactFn: (pct) => {
      if (pct == null) return { text: 'Morning Asian risk-on / risk-off gauge.', tone: 'neutral' };
      if (pct >= 0.5) return { text: 'Strong Asia morning tone supports positive NSE open.', tone: 'positive' };
      if (pct <= -0.5) return { text: 'Soft Asian session signals cautious opening breadth.', tone: 'negative' };
      return { text: 'Range-bound Asia session.', tone: 'neutral' };
    },
  },
  {
    key: 'hangseng',
    label: 'Hang Seng',
    sym: '^HSI',
    group: 'asia',
    impactFn: (pct) => {
      if (pct == null) return { text: 'China/HK proxy affecting Indian Metals & EM flows.', tone: 'neutral' };
      if (pct >= 0.7) return { text: 'China rebound lifts Nifty Metals (TATASTEEL, HINDALCO).', tone: 'positive' };
      if (pct <= -0.7) return { text: 'HK sell-off can weigh on Metals & commodity plays.', tone: 'negative' };
      return { text: 'Balanced EM Asian flow.', tone: 'neutral' };
    },
  },
  {
    key: 'crude',
    label: 'Brent Crude',
    sym: 'BZ=F',
    group: 'macro',
    unit: '$',
    impactFn: (pct, price) => {
      if (pct == null) return { text: 'India imports 85% crude — lower oil boosts margins.', tone: 'neutral' };
      if (pct <= -1.0 || (price != null && price < 75)) {
        return { text: 'Cooling crude boosts OMCs, Paints, Tyres, Cement & Aviation.', tone: 'positive' };
      }
      if (pct >= 1.5 || (price != null && price >= 90)) {
        return { text: 'Elevated/rising crude hurts OMCs, Paints, Aviation & CAD.', tone: 'negative' };
      }
      return { text: 'Contained crude — neutral inflation impact on India.', tone: 'neutral' };
    },
  },
  {
    key: 'usdinr',
    label: 'USD / INR',
    sym: 'USDINR=X',
    group: 'macro',
    unit: '₹',
    impactFn: (pct) => {
      if (pct == null) return { text: 'Rupee trend impacts FII returns, IT & Pharma margins.', tone: 'neutral' };
      if (pct >= 0.25) return { text: 'Weaker Rupee helps IT/Pharma exports, pressures Banks/FIIs.', tone: 'negative' };
      if (pct <= -0.25) return { text: 'Stronger Rupee attracts FII inflows & eases import bills.', tone: 'positive' };
      return { text: 'Stable Rupee — comfortable for FII allocation.', tone: 'neutral' };
    },
  },
  {
    key: 'gold',
    label: 'Gold (COMEX)',
    sym: 'GC=F',
    group: 'macro',
    unit: '$',
    impactFn: (pct) => {
      if (pct == null) return { text: 'Safe-haven hedge & cue for Titan / Muthoot / Manappuram.', tone: 'neutral' };
      if (pct >= 1.0) return { text: 'Safe-haven bid rising — positive for Gold financiers.', tone: 'neutral' };
      if (pct <= -1.0) return { text: 'Cooling safe-haven demand favors risk-on equities.', tone: 'positive' };
      return { text: 'Steady Gold prices — balanced risk sentiment.', tone: 'neutral' };
    },
  },
  {
    key: 'us10y',
    label: 'US 10Y Yield',
    sym: '^TNX',
    group: 'macro',
    unit: '%',
    impactFn: (pct, price) => {
      if (price == null) return { text: 'High US bond yields pull FII money out of emerging markets.', tone: 'neutral' };
      if ((pct != null && pct <= -1.5) || price < 4.2) {
        return { text: 'Softening US yields support FII inflows into Indian equities.', tone: 'positive' };
      }
      if ((pct != null && pct >= 1.5) || price >= 4.75) {
        return { text: 'High US yields create FII outflow pressure on Banks & IT.', tone: 'negative' };
      }
      return { text: 'Yields stable — watch for Fed/CPI spikes.', tone: 'neutral' };
    },
  },
];

// ---------------------------------------------------------------------------
// 3. Live FII / DII Cash & Derivatives Flow (Moneycontrol __NEXT_DATA__)
// ---------------------------------------------------------------------------
async function fetchFiiDiiActivity(): Promise<{
  updatedLabel: string | null;
  rows: FiiDiiDayRow[];
}> {
  try {
    const res = await fetch('https://www.moneycontrol.com/stocks/marketstats/fii_dii_activity/index.php', {
      headers: { 'User-Agent': UA, Accept: 'text/html' },
      signal: AbortSignal.timeout(9000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!m) throw new Error('Missing FII/DII payload');
    const nd = JSON.parse(m[1]);
    const list = nd?.props?.pageProps?.FiiDiiData?.fiiDiiData;
    if (!Array.isArray(list)) return { updatedLabel: null, rows: [] };

    const rows: FiiDiiDayRow[] = [];
    for (const item of list.slice(0, 10)) {
      const fiiCash = parseNum(item.fiiCM);
      const diiCash = parseNum(item.diiCM);
      if (fiiCash == null && diiCash == null) continue;
      const f = fiiCash ?? 0;
      const d = diiCash ?? 0;
      rows.push({
        date: String(item.date || ''),
        label: String(item.fDate || item.date || ''),
        fiiCash: round2(f),
        diiCash: round2(d),
        netCash: round2(f + d),
        fiiIdxFut: parseNum(item.fiiIdxFut),
        fiiIdxOpt: parseNum(item.fiiIdxOpt),
        fiiStkFut: parseNum(item.fiiStkFut),
        niftyClose: parseNum(item.niftyClose),
        niftyPct: parseNum(item.niftyChangePer),
      });
    }

    return {
      updatedLabel: rows[0]?.label || null,
      rows,
    };
  } catch {
    return { updatedLabel: null, rows: [] };
  }
}

// ---------------------------------------------------------------------------
// 4. Categorized India Market-Moving News & Sector Impact Tagger
// ---------------------------------------------------------------------------
function stripCdata(s: string): string {
  return s.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function detectSectors(title: string): string[] {
  const t = title.toLowerCase();
  const sectors: string[] = [];
  if (/\b(rbi|bank|banking|nbfc|credit|repo rate|hdfc|icici|sbi|axis|kotak|fii)\b/.test(t)) sectors.push('Banks & Financials');
  if (/\b(it |tech|nasdaq|tcs|infosys|wipro|hcl|software|ai |rupee|usd\/inr)\b/.test(t)) sectors.push('IT');
  if (/\b(crude|oil|brent|opec|ongc|bpcl|hpcl|ioc|reliance|gas|energy|power|solar)\b/.test(t)) sectors.push('Energy & OMCs');
  if (/\b(pharma|usfda|drug|hospital|cipla|sun pharma|lupin|healthcare)\b/.test(t)) sectors.push('Pharma');
  if (/\b(auto|ev |maruti|tata motors|mahindra|bajaj|hero|tyre)\b/.test(t)) sectors.push('Auto');
  if (/\b(defence|defense|hal|bel|mazagon|railway|infra|l&t|order win|contract)\b/.test(t)) sectors.push('Defence & Infra');
  if (/\b(steel|metal|copper|aluminium|hindalco|vedanta|china|iron ore)\b/.test(t)) sectors.push('Metals');
  if (/\b(fmcg|consumer|monsoon|inflation|cpi|itc|hul|nestle)\b/.test(t)) sectors.push('FMCG');
  if (/\b(fed|fomc|yield|tariff|us cpi|dow|s&p|global|geopolit|war|sanction)\b/.test(t)) {
    if (sectors.length === 0) sectors.push('Broad Nifty');
  }
  return sectors.length > 0 ? sectors.slice(0, 3) : ['Broad Nifty'];
}

function detectSentiment(title: string): ImpactSentiment {
  const t = title.toLowerCase();
  const pos = /\b(rally|surge|jump|gain|cut rate|rate cut|beats|order win|upgrade|inflow|buying|bullish|record high|cooling|easing|strong|profit rises|profit jumps|approval)\b/.test(t);
  const neg = /\b(crash|plunge|slump|fall|drop|sink|outflow|selling|bearish|tariff|war|strike|spike in crude|oil surges|rate hike|hawkish|downgrade|penalty|loss|weak|miss|sell-off)\b/.test(t);
  if (pos && !neg) return 'positive';
  if (neg && !pos) return 'negative';
  return 'neutral';
}

async function fetchRssBucket(
  query: string,
  category: ImpactNewsItem['category'],
  limit = 6
): Promise<ImpactNewsItem[]> {
  try {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(`${query} when:4d`)}&hl=en-IN&gl=IN&ceid=IN:en`;
    const res = await fetch(url, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const items: ImpactNewsItem[] = [];
    const rx = /<item>([\s\S]*?)<\/item>/g;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(xml)) !== null && items.length < limit) {
      const block = m[1];
      const titleRaw = block.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '';
      const linkRaw = block.match(/<link>([\s\S]*?)<\/link>/)?.[1] || '';
      const pubRaw = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || '';
      const srcRaw = block.match(/<source[^>]*>([\s\S]*?)<\/source>/)?.[1] || '';

      let title = decodeXmlEntities(stripCdata(titleRaw));
      let source = decodeXmlEntities(stripCdata(srcRaw));
      if (!source && title.includes(' - ')) {
        const idx = title.lastIndexOf(' - ');
        source = title.slice(idx + 3).trim();
        title = title.slice(0, idx).trim();
      } else if (source && title.endsWith(` - ${source}`)) {
        title = title.slice(0, -(source.length + 3)).trim();
      }
      if (!title) continue;

      const parsedDate = pubRaw ? new Date(pubRaw) : null;
      const isoTime = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : new Date().toISOString();

      items.push({
        title,
        source: source || 'Market Wire',
        link: decodeXmlEntities(stripCdata(linkRaw)),
        time: isoTime,
        category,
        sectors: detectSectors(title),
        sentiment: detectSentiment(title),
      });
    }
    return items;
  } catch {
    return [];
  }
}

async function fetchCategorizedIndiaNews(): Promise<ImpactNewsItem[]> {
  const [policy, earnings, globalNews, markets] = await Promise.all([
    fetchRssBucket('RBI OR "US Fed" OR FOMC OR "India CPI" OR inflation OR repo rate stock market', 'POLICY', 6),
    fetchRssBucket('NSE stock "order win" OR "block deal" OR "Q3" OR "Q4" OR earnings OR results India', 'EARNINGS', 6),
    fetchRssBucket('"Brent crude" OR "USD INR" OR "GIFT Nifty" OR Wall Street OR Nasdaq impact India market', 'GLOBAL', 6),
    fetchRssBucket('Nifty Sensex FII DII NSE market today', 'MARKETS', 6),
  ]);

  const seen = new Set<string>();
  const merged = [...policy, ...globalNews, ...earnings, ...markets]
    .filter((item) => {
      const k = item.title.toLowerCase().slice(0, 56);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime());

  return merged.slice(0, 20);
}

// ---------------------------------------------------------------------------
// 5. High-Impact NSE Expiry & Macro Event Calendar (Dynamic, Always Upcoming)
// ---------------------------------------------------------------------------
function toIstDateOnly(d = new Date()): Date {
  const istStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
  return new Date(`${istStr}T00:00:00Z`);
}

function fmtShortDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-IN', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    timeZone: 'UTC',
  });
}

function buildUpcomingCalendar(niftyExpiries: string[]): MarketCalendarEvent[] {
  const today = toIstDateOnly();
  const todayMs = today.getTime();
  const events: MarketCalendarEvent[] = [];

  const pushEvent = (
    id: string,
    iso: string,
    title: string,
    category: MarketCalendarEvent['category'],
    impact: MarketCalendarEvent['impact'],
    detail: string
  ) => {
    const dt = new Date(`${iso}T00:00:00Z`);
    if (Number.isNaN(dt.getTime())) return;
    const daysAway = Math.round((dt.getTime() - todayMs) / 86400000);
    if (daysAway < 0 || daysAway > 45) return;
    events.push({
      id,
      date: iso,
      dateLabel: fmtShortDate(iso),
      daysAway,
      title,
      category,
      impact,
      detail,
    });
  };

  // Real upcoming NSE NIFTY expiries from Upstox option chain (identify monthly = last expiry in that month)
  const sortedExps = [...niftyExpiries].sort();
  const lastInMonth = new Map<string, string>();
  for (const exp of sortedExps) {
    lastInMonth.set(exp.slice(0, 7), exp);
  }
  for (const exp of sortedExps.slice(0, 5)) {
    const isMonthly = lastInMonth.get(exp.slice(0, 7)) === exp;
    pushEvent(
      `exp-${exp}`,
      exp,
      isMonthly ? 'NSE Monthly F&O Expiry (NIFTY & Stock Options)' : 'NIFTY Weekly Option Expiry',
      'EXPIRY',
      isMonthly ? 'HIGH' : 'MEDIUM',
      isMonthly
        ? 'Stock + Index F&O settlement — expect sharp gamma moves, rollovers & OI unwinding.'
        : 'Intraday pin risk near Max Pain & rapid option theta decay after 1:30 PM IST.'
    );
  }

  // Recurring monthly India & US macro releases (computed dynamically for current & next month)
  const yr = today.getUTCFullYear();
  const mo = today.getUTCMonth();

  for (let offset = 0; offset <= 1; offset++) {
    const mDate = new Date(Date.UTC(yr, mo + offset, 1));
    const y = mDate.getUTCFullYear();
    const m = mDate.getUTCMonth(); // 0-indexed
    const pad = (n: number) => String(n).padStart(2, '0');
    const ym = `${y}-${pad(m + 1)}`;

    // India CPI Inflation (MoSPI releases around 12th of every month at 4:00 PM IST)
    const cpiDay = new Date(Date.UTC(y, m, 12));
    if (cpiDay.getUTCDay() === 6) cpiDay.setUTCDate(14);
    if (cpiDay.getUTCDay() === 0) cpiDay.setUTCDate(13);
    pushEvent(
      `in-cpi-${ym}`,
      cpiDay.toISOString().slice(0, 10),
      'India CPI Inflation Release (MoSPI)',
      'INDIA_MACRO',
      'HIGH',
      'Directly shapes RBI rate-cut odds — key trigger for BankNifty, NBFCs & Realty.'
    );

    // US CPI Inflation (BLS releases ~12th-15th monthly at 6:00 PM IST)
    const usCpi = new Date(Date.UTC(y, m, 13));
    if (usCpi.getUTCDay() === 6) usCpi.setUTCDate(15);
    if (usCpi.getUTCDay() === 0) usCpi.setUTCDate(14);
    pushEvent(
      `us-cpi-${ym}`,
      usCpi.toISOString().slice(0, 10),
      'US CPI Inflation Window (BLS)',
      'US_MACRO',
      'HIGH',
      'Moves US 10Y yields & Dollar Index — overnight gap trigger for GIFT Nifty & IT.'
    );

    // US Payrolls (NFP — first Friday of the month)
    const firstOfMonth = new Date(Date.UTC(y, m, 1));
    const daysToFri = (5 - firstOfMonth.getUTCDay() + 7) % 7;
    const nfpDate = new Date(Date.UTC(y, m, 1 + daysToFri));
    pushEvent(
      `us-nfp-${ym}`,
      nfpDate.toISOString().slice(0, 10),
      'US Non-Farm Payrolls (Jobs Data)',
      'US_MACRO',
      'MEDIUM',
      'Strong/weak US jobs shift Fed rate path and global equity risk appetite.'
    );

    // RBI MPC Bi-Monthly Policy (Feb, Apr, Jun, Aug, Oct, Dec — typically 1st Friday / ~6th-8th)
    if (m % 2 === 1) {
      const rbiDate = new Date(Date.UTC(y, m, 6));
      if (rbiDate.getUTCDay() === 6) rbiDate.setUTCDate(8);
      if (rbiDate.getUTCDay() === 0) rbiDate.setUTCDate(7);
      pushEvent(
        `rbi-mpc-${ym}`,
        rbiDate.toISOString().slice(0, 10),
        'RBI Monetary Policy (MPC) Decision Window',
        'RBI',
        'HIGH',
        'Repo rate & liquidity commentary — high volatility in BankNifty, PSU Banks & Auto.'
      );
    }

    // US FOMC Rate Decision (Jan, Mar, May, Jun, Jul, Sep, Nov, Dec — mid-month Wednesday)
    if ([0, 2, 4, 5, 6, 8, 10, 11].includes(m)) {
      const mid = new Date(Date.UTC(y, m, 14));
      const daysToWed = (3 - mid.getUTCDay() + 7) % 7;
      const fomc = new Date(Date.UTC(y, m, 14 + daysToWed));
      pushEvent(
        `us-fomc-${ym}`,
        fomc.toISOString().slice(0, 10),
        'US Federal Reserve (FOMC) Policy Window',
        'US_MACRO',
        'HIGH',
        'Global liquidity event — watch overnight IV spike and next-morning Nifty opening gap.'
      );
    }
  }

  return events.sort((a, b) => a.daysAway - b.daysAway || (a.impact === 'HIGH' ? -1 : 1)).slice(0, 8);
}

// ---------------------------------------------------------------------------
// 6. Combine into Complete Market Pulse + Regime Criteria Verdict
// ---------------------------------------------------------------------------
function classifyVix(vix: number | null): {
  zone: 'CALM' | 'NORMAL' | 'ELEVATED' | 'FEAR';
  guidance: string;
} {
  if (vix == null) return { zone: 'NORMAL', guidance: 'Volatility gauge updating.' };
  if (vix < 13) return { zone: 'CALM', guidance: 'Low volatility — smooth trends, tighter stop-losses work well.' };
  if (vix <= 17) return { zone: 'NORMAL', guidance: 'Healthy intraday swings — standard position sizing.' };
  if (vix <= 21) return { zone: 'ELEVATED', guidance: 'Choppy swings & wider spreads — cut lot size by 25–30%.' };
  return { zone: 'FEAR', guidance: 'High volatility spike — widen stops, trade half size or hedge.' };
}

export async function getMarketPulse(force = false): Promise<MarketPulseResponse> {
  if (force) {
    cache.delete('pulse_bundle');
    cache.delete('fii_dii');
    cache.delete('impact_news');
  }

  const [giftRaw, vixQuote, globalQuotes, fiiDiiRaw, news, sm, niftyOc] = await Promise.all([
    cached('gift_nifty', 60_000, fetchGiftNiftyRaw),
    cached('india_vix', 60_000, () => fetchYahooQuote('^INDIAVIX')),
    cached('global_cues', 90_000, async () =>
      Promise.all(
        GLOBAL_CUE_SPECS.map(async (spec) => {
          const q = await fetchYahooQuote(spec.sym);
          const impact = spec.impactFn(q.pct, q.price);
          return {
            key: spec.key,
            label: spec.label,
            group: spec.group,
            price: q.price,
            prev: q.prev,
            chg: q.chg,
            pct: q.pct,
            unit: spec.unit,
            indiaImpact: impact.text,
            impactTone: impact.tone,
          } satisfies GlobalCueItem;
        })
      )
    ),
    cached('fii_dii', 15 * 60_000, fetchFiiDiiActivity),
    cached('impact_news', 10 * 60_000, fetchCategorizedIndiaNews),
    getSmartMoneySnapshot().catch(() => null),
    getOptionChain('NIFTY').catch(() => null),
  ]);

  const niftyIdx = sm?.indices.find((i) => i.symbol === 'NIFTY');
  const niftySpot = niftyIdx?.ltp ?? niftyOc?.spot ?? null;
  const impliedGapPts =
    giftRaw.price != null && niftySpot != null ? round2(giftRaw.price - niftySpot) : giftRaw.change;
  const impliedGapPct =
    impliedGapPts != null && niftySpot && niftySpot > 0
      ? round2((impliedGapPts / niftySpot) * 100)
      : giftRaw.pct;

  const giftNifty: GiftNiftySnapshot = {
    ...giftRaw,
    niftySpot,
    impliedGapPts,
    impliedGapPct,
  };

  const vixInfo = classifyVix(vixQuote.price);

  const fiiRows = fiiDiiRaw.rows;
  const latestFii = fiiRows[0] ?? null;
  const last5 = fiiRows.slice(0, 5);
  const fiveDayFiiCash = round2(last5.reduce((s, r) => s + r.fiiCash, 0));
  const fiveDayDiiCash = round2(last5.reduce((s, r) => s + r.diiCash, 0));
  const fiveDayNetCash = round2(fiveDayFiiCash + fiveDayDiiCash);

  // Market Regime & Criteria Checklist (5 real institutional rules)
  const criteria: MarketRegimeCriterion[] = [];
  let score = 0;
  const maxScore = 5;

  // Rule 1: India VIX
  if (vixQuote.price != null) {
    const vixBull = vixQuote.price < 15.5;
    const vixWarn = vixQuote.price > 19;
    if (vixBull) score += 1;
    else if (!vixWarn) score += 0.5;
    criteria.push({
      id: 'vix',
      label: 'India VIX Volatility',
      value: `${vixQuote.price.toFixed(2)} (${vixInfo.zone})`,
      status: vixBull ? 'bullish' : vixWarn ? 'caution' : 'neutral',
      note: vixInfo.guidance,
    });
  }

  // Rule 2: GIFT Nifty / Pre-Market Cue
  if (giftNifty.price != null) {
    const gp = giftNifty.pct ?? 0;
    const gBull = gp >= 0.2;
    const gBear = gp <= -0.35;
    if (gBull) score += 1;
    else if (!gBear) score += 0.5;
    criteria.push({
      id: 'gift',
      label: 'GIFT Nifty Handover',
      value: `${giftNifty.price.toLocaleString('en-IN')} (${gp >= 0 ? '+' : ''}${gp.toFixed(2)}%)`,
      status: gBull ? 'bullish' : gBear ? 'caution' : 'neutral',
      note:
        impliedGapPts != null
          ? `${impliedGapPts >= 0 ? '+' : ''}${Math.round(impliedGapPts)} pts vs Nifty Spot (${niftySpot ? niftySpot.toLocaleString('en-IN') : '—'}).`
          : 'Pre-market Nifty futures cue.',
    });
  }

  // Rule 3: Institutional Flow (FII + DII)
  if (latestFii) {
    const flowBull = latestFii.netCash > 500 && latestFii.fiiCash > -500;
    const flowWarn = latestFii.netCash < -800 || latestFii.fiiCash < -2500;
    if (flowBull) score += 1;
    else if (!flowWarn) score += 0.5;
    criteria.push({
      id: 'fiidii',
      label: 'FII + DII Cash Flow',
      value: `FII ${latestFii.fiiCash >= 0 ? '+' : ''}₹${Math.round(latestFii.fiiCash).toLocaleString('en-IN')}Cr · DII ${latestFii.diiCash >= 0 ? '+' : ''}₹${Math.round(latestFii.diiCash).toLocaleString('en-IN')}Cr`,
      status: flowBull ? 'bullish' : flowWarn ? 'caution' : 'neutral',
      note:
        latestFii.fiiCash > 0 && latestFii.diiCash > 0
          ? 'Both FIIs & DIIs net buyers — strongest institutional tailwind.'
          : latestFii.fiiCash < 0 && latestFii.diiCash > Math.abs(latestFii.fiiCash)
            ? 'DIIs fully absorbing FII selling — cushions downside dips.'
            : 'Heavy FII supply — avoid chasing gap-ups blindly.',
    });
  }

  // Rule 4: NSE Breadth (Advance / Decline & Above Open)
  if (sm && sm.breadth.total > 0) {
    const advPct = Math.round((sm.breadth.advances / sm.breadth.total) * 100);
    const bBull = advPct >= 58;
    const bWarn = advPct <= 40;
    if (bBull) score += 1;
    else if (!bWarn) score += 0.5;
    criteria.push({
      id: 'breadth',
      label: 'NSE F&O Breadth',
      value: `${sm.breadth.advances} Adv / ${sm.breadth.declines} Dec (${advPct}% green)`,
      status: bBull ? 'bullish' : bWarn ? 'caution' : 'neutral',
      note: bBull
        ? 'Broad participation across sectors — breakouts have higher follow-through.'
        : bWarn
          ? 'Narrow / weak breadth — defensive sectors or shorts favored.'
          : 'Mixed breadth — focus only on top 2–3 leading sectors.',
    });
  }

  // Rule 5: Macro Backdrop (Crude + US 10Y + US Markets)
  const crude = globalQuotes.find((c) => c.key === 'crude');
  const us10y = globalQuotes.find((c) => c.key === 'us10y');
  const sp = globalQuotes.find((c) => c.key === 'sp500');
  const macroPos = [crude, us10y, sp].filter((x) => x?.impactTone === 'positive').length;
  const macroNeg = [crude, us10y, sp].filter((x) => x?.impactTone === 'negative').length;
  const mBull = macroPos >= 2 && macroNeg === 0;
  const mWarn = macroNeg >= 2;
  if (mBull) score += 1;
  else if (!mWarn) score += 0.5;
  criteria.push({
    id: 'macro',
    label: 'Global Macro (Crude · Yields · US)',
    value: `Crude $${crude?.price?.toFixed(1) ?? '—'} · US10Y ${us10y?.price?.toFixed(2) ?? '—'}%`,
    status: mBull ? 'bullish' : mWarn ? 'caution' : 'neutral',
    note: mBull
      ? 'Global macro aligned in India’s favor.'
      : mWarn
        ? 'Macro headwinds active — respect stop-losses tightly.'
        : 'Mixed external cues — follow intraday price action & VWAP.',
  });

  const roundedScore = Math.round(score * 10) / 10;
  let verdict: 'RISK_ON' | 'SELECTIVE' | 'DEFENSIVE' = 'SELECTIVE';
  let label = 'Selective / Stock-Specific';
  let summary = 'Mixed global and institutional signals — trade leading sectors only and wait for VWAP/ORB confirmation.';
  let sizingTip = 'Use 75% normal risk (0.75%–1% per trade) and avoid chasing extended opens.';

  if (roundedScore >= 3.5) {
    verdict = 'RISK_ON';
    label = 'Risk-On (Favorable for Longs)';
    summary = 'Volatility is contained and institutional/global cues support momentum breakouts and dip-buying.';
    sizingTip = 'Full standard risk (1%–1.5% per trade) on leading sector breakouts.';
  } else if (roundedScore < 2.2) {
    verdict = 'DEFENSIVE';
    label = 'Defensive / Caution';
    summary = 'Elevated volatility, FII supply, or global macro headwinds — protect capital and tighten risk.';
    sizingTip = 'Cut position size by 50% (0.5% risk), avoid naked overnight options.';
  }

  const calendar = buildUpcomingCalendar(niftyOc?.expiries || []);

  return {
    updatedAt: new Date().toISOString(),
    marketStatus: getMarketStatus(),
    giftNifty,
    indiaVix: {
      value: vixQuote.price,
      prev: vixQuote.prev,
      chg: vixQuote.chg,
      pct: vixQuote.pct,
      zone: vixInfo.zone,
      guidance: vixInfo.guidance,
    },
    globalCues: globalQuotes,
    fiiDii: {
      updatedLabel: fiiDiiRaw.updatedLabel,
      latest: latestFii,
      fiveDayFiiCash,
      fiveDayDiiCash,
      fiveDayNetCash,
      rows: fiiRows,
    },
    regime: {
      verdict,
      label,
      score: roundedScore,
      maxScore,
      summary,
      sizingTip,
      criteria,
    },
    news,
    calendar,
  };
}
