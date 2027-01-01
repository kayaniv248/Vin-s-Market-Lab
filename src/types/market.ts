export type BrokerId = 'upstox' | 'zerodha' | 'dhan' | 'angelone' | 'fyers' | 'yahoo';

export interface Candle {
  time: number; // unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface IndexQuote {
  symbol: string;
  label: string;
  ltp: number;
  prev: number;
  pct: number;
  high: number;
  low: number;
  spark: number[];
  times: number[];
}

export interface StockTick {
  sym: string;
  name: string;
  sector: string;
  group: string;
  ltp: number;
  prev: number;
  open: number;
  high: number;
  low: number;
  pct: number;
  fromOpen: number;
  volume: number;
  spark: number[];
  times: number[];
}

export interface SectorChip {
  name: string;
  count: number;
  avgPct: number;
  advances: number;
  declines: number;
  leader: string;
  laggard: string;
}

export interface SmartMoneySnapshot {
  updatedAt: string;
  marketStatus: 'open' | 'pre-open' | 'closed';
  source: BrokerId;
  indices: IndexQuote[];
  breadth: {
    advances: number;
    declines: number;
    unchanged: number;
    total: number;
  };
  groups: SectorChip[];
  stocks: StockTick[];
  replayCount?: number;
  replaySteps?: {
    minute: number;
    label: string;
    niftyPct: number;
    stocks: { sym: string; pct: number; ltp: number; group: string }[];
  }[];
}

export type HorizonRange = 'today' | 'w1' | 'm1' | 'm3';

export interface NewsItem {
  title: string;
  source: string;
  link: string;
  time: string;
  tag: 'RESULTS' | 'POLICY' | 'NEWS';
  sector?: string;
}

export interface SectorSummary {
  name: string;
  index: string;
  group: string;
  v: number | null;
  today: number | null;
  w1: number | null;
  m1: number | null;
  m3: number | null;
  rank: number | null;
  n: number;
  beatNifty: boolean;
  leader: { sym: string; pct: number } | null;
}

export interface SectorHorizonResponse {
  range: HorizonRange;
  updatedAt: string;
  marketStatus: 'open' | 'pre-open' | 'closed';
  nifty: {
    last: number | null;
    v: number | null;
    today: number | null;
    w1: number | null;
    m1: number | null;
    m3: number | null;
  };
  groups: string[];
  sectors: SectorSummary[];
  news: NewsItem[];
}

export interface SectorStockRow {
  sym: string;
  name: string;
  sector: string;
  group: string;
  ltp: number | null;
  pct: number | null;
  w1: number | null;
  m1: number | null;
  m3: number | null;
  above50: boolean | null;
  nearHigh: boolean;
  volRatio: number | null;
  high52: number | null;
  dma50: number | null;
}

export interface SectorDetailResponse {
  name: string;
  index: string;
  group: string;
  range: HorizonRange;
  v: number | null;
  niftyV: number | null;
  middle: number | null;
  inside: {
    above50: number;
    nearHigh: number;
    busy: number;
    roseWeek: number;
    n: number;
  };
  stocks: SectorStockRow[];
  news: NewsItem[];
}

export interface StructureEvent {
  time: number;
  type: 'BOS' | 'CHoCH';
  dir: 'bull' | 'bear';
  level: number;
}

export interface SmcZone {
  t1: number;
  t2: number;
  low: number;
  high: number;
  dir: 'bull' | 'bear';
  mitigated?: boolean;
}

export interface SrZone {
  low: number;
  high: number;
  mid: number;
  touches: number;
  score: number;
  type: 'support' | 'resistance';
  distAtr: number;
}

export interface DemandSupplyZone {
  id: string;
  type: 'demand' | 'supply';
  proximal: number; // entry edge (demand: upper edge, supply: lower edge)
  distal: number;   // invalidation edge (demand: lower edge, supply: upper edge)
  t1: number;       // origin base candle unix timestamp
  t2: number;       // latest candle unix timestamp (or invalidation bar)
  confirmedAt: number;
  score: number;    // 0-100 deterministic score (normalized if volume unavailable)
  grade: 'Very Strong' | 'Strong' | 'Moderate' | 'Weak';
  status: 'Fresh' | 'Tested' | 'Mitigated' | 'Invalidated';
  retests: number;
  volumeConfirmed: boolean | null;
  hasBos: boolean;
  hasFvg: boolean;
  hasSweep: boolean;
  departureAtr: number;
  widthPct: number;
  breakdown: {
    departure: number;
    volume: number | null;
    structure: number;
    freshness: number;
    fvgOrSweep: number;
  };
}

export interface SmcRead {
  bias: 'bullish' | 'bearish' | 'neutral';
  price: number;
  atr: number;
  rsi: number | null;
  regime: {
    volatility: 'low' | 'normal' | 'high';
    atrPctile: number;
    trend: 'uptrend' | 'downtrend' | 'range';
    ema50Slope: number;
  };
  lastEvent: StructureEvent | null;
  recentSwings: { time: number; label: string; price: number }[];
  zones: SrZone[];
  sessionLevels: Record<string, { high?: number; low?: number; close?: number; pivot?: number; widthPct?: number }>;
  events: { time: string; text: string }[];
  chart: {
    events: StructureEvent[];
    obs: SmcZone[];
    fvgs: SmcZone[];
    vwap: { time: number; value: number }[];
    demandSupply: DemandSupplyZone[];
  };
}

export interface SwingTrade {
  side: 1;
  tIn: number;
  pIn: number;
  stop: number;
  target: number | null;
  tOut?: number;
  pOut?: number;
  R?: number;
  pct?: number;
  days?: number;
  status: 'SIGNAL' | 'OPEN' | 'CLOSED';
  mktUp: boolean;
  rs63: number | null;
}

export interface SwingSetupState {
  state: 'SIGNAL' | 'OPEN' | 'FORMING' | 'NONE';
  close: number;
  atrPct: number;
  rs63: number | null;
  fromHigh: number | null;
  trend: boolean;
  tight: boolean;
  nearHigh: boolean;
  mktUp: boolean;
  trigger?: number;
  stop?: number;
  target?: number;
  pIn?: number;
  riskPct?: number;
  distPct?: number;
  volNeed?: number | null;
}

export interface StockSwingResponse {
  sym: string;
  strat: string;
  exit: string;
  exitName: string;
  costPct: number;
  state: SwingSetupState | null;
  trades: SwingTrade[];
  summary: {
    n: number;
    win: number | null;
    avgR: number | null;
    profitFactor: number | null;
    avgDays: number | null;
  };
  note?: string;
}

export interface ChartResponse {
  sym: string;
  name: string;
  tf: string;
  source?: BrokerId;
  ltp: number | null;
  prev: number | null;
  pct: number | null;
  candles: Candle[];
  smc: SmcRead | null;
  swing: StockSwingResponse | null;
}

export interface ResearchNoteResponse {
  sym: string;
  name: string;
  sector: string;
  industry: string;
  wiki: {
    title: string;
    text: string;
    url: string;
  } | null;
  metrics: {
    ltp: number | null;
    pct: number | null;
    w1: number | null;
    m1: number | null;
    m3: number | null;
    m12: number | null;
    high52: number | null;
    low52: number | null;
    fromHigh52: number | null;
    dma50: number | null;
    dma200: number | null;
    atrPct: number | null;
    rsi14: number | null;
    rs63VsNifty: number | null;
    volRatio: number | null;
  };
  score: {
    total: number;
    trend: number;
    momentum: number;
    risk: number;
    relativeStrength: number;
  };
  strengths: string[];
  weaknesses: string[];
  macro: {
    key: string;
    label: string;
    price: number | null;
    m1Pct: number | null;
    impact: string;
  }[];
  peers: {
    sym: string;
    name: string;
    ltp: number | null;
    pct: number | null;
    m1: number | null;
  }[];
  news: NewsItem[];
}

export interface SwingRadarItem {
  sym: string;
  name: string;
  sector: string;
  state: 'SIGNAL' | 'OPEN' | 'FORMING';
  close: number;
  trigger: number;
  stop: number;
  target: number;
  riskPct: number;
  distPct: number;
  rs63: number | null;
  fromHigh: number | null;
  atrPct: number;
}

export interface StrategyLeaderboardRow {
  strat: string;
  exit: string;
  exitName: string;
  trades: number;
  winRate: number;
  avgR: number;
  profitFactor: number;
  cagr: number;
  maxDd: number;
}

export interface SwingLabSummary {
  updatedAt: string;
  loading: boolean;
  scannedCount: number;
  totalCount: number;
  costPct: number;
  mktUp: boolean;
  niftyClose: number | null;
  niftySma200: number | null;
  candidate: {
    strat: string;
    exit: string;
    label: string;
    rules: string[];
    cagr: number;
    niftyCagr: number;
    maxDd: number;
    niftyMaxDd: number;
    sharpe: number;
    trades: number;
    winRate: number;
  };
  equityCurve: {
    date: string;
    system: number;
    nifty: number;
    cash: boolean;
  }[];
  radar: {
    signals: SwingRadarItem[];
    open: SwingRadarItem[];
    forming: SwingRadarItem[];
  };
  leaderboard: StrategyLeaderboardRow[];
  strategies: string[];
  exits: { id: string; name: string }[];
}

export type AlertSide = 'BUY' | 'SELL';
export type AlertCondition = 'ABOVE' | 'BELOW';
export type AlertCategory =
  | 'MOMENTUM'
  | 'SWING_VCP'
  | 'OPTION_OI'
  | 'OPTION_SIGNAL'
  | 'ORB_VWAP'
  | 'DS_ZONE'
  | 'CUSTOM';

export type AlertInstrumentType = 'EQUITY' | 'INDEX_OPT' | 'STOCK_OPT';

export interface CustomAlertRule {
  id: string;
  sym: string;
  side: AlertSide;
  condition: AlertCondition;
  targetPrice: number;
  note: string;
  active: boolean;
  triggeredAt: string | null;
  createdAt: string;
}

export interface TriggeredAlert {
  id: string;
  sym: string;
  name: string;
  sector: string;
  side: AlertSide;
  category: AlertCategory;
  title: string;
  detail: string;
  ltp: number;
  pct: number;
  fromOpen: number;
  source: BrokerId;
  time: string;
  telegramSent: boolean;
  isExitAlert?: boolean;
  // Trade & 1-lot tracking metadata for Option Signals and Post-Market Analysis
  instrumentType?: AlertInstrumentType;
  contractLabel?: string;
  optionType?: 'CE' | 'PE';
  strike?: number;
  expiry?: string;
  optionInstrumentKey?: string;
  underlyingEntry?: number;
  entryPrice?: number;
  stopLoss?: number;
  target1?: number;
  target2?: number;
  lotSize?: number;
  delta?: number;
  // Persisted daily session date & saved SL/T1/T2 outcome tracking
  sessionDate?: string; // YYYY-MM-DD (IST)
  savedOutcome?: PersistedAlertOutcome;
}

export interface PersistedAlertOutcome {
  status: PostMarketOutcome;
  outcomeLabel: string;
  slHitTime: string | null;
  t1HitTime: string | null;
  t2HitTime: string | null;
  exitPrice: number;
  currentPrice: number;
  pointsMove: number;
  pctMove: number;
  lotSize: number;
  oneLotCapital: number;
  oneLotPnl: number;
  oneLotRoiPct: number;
  dayHigh: number | null;
  dayLow: number | null;
  priceMode: 'intraday_candle' | 'live_quote' | 'delta_estimated' | 'entry_only';
  verdictNote: string;
  finalized: boolean;
  lastCheckedAt: string;
  slNotified?: boolean;
  t1Notified?: boolean;
  t2Notified?: boolean;
  legs?: PostMarketTradeAudit[];
}

export type TelegramAlertMode = 'ALL_RULES' | 'DZ_SZ_ANCHOR' | 'CONFLUENCE';

export interface AlertScannerConfig {
  autoBuySell: boolean;
  autoSwing: boolean;
  autoOptionOi: boolean;
  autoOptionSignals: boolean;
  autoOrbVwap: boolean;
  autoDemandSupply: boolean;
  demandSupplyMinScore: number;
  telegramAlertMode?: TelegramAlertMode;
  requireDsZoneAnchor?: boolean;
  preMarketBattlePlan: boolean;
  preMarketBattlePlanTime: string;
  morningTokenCheck: boolean;
  morningTokenCheckTime: string;
  morningBrief: boolean;
  morningBriefTime: string;
  postMarketReport: boolean;
  postMarketReportTime: string;
  tomorrowOutlook: boolean;
  tomorrowOutlookTime: string;
  thresholdPct: number;
  telegramEnabled: boolean;
}

export interface MorningBriefStatus {
  tokenValid: boolean | null;
  tokenCheckedAt: string | null;
  tokenError: string | null;
  lastTokenPingDate: string | null;
  lastBriefSentAt: string | null;
  lastBriefDate: string | null;
}

export interface TelegramRecipient {
  id: string;
  chatId: string;
  label: string;
  type?: 'private' | 'group' | 'supergroup' | 'channel';
  active: boolean;
  addedAt: string;
  lastSentAt?: string | null;
  lastError?: string | null;
}

export interface TelegramDiscoveredChat {
  chatId: string;
  label: string;
  username: string | null;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  alreadyAdded: boolean;
}

export interface AlertsStateResponse {
  config: AlertScannerConfig;
  telegram: {
    configured: boolean;
    hasToken: boolean;
    hasChatId: boolean;
    primaryChatIdsCount: number;
    activeRecipientsCount: number;
    recipients: TelegramRecipient[];
    lastSentAt: string | null;
    lastError: string | null;
  };
  morning: MorningBriefStatus;
  rules: CustomAlertRule[];
  alerts: TriggeredAlert[];
  lastScanAt: string | null;
  marketStatus: 'open' | 'pre-open' | 'closed';
}

export interface OptionSignalItem {
  id: string;
  sym: string;
  name: string;
  sector: string;
  segment: 'INDEX' | 'STOCK';
  action: AlertSide; // BUY or SELL option
  optionType: 'CE' | 'PE';
  strike: number;
  expiry: string;
  contractLabel: string; // e.g. "NIFTY 24500 CE"
  instrumentKey?: string;
  spot: number;
  spotPct: number;
  fromOpen: number;
  entryPrice: number;
  stopLoss: number;
  target1: number;
  target2: number;
  lotSize: number;
  oneLotCapital: number;
  oneLotMaxRisk: number;
  oneLotTarget1Profit: number;
  oneLotTarget2Profit: number;
  riskReward: string;
  iv: number | null;
  delta: number | null;
  theta?: number | null;
  dte?: number;
  timeStopMin?: number | null;
  levelMethod?: string;
  pcr: number | null;
  buildup: OptionBuildup;
  conviction: 'HIGH' | 'MEDIUM';
  score: number;
  rationale: string;
  priceSource: 'upstox_live' | 'estimated';
  updatedAt: string;
}

export interface OptionSignalsResponse {
  updatedAt: string;
  marketStatus: 'open' | 'pre-open' | 'closed';
  source: BrokerId;
  liveChainActive: boolean;
  counts: {
    total: number;
    index: number;
    stock: number;
    buy: number;
    sell: number;
  };
  signals: OptionSignalItem[];
}

export type PostMarketOutcome = 'TARGET_2' | 'TARGET_1' | 'PROFIT' | 'SL_HIT' | 'LOSS' | 'FLAT';

export interface PostMarketTradeAudit {
  alertId: string;
  parentAlertId?: string;
  legNumber: number;
  isReentry: boolean;
  time: string;
  recommendedAtIst: string;
  dateIst: string;
  sym: string;
  name: string;
  sector: string;
  category: AlertCategory;
  instrumentType: AlertInstrumentType;
  contractLabel: string;
  side: AlertSide;
  optionType?: 'CE' | 'PE';
  strike?: number;
  lotSize: number;
  entryPrice: number;
  stopLoss: number;
  target1: number;
  target2: number;
  slHitTime: string | null;
  t1HitTime: string | null;
  t2HitTime: string | null;
  currentPrice: number;
  dayHigh: number | null;
  dayLow: number | null;
  exitPrice: number;
  pointsMove: number;
  pctMove: number;
  oneLotCapital: number;
  oneLotPnl: number;
  oneLotRoiPct: number;
  outcome: PostMarketOutcome;
  outcomeLabel: string;
  verdictNote: string;
  priceMode: 'live_quote' | 'intraday_candle' | 'delta_estimated';
  title: string;
  telegramSent?: boolean;
}

export interface PostMarketStockAverage {
  contractLabel: string;
  sym: string;
  side: AlertSide;
  rowCount: number;
  wins: number;
  losses: number;
  flat: number;
  lotSize: number;
  avgEntryPrice: number;
  avgExitPrice: number;
  avgPctMove: number;
  avgOneLotPnl: number;
  totalOneLotPnl: number;
}

export interface PostMarketCategorySummary {
  key: string;
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  netPnl: number;
}

export interface PostMarketAnalysisResponse {
  analyzedAt: string;
  sessionDate: string;
  marketStatus: 'open' | 'pre-open' | 'closed';
  source: BrokerId;
  summary: {
    totalAlerts: number;
    uniqueInstruments: number;
    reentryCount: number;
    stocksCount: number;
    optionsCount: number;
    succeededCount: number;
    failedCount: number;
    openFlatCount: number;
    succeededStocks: number;
    failedStocks: number;
    succeededOptions: number;
    failedOptions: number;
    winners: number;
    losers: number;
    flat: number;
    targetsHit: number;
    slHit: number;
    winRate: number;
    totalOneLotPnl: number;
    grossProfit: number;
    grossLoss: number;
    profitFactor: number | null;
    avgPnlPerTrade: number;
    bestTrade: { label: string; pnl: number; pct: number } | null;
    worstTrade: { label: string; pnl: number; pct: number } | null;
  };
  byCategory: PostMarketCategorySummary[];
  stockAverages: PostMarketStockAverage[];
  trades: PostMarketTradeAudit[];
  lastReportSentAt: string | null;
  deliveryFilter?: 'sent' | 'all';
  excludedUnsentCount?: number;
  excludedExitCount?: number;
  finalizedCount?: number;
  openCount?: number;
}

export type OptionBuildup = 'Long Buildup' | 'Short Buildup' | 'Short Covering' | 'Long Unwinding' | 'Neutral';

export interface OptionLegData {
  instrumentKey: string;
  ltp: number;
  closePrice: number;
  chg: number;
  chgPct: number;
  oi: number;
  prevOi: number;
  oiChg: number;
  oiChgPct: number;
  volume: number;
  bidPrice: number;
  askPrice: number;
  iv: number;
  delta: number;
  theta: number;
  gamma: number;
  vega: number;
  pop: number;
  buildup: OptionBuildup;
}

export interface OptionStrikeRow {
  strike: number;
  pcr: number | null;
  isAtm: boolean;
  call: OptionLegData;
  put: OptionLegData;
}

export interface OptionUnderlyingItem {
  sym: string;
  name: string;
  type: 'index' | 'stock';
  sector?: string;
  lotSize: number;
}

export interface OptionChainResponse {
  sym: string;
  instrumentKey: string;
  expiry: string;
  expiries: string[];
  updatedAt: string;
  marketStatus: 'open' | 'pre-open' | 'closed';
  spot: number;
  atmStrike: number;
  strikeStep: number;
  lotSize: number;
  summary: {
    totalCallOi: number;
    totalPutOi: number;
    totalCallOiChg: number;
    totalPutOiChg: number;
    pcrOi: number | null;
    pcrOiChg: number | null;
    maxPain: number | null;
    maxCallOiStrike: number | null;
    maxCallOi: number;
    maxPutOiStrike: number | null;
    maxPutOi: number;
    topCallAddStrike: number | null;
    topCallAddOi: number;
    topPutAddStrike: number | null;
    topPutAddOi: number;
    atmStraddle: number | null;
    expectedLow: number | null;
    expectedHigh: number | null;
    bias: 'Bullish' | 'Mildly Bullish' | 'Neutral' | 'Mildly Bearish' | 'Bearish';
    biasReason: string;
  };
  rows: OptionStrikeRow[];
}

export type OrbSignalType = 'ORB_UP' | 'ORB_DOWN' | 'VWAP_UP' | 'VWAP_DOWN' | 'VOL_SPIKE';

export interface OrbSignalItem {
  sym: string;
  name: string;
  sector: string;
  side: AlertSide;
  signal: OrbSignalType;
  signalLabel: string;
  highConviction: boolean;
  ltp: number;
  pct: number;
  fromOpen: number;
  orbHigh: number;
  orbLow: number;
  orbBreakPct: number;
  vwap: number;
  vwapDistPct: number;
  vwapCross: 'above' | 'below' | null;
  volSpike: number;
  volume: number;
  sessionDate: string;
}

export interface OrbScanResponse {
  updatedAt: string;
  marketStatus: 'open' | 'pre-open' | 'closed';
  source: BrokerId;
  scannedCount: number;
  counts: {
    orbUp: number;
    orbDown: number;
    vwapCross: number;
    volSpike: number;
  };
  signals: OrbSignalItem[];
}

export type GlobalCueGroup = 'india' | 'us' | 'asia' | 'macro';
export type ImpactSentiment = 'positive' | 'negative' | 'neutral';

export interface GlobalCueItem {
  key: string;
  label: string;
  group: GlobalCueGroup;
  price: number | null;
  prev: number | null;
  chg: number | null;
  pct: number | null;
  unit?: string;
  indiaImpact: string;
  impactTone: ImpactSentiment;
  updatedLabel?: string;
}

export interface GiftNiftySnapshot {
  price: number | null;
  prevClose: number | null;
  change: number | null;
  pct: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  niftySpot: number | null;
  impliedGapPts: number | null;
  impliedGapPct: number | null;
  lastUpdated: string | null;
}

export interface FiiDiiDayRow {
  date: string;
  label: string;
  fiiCash: number;
  diiCash: number;
  netCash: number;
  fiiIdxFut: number | null;
  fiiIdxOpt: number | null;
  fiiStkFut: number | null;
  niftyClose: number | null;
  niftyPct: number | null;
}

export interface MarketRegimeCriterion {
  id: string;
  label: string;
  value: string;
  status: 'bullish' | 'neutral' | 'caution';
  note: string;
}

export type NewsCategoryFilter = 'ALL' | 'POLICY' | 'EARNINGS' | 'GLOBAL' | 'MARKETS';

export interface ImpactNewsItem {
  title: string;
  source: string;
  link: string;
  time: string;
  category: Exclude<NewsCategoryFilter, 'ALL'>;
  sectors: string[];
  sentiment: ImpactSentiment;
}

export interface MarketCalendarEvent {
  id: string;
  date: string;
  dateLabel: string;
  daysAway: number;
  title: string;
  category: 'EXPIRY' | 'RBI' | 'US_MACRO' | 'INDIA_MACRO';
  impact: 'HIGH' | 'MEDIUM';
  detail: string;
}

export interface MarketPulseResponse {
  updatedAt: string;
  marketStatus: 'open' | 'pre-open' | 'closed';
  giftNifty: GiftNiftySnapshot;
  indiaVix: {
    value: number | null;
    prev: number | null;
    chg: number | null;
    pct: number | null;
    zone: 'CALM' | 'NORMAL' | 'ELEVATED' | 'FEAR';
    guidance: string;
  };
  globalCues: GlobalCueItem[];
  fiiDii: {
    updatedLabel: string | null;
    latest: FiiDiiDayRow | null;
    fiveDayFiiCash: number;
    fiveDayDiiCash: number;
    fiveDayNetCash: number;
    rows: FiiDiiDayRow[];
  };
  regime: {
    verdict: 'RISK_ON' | 'SELECTIVE' | 'DEFENSIVE';
    label: string;
    score: number;
    maxScore: number;
    summary: string;
    sizingTip: string;
    criteria: MarketRegimeCriterion[];
  };
  news: ImpactNewsItem[];
  calendar: MarketCalendarEvent[];
}

export interface BrokerEnvStatus {
  envKey: string;
  label: string;
  present: boolean;
  required: boolean;
}

export interface BrokerCatalogItem {
  id: BrokerId;
  name: string;
  tagline: string;
  realTimeQuotes: boolean;
  intradayCandles: boolean;
  optionChain: boolean;
  tokenResetNote: string;
  docsUrl: string;
  envKeys: BrokerEnvStatus[];
  configured: boolean;
  active: boolean;
  lastTickAt: string | null;
  lastError: string | null;
}

export interface AppSettingsConfig {
  activeBroker: BrokerId;
  fallbackToYahoo: boolean;
  quoteRefreshSec: 3 | 5 | 10;
}

export interface BrokerTestResult {
  broker: BrokerId;
  brokerName: string;
  ok: boolean;
  configured: boolean;
  sampleSym: string;
  sampleLtp: number | null;
  latencyMs: number;
  message: string;
  checkedAt: string;
}

export interface TelegramTestResult {
  ok: boolean;
  botUsername: string | null;
  botName: string | null;
  deliveredCount?: number;
  totalTargets?: number;
  message: string;
  checkedAt: string;
}

export interface SettingsStateResponse {
  config: AppSettingsConfig;
  effectiveBroker: BrokerId;
  effectiveBrokerName: string;
  brokers: BrokerCatalogItem[];
  telegram: {
    configured: boolean;
    hasToken: boolean;
    hasChatId: boolean;
    primaryChatIdsCount: number;
    activeRecipientsCount: number;
    recipients: TelegramRecipient[];
    enabled: boolean;
    lastSentAt: string | null;
    lastError: string | null;
    botUsername: string | null;
  };
  alertsConfig: AlertScannerConfig;
  morning: MorningBriefStatus;
  marketStatus: 'open' | 'pre-open' | 'closed';
}

export interface PreMarketMoverItem {
  sym: string;
  name: string;
  sector: string;
  ltp: number;
  open: number;
  prev: number;
  gapPct: number;
  pct: number;
  volume: number;
}

export interface PreMarketKeyLevel {
  sym: 'NIFTY' | 'BANKNIFTY';
  spot: number | null;
  prevClose: number | null;
  impliedOpen: number | null;
  expiry: string | null;
  pcrOi: number | null;
  bias: string;
  support: number | null;
  resistance: number | null;
  maxPain: number | null;
}

export interface PreMarketPlaybookRule {
  id: 'gap' | 'sectors' | 'levels' | 'sizing';
  title: string;
  action: string;
  tone: 'bullish' | 'bearish' | 'neutral' | 'caution';
}

export interface PreMarketBattlePlanResponse {
  updatedAt: string;
  istTimeLabel: string;
  sessionPhase: 'PRE_OPEN' | 'OPENING_DRIVE' | 'INTRADAY' | 'POST_MARKET';
  sessionLabel: string;
  feedSource: BrokerId;
  feedName: string;
  gapVerdict: {
    classification: 'GAP_UP_LARGE' | 'GAP_UP' | 'FLAT' | 'GAP_DOWN' | 'GAP_DOWN_LARGE';
    label: string;
    impliedGapPts: number | null;
    impliedGapPct: number | null;
    giftPrice: number | null;
    niftySpot: number | null;
    guidance: string;
  };
  vixRegime: {
    value: number | null;
    pct: number | null;
    zone: 'CALM' | 'NORMAL' | 'ELEVATED' | 'FEAR';
    sizingLabel: string;
    guidance: string;
  };
  institutionalStance: {
    updatedLabel: string | null;
    verdict: 'ACCUMULATION' | 'DII_ABSORBING' | 'DISTRIBUTION' | 'MIXED';
    label: string;
    fiiCash: number | null;
    diiCash: number | null;
    netCash: number | null;
    fiiIdxFut: number | null;
    fiiIdxOpt: number | null;
    fiiStkFut: number | null;
    fiveDayNetCash: number;
    note: string;
  };
  keyLevels: PreMarketKeyLevel[];
  gapUps: PreMarketMoverItem[];
  gapDowns: PreMarketMoverItem[];
  leadSectors: { name: string; avgPct: number; leader: string }[];
  lagSectors: { name: string; avgPct: number; laggard: string }[];
  catalysts: ImpactNewsItem[];
  playbook: PreMarketPlaybookRule[];
}

export type StraddleRegime = 'THETA_DECAY' | 'SHORT_COVERING' | 'BREAKOUT_RISK' | 'BALANCED';

export interface StraddlePoint {
  time: number; // unix seconds
  ceLtp: number;
  peLtp: number;
  straddle: number;
  vwap: number;
  volume: number;
}

export interface StrikeOiPulseRow {
  strike: number;
  isAtm: boolean;
  distFromAtm: number;
  callLtp: number;
  putLtp: number;
  combinedPremium: number;
  callOi: number;
  putOi: number;
  callOiChg: number;
  putOiChg: number;
  callRecentOiDelta: number | null;
  putRecentOiDelta: number | null;
  callBuildup: OptionBuildup;
  putBuildup: OptionBuildup;
  writerBias: 'CALL_HEAVY' | 'PUT_HEAVY' | 'BOTH_WRITING' | 'UNWINDING' | 'BALANCED';
}

export interface OptionStraddlePulseResponse {
  sym: string;
  expiry: string;
  expiries: string[];
  updatedAt: string;
  marketStatus: 'open' | 'pre-open' | 'closed';
  spot: number;
  atmStrike: number;
  strikeStep: number;
  lotSize: number;
  callLtp: number;
  putLtp: number;
  currentStraddle: number;
  prevCloseStraddle: number | null;
  straddleChgPts: number | null;
  decayFromClosePct: number | null;
  straddleOpen: number | null;
  decayFromOpenPct: number | null;
  straddleVwap: number | null;
  vwapDiffPts: number | null;
  vwapDiffPct: number | null;
  straddleHigh: number | null;
  straddleLow: number | null;
  netThetaPts: number;
  netThetaPerDay: number;
  netVegaPts: number;
  avgIv: number;
  expectedLow: number | null;
  expectedHigh: number | null;
  seriesSource: 'intraday' | 'historical_session' | 'live_poll' | 'spot_only';
  seriesIntervalLabel: string;
  regimeVerdict: StraddleRegime;
  regimeLabel: string;
  regimeHeadline: string;
  regimeDetail: string;
  series: StraddlePoint[];
  nearStrikes: StrikeOiPulseRow[];
  snapshotWindowSec: number | null;
}

export type AuthLockScope = 'session' | 'settings';
export type AuthSourceKind = 'env' | 'claimed' | 'unconfigured';
export type SessionLockSource = 'env_session' | 'env_settings' | 'env_admin' | 'claimed' | 'unconfigured';
export type SettingsLockSource = 'env_settings' | 'env_admin' | 'claimed' | 'unconfigured';

export interface AuthStatusResponse {
  configured: boolean;
  needsSetup: boolean;
  source: AuthSourceKind;
  authenticated: boolean;
  sessionAuthenticated: boolean;
  settingsAuthenticated: boolean;
  sessionLockSource: SessionLockSource;
  settingsLockSource: SettingsLockSource;
  hasDedicatedSessionPassword: boolean;
  hasDedicatedSettingsPassword: boolean;
  fullLock: boolean;
  lockedUntilMs: number | null;
  minPasswordLength: number;
  otpAvailable: boolean;
  otpMaskedTarget: string | null;
  otpCooldownSec: number;
  otpPendingExpiresInSec: number;
}

export type TomorrowSignal = 'BULLISH' | 'NEUTRAL' | 'BEARISH';
export type TomorrowVerdict =
  | 'BULLISH'
  | 'MILDLY_BULLISH'
  | 'SIDEWAYS'
  | 'MILDLY_BEARISH'
  | 'BEARISH';

export interface TomorrowOutlookPillar {
  id: 'domestic' | 'global' | 'news' | 'earnings';
  title: string;
  weightPct: number;
  score: number; // -100 to +100
  signal: TomorrowSignal;
  headline: string;
  details: string[];
}

export interface TomorrowScenario {
  id: 'bull' | 'base' | 'bear';
  label: string;
  probabilityPct: number;
  trigger: string;
  expectation: string;
  focus: string;
}

export interface TomorrowIndexRange {
  sym: 'NIFTY' | 'BANKNIFTY';
  spot: number | null;
  expectedGapPts: number | null;
  support: number | null;
  pivot: number | null;
  resistance: number | null;
  expectedLow: number | null;
  expectedHigh: number | null;
  pcrOi: number | null;
  maxPain: number | null;
}

export interface TomorrowAiNewsImpactItem {
  headline: string;
  category: string;
  impact: 'POSITIVE' | 'NEGATIVE' | 'MIXED' | 'NEUTRAL';
  sectors: string[];
  takeaway: string;
}

export interface TomorrowAiEarningsImpactItem {
  companyOrTheme: string;
  impact: 'POSITIVE' | 'NEGATIVE' | 'MIXED' | 'WATCH';
  takeaway: string;
}

export interface TomorrowAiNewsSummary {
  executiveSummary: string;
  newsImpact: TomorrowAiNewsImpactItem[];
  earningsImpact: TomorrowAiEarningsImpactItem[];
  watchPoints: string[];
  riskFlag: string;
  generatedAt: string;
}

export interface TomorrowOutlookResponse {
  updatedAt: string;
  targetSessionLabel: string;
  istTimeLabel: string;
  verdict: TomorrowVerdict;
  verdictLabel: string;
  compositeScore: number;
  probabilities: {
    bullish: number;
    sideways: number;
    bearish: number;
  };
  pillars: TomorrowOutlookPillar[];
  indexRanges: TomorrowIndexRange[];
  scenarios: TomorrowScenario[];
  sectorFocus: {
    bullish: Array<{ name: string; avgPct: number; leader: string }>;
    bearish: Array<{ name: string; avgPct: number; laggard: string }>;
  };
  sourceNewsCount: number;
  sourceEarningsCount: number;
  aiSummary: TomorrowAiNewsSummary | null;
  aiError: string | null;
}

// ==========================================
// Dedicated Reports & Telegram Audit Logs
// ==========================================

export type TelegramLogCategory =
  | 'TRADE_ALERT'
  | 'EXIT_SL_T1_T2'
  | 'CUSTOM_ALERT'
  | 'MORNING_TOKEN_CHECK'
  | 'OPENING_BELL_BRIEF'
  | 'PRE_MARKET_BATTLE_PLAN'
  | 'TOMORROW_OUTLOOK'
  | 'POST_MARKET_REPORT'
  | 'DEDICATED_REPORT'
  | 'TEST_MESSAGE'
  | 'OTP_AUTH'
  | 'OTHER';

export type TelegramDeliveryType = 'text' | 'photo' | 'document';

export interface TelegramLogMeta {
  category: TelegramLogCategory;
  title?: string;
  symbol?: string | null;
  contractLabel?: string | null;
  relatedAlertId?: string | null;
  redactPreview?: string | null;
}

export interface TelegramLogEntry {
  id: string;
  sentAt: string;
  sessionDate: string; // YYYY-MM-DD (IST)
  monthKey: string; // YYYY-MM (IST)
  yearKey: string; // YYYY (IST)
  category: TelegramLogCategory;
  deliveryType: TelegramDeliveryType;
  symbol: string | null;
  contractLabel: string | null;
  title: string;
  messagePreview: string;
  recipientMask: string;
  ok: boolean;
  deliveredCount: number;
  totalTargets: number;
  errorMessage: string | null;
  relatedAlertId: string | null;
}

export type ReportPeriodMode = 'daily' | 'monthly' | 'yearly';
export type ReportDeliveryScope = 'sent' | 'all';

export interface ReportLegItem {
  legNumber: number;
  isReentry: boolean;
  recommendedAtIst: string;
  entryPrice: number;
  stopLoss: number;
  target1: number;
  target2: number;
  slHitTime: string | null;
  t1HitTime: string | null;
  t2HitTime: string | null;
  exitPrice: number;
  pointsMove: number;
  pctMove: number;
  oneLotCapital: number;
  oneLotPnl: number;
  oneLotRoiPct: number;
  outcome: PostMarketOutcome;
  outcomeLabel: string;
}

export interface ReportTradeRow {
  alertId: string;
  sessionDate: string; // YYYY-MM-DD (IST)
  timeIso: string;
  entryTimeIst: string; // HH:MM
  sym: string;
  name: string;
  sector: string;
  category: AlertCategory;
  instrumentType: AlertInstrumentType;
  contractLabel: string;
  side: AlertSide;
  optionType?: 'CE' | 'PE';
  strike?: number;
  lotSize: number;
  entryPrice: number;
  stopLoss: number;
  target1: number;
  target2: number;
  slHitTime: string | null;
  t1HitTime: string | null;
  t2HitTime: string | null;
  exitPrice: number;
  currentPrice: number;
  pointsMove: number;
  pctMove: number;
  oneLotCapital: number;
  oneLotPnl: number;
  oneLotRoiPct: number;
  outcome: PostMarketOutcome;
  outcomeLabel: string;
  finalized: boolean;
  telegramSent: boolean;
  verdictNote: string;
  legCount: number;
  legs: ReportLegItem[];
}

export interface ReportPeriodRollup {
  key: string; // YYYY-MM-DD for monthly view, YYYY-MM for yearly view
  label: string; // e.g., "23 Dec" or "Dec 2026"
  totalTrades: number;
  wins: number;
  losses: number;
  flat: number;
  winRate: number;
  t1Hits: number;
  t2Hits: number;
  slHits: number;
  netPnl: number;
  avgPnl: number;
  telegramSentCount: number;
}

export interface ReportSummaryStats {
  totalTrades: number;
  uniqueInstruments: number;
  reentryLegs: number;
  wins: number;
  losses: number;
  flat: number;
  winRate: number;
  t1Hits: number;
  t2Hits: number;
  slHits: number;
  netPnl: number;
  avgPnl: number;
  bestTradePnl: number;
  worstTradePnl: number;
  telegramSentTrades: number;
  telegramDeliveryTotal: number;
  telegramDeliveryOk: number;
  telegramDeliveryFailed: number;
  telegramSuccessRate: number;
}

export interface ReportSummaryResponse {
  mode: ReportPeriodMode;
  periodKey: string; // YYYY-MM-DD | YYYY-MM | YYYY
  periodLabel: string;
  delivery: ReportDeliveryScope;
  generatedAt: string;
  availableDates: string[];
  availableMonths: string[];
  availableYears: string[];
  summary: ReportSummaryStats;
  rollups: ReportPeriodRollup[];
  trades: ReportTradeRow[];
}

export interface TelegramLogsResponse {
  generatedAt: string;
  total: number;
  limit: number;
  offset: number;
  summary: {
    total: number;
    succeeded: number;
    failed: number;
    successRate: number;
  };
  logs: TelegramLogEntry[];
}

