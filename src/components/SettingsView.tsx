import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Bell,
  Bot,
  Check,
  Copy,
  ExternalLink,
  RefreshCw,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  AlertsStateResponse,
  BrokerId,
  BrokerTestResult,
  SettingsStateResponse,
  TelegramTestResult,
} from '../types/market';
import { fmtAgo, fmtInr, safeHref } from '../utils/format';

interface SettingsViewProps {
  initialSection?: 'broker' | 'telegram';
  onSectionChange?: (section: 'broker' | 'telegram') => void;
  soundEnabled?: boolean;
  onToggleSound?: () => void;
  onSettingsApplied: (settings: SettingsStateResponse) => void;
  onAlertsStateChange: (next: AlertsStateResponse) => void;
}

const REFRESH_OPTIONS = [3, 5, 10] as const;
const THRESHOLDS = [1.5, 2.0, 3.0, 4.0] as const;

export function SettingsView({
  initialSection = 'broker',
  onSectionChange,
  soundEnabled = true,
  onToggleSound,
  onSettingsApplied,
  onAlertsStateChange,
}: SettingsViewProps) {
  const [section, setSection] = useState<'broker' | 'telegram'>(initialSection);
  const [data, setData] = useState<SettingsStateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [savingBroker, setSavingBroker] = useState<BrokerId | null>(null);
  const [testingBroker, setTestingBroker] = useState<BrokerId | null>(null);
  const [brokerTestResult, setBrokerTestResult] = useState<BrokerTestResult | null>(null);

  const [probingTg, setProbingTg] = useState(false);
  const [testingTg, setTestingTg] = useState(false);
  const [checkingToken, setCheckingToken] = useState(false);
  const [sendingBrief, setSendingBrief] = useState(false);
  const [tgResult, setTgResult] = useState<TelegramTestResult | null>(null);
  const [notifPerm, setNotifPerm] = useState<string>(() =>
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported',
  );

  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/settings');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json: SettingsStateResponse = await res.json();
      setData(json);
    } catch (err: any) {
      setError(err?.message || 'Failed to load settings');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const selectSection = (next: 'broker' | 'telegram') => {
    setSection(next);
    onSectionChange?.(next);
  };

  const patchSettings = async (patch: {
    activeBroker?: BrokerId;
    fallbackToYahoo?: boolean;
    quoteRefreshSec?: 3 | 5 | 10;
  }) => {
    if (patch.activeBroker) setSavingBroker(patch.activeBroker);
    setBrokerTestResult(null);
    try {
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      if (json.state) {
        setData(json.state);
        onSettingsApplied(json.state);
      }
    } catch (err: any) {
      setError(err?.message || 'Could not update broker settings');
    } finally {
      setSavingBroker(null);
    }
  };

  const handleTestBroker = async (brokerId: BrokerId) => {
    setTestingBroker(brokerId);
    setBrokerTestResult(null);
    try {
      const res = await fetch('/api/settings/broker/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ broker: brokerId }),
      });
      const json = await res.json();
      if (json.result) setBrokerTestResult(json.result);
      if (json.state) {
        setData(json.state);
        onSettingsApplied(json.state);
      }
    } catch (err: any) {
      setBrokerTestResult({
        broker: brokerId,
        brokerName: brokerId,
        ok: false,
        configured: false,
        sampleSym: 'NIFTY',
        sampleLtp: null,
        latencyMs: 0,
        message: err?.message || 'Connection test failed',
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setTestingBroker(null);
    }
  };

  const updateAlertPrefs = async (patch: Record<string, unknown>) => {
    const res = await fetch('/api/alerts/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (res.ok) {
      const json = await res.json();
      if (json.state) {
        onAlertsStateChange(json.state);
        await loadSettings();
      }
    }
  };

  const handleTelegramAction = async (mode: 'probe' | 'send') => {
    if (mode === 'probe') setProbingTg(true);
    else setTestingTg(true);
    setTgResult(null);
    try {
      const res = await fetch('/api/settings/telegram/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      const json = await res.json();
      if (json.result) setTgResult(json.result);
      if (json.state) setData(json.state);
      if (json.alertsState) onAlertsStateChange(json.alertsState);
    } catch (err: any) {
      setTgResult({
        ok: false,
        botUsername: null,
        botName: null,
        message: err?.message || 'Telegram verification failed',
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setProbingTg(false);
      setTestingTg(false);
    }
  };

  const handleCheckTokenAndPing = async () => {
    setCheckingToken(true);
    setTgResult(null);
    try {
      const res = await fetch('/api/alerts/morning/check-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notifyTelegram: true }),
      });
      const json = await res.json();
      if (json.state) onAlertsStateChange(json.state);
      await loadSettings();
      setTgResult({
        ok: Boolean(json.tokenValid),
        botUsername: data?.telegram.botUsername || null,
        botName: null,
        message: json.tokenValid
          ? json.telegramSent
            ? 'Active broker token is valid and confirmation was sent to Telegram.'
            : 'Active broker token is valid.'
          : json.tokenError || 'Broker token check failed — verify credentials in Settings → Secrets.',
        checkedAt: new Date().toISOString(),
      });
    } catch (err: any) {
      setTgResult({
        ok: false,
        botUsername: null,
        botName: null,
        message: err?.message || 'Token check failed',
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setCheckingToken(false);
    }
  };

  const handleSendBriefNow = async () => {
    setSendingBrief(true);
    setTgResult(null);
    try {
      const res = await fetch('/api/alerts/morning/send-brief', { method: 'POST' });
      const json = await res.json();
      if (json.state) onAlertsStateChange(json.state);
      await loadSettings();
      setTgResult({
        ok: Boolean(res.ok && json.ok),
        botUsername: data?.telegram.botUsername || null,
        botName: null,
        message: res.ok && json.ok ? 'Opening Bell Market Brief sent to your Telegram.' : json.error || 'Could not send brief.',
        checkedAt: new Date().toISOString(),
      });
    } catch (err: any) {
      setTgResult({
        ok: false,
        botUsername: null,
        botName: null,
        message: err?.message || 'Could not send Opening Bell Brief.',
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setSendingBrief(false);
    }
  };

  const handleRequestBrowserNotif = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    const perm = await Notification.requestPermission();
    setNotifPerm(perm);
  };

  const handleCopyEnvKey = async (envKey: string) => {
    try {
      await navigator.clipboard.writeText(envKey);
      setCopiedKey(envKey);
      window.setTimeout(() => setCopiedKey((prev) => (prev === envKey ? null : prev)), 1500);
    } catch {
      // Clipboard API may be blocked in restricted iframes
    }
  };

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="h-24 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
        <div className="h-80 animate-pulse rounded-lg border border-[#d9dee6] bg-white p-4" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="rounded-lg border border-[#d9dee6] bg-white p-6 text-center">
        <p className="text-sm font-semibold text-[#141a26]">Could not load Settings</p>
        <p className="mt-1 text-xs text-[#6b7385]">{error}</p>
        <button
          onClick={loadSettings}
          className="mt-4 inline-flex min-h-[40px] items-center gap-2 rounded-md bg-[#141a26] px-4 py-2 text-xs font-semibold text-white hover:bg-[#263042]"
        >
          Try again
        </button>
      </div>
    );
  }

  if (!data) return null;

  const selectedBroker = data.brokers.find((b) => b.id === data.config.activeBroker) || data.brokers[0];
  const docsHref = safeHref(selectedBroker.docsUrl);

  return (
    <div className="space-y-5">
      {/* Page Header + Segmented View Switch */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-[#141a26] leading-none">
            SETTINGS <span className="text-[#1b8a4b]">HUB</span>
          </h1>
          <p className="mt-1.5 text-xs text-[#6b7385]">
            Switch market data brokers without code edits · Effective feed{' '}
            <strong className="text-[#141a26]">{data.effectiveBrokerName}</strong> · Telegram{' '}
            <strong className={data.telegram.configured ? 'text-[#1b8a4b]' : 'text-[#d97706]'}>
              {data.telegram.configured ? (data.telegram.enabled ? 'Active' : 'Muted') : 'Secrets Missing'}
            </strong>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center rounded-md border border-[#d9dee6] bg-white p-0.5">
            <button
              type="button"
              onClick={() => selectSection('broker')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                section === 'broker' ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              Broker API
            </button>
            <button
              type="button"
              onClick={() => selectSection('telegram')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                section === 'telegram' ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              <Bot className="h-3.5 w-3.5" />
              Telegram &amp; Alerts
            </button>
          </div>

          <button
            type="button"
            onClick={loadSettings}
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:bg-[#f6f8fa] whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh Status
          </button>
        </div>
      </div>

      {section === 'broker' ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Left 7 Columns: Broker Switcher Grid */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-7">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
              <div>
                <h2 className="font-display text-xl font-bold text-[#141a26]">Select Active Broker API</h2>
                <p className="text-xs text-[#6b7385]">
                  Tap any provider below to route live NSE quotes cleanly without touching source code.
                </p>
              </div>
              <span className="font-mono text-[11px] text-[#6b7385] tabular-nums">
                {data.brokers.filter((b) => b.configured).length}/{data.brokers.length} ready
              </span>
            </div>

            <div className="mt-3 divide-y divide-[#eef1f5]">
              {data.brokers.map((b) => {
                const isSelected = data.config.activeBroker === b.id;
                const isEffective = data.effectiveBroker === b.id;
                const isSaving = savingBroker === b.id;
                return (
                  <div
                    key={b.id}
                    className={`flex flex-col gap-2.5 py-3.5 first:pt-2 last:pb-1 sm:flex-row sm:items-center sm:justify-between ${
                      isSelected ? 'bg-[#f8fafc] -mx-2 px-2 rounded-md' : ''
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-bold text-[#141a26]">{b.name}</span>
                        <span className="text-[#8a93a6]" aria-hidden="true">·</span>
                        <span
                          className={`font-mono text-[11px] font-semibold ${
                            b.configured ? 'text-[#1b8a4b]' : 'text-[#d97706]'
                          }`}
                        >
                          {b.id === 'yahoo'
                            ? 'Zero-Key Fallback'
                            : b.configured
                              ? 'Secrets Saved'
                              : 'Secrets Missing'}
                        </span>
                        {isEffective && (
                          <>
                            <span className="text-[#8a93a6]" aria-hidden="true">·</span>
                            <span className="font-mono text-[11px] font-bold text-[#2563eb]">
                              Live Feed Active
                            </span>
                          </>
                        )}
                      </div>

                      <p className="mt-1 text-xs leading-relaxed text-[#525b6e]">{b.tagline}</p>

                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#6b7385]">
                        <span>Quotes: {b.realTimeQuotes ? 'Real-Time' : 'Delayed'}</span>
                        <span aria-hidden="true">·</span>
                        <span>Intraday Bars: {b.intradayCandles ? 'Native' : 'Yahoo Overlay'}</span>
                        <span aria-hidden="true">·</span>
                        <span>Option Chain: {b.optionChain ? 'Live Greeks' : 'Upstox / Est.'}</span>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleTestBroker(b.id)}
                        disabled={testingBroker === b.id}
                        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 py-2 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60 whitespace-nowrap shrink-0"
                      >
                        <Activity className={`h-3.5 w-3.5 ${testingBroker === b.id ? 'animate-spin' : ''}`} />
                        {testingBroker === b.id ? 'Testing…' : 'Test'}
                      </button>

                      <button
                        type="button"
                        onClick={() => patchSettings({ activeBroker: b.id })}
                        disabled={isSelected || isSaving}
                        className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-md px-3.5 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                          isSelected
                            ? 'bg-[#141a26] text-white'
                            : 'border border-[#141a26] bg-white text-[#141a26] hover:bg-[#141a26] hover:text-white'
                        }`}
                      >
                        {isSelected ? 'Selected' : isSaving ? 'Switching…' : 'Use Broker'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Right 5 Columns: Selected Broker Secrets Checklist, Behavior & Live Test */}
          <div className="space-y-4 lg:col-span-5">
            <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
              <div className="flex items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
                <h2 className="font-display text-xl font-bold text-[#141a26]">
                  {selectedBroker.name} Credentials
                </h2>
                <span
                  className={`font-mono text-xs font-bold ${
                    selectedBroker.configured ? 'text-[#1b8a4b]' : 'text-[#d97706]'
                  }`}
                >
                  {selectedBroker.configured ? 'Configured' : 'Secrets Needed'}
                </span>
              </div>

              <p className="mt-2.5 text-xs leading-relaxed text-[#525b6e]">
                API tokens and client secrets stay exclusively on the server and are never stored in browser inputs. Configure them inside AI Studio{' '}
                <strong className="text-[#141a26]">Settings → Secrets</strong> (or your server <code className="font-mono">.env</code> file).
              </p>

              {selectedBroker.envKeys.length === 0 ? (
                <div className="mt-3 rounded-md border border-[#b7e0c6] bg-[#f2f9f5] p-3 text-xs text-[#17603a]">
                  Yahoo Finance Public requires zero API keys. Switch back to any broker above whenever you want sub-5s real-time quotes.
                </div>
              ) : (
                <div className="mt-3 divide-y divide-[#eef1f5] rounded-md border border-[#e5e9f0] bg-[#f8f9fb] px-3">
                  {selectedBroker.envKeys.map((item) => (
                    <div key={item.envKey} className="flex items-center justify-between gap-2 py-2.5">
                      <div className="min-w-0">
                        <div className="font-mono text-xs font-bold text-[#141a26] truncate">
                          {item.envKey}
                        </div>
                        <div className="text-[11px] text-[#6b7385]">{item.label}</div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <span
                          className={`font-mono text-[11px] font-bold ${
                            item.present ? 'text-[#1b8a4b]' : 'text-[#c93348]'
                          }`}
                        >
                          {item.present ? 'Saved' : 'Missing'}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleCopyEnvKey(item.envKey)}
                          aria-label={`Copy ${item.envKey}`}
                          className="inline-flex h-8 w-8 items-center justify-center rounded border border-[#d9dee6] bg-white text-[#525b6e] hover:text-[#141a26]"
                        >
                          {copiedKey === item.envKey ? (
                            <Check className="h-3.5 w-3.5 text-[#1b8a4b]" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <p className="mt-3 text-[11.5px] leading-relaxed text-[#6b7385]">
                {selectedBroker.tokenResetNote}
              </p>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleTestBroker(selectedBroker.id)}
                  disabled={testingBroker === selectedBroker.id}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-[#141a26] px-4 py-2 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60 whitespace-nowrap shrink-0"
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  {testingBroker === selectedBroker.id ? 'Testing Connection…' : `Test ${selectedBroker.name}`}
                </button>

                {docsHref && (
                  <a
                    href={docsHref}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:bg-[#f6f8fa] whitespace-nowrap shrink-0"
                  >
                    API Docs
                    <ExternalLink className="h-3.5 w-3.5 text-[#6b7385]" />
                  </a>
                )}
              </div>

              {brokerTestResult && (
                <div
                  className={`mt-3 rounded-md border p-3 text-xs ${
                    brokerTestResult.ok
                      ? 'border-[#b7e0c6] bg-[#f2f9f5] text-[#17603a]'
                      : 'border-[#f3c4cb] bg-[#fdf2f4] text-[#9f1f34]'
                  }`}
                >
                  <div className="font-semibold">{brokerTestResult.message}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums opacity-85">
                    <span>Broker: {brokerTestResult.brokerName}</span>
                    {brokerTestResult.sampleLtp !== null && (
                      <span>· {brokerTestResult.sampleSym}: {fmtInr(brokerTestResult.sampleLtp)}</span>
                    )}
                    <span>· {brokerTestResult.latencyMs}ms</span>
                  </div>
                </div>
              )}

              {selectedBroker.lastError && !brokerTestResult && (
                <p className="mt-2.5 text-xs text-[#c93348]">Last feed error: {selectedBroker.lastError}</p>
              )}
            </div>

            {/* Failover & Refresh Preferences */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
              <div className="border-b border-[#eef1f5] pb-2.5">
                <h2 className="font-display text-xl font-bold text-[#141a26]">Feed Failover &amp; Speed</h2>
                <p className="text-xs text-[#6b7385]">Keep charts &amp; scanners uninterrupted during token transitions</p>
              </div>

              <div className="mt-3 space-y-3">
                <div className="flex items-center justify-between gap-3 border-b border-[#f1f3f7] pb-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold text-[#141a26]">Auto-Fallback to Yahoo Public</div>
                    <p className="mt-0.5 text-[11px] text-[#6b7385]">
                      Automatically use delayed Yahoo quotes if your broker token expires or is not yet added.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => patchSettings({ fallbackToYahoo: !data.config.fallbackToYahoo })}
                    className={`min-h-[38px] rounded-md border px-3 text-xs font-semibold whitespace-nowrap shrink-0 ${
                      data.config.fallbackToYahoo
                        ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                        : 'border-[#d9dee6] bg-[#f8f9fb] text-[#6b7385]'
                    }`}
                  >
                    {data.config.fallbackToYahoo ? 'Enabled' : 'Disabled'}
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="text-xs font-bold text-[#141a26]">Live Quote Refresh Cadence</div>
                    <p className="mt-0.5 text-[11px] text-[#6b7385]">
                      Polling rate when an authenticated real-time broker is active
                    </p>
                  </div>
                  <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                    {REFRESH_OPTIONS.map((sec) => (
                      <button
                        key={sec}
                        type="button"
                        onClick={() => patchSettings({ quoteRefreshSec: sec })}
                        className={`min-h-[34px] rounded px-3 font-mono text-xs font-semibold tabular-nums whitespace-nowrap shrink-0 ${
                          data.config.quoteRefreshSec === sec
                            ? 'bg-[#141a26] text-white'
                            : 'text-[#525b6e] hover:text-[#141a26]'
                        }`}
                      >
                        {sec}s
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : (
        /* Telegram & Alerts Configuration Tab */
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Left 5 Columns: Telegram Bot Connection, Audio & Browser Delivery */}
          <div className="space-y-4 lg:col-span-5">
            <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
              <div className="flex items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
                <h2 className="font-display text-xl font-bold text-[#141a26]">Telegram Bot Credentials</h2>
                <span
                  className={`font-mono text-xs font-bold ${
                    data.telegram.configured ? 'text-[#1b8a4b]' : 'text-[#d97706]'
                  }`}
                >
                  {data.telegram.configured ? 'Connected' : 'Secrets Missing'}
                </span>
              </div>

              <p className="mt-2.5 text-xs leading-relaxed text-[#525b6e]">
                Connect a bot from <strong className="text-[#141a26]">@BotFather</strong> and your chat/channel ID via AI Studio{' '}
                <strong className="text-[#141a26]">Settings → Secrets</strong>. Credentials never touch browser storage.
              </p>

              <div className="mt-3 divide-y divide-[#eef1f5] rounded-md border border-[#e5e9f0] bg-[#f8f9fb] px-3">
                {[
                  {
                    envKey: 'TELEGRAM_BOT_TOKEN',
                    label: 'Bot API token from @BotFather',
                    present: data.telegram.hasToken,
                  },
                  {
                    envKey: 'TELEGRAM_CHAT_ID',
                    label: 'Numeric Telegram Chat or Channel ID',
                    present: data.telegram.hasChatId,
                  },
                ].map((row) => (
                  <div key={row.envKey} className="flex items-center justify-between gap-2 py-2.5">
                    <div className="min-w-0">
                      <div className="font-mono text-xs font-bold text-[#141a26] truncate">{row.envKey}</div>
                      <div className="text-[11px] text-[#6b7385]">{row.label}</div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span
                        className={`font-mono text-[11px] font-bold ${
                          row.present ? 'text-[#1b8a4b]' : 'text-[#c93348]'
                        }`}
                      >
                        {row.present ? 'Saved' : 'Missing'}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCopyEnvKey(row.envKey)}
                        aria-label={`Copy ${row.envKey}`}
                        className="inline-flex h-8 w-8 items-center justify-center rounded border border-[#d9dee6] bg-white text-[#525b6e] hover:text-[#141a26]"
                      >
                        {copiedKey === row.envKey ? (
                          <Check className="h-3.5 w-3.5 text-[#1b8a4b]" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="mt-3 flex items-center justify-between gap-3 rounded-md border border-[#e5e9f0] bg-white p-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-bold text-[#141a26]">Telegram Alert Delivery</div>
                  <p className="mt-0.5 text-[11px] text-[#6b7385]">
                    {data.telegram.botUsername
                      ? `Bot ${data.telegram.botUsername} · `
                      : ''}
                    {data.telegram.lastSentAt
                      ? `Last sent ${fmtAgo(data.telegram.lastSentAt)}`
                      : 'Mute temporarily without deleting secrets'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => updateAlertPrefs({ telegramEnabled: !data.alertsConfig.telegramEnabled })}
                  className={`min-h-[38px] rounded-md border px-3 text-xs font-semibold whitespace-nowrap shrink-0 ${
                    data.alertsConfig.telegramEnabled
                      ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                      : 'border-[#d9dee6] bg-[#f8f9fb] text-[#6b7385]'
                  }`}
                >
                  {data.alertsConfig.telegramEnabled ? 'Active' : 'Muted'}
                </button>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleTelegramAction('send')}
                  disabled={testingTg}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-[#141a26] px-4 py-2 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60 whitespace-nowrap shrink-0"
                >
                  <Send className="h-3.5 w-3.5" />
                  {testingTg ? 'Sending…' : 'Send Test Message'}
                </button>

                <button
                  type="button"
                  onClick={() => handleTelegramAction('probe')}
                  disabled={probingTg}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60 whitespace-nowrap shrink-0"
                >
                  <Bot className="h-3.5 w-3.5" />
                  {probingTg ? 'Checking…' : 'Verify Bot'}
                </button>

                <button
                  type="button"
                  onClick={handleCheckTokenAndPing}
                  disabled={checkingToken}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60 whitespace-nowrap shrink-0"
                >
                  <ShieldCheck className="h-3.5 w-3.5 text-[#1b8a4b]" />
                  {checkingToken ? 'Checking…' : 'Check Token & Ping'}
                </button>

                <button
                  type="button"
                  onClick={handleSendBriefNow}
                  disabled={sendingBrief}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60 whitespace-nowrap shrink-0"
                >
                  <Send className="h-3.5 w-3.5 text-[#2563eb]" />
                  {sendingBrief ? 'Sending Brief…' : 'Send Opening Brief'}
                </button>
              </div>

              {tgResult && (
                <div
                  className={`mt-3 rounded-md border p-3 text-xs font-semibold ${
                    tgResult.ok
                      ? 'border-[#b7e0c6] bg-[#f2f9f5] text-[#17603a]'
                      : 'border-[#f3c4cb] bg-[#fdf2f4] text-[#9f1f34]'
                  }`}
                >
                  {tgResult.message}
                </div>
              )}

              {data.telegram.lastError && !tgResult && (
                <p className="mt-2.5 text-xs text-[#c93348]">Last error: {data.telegram.lastError}</p>
              )}
            </div>

            {/* Browser & Sound Delivery Preferences */}
            <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
              <div className="border-b border-[#eef1f5] pb-2.5">
                <h2 className="font-display text-xl font-bold text-[#141a26]">In-App Sound &amp; Browser Push</h2>
                <p className="text-xs text-[#6b7385]">Device-local alert chime and desktop/mobile notification permissions</p>
              </div>

              <div className="mt-3 space-y-3">
                {onToggleSound && (
                  <div className="flex items-center justify-between gap-3 border-b border-[#f1f3f7] pb-3">
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold text-[#141a26]">Alert Chime Sound</div>
                      <p className="mt-0.5 text-[11px] text-[#6b7385]">
                        Plays an audio tone when a BUY/SELL alert triggers while the app is open
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={onToggleSound}
                      className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-md border px-3 text-xs font-semibold whitespace-nowrap shrink-0 ${
                        soundEnabled
                          ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                          : 'border-[#d9dee6] bg-[#f8f9fb] text-[#6b7385]'
                      }`}
                    >
                      {soundEnabled ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
                      {soundEnabled ? 'Sound On' : 'Muted'}
                    </button>
                  </div>
                )}

                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold text-[#141a26]">Browser / Device Notifications</div>
                    <p className="mt-0.5 text-[11px] text-[#6b7385]">
                      {notifPerm === 'granted'
                        ? 'System pop-up alerts enabled for this browser/device'
                        : notifPerm === 'denied'
                          ? 'Blocked in browser site settings — allow notifications to enable pop-ups'
                          : notifPerm === 'unsupported'
                            ? 'Use Telegram push for background alerts on this device'
                            : 'Allow browser pop-ups when live alerts fire'}
                    </p>
                  </div>
                  {notifPerm === 'default' ? (
                    <button
                      type="button"
                      onClick={handleRequestBrowserNotif}
                      className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-[#141a26] bg-white px-3 text-xs font-semibold text-[#141a26] hover:bg-[#141a26] hover:text-white whitespace-nowrap shrink-0"
                    >
                      <Bell className="h-3.5 w-3.5" />
                      Enable
                    </button>
                  ) : (
                    <span
                      className={`font-mono text-xs font-bold whitespace-nowrap shrink-0 ${
                        notifPerm === 'granted' ? 'text-[#1b8a4b]' : 'text-[#6b7385]'
                      }`}
                    >
                      {notifPerm === 'granted' ? 'Enabled' : notifPerm === 'denied' ? 'Blocked' : 'N/A'}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Right 7 Columns: Telegram Notification Routing & Daily Schedule */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-7">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
              <div>
                <h2 className="font-display text-xl font-bold text-[#141a26]">Notification Routing &amp; Schedule</h2>
                <p className="text-xs text-[#6b7385]">
                  Choose which live triggers and IST scheduled reports push to your Telegram chat
                </p>
              </div>
              <span className="font-mono text-[11px] text-[#6b7385]">Persisted on server</span>
            </div>

            <div className="mt-3 divide-y divide-[#f1f3f7]">
              {(
                [
                  {
                    key: 'autoOptionSignals',
                    title: 'Index & Stock Option BUY / SELL Signals (CE / PE)',
                    desc: 'NIFTY, BANKNIFTY, FINNIFTY and top F&O stock strike setups with SL, Targets, and 1-Lot qty.',
                  },
                  {
                    key: 'autoBuySell',
                    title: 'Intraday Equity Buying & Selling Surges',
                    desc: 'Breaks near Day High (BUY) or Day Low (SELL) beyond your surge % threshold.',
                  },
                  {
                    key: 'autoOrbVwap',
                    title: '15m ORB, VWAP & Volume Spike Breakouts',
                    desc: '09:15–09:30 opening range breakouts aligned with VWAP and heavy volume.',
                  },
                  {
                    key: 'autoOptionOi',
                    title: 'NIFTY & BANKNIFTY Option OI / PCR Shifts',
                    desc: 'Sudden Call/Put writing or unwinding shifting institutional support & resistance.',
                  },
                  {
                    key: 'autoSwing',
                    title: 'Swing Lab VCP Triggers, Stops & 3R Targets',
                    desc: 'Daily VCP swing setup entries and exits.',
                  },
                  {
                    key: 'morningTokenCheck',
                    title: '9:00 AM IST · Active Broker Token Health Ping',
                    desc: `Tests ${selectedBroker.name} credentials before market open and warns if expired.`,
                  },
                  {
                    key: 'morningBrief',
                    title: '9:16 AM IST · Opening Bell Market Brief',
                    desc: 'Indices, GIFT Nifty, India VIX, FII/DII cash flows, PCR walls, and top gap movers.',
                  },
                  {
                    key: 'postMarketReport',
                    title: '3:35 PM IST · Post-Market 1-Lot Audit Scorecard',
                    desc: 'Re-analyzes every BUY/SELL notification sent during the day on 1 standard NSE lot.',
                  },
                ] as const
              ).map((item) => {
                const enabled = Boolean(data.alertsConfig[item.key]);
                return (
                  <div key={item.key} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold text-[#141a26]">{item.title}</div>
                      <p className="mt-0.5 text-[11px] text-[#6b7385]">{item.desc}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => updateAlertPrefs({ [item.key]: !enabled })}
                      className={`min-h-[36px] rounded-md border px-3 text-xs font-semibold whitespace-nowrap shrink-0 ${
                        enabled
                          ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                          : 'border-[#d9dee6] bg-[#f8f9fb] text-[#6b7385]'
                      }`}
                    >
                      {enabled ? 'Active' : 'Paused'}
                    </button>
                  </div>
                );
              })}

              <div className="flex flex-wrap items-center justify-between gap-3 pt-3">
                <div>
                  <div className="text-xs font-bold text-[#141a26]">Surge Sensitivity Threshold</div>
                  <p className="mt-0.5 text-[11px] text-[#6b7385]">
                    Minimum % move before intraday surge alerts fire
                  </p>
                </div>
                <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                  {THRESHOLDS.map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => updateAlertPrefs({ thresholdPct: t })}
                      className={`min-h-[34px] rounded px-2.5 font-mono text-xs font-semibold tabular-nums whitespace-nowrap shrink-0 ${
                        data.alertsConfig.thresholdPct === t
                          ? 'bg-[#141a26] text-white'
                          : 'text-[#525b6e] hover:text-[#141a26]'
                      }`}
                    >
                      ±{t}%
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
