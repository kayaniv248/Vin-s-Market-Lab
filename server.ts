import 'dotenv/config';
import compression from 'compression';
import crypto from 'crypto';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import type { BrokerId, HorizonRange, SettingsStateResponse, TelegramTestResult } from './src/types/market.ts';
import {
  clearMarketQuoteCaches,
  getChartLiveTick,
  getMarketStatus,
  getResearchNote,
  getSectorDetail,
  getSectorHorizon,
  getSmartMoneySnapshot,
  getStockChart,
  getSwingLabSummary,
  searchMarket,
} from './server/dataService.ts';
import { getUpstoxStatus } from './server/upstox.ts';
import { getAllBrokerRuntimeStatus, testBrokerConnection } from './server/brokers.ts';
import {
  BROKER_DEFINITIONS,
  VALID_BROKERS,
  addTelegramRecipient,
  buildBrokerCatalog,
  deleteTelegramRecipient,
  flushSettingsDbWrites,
  getAppSettings,
  hydrateSettingsFromDb,
  normalizeTelegramChatId,
  resolveEffectiveBroker,
  updateAppSettings,
  updateTelegramRecipient,
} from './server/settings.ts';
import { YAHOO_INDICES } from './server/universe.ts';
import {
  addCustomAlertRule,
  clearAlertHistory,
  deleteCustomAlertRule,
  discoverTelegramSubscribers,
  ensureAlertsHydrated,
  getAlertsState,
  getLiveZoneChartPreview,
  getPostMarketAudit,
  getPrimaryEnvChatIds,
  getPrimaryTelegramOtpTarget,
  getTelegramBotUsername,
  probeTelegramBot,
  runAlertScan,
  runBackgroundCronTick,
  sendTelegramOtpToPrimary,
  sendTestTelegramAlert,
  startAlertScanner,
  triggerMorningTokenCheck,
  triggerOpeningBellBrief,
  triggerPostMarketTelegramReport,
  triggerPreMarketBattlePlanTelegram,
  triggerTomorrowOutlookTelegram,
  updateAlertConfig,
  verifyTelegramChatTarget,
} from './server/alerts.ts';
import { getJournalAlerts } from './server/postMarket.ts';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import { getOrCreateUser } from './src/db/users.ts';
import {
  buildTelegramLogsCsv,
  buildTelegramLogsJpg,
  buildTelegramLogsPdf,
  buildTradesCsv,
  buildTradesJpg,
  buildTradesPdf,
  dispatchReportToTelegram,
  getReportSummary,
  getTelegramLogsReport,
} from './server/reports.ts';
import { verifyUpstoxTokenHealth } from './server/morningBrief.ts';
import { getOptionChain, searchOptionUnderlyings } from './server/options.ts';
import { getOptionBuySellSignals } from './server/optionSignals.ts';
import { getOptionStraddlePulse } from './server/straddle.ts';
import { clearOrbScanCache, getOrbBreakoutScan } from './server/orb.ts';
import { getPreMarketBattlePlan } from './server/premarket.ts';
import { getMarketPulse } from './server/pulse.ts';
import { getTomorrowOutlook } from './server/tomorrowOutlook.ts';
import {
  claimInitialAdminPassword,
  createRateLimiter,
  getPublicAuthStatus,
  isRequestAuthenticated,
  issueTelegramOtp,
  requireAccessWhenLocked,
  requireAdmin,
  revokeRequestSession,
  securityHeadersMiddleware,
  updateSecurityPreferences,
  verifyAdminLogin,
  verifySameOriginOnMutations,
  verifyTelegramOtp,
  getClientIp,
} from './server/security.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const SYMBOL_RE = /^\^?[A-Za-z0-9&_-]{1,24}$/;
const VALID_TFS = new Set(['1m', '5m', '15m', '60m', '1d']);
const VALID_RANGES = new Set<HorizonRange>(['today', 'w1', 'm1', 'm3']);

function cleanSym(raw: unknown, fallback = 'NIFTY'): string | null {
  const s = String(raw || fallback).trim().toUpperCase();
  return SYMBOL_RE.test(s) ? s : null;
}

const PACKAGE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const SHA256_FINGERPRINT_RE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

function getAndroidAssetLinks() {
  const rawPkg = String(process.env.ANDROID_PACKAGE_NAME || 'com.vinsmarket.app').trim();
  const packageName = PACKAGE_NAME_RE.test(rawPkg) ? rawPkg : 'com.vinsmarket.app';

  const rawFingerprints = String(process.env.ANDROID_SHA256_FINGERPRINTS || '')
    .split(',')
    .map((fp) => fp.trim().toUpperCase())
    .filter((fp) => SHA256_FINGERPRINT_RE.test(fp));

  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: packageName,
        sha256_cert_fingerprints: rawFingerprints,
      },
    },
  ];
}

const PRIVACY_POLICY_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Privacy Policy — Vin's Market</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; background: #edf0f3; color: #141a26; margin: 0; padding: 24px 16px; line-height: 1.6; }
      main { max-width: 720px; margin: 0 auto; background: #fff; border: 1px solid #d9dee6; border-radius: 12px; padding: 28px; }
      h1 { margin: 0 0 8px; font-size: 24px; }
      h2 { margin: 22px 0 6px; font-size: 16px; }
      p, li { font-size: 14px; color: #374151; }
      .meta { font-size: 12px; color: #6b7385; margin-bottom: 18px; }
      a { color: #1b8a4b; }
    </style>
  </head>
  <body>
    <main>
      <h1>Privacy Policy — Vin's Market</h1>
      <p class="meta">Effective Date: 2026 &middot; Package: com.vinsmarket.app</p>
      <p>Vin's Market is an informational Indian stock market analytics dashboard displaying NSE market data, sector rotation, candlestick charts, option chains, and price alerts.</p>
      <h2>1. Data We Collect</h2>
      <ul>
        <li><strong>No personal account data required:</strong> Vin's Market does not require sign-up or collect personal identity, contacts, location, camera, or microphone data.</li>
        <li><strong>Local preferences:</strong> UI preferences and cached static assets are stored locally on your device to enable fast loading and mobile installation.</li>
        <li><strong>Optional alerts:</strong> If you configure your own Telegram bot or read-only market data token on your private server instance, those credentials remain on the server and are never shared with third parties.</li>
      </ul>
      <h2>2. Security &amp; Encryption</h2>
      <p>All traffic between the mobile app and server is encrypted in transit using HTTPS/TLS with HSTS enabled. Domain verification for Android Trusted Web Activity (TWA) is published at <a href="/.well-known/assetlinks.json">/.well-known/assetlinks.json</a>.</p>
      <h2>3. Financial Disclaimer</h2>
      <p>Market data and analytical indicators are provided strictly for informational and educational purposes and do not constitute SEBI-registered investment advice or brokerage services.</p>
      <h2>4. Contact</h2>
      <p>For privacy or security inquiries, refer to <a href="/.well-known/security.txt">/.well-known/security.txt</a> or return to <a href="/">Vin's Market</a>.</p>
    </main>
  </body>
</html>`;

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  const httpServer = http.createServer(app);
  app.use(compression({ threshold: 1024 }));
  app.use(express.json({ limit: '16kb' }));

  // Hardened security headers (CSP, HSTS, nosniff, Referrer-Policy, Permissions-Policy, no-store on /api/*)
  app.use(securityHeadersMiddleware);
  app.use('/api', verifySameOriginOnMutations);

  // Tiered per-IP rate limiting
  const generalApiLimiter = createRateLimiter({
    name: 'api_general',
    windowMs: 60 * 1000,
    max: 180,
    message: 'Too many requests. Please slow down and try again in a moment.',
  });
  const authLimiter = createRateLimiter({
    name: 'api_auth',
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: 'Too many authentication attempts. Please wait before trying again.',
  });
  const actionLimiter = createRateLimiter({
    name: 'api_action',
    windowMs: 60 * 1000,
    max: 15,
    message: 'Action rate limit reached. Please wait a minute before sending again.',
  });
  const imageLimiter = createRateLimiter({
    name: 'api_image',
    windowMs: 60 * 1000,
    max: 30,
    message: 'Image preview rate limit reached. Please wait a moment.',
  });
  const otpRequestLimiter = createRateLimiter({
    name: 'api_otp_req',
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: 'Too many OTP requests. Please wait 15 minutes before requesting another code.',
  });

  app.use('/api', generalApiLimiter);

  // Google Play Store / Android Digital Asset Links (Trusted Web Activity domain verification)
  app.get('/.well-known/assetlinks.json', (_req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json(getAndroidAssetLinks());
  });

  // RFC 9116 Security Disclosure Policy
  app.get('/.well-known/security.txt', (req, res) => {
    const proto = req.secure || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    const rawHost = String(req.get('host') || '').trim();
    const host = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost) ? rawHost : 'localhost:3000';
    const canonical = `${proto}://${host}/.well-known/security.txt`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(
      [
        `Canonical: ${canonical}`,
        `Policy: ${proto}://${host}/privacy`,
        'Preferred-Languages: en',
        'Expires: 2028-01-01T00:00:00.000Z',
      ].join('\n') + '\n',
    );
  });

  // Google Play Store required Privacy Policy URL
  app.get('/privacy', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(PRIVACY_POLICY_HTML);
  });

  function buildSettingsState(): SettingsStateResponse {
    const config = getAppSettings();
    const effective = resolveEffectiveBroker();
    const alertsState = getAlertsState();
    return {
      config,
      effectiveBroker: effective,
      effectiveBrokerName: BROKER_DEFINITIONS[effective].name,
      brokers: buildBrokerCatalog(getAllBrokerRuntimeStatus()),
      telegram: {
        ...alertsState.telegram,
        enabled: alertsState.config.telegramEnabled,
        botUsername: getTelegramBotUsername(),
      },
      alertsConfig: alertsState.config,
      morning: alertsState.morning,
      marketStatus: alertsState.marketStatus,
    };
  }

  // Health & feed status (never exposes any secret token)
  app.get('/api/status', (_req, res) => {
    const up = getUpstoxStatus();
    const effective = resolveEffectiveBroker();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      marketStatus: getMarketStatus(),
      feedSource: effective,
      effectiveBrokerName: BROKER_DEFINITIONS[effective].name,
      activeBroker: getAppSettings().activeBroker,
      upstox: up,
      time: new Date().toISOString(),
    });
  });

  // App Protection & Admin Authentication Routes
  const authStatusFor = (req: express.Request) => getPublicAuthStatus(req, getPrimaryTelegramOtpTarget());

  app.get('/api/auth/status', (req, res) => {
    res.json(authStatusFor(req));
  });

  app.post('/api/auth/setup', authLimiter, (req, res) => {
    const result = claimInitialAdminPassword(req.body?.password);
    if (!result.ok) {
      return res.status(400).json({ error: result.error || 'Could not set admin password.' });
    }
    const base = authStatusFor(req);
    res.status(201).json({
      ok: true,
      token: result.token,
      scope: result.scope || 'settings',
      expiresAt: result.expiresAt,
      status: {
        ...base,
        configured: true,
        needsSetup: false,
        authenticated: true,
        sessionAuthenticated: true,
        settingsAuthenticated: true,
      },
    });
  });

  app.post('/api/auth/login', authLimiter, (req, res) => {
    const requestedScope = req.body?.scope === 'session' ? 'session' : 'settings';
    const result = verifyAdminLogin(req.body?.password, getClientIp(req), requestedScope);
    if (!result.ok) {
      if (result.retryAfterSec) {
        res.setHeader('Retry-After', String(result.retryAfterSec));
      }
      return res.status(result.status || 401).json({ error: result.error || 'Authentication failed.' });
    }
    const base = authStatusFor(req);
    const isSettings = result.scope === 'settings';
    res.json({
      ok: true,
      token: result.token,
      scope: result.scope,
      expiresAt: result.expiresAt,
      status: {
        ...base,
        authenticated: isSettings,
        settingsAuthenticated: isSettings,
        sessionAuthenticated: true,
      },
    });
  });

  app.post('/api/auth/otp/request', otpRequestLimiter, async (req, res) => {
    const target = getPrimaryTelegramOtpTarget();
    if (!target.available) {
      return res.status(400).json({
        error: 'Configure TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Settings → Secrets to enable Telegram OTP.',
      });
    }
    const result = await issueTelegramOtp(sendTelegramOtpToPrimary, getClientIp(req));
    if (!result.ok) {
      if (result.retryAfterSec) {
        res.setHeader('Retry-After', String(result.retryAfterSec));
      }
      return res.status(result.status || 400).json({ error: result.error || 'Could not send OTP.' });
    }
    res.json({
      ok: true,
      maskedChatId: result.maskedChatId,
      expiresInSec: result.expiresInSec,
      cooldownSec: result.cooldownSec,
      status: authStatusFor(req),
    });
  });

  app.post('/api/auth/otp/verify', authLimiter, (req, res) => {
    const result = verifyTelegramOtp(req.body?.code, getClientIp(req));
    if (!result.ok) {
      if (result.retryAfterSec) {
        res.setHeader('Retry-After', String(result.retryAfterSec));
      }
      return res.status(result.status || 401).json({ error: result.error || 'Invalid OTP code.' });
    }
    const base = authStatusFor(req);
    res.json({
      ok: true,
      token: result.token,
      scope: 'settings',
      expiresAt: result.expiresAt,
      status: {
        ...base,
        authenticated: true,
        sessionAuthenticated: true,
        settingsAuthenticated: true,
      },
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    revokeRequestSession(req);
    res.json({ ok: true, status: authStatusFor(req) });
  });

  app.patch('/api/auth/settings', requireAdmin, authLimiter, (req, res) => {
    const body = req.body || {};
    const result = updateSecurityPreferences({
      fullLock: typeof body.fullLock === 'boolean' ? body.fullLock : undefined,
      currentPassword: typeof body.currentPassword === 'string' ? body.currentPassword : undefined,
      newPassword: typeof body.newPassword === 'string' ? body.newPassword : undefined,
    });
    if (!result.ok) {
      return res.status(400).json({ error: result.error || 'Could not update security settings.' });
    }
    res.json({
      ok: true,
      fullLock: result.fullLock,
      passwordChanged: result.passwordChanged,
      status: authStatusFor(req),
    });
  });

  // Settings: Broker API & Telegram API configuration (admin protected, never exposes raw secrets)
  app.get('/api/settings', requireAdmin, async (_req, res) => {
    await hydrateSettingsFromDb();
    res.json(buildSettingsState());
  });

  app.patch('/api/settings', requireAdmin, async (req, res) => {
    await hydrateSettingsFromDb();
    const body = req.body || {};
    const prevBroker = getAppSettings().activeBroker;

    let nextBroker: BrokerId | undefined;
    if (body.activeBroker !== undefined) {
      const candidate = String(body.activeBroker).trim() as BrokerId;
      if (!VALID_BROKERS.includes(candidate)) {
        return res.status(400).json({ error: 'Unsupported broker provider selected.' });
      }
      nextBroker = candidate;
    }

    let nextRefresh: 3 | 5 | 10 | undefined;
    if (body.quoteRefreshSec !== undefined) {
      const r = Number(body.quoteRefreshSec);
      if (r === 3 || r === 5 || r === 10) {
        nextRefresh = r;
      } else {
        return res.status(400).json({ error: 'Quote refresh interval must be 3, 5, or 10 seconds.' });
      }
    }

    const updated = updateAppSettings({
      activeBroker: nextBroker,
      fallbackToYahoo: typeof body.fallbackToYahoo === 'boolean' ? body.fallbackToYahoo : undefined,
      quoteRefreshSec: nextRefresh,
    });
    await flushSettingsDbWrites();

    if (nextBroker && nextBroker !== prevBroker) {
      clearMarketQuoteCaches();
      clearOrbScanCache();
      verifyUpstoxTokenHealth().catch(() => {});
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, config: updated, state: buildSettingsState() });
  });

  app.post('/api/settings/broker/test', requireAdmin, actionLimiter, async (req, res) => {
    const rawBroker = req.body?.broker;
    let target: BrokerId = getAppSettings().activeBroker;
    if (rawBroker !== undefined) {
      const candidate = String(rawBroker).trim() as BrokerId;
      if (!VALID_BROKERS.includes(candidate)) {
        return res.status(400).json({ error: 'Unsupported broker provider.' });
      }
      target = candidate;
    }
    try {
      const result = await testBrokerConnection(target);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ result, state: buildSettingsState() });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Broker connection test failed' });
    }
  });

  app.post('/api/settings/telegram/test', requireAdmin, actionLimiter, async (req, res) => {
    const mode = req.body?.mode === 'probe' ? 'probe' : 'send';
    const rawChatId = req.body?.chatId !== undefined ? String(req.body.chatId).trim() : '';
    const targetChatId = rawChatId ? normalizeTelegramChatId(rawChatId) : undefined;
    if (rawChatId && !targetChatId) {
      return res.status(400).json({ error: 'Invalid Telegram Chat ID.' });
    }
    const checkedAt = new Date().toISOString();
    try {
      if (mode === 'probe') {
        const probe = await probeTelegramBot();
        const result: TelegramTestResult = {
          ok: probe.ok,
          botUsername: probe.botUsername,
          botName: probe.botName,
          message: probe.ok
            ? `Bot verified: ${probe.botName || 'Telegram Bot'}${probe.botUsername ? ` (${probe.botUsername})` : ''}`
            : probe.error || 'Could not reach Telegram bot.',
          checkedAt,
        };
        res.setHeader('Cache-Control', 'no-store');
        return res.status(probe.ok ? 200 : 400).json({ result, state: buildSettingsState(), alertsState: getAlertsState() });
      }

      const sent = await sendTestTelegramAlert(targetChatId || undefined);
      const countText =
        sent.totalTargets && sent.totalTargets > 1
          ? ` to ${sent.deliveredCount}/${sent.totalTargets} recipients`
          : targetChatId
            ? ` to chat ${targetChatId}`
            : ' to your Telegram chat';
      const result: TelegramTestResult = {
        ok: sent.ok,
        botUsername: sent.botUsername,
        botName: sent.botName,
        deliveredCount: sent.deliveredCount,
        totalTargets: sent.totalTargets,
        message: sent.ok
          ? `Test message delivered${sent.botUsername ? ` via ${sent.botUsername}` : ''}${countText}.`
          : sent.error || 'Telegram test message failed.',
        checkedAt,
      };
      res.setHeader('Cache-Control', 'no-store');
      return res.status(sent.ok ? 200 : 400).json({ result, state: buildSettingsState(), alertsState: getAlertsState() });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Telegram verification failed' });
    }
  });

  app.post('/api/settings/telegram/recipients', requireAdmin, actionLimiter, async (req, res) => {
    await hydrateSettingsFromDb();
    const body = req.body || {};
    const verified = await verifyTelegramChatTarget(String(body.chatId || ''));
    if (!verified.ok) {
      return res.status(400).json({ error: verified.error });
    }
    const rawLabel = typeof body.label === 'string' ? body.label.trim() : '';
    const requestedType =
      body.type === 'group' || body.type === 'supergroup' || body.type === 'channel' || body.type === 'private'
        ? body.type
        : undefined;
    const added = addTelegramRecipient(
      {
        chatId: verified.chatId,
        label: rawLabel || verified.suggestedLabel,
        type: verified.type || requestedType,
      },
      getPrimaryEnvChatIds()
    );
    if (!added.ok) {
      return res.status(400).json({ error: added.error });
    }
    await flushSettingsDbWrites();
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      ok: true,
      recipient: added.recipient,
      state: buildSettingsState(),
      alertsState: getAlertsState(),
    });
  });

  app.patch('/api/settings/telegram/recipients/:id', requireAdmin, async (req, res) => {
    await hydrateSettingsFromDb();
    const id = String(req.params.id || '').slice(0, 64);
    const body = req.body || {};
    const updated = updateTelegramRecipient(id, {
      active: typeof body.active === 'boolean' ? body.active : undefined,
      label: typeof body.label === 'string' ? body.label : undefined,
    });
    if (!updated) {
      return res.status(404).json({ error: 'Telegram recipient not found' });
    }
    await flushSettingsDbWrites();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      recipient: updated,
      state: buildSettingsState(),
      alertsState: getAlertsState(),
    });
  });

  app.delete('/api/settings/telegram/recipients/:id', requireAdmin, async (req, res) => {
    await hydrateSettingsFromDb();
    const id = String(req.params.id || '').slice(0, 64);
    const removed = deleteTelegramRecipient(id);
    if (!removed) {
      return res.status(404).json({ error: 'Telegram recipient not found' });
    }
    await flushSettingsDbWrites();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      state: buildSettingsState(),
      alertsState: getAlertsState(),
    });
  });

  app.post('/api/settings/telegram/discover', requireAdmin, actionLimiter, async (_req, res) => {
    try {
      const discovery = await discoverTelegramSubscribers();
      res.setHeader('Cache-Control', 'no-store');
      res.status(discovery.ok ? 200 : 400).json({
        ...discovery,
        state: buildSettingsState(),
      });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to detect Telegram subscribers' });
    }
  });

  // Smart Money live F&O tape (lightweight: replay frames fetched on demand via /api/sm/replay)
  app.get('/api/sm/live', requireAccessWhenLocked, async (_req, res) => {
    try {
      const data = await getSmartMoneySnapshot();
      const { replaySteps, ...liveOnly } = data;
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ...liveOnly,
        replayCount: replaySteps?.length ?? 0,
      });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load Smart Money feed' });
    }
  });

  // Smart Money intraday session replay frames (fetched on demand when Session Replay is opened)
  app.get('/api/sm/replay', requireAccessWhenLocked, async (_req, res) => {
    try {
      const data = await getSmartMoneySnapshot();
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        updatedAt: data.updatedAt,
        replaySteps: data.replaySteps ?? [],
      });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load session replay frames' });
    }
  });

  // Sector Map horizon
  app.get('/api/sector/horizon', requireAccessWhenLocked, async (req, res) => {
    const raw = String(req.query.range || 'today') as HorizonRange;
    const range: HorizonRange = VALID_RANGES.has(raw) ? raw : 'today';
    try {
      const data = await getSectorHorizon(range);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load Sector Horizon' });
    }
  });

  // Sector drill-down
  app.get('/api/sector/detail', requireAccessWhenLocked, async (req, res) => {
    const name = String(req.query.name || 'Bank').trim().slice(0, 40);
    const raw = String(req.query.range || 'today') as HorizonRange;
    const range: HorizonRange = VALID_RANGES.has(raw) ? raw : 'today';
    try {
      const data = await getSectorDetail(name, range);
      if (!data) return res.status(404).json({ error: 'Unknown sector' });
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load sector details' });
    }
  });

  // Interactive Chart + SMC + Swing signals
  app.get('/api/chart', requireAccessWhenLocked, async (req, res) => {
    const sym = cleanSym(req.query.sym, 'RELIANCE');
    if (!sym) return res.status(400).json({ error: 'Invalid symbol' });
    const rawTf = String(req.query.tf || '1d');
    const tf = VALID_TFS.has(rawTf) ? rawTf : '1d';
    const strat = req.query.strat ? String(req.query.strat).slice(0, 60) : undefined;
    const exit = req.query.exit ? String(req.query.exit).slice(0, 20) : undefined;

    try {
      const data = await getStockChart(sym, tf, strat, exit);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load chart data' });
    }
  });

  // Real-time live tick for the open chart (Upstox 2-3s or Yahoo 5s)
  app.get('/api/chart/tick', requireAccessWhenLocked, async (req, res) => {
    const sym = cleanSym(req.query.sym, 'NIFTY');
    if (!sym) return res.status(400).json({ error: 'Invalid symbol' });
    const rawTf = String(req.query.tf || '5m');
    const tf = VALID_TFS.has(rawTf) ? rawTf : '5m';
    try {
      const tick = await getChartLiveTick(sym, tf);
      res.setHeader('Cache-Control', 'no-store');
      res.json(tick);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to fetch live tick' });
    }
  });

  // Plain-language company research note
  app.get('/api/research', requireAccessWhenLocked, async (req, res) => {
    const sym = cleanSym(req.query.sym, '');
    if (!sym) return res.status(400).json({ error: 'Invalid symbol' });
    if (sym in YAHOO_INDICES) {
      return res.status(400).json({ error: 'Indices do not have a company research note.' });
    }
    try {
      const data = await getResearchNote(sym);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to build research note' });
    }
  });

  // Swing Lab backtest + live VCP radar
  app.get('/api/lab/swing', requireAccessWhenLocked, async (_req, res) => {
    try {
      const data = await getSwingLabSummary();
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to run Swing Lab scan' });
    }
  });

  // Search stocks & sectors
  app.get('/api/search', requireAccessWhenLocked, async (req, res) => {
    const q = String(req.query.q || '').slice(0, 40);
    try {
      const results = await searchMarket(q);
      res.json({ results });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Search failed' });
    }
  });

  // Live Option Chain, PCR & Max Pain (Upstox v2)
  app.get('/api/options/search', requireAccessWhenLocked, async (req, res) => {
    const q = String(req.query.q || '').slice(0, 40);
    try {
      const results = await searchOptionUnderlyings(q);
      res.json({ results });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Option symbol search failed' });
    }
  });

  app.get('/api/options/chain', requireAccessWhenLocked, async (req, res) => {
    const sym = cleanSym(req.query.sym, 'NIFTY');
    if (!sym) return res.status(400).json({ error: 'Invalid underlying symbol' });
    const rawExpiry = req.query.expiry ? String(req.query.expiry).trim() : undefined;
    const expiry = rawExpiry && /^\d{4}-\d{2}-\d{2}$/.test(rawExpiry) ? rawExpiry : undefined;
    try {
      const data = await getOptionChain(sym, expiry);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load Option Chain' });
    }
  });

  // ATM Straddle Decay & Live Strike ΔOI Pulse
  app.get('/api/options/straddle', requireAccessWhenLocked, async (req, res) => {
    const sym = cleanSym(req.query.sym, 'NIFTY');
    if (!sym) return res.status(400).json({ error: 'Invalid underlying symbol' });
    const rawExpiry = req.query.expiry ? String(req.query.expiry).trim() : undefined;
    const expiry = rawExpiry && /^\d{4}-\d{2}-\d{2}$/.test(rawExpiry) ? rawExpiry : undefined;
    try {
      const data = await getOptionStraddlePulse(sym, expiry);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load ATM Straddle pulse' });
    }
  });

  // Index Option & Stock Option BUY/SELL Suggestions
  app.get('/api/options/signals', requireAccessWhenLocked, async (req, res) => {
    const force = req.query.refresh === '1';
    try {
      const data = await getOptionBuySellSignals(force);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to generate option BUY/SELL suggestions' });
    }
  });

  // 15m Opening Range Breakout (ORB), VWAP Cross & Volume Spike Scanner
  app.get('/api/scanner/orb', requireAccessWhenLocked, async (req, res) => {
    const force = req.query.refresh === '1';
    try {
      const data = await getOrbBreakoutScan(force);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to run ORB/VWAP scanner' });
    }
  });

  // Global Cues, GIFT Nifty, India VIX, FII/DII, Market Regime, Impact News & Event Calendar
  app.get('/api/pulse', requireAccessWhenLocked, async (req, res) => {
    const force = req.query.refresh === '1';
    try {
      const data = await getMarketPulse(force);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load Market Pulse' });
    }
  });

  // 8:55 AM Pre-Market Battle Plan
  app.get('/api/premarket', requireAccessWhenLocked, async (req, res) => {
    const force = req.query.refresh === '1';
    try {
      const data = await getPreMarketBattlePlan(force);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load Pre-Market Battle Plan' });
    }
  });

  app.post('/api/premarket/send-telegram', requireAdmin, actionLimiter, async (_req, res) => {
    try {
      const result = await triggerPreMarketBattlePlanTelegram();
      res.status(result.ok ? 200 : 400).json(result);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to send Pre-Market Battle Plan' });
    }
  });

  // Tomorrow's Market Outlook (Rule-Based 4-Pillar + Server-Side AI News & Earnings Synthesis)
  app.get('/api/outlook/tomorrow', requireAccessWhenLocked, async (req, res) => {
    const force = req.query.refresh === '1';
    try {
      const data = await getTomorrowOutlook(force);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to generate Tomorrow Market Outlook' });
    }
  });

  app.post('/api/outlook/send-telegram', requireAdmin, actionLimiter, async (_req, res) => {
    try {
      const result = await triggerTomorrowOutlookTelegram();
      res.status(result.ok ? 200 : 400).json(result);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to send Tomorrow Market Outlook' });
    }
  });

  // Live Alerts & Telegram Notifier endpoints (redact recipient PII when unauthenticated & omit heavy savedOutcome.legs)
  const serializeAlertsStateFor = (req: express.Request) => {
    const state = getAlertsState();
    const compactAlerts = state.alerts.map((a) => {
      if (!a.savedOutcome?.legs) return a;
      const { legs: _legs, ...outcomeSummary } = a.savedOutcome;
      return { ...a, savedOutcome: outcomeSummary };
    });
    if (!isRequestAuthenticated(req)) {
      return {
        ...state,
        alerts: compactAlerts,
        telegram: {
          ...state.telegram,
          primaryChatIdsCount: 0,
          activeRecipientsCount: 0,
          recipients: [],
          lastError: null,
        },
        morning: {
          ...state.morning,
          tokenError: null,
        },
      };
    }
    return {
      ...state,
      alerts: compactAlerts,
    };
  };

  // Firebase Auth user sync endpoint (Cloud SQL users table)
  app.get('/api/cloud-auth/me', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const email = req.user!.email ?? '';
      const user = await getOrCreateUser(uid, email);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ user: { id: user.id, uid: user.uid, email: user.email } });
    } catch (error: unknown) {
      console.error('Failed to sync authenticated user:', error);
      const message = error instanceof Error ? error.message : 'Failed to sync user';
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/alerts', requireAccessWhenLocked, async (req, res) => {
    await ensureAlertsHydrated();
    res.json(serializeAlertsStateFor(req));
  });

  app.post('/api/alerts/rules', requireAccessWhenLocked, async (req, res) => {
    await ensureAlertsHydrated();
    const body = req.body || {};
    const sym = cleanSym(body.sym, '');
    if (!sym) return res.status(400).json({ error: 'Enter a valid NSE symbol (e.g. RELIANCE, HAL, NIFTY).' });
    const side = body.side === 'SELL' ? 'SELL' : 'BUY';
    const condition = body.condition === 'BELOW' ? 'BELOW' : 'ABOVE';
    const targetPrice = Number(body.targetPrice);
    if (!Number.isFinite(targetPrice) || targetPrice <= 0 || targetPrice > 10000000) {
      return res.status(400).json({ error: 'Enter a valid positive target price.' });
    }
    const note = typeof body.note === 'string' ? body.note.slice(0, 120) : '';
    const rule = addCustomAlertRule({ sym, side, condition, targetPrice, note });
    res.status(201).json({ rule, state: serializeAlertsStateFor(req) });
  });

  app.delete('/api/alerts/rules/:id', requireAccessWhenLocked, async (req, res) => {
    await ensureAlertsHydrated();
    const id = String(req.params.id || '').slice(0, 64);
    const removed = deleteCustomAlertRule(id);
    if (!removed) return res.status(404).json({ error: 'Alert rule not found' });
    res.json({ ok: true, state: serializeAlertsStateFor(req) });
  });

  app.patch('/api/alerts/config', requireAdmin, (req, res) => {
    const body = req.body || {};
    const updated = updateAlertConfig({
      autoBuySell: typeof body.autoBuySell === 'boolean' ? body.autoBuySell : undefined,
      autoSwing: typeof body.autoSwing === 'boolean' ? body.autoSwing : undefined,
      autoOptionOi: typeof body.autoOptionOi === 'boolean' ? body.autoOptionOi : undefined,
      autoOptionSignals: typeof body.autoOptionSignals === 'boolean' ? body.autoOptionSignals : undefined,
      autoOrbVwap: typeof body.autoOrbVwap === 'boolean' ? body.autoOrbVwap : undefined,
      autoDemandSupply: typeof body.autoDemandSupply === 'boolean' ? body.autoDemandSupply : undefined,
      telegramAlertMode:
        body.telegramAlertMode === 'ALL_RULES' ||
        body.telegramAlertMode === 'DZ_SZ_ANCHOR' ||
        body.telegramAlertMode === 'CONFLUENCE'
          ? body.telegramAlertMode
          : undefined,
      requireDsZoneAnchor: typeof body.requireDsZoneAnchor === 'boolean' ? body.requireDsZoneAnchor : undefined,
      demandSupplyMinScore: typeof body.demandSupplyMinScore === 'number' ? body.demandSupplyMinScore : undefined,
      preMarketBattlePlan: typeof body.preMarketBattlePlan === 'boolean' ? body.preMarketBattlePlan : undefined,
      preMarketBattlePlanTime: typeof body.preMarketBattlePlanTime === 'string' ? body.preMarketBattlePlanTime : undefined,
      morningTokenCheck: typeof body.morningTokenCheck === 'boolean' ? body.morningTokenCheck : undefined,
      morningTokenCheckTime: typeof body.morningTokenCheckTime === 'string' ? body.morningTokenCheckTime : undefined,
      morningBrief: typeof body.morningBrief === 'boolean' ? body.morningBrief : undefined,
      morningBriefTime: typeof body.morningBriefTime === 'string' ? body.morningBriefTime : undefined,
      postMarketReport: typeof body.postMarketReport === 'boolean' ? body.postMarketReport : undefined,
      postMarketReportTime: typeof body.postMarketReportTime === 'string' ? body.postMarketReportTime : undefined,
      tomorrowOutlook: typeof body.tomorrowOutlook === 'boolean' ? body.tomorrowOutlook : undefined,
      tomorrowOutlookTime: typeof body.tomorrowOutlookTime === 'string' ? body.tomorrowOutlookTime : undefined,
      telegramEnabled: typeof body.telegramEnabled === 'boolean' ? body.telegramEnabled : undefined,
      thresholdPct: typeof body.thresholdPct === 'number' ? body.thresholdPct : undefined,
    });
    res.json({ config: updated, state: getAlertsState() });
  });

  // Full alert journal history for deep in-app "Why Loss" step-by-step timeline (read-only)
  app.get('/api/alerts/history', requireAccessWhenLocked, async (req, res) => {
    const scope = req.query.scope === 'all' ? 'all' : 'today';
    try {
      await ensureAlertsHydrated();
      const all = getJournalAlerts();
      if (scope === 'today') {
        const todayIst = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
        const filtered = all.filter((a) => {
          if (a.sessionDate) return a.sessionDate === todayIst;
          const ts = Date.parse(a.time);
          if (Number.isNaN(ts)) return false;
          return new Date(ts + 5.5 * 3600 * 1000).toISOString().slice(0, 10) === todayIst;
        });
        res.setHeader('Cache-Control', 'no-store');
        return res.json({ alerts: filtered, total: filtered.length });
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ alerts: all, total: all.length });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load alert history' });
    }
  });

  // Live Demand/Supply zone candlestick chart PNG preview (same renderer used in Telegram stock alerts)
  app.get('/api/alerts/zone-chart', requireAccessWhenLocked, async (req, res) => {
    const rawSym = String(req.query.sym || '').trim().toUpperCase().replace(/[^A-Z0-9._&-]/g, '');
    if (!rawSym) return res.status(400).json({ error: 'Missing sym query param' });
    const side = String(req.query.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
    try {
      const png = await getLiveZoneChartPreview(rawSym, side);
      if (!png) return res.status(404).json({ error: `No active zone chart available for ${rawSym}` });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      res.send(png);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to render zone chart' });
    }
  });

  // Post-Market 1-Lot Re-Analysis of Sent Alerts / Notifications
  app.get('/api/postmarket/analysis', requireAccessWhenLocked, async (req, res) => {
    const scope = req.query.scope === 'all' ? 'all' : 'today';
    const delivery = req.query.delivery === 'all' ? 'all' : 'sent';
    const forceRefresh = req.query.refresh === '1';
    try {
      await ensureAlertsHydrated();
      const data = await getPostMarketAudit(scope, delivery, forceRefresh);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to run Post-Market 1-Lot analysis' });
    }
  });

  app.post('/api/postmarket/send-telegram', requireAdmin, actionLimiter, async (req, res) => {
    const delivery = req.body?.delivery === 'all' ? 'all' : 'sent';
    try {
      await ensureAlertsHydrated();
      const result = await triggerPostMarketTelegramReport(delivery);
      res.status(result.ok ? 200 : 400).json(result);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to send Post-Market report' });
    }
  });

  // ==========================================
  // Dedicated Reports (Daily / Monthly / Yearly / Telegram Logs)
  // ==========================================
  app.get('/api/reports/summary', requireAccessWhenLocked, async (req, res) => {
    const mode = req.query.mode === 'monthly' || req.query.mode === 'yearly' ? req.query.mode : 'daily';
    const periodKey = typeof req.query.period === 'string' ? req.query.period.slice(0, 12) : undefined;
    const delivery = req.query.delivery === 'all' ? 'all' : 'sent';
    const inst = typeof req.query.inst === 'string' ? req.query.inst.slice(0, 20) : undefined;
    const outcome = typeof req.query.outcome === 'string' ? req.query.outcome.slice(0, 20) : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 60) : undefined;
    try {
      await ensureAlertsHydrated();
      const data = await getReportSummary({
        mode,
        periodKey,
        delivery,
        filters: { inst, outcome, search },
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load report summary' });
    }
  });

  app.get('/api/reports/telegram-logs', requireAccessWhenLocked, async (req, res) => {
    const fromDate = typeof req.query.from === 'string' ? req.query.from.slice(0, 10) : undefined;
    const toDate = typeof req.query.to === 'string' ? req.query.to.slice(0, 10) : undefined;
    const category = typeof req.query.category === 'string' ? req.query.category.slice(0, 40) : undefined;
    const status = typeof req.query.status === 'string' ? req.query.status.slice(0, 12) : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 60) : undefined;
    const limit = Number(req.query.limit) || 200;
    const offset = Number(req.query.offset) || 0;
    try {
      const data = await getTelegramLogsReport({
        fromDate,
        toDate,
        category,
        status,
        search,
        limit,
        offset,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load Telegram logs' });
    }
  });

  app.get('/api/reports/export', requireAccessWhenLocked, imageLimiter, async (req, res) => {
    const rawTab = typeof req.query.tab === 'string' ? req.query.tab : 'daily';
    const tab: 'daily' | 'monthly' | 'yearly' | 'telegram' =
      rawTab === 'monthly' || rawTab === 'yearly' || rawTab === 'telegram' ? rawTab : 'daily';
    const rawFmt = typeof req.query.format === 'string' ? req.query.format : 'pdf';
    const format: 'pdf' | 'jpg' | 'csv' =
      rawFmt === 'jpg' || rawFmt === 'csv' ? rawFmt : 'pdf';

    try {
      await ensureAlertsHydrated();
      const todayStamp = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

      if (tab === 'telegram') {
        const fromDate = typeof req.query.from === 'string' ? req.query.from.slice(0, 10) : undefined;
        const toDate = typeof req.query.to === 'string' ? req.query.to.slice(0, 10) : undefined;
        const category = typeof req.query.category === 'string' ? req.query.category.slice(0, 40) : undefined;
        const status = typeof req.query.status === 'string' ? req.query.status.slice(0, 12) : undefined;
        const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 60) : undefined;
        const logsRes = await getTelegramLogsReport({
          fromDate,
          toDate,
          category,
          status,
          search,
          limit: 500,
        });
        const subtitle = fromDate || toDate ? `${fromDate || 'start'} to ${toDate || 'today'}` : 'All Logged Sends';
        const baseName = `vins-market-telegram-logs-${todayStamp}`;

        if (format === 'csv') {
          const buf = buildTelegramLogsCsv(logsRes);
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          res.setHeader('Content-Disposition', `attachment; filename="${baseName}.csv"`);
          res.setHeader('Cache-Control', 'no-store');
          return res.send(buf);
        }
        if (format === 'jpg') {
          const buf = buildTelegramLogsJpg(logsRes, subtitle);
          res.setHeader('Content-Type', 'image/jpeg');
          res.setHeader('Content-Disposition', `attachment; filename="${baseName}.jpg"`);
          res.setHeader('Cache-Control', 'no-store');
          return res.send(buf);
        }
        const buf = await buildTelegramLogsPdf(logsRes, subtitle);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}.pdf"`);
        res.setHeader('Cache-Control', 'no-store');
        return res.send(buf);
      }

      const periodKey = typeof req.query.period === 'string' ? req.query.period.slice(0, 12) : undefined;
      const delivery = req.query.delivery === 'all' ? 'all' : 'sent';
      const inst = typeof req.query.inst === 'string' ? req.query.inst.slice(0, 20) : undefined;
      const outcome = typeof req.query.outcome === 'string' ? req.query.outcome.slice(0, 20) : undefined;
      const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 60) : undefined;
      const report = await getReportSummary({
        mode: tab,
        periodKey,
        delivery,
        filters: { inst, outcome, search },
      });
      const baseName = `vins-market-report-${report.mode}-${report.periodKey}`;

      if (format === 'csv') {
        const buf = buildTradesCsv(report);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}.csv"`);
        res.setHeader('Cache-Control', 'no-store');
        return res.send(buf);
      }
      if (format === 'jpg') {
        const buf = buildTradesJpg(report);
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}.jpg"`);
        res.setHeader('Cache-Control', 'no-store');
        return res.send(buf);
      }
      const buf = await buildTradesPdf(report);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${baseName}.pdf"`);
      res.setHeader('Cache-Control', 'no-store');
      return res.send(buf);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to export report' });
    }
  });

  app.post('/api/reports/send-telegram', requireAdmin, actionLimiter, async (req, res) => {
    const rawTab = typeof req.body?.tab === 'string' ? req.body.tab : 'daily';
    const tab: 'daily' | 'monthly' | 'yearly' | 'telegram' =
      rawTab === 'monthly' || rawTab === 'yearly' || rawTab === 'telegram' ? rawTab : 'daily';
    const rawFmt = typeof req.body?.format === 'string' ? req.body.format : 'pdf';
    const format: 'jpg' | 'pdf' | 'csv' =
      rawFmt === 'jpg' || rawFmt === 'csv' ? rawFmt : 'pdf';

    try {
      await ensureAlertsHydrated();
      const result = await dispatchReportToTelegram({
        tab,
        format,
        periodKey: typeof req.body?.period === 'string' ? req.body.period.slice(0, 12) : undefined,
        delivery: req.body?.delivery === 'all' ? 'all' : 'sent',
        filters: {
          inst: typeof req.body?.inst === 'string' ? req.body.inst.slice(0, 20) : undefined,
          outcome: typeof req.body?.outcome === 'string' ? req.body.outcome.slice(0, 20) : undefined,
          search: typeof req.body?.search === 'string' ? req.body.search.slice(0, 60) : undefined,
        },
        tgFilters: {
          fromDate: typeof req.body?.from === 'string' ? req.body.from.slice(0, 10) : undefined,
          toDate: typeof req.body?.to === 'string' ? req.body.to.slice(0, 10) : undefined,
          category: typeof req.body?.category === 'string' ? req.body.category.slice(0, 40) : undefined,
          status: typeof req.body?.status === 'string' ? req.body.status.slice(0, 12) : undefined,
          search: typeof req.body?.search === 'string' ? req.body.search.slice(0, 60) : undefined,
        },
      });
      res.status(result.ok ? 200 : 400).json(result);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to send report to Telegram' });
    }
  });

  app.post('/api/alerts/scan', requireAccessWhenLocked, actionLimiter, async (req, res) => {
    try {
      const { newAlerts } = await runAlertScan({ manual: true });
      res.json({ newCount: newAlerts.length, newAlerts, state: serializeAlertsStateFor(req) });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Alert scan failed' });
    }
  });

  app.post('/api/alerts/clear', requireAdmin, (_req, res) => {
    clearAlertHistory();
    res.json({ ok: true, state: getAlertsState() });
  });

  app.post('/api/alerts/test-telegram', requireAdmin, actionLimiter, async (_req, res) => {
    const result = await sendTestTelegramAlert();
    res.status(result.ok ? 200 : 400).json({ ...result, state: getAlertsState() });
  });

  app.post('/api/alerts/morning/check-token', requireAdmin, actionLimiter, async (req, res) => {
    const notifyTelegram = req.body?.notifyTelegram !== false;
    try {
      const result = await triggerMorningTokenCheck(notifyTelegram);
      res.json({ ...result, state: getAlertsState() });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Token check failed' });
    }
  });

  app.post('/api/alerts/morning/send-brief', requireAdmin, actionLimiter, async (_req, res) => {
    try {
      const result = await triggerOpeningBellBrief();
      res.status(result.ok ? 200 : 400).json({ ...result, state: getAlertsState() });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Opening Bell brief failed' });
    }
  });

  // External scheduler endpoint (cron-job.org / UptimeRobot / GitHub Actions) protected by CRON_SECRET
  const handleCronTick: express.RequestHandler = async (req, res) => {
    const expected = (process.env.CRON_SECRET || '').trim();
    if (!expected) {
      return res.status(503).json({
        ok: false,
        error: 'CRON_SECRET is not configured. Add CRON_SECRET in AI Studio Settings → Secrets first.',
      });
    }
    const headerSecret = String(req.headers['x-cron-secret'] || '').trim();
    const authHeader = String(req.headers.authorization || '').trim();
    const bearerSecret = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const querySecret = typeof req.query.key === 'string' ? req.query.key.trim() : '';
    const provided = headerSecret || bearerSecret || querySecret;

    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ ok: false, error: 'Invalid CRON_SECRET.' });
    }

    try {
      const summary = await runBackgroundCronTick();
      res.setHeader('Cache-Control', 'no-store');
      res.json(summary);
    } catch (err: any) {
      res.status(502).json({ ok: false, error: err?.message || 'Background cron tick failed' });
    }
  };
  app.get('/api/cron/tick', actionLimiter, handleCronTick);
  app.post('/api/cron/tick', actionLimiter, handleCronTick);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  await hydrateSettingsFromDb();
  startAlertScanner();

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Vin's Market running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
