import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Bell,
  Bot,
  Calculator,
  Check,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Link2,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Users,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  AlertsStateResponse,
  AuthStatusResponse,
  BrokerId,
  BrokerTestResult,
  SettingsStateResponse,
  TelegramDiscoveredChat,
  TelegramRecipient,
  TelegramTestResult,
} from '../types/market';
import { authFetch, clearAuthSession } from '../utils/auth';
import { fmtAgo, fmtInr, safeHref } from '../utils/format';
import {
  type ClientAppPrefs,
  type DefaultTabId,
  type StrikeWindowPref,
  getClientPrefs,
  saveClientPrefs,
} from '../utils/prefs';
import { playAlertChime } from '../utils/sound';

export type SettingsTab = 'broker' | 'telegram' | 'scanners' | 'preferences' | 'security';

interface SettingsViewProps {
  initialSection?: SettingsTab;
  onSectionChange?: (section: SettingsTab) => void;
  soundEnabled?: boolean;
  onToggleSound?: () => void;
  authStatus?: AuthStatusResponse | null;
  onAuthStatusChange?: (status: AuthStatusResponse) => void;
  onLockNow?: () => void;
  onClientPrefsChange?: (prefs: ClientAppPrefs) => void;
  onSettingsApplied: (settings: SettingsStateResponse) => void;
  onAlertsStateChange: (next: AlertsStateResponse) => void;
}

const REFRESH_OPTIONS = [3, 5, 10] as const;
const THRESHOLDS = [1.5, 2.0, 3.0, 4.0] as const;
const CAPITAL_PRESETS = [
  [50000, '₹50K'],
  [100000, '₹1L'],
  [200000, '₹2L'],
  [500000, '₹5L'],
] as const;
const RISK_PRESETS = [0.5, 1, 1.5, 2] as const;
const DEFAULT_TAB_OPTIONS: { id: DefaultTabId; label: string }[] = [
  { id: 'smart', label: 'Smart Money' },
  { id: 'pulse', label: 'Pulse' },
  { id: 'sector', label: 'Sector Map' },
  { id: 'options', label: 'Options' },
  { id: 'lab', label: 'Swing Lab' },
  { id: 'alerts', label: 'Alerts' },
];
const STRIKE_WINDOW_OPTIONS: { val: StrikeWindowPref; label: string }[] = [
  { val: 10, label: 'ATM ±10' },
  { val: 15, label: 'ATM ±15' },
  { val: 999, label: 'All Strikes' },
];
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
function formatIst12h(hhmm?: string, fallback = '09:00'): string {
  const safe = hhmm && HHMM_RE.test(hhmm) ? hhmm : fallback;
  const [hStr, mStr] = safe.split(':');
  const h = Number(hStr);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${mStr} ${suffix}`;
}

export function SettingsView({
  initialSection = 'broker',
  onSectionChange,
  soundEnabled = true,
  onToggleSound,
  authStatus,
  onAuthStatusChange,
  onLockNow,
  onClientPrefsChange,
  onSettingsApplied,
  onAlertsStateChange,
}: SettingsViewProps) {
  const [section, setSection] = useState<SettingsTab>(initialSection);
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
  const [sendingPlan, setSendingPlan] = useState(false);
  const [sendingOutlook, setSendingOutlook] = useState(false);
  const [sendingPostMarket, setSendingPostMarket] = useState(false);
  const [postMarketDelivery, setPostMarketDelivery] = useState<'sent' | 'all'>('sent');
  const [clearingAlerts, setClearingAlerts] = useState(false);
  const [clearAlertsMsg, setClearAlertsMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [tgResult, setTgResult] = useState<TelegramTestResult | null>(null);
  const [notifPerm, setNotifPerm] = useState<string>(() =>
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported',
  );

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [scheduleSavedKey, setScheduleSavedKey] = useState<string | null>(null);

  // Multi-user Telegram recipients & discovery
  const [newChatId, setNewChatId] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [addingRecipient, setAddingRecipient] = useState(false);
  const [recipientFormMsg, setRecipientFormMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [discoveringTg, setDiscoveringTg] = useState(false);
  const [discoveredChats, setDiscoveredChats] = useState<TelegramDiscoveredChat[]>([]);
  const [discoverMsg, setDiscoverMsg] = useState<string | null>(null);
  const [testingRecipientId, setTestingRecipientId] = useState<string | null>(null);

  // Client workspace & risk calculator preferences
  const [clientPrefs, setClientPrefs] = useState<ClientAppPrefs>(() => getClientPrefs());
  const [capitalInput, setCapitalInput] = useState<string>(() => String(getClientPrefs().capital));
  const [riskInput, setRiskInput] = useState<string>(() => String(getClientPrefs().riskPct));
  const [prefsSavedFlash, setPrefsSavedFlash] = useState(false);

  // Security & Access controls
  const [savingFullLock, setSavingFullLock] = useState(false);
  const [secMsg, setSecMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [curPwd, setCurPwd] = useState('');
  const [nextPwd, setNextPwd] = useState('');
  const [confirmNextPwd, setConfirmNextPwd] = useState('');
  const [showSecPwd, setShowSecPwd] = useState(false);
  const [changingPwd, setChangingPwd] = useState(false);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authFetch('/api/settings');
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

  const selectSection = (next: SettingsTab) => {
    setSection(next);
    onSectionChange?.(next);
  };

  const applyClientPrefs = (patch: Partial<ClientAppPrefs>) => {
    const next = saveClientPrefs(patch);
    setClientPrefs(next);
    setCapitalInput(String(next.capital));
    setRiskInput(String(next.riskPct));
    onClientPrefsChange?.(next);
    setPrefsSavedFlash(true);
    window.setTimeout(() => setPrefsSavedFlash(false), 1400);
  };

  const patchSettings = async (patch: {
    activeBroker?: BrokerId;
    fallbackToYahoo?: boolean;
    quoteRefreshSec?: 3 | 5 | 10;
  }) => {
    if (patch.activeBroker) setSavingBroker(patch.activeBroker);
    setBrokerTestResult(null);
    try {
      const res = await authFetch('/api/settings', {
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
      const res = await authFetch('/api/settings/broker/test', {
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

  const updateAlertPrefs = async (patch: Record<string, unknown>): Promise<boolean> => {
    const res = await authFetch('/api/alerts/config', {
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
      return true;
    }
    return false;
  };

  const handleScheduleTimeChange = async (
    timeKey:
      | 'preMarketBattlePlanTime'
      | 'morningTokenCheckTime'
      | 'morningBriefTime'
      | 'postMarketReportTime'
      | 'tomorrowOutlookTime',
    value: string,
  ) => {
    if (!HHMM_RE.test(value)) return;
    if (data?.alertsConfig?.[timeKey] === value) return;
    const ok = await updateAlertPrefs({ [timeKey]: value });
    if (ok) {
      setScheduleSavedKey(timeKey);
      window.setTimeout(() => {
        setScheduleSavedKey((curr) => (curr === timeKey ? null : curr));
      }, 2200);
    }
  };

  const handleTelegramAction = async (mode: 'probe' | 'send', chatId?: string, recipientId?: string) => {
    if (mode === 'probe') setProbingTg(true);
    else if (recipientId) setTestingRecipientId(recipientId);
    else setTestingTg(true);
    setTgResult(null);
    try {
      const res = await authFetch('/api/settings/telegram/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(chatId ? { mode, chatId } : { mode }),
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
      setTestingRecipientId(null);
    }
  };

  const handleAddRecipient = async (
    e?: React.FormEvent,
    preset?: { chatId: string; label: string; type?: TelegramDiscoveredChat['type'] }
  ) => {
    if (e) e.preventDefault();
    setRecipientFormMsg(null);
    const chatId = (preset ? preset.chatId : newChatId).trim();
    const label = (preset ? preset.label : newLabel).trim();
    if (!chatId) {
      setRecipientFormMsg({ tone: 'err', text: 'Enter a numeric Chat ID (e.g. 987654321 or -1001234567890).' });
      return;
    }
    setAddingRecipient(true);
    try {
      const res = await authFetch('/api/settings/telegram/recipients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId, label, type: preset?.type }),
      });
      const json = await res.json();
      if (!res.ok) {
        setRecipientFormMsg({ tone: 'err', text: json?.error || 'Could not add recipient.' });
        return;
      }
      if (json.state) setData(json.state);
      if (json.alertsState) onAlertsStateChange(json.alertsState);
      if (!preset) {
        setNewChatId('');
        setNewLabel('');
      } else {
        setDiscoveredChats((prev) =>
          prev.map((c) => (c.chatId === chatId ? { ...c, alreadyAdded: true } : c))
        );
      }
      setRecipientFormMsg({
        tone: 'ok',
        text: `Added ${json.recipient?.label || chatId} (${chatId}) to live broadcast list.`,
      });
    } catch (err: any) {
      setRecipientFormMsg({ tone: 'err', text: err?.message || 'Could not add recipient.' });
    } finally {
      setAddingRecipient(false);
    }
  };

  const handleToggleRecipient = async (r: TelegramRecipient) => {
    setRecipientFormMsg(null);
    try {
      const res = await authFetch(`/api/settings/telegram/recipients/${encodeURIComponent(r.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: !r.active }),
      });
      const json = await res.json();
      if (res.ok) {
        if (json.state) setData(json.state);
        if (json.alertsState) onAlertsStateChange(json.alertsState);
      }
    } catch {
      // Ignore transient network errors
    }
  };

  const handleDeleteRecipient = async (r: TelegramRecipient) => {
    setRecipientFormMsg(null);
    try {
      const res = await authFetch(`/api/settings/telegram/recipients/${encodeURIComponent(r.id)}`, {
        method: 'DELETE',
      });
      const json = await res.json();
      if (res.ok) {
        if (json.state) setData(json.state);
        if (json.alertsState) onAlertsStateChange(json.alertsState);
        setDiscoveredChats((prev) =>
          prev.map((c) => (c.chatId === r.chatId ? { ...c, alreadyAdded: false } : c))
        );
      }
    } catch {
      // Ignore transient network errors
    }
  };

  const handleDiscoverSubscribers = async () => {
    setDiscoveringTg(true);
    setDiscoverMsg(null);
    try {
      const res = await authFetch('/api/settings/telegram/discover', { method: 'POST' });
      const json = await res.json();
      if (json.state) setData(json.state);
      setDiscoveredChats(Array.isArray(json.chats) ? json.chats : []);
      setDiscoverMsg(json.message || 'Checked Telegram bot updates.');
    } catch (err: any) {
      setDiscoverMsg(err?.message || 'Could not detect bot subscribers.');
    } finally {
      setDiscoveringTg(false);
    }
  };

  const handleCheckTokenAndPing = async () => {
    setCheckingToken(true);
    setTgResult(null);
    try {
      const res = await authFetch('/api/alerts/morning/check-token', {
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
      const res = await authFetch('/api/alerts/morning/send-brief', { method: 'POST' });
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

  const handleSendBattlePlanNow = async () => {
    setSendingPlan(true);
    setTgResult(null);
    try {
      const res = await authFetch('/api/premarket/send-telegram', { method: 'POST' });
      const json = await res.json();
      setTgResult({
        ok: Boolean(res.ok && json.ok),
        botUsername: data?.telegram.botUsername || null,
        botName: null,
        message: res.ok && json.ok ? 'Pre-Market Battle Plan pushed to your Telegram.' : json.error || 'Could not send Battle Plan.',
        checkedAt: new Date().toISOString(),
      });
    } catch (err: any) {
      setTgResult({
        ok: false,
        botUsername: null,
        botName: null,
        message: err?.message || 'Could not send Pre-Market Battle Plan.',
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setSendingPlan(false);
    }
  };

  const handleSendTomorrowOutlookNow = async () => {
    setSendingOutlook(true);
    setTgResult(null);
    try {
      const res = await authFetch('/api/outlook/send-telegram', { method: 'POST' });
      const json = await res.json();
      setTgResult({
        ok: Boolean(res.ok && json.ok),
        botUsername: data?.telegram.botUsername || null,
        botName: null,
        message:
          res.ok && json.ok
            ? "Tomorrow's Market Outlook (Rule + AI) pushed to your Telegram."
            : json.error || "Could not send Tomorrow's Market Outlook.",
        checkedAt: new Date().toISOString(),
      });
    } catch (err: any) {
      setTgResult({
        ok: false,
        botUsername: null,
        botName: null,
        message: err?.message || "Could not send Tomorrow's Market Outlook.",
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setSendingOutlook(false);
    }
  };

  const handleSendPostMarketNow = async () => {
    setSendingPostMarket(true);
    setTgResult(null);
    try {
      const res = await authFetch('/api/postmarket/send-telegram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delivery: postMarketDelivery }),
      });
      const json = await res.json().catch(() => ({}));
      const countLabel = json.whyLossSent
        ? 'Post-Market 1-Lot text summary + Why Loss brief sent to Telegram.'
        : 'Post-Market 1-Lot text summary report sent to Telegram.';
      setTgResult({
        ok: Boolean(res.ok && json.ok),
        botUsername: data?.telegram.botUsername || null,
        botName: null,
        message: res.ok && json.ok ? countLabel : json.error || 'Could not send Post-Market report.',
        checkedAt: new Date().toISOString(),
      });
    } catch (err: any) {
      setTgResult({
        ok: false,
        botUsername: null,
        botName: null,
        message: err?.message || 'Could not send Post-Market images.',
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setSendingPostMarket(false);
    }
  };

  const handleClearAlertHistory = async () => {
    setClearingAlerts(true);
    setClearAlertsMsg(null);
    try {
      const res = await authFetch('/api/alerts/clear', { method: 'POST' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setClearAlertsMsg({ tone: 'err', text: json?.error || 'Could not clear alert history.' });
        return;
      }
      if (json.state) onAlertsStateChange(json.state);
      setClearAlertsMsg({ tone: 'ok', text: 'Triggered alert history cleared.' });
    } catch {
      setClearAlertsMsg({ tone: 'err', text: 'Could not reach the server.' });
    } finally {
      setClearingAlerts(false);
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

  const activeScannersCount = [
    data.alertsConfig.autoOptionSignals,
    data.alertsConfig.autoBuySell,
    data.alertsConfig.autoOrbVwap,
    data.alertsConfig.autoOptionOi,
    data.alertsConfig.autoSwing,
    data.alertsConfig.autoDemandSupply,
  ].filter(Boolean).length;

  const handleToggleFullLock = async () => {
    if (!authStatus) return;
    setSavingFullLock(true);
    setSecMsg(null);
    try {
      const res = await authFetch('/api/auth/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fullLock: !authStatus.fullLock }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSecMsg({ tone: 'err', text: json?.error || 'Could not update Session Lock.' });
        return;
      }
      if (json.status) onAuthStatusChange?.(json.status);
      setSecMsg({
        tone: 'ok',
        text: json.status?.fullLock
          ? 'Session Lock enabled. Visitors must unlock with the Session Lock password or Telegram OTP before viewing the app.'
          : 'Session Lock disabled. Charts stay open while Settings & Telegram stay locked.',
      });
    } catch {
      setSecMsg({ tone: 'err', text: 'Could not reach the server.' });
    } finally {
      setSavingFullLock(false);
    }
  };

  const handleChangeAdminPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setSecMsg(null);
    const minLen = authStatus?.minPasswordLength || 8;
    if (!curPwd) {
      setSecMsg({ tone: 'err', text: 'Enter your current admin password.' });
      return;
    }
    if (nextPwd.length < minLen) {
      setSecMsg({ tone: 'err', text: `New password must be at least ${minLen} characters.` });
      return;
    }
    if (nextPwd !== confirmNextPwd) {
      setSecMsg({ tone: 'err', text: 'New passwords do not match.' });
      return;
    }
    setChangingPwd(true);
    try {
      const res = await authFetch('/api/auth/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: curPwd, newPassword: nextPwd }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSecMsg({ tone: 'err', text: json?.error || 'Could not update admin password.' });
        return;
      }
      setCurPwd('');
      setNextPwd('');
      setConfirmNextPwd('');
      if (json.passwordChanged) {
        clearAuthSession(json.status || null);
        if (json.status) onAuthStatusChange?.(json.status);
      }
    } catch {
      setSecMsg({ tone: 'err', text: 'Could not reach the server.' });
    } finally {
      setChangingPwd(false);
    }
  };

  const settingsTabs: { id: SettingsTab; label: string; icon: typeof SlidersHorizontal }[] = [
    { id: 'broker', label: 'Broker & Feed', icon: SlidersHorizontal },
    { id: 'telegram', label: 'Telegram Bot', icon: Bot },
    { id: 'scanners', label: 'Scanners & Schedule', icon: Clock },
    { id: 'preferences', label: 'App & Risk', icon: Calculator },
    { id: 'security', label: 'Security', icon: ShieldCheck },
  ];

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Page Header + Segregated 4-Tab Bar */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
        <div className="min-w-0">
          <h1 className="font-display text-3xl font-bold tracking-tight text-[#141a26] leading-none">
            SETTINGS <span className="text-[#1b8a4b]">HUB</span>
          </h1>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#6b7385]">
            <span>
              Feed <strong className="text-[#141a26]">{data.effectiveBrokerName}</strong> ({data.config.quoteRefreshSec}s)
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Telegram{' '}
              <strong className={data.telegram.configured ? (data.telegram.enabled ? 'text-[#1b8a4b]' : 'text-[#525b6e]') : 'text-[#d97706]'}>
                {data.telegram.configured
                  ? data.telegram.enabled
                    ? `Active (${data.telegram.activeRecipientsCount} ${data.telegram.activeRecipientsCount === 1 ? 'chat' : 'chats'})`
                    : 'Muted'
                  : 'Secrets Needed'}
              </strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Scanners <strong className="font-mono text-[#141a26] tabular-nums">{activeScannersCount}/5</strong>
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="Settings sections"
            className="flex max-w-full items-center gap-0.5 overflow-x-auto no-scrollbar rounded-md border border-[#d9dee6] bg-white p-1"
          >
            {settingsTabs.map((t) => {
              const Icon = t.icon;
              const active = section === t.id;
              return (
                <button
                  key={t.id}
                  role="tab"
                  aria-selected={active}
                  type="button"
                  onClick={() => selectSection(t.id)}
                  className={`inline-flex min-h-[38px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    active ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:bg-[#f4f6f9] hover:text-[#141a26]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {t.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={loadSettings}
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:bg-[#f6f8fa] whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Refresh Status</span>
          </button>
        </div>
      </div>

      {/* TAB 1: BROKER & FEED */}
      {section === 'broker' && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Left 7 Columns: Broker Provider Switcher */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-7">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
              <div>
                <h2 className="font-display text-xl font-bold text-[#141a26]">Market Data Broker API</h2>
                <p className="text-xs text-[#6b7385]">
                  Switch live NSE quote providers cleanly without editing application code
                </p>
              </div>
              <span className="font-mono text-[11px] text-[#6b7385] tabular-nums">
                {data.brokers.filter((b) => b.configured).length}/{data.brokers.length} ready
              </span>
            </div>

            <div className="mt-2 divide-y divide-[#eef1f5]">
              {data.brokers.map((b) => {
                const isSelected = data.config.activeBroker === b.id;
                const isEffective = data.effectiveBroker === b.id;
                const isSaving = savingBroker === b.id;
                return (
                  <div
                    key={b.id}
                    className={`flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between ${
                      isSelected ? 'bg-[#f6f8fb] -mx-4 px-4' : ''
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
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
                              Active Feed
                            </span>
                          </>
                        )}
                      </div>

                      <p className="mt-1 text-xs leading-relaxed text-[#525b6e]">{b.tagline}</p>

                      <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-[#6b7385]">
                        <span>Quotes: {b.realTimeQuotes ? 'Real-Time' : 'Delayed'}</span>
                        <span aria-hidden="true">·</span>
                        <span>Bars: {b.intradayCandles ? 'Native' : 'Yahoo Overlay'}</span>
                        <span aria-hidden="true">·</span>
                        <span>Options: {b.optionChain ? 'Live Greeks' : 'Upstox / Est.'}</span>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleTestBroker(b.id)}
                        disabled={testingBroker === b.id}
                        className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 py-2 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60 whitespace-nowrap sm:flex-initial"
                      >
                        <Activity className={`h-3.5 w-3.5 ${testingBroker === b.id ? 'animate-spin' : ''}`} />
                        {testingBroker === b.id ? 'Testing…' : 'Test'}
                      </button>

                      <button
                        type="button"
                        onClick={() => patchSettings({ activeBroker: b.id })}
                        disabled={isSelected || isSaving}
                        className={`inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-md px-3.5 py-2 text-xs font-semibold transition-colors whitespace-nowrap sm:flex-initial ${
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

          {/* Right 5 Columns: Selected Broker Credentials & Feed Behavior */}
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
                Tokens stay exclusively on the server and are never exposed in browser inputs. Add these keys in AI Studio{' '}
                <strong className="text-[#141a26]">Settings → Secrets</strong> (or server <code className="font-mono">.env</code>):
              </p>

              {selectedBroker.envKeys.length === 0 ? (
                <p className="mt-3 border-t border-[#eef1f5] pt-3 text-xs font-medium text-[#17603a]">
                  Yahoo Finance Public requires zero API keys. Switch back to any broker on the left whenever you want sub-5s real-time quotes.
                </p>
              ) : (
                <div className="mt-3 divide-y divide-[#eef1f5] border-t border-b border-[#eef1f5]">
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
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-[#141a26] px-4 py-2 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60 whitespace-nowrap"
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  {testingBroker === selectedBroker.id ? 'Testing Connection…' : `Test ${selectedBroker.name}`}
                </button>

                {docsHref && (
                  <a
                    href={docsHref}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:bg-[#f6f8fa] whitespace-nowrap"
                  >
                    API Docs
                    <ExternalLink className="h-3.5 w-3.5 text-[#6b7385]" />
                  </a>
                )}
              </div>

              {brokerTestResult && (
                <div
                  className={`mt-3 border-t pt-3 text-xs ${
                    brokerTestResult.ok ? 'border-[#b7e0c6] text-[#17603a]' : 'border-[#f3c4cb] text-[#9f1f34]'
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

            <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
              <div className="border-b border-[#eef1f5] pb-2.5">
                <h2 className="font-display text-xl font-bold text-[#141a26]">Feed Failover &amp; Speed</h2>
                <p className="text-xs text-[#6b7385]">Polling frequency and automatic public fallback</p>
              </div>

              <div className="mt-1 divide-y divide-[#eef1f5]">
                <div className="flex items-center justify-between gap-3 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold text-[#141a26]">Auto-Fallback to Yahoo Public</div>
                    <p className="mt-0.5 text-[11px] text-[#6b7385]">
                      Automatically use delayed Yahoo quotes if a broker token expires or is absent.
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

                <div className="flex flex-wrap items-center justify-between gap-3 pt-3">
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
                        className={`min-h-[36px] rounded px-3 font-mono text-xs font-semibold tabular-nums whitespace-nowrap shrink-0 ${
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
      )}

      {/* TAB 2: TELEGRAM BOT & MULTI-USER BROADCAST */}
      {section === 'telegram' && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Left 6 Columns: Bot Connection, Invite Link & Master Toggle */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-6">
            <div className="flex items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
              <h2 className="font-display text-xl font-bold text-[#141a26]">Telegram Bot Connection</h2>
              <span
                className={`font-mono text-xs font-bold ${
                  data.telegram.configured ? 'text-[#1b8a4b]' : 'text-[#d97706]'
                }`}
              >
                {data.telegram.configured
                  ? `Connected · ${data.telegram.activeRecipientsCount} ${data.telegram.activeRecipientsCount === 1 ? 'chat' : 'chats'}`
                  : 'Secrets Missing'}
              </span>
            </div>

            <p className="mt-2.5 text-xs leading-relaxed text-[#525b6e]">
              Keep your <strong className="text-[#141a26]">@BotFather</strong> token in AI Studio{' '}
              <strong className="text-[#141a26]">Settings → Secrets</strong>. You can broadcast to multiple users, groups, or channels using the{' '}
              <strong className="text-[#141a26]">Recipients Manager</strong> below or comma-separated IDs in <code className="font-mono">TELEGRAM_CHAT_ID</code>.
            </p>

            <div className="mt-3 divide-y divide-[#eef1f5] border-t border-b border-[#eef1f5]">
              {[
                {
                  envKey: 'TELEGRAM_BOT_TOKEN',
                  label: 'Bot API token from @BotFather (Server Secret)',
                  present: data.telegram.hasToken,
                  statusText: data.telegram.hasToken ? 'Saved' : 'Missing',
                },
                {
                  envKey: 'TELEGRAM_CHAT_ID',
                  label: 'Primary Chat ID(s) — supports multiple comma-separated IDs',
                  present: data.telegram.hasChatId,
                  statusText: data.telegram.hasChatId
                    ? `Saved (${data.telegram.primaryChatIdsCount})`
                    : data.telegram.activeRecipientsCount > 0
                      ? 'Optional'
                      : 'Missing',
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
                        row.present
                          ? 'text-[#1b8a4b]'
                          : data.telegram.activeRecipientsCount > 0 && row.envKey === 'TELEGRAM_CHAT_ID'
                            ? 'text-[#6b7385]'
                            : 'text-[#c93348]'
                      }`}
                    >
                      {row.statusText}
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

              {/* Shareable Bot Invite Link */}
              <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-[#141a26]">
                    <Link2 className="h-3.5 w-3.5 text-[#2563eb]" />
                    Shareable Bot Invite Link
                  </div>
                  {data.telegram.botUsername ? (
                    <a
                      href={`https://t.me/${data.telegram.botUsername.replace(/^@/, '')}`}
                      target="_blank"
                      rel="noreferrer"
                      className="mt-0.5 inline-block max-w-full truncate font-mono text-[11px] text-[#2563eb] underline-offset-2 hover:underline"
                    >
                      https://t.me/{data.telegram.botUsername.replace(/^@/, '')}
                    </a>
                  ) : (
                    <p className="mt-0.5 text-[11px] text-[#6b7385]">
                      Tap Verify Bot Token to load your shareable link
                    </p>
                  )}
                </div>
                {data.telegram.botUsername && (
                  <button
                    type="button"
                    onClick={() =>
                      handleCopyEnvKey(`https://t.me/${data.telegram.botUsername!.replace(/^@/, '')}`)
                    }
                    className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#141a26] hover:border-[#141a26] whitespace-nowrap shrink-0"
                  >
                    {copiedKey === `https://t.me/${data.telegram.botUsername.replace(/^@/, '')}` ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-[#1b8a4b]" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        Copy Link
                      </>
                    )}
                  </button>
                )}
              </div>

              <div className="flex items-center justify-between gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-bold text-[#141a26]">Master Telegram Delivery</div>
                  <p className="mt-0.5 text-[11px] text-[#6b7385]">
                    {data.telegram.botUsername ? `Bot ${data.telegram.botUsername} · ` : ''}
                    {data.telegram.lastSentAt
                      ? `Last sent ${fmtAgo(data.telegram.lastSentAt)}`
                      : 'Mute temporarily without removing recipients'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => updateAlertPrefs({ telegramEnabled: !data.alertsConfig.telegramEnabled })}
                  className={`min-h-[38px] rounded-md border px-3.5 text-xs font-semibold whitespace-nowrap shrink-0 ${
                    data.alertsConfig.telegramEnabled
                      ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                      : 'border-[#d9dee6] bg-[#f8f9fb] text-[#6b7385]'
                  }`}
                >
                  {data.alertsConfig.telegramEnabled ? 'Active' : 'Muted'}
                </button>
              </div>
            </div>

            {data.telegram.lastError && !tgResult && (
              <p className="mt-3 text-xs text-[#c93348]">Last Telegram error: {data.telegram.lastError}</p>
            )}
          </div>

          {/* Right 6 Columns: Verification & Manual Dispatch */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-6">
            <div className="border-b border-[#eef1f5] pb-2.5">
              <h2 className="font-display text-xl font-bold text-[#141a26]">Test &amp; Manual Push</h2>
              <p className="text-xs text-[#6b7385]">
                Broadcast a test alert to all {data.telegram.activeRecipientsCount} active recipient{data.telegram.activeRecipientsCount === 1 ? '' : 's'} or push market reports
              </p>
            </div>

            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => handleTelegramAction('send')}
                disabled={testingTg}
                className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-md bg-[#141a26] px-4 py-2 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60"
              >
                <Send className="h-3.5 w-3.5" />
                {testingTg ? 'Broadcasting…' : 'Broadcast Test Message'}
              </button>

              <button
                type="button"
                onClick={() => handleTelegramAction('probe')}
                disabled={probingTg}
                className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60"
              >
                <Bot className="h-3.5 w-3.5" />
                {probingTg ? 'Checking…' : 'Verify Bot Token'}
              </button>

              <button
                type="button"
                onClick={handleCheckTokenAndPing}
                disabled={checkingToken}
                className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60"
              >
                <ShieldCheck className="h-3.5 w-3.5 text-[#1b8a4b]" />
                {checkingToken ? 'Checking…' : 'Check Broker Token & Ping'}
              </button>

              <button
                type="button"
                onClick={handleSendBriefNow}
                disabled={sendingBrief}
                className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60"
              >
                <Send className="h-3.5 w-3.5 text-[#2563eb]" />
                {sendingBrief ? 'Sending Brief…' : 'Push Opening Bell Brief'}
              </button>

              <button
                type="button"
                onClick={handleSendBattlePlanNow}
                disabled={sendingPlan}
                className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60"
              >
                <Send className="h-3.5 w-3.5 text-[#d97706]" />
                {sendingPlan ? 'Sending Battle Plan…' : `Push ${formatIst12h(data.alertsConfig.preMarketBattlePlanTime, '08:55')} Battle Plan`}
              </button>

              <button
                type="button"
                onClick={handleSendTomorrowOutlookNow}
                disabled={sendingOutlook}
                className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60"
              >
                <Send className="h-3.5 w-3.5 text-[#1b8a4b]" />
                {sendingOutlook ? 'Sending Outlook…' : `Push ${formatIst12h(data.alertsConfig.tomorrowOutlookTime, '19:30')} Tomorrow Outlook`}
              </button>

              <div className="flex flex-col gap-1.5 sm:col-span-2 sm:flex-row sm:items-center">
                <button
                  type="button"
                  onClick={handleSendPostMarketNow}
                  disabled={sendingPostMarket}
                  className="inline-flex min-h-[42px] flex-1 items-center justify-center gap-1.5 rounded-md bg-[#141a26] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60"
                >
                  <Send className="h-3.5 w-3.5" />
                  {sendingPostMarket ? 'Sending Post-Market Report…' : 'Push Post-Market Report to Telegram'}
                </button>
                <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5 shrink-0">
                  {([
                    ['sent', 'Sent Only'],
                    ['all', 'All Logged'],
                  ] as const).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setPostMarketDelivery(val)}
                      className={`min-h-[34px] rounded px-2.5 text-[11px] font-semibold whitespace-nowrap ${
                        postMarketDelivery === val
                          ? 'bg-white text-[#141a26] shadow-xs'
                          : 'text-[#6b7385] hover:text-[#141a26]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {tgResult && (
              <div
                className={`mt-3 border-t pt-3 text-xs font-semibold ${
                  tgResult.ok ? 'border-[#b7e0c6] text-[#17603a]' : 'border-[#f3c4cb] text-[#9f1f34]'
                }`}
              >
                {tgResult.message}
              </div>
            )}

            <div className="mt-4 border-t border-[#eef1f5] pt-3">
              <div className="text-xs font-bold text-[#141a26]">How Multi-User Sharing Works</div>
              <ol className="mt-1.5 list-decimal space-y-1 pl-4 text-[11.5px] leading-relaxed text-[#525b6e]">
                <li>Share your bot link (<strong className="text-[#141a26]">{data.telegram.botUsername || '@YourBot'}</strong>) so each user taps <strong className="text-[#141a26]">Start</strong>, or add your bot as Admin to a Telegram Group/Channel.</li>
                <li>Click <strong className="text-[#141a26]">Detect Users Who Messaged Bot</strong> below to add them in one tap — or paste their Chat ID directly.</li>
                <li>Every live trade signal, Pre-Market Battle Plan, Opening Brief, and Post-Market Scorecard broadcasts to all active recipients on your IST schedule.</li>
              </ol>
            </div>
          </div>

          {/* Full Width Row: Multi-User Broadcast Recipients Manager */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-12">
            <div className="flex flex-col gap-2.5 border-b border-[#eef1f5] pb-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="flex items-center gap-2 font-display text-xl font-bold text-[#141a26]">
                  <Users className="h-4 w-4 text-[#1b8a4b]" />
                  Multi-User Broadcast Recipients
                </h2>
                <p className="text-xs text-[#6b7385]">
                  Broadcasting every alert &amp; scheduled report to{' '}
                  <strong className="font-mono text-[#141a26] tabular-nums">
                    {data.telegram.activeRecipientsCount}
                  </strong>{' '}
                  active chat{data.telegram.activeRecipientsCount === 1 ? '' : 's'}
                </p>
              </div>

              <button
                type="button"
                onClick={handleDiscoverSubscribers}
                disabled={discoveringTg || !data.telegram.hasToken}
                className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-md border border-[#141a26] bg-white px-3.5 py-2 text-xs font-semibold text-[#141a26] hover:bg-[#141a26] hover:text-white disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Search className={`h-3.5 w-3.5 ${discoveringTg ? 'animate-spin' : ''}`} />
                {discoveringTg ? 'Scanning Bot Updates…' : 'Detect Users Who Messaged Bot'}
              </button>
            </div>

            {/* Discovered Telegram Chats (from getUpdates) */}
            {(discoverMsg || discoveredChats.length > 0) && (
              <div className="mt-3 border-b border-[#eef1f5] pb-3">
                {discoverMsg && (
                  <p className="text-xs font-medium text-[#525b6e]">{discoverMsg}</p>
                )}
                {discoveredChats.length > 0 && (
                  <div className="mt-2 divide-y divide-[#eef1f5] border-t border-[#eef1f5]">
                    {discoveredChats.map((c) => (
                      <div
                        key={c.chatId}
                        className="flex flex-col gap-2 py-2 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-x-2 text-xs">
                            <span className="font-bold text-[#141a26]">{c.label}</span>
                            {c.username && <span className="font-mono text-[#2563eb]">{c.username}</span>}
                            <span className="uppercase text-[10px] font-semibold text-[#6b7385]">{c.type}</span>
                          </div>
                          <div className="font-mono text-[11px] text-[#6b7385] tabular-nums">Chat ID: {c.chatId}</div>
                        </div>
                        <button
                          type="button"
                          disabled={c.alreadyAdded || addingRecipient}
                          onClick={() => handleAddRecipient(undefined, { chatId: c.chatId, label: c.label, type: c.type })}
                          className={`inline-flex min-h-[36px] items-center justify-center gap-1 rounded-md px-3 text-xs font-semibold whitespace-nowrap shrink-0 ${
                            c.alreadyAdded
                              ? 'border border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                              : 'bg-[#141a26] text-white hover:bg-[#263042]'
                          }`}
                        >
                          {c.alreadyAdded ? (
                            <>
                              <Check className="h-3.5 w-3.5" />
                              Added
                            </>
                          ) : (
                            <>
                              <Plus className="h-3.5 w-3.5" />
                              Add Recipient
                            </>
                          )}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <p className="mt-3 text-[11px] leading-relaxed text-[#6b7385]">
              <strong className="text-[#141a26]">Important:</strong> Every user must open{' '}
              <strong className="text-[#141a26]">{data.telegram.botUsername || 'your bot'}</strong> and tap{' '}
              <strong className="text-[#141a26]">Start</strong> once before their Chat ID works (phone numbers and personal @usernames are not supported).{' '}
              <span className="text-[#17603a] font-medium">Tip: Add your bot as Admin in 1 Telegram Group or Channel to broadcast to unlimited members via a single invite link.</span>
            </p>

            {/* Add Recipient Manually Form */}
            <form onSubmit={(e) => handleAddRecipient(e)} className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-12">
              <input
                type="text"
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
                placeholder="Name / Label (auto-filled if verified)"
                maxLength={60}
                className="min-h-[42px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-xs text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none sm:col-span-5"
              />
              <input
                type="text"
                value={newChatId}
                onChange={(e) => setNewChatId(e.target.value)}
                placeholder="Numeric Chat ID (e.g. 987654321 or -100...)"
                className="min-h-[42px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 font-mono text-xs text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none sm:col-span-4"
              />
              <button
                type="submit"
                disabled={addingRecipient}
                className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-md bg-[#141a26] px-4 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60 sm:col-span-3"
              >
                <Plus className="h-3.5 w-3.5" />
                {addingRecipient ? 'Verifying…' : 'Verify & Add'}
              </button>
            </form>

            {recipientFormMsg && (
              <p
                className={`mt-2 text-xs font-semibold ${
                  recipientFormMsg.tone === 'ok' ? 'text-[#1b8a4b]' : 'text-[#c93348]'
                }`}
              >
                {recipientFormMsg.text}
              </p>
            )}

            {/* Recipients List */}
            <div className="mt-4 divide-y divide-[#eef1f5] border-t border-[#eef1f5]">
              {data.telegram.hasChatId && (
                <div className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 text-xs">
                      <span className="font-bold text-[#141a26]">Primary Secret Recipient</span>
                      <span className="text-[#8a93a6]" aria-hidden="true">·</span>
                      <span className="font-mono text-[11px] font-semibold text-[#1b8a4b]">Always Active</span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#6b7385]">
                      {data.telegram.primaryChatIdsCount} Chat ID{data.telegram.primaryChatIdsCount === 1 ? '' : 's'} loaded from{' '}
                      <code className="font-mono text-[#141a26]">TELEGRAM_CHAT_ID</code> in Settings → Secrets
                    </div>
                  </div>
                  <span className="font-mono text-[11px] font-semibold text-[#6b7385] whitespace-nowrap shrink-0">
                    Managed in Secrets
                  </span>
                </div>
              )}

              {data.telegram.recipients.length === 0 && !data.telegram.hasChatId && (
                <p className="py-5 text-center text-xs text-[#6b7385]">
                  No recipients added yet. Add a user or group Chat ID above, or set TELEGRAM_CHAT_ID in Settings → Secrets.
                </p>
              )}

              {data.telegram.recipients.map((r) => (
                <div
                  key={r.id}
                  className="flex flex-col gap-2.5 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                      <span className="font-bold text-[#141a26]">{r.label}</span>
                      <span className="text-[#8a93a6]" aria-hidden="true">·</span>
                      <span className="font-mono text-[11px] text-[#525b6e] tabular-nums">{r.chatId}</span>
                      <span className="text-[#8a93a6]" aria-hidden="true">·</span>
                      <span className="uppercase text-[10px] font-semibold text-[#6b7385]">{r.type || 'private'}</span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#6b7385]">
                      {r.lastError ? (
                        <span className="text-[#c93348]">Last error: {r.lastError}</span>
                      ) : r.lastSentAt ? (
                        <span>Last delivered {fmtAgo(r.lastSentAt)}</span>
                      ) : (
                        <span>Ready for live alerts &amp; daily reports</span>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleToggleRecipient(r)}
                      className={`min-h-[38px] rounded-md border px-3 text-xs font-semibold whitespace-nowrap ${
                        r.active
                          ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                          : 'border-[#d9dee6] bg-[#f8f9fb] text-[#6b7385]'
                      }`}
                    >
                      {r.active ? 'Active' : 'Paused'}
                    </button>

                    <button
                      type="button"
                      disabled={testingRecipientId === r.id}
                      onClick={() => handleTelegramAction('send', r.chatId, r.id)}
                      className="inline-flex min-h-[38px] items-center gap-1 rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60 whitespace-nowrap"
                    >
                      <Send className="h-3 w-3" />
                      {testingRecipientId === r.id ? 'Pinging…' : 'Test'}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleDeleteRecipient(r)}
                      aria-label={`Remove ${r.label}`}
                      className="inline-flex h-[38px] w-[38px] items-center justify-center rounded-md border border-[#d9dee6] bg-white text-[#6b7385] hover:border-[#f3c4cb] hover:text-[#c93348]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: SCANNERS & SCHEDULE */}
      {section === 'scanners' && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Left 7 Columns: Live Intraday & Swing Auto-Scanners */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-7">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
              <div>
                <h2 className="font-display text-xl font-bold text-[#141a26]">Live Auto-Scanners</h2>
                <p className="text-xs text-[#6b7385]">
                  Enable or pause server scanners and calibrate surge sensitivity
                </p>
              </div>
              <span className="font-mono text-[11px] text-[#6b7385] tabular-nums">
                {activeScannersCount}/5 active
              </span>
            </div>

            <div className="mt-2 divide-y divide-[#eef1f5]">
              {(
                [
                  {
                    key: 'autoOptionSignals',
                    title: 'Index & Stock Option BUY / SELL Signals (CE / PE)',
                    desc: 'NIFTY, BANKNIFTY, FINNIFTY and top F&O stock strike setups with SL, Targets & 1-Lot qty.',
                  },
                  {
                    key: 'autoBuySell',
                    title: 'Intraday Equity Buying & Selling Surges',
                    desc: 'Flags moves near Day High (BUY) or Day Low (SELL) beyond your surge threshold.',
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
                    desc: 'Daily VCP swing delivery entries and stop/target updates.',
                  },
                  {
                    key: 'autoDemandSupply',
                    title: 'Strong Demand & Supply Zone Stock Suggestions',
                    desc: 'Flags liquid stocks rejecting high-score Fresh/Tested daily Demand (BUY) or Supply (SELL) zones with ATR stop & 1:1.5 / 1:2.5 R:R targets.',
                  },
                ] as const
              ).map((item) => {
                const enabled = Boolean(data.alertsConfig[item.key]);
                return (
                  <div key={item.key} className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold text-[#141a26]">{item.title}</div>
                      <p className="mt-0.5 text-[11px] text-[#6b7385]">{item.desc}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => updateAlertPrefs({ [item.key]: !enabled })}
                      className={`min-h-[38px] rounded-md border px-3 text-xs font-semibold whitespace-nowrap shrink-0 ${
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

              <div className="flex flex-wrap items-center justify-between gap-3 pt-3.5">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-bold text-[#141a26]">Telegram Alert Mode</div>
                  <p className="mt-0.5 text-[11px] text-[#6b7385]">
                    {((data.alertsConfig.telegramAlertMode || 'ALL_RULES') === 'ALL_RULES' &&
                      'All rule alerts send straight to Telegram (single rule allowed, 30-min cooldown per symbol + rule). Live zone chart attaches whenever available.') ||
                      (data.alertsConfig.telegramAlertMode === 'DZ_SZ_ANCHOR' &&
                        'Stocks send only when a Demand/Supply zone agrees with any of the other 5 rules (live zone chart attached). Indices are exempt.') ||
                      'Requires 2+ agreeing rules (Score ≥ 3 pts) and blocks conflicting BUY/SELL signals.'}
                  </p>
                </div>
                <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                  {(
                    [
                      { id: 'ALL_RULES', label: 'All Rules' },
                      { id: 'DZ_SZ_ANCHOR', label: 'DZ/SZ + 1' },
                      { id: 'CONFLUENCE', label: 'Confluence' },
                    ] as const
                  ).map((m) => {
                    const active = (data.alertsConfig.telegramAlertMode || 'ALL_RULES') === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() =>
                          updateAlertPrefs({
                            telegramAlertMode: m.id,
                            requireDsZoneAnchor: m.id === 'DZ_SZ_ANCHOR',
                          })
                        }
                        className={`min-h-[36px] rounded px-3 text-xs font-semibold whitespace-nowrap shrink-0 ${
                          active
                            ? 'bg-[#141a26] text-white'
                            : 'text-[#525b6e] hover:text-[#141a26]'
                        }`}
                      >
                        {m.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-3.5">
                <div>
                  <div className="text-xs font-bold text-[#141a26]">Surge Sensitivity Threshold</div>
                  <p className="mt-0.5 text-[11px] text-[#6b7385]">
                    Minimum % move required before intraday surge alerts fire
                  </p>
                </div>
                <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                  {THRESHOLDS.map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => updateAlertPrefs({ thresholdPct: t })}
                      className={`min-h-[36px] rounded px-3 font-mono text-xs font-semibold tabular-nums whitespace-nowrap shrink-0 ${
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

              <div className="flex flex-wrap items-center justify-between gap-3 pt-3.5">
                <div>
                  <div className="text-xs font-bold text-[#141a26]">Demand / Supply Min Zone Score</div>
                  <p className="mt-0.5 text-[11px] text-[#6b7385]">
                    Only suggest stock alerts when zone strength meets this score (0–100)
                  </p>
                </div>
                <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                  {[60, 65, 70, 75, 80, 85].map((sc) => (
                    <button
                      key={sc}
                      type="button"
                      onClick={() => updateAlertPrefs({ demandSupplyMinScore: sc })}
                      className={`min-h-[36px] rounded px-2.5 font-mono text-xs font-semibold tabular-nums whitespace-nowrap shrink-0 ${
                        (data.alertsConfig.demandSupplyMinScore ?? 70) === sc
                          ? 'bg-[#141a26] text-white'
                          : 'text-[#525b6e] hover:text-[#141a26]'
                      }`}
                    >
                      {sc}+
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* Right 5 Columns: Automated IST Telegram Schedule */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-5">
            <div className="border-b border-[#eef1f5] pb-2.5">
              <h2 className="font-display text-xl font-bold text-[#141a26]">Daily IST Schedule</h2>
              <p className="text-xs text-[#6b7385]">
                Customize weekday (Mon–Fri) auto-send times in IST (24-hour). Changes save immediately.
              </p>
            </div>

            <div className="mt-2 divide-y divide-[#eef1f5]">
              {(
                [
                  {
                    key: 'preMarketBattlePlan',
                    timeKey: 'preMarketBattlePlanTime',
                    defaultTime: '08:55',
                    title: 'Pre-Market Battle Plan',
                    desc: 'Opening bias, GIFT Nifty cue, key index levels, sector setups, and day-plan sent before the bell.',
                  },
                  {
                    key: 'morningTokenCheck',
                    timeKey: 'morningTokenCheckTime',
                    defaultTime: '09:00',
                    title: 'Active Broker Token Health Ping',
                    desc: `Tests ${selectedBroker.name} credentials before market open and warns if expired.`,
                  },
                  {
                    key: 'morningBrief',
                    timeKey: 'morningBriefTime',
                    defaultTime: '09:16',
                    title: 'Opening Bell Market Brief',
                    desc: 'Indices, GIFT Nifty, India VIX, FII/DII cash flows, PCR walls, and top gap movers.',
                  },
                  {
                    key: 'postMarketReport',
                    timeKey: 'postMarketReportTime',
                    defaultTime: '16:00',
                    title: 'Post-Market 1-Lot Report + Why Loss Brief',
                    desc: 'Audits every recommended Stock & Option on 1 lot and sends a clean text summary plus the Why Loss brief (no image cards).',
                  },
                  {
                    key: 'tomorrowOutlook',
                    timeKey: 'tomorrowOutlookTime',
                    defaultTime: '19:30',
                    title: "Tomorrow's Market Outlook (Rule + AI)",
                    desc: '4-pillar score, VIX/OI expected ranges, and AI news & earnings impact synthesis for the next NSE session.',
                  },
                ] as const
              ).map((item) => {
                const enabled = Boolean(data.alertsConfig[item.key]);
                const timeValue = data.alertsConfig[item.timeKey] || item.defaultTime;
                const justSaved = scheduleSavedKey === item.timeKey;
                return (
                  <div key={item.key} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-bold text-[#141a26]">
                        <span>{item.title}</span>
                        <span className="font-mono text-[11px] font-semibold text-[#525b6e]">
                          {formatIst12h(timeValue, item.defaultTime)} IST
                        </span>
                        {justSaved && (
                          <span className="inline-flex items-center gap-0.5 text-[10.5px] font-semibold text-[#17603a]">
                            <Check className="h-3 w-3" />
                            Saved
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-[11px] text-[#6b7385]">{item.desc}</p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <input
                        type="time"
                        aria-label={`${item.title} time (IST)`}
                        value={timeValue}
                        onChange={(e) => handleScheduleTimeChange(item.timeKey, e.target.value)}
                        className="min-h-[38px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2 font-mono text-xs font-semibold text-[#141a26] focus:border-[#141a26] focus:bg-white focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => updateAlertPrefs({ [item.key]: !enabled })}
                        className={`min-h-[38px] rounded-md border px-3 text-xs font-semibold whitespace-nowrap shrink-0 ${
                          enabled
                            ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                            : 'border-[#d9dee6] bg-[#f8f9fb] text-[#6b7385]'
                        }`}
                      >
                        {enabled ? 'Active' : 'Paused'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="mt-2 rounded-md border border-[#eef1f5] bg-[#f8f9fb] px-3 py-2 text-[11px] leading-relaxed text-[#525b6e]">
              <strong className="text-[#141a26]">Live Intraday Alerts:</strong> Enabled trade, option, ORB, swing, and custom alerts auto-scan every{' '}
              <strong className="font-mono text-[#141a26]">10s</strong> during{' '}
              <strong className="font-mono text-[#141a26]">09:00–15:30 IST</strong> (Mon–Fri) with a 30-min per-symbol cooldown.
            </div>

            {/* Schedule Diagnostics Readout */}
            <div className="mt-3 divide-y divide-[#eef1f5] border-t border-[#eef1f5] text-[11.5px]">
              <div className="flex items-center justify-between py-2">
                <span className="text-[#6b7385]">Broker Token Health</span>
                <span
                  className={`font-mono font-semibold ${
                    data.morning.tokenValid === true
                      ? 'text-[#1b8a4b]'
                      : data.morning.tokenValid === false
                        ? 'text-[#c93348]'
                        : 'text-[#6b7385]'
                  }`}
                >
                  {data.morning.tokenValid === true
                    ? `Valid · ${data.morning.tokenCheckedAt ? fmtAgo(data.morning.tokenCheckedAt) : 'Today'}`
                    : data.morning.tokenValid === false
                      ? 'Expired / Action Needed'
                      : 'Not checked today'}
                </span>
              </div>
              <div className="flex items-center justify-between py-2">
                <span className="text-[#6b7385]">Last Opening Brief</span>
                <span className="font-mono text-[#141a26] tabular-nums">
                  {data.morning.lastBriefSentAt ? fmtAgo(data.morning.lastBriefSentAt) : 'Pending'}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 pt-3">
                <div className="min-w-0">
                  <div className="font-semibold text-[#141a26]">Clear Alert History</div>
                  <p className="text-[11px] text-[#6b7385]">Removes triggered alert logs from the Alerts feed.</p>
                  {clearAlertsMsg && (
                    <p
                      className={`mt-1 text-[11px] font-semibold ${
                        clearAlertsMsg.tone === 'ok' ? 'text-[#1b8a4b]' : 'text-[#c93348]'
                      }`}
                    >
                      {clearAlertsMsg.text}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={handleClearAlertHistory}
                  disabled={clearingAlerts}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#525b6e] hover:border-[#c93348] hover:text-[#c93348] disabled:opacity-60 whitespace-nowrap shrink-0"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {clearingAlerts ? 'Clearing…' : 'Clear History'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: APP & RISK PREFERENCES */}
      {section === 'preferences' && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Left 7 Columns: Risk Calculator Defaults */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-7">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
              <div>
                <h2 className="font-display text-xl font-bold text-[#141a26]">Position Sizing &amp; Risk Defaults</h2>
                <p className="text-xs text-[#6b7385]">
                  Pre-fills the 1-Lot Option &amp; Equity Risk Calculator whenever opened across tabs
                </p>
              </div>
              {prefsSavedFlash && (
                <span className="font-mono text-xs font-semibold text-[#1b8a4b]">Saved</span>
              )}
            </div>

            <div className="mt-3 divide-y divide-[#eef1f5]">
              {/* Default Capital */}
              <div className="py-3 first:pt-1">
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-xs font-bold text-[#141a26]">Default Trading Capital (₹)</div>
                    <p className="mt-0.5 text-[11px] text-[#6b7385]">
                      Current baseline: <strong className="font-mono text-[#141a26]">{fmtInr(clientPrefs.capital)}</strong>
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                      {CAPITAL_PRESETS.map(([val, lbl]) => (
                        <button
                          key={lbl}
                          type="button"
                          onClick={() => applyClientPrefs({ capital: val })}
                          className={`min-h-[34px] rounded px-2.5 font-mono text-xs font-semibold tabular-nums whitespace-nowrap ${
                            clientPrefs.capital === val
                              ? 'bg-[#141a26] text-white'
                              : 'text-[#525b6e] hover:text-[#141a26]'
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                    <input
                      type="number"
                      min="1000"
                      step="5000"
                      value={capitalInput}
                      onChange={(e) => {
                        setCapitalInput(e.target.value);
                        const num = Number(e.target.value);
                        if (Number.isFinite(num) && num >= 1000) {
                          const next = saveClientPrefs({ capital: num });
                          setClientPrefs(next);
                          onClientPrefsChange?.(next);
                        }
                      }}
                      aria-label="Default Trading Capital in INR"
                      className="min-h-[38px] w-28 rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs font-semibold text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              {/* Risk % */}
              <div className="py-3">
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-xs font-bold text-[#141a26]">Max Risk per Trade (%)</div>
                    <p className="mt-0.5 text-[11px] text-[#6b7385]">
                      Budget per stop-loss:{' '}
                      <strong className="font-mono text-[#c93348]">
                        {fmtInr((clientPrefs.capital * clientPrefs.riskPct) / 100)}
                      </strong>
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                      {RISK_PRESETS.map((r) => (
                        <button
                          key={r}
                          type="button"
                          onClick={() => applyClientPrefs({ riskPct: r })}
                          className={`min-h-[34px] rounded px-2.5 font-mono text-xs font-semibold tabular-nums whitespace-nowrap ${
                            clientPrefs.riskPct === r
                              ? 'bg-[#141a26] text-white'
                              : 'text-[#525b6e] hover:text-[#141a26]'
                          }`}
                        >
                          {r}%
                        </button>
                      ))}
                    </div>
                    <input
                      type="number"
                      min="0.1"
                      max="25"
                      step="0.25"
                      value={riskInput}
                      onChange={(e) => {
                        setRiskInput(e.target.value);
                        const num = Number(e.target.value);
                        if (Number.isFinite(num) && num > 0 && num <= 25) {
                          const next = saveClientPrefs({ riskPct: num });
                          setClientPrefs(next);
                          onClientPrefsChange?.(next);
                        }
                      }}
                      aria-label="Default Risk Percentage per Trade"
                      className="min-h-[38px] w-20 rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-2.5 font-mono text-xs font-semibold text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              {/* Default Strike Window */}
              <div className="py-3">
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-xs font-bold text-[#141a26]">Default Option Chain Strike Window</div>
                    <p className="mt-0.5 text-[11px] text-[#6b7385]">
                      Initial strike span around ATM when opening the Option Chain ladder
                    </p>
                  </div>
                  <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                    {STRIKE_WINDOW_OPTIONS.map((opt) => (
                      <button
                        key={opt.val}
                        type="button"
                        onClick={() => applyClientPrefs({ defaultStrikeWindow: opt.val })}
                        className={`min-h-[34px] rounded px-3 font-mono text-xs font-semibold whitespace-nowrap ${
                          clientPrefs.defaultStrikeWindow === opt.val
                            ? 'bg-[#141a26] text-white'
                            : 'text-[#525b6e] hover:text-[#141a26]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Default Opening Tab */}
              <div className="pt-3">
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-xs font-bold text-[#141a26]">Default Opening Tab</div>
                    <p className="mt-0.5 text-[11px] text-[#6b7385]">
                      Which workspace opens automatically on launch
                    </p>
                  </div>
                  <select
                    value={clientPrefs.defaultTab}
                    onChange={(e) => applyClientPrefs({ defaultTab: e.target.value as DefaultTabId })}
                    aria-label="Default Opening Tab"
                    className="min-h-[38px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-xs font-semibold text-[#141a26] focus:border-[#2563eb] focus:outline-none"
                  >
                    {DEFAULT_TAB_OPTIONS.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>
          </div>

          {/* Right 5 Columns: Device Audio & Push Alerts */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-5">
            <div className="border-b border-[#eef1f5] pb-2.5">
              <h2 className="font-display text-xl font-bold text-[#141a26]">Device Audio &amp; Browser Alerts</h2>
              <p className="text-xs text-[#6b7385]">
                Local sound cues and system push notifications for this device
              </p>
            </div>

            <div className="mt-2 divide-y divide-[#eef1f5]">
              {onToggleSound && (
                <div className="flex items-center justify-between gap-3 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold text-[#141a26]">Alert Chime Sound</div>
                    <p className="mt-0.5 text-[11px] text-[#6b7385]">
                      Plays a distinct tone when a BUY or SELL trigger arrives while open
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => playAlertChime('BUY')}
                      className="min-h-[38px] rounded-md border border-[#d9dee6] bg-white px-2.5 text-xs font-semibold text-[#525b6e] hover:border-[#141a26] hover:text-[#141a26]"
                    >
                      Preview
                    </button>
                    <button
                      type="button"
                      onClick={onToggleSound}
                      className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-md border px-3 text-xs font-semibold whitespace-nowrap ${
                        soundEnabled
                          ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                          : 'border-[#d9dee6] bg-[#f8f9fb] text-[#6b7385]'
                      }`}
                    >
                      {soundEnabled ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
                      {soundEnabled ? 'Sound On' : 'Muted'}
                    </button>
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-bold text-[#141a26]">Browser / Device Notifications</div>
                  <p className="mt-0.5 text-[11px] text-[#6b7385]">
                    {notifPerm === 'granted'
                      ? 'System pop-up alerts enabled for this browser/device'
                      : notifPerm === 'denied'
                        ? 'Blocked in browser site settings — allow notifications in site info to re-enable'
                        : notifPerm === 'unsupported'
                          ? 'Use Telegram push for background notifications on this device'
                          : 'Allow desktop or mobile pop-ups when live triggers fire'}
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
      )}

      {/* TAB 5: SECURITY & ACCESS */}
      {section === 'security' && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Left 7 Columns: Access Protection Controls */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-7">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
              <div>
                <h2 className="font-display text-xl font-bold text-[#141a26]">Access &amp; Lock Controls</h2>
                <p className="text-xs text-[#6b7385]">
                  Keep broker credentials, Telegram lists, and broadcast actions locked behind your admin password
                </p>
              </div>
              <span className="font-mono text-[11px] font-semibold text-[#1b8a4b]">
                {authStatus?.settingsLockSource === 'env_settings'
                  ? 'APP_SETTINGS_LOCK_PASSWORD'
                  : authStatus?.settingsLockSource === 'env_admin'
                    ? 'APP_ADMIN_PASSWORD Secret'
                    : authStatus?.source === 'claimed'
                      ? 'Saved Settings Password'
                      : 'Telegram OTP Primary'}
              </span>
            </div>

            <div className="divide-y divide-[#eef1f5]">
              {/* Primary Telegram OTP Status */}
              <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-bold text-[#141a26]">Primary Telegram OTP</div>
                  <p className="mt-0.5 text-[11px] text-[#6b7385]">
                    {authStatus?.otpAvailable
                      ? `Single-use 6-digit login codes send strictly to your primary TELEGRAM_CHAT_ID (${authStatus.otpMaskedTarget || '••••'}) — unlocks both Session & Settings.`
                      : 'Add TELEGRAM_BOT_TOKEN and your primary TELEGRAM_CHAT_ID in Settings → Secrets to authorize with OTP on Telegram.'}
                  </p>
                </div>
                <span
                  className={`font-mono text-[11px] font-bold whitespace-nowrap shrink-0 ${
                    authStatus?.otpAvailable ? 'text-[#1b8a4b]' : 'text-[#d97706]'
                  }`}
                >
                  {authStatus?.otpAvailable ? `Active (${authStatus.otpMaskedTarget || '••••'})` : 'Secrets Needed'}
                </span>
              </div>

              {/* Secret Lock Passwords Summary */}
              <div className="grid grid-cols-1 gap-2.5 py-3.5 sm:grid-cols-2">
                <div className="rounded-md border border-[#eef1f5] bg-[#f8f9fb] px-3 py-2.5">
                  <div className="text-[11px] font-bold text-[#141a26]">Session Lock Password</div>
                  <div className="mt-0.5 font-mono text-[10.5px] font-semibold text-[#1b8a4b]">
                    {authStatus?.sessionLockSource === 'env_session'
                      ? 'APP_SESSION_LOCK_PASSWORD (Dedicated)'
                      : authStatus?.sessionLockSource === 'env_settings'
                        ? 'Uses APP_SETTINGS_LOCK_PASSWORD'
                        : authStatus?.sessionLockSource === 'env_admin'
                          ? 'Uses APP_ADMIN_PASSWORD'
                          : authStatus?.sessionLockSource === 'claimed'
                            ? 'Uses Saved Password'
                            : 'Not set yet'}
                  </div>
                  <p className="mt-1 text-[10.5px] text-[#6b7385]">
                    Unlocks charts &amp; Alerts when Session Lock is On (keeps Settings locked if separate).
                  </p>
                </div>
                <div className="rounded-md border border-[#eef1f5] bg-[#f8f9fb] px-3 py-2.5">
                  <div className="text-[11px] font-bold text-[#141a26]">Settings Lock Password</div>
                  <div className="mt-0.5 font-mono text-[10.5px] font-semibold text-[#1b8a4b]">
                    {authStatus?.settingsLockSource === 'env_settings'
                      ? 'APP_SETTINGS_LOCK_PASSWORD (Dedicated)'
                      : authStatus?.settingsLockSource === 'env_admin'
                        ? 'Uses APP_ADMIN_PASSWORD'
                        : authStatus?.settingsLockSource === 'claimed'
                          ? 'Saved Admin Password'
                          : 'Not set yet'}
                  </div>
                  <p className="mt-1 text-[10.5px] text-[#6b7385]">
                    Unlocks Settings, broker keys, Telegram lists, schedules, and manual sends.
                  </p>
                </div>
              </div>

              {/* Full App / Session Lock Toggle */}
              <div className="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-bold text-[#141a26]">Session Lock (Full App Lock)</div>
                  <p className="mt-0.5 text-[11px] text-[#6b7385]">
                    {authStatus?.fullLock
                      ? 'On — Opening the app link prompts for your Session Lock password or Telegram OTP first.'
                      : 'Off — App link opens read-only charts directly while Settings, Telegram lists, and actions stay locked.'}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={savingFullLock}
                  onClick={handleToggleFullLock}
                  className={`inline-flex min-h-[38px] items-center justify-center rounded-md px-3.5 text-xs font-semibold whitespace-nowrap shrink-0 disabled:opacity-60 ${
                    authStatus?.fullLock
                      ? 'border border-[#1b8a4b] bg-[#ebf7f0] text-[#145d34]'
                      : 'border border-[#d9dee6] bg-white text-[#141a26] hover:border-[#141a26]'
                  }`}
                >
                  {savingFullLock ? 'Saving…' : authStatus?.fullLock ? 'Session Lock: On' : 'Session Lock: Off'}
                </button>
              </div>

              {/* Lock Current Session */}
              {onLockNow && (
                <div className="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold text-[#141a26]">Current Admin Session</div>
                    <p className="mt-0.5 text-[11px] text-[#6b7385]">
                      Your unlock token stays in memory only (12-hour limit) and clears immediately on refresh or lock.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={onLockNow}
                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3.5 text-xs font-semibold text-[#141a26] hover:border-[#c93348] hover:text-[#c93348] whitespace-nowrap shrink-0"
                  >
                    <Lock className="h-3.5 w-3.5" />
                    Lock Session Now
                  </button>
                </div>
              )}

              {/* Password Management */}
              <div className="py-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-bold text-[#141a26]">Settings Lock Password</div>
                  <span className="font-mono text-[10.5px] text-[#6b7385]">
                    {authStatus?.source === 'env'
                      ? 'Managed by environment secret'
                      : authStatus?.source === 'unconfigured'
                        ? 'Optional backup method'
                        : 'Minimum 8 characters'}
                  </span>
                </div>

                {authStatus?.source === 'env' ? (
                  <p className="mt-1.5 rounded-md border border-[#dbe7fe] bg-[#eef4ff] px-3 py-2 text-[11px] text-[#1e40af]">
                    Your passwords are controlled via AI Studio <strong>Settings → Secrets</strong> (
                    <strong className="font-mono">APP_SESSION_LOCK_PASSWORD</strong> and{' '}
                    <strong className="font-mono">APP_SETTINGS_LOCK_PASSWORD</strong>, with{' '}
                    <strong className="font-mono">APP_ADMIN_PASSWORD</strong> as fallback). Update them there and restart the app to rotate.
                  </p>
                ) : authStatus?.source === 'unconfigured' ? (
                  <p className="mt-1.5 rounded-md border border-[#eef1f5] bg-[#f8f9fb] px-3 py-2 text-[11px] text-[#525b6e]">
                    You are authorized via Primary Telegram OTP. Add <strong className="font-mono">APP_SESSION_LOCK_PASSWORD</strong> and <strong className="font-mono">APP_SETTINGS_LOCK_PASSWORD</strong> in <strong>Settings → Secrets</strong> (or set a fallback password on the unlock screen).
                  </p>
                ) : (
                  <form onSubmit={handleChangeAdminPassword} className="mt-3 space-y-2.5">
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                      <input
                        type={showSecPwd ? 'text' : 'password'}
                        value={curPwd}
                        onChange={(e) => setCurPwd(e.target.value)}
                        autoComplete="current-password"
                        placeholder="Current password"
                        className="h-9 rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-xs text-[#141a26] placeholder:text-[#8a93a6] focus:border-[#141a26] focus:bg-white focus:outline-none"
                      />
                      <input
                        type={showSecPwd ? 'text' : 'password'}
                        value={nextPwd}
                        onChange={(e) => setNextPwd(e.target.value)}
                        autoComplete="new-password"
                        placeholder="New password"
                        className="h-9 rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-xs text-[#141a26] placeholder:text-[#8a93a6] focus:border-[#141a26] focus:bg-white focus:outline-none"
                      />
                      <input
                        type={showSecPwd ? 'text' : 'password'}
                        value={confirmNextPwd}
                        onChange={(e) => setConfirmNextPwd(e.target.value)}
                        autoComplete="new-password"
                        placeholder="Confirm new password"
                        className="h-9 rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-xs text-[#141a26] placeholder:text-[#8a93a6] focus:border-[#141a26] focus:bg-white focus:outline-none"
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setShowSecPwd((v) => !v)}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-[#525b6e] hover:text-[#141a26]"
                      >
                        {showSecPwd ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                        {showSecPwd ? 'Hide passwords' : 'Show passwords'}
                      </button>
                      <button
                        type="submit"
                        disabled={changingPwd}
                        className="min-h-[36px] rounded-md bg-[#141a26] px-4 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60"
                      >
                        {changingPwd ? 'Updating…' : 'Update Password'}
                      </button>
                    </div>
                  </form>
                )}

                {secMsg && (
                  <p
                    className={`mt-2.5 text-xs font-semibold ${
                      secMsg.tone === 'ok' ? 'text-[#1b8a4b]' : 'text-[#c93348]'
                    }`}
                  >
                    {secMsg.text}
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Right 5 Columns: Active Safeguards Summary */}
          <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-5">
            <div className="border-b border-[#eef1f5] pb-2.5">
              <h2 className="font-display text-xl font-bold text-[#141a26]">Active Safeguards</h2>
              <p className="text-xs text-[#6b7385]">Built-in protections running automatically on the server</p>
            </div>
            <ul className="mt-3 divide-y divide-[#eef1f5] text-xs">
              {[
                ['Primary Telegram OTP', 'Single-use 6-digit codes expire in 5 minutes, send only to your primary TELEGRAM_CHAT_ID, and are invalidated after use or 5 wrong tries.'],
                ['Protected admin controls', 'Broker switches, Telegram recipient lists, test pings, and manual broadcasts require an unlocked session.'],
                ['Private recipient redaction', 'Telegram chat IDs and names stay hidden from unauthenticated alert feeds.'],
                ['Sign-in lockout', '5 failed unlock attempts temporarily pause sign-in for 15 minutes.'],
                ['Request rate limits', 'Per-IP limits protect OTP sending, login, live market feeds, image rendering, and broadcast routes.'],
                ['Browser & origin defenses', 'Same-origin verification on changes, strict security headers, and non-cached API responses.'],
              ].map(([title, desc]) => (
                <li key={title} className="flex items-start gap-2.5 py-2.5">
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#1b8a4b]" />
                  <div>
                    <div className="font-semibold text-[#141a26]">{title}</div>
                    <p className="mt-0.5 text-[11px] text-[#6b7385]">{desc}</p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
