import 'dotenv/config';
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
  getAppSettings,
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
  getAlertsState,
  getPostMarketAudit,
  getPostMarketPreviewImage,
  getPrimaryEnvChatIds,
  getTelegramBotUsername,
  probeTelegramBot,
  runAlertScan,
  sendTestTelegramAlert,
  startAlertScanner,
  triggerMorningTokenCheck,
  triggerOpeningBellBrief,
  triggerPostMarketTelegramReport,
  triggerPreMarketBattlePlanTelegram,
  updateAlertConfig,
  verifyTelegramChatTarget,
} from './server/alerts.ts';
import { verifyUpstoxTokenHealth } from './server/morningBrief.ts';
import { getOptionChain, searchOptionUnderlyings } from './server/options.ts';
import { getOptionBuySellSignals } from './server/optionSignals.ts';
import { getOptionStraddlePulse } from './server/straddle.ts';
import { clearOrbScanCache, getOrbBreakoutScan } from './server/orb.ts';
import { getPreMarketBattlePlan } from './server/premarket.ts';
import { getMarketPulse } from './server/pulse.ts';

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
  app.use(express.json({ limit: '16kb' }));

  // Transport & browser security headers (iframe-safe for preview and Android TWA)
  app.use((req, res, next) => {
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    if (isHttps) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    next();
  });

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

  // Settings: Broker API & Telegram API configuration (never exposes raw secrets)
  app.get('/api/settings', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildSettingsState());
  });

  app.patch('/api/settings', (req, res) => {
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

    if (nextBroker && nextBroker !== prevBroker) {
      clearMarketQuoteCaches();
      clearOrbScanCache();
      verifyUpstoxTokenHealth().catch(() => {});
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, config: updated, state: buildSettingsState() });
  });

  app.post('/api/settings/broker/test', async (req, res) => {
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

  app.post('/api/settings/telegram/test', async (req, res) => {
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

  app.post('/api/settings/telegram/recipients', async (req, res) => {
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
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      ok: true,
      recipient: added.recipient,
      state: buildSettingsState(),
      alertsState: getAlertsState(),
    });
  });

  app.patch('/api/settings/telegram/recipients/:id', (req, res) => {
    const id = String(req.params.id || '').slice(0, 64);
    const body = req.body || {};
    const updated = updateTelegramRecipient(id, {
      active: typeof body.active === 'boolean' ? body.active : undefined,
      label: typeof body.label === 'string' ? body.label : undefined,
    });
    if (!updated) {
      return res.status(404).json({ error: 'Telegram recipient not found' });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      recipient: updated,
      state: buildSettingsState(),
      alertsState: getAlertsState(),
    });
  });

  app.delete('/api/settings/telegram/recipients/:id', (req, res) => {
    const id = String(req.params.id || '').slice(0, 64);
    const removed = deleteTelegramRecipient(id);
    if (!removed) {
      return res.status(404).json({ error: 'Telegram recipient not found' });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      state: buildSettingsState(),
      alertsState: getAlertsState(),
    });
  });

  app.post('/api/settings/telegram/discover', async (_req, res) => {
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

  // Smart Money live F&O tape + replay frames
  app.get('/api/sm/live', async (_req, res) => {
    try {
      const data = await getSmartMoneySnapshot();
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load Smart Money feed' });
    }
  });

  // Sector Map horizon
  app.get('/api/sector/horizon', async (req, res) => {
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
  app.get('/api/sector/detail', async (req, res) => {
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
  app.get('/api/chart', async (req, res) => {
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
  app.get('/api/chart/tick', async (req, res) => {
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
  app.get('/api/research', async (req, res) => {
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
  app.get('/api/lab/swing', async (_req, res) => {
    try {
      const data = await getSwingLabSummary();
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to run Swing Lab scan' });
    }
  });

  // Search stocks & sectors
  app.get('/api/search', async (req, res) => {
    const q = String(req.query.q || '').slice(0, 40);
    try {
      const results = await searchMarket(q);
      res.json({ results });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Search failed' });
    }
  });

  // Live Option Chain, PCR & Max Pain (Upstox v2)
  app.get('/api/options/search', async (req, res) => {
    const q = String(req.query.q || '').slice(0, 40);
    try {
      const results = await searchOptionUnderlyings(q);
      res.json({ results });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Option symbol search failed' });
    }
  });

  app.get('/api/options/chain', async (req, res) => {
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
  app.get('/api/options/straddle', async (req, res) => {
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
  app.get('/api/options/signals', async (req, res) => {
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
  app.get('/api/scanner/orb', async (req, res) => {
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
  app.get('/api/pulse', async (req, res) => {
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
  app.get('/api/premarket', async (req, res) => {
    const force = req.query.refresh === '1';
    try {
      const data = await getPreMarketBattlePlan(force);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to load Pre-Market Battle Plan' });
    }
  });

  app.post('/api/premarket/send-telegram', async (_req, res) => {
    try {
      const result = await triggerPreMarketBattlePlanTelegram();
      res.status(result.ok ? 200 : 400).json(result);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to send Pre-Market Battle Plan' });
    }
  });

  // Live Alerts & Telegram Notifier endpoints
  app.get('/api/alerts', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(getAlertsState());
  });

  app.post('/api/alerts/rules', (req, res) => {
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
    res.status(201).json({ rule, state: getAlertsState() });
  });

  app.delete('/api/alerts/rules/:id', (req, res) => {
    const id = String(req.params.id || '').slice(0, 64);
    const removed = deleteCustomAlertRule(id);
    if (!removed) return res.status(404).json({ error: 'Alert rule not found' });
    res.json({ ok: true, state: getAlertsState() });
  });

  app.patch('/api/alerts/config', (req, res) => {
    const body = req.body || {};
    const updated = updateAlertConfig({
      autoBuySell: typeof body.autoBuySell === 'boolean' ? body.autoBuySell : undefined,
      autoSwing: typeof body.autoSwing === 'boolean' ? body.autoSwing : undefined,
      autoOptionOi: typeof body.autoOptionOi === 'boolean' ? body.autoOptionOi : undefined,
      autoOptionSignals: typeof body.autoOptionSignals === 'boolean' ? body.autoOptionSignals : undefined,
      autoOrbVwap: typeof body.autoOrbVwap === 'boolean' ? body.autoOrbVwap : undefined,
      morningTokenCheck: typeof body.morningTokenCheck === 'boolean' ? body.morningTokenCheck : undefined,
      morningBrief: typeof body.morningBrief === 'boolean' ? body.morningBrief : undefined,
      postMarketReport: typeof body.postMarketReport === 'boolean' ? body.postMarketReport : undefined,
      telegramEnabled: typeof body.telegramEnabled === 'boolean' ? body.telegramEnabled : undefined,
      thresholdPct: typeof body.thresholdPct === 'number' ? body.thresholdPct : undefined,
    });
    res.json({ config: updated, state: getAlertsState() });
  });

  // Post-Market 1-Lot Re-Analysis of Sent Alerts / Notifications
  app.get('/api/postmarket/analysis', async (req, res) => {
    const scope = req.query.scope === 'all' ? 'all' : 'today';
    const delivery = req.query.delivery === 'all' ? 'all' : 'sent';
    try {
      const data = await getPostMarketAudit(scope, delivery);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to run Post-Market 1-Lot analysis' });
    }
  });

  app.get('/api/postmarket/image', async (req, res) => {
    const type = req.query.type === 'stock' ? 'stock' : 'summary';
    const label = typeof req.query.label === 'string' ? req.query.label.slice(0, 40) : undefined;
    const delivery = req.query.delivery === 'all' ? 'all' : 'sent';
    try {
      const png = await getPostMarketPreviewImage(type, label, delivery);
      if (!png) {
        return res.status(404).json({ error: 'No logged post-market trades available to render yet.' });
      }
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      res.send(png);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to render post-market PNG image' });
    }
  });

  app.post('/api/postmarket/send-telegram', async (req, res) => {
    const delivery = req.body?.delivery === 'all' ? 'all' : 'sent';
    try {
      const result = await triggerPostMarketTelegramReport(delivery);
      res.status(result.ok ? 200 : 400).json(result);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed to send Post-Market report' });
    }
  });

  app.post('/api/alerts/scan', async (_req, res) => {
    try {
      const { newAlerts } = await runAlertScan({ manual: true });
      res.json({ newCount: newAlerts.length, newAlerts, state: getAlertsState() });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Alert scan failed' });
    }
  });

  app.post('/api/alerts/clear', (_req, res) => {
    clearAlertHistory();
    res.json({ ok: true, state: getAlertsState() });
  });

  app.post('/api/alerts/test-telegram', async (_req, res) => {
    const result = await sendTestTelegramAlert();
    res.status(result.ok ? 200 : 400).json({ ...result, state: getAlertsState() });
  });

  app.post('/api/alerts/morning/check-token', async (req, res) => {
    const notifyTelegram = req.body?.notifyTelegram !== false;
    try {
      const result = await triggerMorningTokenCheck(notifyTelegram);
      res.json({ ...result, state: getAlertsState() });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Token check failed' });
    }
  });

  app.post('/api/alerts/morning/send-brief', async (_req, res) => {
    try {
      const result = await triggerOpeningBellBrief();
      res.status(result.ok ? 200 : 400).json({ ...result, state: getAlertsState() });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Opening Bell brief failed' });
    }
  });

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

  startAlertScanner();

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Vin's Market running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
