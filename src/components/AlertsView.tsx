import { useState } from 'react';
import { Bell, BellRing, ClipboardCheck, Plus, RefreshCw, Send, ShieldCheck, Sunrise, Trash2, Volume2, VolumeX } from 'lucide-react';
import type { AlertCondition, AlertSide, AlertsStateResponse, SmartMoneySnapshot } from '../types/market';
import { fmtAgo, fmtInr, fmtPct, moveTone } from '../utils/format';
import { playAlertChime } from '../utils/sound';
import { PostMarketAnalysisPanel } from './PostMarketAnalysisPanel';

interface AlertsViewProps {
  alertsState: AlertsStateResponse | null;
  smData: SmartMoneySnapshot | null;
  soundEnabled: boolean;
  onToggleSound: () => void;
  onStateChange: (next: AlertsStateResponse) => void;
  onSelectSymbol: (sym: string, tf?: string) => void;
}

const THRESHOLDS = [1.5, 2.0, 3.0, 4.0];

export function AlertsView({
  alertsState,
  smData,
  soundEnabled,
  onToggleSound,
  onStateChange,
  onSelectSymbol,
}: AlertsViewProps) {
  const [viewMode, setViewMode] = useState<'live' | 'postmarket'>('live');
  const [filterSide, setFilterSide] = useState<'ALL' | 'BUY' | 'SELL' | 'OPTIONS'>('ALL');
  const [symInput, setSymInput] = useState('');
  const [side, setSide] = useState<AlertSide>('BUY');
  const [condition, setCondition] = useState<AlertCondition>('ABOVE');
  const [priceInput, setPriceInput] = useState('');
  const [noteInput, setNoteInput] = useState('');
  const [formMsg, setFormMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const [scanning, setScanning] = useState(false);
  const [testingTg, setTestingTg] = useState(false);
  const [tgFeedback, setTgFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [checkingToken, setCheckingToken] = useState(false);
  const [sendingBrief, setSendingBrief] = useState(false);
  const [morningFeedback, setMorningFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const liveLtpMap = new Map<string, number>();
  if (smData) {
    smData.indices.forEach((ix) => liveLtpMap.set(ix.symbol, ix.ltp));
    smData.stocks.forEach((st) => liveLtpMap.set(st.sym, st.ltp));
  }

  const updateConfig = async (patch: Record<string, unknown>) => {
    const res = await fetch('/api/alerts/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (res.ok) {
      const data = await res.json();
      if (data.state) onStateChange(data.state);
    }
  };

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormMsg(null);
    const cleanSym = symInput.trim().toUpperCase();
    const target = Number(priceInput);
    if (!cleanSym) {
      setFormMsg({ tone: 'err', text: 'Enter an NSE symbol (e.g. RELIANCE, HAL, NIFTY).' });
      return;
    }
    if (!Number.isFinite(target) || target <= 0) {
      setFormMsg({ tone: 'err', text: 'Enter a valid target price in ₹.' });
      return;
    }

    const res = await fetch('/api/alerts/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sym: cleanSym, side, condition, targetPrice: target, note: noteInput }),
    });
    const data = await res.json();
    if (!res.ok) {
      setFormMsg({ tone: 'err', text: data.error || 'Could not add alert rule.' });
      return;
    }
    if (data.state) onStateChange(data.state);
    setSymInput('');
    setPriceInput('');
    setNoteInput('');
    setFormMsg({ tone: 'ok', text: `Alert armed: ${cleanSym} ${side} ${condition} ₹${target.toLocaleString('en-IN')}.` });
  };

  const handleDeleteRule = async (id: string) => {
    const res = await fetch(`/api/alerts/rules/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (res.ok) {
      const data = await res.json();
      if (data.state) onStateChange(data.state);
    }
  };

  const handleScanNow = async () => {
    setScanning(true);
    try {
      const res = await fetch('/api/alerts/scan', { method: 'POST' });
      const data = await res.json();
      if (data.state) onStateChange(data.state);
      if (data.newCount > 0 && soundEnabled) {
        playAlertChime(data.newAlerts[0]?.side === 'SELL' ? 'SELL' : 'BUY');
      }
    } finally {
      setScanning(false);
    }
  };

  const handleClearAlerts = async () => {
    const res = await fetch('/api/alerts/clear', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      if (data.state) onStateChange(data.state);
    }
  };

  const handleTestTelegram = async () => {
    setTestingTg(true);
    setTgFeedback(null);
    try {
      const res = await fetch('/api/alerts/test-telegram', { method: 'POST' });
      const data = await res.json();
      if (data.state) onStateChange(data.state);
      if (res.ok && data.ok) {
        setTgFeedback({ tone: 'ok', text: 'Test message delivered to your Telegram!' });
      } else {
        setTgFeedback({ tone: 'err', text: data.error || 'Telegram test failed.' });
      }
    } finally {
      setTestingTg(false);
    }
  };

  const handleCheckToken = async () => {
    setCheckingToken(true);
    setMorningFeedback(null);
    try {
      const res = await fetch('/api/alerts/morning/check-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notifyTelegram: true }),
      });
      const data = await res.json();
      if (data.state) onStateChange(data.state);
      if (data.tokenValid) {
        setMorningFeedback({
          tone: 'ok',
          text: data.telegramSent
            ? 'Upstox token is valid and confirmation was sent to your Telegram.'
            : 'Upstox token is valid and active.',
        });
      } else {
        setMorningFeedback({
          tone: 'err',
          text: data.tokenError || 'Upstox token expired — refresh UPSTOX_ACCESS_TOKEN in Settings → Secrets.',
        });
      }
    } finally {
      setCheckingToken(false);
    }
  };

  const handleSendBrief = async () => {
    setSendingBrief(true);
    setMorningFeedback(null);
    try {
      const res = await fetch('/api/alerts/morning/send-brief', { method: 'POST' });
      const data = await res.json();
      if (data.state) onStateChange(data.state);
      if (res.ok && data.ok) {
        setMorningFeedback({
          tone: 'ok',
          text: 'Opening Bell Market Brief sent to your Telegram!',
        });
      } else {
        setMorningFeedback({
          tone: 'err',
          text: data.error || 'Could not send Opening Bell Brief.',
        });
      }
    } finally {
      setSendingBrief(false);
    }
  };

  const handleRequestBrowserNotif = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    await Notification.requestPermission();
  };

  const notifStatus =
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported';

  const visibleAlerts = (alertsState?.alerts || []).filter((a) => {
    if (filterSide === 'ALL') return true;
    if (filterSide === 'OPTIONS') {
      return a.category === 'OPTION_SIGNAL' || a.category === 'OPTION_OI' || a.instrumentType === 'INDEX_OPT' || a.instrumentType === 'STOCK_OPT';
    }
    return a.side === filterSide;
  });

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-[#141a26] leading-none">
            LIVE <span className="text-[#1b8a4b]">ALERTS</span> &amp; POST-MARKET
          </h1>
          <p className="mt-1.5 text-xs text-[#6b7385]">
            Index &amp; Stock Option BUY/SELL scanner, equity surge alerts, Telegram push, and 1-Lot Post-Market Audit
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center rounded-md border border-[#d9dee6] bg-white p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('live')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors ${
                viewMode === 'live' ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              <BellRing className="h-3.5 w-3.5" />
              Live Alerts
            </button>
            <button
              type="button"
              onClick={() => setViewMode('postmarket')}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded px-3 text-xs font-semibold transition-colors ${
                viewMode === 'postmarket' ? 'bg-[#141a26] text-white' : 'text-[#525b6e] hover:text-[#141a26]'
              }`}
            >
              <ClipboardCheck className="h-3.5 w-3.5" />
              Post-Market 1-Lot
            </button>
          </div>

          <button
            onClick={() => {
              onToggleSound();
              if (!soundEnabled) playAlertChime('BUY');
            }}
            className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-md border px-3 py-2 text-xs font-semibold whitespace-nowrap ${
              soundEnabled
                ? 'border-[#141a26] bg-[#141a26] text-white'
                : 'border-[#d9dee6] bg-white text-[#525b6e] hover:text-[#141a26]'
            }`}
          >
            {soundEnabled ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
            {soundEnabled ? 'Sound On' : 'Sound Muted'}
          </button>

          {notifStatus === 'default' && (
            <button
              onClick={handleRequestBrowserNotif}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 py-2 text-xs font-semibold text-[#141a26] hover:bg-[#f6f8fa] whitespace-nowrap"
            >
              <Bell className="h-3.5 w-3.5" />
              Enable Browser Alerts
            </button>
          )}

          <button
            onClick={handleScanNow}
            disabled={scanning}
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-[#2563eb] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#1d4ed8] disabled:opacity-60 whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`} />
            {scanning ? 'Scanning…' : 'Scan Market Now'}
          </button>
        </div>
      </div>

      {viewMode === 'postmarket' ? (
        <PostMarketAnalysisPanel
          onSelectSymbol={onSelectSymbol}
          onScanNow={handleScanNow}
          scanning={scanning}
        />
      ) : (
        <>
      {/* Top Grid: Auto-Scanner Controls + Telegram Phone Push */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Auto-Scanner Rules */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-7">
          <div className="flex items-baseline justify-between border-b border-[#eef1f5] pb-2.5">
            <h2 className="font-display text-xl font-bold text-[#141a26]">Auto-Scanner Rules</h2>
            <span className="font-mono text-[11px] text-[#6b7385]">
              {alertsState?.lastScanAt ? `Last scan ${fmtAgo(alertsState.lastScanAt)}` : 'Runs every 10s during market hours'}
            </span>
          </div>

          <div className="mt-3 space-y-3">
            {/* Momentum Buying / Selling Surge toggle */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#f1f3f7] pb-3">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-bold text-[#141a26]">Open Buying &amp; Selling Surge Scanner</div>
                <p className="mt-0.5 text-[11px] text-[#6b7385]">
                  Alerts when any NSE F&amp;O stock breaks near Day High (BUY) or Day Low (SELL) past your % threshold from open.
                </p>
              </div>
              <button
                onClick={() => updateConfig({ autoBuySell: !alertsState?.config.autoBuySell })}
                className={`min-h-[36px] rounded-md border px-3 text-xs font-semibold whitespace-nowrap ${
                  alertsState?.config.autoBuySell
                    ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                    : 'border-[#d9dee6] bg-[#f8f9fb] text-[#6b7385]'
                }`}
              >
                {alertsState?.config.autoBuySell ? 'Active' : 'Paused'}
              </button>
            </div>

            {/* Threshold Picker */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#f1f3f7] pb-3">
              <div>
                <div className="text-xs font-bold text-[#141a26]">Surge Sensitivity Threshold</div>
                <p className="mt-0.5 text-[11px] text-[#6b7385]">Minimum day move required before firing a BUY or SELL alert</p>
              </div>
              <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
                {THRESHOLDS.map((t) => (
                  <button
                    key={t}
                    onClick={() => updateConfig({ thresholdPct: t })}
                    className={`min-h-[34px] rounded px-2.5 font-mono text-xs font-semibold ${
                      alertsState?.config.thresholdPct === t
                        ? 'bg-[#141a26] text-white'
                        : 'text-[#525b6e] hover:text-[#141a26]'
                    }`}
                  >
                    ±{t}%
                  </button>
                ))}
              </div>
            </div>

            {/* Swing VCP Toggle */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#f1f3f7] pb-3">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-bold text-[#141a26]">Swing Lab VCP Breakout / Stop / 3R Target Alerts</div>
                <p className="mt-0.5 text-[11px] text-[#6b7385]">
                  Alerts when a Forming VCP stock crosses its Buy Trigger, or an Open position hits its Stop or 3R Target.
                </p>
              </div>
              <button
                onClick={() => updateConfig({ autoSwing: !alertsState?.config.autoSwing })}
                className={`min-h-[36px] rounded-md border px-3 text-xs font-semibold whitespace-nowrap ${
                  alertsState?.config.autoSwing
                    ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                    : 'border-[#d9dee6] bg-[#f8f9fb] text-[#6b7385]'
                }`}
              >
                {alertsState?.config.autoSwing ? 'Active' : 'Paused'}
              </button>
            </div>

            {/* Option Chain OI / PCR Shift Toggle */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#f1f3f7] pb-3">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-bold text-[#141a26]">NIFTY &amp; BANKNIFTY Option OI / PCR Shift Alerts</div>
                <p className="mt-0.5 text-[11px] text-[#6b7385]">
                  Alerts when heavy Put/Call writing or sudden OI unwinding shifts PCR sharply on NIFTY or BANKNIFTY.
                </p>
              </div>
              <button
                onClick={() => updateConfig({ autoOptionOi: !alertsState?.config.autoOptionOi })}
                className={`min-h-[36px] rounded-md border px-3 text-xs font-semibold whitespace-nowrap ${
                  alertsState?.config.autoOptionOi
                    ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                    : 'border-[#d9dee6] bg-[#f8f9fb] text-[#6b7385]'
                }`}
              >
                {alertsState?.config.autoOptionOi ? 'Active' : 'Paused'}
              </button>
            </div>

            {/* Index & Stock Option BUY/SELL Suggestions Toggle */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#f1f3f7] pb-3">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-bold text-[#141a26]">Index &amp; Stock Option BUY / SELL Alerts (CE / PE)</div>
                <p className="mt-0.5 text-[11px] text-[#6b7385]">
                  Sends NIFTY, BANKNIFTY, FINNIFTY &amp; top F&amp;O stock CE/PE strike alerts with Entry, SL, Targets &amp; 1-Lot qty.
                </p>
              </div>
              <button
                onClick={() => updateConfig({ autoOptionSignals: !alertsState?.config.autoOptionSignals })}
                className={`min-h-[36px] rounded-md border px-3 text-xs font-semibold whitespace-nowrap ${
                  alertsState?.config.autoOptionSignals
                    ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                    : 'border-[#d9dee6] bg-[#f8f9fb] text-[#6b7385]'
                }`}
              >
                {alertsState?.config.autoOptionSignals ? 'Active' : 'Paused'}
              </button>
            </div>

            {/* 15m ORB, VWAP & Volume Spike Toggle */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-bold text-[#141a26]">15m ORB, VWAP &amp; Volume Spike Breakout Alerts</div>
                <p className="mt-0.5 text-[11px] text-[#6b7385]">
                  Alerts when active F&amp;O stocks break their 09:15–09:30 opening range with VWAP alignment and heavy volume.
                </p>
              </div>
              <button
                onClick={() => updateConfig({ autoOrbVwap: !alertsState?.config.autoOrbVwap })}
                className={`min-h-[36px] rounded-md border px-3 text-xs font-semibold whitespace-nowrap ${
                  alertsState?.config.autoOrbVwap
                    ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                    : 'border-[#d9dee6] bg-[#f8f9fb] text-[#6b7385]'
                }`}
              >
                {alertsState?.config.autoOrbVwap ? 'Active' : 'Paused'}
              </button>
            </div>
          </div>
        </div>

        {/* Telegram Phone Push Status */}
        <div className="rounded-lg border border-[#d9dee6] bg-white p-4 lg:col-span-5">
          <div className="flex items-baseline justify-between border-b border-[#eef1f5] pb-2.5">
            <h2 className="font-display text-xl font-bold text-[#141a26]">Telegram Phone Push</h2>
            <span
              className={`font-mono text-xs font-bold ${
                alertsState?.telegram.configured ? 'text-[#1b8a4b]' : 'text-[#d97706]'
              }`}
            >
              {alertsState?.telegram.configured ? 'Connected' : 'Secrets Needed'}
            </span>
          </div>

          <p className="mt-2.5 text-xs leading-relaxed text-[#525b6e]">
            Delivers instant BUY and SELL alerts straight to your phone on Telegram—even when your screen is locked.
          </p>

          {!alertsState?.telegram.configured ? (
            <div className="mt-3 rounded-md border border-[#e5e9f0] bg-[#f8f9fb] p-3 text-[11.5px] leading-relaxed text-[#3d4556]">
              Add these two secrets in AI Studio <strong>Settings → Secrets</strong> (never pasted in chat):
              <ul className="mt-1.5 list-disc space-y-1 pl-4 font-mono text-[11px]">
                <li>
                  <strong>TELEGRAM_BOT_TOKEN</strong> {alertsState?.telegram.hasToken ? '(Saved)' : '(Missing)'}
                </li>
                <li>
                  <strong>TELEGRAM_CHAT_ID</strong> {alertsState?.telegram.hasChatId ? '(Saved)' : '(Missing)'}
                </li>
              </ul>
            </div>
          ) : (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#b7e0c6] bg-[#f2f9f5] px-3 py-2 text-xs text-[#17603a]">
              <span>Bot token &amp; Chat ID loaded securely on server.</span>
              <button
                onClick={() => updateConfig({ telegramEnabled: !alertsState?.config.telegramEnabled })}
                className="font-semibold underline"
              >
                {alertsState.config.telegramEnabled ? 'Mute Telegram' : 'Enable Telegram'}
              </button>
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              onClick={handleTestTelegram}
              disabled={testingTg}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#141a26] bg-[#141a26] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60 whitespace-nowrap"
            >
              <Send className="h-3.5 w-3.5" />
              {testingTg ? 'Sending…' : 'Send Test Telegram'}
            </button>
            {alertsState?.telegram.lastSentAt && (
              <span className="font-mono text-[11px] text-[#6b7385]">
                Last sent {fmtAgo(alertsState.telegram.lastSentAt)}
              </span>
            )}
          </div>

          {tgFeedback && (
            <p className={`mt-2 text-xs font-semibold ${tgFeedback.tone === 'ok' ? 'text-[#1b8a4b]' : 'text-[#c93348]'}`}>
              {tgFeedback.text}
            </p>
          )}
          {alertsState?.telegram.lastError && !tgFeedback && (
            <p className="mt-2 text-xs text-[#c93348]">Last error: {alertsState.telegram.lastError}</p>
          )}
        </div>
      </div>

      {/* Daily Morning Telegram Schedule (9:00 AM Token Check + 9:16 AM Opening Bell Brief) */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] pb-2.5">
          <div className="flex items-center gap-2">
            <Sunrise className="h-4 w-4 text-[#d97706]" />
            <h2 className="font-display text-xl font-bold text-[#141a26]">
              Morning Telegram Schedule (Mon–Fri IST)
            </h2>
          </div>
          <span
            className={`font-mono text-xs font-bold ${
              alertsState?.morning?.tokenValid === true
                ? 'text-[#1b8a4b]'
                : alertsState?.morning?.tokenValid === false
                  ? 'text-[#c93348]'
                  : 'text-[#6b7385]'
            }`}
          >
            {alertsState?.morning?.tokenValid === true
              ? 'Upstox Token Active'
              : alertsState?.morning?.tokenValid === false
                ? 'Upstox Token Expired'
                : 'Token Not Checked Yet'}
          </span>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
          {/* 9:00 AM Token Check */}
          <div className="flex flex-col justify-between gap-3 rounded-md border border-[#e5e9f0] bg-[#f8f9fb] p-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-xs font-bold text-[#141a26]">9:00 AM IST · Daily Upstox Token Check</div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-[#6b7385]">
                  Verifies your Upstox daily token before market open and alerts you on Telegram if it expired at 3:30 AM.
                </p>
              </div>
              <button
                onClick={() => updateConfig({ morningTokenCheck: !alertsState?.config.morningTokenCheck })}
                className={`min-h-[34px] shrink-0 rounded-md border px-2.5 text-xs font-semibold ${
                  alertsState?.config.morningTokenCheck
                    ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                    : 'border-[#d9dee6] bg-white text-[#6b7385]'
                }`}
              >
                {alertsState?.config.morningTokenCheck ? 'Active' : 'Paused'}
              </button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                onClick={handleCheckToken}
                disabled={checkingToken}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#141a26] hover:border-[#141a26] disabled:opacity-60"
              >
                <ShieldCheck className="h-3.5 w-3.5 text-[#1b8a4b]" />
                {checkingToken ? 'Checking…' : 'Check Token & Ping'}
              </button>
              {alertsState?.morning?.tokenCheckedAt && (
                <span className="font-mono text-[10.5px] text-[#6b7385]">
                  Checked {fmtAgo(alertsState.morning.tokenCheckedAt)}
                </span>
              )}
            </div>
          </div>

          {/* 9:16 AM Opening Bell Brief */}
          <div className="flex flex-col justify-between gap-3 rounded-md border border-[#e5e9f0] bg-[#f8f9fb] p-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-xs font-bold text-[#141a26]">9:16 AM IST · Opening Bell Brief</div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-[#6b7385]">
                  Sends NIFTY / BANKNIFTY / SENSEX open, PCR &amp; Max Pain, leading sectors, and top gap-up / gap-down stocks.
                </p>
              </div>
              <button
                onClick={() => updateConfig({ morningBrief: !alertsState?.config.morningBrief })}
                className={`min-h-[34px] shrink-0 rounded-md border px-2.5 text-xs font-semibold ${
                  alertsState?.config.morningBrief
                    ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                    : 'border-[#d9dee6] bg-white text-[#6b7385]'
                }`}
              >
                {alertsState?.config.morningBrief ? 'Active' : 'Paused'}
              </button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                onClick={handleSendBrief}
                disabled={sendingBrief}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-[#141a26] px-3 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60"
              >
                <Send className="h-3.5 w-3.5" />
                {sendingBrief ? 'Sending Brief…' : 'Send Opening Brief Now'}
              </button>
              {alertsState?.morning?.lastBriefSentAt && (
                <span className="font-mono text-[10.5px] text-[#6b7385]">
                  Last sent {fmtAgo(alertsState.morning.lastBriefSentAt)}
                </span>
              )}
            </div>
          </div>
          {/* 3:35 PM Post-Market 1-Lot Audit Report */}
          <div className="flex flex-col justify-between gap-3 rounded-md border border-[#e5e9f0] bg-[#f8f9fb] p-3 md:col-span-2">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-xs font-bold text-[#141a26]">3:35 PM IST · Auto Post-Market 1-Lot Scorecard</div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-[#6b7385]">
                  Automatically re-analyzes every BUY/SELL notification sent during the day on 1 standard NSE lot and pushes the win-rate &amp; P&amp;L report to Telegram after market close.
                </p>
              </div>
              <button
                onClick={() => updateConfig({ postMarketReport: !alertsState?.config.postMarketReport })}
                className={`min-h-[34px] shrink-0 rounded-md border px-2.5 text-xs font-semibold ${
                  alertsState?.config.postMarketReport
                    ? 'border-[#b7e0c6] bg-[#e8f6ee] text-[#17603a]'
                    : 'border-[#d9dee6] bg-white text-[#6b7385]'
                }`}
              >
                {alertsState?.config.postMarketReport ? 'Active' : 'Paused'}
              </button>
            </div>
            <div>
              <button
                type="button"
                onClick={() => setViewMode('postmarket')}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-[#141a26] bg-white px-3 text-xs font-semibold text-[#141a26] hover:bg-[#141a26] hover:text-white transition-colors"
              >
                <ClipboardCheck className="h-3.5 w-3.5" />
                Open Post-Market 1-Lot Audit
              </button>
            </div>
          </div>
        </div>

        {morningFeedback && (
          <p
            className={`mt-2.5 text-xs font-semibold ${
              morningFeedback.tone === 'ok' ? 'text-[#1b8a4b]' : 'text-[#c93348]'
            }`}
          >
            {morningFeedback.text}
          </p>
        )}
      </div>

      {/* Custom Price Alert Builder & Active Rules */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="border-b border-[#eef1f5] pb-2.5">
          <h2 className="font-display text-xl font-bold text-[#141a26]">Custom Buy / Sell Price Alerts</h2>
          <p className="text-xs text-[#6b7385]">
            Watch any NSE stock or index (NIFTY, BANKNIFTY, RELIANCE, HAL) for an exact breakout buy or sell trigger
          </p>
        </div>

        <form onSubmit={handleAddRule} className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-6">
          <input
            type="text"
            value={symInput}
            onChange={(e) => setSymInput(e.target.value.toUpperCase())}
            placeholder="Symbol (e.g. HAL)"
            className="min-h-[42px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 font-mono text-xs font-semibold uppercase text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
          />

          <select
            value={side}
            onChange={(e) => {
              const s = e.target.value as AlertSide;
              setSide(s);
              setCondition(s === 'BUY' ? 'ABOVE' : 'BELOW');
            }}
            aria-label="Alert side"
            className="min-h-[42px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-xs font-semibold text-[#141a26]"
          >
            <option value="BUY">BUY Alert</option>
            <option value="SELL">SELL Alert</option>
          </select>

          <select
            value={condition}
            onChange={(e) => setCondition(e.target.value as AlertCondition)}
            aria-label="Price condition"
            className="min-h-[42px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-xs font-semibold text-[#141a26]"
          >
            <option value="ABOVE">Crosses Above (≥)</option>
            <option value="BELOW">Drops Below (≤)</option>
          </select>

          <input
            type="number"
            step="0.05"
            min="0.05"
            value={priceInput}
            onChange={(e) => setPriceInput(e.target.value)}
            placeholder="Target ₹ Price"
            className="min-h-[42px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 font-mono text-xs text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
          />

          <input
            type="text"
            value={noteInput}
            onChange={(e) => setNoteInput(e.target.value)}
            placeholder="Note (e.g. Open CE buy)"
            className="min-h-[42px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-xs text-[#141a26] focus:border-[#2563eb] focus:bg-white focus:outline-none"
          />

          <button
            type="submit"
            className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-md bg-[#141a26] px-4 text-xs font-semibold text-white hover:bg-[#263042]"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Alert
          </button>
        </form>

        {formMsg && (
          <p className={`mt-2 text-xs font-semibold ${formMsg.tone === 'ok' ? 'text-[#1b8a4b]' : 'text-[#c93348]'}`}>
            {formMsg.text}
          </p>
        )}

        {/* Active Rules Table */}
        {(alertsState?.rules?.length || 0) > 0 && (
          <div className="mt-4 overflow-x-auto border-t border-[#eef1f5] pt-3">
            <table className="w-full min-w-[540px] border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#e5e9f0] text-left text-[11px] font-semibold text-[#6b7385]">
                  <th className="py-2 pr-2">Symbol</th>
                  <th className="py-2 px-2">Trigger</th>
                  <th className="py-2 px-2 text-right">Live LTP</th>
                  <th className="py-2 px-2">Note</th>
                  <th className="py-2 px-2">Status</th>
                  <th className="py-2 pl-2 text-right">Remove</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#f1f3f7]">
                {alertsState!.rules.map((r) => {
                  const live = liveLtpMap.get(r.sym);
                  return (
                    <tr key={r.id} className="hover:bg-[#f7f9fc]">
                      <td className="py-2.5 pr-2">
                        <button
                          onClick={() => onSelectSymbol(r.sym, '5m')}
                          className="font-bold text-[#141a26] hover:text-[#2563eb]"
                        >
                          {r.sym}
                        </button>
                      </td>
                      <td className="py-2.5 px-2 font-mono tabular-nums">
                        <strong className={r.side === 'BUY' ? 'text-[#1b8a4b]' : 'text-[#c93348]'}>{r.side}</strong>{' '}
                        {r.condition === 'ABOVE' ? '≥' : '≤'} {fmtInr(r.targetPrice)}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-[#141a26]">
                        {live ? fmtInr(live) : '—'}
                      </td>
                      <td className="py-2.5 px-2 text-[#525b6e]">{r.note || '—'}</td>
                      <td className="py-2.5 px-2 font-mono text-[11px]">
                        {r.active ? (
                          <span className="font-semibold text-[#2563eb]">Watching</span>
                        ) : (
                          <span className="font-semibold text-[#1b8a4b]">
                            Triggered {r.triggeredAt ? fmtAgo(r.triggeredAt) : ''}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 pl-2 text-right">
                        <button
                          onClick={() => handleDeleteRule(r.id)}
                          aria-label={`Delete alert for ${r.sym}`}
                          className="inline-flex h-8 w-8 items-center justify-center rounded text-[#6b7385] hover:bg-[#fdecef] hover:text-[#c93348]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Live Triggered Alert Feed */}
      <div className="rounded-lg border border-[#d9dee6] bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] pb-3">
          <div>
            <h2 className="font-display text-xl font-bold text-[#141a26]">Triggered Alert Feed</h2>
            <p className="text-xs text-[#6b7385]">
              {visibleAlerts.length} alerts · Tap any alert to open its live candlestick chart immediately
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex items-center rounded-md border border-[#d9dee6] bg-[#f4f6f9] p-0.5">
              {(['ALL', 'BUY', 'SELL', 'OPTIONS'] as const).map((f) => (
                <button
                  key={f}
                  onClick={() => setFilterSide(f)}
                  className={`min-h-[34px] rounded px-2.5 text-xs font-semibold ${
                    filterSide === f ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>
            {(alertsState?.alerts?.length || 0) > 0 && (
              <button
                onClick={handleClearAlerts}
                className="min-h-[36px] rounded-md border border-[#d9dee6] bg-white px-3 text-xs font-semibold text-[#525b6e] hover:text-[#c93348]"
              >
                Clear
              </button>
            )}
          </div>
        </div>

        {visibleAlerts.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-center">
            <BellRing className="h-6 w-6 text-[#8a93a6]" />
            <p className="mt-2 text-xs font-semibold text-[#141a26]">No alerts triggered yet</p>
            <p className="mt-1 max-w-md text-xs text-[#6b7385]">
              Tap <strong>Scan Market Now</strong> above to check current BUY/SELL movers and Index/Stock Options right now, or set a custom target price. During market hours, the scanner watches automatically every 10 seconds.
            </p>
          </div>
        ) : (
          <div className="mt-2 divide-y divide-[#f1f3f7]">
            {visibleAlerts.map((a) => (
              <button
                key={a.id}
                onClick={() => onSelectSymbol(a.sym, '5m')}
                className="flex w-full flex-wrap items-center justify-between gap-3 py-3 text-left transition-colors hover:bg-[#f4f7fc]"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className={`font-mono font-bold ${a.side === 'BUY' ? 'text-[#1b8a4b]' : 'text-[#c93348]'}`}>
                      {a.side}
                    </span>
                    <span className="font-bold text-[#141a26]">{a.contractLabel || a.sym}</span>
                    {(a.instrumentType === 'INDEX_OPT' || a.instrumentType === 'STOCK_OPT') && (
                      <span className="rounded border border-[#d9dee6] bg-[#f8f9fb] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#141a26]">
                        {a.instrumentType === 'INDEX_OPT' ? 'INDEX OPT' : 'STOCK OPT'}
                      </span>
                    )}
                    {a.lotSize && (
                      <span className="font-mono text-[10.5px] text-[#525b6e]">· 1 Lot = {a.lotSize}</span>
                    )}
                    <span className="text-[#6b7385]">· {a.sector}</span>
                    <span className="text-[#6b7385]">· {fmtAgo(a.time)}</span>
                    {a.telegramSent && <span className="text-[#2563eb] font-medium">· Sent to Telegram</span>}
                  </div>
                  <div className="mt-1 text-xs font-semibold text-[#141a26]">{a.title}</div>
                  <div className="mt-0.5 text-[11px] text-[#6b7385]">{a.detail}</div>
                </div>

                <div className="text-right font-mono tabular-nums">
                  <div className="text-xs font-bold text-[#141a26]">{fmtInr(a.ltp)}</div>
                  <div className={`text-xs font-bold ${moveTone(a.pct)}`}>{fmtPct(a.pct)}</div>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
        </>
      )}
    </div>
  );
}
