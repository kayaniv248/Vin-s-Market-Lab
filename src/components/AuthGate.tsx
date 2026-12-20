import { useEffect, useState, type FormEvent } from 'react';
import { Eye, EyeOff, KeyRound, Lock, RefreshCw, Send, ShieldCheck, X } from 'lucide-react';
import type { AuthLockScope, AuthStatusResponse } from '../types/market';
import { setAuthSession } from '../utils/auth';

interface AuthFormCardProps {
  status: AuthStatusResponse | null;
  scope?: AuthLockScope;
  reason?: string | null;
  onSuccess: (nextStatus: AuthStatusResponse) => void;
  onCancel?: () => void;
  title?: string;
}

function fmtCountdown(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

export function AuthFormCard({ status, scope = 'settings', reason, onSuccess, onCancel, title }: AuthFormCardProps) {
  const otpAvailable = Boolean(status?.otpAvailable);
  const needsSetup = Boolean(status?.needsSetup) && scope === 'settings';
  const minLen = status?.minPasswordLength || 8;

  const [mode, setMode] = useState<'otp' | 'password'>(() => (otpAvailable ? 'otp' : 'password'));

  // Sync default mode when status finishes loading and OTP becomes available
  useEffect(() => {
    if (otpAvailable) setMode('otp');
  }, [otpAvailable]);

  // Password form state
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);

  // Telegram OTP state
  const [otpCode, setOtpCode] = useState('');
  const [otpSent, setOtpSent] = useState(() => Boolean((status?.otpPendingExpiresInSec || 0) > 0));
  const [otpMaskedTarget, setOtpMaskedTarget] = useState<string | null>(status?.otpMaskedTarget || null);
  const [cooldownSec, setCooldownSec] = useState<number>(status?.otpCooldownSec || 0);
  const [expiresInSec, setExpiresInSec] = useState<number>(status?.otpPendingExpiresInSec || 0);
  const [sendingOtp, setSendingOtp] = useState(false);
  const [otpNotice, setOtpNotice] = useState<string | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (status?.otpMaskedTarget) setOtpMaskedTarget(status.otpMaskedTarget);
    if ((status?.otpPendingExpiresInSec || 0) > 0) {
      setOtpSent(true);
      setExpiresInSec((prev) => (prev > 0 ? prev : status?.otpPendingExpiresInSec || 0));
    }
    if ((status?.otpCooldownSec || 0) > 0) {
      setCooldownSec((prev) => (prev > 0 ? prev : status?.otpCooldownSec || 0));
    }
  }, [status?.otpMaskedTarget, status?.otpPendingExpiresInSec, status?.otpCooldownSec]);

  useEffect(() => {
    if (cooldownSec <= 0 && expiresInSec <= 0) return;
    const id = window.setInterval(() => {
      setCooldownSec((c) => (c > 0 ? c - 1 : 0));
      setExpiresInSec((e) => (e > 0 ? e - 1 : 0));
    }, 1000);
    return () => window.clearInterval(id);
  }, [cooldownSec, expiresInSec]);

  const handleRequestOtp = async () => {
    setError(null);
    setOtpNotice(null);
    setSendingOtp(true);
    try {
      const res = await fetch('/api/auth/otp/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const retryHdr = Number(res.headers.get('Retry-After') || 0);
        if (retryHdr > 0 && res.status === 429) setCooldownSec(retryHdr);
        setError(json?.error || 'Could not send OTP to your primary Telegram chat.');
        return;
      }
      setOtpSent(true);
      setOtpMaskedTarget(json.maskedChatId || otpMaskedTarget);
      setCooldownSec(Number(json.cooldownSec) || 45);
      setExpiresInSec(Number(json.expiresInSec) || 300);
      setOtpCode('');
      setOtpNotice(`6-digit OTP sent to your primary Telegram ID (${json.maskedChatId || 'primary'}).`);
    } catch {
      setError('Could not reach the server. Please try again.');
    } finally {
      setSendingOtp(false);
    }
  };

  const handleVerifyOtp = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const clean = otpCode.replace(/\D+/g, '').slice(0, 6);
    if (clean.length !== 6) {
      setError('Enter the 6-digit OTP sent to your primary Telegram chat.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/otp/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: clean }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.token) {
        setError(json?.error || 'Invalid OTP code. Please try again.');
        return;
      }
      const nextStatus: AuthStatusResponse = json.status || {
        configured: Boolean(status?.configured),
        needsSetup: Boolean(status?.needsSetup),
        source: status?.source || 'unconfigured',
        authenticated: true,
        sessionAuthenticated: true,
        settingsAuthenticated: true,
        sessionLockSource: status?.sessionLockSource || 'unconfigured',
        settingsLockSource: status?.settingsLockSource || 'unconfigured',
        hasDedicatedSessionPassword: Boolean(status?.hasDedicatedSessionPassword),
        hasDedicatedSettingsPassword: Boolean(status?.hasDedicatedSettingsPassword),
        fullLock: Boolean(status?.fullLock),
        lockedUntilMs: null,
        minPasswordLength: minLen,
        otpAvailable: true,
        otpMaskedTarget,
        otpCooldownSec: 0,
        otpPendingExpiresInSec: 0,
      };
      setOtpCode('');
      setOtpSent(false);
      setOtpNotice(null);
      setAuthSession(json.token, nextStatus);
      onSuccess(nextStatus);
    } catch {
      setError('Could not reach the server. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (needsSetup) {
      if (password.length < minLen) {
        setError(`Choose a password of at least ${minLen} characters.`);
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
    } else if (!password) {
      setError('Enter your admin password.');
      return;
    }

    setSubmitting(true);
    try {
      const endpoint = needsSetup ? '/api/auth/setup' : '/api/auth/login';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(needsSetup ? { password } : { password, scope }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.token) {
        setError(json?.error || 'Verification failed. Please try again.');
        return;
      }
      const isSettings = json.scope !== 'session';
      const nextStatus: AuthStatusResponse = json.status || {
        configured: true,
        needsSetup: false,
        source: status?.source === 'env' ? 'env' : 'claimed',
        authenticated: isSettings,
        sessionAuthenticated: true,
        settingsAuthenticated: isSettings,
        sessionLockSource: status?.sessionLockSource || 'unconfigured',
        settingsLockSource: status?.settingsLockSource || 'unconfigured',
        hasDedicatedSessionPassword: Boolean(status?.hasDedicatedSessionPassword),
        hasDedicatedSettingsPassword: Boolean(status?.hasDedicatedSettingsPassword),
        fullLock: Boolean(status?.fullLock),
        lockedUntilMs: null,
        minPasswordLength: minLen,
        otpAvailable,
        otpMaskedTarget,
        otpCooldownSec: cooldownSec,
        otpPendingExpiresInSec: expiresInSec,
      };
      setPassword('');
      setConfirmPassword('');
      setAuthSession(json.token, nextStatus);
      onSuccess(nextStatus);
    } catch {
      setError('Could not reach the server. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="w-full max-w-md rounded-xl border border-[#d9dee6] bg-white p-6 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#141a26] text-[#7fe3a8]">
            {mode === 'otp' ? (
              <Send className="h-5 w-5" />
            ) : needsSetup ? (
              <ShieldCheck className="h-5 w-5" />
            ) : (
              <Lock className="h-5 w-5" />
            )}
          </div>
          <div>
            <h2 className="font-display text-xl font-bold leading-tight text-[#141a26]">
              {title ||
                (mode === 'otp'
                  ? 'Authorize via Telegram OTP'
                  : needsSetup
                    ? 'Set Settings Lock Password'
                    : scope === 'session'
                      ? 'Session Locked'
                      : 'Settings Lock Required')}
            </h2>
            <p className="text-xs text-[#6b7385]">
              {mode === 'otp'
                ? otpAvailable
                  ? `One-time code sent strictly to Primary ID ${otpMaskedTarget || ''}`.trim()
                  : 'Single-use code verification on your primary Telegram chat'
                : needsSetup
                  ? 'First-time protection setup for Settings & Telegram'
                  : scope === 'session'
                    ? 'Enter your Session Lock password to access the terminal'
                    : 'Enter your Settings Lock password to unlock controls'}
            </p>
          </div>
        </div>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close unlock prompt"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[#d9dee6] text-[#6b7385] hover:text-[#141a26]"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Method Switcher: Telegram OTP vs Admin Password */}
      <div className="mt-4 grid grid-cols-2 gap-1 rounded-lg border border-[#d9dee6] bg-[#f4f6f9] p-1">
        <button
          type="button"
          onClick={() => {
            setMode('otp');
            setError(null);
          }}
          className={`inline-flex min-h-[36px] items-center justify-center gap-1.5 rounded-md px-3 text-xs font-semibold transition-colors ${
            mode === 'otp' ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
          }`}
        >
          <Send className="h-3.5 w-3.5" />
          Telegram OTP
        </button>
        <button
          type="button"
          onClick={() => {
            setMode('password');
            setError(null);
          }}
          className={`inline-flex min-h-[36px] items-center justify-center gap-1.5 rounded-md px-3 text-xs font-semibold transition-colors ${
            mode === 'password' ? 'bg-white text-[#141a26] shadow-xs' : 'text-[#6b7385] hover:text-[#141a26]'
          }`}
        >
          <KeyRound className="h-3.5 w-3.5" />
          Password
        </button>
      </div>

      {reason && (
        <p className="mt-3 rounded-md border border-[#dbe7fe] bg-[#eef4ff] px-3 py-2 text-xs text-[#1e40af]">
          {reason}
        </p>
      )}

      {mode === 'otp' ? (
        otpAvailable ? (
          <form onSubmit={handleVerifyOtp} className="mt-4 space-y-3">
            <div className="flex items-center justify-between gap-2 rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-[11px] font-semibold text-[#141a26]">Primary Telegram Chat</div>
                <div className="font-mono text-xs text-[#525b6e]">{otpMaskedTarget || 'Configured'}</div>
              </div>
              <button
                type="button"
                onClick={handleRequestOtp}
                disabled={sendingOtp || cooldownSec > 0}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-[#141a26] bg-white px-3 text-xs font-semibold text-[#141a26] hover:bg-[#141a26] hover:text-white disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Send className="h-3.5 w-3.5" />
                {sendingOtp
                  ? 'Sending…'
                  : cooldownSec > 0
                    ? `Resend (${cooldownSec}s)`
                    : otpSent
                      ? 'Resend OTP'
                      : 'Send OTP'}
              </button>
            </div>

            {otpNotice && (
              <p className="rounded-md border border-[#b7e2c8] bg-[#ebf7f0] px-3 py-2 text-xs text-[#145d34]">
                {otpNotice}
              </p>
            )}

            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label className="text-xs font-semibold text-[#141a26]">6-Digit OTP Code</label>
                {expiresInSec > 0 && (
                  <span className="font-mono text-[11px] text-[#6b7385] tabular-nums">
                    Expires in {fmtCountdown(expiresInSec)}
                  </span>
                )}
              </div>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={otpCode}
                onChange={(e) => setOtpCode(e.target.value.replace(/\D+/g, '').slice(0, 6))}
                placeholder="• • • • • •"
                className="h-11 w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-center font-mono text-lg font-bold tracking-[0.35em] text-[#141a26] placeholder:tracking-[0.2em] placeholder:text-[#8a93a6] focus:border-[#141a26] focus:bg-white focus:outline-none"
              />
            </div>

            {error && (
              <p className="rounded-md border border-[#f5c2c7] bg-[#fdf2f4] px-3 py-2 text-xs font-medium text-[#9b1c2c]">
                {error}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              {onCancel && (
                <button
                  type="button"
                  onClick={onCancel}
                  className="min-h-[40px] rounded-md border border-[#d9dee6] bg-white px-4 text-xs font-semibold text-[#141a26] hover:border-[#141a26]"
                >
                  Cancel
                </button>
              )}
              <button
                type="submit"
                disabled={submitting || otpCode.length !== 6}
                className="min-h-[40px] flex-1 rounded-md bg-[#141a26] px-4 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-50"
              >
                {submitting ? 'Verifying…' : 'Verify OTP & Unlock'}
              </button>
            </div>
          </form>
        ) : (
          <div className="mt-4 space-y-3">
            <div className="rounded-md border border-[#f2d7a4] bg-[#fff8eb] px-3.5 py-3 text-xs text-[#7a4b00]">
              <div className="font-semibold">Primary Telegram Secrets Needed</div>
              <p className="mt-1 leading-relaxed">
                Add <strong className="font-mono">TELEGRAM_BOT_TOKEN</strong> and your primary{' '}
                <strong className="font-mono">TELEGRAM_CHAT_ID</strong> in <strong>Settings → Secrets</strong> to receive 6-digit login OTPs directly on Telegram.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setMode('password')}
              className="min-h-[40px] w-full rounded-md bg-[#141a26] px-4 text-xs font-semibold text-white hover:bg-[#263042]"
            >
              Use Admin Password Instead
            </button>
          </div>
        )
      ) : (
        <form onSubmit={handlePasswordSubmit} className="mt-4 space-y-3">
          {needsSetup && (
            <p className="rounded-md border border-[#b7e2c8] bg-[#ebf7f0] px-3 py-2 text-xs text-[#145d34]">
              Protect broker settings, Telegram recipient lists, and broadcast actions. You can also manage this via{' '}
              <strong className="font-mono">APP_ADMIN_PASSWORD</strong> in Settings → Secrets.
            </p>
          )}

          <div>
            <label className="mb-1 block text-xs font-semibold text-[#141a26]">
              {needsSetup
                ? `New Settings Lock Password (min ${minLen} chars)`
                : scope === 'session'
                  ? 'Session Lock Password'
                  : 'Settings Lock Password'}
            </label>
            <div className="relative">
              <input
                type={showPwd ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus
                autoComplete={needsSetup ? 'new-password' : 'current-password'}
                placeholder={
                  needsSetup
                    ? 'Create a strong password'
                    : scope === 'session'
                      ? 'Enter session lock password'
                      : 'Enter settings lock password'
                }
                className="h-10 w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 pr-10 text-sm text-[#141a26] placeholder:text-[#8a93a6] focus:border-[#141a26] focus:bg-white focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowPwd((v) => !v)}
                aria-label={showPwd ? 'Hide password' : 'Show password'}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-[#6b7385] hover:text-[#141a26]"
              >
                {showPwd ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          {needsSetup && (
            <div>
              <label className="mb-1 block text-xs font-semibold text-[#141a26]">Confirm Password</label>
              <input
                type={showPwd ? 'text' : 'password'}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                autoComplete="new-password"
                placeholder="Re-enter password"
                className="h-10 w-full rounded-md border border-[#d9dee6] bg-[#f8f9fb] px-3 text-sm text-[#141a26] placeholder:text-[#8a93a6] focus:border-[#141a26] focus:bg-white focus:outline-none"
              />
            </div>
          )}

          {error && (
            <p className="rounded-md border border-[#f5c2c7] bg-[#fdf2f4] px-3 py-2 text-xs font-medium text-[#9b1c2c]">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            {onCancel && (
              <button
                type="button"
                onClick={onCancel}
                className="min-h-[40px] rounded-md border border-[#d9dee6] bg-white px-4 text-xs font-semibold text-[#141a26] hover:border-[#141a26]"
              >
                Cancel
              </button>
            )}
            <button
              type="submit"
              disabled={submitting}
              className="min-h-[40px] flex-1 rounded-md bg-[#141a26] px-4 text-xs font-semibold text-white hover:bg-[#263042] disabled:opacity-60"
            >
              {submitting ? 'Verifying…' : needsSetup ? 'Save Password & Unlock' : 'Unlock App'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

interface AuthModalProps {
  open: boolean;
  status: AuthStatusResponse | null;
  reason?: string | null;
  onSuccess: (nextStatus: AuthStatusResponse) => void;
  onClose: () => void;
}

export function AuthModal({ open, status, reason, onSuccess, onClose }: AuthModalProps) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0f172a]/55 p-4 backdrop-blur-[2px]">
      <AuthFormCard status={status} reason={reason} onSuccess={onSuccess} onCancel={onClose} />
    </div>
  );
}

interface FullAppLockScreenProps {
  status: AuthStatusResponse | null;
  onSuccess: (nextStatus: AuthStatusResponse) => void;
  onRefresh?: () => void;
}

export function FullAppLockScreen({ status, onSuccess, onRefresh }: FullAppLockScreenProps) {
  const [showCredentials, setShowCredentials] = useState(false);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[#edf0f3] p-4">
      <div className="mb-5 text-center">
        <div className="font-display text-3xl font-bold tracking-tight text-[#141a26]">
          VIN&apos;S <span className="text-[#1b8a4b]">MARKET</span>
        </div>
        <p className="mt-1 text-xs font-medium text-[#6b7385]">Trading Analytics &amp; Alert Console</p>
      </div>

      {showCredentials ? (
        <AuthFormCard
          status={status}
          scope="session"
          title={status?.otpAvailable ? 'Enter Credentials' : status?.needsSetup ? 'Set Password' : 'Enter Credentials'}
          onSuccess={onSuccess}
          onCancel={() => setShowCredentials(false)}
        />
      ) : (
        <div className="w-full max-w-md rounded-xl border border-[#d9dee6] bg-white p-6 text-center shadow-sm">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-[#f4f6f9] text-[#141a26]">
            <Lock className="h-5 w-5" />
          </div>
          <h2 className="mt-4 font-display text-2xl font-bold tracking-tight text-[#141a26]">
            Session Off
          </h2>
          <p className="mt-2 text-xs leading-relaxed text-[#6b7385]">
            This live session is currently turned off by the owner. Please check back once the session is turned back on.
          </p>

          <div className="mt-5 flex flex-col gap-2 sm:flex-row">
            {onRefresh && (
              <button
                type="button"
                onClick={onRefresh}
                className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-md border border-[#d9dee6] bg-white px-4 text-xs font-semibold text-[#141a26] hover:border-[#141a26]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Check Again
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowCredentials(true)}
              className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-md bg-[#141a26] px-4 text-xs font-semibold text-white hover:bg-[#263042]"
            >
              <KeyRound className="h-3.5 w-3.5" />
              Enter Credentials
            </button>
          </div>
          <p className="mt-3 text-[11px] text-[#8a93a6]">
            Owner or authorized session password required while Session Lock is on.
          </p>
        </div>
      )}
    </div>
  );
}
