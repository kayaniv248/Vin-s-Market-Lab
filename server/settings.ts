import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type {
  AlertScannerConfig,
  AppSettingsConfig,
  BrokerCatalogItem,
  BrokerEnvStatus,
  BrokerId,
} from '../src/types/market.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

export const VALID_BROKERS: readonly BrokerId[] = [
  'upstox',
  'zerodha',
  'dhan',
  'angelone',
  'fyers',
  'yahoo',
];

export interface BrokerDefinition {
  id: BrokerId;
  name: string;
  tagline: string;
  realTimeQuotes: boolean;
  intradayCandles: boolean;
  optionChain: boolean;
  tokenResetNote: string;
  docsUrl: string;
  envSpec: { envKey: string; label: string; required: boolean }[];
}

export const BROKER_DEFINITIONS: Record<BrokerId, BrokerDefinition> = {
  upstox: {
    id: 'upstox',
    name: 'Upstox',
    tagline: 'Full real-time NSE quotes, 1m–60m intraday candles, and live Option Chain with Greeks.',
    realTimeQuotes: true,
    intradayCandles: true,
    optionChain: true,
    tokenResetNote: 'Analytics or daily access token resets at 3:30 AM IST if using daily OAuth; read-only analytics tokens last up to 1 year.',
    docsUrl: 'https://upstox.com/developer/api-documentation/open-api/',
    envSpec: [
      { envKey: 'UPSTOX_ACCESS_TOKEN', label: 'Upstox Access / Analytics Token', required: true },
    ],
  },
  zerodha: {
    id: 'zerodha',
    name: 'Zerodha Kite',
    tagline: 'Real-time NSE/BSE quotes via Kite Connect v3 Quote API with auto-fallback for charts & OI.',
    realTimeQuotes: true,
    intradayCandles: false,
    optionChain: false,
    tokenResetNote: 'Kite Connect access token expires daily around 6:00 AM IST; update ZERODHA_ACCESS_TOKEN before market open.',
    docsUrl: 'https://kite.trade/docs/connect/v3/',
    envSpec: [
      { envKey: 'ZERODHA_API_KEY', label: 'Kite Connect API Key', required: true },
      { envKey: 'ZERODHA_ACCESS_TOKEN', label: 'Daily Kite Access Token', required: true },
    ],
  },
  dhan: {
    id: 'dhan',
    name: 'DhanHQ',
    tagline: 'Low-latency NSE equity & index quotes via Dhan v2 MarketFeed API.',
    realTimeQuotes: true,
    intradayCandles: false,
    optionChain: false,
    tokenResetNote: 'DhanHQ access tokens generated from web.dhan.co expire every 24 hours.',
    docsUrl: 'https://dhanhq.co/docs/v2/',
    envSpec: [
      { envKey: 'DHAN_CLIENT_ID', label: 'Dhan Client ID', required: true },
      { envKey: 'DHAN_ACCESS_TOKEN', label: 'Dhan Access Token', required: true },
    ],
  },
  angelone: {
    id: 'angelone',
    name: 'Angel One SmartAPI',
    tagline: 'Real-time NSE quotes via Angel One SmartAPI Full Quote endpoint.',
    realTimeQuotes: true,
    intradayCandles: false,
    optionChain: false,
    tokenResetNote: 'SmartAPI JWT token is valid for the trading session; refresh ANGEL_JWT_TOKEN after daily TOTP login.',
    docsUrl: 'https://smartapi.angelone.in/docs',
    envSpec: [
      { envKey: 'ANGEL_API_KEY', label: 'SmartAPI Market Data API Key', required: true },
      { envKey: 'ANGEL_CLIENT_CODE', label: 'Angel One Client Code', required: true },
      { envKey: 'ANGEL_JWT_TOKEN', label: 'SmartAPI Session JWT Token', required: true },
    ],
  },
  fyers: {
    id: 'fyers',
    name: 'Fyers v3',
    tagline: 'Real-time NSE & BSE quotes via Fyers Data API v3.',
    realTimeQuotes: true,
    intradayCandles: false,
    optionChain: false,
    tokenResetNote: 'Fyers v3 access tokens expire daily at midnight; regenerate via Fyers API portal.',
    docsUrl: 'https://myapi.fyers.in/docsv3',
    envSpec: [
      { envKey: 'FYERS_APP_ID', label: 'Fyers App ID (e.g. XXXXX-100)', required: true },
      { envKey: 'FYERS_ACCESS_TOKEN', label: 'Fyers Access Token', required: true },
    ],
  },
  yahoo: {
    id: 'yahoo',
    name: 'Yahoo Finance Public',
    tagline: 'Zero-key delayed public NSE quotes & historical OHLCV candles.',
    realTimeQuotes: false,
    intradayCandles: true,
    optionChain: false,
    tokenResetNote: 'No API key or daily login required. Public quotes may be delayed by 1–15 minutes.',
    docsUrl: 'https://finance.yahoo.com/',
    envSpec: [],
  },
};

export interface PersistedSettings {
  broker: AppSettingsConfig;
  alerts?: Partial<AlertScannerConfig>;
}

const DEFAULT_SETTINGS: PersistedSettings = {
  broker: {
    activeBroker: hasEnv('UPSTOX_ACCESS_TOKEN')
      ? 'upstox'
      : hasEnv('ZERODHA_API_KEY') && hasEnv('ZERODHA_ACCESS_TOKEN')
        ? 'zerodha'
        : hasEnv('DHAN_CLIENT_ID') && hasEnv('DHAN_ACCESS_TOKEN')
          ? 'dhan'
          : hasEnv('ANGEL_API_KEY') && hasEnv('ANGEL_JWT_TOKEN')
            ? 'angelone'
            : hasEnv('FYERS_APP_ID') && hasEnv('FYERS_ACCESS_TOKEN')
              ? 'fyers'
              : 'upstox',
    fallbackToYahoo: true,
    quoteRefreshSec: 5,
  },
};

let loaded = false;
let currentSettings: PersistedSettings = {
  broker: { ...DEFAULT_SETTINGS.broker },
};

function hasEnv(key: string): boolean {
  return String(process.env[key] || '').trim().length > 0;
}

function loadSettingsOnce() {
  if (loaded) return;
  loaded = true;
  try {
    if (!fs.existsSync(SETTINGS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      const b = raw.broker || {};
      if (VALID_BROKERS.includes(b.activeBroker)) {
        currentSettings.broker.activeBroker = b.activeBroker;
      }
      if (typeof b.fallbackToYahoo === 'boolean') {
        currentSettings.broker.fallbackToYahoo = b.fallbackToYahoo;
      }
      if (b.quoteRefreshSec === 3 || b.quoteRefreshSec === 5 || b.quoteRefreshSec === 10) {
        currentSettings.broker.quoteRefreshSec = b.quoteRefreshSec;
      }
      if (raw.alerts && typeof raw.alerts === 'object') {
        currentSettings.alerts = raw.alerts;
      }
    }
  } catch {
    // Use defaults if file cannot be read
  }
}

function saveSettings() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(currentSettings, null, 2), 'utf8');
  } catch {
    // Non-fatal in read-only runtimes
  }
}

export function getAppSettings(): AppSettingsConfig {
  loadSettingsOnce();
  return { ...currentSettings.broker };
}

export function updateAppSettings(patch: Partial<AppSettingsConfig>): AppSettingsConfig {
  loadSettingsOnce();
  if (patch.activeBroker && VALID_BROKERS.includes(patch.activeBroker)) {
    currentSettings.broker.activeBroker = patch.activeBroker;
  }
  if (typeof patch.fallbackToYahoo === 'boolean') {
    currentSettings.broker.fallbackToYahoo = patch.fallbackToYahoo;
  }
  if (patch.quoteRefreshSec === 3 || patch.quoteRefreshSec === 5 || patch.quoteRefreshSec === 10) {
    currentSettings.broker.quoteRefreshSec = patch.quoteRefreshSec;
  }
  saveSettings();
  return { ...currentSettings.broker };
}

export function getPersistedAlertOverrides(): Partial<AlertScannerConfig> | undefined {
  loadSettingsOnce();
  return currentSettings.alerts ? { ...currentSettings.alerts } : undefined;
}

export function savePersistedAlertConfig(cfg: AlertScannerConfig) {
  loadSettingsOnce();
  currentSettings.alerts = { ...cfg };
  saveSettings();
}

export function isBrokerConfigured(id: BrokerId): boolean {
  if (id === 'yahoo') return true;
  const def = BROKER_DEFINITIONS[id];
  return def.envSpec.every((item) => !item.required || hasEnv(item.envKey));
}

export function getBrokerEnvStatuses(id: BrokerId): BrokerEnvStatus[] {
  return BROKER_DEFINITIONS[id].envSpec.map((item) => ({
    envKey: item.envKey,
    label: item.label,
    present: hasEnv(item.envKey),
    required: item.required,
  }));
}

export function resolveEffectiveBroker(): BrokerId {
  const cfg = getAppSettings();
  if (cfg.activeBroker === 'yahoo') return 'yahoo';
  if (isBrokerConfigured(cfg.activeBroker)) return cfg.activeBroker;
  return cfg.fallbackToYahoo ? 'yahoo' : cfg.activeBroker;
}

export function buildBrokerCatalog(
  runtimeMap: Record<BrokerId, { active: boolean; lastTickAt: string | null; lastError: string | null }>
): BrokerCatalogItem[] {
  return VALID_BROKERS.map((id) => {
    const def = BROKER_DEFINITIONS[id];
    const rt = runtimeMap[id];
    return {
      id,
      name: def.name,
      tagline: def.tagline,
      realTimeQuotes: def.realTimeQuotes,
      intradayCandles: def.intradayCandles,
      optionChain: def.optionChain,
      tokenResetNote: def.tokenResetNote,
      docsUrl: def.docsUrl,
      envKeys: getBrokerEnvStatuses(id),
      configured: isBrokerConfigured(id),
      active: rt?.active ?? false,
      lastTickAt: rt?.lastTickAt ?? null,
      lastError: rt?.lastError ?? null,
    };
  });
}
