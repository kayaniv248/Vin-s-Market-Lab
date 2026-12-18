export type DefaultTabId = 'smart' | 'pulse' | 'sector' | 'options' | 'lab' | 'alerts';
export type StrikeWindowPref = 10 | 15 | 999;

export interface ClientAppPrefs {
  capital: number;
  riskPct: number;
  defaultTab: DefaultTabId;
  defaultStrikeWindow: StrikeWindowPref;
}

const RISK_STORAGE_KEY = 'marketlab_risk_prefs_v1';
const UI_STORAGE_KEY = 'marketlab_ui_prefs_v1';

const VALID_DEFAULT_TABS: readonly DefaultTabId[] = [
  'smart',
  'pulse',
  'sector',
  'options',
  'lab',
  'alerts',
];

const VALID_STRIKE_WINDOWS: readonly StrikeWindowPref[] = [10, 15, 999];

export function getClientPrefs(): ClientAppPrefs {
  let capital = 100000;
  let riskPct = 1;
  let defaultTab: DefaultTabId = 'smart';
  let defaultStrikeWindow: StrikeWindowPref = 10;

  if (typeof window === 'undefined') {
    return { capital, riskPct, defaultTab, defaultStrikeWindow };
  }

  try {
    const rawRisk = window.localStorage.getItem(RISK_STORAGE_KEY);
    if (rawRisk) {
      const parsed = JSON.parse(rawRisk);
      const cap = Number(parsed?.capital);
      const rsk = Number(parsed?.riskPct);
      if (Number.isFinite(cap) && cap >= 1000) capital = cap;
      if (Number.isFinite(rsk) && rsk > 0 && rsk <= 25) riskPct = rsk;
    }
  } catch {
    // ignore storage read errors
  }

  try {
    const rawUi = window.localStorage.getItem(UI_STORAGE_KEY);
    if (rawUi) {
      const parsed = JSON.parse(rawUi);
      if (VALID_DEFAULT_TABS.includes(parsed?.defaultTab)) {
        defaultTab = parsed.defaultTab;
      }
      const win = Number(parsed?.defaultStrikeWindow) as StrikeWindowPref;
      if (VALID_STRIKE_WINDOWS.includes(win)) {
        defaultStrikeWindow = win;
      }
    }
  } catch {
    // ignore storage read errors
  }

  return { capital, riskPct, defaultTab, defaultStrikeWindow };
}

export function saveClientPrefs(patch: Partial<ClientAppPrefs>): ClientAppPrefs {
  const current = getClientPrefs();
  const next: ClientAppPrefs = {
    capital:
      patch.capital !== undefined && Number.isFinite(patch.capital) && patch.capital >= 1000
        ? Math.round(patch.capital)
        : current.capital,
    riskPct:
      patch.riskPct !== undefined && Number.isFinite(patch.riskPct) && patch.riskPct > 0 && patch.riskPct <= 25
        ? Math.round(patch.riskPct * 100) / 100
        : current.riskPct,
    defaultTab:
      patch.defaultTab && VALID_DEFAULT_TABS.includes(patch.defaultTab)
        ? patch.defaultTab
        : current.defaultTab,
    defaultStrikeWindow:
      patch.defaultStrikeWindow && VALID_STRIKE_WINDOWS.includes(patch.defaultStrikeWindow)
        ? patch.defaultStrikeWindow
        : current.defaultStrikeWindow,
  };

  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(
        RISK_STORAGE_KEY,
        JSON.stringify({ capital: next.capital, riskPct: next.riskPct })
      );
      window.localStorage.setItem(
        UI_STORAGE_KEY,
        JSON.stringify({
          defaultTab: next.defaultTab,
          defaultStrikeWindow: next.defaultStrikeWindow,
        })
      );
    } catch {
      // ignore storage quota errors
    }
  }

  return next;
}
