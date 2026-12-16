export interface SectorDef {
  name: string;
  index: string;
  group: string;
  yahooIndex?: string;
  symbols: string[];
}

export const GROUPS = [
  'Financials',
  'Tech & media',
  'Consumption',
  'Commodities & energy',
  'Industrials & PSU',
  'Healthcare',
] as const;

export const YAHOO_INDICES: Record<string, { yahoo: string; label: string }> = {
  NIFTY: { yahoo: '^NSEI', label: 'NIFTY 50' },
  BANKNIFTY: { yahoo: '^NSEBANK', label: 'BANK NIFTY' },
  SENSEX: { yahoo: '^BSESN', label: 'SENSEX' },
};

export const SECTORS: SectorDef[] = [
  {
    name: 'Bank',
    index: 'NIFTY BANK',
    group: 'Financials',
    yahooIndex: '^NSEBANK',
    symbols: ['HDFCBANK', 'ICICIBANK', 'KOTAKBANK', 'AXISBANK', 'INDUSINDBK', 'IDFCFIRSTB', 'FEDERALBNK', 'AUBANK'],
  },
  {
    name: 'PSU Bank',
    index: 'NIFTY PSU BANK',
    group: 'Financials',
    yahooIndex: '^CNXPSUBANK',
    symbols: ['SBIN', 'BANKBARODA', 'PNB', 'CANBK', 'UNIONBANK', 'INDIANB', 'BANKINDIA'],
  },
  {
    name: 'Fin Services',
    index: 'NIFTY FINANCIAL SERVICES',
    group: 'Financials',
    yahooIndex: 'NIFTY_FIN_SERVICE.NS',
    symbols: ['BAJFINANCE', 'BAJAJFINSV', 'JIOFIN', 'SHRIRAMFIN', 'CHOLAFIN', 'MUTHOOTFIN', 'PFC', 'RECLTD', 'SBILIFE', 'HDFCLIFE'],
  },
  {
    name: 'Cap Markets',
    index: 'NIFTY CAPITAL MARKETS',
    group: 'Financials',
    symbols: ['BSE', 'MCX', 'CDSL', 'CAMS', 'ANGELONE', 'KFINTECH', 'HDFCAMC', 'MOTILALOFS'],
  },
  {
    name: 'IT',
    index: 'NIFTY IT',
    group: 'Tech & media',
    yahooIndex: '^CNXIT',
    symbols: ['TCS', 'INFY', 'HCLTECH', 'WIPRO', 'TECHM', 'LTIM', 'PERSISTENT', 'COFORGE', 'MPHASIS', 'KPITTECH'],
  },
  {
    name: 'Media',
    index: 'NIFTY MEDIA',
    group: 'Tech & media',
    yahooIndex: '^CNXMEDIA',
    symbols: ['SUNTV', 'ZEEL', 'PVRINOX', 'NAZARA', 'SAREGAMA'],
  },
  {
    name: 'Auto',
    index: 'NIFTY AUTO',
    group: 'Consumption',
    yahooIndex: '^CNXAUTO',
    symbols: ['MARUTI', 'M&M', 'BAJAJ-AUTO', 'EICHERMOT', 'HEROMOTOCO', 'TVSMOTOR', 'BHARATFORG', 'MOTHERSON', 'ASHOKLEY', 'TIINDIA'],
  },
  {
    name: 'FMCG',
    index: 'NIFTY FMCG',
    group: 'Consumption',
    yahooIndex: '^CNXFMCG',
    symbols: ['HINDUNILVR', 'ITC', 'NESTLEIND', 'BRITANNIA', 'TATACONSUM', 'DABUR', 'GODREJCP', 'MARICO', 'COLPAL', 'VBL'],
  },
  {
    name: 'Cons Durables',
    index: 'NIFTY CONSUMER DURABLES',
    group: 'Consumption',
    yahooIndex: 'NIFTY_CONSR_DURBL.NS',
    symbols: ['TITAN', 'DIXON', 'HAVELLS', 'VOLTAS', 'BLUESTARCO', 'CROMPTON', 'KALYANKJIL', 'TRENT'],
  },
  {
    name: 'Realty',
    index: 'NIFTY REALTY',
    group: 'Consumption',
    yahooIndex: '^CNXREALTY',
    symbols: ['DLF', 'GODREJPROP', 'OBEROIRLTY', 'LODHA', 'PHOENIXLTD', 'PRESTIGE', 'BRIGADE'],
  },
  {
    name: 'Tourism',
    index: 'NIFTY INDIA TOURISM',
    group: 'Consumption',
    symbols: ['INDIGO', 'INDHOTEL', 'IRCTC', 'JUBLFOOD', 'EIHOTEL', 'LEMONTREE'],
  },
  {
    name: 'Energy',
    index: 'NIFTY ENERGY',
    group: 'Commodities & energy',
    yahooIndex: '^CNXENERGY',
    symbols: ['RELIANCE', 'NTPC', 'ONGC', 'POWERGRID', 'COALINDIA', 'BPCL', 'IOC', 'TATAPOWER', 'GAIL', 'ADANIGREEN'],
  },
  {
    name: 'Metal',
    index: 'NIFTY METAL',
    group: 'Commodities & energy',
    yahooIndex: '^CNXMETAL',
    symbols: ['TATASTEEL', 'HINDALCO', 'JSWSTEEL', 'VEDL', 'JINDALSTEL', 'NMDC', 'SAIL', 'NATIONALUM', 'HINDZINC'],
  },
  {
    name: 'Chemicals',
    index: 'NIFTY CHEMICALS',
    group: 'Commodities & energy',
    symbols: ['PIDILITIND', 'SRF', 'PIIND', 'UPL', 'DEEPAKNTR', 'NAVINFLUOR', 'TATACHEM', 'SOLARINDS'],
  },
  {
    name: 'Cement',
    index: 'NIFTY CEMENT',
    group: 'Commodities & energy',
    symbols: ['ULTRACEMCO', 'GRASIM', 'AMBUJACEM', 'SHREECEM', 'ACC', 'DALBHARAT', 'JKCEMENT'],
  },
  {
    name: 'Infra',
    index: 'NIFTY INFRASTRUCTURE',
    group: 'Industrials & PSU',
    yahooIndex: '^CNXINFRA',
    symbols: ['LT', 'ADANIPORTS', 'BHARTIARTL', 'SIEMENS', 'ABB', 'CUMMINSIND', 'CGPOWER', 'KEI', 'POLYCAB', 'GMRINFRA'],
  },
  {
    name: 'Defence',
    index: 'NIFTY INDIA DEFENCE',
    group: 'Industrials & PSU',
    symbols: ['HAL', 'BEL', 'BDL', 'MAZDOCK', 'COCHINSHIP', 'GRSE', 'BEML', 'DATAPATTNS'],
  },
  {
    name: 'Railways',
    index: 'NIFTY RAILWAYS',
    group: 'Industrials & PSU',
    symbols: ['RVNL', 'IRFC', 'CONCOR', 'TITAGARH', 'RITES', 'IRCON', 'RAILTEL', 'JWL'],
  },
  {
    name: 'Pharma',
    index: 'NIFTY PHARMA',
    group: 'Healthcare',
    yahooIndex: '^CNXPHARMA',
    symbols: ['SUNPHARMA', 'CIPLA', 'DRREDDY', 'DIVISLAB', 'LUPIN', 'AUROPHARMA', 'ZYDUSLIFE', 'TORNTPHARM', 'ALKEM', 'BIOCON'],
  },
  {
    name: 'Healthcare',
    index: 'NIFTY HEALTHCARE INDEX',
    group: 'Healthcare',
    yahooIndex: 'NIFTY_HEALTHCARE.NS',
    symbols: ['APOLLOHOSP', 'MAXHEALTH', 'FORTIS', 'LALPATHLAB', 'SYNGENE', 'LAURUSLABS'],
  },
];

// Core F&O / Liquid NSE stock map built from SECTORS (plus extra new-age & telecom leaders)
const EXTRA_STOCKS: { sym: string; name: string; sector: string; group: string }[] = [
  { sym: 'ETERNAL', name: 'Eternal (Zomato)', sector: 'Cons Durables', group: 'NEW AGE' },
  { sym: 'PAYTM', name: 'One 97 Communications', sector: 'Fin Services', group: 'NEW AGE' },
  { sym: 'NYKAA', name: 'FSN E-Commerce Ventures', sector: 'Cons Durables', group: 'NEW AGE' },
  { sym: 'POLICYBZR', name: 'PB Fintech', sector: 'Fin Services', group: 'NEW AGE' },
  { sym: 'NAUKRI', name: 'Info Edge (India)', sector: 'IT', group: 'NEW AGE' },
  { sym: 'INDUSTOWER', name: 'Indus Towers', sector: 'Infra', group: 'TELECOM' },
  { sym: 'IDEA', name: 'Vodafone Idea', sector: 'Infra', group: 'TELECOM' },
  { sym: 'TATACOMM', name: 'Tata Communications', sector: 'Infra', group: 'TELECOM' },
];

export const SECTOR_TO_CHIP: Record<string, string> = {
  Bank: 'BANKS',
  'PSU Bank': 'PSU BANK',
  'Fin Services': 'FIN SERV',
  'Cap Markets': 'CAP MKTS',
  IT: 'IT',
  Media: 'MEDIA',
  Auto: 'AUTO',
  FMCG: 'FMCG',
  'Cons Durables': 'CONSUMER',
  Realty: 'REALTY',
  Tourism: 'TOURISM',
  Energy: 'ENERGY',
  Metal: 'METAL',
  Chemicals: 'CHEM',
  Cement: 'CEMENT',
  Infra: 'INFRA',
  Defence: 'DEFENCE',
  Railways: 'RAILWAYS',
  Pharma: 'PHARMA',
  Healthcare: 'HEALTHCARE',
};

export interface StockMeta {
  sym: string;
  name: string;
  sector: string;
  group: string;
}

export const CORE_UNIVERSE: StockMeta[] = (() => {
  const seen = new Set<string>();
  const list: StockMeta[] = [];
  for (const sec of SECTORS) {
    for (const sym of sec.symbols) {
      if (seen.has(sym)) continue;
      seen.add(sym);
      list.push({
        sym,
        name: sym,
        sector: sec.name,
        group: SECTOR_TO_CHIP[sec.name] || sec.name.toUpperCase(),
      });
    }
  }
  for (const ex of EXTRA_STOCKS) {
    if (seen.has(ex.sym)) continue;
    seen.add(ex.sym);
    list.push(ex);
  }
  return list;
})();

export const CORE_MAP: Record<string, StockMeta> = Object.fromEntries(
  CORE_UNIVERSE.map((m) => [m.sym, m])
);

// Top 40 liquid NSE F&O leaders scanned by default for Swing Lab radar + backtest so first load is fast (<10s)
export const SWING_SCAN_UNIVERSE: string[] = [
  'RELIANCE', 'TCS', 'HDFCBANK', 'ICICIBANK', 'INFY', 'SBIN', 'BHARTIARTL', 'LT', 'ITC', 'KOTAKBANK',
  'AXISBANK', 'BAJFINANCE', 'MARUTI', 'M&M', 'SUNPHARMA', 'TITAN', 'NTPC', 'HCLTECH', 'ULTRACEMCO', 'TATASTEEL',
  'HINDALCO', 'JSWSTEEL', 'POWERGRID', 'ONGC', 'COALINDIA', 'HAL', 'BEL', 'MAZDOCK', 'TRENT', 'DIXON',
  'BSE', 'CDSL', 'PERSISTENT', 'COFORGE', 'TVSMOTOR', 'EICHERMOT', 'DLF', 'GODREJPROP', 'APOLLOHOSP', 'INDIGO',
  'RVNL', 'IRCTC', 'SIEMENS', 'ABB', 'POLYCAB', 'CIPLA', 'DRREDDY', 'CHOLAFIN', 'SHRIRAMFIN', 'BAJAJ-AUTO',
];

export const SECTOR_NEWS_QUERY: Record<string, string> = {
  Railways: 'railway stocks OR IRCTC OR RVNL OR IRFC',
  Energy: 'power stocks OR oil gas stocks india OR coal india OR ntpc',
  Infra: 'infrastructure stocks india OR L&T order',
  'Cons Durables': 'consumer durables stocks india OR dixon OR voltas OR titan',
  Metal: 'metal stocks india OR tata steel OR hindalco OR jsw steel',
  Tourism: 'hotel stocks india OR indigo OR tourism stocks',
  Defence: 'defence stocks india OR HAL OR BEL OR mazagon dock',
  Auto: 'auto stocks india OR maruti OR mahindra sales',
  Chemicals: 'chemical stocks india OR SRF OR pidilite',
  'PSU Bank': 'psu bank stocks OR SBI OR bank of baroda',
  'Cap Markets': 'BSE share OR CDSL OR MCX OR capital market stocks',
  Realty: 'realty stocks india OR DLF OR godrej properties',
  FMCG: 'fmcg stocks india OR HUL OR ITC OR nestle india',
  'Fin Services': 'nbfc stocks india OR bajaj finance',
  Healthcare: 'hospital stocks india OR apollo hospitals OR max healthcare',
  IT: 'IT stocks india OR infosys OR tcs OR wipro',
  Bank: 'bank stocks india OR HDFC bank OR ICICI bank',
  Pharma: 'pharma stocks india OR sun pharma OR usfda',
  Media: 'media stocks india OR sun tv OR PVR',
  Cement: 'cement stocks india OR ultratech OR ambuja',
};
