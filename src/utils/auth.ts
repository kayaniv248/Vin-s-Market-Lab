import type { AuthStatusResponse } from '../types/market';

// Session Bearer token kept strictly in JS memory (never persisted to localStorage or sessionStorage)
let sessionToken: string | null = null;
let cachedStatus: AuthStatusResponse | null = null;

type Listener = (event: {
  token: string | null;
  status: AuthStatusResponse | null;
  promptOpen?: boolean;
  promptReason?: string;
}) => void;

const listeners = new Set<Listener>();

function emit(extra?: { promptOpen?: boolean; promptReason?: string }) {
  for (const fn of listeners) {
    fn({ token: sessionToken, status: cachedStatus, ...extra });
  }
}

export function subscribeAuth(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function getAuthToken(): string | null {
  return sessionToken;
}

export function getCachedAuthStatus(): AuthStatusResponse | null {
  return cachedStatus;
}

export function setAuthSession(token: string | null, status?: AuthStatusResponse | null) {
  sessionToken = token;
  if (status !== undefined) cachedStatus = status;
  emit({ promptOpen: false });
}

export function clearAuthSession(status?: AuthStatusResponse | null) {
  sessionToken = null;
  if (status) {
    cachedStatus = {
      ...status,
      authenticated: false,
      sessionAuthenticated: false,
      settingsAuthenticated: false,
    };
  } else if (cachedStatus) {
    cachedStatus = {
      ...cachedStatus,
      authenticated: false,
      sessionAuthenticated: false,
      settingsAuthenticated: false,
    };
  }
  emit();
}

export function openAuthPrompt(reason?: string) {
  emit({ promptOpen: true, promptReason: reason });
}

export async function fetchAuthStatus(): Promise<AuthStatusResponse> {
  const headers: HeadersInit = {};
  if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
  const res = await fetch('/api/auth/status', { headers });
  const data = (await res.json()) as AuthStatusResponse;
  cachedStatus = data;
  if (!data.sessionAuthenticated && !data.authenticated && sessionToken) {
    sessionToken = null;
  }
  emit();
  return data;
}

export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers || undefined);
  if (sessionToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${sessionToken}`);
  }
  const res = await fetch(input, { ...init, headers });
  if (res.status === 401 && !input.startsWith('/api/auth/')) {
    const cloned = res.clone();
    const body = await cloned.json().catch(() => null);
    if (body?.authRequired) {
      const requiredScope = body.requiredScope === 'session' ? 'session' : 'settings';
      if (requiredScope === 'session') {
        sessionToken = null;
      }
      if (cachedStatus) {
        cachedStatus = {
          ...cachedStatus,
          authenticated: false,
          settingsAuthenticated: false,
          sessionAuthenticated: requiredScope === 'session' ? false : cachedStatus.sessionAuthenticated,
          needsSetup: typeof body.needsSetup === 'boolean' ? body.needsSetup : cachedStatus.needsSetup,
          fullLock: typeof body.fullLock === 'boolean' ? body.fullLock : cachedStatus.fullLock,
        };
      }
      emit({
        promptOpen: true,
        promptReason: typeof body.error === 'string' ? body.error : 'Settings lock active. Unlock required.',
      });
    }
  }
  return res;
}
