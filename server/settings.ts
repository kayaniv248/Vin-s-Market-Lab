import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type {
  AlertScannerConfig,
  AppSettingsConfig,
  BrokerCatalogItem,
  BrokerEnvStatus,
  BrokerId,
  TelegramRecipient,
} from '../src/types/market.ts';
import { dbGetAppState, dbSetAppState } from '../src/db/journal.ts';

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
  telegramRecipients?: TelegramRecipient[];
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
let dbHydrated = false;
let dbHydratePromise: Promise<void> | null = null;
let pendingBrokerWrite: Promise<void> | null = null;
let pendingRecipientsWrite: Promise<void> | null = null;
let statusFlushTimer: ReturnType<typeof setTimeout> | null = null;

const BROKER_STATE_KEY = 'broker_settings';
const RECIPIENTS_STATE_KEY = 'telegram_recipients';

let currentSettings: PersistedSettings = {
  broker: { ...DEFAULT_SETTINGS.broker },
};

function hasEnv(key: string): boolean {
  return String(process.env[key] || '').trim().length > 0;
}

function sanitizeRecipients(rawList: unknown): TelegramRecipient[] {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((r: any) => r && typeof r.chatId === 'string' && r.chatId.trim())
    .slice(0, 100)
    .map((r: any) => ({
      id: typeof r.id === 'string' && r.id ? r.id : crypto.randomUUID(),
      chatId: String(r.chatId).trim(),
      label: String(r.label || r.chatId).trim().slice(0, 60),
      type:
        r.type === 'group' || r.type === 'supergroup' || r.type === 'channel'
          ? r.type
          : 'private',
      active: typeof r.active === 'boolean' ? r.active : true,
      addedAt: typeof r.addedAt === 'string' ? r.addedAt : new Date().toISOString(),
      lastSentAt: typeof r.lastSentAt === 'string' ? r.lastSentAt : null,
      lastError: typeof r.lastError === 'string' ? r.lastError : null,
    }));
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
      if (Array.isArray(raw.telegramRecipients)) {
        currentSettings.telegramRecipients = sanitizeRecipients(raw.telegramRecipients);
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

function queueBrokerDbWrite() {
  const snapshot: Record<string, unknown> = { ...currentSettings.broker };
  const p = dbSetAppState(BROKER_STATE_KEY, snapshot)
    .catch((err) => {
      console.error('Could not save broker settings to Cloud SQL:', err);
    })
    .finally(() => {
      if (pendingBrokerWrite === p) pendingBrokerWrite = null;
    });
  pendingBrokerWrite = p;
}

function queueRecipientsDbWrite() {
  if (statusFlushTimer) {
    clearTimeout(statusFlushTimer);
    statusFlushTimer = null;
  }
  const snapshot: Record<string, unknown> = {
    list: (currentSettings.telegramRecipients || []).map((r) => ({ ...r })),
  };
  const p = dbSetAppState(RECIPIENTS_STATE_KEY, snapshot)
    .catch((err) => {
      console.error('Could not save Telegram recipients to Cloud SQL:', err);
    })
    .finally(() => {
      if (pendingRecipientsWrite === p) pendingRecipientsWrite = null;
    });
  pendingRecipientsWrite = p;
}

function scheduleRecipientStatusDbFlush() {
  if (statusFlushTimer) return;
  statusFlushTimer = setTimeout(() => {
    statusFlushTimer = null;
    queueRecipientsDbWrite();
  }, 10000);
  statusFlushTimer.unref?.();
}

export async function flushSettingsDbWrites(): Promise<void> {
  await Promise.all([pendingBrokerWrite, pendingRecipientsWrite].filter(Boolean));
}

export async function hydrateSettingsFromDb(): Promise<void> {
  loadSettingsOnce();
  if (dbHydrated) return;
  if (dbHydratePromise) return dbHydratePromise;
  dbHydratePromise = (async () => {
    try {
      const [dbBroker, dbRecipients] = await Promise.all([
        dbGetAppState<Partial<AppSettingsConfig>>(BROKER_STATE_KEY),
        dbGetAppState<{ list?: unknown }>(RECIPIENTS_STATE_KEY),
      ]);

      let changedLocal = false;

      if (dbBroker && typeof dbBroker === 'object') {
        if (dbBroker.activeBroker && VALID_BROKERS.includes(dbBroker.activeBroker)) {
          currentSettings.broker.activeBroker = dbBroker.activeBroker;
        }
        if (typeof dbBroker.fallbackToYahoo === 'boolean') {
          currentSettings.broker.fallbackToYahoo = dbBroker.fallbackToYahoo;
        }
        if (dbBroker.quoteRefreshSec === 3 || dbBroker.quoteRefreshSec === 5 || dbBroker.quoteRefreshSec === 10) {
          currentSettings.broker.quoteRefreshSec = dbBroker.quoteRefreshSec;
        }
        changedLocal = true;
      } else {
        // Seed DB once from initial defaults/local file
        await dbSetAppState(BROKER_STATE_KEY, { ...currentSettings.broker });
      }

      if (dbRecipients && Array.isArray(dbRecipients.list)) {
        // Cloud SQL is authoritative so removed recipients stay removed across restarts
        currentSettings.telegramRecipients = sanitizeRecipients(dbRecipients.list);
        changedLocal = true;
      } else if ((currentSettings.telegramRecipients || []).length > 0) {
        // Migrate any existing local recipients into Cloud SQL once
        await dbSetAppState(RECIPIENTS_STATE_KEY, {
          list: (currentSettings.telegramRecipients || []).map((r) => ({ ...r })),
        });
      }

      if (changedLocal) {
        saveSettings();
      }
      dbHydrated = true;
    } catch (err) {
      console.error('Could not hydrate settings from Cloud SQL:', err);
    } finally {
      dbHydratePromise = null;
    }
  })();
  return dbHydratePromise;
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
  queueBrokerDbWrite();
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

export function normalizeTelegramChatId(raw: string): string | null {
  const s = String(raw || '').trim();
  if (/^-?\d{4,20}$/.test(s)) return s;
  if (/^@[a-zA-Z0-9_]{4,32}$/.test(s)) return s;
  return null;
}

export function getTelegramRecipients(): TelegramRecipient[] {
  loadSettingsOnce();
  return (currentSettings.telegramRecipients || []).map((r) => ({ ...r }));
}

export function addTelegramRecipient(
  input: { chatId: string; label?: string; type?: TelegramRecipient['type'] },
  primaryChatIds: string[] = []
): { ok: true; recipient: TelegramRecipient } | { ok: false; error: string } {
  loadSettingsOnce();
  const chatId = normalizeTelegramChatId(input.chatId);
  if (!chatId) {
    return {
      ok: false,
      error: 'Enter a valid numeric Telegram Chat ID (e.g. 987654321 or -1001234567890) or @channelusername.',
    };
  }
  const existing = currentSettings.telegramRecipients || [];
  if (primaryChatIds.some((p) => p.toLowerCase() === chatId.toLowerCase())) {
    return { ok: false, error: 'This Chat ID is already active via your primary TELEGRAM_CHAT_ID secret.' };
  }
  if (existing.some((r) => r.chatId.toLowerCase() === chatId.toLowerCase())) {
    return { ok: false, error: 'This Telegram Chat ID is already in your broadcast list.' };
  }
  if (existing.length >= 100) {
    return { ok: false, error: 'Maximum 100 additional Telegram recipients supported.' };
  }

  const label = String(input.label || '').trim().slice(0, 60) || `Recipient ${existing.length + 1}`;
  const type: TelegramRecipient['type'] =
    input.type === 'group' || input.type === 'supergroup' || input.type === 'channel'
      ? input.type
      : chatId.startsWith('-100')
        ? 'supergroup'
        : chatId.startsWith('-')
          ? 'group'
          : chatId.startsWith('@')
            ? 'channel'
            : 'private';

  const recipient: TelegramRecipient = {
    id: crypto.randomUUID(),
    chatId,
    label,
    type,
    active: true,
    addedAt: new Date().toISOString(),
    lastSentAt: null,
    lastError: null,
  };
  currentSettings.telegramRecipients = [...existing, recipient];
  saveSettings();
  queueRecipientsDbWrite();
  return { ok: true, recipient: { ...recipient } };
}

export function updateTelegramRecipient(
  id: string,
  patch: { active?: boolean; label?: string }
): TelegramRecipient | null {
  loadSettingsOnce();
  const list = currentSettings.telegramRecipients || [];
  const idx = list.findIndex((r) => r.id === id);
  if (idx === -1) return null;
  const item = { ...list[idx] };
  if (typeof patch.active === 'boolean') {
    item.active = patch.active;
  }
  if (typeof patch.label === 'string') {
    const clean = patch.label.trim().slice(0, 60);
    if (clean) item.label = clean;
  }
  const next = [...list];
  next[idx] = item;
  currentSettings.telegramRecipients = next;
  saveSettings();
  queueRecipientsDbWrite();
  return { ...item };
}

export function deleteTelegramRecipient(id: string): boolean {
  loadSettingsOnce();
  const list = currentSettings.telegramRecipients || [];
  const next = list.filter((r) => r.id !== id);
  if (next.length === list.length) return false;
  currentSettings.telegramRecipients = next;
  saveSettings();
  queueRecipientsDbWrite();
  return true;
}

export function recordRecipientDeliveryStatus(chatId: string, ok: boolean, error?: string) {
  loadSettingsOnce();
  const list = currentSettings.telegramRecipients || [];
  const idx = list.findIndex((r) => r.chatId.toLowerCase() === chatId.toLowerCase());
  if (idx === -1) return;
  const prev = list[idx];
  const nowIso = new Date().toISOString();
  const nextItem: TelegramRecipient = {
    ...prev,
    lastSentAt: ok ? nowIso : prev.lastSentAt || null,
    lastError: ok ? null : String(error || 'Delivery failed').slice(0, 140),
  };
  const next = [...list];
  next[idx] = nextItem;
  currentSettings.telegramRecipients = next;
  saveSettings();
  scheduleRecipientStatusDbFlush();
}

export function migrateTelegramRecipientChatId(oldChatId: string, newChatId: string): boolean {
  loadSettingsOnce();
  const normalizedNew = normalizeTelegramChatId(newChatId);
  if (!normalizedNew) return false;
  const list = currentSettings.telegramRecipients || [];
  const oldIdx = list.findIndex((r) => r.chatId.toLowerCase() === oldChatId.toLowerCase());
  if (oldIdx === -1) return false;

  const newExistsIdx = list.findIndex(
    (r, idx) => idx !== oldIdx && r.chatId.toLowerCase() === normalizedNew.toLowerCase()
  );
  if (newExistsIdx !== -1) {
    // New supergroup ID is already saved — drop the obsolete basic-group duplicate
    currentSettings.telegramRecipients = list.filter((_, idx) => idx !== oldIdx);
  } else {
    const next = [...list];
    next[oldIdx] = {
      ...next[oldIdx],
      chatId: normalizedNew,
      type: 'supergroup',
      lastError: null,
    };
    currentSettings.telegramRecipients = next;
  }
  saveSettings();
  queueRecipientsDbWrite();
  return true;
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
