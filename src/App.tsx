import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, Bell, Globe, Layers, LayoutGrid, Lock, RefreshCw, Search, Settings, TrendingUp, Unlock, X } from 'lucide-react';
import type {
  AlertsStateResponse,
  AuthStatusResponse,
  SettingsStateResponse,
  SmartMoneySnapshot,
  TriggeredAlert,
} from './types/market';
import { SmartMoneyView } from './components/SmartMoneyView';
import { MarketPulseView } from './components/MarketPulseView';
import { SectorMapView } from './components/SectorMapView';
import { OptionChainView } from './components/OptionChainView';
import { SwingLabView } from './components/SwingLabView';
import { AlertsView } from './components/AlertsView';
import { SettingsView, type SettingsTab } from './components/SettingsView';
import { StockDetailModal } from './components/StockDetailModal';
import { PWAInstallButton } from './components/PWAInstallButton';
import { OfflineIndicator } from './components/OfflineIndicator';
import { AuthFormCard, AuthModal, FullAppLockScreen } from './components/AuthGate';
import {
  authFetch,
  clearAuthSession,
  fetchAuthStatus,
  openAuthPrompt,
  subscribeAuth,
} from './utils/auth';
import { fmtInr, fmtPct, moveTone } from './utils/format';
import { getClientPrefs } from './utils/prefs';
import { playAlertChime } from './utils/sound';

type Tab = 'smart' | 'pulse' | 'sector' | 'options' | 'lab' | 'alerts' | 'settings';

interface SearchResult {
  type: 'sector' | 'stock' | 'index';
  sym?: string;
  name: string;
  sector?: string;
  pct?: number | null;
}

const VALID_TABS: readonly Tab[] = ['smart', 'pulse', 'sector', 'options', 'lab', 'alerts', 'settings'];

function getInitialTab(): Tab {
  if (typeof window === 'undefined') return 'smart';
  const param = new URLSearchParams(window.location.search).get('tab');
  if (param && (VALID_TABS as readonly string[]).includes(param)) return param as Tab;
  return getClientPrefs().defaultTab;
}

export default function App() {
  const [tab, setTab] = useState<Tab>(getInitialTab);
  const [settingsSection, setSettingsSection] = useState<SettingsTab>('broker');
  const [smData, setSmData] = useState<SmartMoneySnapshot | null>(null);
  const [smLoading, setSmLoading] = useState(true);
  const [smError, setSmError] = useState<string | null>(null);

  // Stock/Index detail modal
  const [modal, setModal] = useState<{
    sym: string;
    tf?: string;
    strat?: string;
    exit?: string;
  } | null>(null);

  // Search overlay
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);

  // Alerts & in-app toast state
  const [alertsState, setAlertsState] = useState<AlertsStateResponse | null>(null);
  const [refreshSec, setRefreshSec] = useState<number>(5);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('vins_alert_sound');
      return saved === null ? true : saved === 'true';
    } catch {
      return true;
    }
  });
  const [toasts, setToasts] = useState<TriggeredAlert[]>([]);
  const seenAlertIdsRef = useRef<Set<string>>(new Set());
  const alertsBootedRef = useRef(false);

  // App protection / session state (in-memory Bearer token managed by utils/auth)
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [authBooted, setAuthBooted] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authPrompt, setAuthPrompt] = useState<{ open: boolean; reason?: string }>({ open: false });

  // Pause background polling when tab/app is hidden to save mobile data and server CPU
  const [isPageVisible, setIsPageVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : !document.hidden
  );

  useEffect(() => {
    const onVisibility = () => setIsPageVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const refreshAuthStatus = useCallback(() => {
    setAuthError(null);
    fetchAuthStatus()
      .then((st) => {
        setAuthStatus(st);
        setAuthBooted(true);
      })
      .catch(() => {
        setAuthError('Could not verify security status. Please retry.');
        setAuthBooted(true);
      });
  }, []);

  useEffect(() => {
    const unsub = subscribeAuth((ev) => {
      if (ev.status) setAuthStatus(ev.status);
      if (typeof ev.promptOpen === 'boolean') {
        setAuthPrompt({ open: ev.promptOpen, reason: ev.promptReason });
      }
    });
    refreshAuthStatus();
    return unsub;
  }, [refreshAuthStatus]);

  const dataBlockedByLock = Boolean(authStatus?.fullLock && !authStatus.sessionAuthenticated);

  const toggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem('vins_alert_sound', String(next));
      } catch {
        // ignore storage errors
      }
      if (next) playAlertChime('BUY');
      return next;
    });
  }, []);

  const loadSmartMoney = useCallback(() => {
    if (dataBlockedByLock) return;
    setSmLoading(true);
    setSmError(null);
    authFetch('/api/sm/live')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: SmartMoneySnapshot) => {
        setSmData(d);
        setSmLoading(false);
      })
      .catch((err) => {
        setSmError(err.message);
        setSmLoading(false);
      });
  }, [dataBlockedByLock]);

  const loadAlerts = useCallback(() => {
    if (dataBlockedByLock) return;
    authFetch('/api/alerts')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: AlertsStateResponse | null) => {
        if (!d) return;
        setAlertsState(d);
        const incoming: TriggeredAlert[] = [];
        for (const a of d.alerts) {
          if (!seenAlertIdsRef.current.has(a.id)) {
            seenAlertIdsRef.current.add(a.id);
            if (alertsBootedRef.current) incoming.push(a);
          }
        }
        alertsBootedRef.current = true;

        if (incoming.length > 0) {
          if (soundEnabled) playAlertChime(incoming[0].side);
          setToasts((prev) => [...incoming.slice(0, 3), ...prev].slice(0, 3));

          if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
            const top = incoming[0];
            try {
              new Notification(`${top.side} ALERT · ${top.sym}`, {
                body: `${fmtInr(top.ltp)} (${fmtPct(top.pct)}) — ${top.title}`,
              });
            } catch {
              // ignore restricted notification environments
            }
          }
        }
      })
      .catch(() => {});
  }, [soundEnabled, dataBlockedByLock]);

  const handleLockSession = useCallback(async () => {
    try {
      const res = await authFetch('/api/auth/logout', { method: 'POST' });
      const json = await res.json().catch(() => null);
      clearAuthSession(json?.status || null);
      if (json?.status) setAuthStatus(json.status);
    } catch {
      clearAuthSession();
    }
  }, []);

  useEffect(() => {
    if (!authBooted || dataBlockedByLock || !isPageVisible) return;
    loadSmartMoney();
  }, [authBooted, dataBlockedByLock, isPageVisible, loadSmartMoney]);

  useEffect(() => {
    if (!authBooted || dataBlockedByLock || !isPageVisible) return;
    loadAlerts();
    const id = window.setInterval(loadAlerts, 8000);
    return () => window.clearInterval(id);
  }, [authBooted, dataBlockedByLock, isPageVisible, loadAlerts]);

  useEffect(() => {
    if (!authBooted || dataBlockedByLock || !isPageVisible) return;
    const isSmartTabActive = tab === 'smart' || tab === 'alerts';
    const baseMs = smData?.source && smData.source !== 'yahoo' ? refreshSec * 1000 : 15000;
    const ms = isSmartTabActive ? baseMs : 30000;
    const id = window.setInterval(loadSmartMoney, ms);
    return () => window.clearInterval(id);
  }, [authBooted, dataBlockedByLock, isPageVisible, tab, loadSmartMoney, smData?.source, refreshSec]);

  useEffect(() => {
    if (!searchOpen || dataBlockedByLock) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchResults([]);
      return;
    }
    const t = window.setTimeout(() => {
      setSearching(true);
      authFetch(`/api/search?q=${encodeURIComponent(trimmed)}`)
        .then((r) => (r.ok ? r.json() : { results: [] }))
        .then((d) => {
          setSearchResults(d.results || []);
          setSearching(false);
        })
        .catch(() => setSearching(false));
    }, 180);
    return () => window.clearTimeout(t);
  }, [query, searchOpen, dataBlockedByLock]);

  // Desktop keyboard shortcuts: Ctrl+K / Cmd+K opens Search, Esc closes Search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      } else if (e.key === 'Escape' && searchOpen) {
        setSearchOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [searchOpen]);

  const openSymbol = (sym: string, tf = '1d', strat?: string, exit?: string) => {
    setSearchOpen(false);
    setModal({ sym, tf, strat, exit });
  };

  if (!authBooted) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#edf0f3] p-6">
        <div className="text-center">
          <div className="font-display text-2xl font-bold tracking-tight text-[#141a26]">
            Vin&apos;s <span className="text-[#1b8a4b]">Market</span>
          </div>
          <p className="mt-2 text-xs text-[#6b7385]">Checking security status…</p>
        </div>
      </div>
    );
  }

  if (!authStatus && authError) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#edf0f3] p-6">
        <div className="w-full max-w-sm rounded-xl border border-[#d9dee6] bg-white p-6 text-center shadow-sm">
          <div className="font-display text-2xl font-bold tracking-tight text-[#141a26]">
            Vin&apos;s <span className="text-[#1b8a4b]">Market</span>
          </div>
          <p className="mt-2 text-xs text-[#6b7385]">{authError}</p>
          <button
            type="button"
            onClick={refreshAuthStatus}
            className="mt-4 min-h-[40px] w-full rounded-md bg-[#141a26] px-4 text-xs font-semibold text-white hover:bg-[#263042]"
          >
            Retry Security Check
          </button>
        </div>
      </div>
    );
  }

  if (dataBlockedByLock) {
    return (
      <FullAppLockScreen
        status={authStatus}
        onRefresh={refreshAuthStatus}
        onSuccess={(next) => {
          setAuthStatus(next);
          setAuthPrompt({ open: false });
        }}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[#edf0f3] pb-16 text-[#141a26] lg:pb-0">
      {/* Clean 3-Zone Top Bar */}
      <header className="sticky top-0 z-30 border-b border-[#d9dee6] bg-white">
        <div className="mx-auto flex h-12 max-w-[1400px] items-center justify-between gap-4 px-3 sm:gap-8 sm:px-6 lg:h-14">
          {/* Zone 1: Logo + Wordmark */}
          <button
            onClick={() => setTab('smart')}
            className="inline-flex items-center gap-2 font-display text-xl font-bold tracking-tight text-[#141a26] whitespace-nowrap shrink-0 sm:text-2xl"
          >
            <img
              src="/assets/aistudio/file_0000000024dc921287a1e1191a0b0a69_9ba11f35.png"
              alt="Vin's Market"
              className="h-8 w-8 rounded-lg object-cover shrink-0 shadow-xs"
            />
            <span>
              Vin&apos;s <span className="text-[#1b8a4b]">Market</span>
            </span>
          </button>

          {/* Zone 2: Desktop Single-Line Navigation Links (mobile/tablet uses bottom bar below) */}
          <nav className="hidden lg:flex items-center gap-5" aria-label="Primary">
            {([
              ['smart', 'Smart Money'],
              ['pulse', 'Pulse'],
              ['sector', 'Sector Map'],
              ['options', 'Options'],
              ['lab', 'Swing Lab'],
              ['alerts', alertsState?.alerts?.length ? `Alerts (${alertsState.alerts.length})` : 'Alerts'],
              ['settings', 'Settings'],
            ] as const).map(([id, label]) => {
              const active = tab === id;
              return (
                <button
                  key={id}
                  onClick={() => setTab(id)}
                  className={`relative py-4 text-sm font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    active ? 'text-[#141a26]' : 'text-[#6b7385] hover:text-[#141a26]'
                  }`}
                >
                  {label}
                  {active && <span className="absolute inset-x-0 bottom-0 h-0.5 bg-[#141a26]" />}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Admin Lock/Unlock + Install App + Search NSE */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                if (authStatus?.authenticated) {
                  void handleLockSession();
                } else {
                  openAuthPrompt(
                    authStatus?.needsSetup
                      ? 'Create an admin password to protect Settings and Telegram controls.'
                      : 'Unlock admin controls for Settings, Broker & Telegram.'
                  );
                }
              }}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 lg:min-h-[38px] ${
                authStatus?.authenticated
                  ? 'border-[#b7e2c8] bg-[#ebf7f0] text-[#145d34] hover:border-[#1b8a4b]'
                  : 'border-[#d9dee6] bg-white text-[#525b6e] hover:border-[#141a26] hover:text-[#141a26]'
              }`}
              title={authStatus?.authenticated ? 'Lock admin session' : 'Unlock admin controls'}
              aria-label={authStatus?.authenticated ? 'Lock admin session' : 'Unlock admin controls'}
            >
              {authStatus?.authenticated ? (
                <Unlock className="h-3.5 w-3.5" />
              ) : (
                <Lock className="h-3.5 w-3.5" />
              )}
              <span className="hidden sm:inline">
                {authStatus?.authenticated ? 'Unlocked' : authStatus?.needsSetup ? 'Protect' : 'Unlock'}
              </span>
            </button>
            <PWAInstallButton />
            <button
              onClick={() => setSearchOpen(true)}
              className="inline-flex min-h-[36px] items-center gap-2 rounded-md bg-[#141a26] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#263042] whitespace-nowrap shrink-0 lg:min-h-[38px]"
              title="Search NSE stocks (Ctrl+K)"
            >
              <Search className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Search NSE</span>
            </button>
          </div>
        </div>
      </header>

      {/* Live Floating Alert Toasts */}
      {toasts.length > 0 && (
        <div className="fixed right-3 top-16 z-40 flex w-[calc(100vw-24px)] max-w-sm flex-col gap-2">
          {toasts.map((t) => (
            <div
              key={t.id}
              className="flex items-start justify-between gap-2 rounded-lg border border-[#d9dee6] bg-white p-3 shadow-lg"
            >
              <button
                onClick={() => {
                  setToasts((prev) => prev.filter((x) => x.id !== t.id));
                  openSymbol(t.sym, '5m');
                }}
                className="min-w-0 flex-1 text-left"
              >
                <div className="flex items-center gap-2 text-xs">
                  <strong className={t.side === 'BUY' ? 'text-[#1b8a4b]' : 'text-[#c93348]'}>{t.side} ALERT</strong>
                  <strong className="text-[#141a26]">{t.sym}</strong>
                  <span className="font-mono text-[#141a26] tabular-nums">{fmtInr(t.ltp)}</span>
                  <span className={`font-mono font-bold tabular-nums ${moveTone(t.pct)}`}>{fmtPct(t.pct)}</span>
                </div>
                <p className="mt-0.5 truncate text-[11px] text-[#525b6e]">{t.title}</p>
              </button>
              <button
                onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
                aria-label="Dismiss alert"
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-[#6b7385] hover:bg-[#f1f3f7]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Main Content Container */}
      <main className="mx-auto max-w-[1400px] px-3 py-5 sm:px-6">
        {tab === 'smart' && (
          <SmartMoneyView
            data={smData}
            loading={smLoading}
            error={smError}
            onSelectSymbol={openSymbol}
            onRefresh={loadSmartMoney}
          />
        )}

        {tab === 'pulse' && (
          <MarketPulseView onOpenOptions={() => setTab('options')} onSelectSymbol={openSymbol} />
        )}

        {tab === 'sector' && <SectorMapView onSelectSymbol={openSymbol} />}

        {tab === 'options' && <OptionChainView onSelectSymbol={openSymbol} />}

        {tab === 'lab' && <SwingLabView onSelectSymbol={openSymbol} />}

        {tab === 'alerts' && (
          <AlertsView
            alertsState={alertsState}
            smData={smData}
            soundEnabled={soundEnabled}
            onStateChange={(next) => {
              next.alerts.forEach((a) => seenAlertIdsRef.current.add(a.id));
              setAlertsState(next);
            }}
            onSelectSymbol={openSymbol}
          />
        )}

        {tab === 'settings' &&
          (authStatus?.authenticated ? (
            <SettingsView
              initialSection={settingsSection}
              onSectionChange={setSettingsSection}
              soundEnabled={soundEnabled}
              onToggleSound={toggleSound}
              authStatus={authStatus}
              onAuthStatusChange={setAuthStatus}
              onLockNow={handleLockSession}
              onSettingsApplied={(nextSettings: SettingsStateResponse) => {
                setRefreshSec(nextSettings.config.quoteRefreshSec);
                loadSmartMoney();
                loadAlerts();
              }}
              onAlertsStateChange={(next) => {
                next.alerts.forEach((a) => seenAlertIdsRef.current.add(a.id));
                setAlertsState(next);
              }}
            />
          ) : (
            <div className="flex min-h-[55vh] items-center justify-center py-6">
              <AuthFormCard
                status={authStatus}
                title={authStatus?.needsSetup ? 'Protect Settings & Telegram' : 'Unlock Settings & Telegram'}
                onSuccess={(next) => {
                  setAuthStatus(next);
                  loadSmartMoney();
                  loadAlerts();
                }}
              />
            </div>
          ))}
      </main>

      {/* Quiet Educational Disclaimer Footer */}
      <footer className="mx-auto mt-6 max-w-[1400px] border-t border-[#d9dee6] px-3 py-5 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3 text-[11px] text-[#6b7385]">
          <p className="max-w-3xl leading-relaxed">
            Educational software, not investment advice. Patterns, Smart Money zones, swing backtests, and company notes are generated by fixed rules from public market data and may be delayed. Past backtest results do not guarantee future returns.
          </p>
          <button
            onClick={loadSmartMoney}
            className="inline-flex min-h-[34px] items-center gap-1.5 font-medium text-[#525b6e] hover:text-[#141a26] whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${smLoading ? 'animate-spin' : ''}`} />
            Refresh quotes
          </button>
        </div>
      </footer>

      {/* Universal NSE Search Modal */}
      {searchOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-[#0f172a]/50 p-3 pt-16 sm:p-6 sm:pt-20"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSearchOpen(false);
          }}
        >
          <div className="w-full max-w-lg rounded-xl border border-[#d9dee6] bg-white shadow-2xl">
            <div className="flex items-center gap-2 border-b border-[#eef1f5] px-4 py-3">
              <Search className="h-4 w-4 text-[#6b7385]" />
              <input
                type="text"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search any Nifty 500 stock, index, or sector (e.g. RELIANCE, HAL, IT)…"
                className="flex-1 bg-transparent text-sm text-[#141a26] placeholder-[#8a93a6] focus:outline-none"
              />
              <button
                onClick={() => setSearchOpen(false)}
                aria-label="Close search"
                className="inline-flex h-8 w-8 items-center justify-center rounded hover:bg-[#f1f3f7]"
              >
                <X className="h-4 w-4 text-[#525b6e]" />
              </button>
            </div>

            <div className="max-h-80 overflow-y-auto p-2">
              {!query.trim() && (
                <div className="p-3">
                  <p className="text-[11px] font-semibold text-[#6b7385]">Quick access</p>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {['NIFTY', 'BANKNIFTY', 'RELIANCE', 'TCS', 'HDFCBANK', 'SBIN', 'HAL', 'TRENT', 'BSE'].map((s) => (
                      <button
                        key={s}
                        onClick={() => openSymbol(s, s === 'NIFTY' || s === 'BANKNIFTY' ? '5m' : '1d')}
                        className="min-h-[36px] rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-xs font-mono font-semibold text-[#141a26] hover:border-[#2563eb]"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {searching && <p className="p-3 text-xs text-[#6b7385]">Searching Nifty 500…</p>}

              {!searching && query.trim() && searchResults.length === 0 && (
                <p className="p-3 text-xs text-[#6b7385]">No matching NSE stocks or sectors found.</p>
              )}

              {searchResults.map((item, idx) => (
                <button
                  key={`${item.type}-${item.sym || item.name}-${idx}`}
                  onClick={() => {
                    if (item.type === 'sector') {
                      setSearchOpen(false);
                      setTab('sector');
                    } else if (item.sym) {
                      openSymbol(item.sym, item.type === 'index' ? '5m' : '1d');
                    }
                  }}
                  className="flex w-full min-h-[44px] items-center justify-between rounded-md px-3 py-2 text-left hover:bg-[#f4f7fc]"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold text-[#141a26]">{item.sym || item.name}</span>
                      <span className="text-[10.5px] text-[#6b7385] uppercase">{item.type}</span>
                    </div>
                    <div className="truncate text-[11px] text-[#6b7385]">
                      {item.name}
                      {item.sector ? ` · ${item.sector}` : ''}
                    </div>
                  </div>
                  {item.pct !== undefined && item.pct !== null && (
                    <span className={`font-mono text-xs font-bold tabular-nums ${moveTone(item.pct)}`}>
                      {fmtPct(item.pct)}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Android / Mobile & Tablet Bottom Navigation Bar */}
      <nav
        aria-label="Mobile navigation"
        className="fixed inset-x-0 bottom-0 z-30 border-t border-[#d9dee6] bg-white pb-[env(safe-area-inset-bottom)] lg:hidden"
      >
        <div className="grid grid-cols-7">
          {([
            ['smart', 'Smart', Activity],
            ['pulse', 'Pulse', Globe],
            ['sector', 'Sectors', LayoutGrid],
            ['options', 'Options', Layers],
            ['lab', 'Swing', TrendingUp],
            ['alerts', 'Alerts', Bell],
            ['settings', 'Settings', Settings],
          ] as const).map(([id, label, Icon]) => {
            const active = tab === id;
            const alertCount = id === 'alerts' ? alertsState?.alerts?.length || 0 : 0;
            return (
              <button
                key={id}
                onClick={() => setTab(id)}
                className={`relative flex min-h-[50px] flex-col items-center justify-center gap-0.5 px-0.5 text-[10px] font-semibold tracking-tight transition-colors ${
                  active ? 'text-[#141a26]' : 'text-[#6b7385]'
                }`}
              >
                {active && <span className="absolute inset-x-2.5 top-0 h-0.5 bg-[#1b8a4b]" />}
                <span className="relative flex items-center justify-center">
                  <Icon className={`h-[18px] w-[18px] ${active ? 'text-[#1b8a4b]' : 'text-[#6b7385]'}`} />
                  {alertCount > 0 && (
                    <span className="ml-0.5 font-mono text-[9px] font-bold text-[#c93348] tabular-nums">
                      {alertCount > 9 ? '9+' : alertCount}
                    </span>
                  )}
                </span>
                <span className="truncate max-w-full">{label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Offline Connectivity Notice */}
      <OfflineIndicator />

      {/* Admin Unlock Modal for protected actions */}
      <AuthModal
        open={authPrompt.open}
        status={authStatus}
        reason={authPrompt.reason}
        onSuccess={(next) => {
          setAuthStatus(next);
          setAuthPrompt({ open: false });
          loadSmartMoney();
          loadAlerts();
        }}
        onClose={() => setAuthPrompt({ open: false })}
      />

      {/* Stock / Index Chart + SMC + Research Modal */}
      {modal && (
        <StockDetailModal
          sym={modal.sym}
          initialTf={modal.tf}
          initialStrat={modal.strat}
          initialExit={modal.exit}
          onClose={() => setModal(null)}
          onSelectSymbol={(s, t) => openSymbol(s, t)}
        />
      )}
    </div>
  );
}
