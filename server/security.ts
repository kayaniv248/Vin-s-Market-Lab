import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { NextFunction, Request, Response } from 'express';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const AUTH_FILE = path.join(DATA_DIR, 'admin-auth.json');

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const MAX_LOGIN_FAILURES = 5;
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MIN_PASSWORD_LEN = 8;
const MAX_PASSWORD_LEN = 128;
const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const OTP_RESEND_COOLDOWN_MS = 45 * 1000; // 45 seconds
const MAX_OTP_ATTEMPTS = 5;

interface StoredAuthConfig {
  passwordHash?: string; // format: scrypt:<saltHex>:<hashHex>
  claimedAt?: string;
  fullLock?: boolean;
}

export type AuthScope = 'session' | 'settings';

interface SessionRecord {
  tokenHash: string;
  scope: AuthScope;
  createdAt: number;
  expiresAt: number;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

interface FailRecord {
  count: number;
  firstAt: number;
  lockedUntil: number;
}

// Signing key strictly in memory fallback if SESSION_SECRET is unset (never stored in files or .env.example)
const SESSION_SIGNING_KEY = process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

interface PendingOtpRecord {
  salt: string;
  codeHash: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
  maskedTarget: string;
}

const activeSessions = new Map<string, SessionRecord>();
const rateBuckets = new Map<string, RateBucket>();
const loginFailures = new Map<string, FailRecord>();
let pendingOtp: PendingOtpRecord | null = null;
let otpInFlight = false;

let storedConfig: StoredAuthConfig = { fullLock: false };
let configLoaded = false;

function loadAuthConfig() {
  if (configLoaded) return;
  configLoaded = true;
  try {
    if (fs.existsSync(AUTH_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        storedConfig = {
          passwordHash: typeof parsed.passwordHash === 'string' ? parsed.passwordHash : undefined,
          claimedAt: typeof parsed.claimedAt === 'string' ? parsed.claimedAt : undefined,
          fullLock: typeof parsed.fullLock === 'boolean' ? parsed.fullLock : false,
        };
      }
    }
  } catch {
    storedConfig = { fullLock: false };
  }
}

function saveAuthConfig() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(AUTH_FILE, JSON.stringify(storedConfig, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Non-fatal in read-only runtimes; in-memory state stays enforced
  }
}

function getEnvSessionPassword(): string {
  return String(process.env.APP_SESSION_LOCK_PASSWORD || '').trim();
}

function getEnvSettingsPassword(): string {
  return String(process.env.APP_SETTINGS_LOCK_PASSWORD || '').trim();
}

function getEnvAdminPassword(): string {
  return String(process.env.APP_ADMIN_PASSWORD || '').trim();
}

function hasAnySettingsEnvPassword(): boolean {
  return Boolean(getEnvSettingsPassword() || getEnvAdminPassword());
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPasswordHash(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, saltHex, hashHex] = parts;
  if (!saltHex || !hashHex) return false;
  try {
    const derived = crypto.scryptSync(password, saltHex, 64);
    const expected = Buffer.from(hashHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function verifyEnvPassword(input: string, envPass: string): boolean {
  const a = crypto.createHash('sha256').update(input).digest();
  const b = crypto.createHash('sha256').update(envPass).digest();
  return crypto.timingSafeEqual(a, b);
}

function hashToken(rawToken: string): string {
  return crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(rawToken).digest('hex');
}

export function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim().slice(0, 64);
  }
  return String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

export function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+([A-Za-z0-9_-]{32,128})$/);
  return match ? match[1] : null;
}

function pruneExpired() {
  const now = Date.now();
  for (const [k, s] of activeSessions.entries()) {
    if (s.expiresAt <= now) activeSessions.delete(k);
  }
  for (const [k, b] of rateBuckets.entries()) {
    if (b.resetAt <= now) rateBuckets.delete(k);
  }
  for (const [k, f] of loginFailures.entries()) {
    if (f.lockedUntil <= now && now - f.firstAt > LOCKOUT_WINDOW_MS) {
      loginFailures.delete(k);
    }
  }
  if (pendingOtp && pendingOtp.expiresAt <= now) {
    pendingOtp = null;
  }
}

// Periodically evict stale rate-limit and session records
setInterval(pruneExpired, 5 * 60 * 1000).unref();

export function createSession(scope: AuthScope = 'settings'): {
  token: string;
  scope: AuthScope;
  expiresAt: string;
} {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashToken(rawToken);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  activeSessions.set(tokenHash, { tokenHash, scope, createdAt: now, expiresAt });
  // Keep active session table bounded
  if (activeSessions.size > 50) {
    const oldestKey = activeSessions.keys().next().value;
    if (oldestKey) activeSessions.delete(oldestKey);
  }
  return { token: rawToken, scope, expiresAt: new Date(expiresAt).toISOString() };
}

function getRequestSession(req: Request): SessionRecord | null {
  const token = extractBearerToken(req);
  if (!token) return null;
  const tokenHash = hashToken(token);
  const session = activeSessions.get(tokenHash);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    activeSessions.delete(tokenHash);
    return null;
  }
  return session;
}

/** True only when caller holds a full Settings/Admin unlock session (also grants Session access). */
export function isRequestAuthenticated(req: Request): boolean {
  const session = getRequestSession(req);
  return Boolean(session && session.scope === 'settings');
}

/** True when caller holds either a Session unlock token or a full Settings/Admin token. */
export function isSessionAuthenticated(req: Request): boolean {
  return Boolean(getRequestSession(req));
}

export function revokeRequestSession(req: Request): void {
  const token = extractBearerToken(req);
  if (!token) return;
  activeSessions.delete(hashToken(token));
}

export function revokeAllSessions(): void {
  activeSessions.clear();
}

export function getSettingsLockSource(): 'env_settings' | 'env_admin' | 'claimed' | 'unconfigured' {
  loadAuthConfig();
  if (getEnvSettingsPassword()) return 'env_settings';
  if (getEnvAdminPassword()) return 'env_admin';
  if (storedConfig.passwordHash) return 'claimed';
  return 'unconfigured';
}

export function getSessionLockSource(): 'env_session' | 'env_settings' | 'env_admin' | 'claimed' | 'unconfigured' {
  loadAuthConfig();
  if (getEnvSessionPassword()) return 'env_session';
  return getSettingsLockSource();
}

export function getAuthSource(): 'env' | 'claimed' | 'unconfigured' {
  const settingsSrc = getSettingsLockSource();
  if (settingsSrc === 'env_settings' || settingsSrc === 'env_admin') return 'env';
  if (settingsSrc === 'claimed') return 'claimed';
  return 'unconfigured';
}

export function isFullLockEnabled(): boolean {
  loadAuthConfig();
  return Boolean(storedConfig.fullLock);
}

export function getOtpRuntimeState() {
  const now = Date.now();
  if (pendingOtp && pendingOtp.expiresAt <= now) {
    pendingOtp = null;
  }
  const cooldownSec =
    pendingOtp && now - pendingOtp.createdAt < OTP_RESEND_COOLDOWN_MS
      ? Math.ceil((OTP_RESEND_COOLDOWN_MS - (now - pendingOtp.createdAt)) / 1000)
      : 0;
  const expiresInSec =
    pendingOtp && pendingOtp.expiresAt > now ? Math.ceil((pendingOtp.expiresAt - now) / 1000) : 0;
  return { cooldownSec, expiresInSec };
}

export function getPublicAuthStatus(
  req: Request,
  otpTarget?: { available: boolean; maskedChatId: string | null }
) {
  loadAuthConfig();
  const source = getAuthSource();
  const sessionLockSource = getSessionLockSource();
  const settingsLockSource = getSettingsLockSource();
  const hasDedicatedSessionPassword = Boolean(getEnvSessionPassword());
  const hasDedicatedSettingsPassword = Boolean(getEnvSettingsPassword());
  const sessionAuthenticated = isSessionAuthenticated(req);
  const settingsAuthenticated = isRequestAuthenticated(req);
  const ip = getClientIp(req);
  const fail = loginFailures.get(ip);
  const now = Date.now();
  const lockedUntilMs = fail && fail.lockedUntil > now ? fail.lockedUntil : null;
  const otpState = getOtpRuntimeState();

  return {
    configured: settingsLockSource !== 'unconfigured' || sessionLockSource !== 'unconfigured',
    needsSetup: settingsLockSource === 'unconfigured',
    source,
    authenticated: settingsAuthenticated,
    sessionAuthenticated,
    settingsAuthenticated,
    sessionLockSource,
    settingsLockSource,
    hasDedicatedSessionPassword,
    hasDedicatedSettingsPassword,
    fullLock: isFullLockEnabled(),
    lockedUntilMs,
    minPasswordLength: MIN_PASSWORD_LEN,
    otpAvailable: Boolean(otpTarget?.available),
    otpMaskedTarget: otpTarget?.maskedChatId || null,
    otpCooldownSec: otpState.cooldownSec,
    otpPendingExpiresInSec: otpState.expiresInSec,
  };
}

export function checkLoginLockout(ip: string): { locked: boolean; retryAfterSec: number } {
  const rec = loginFailures.get(ip);
  const now = Date.now();
  if (rec && rec.lockedUntil > now) {
    return { locked: true, retryAfterSec: Math.ceil((rec.lockedUntil - now) / 1000) };
  }
  return { locked: false, retryAfterSec: 0 };
}

function recordLoginFailure(ip: string): { locked: boolean; retryAfterSec: number; remaining: number } {
  const now = Date.now();
  const existing = loginFailures.get(ip);
  if (!existing || now - existing.firstAt > LOCKOUT_WINDOW_MS) {
    loginFailures.set(ip, { count: 1, firstAt: now, lockedUntil: 0 });
    return { locked: false, retryAfterSec: 0, remaining: MAX_LOGIN_FAILURES - 1 };
  }
  existing.count += 1;
  if (existing.count >= MAX_LOGIN_FAILURES) {
    existing.lockedUntil = now + LOCKOUT_WINDOW_MS;
    return {
      locked: true,
      retryAfterSec: Math.ceil(LOCKOUT_WINDOW_MS / 1000),
      remaining: 0,
    };
  }
  return { locked: false, retryAfterSec: 0, remaining: MAX_LOGIN_FAILURES - existing.count };
}

function clearLoginFailures(ip: string) {
  loginFailures.delete(ip);
}

export function claimInitialAdminPassword(passwordRaw: unknown): {
  ok: boolean;
  error?: string;
  token?: string;
  scope?: AuthScope;
  expiresAt?: string;
} {
  loadAuthConfig();
  if (hasAnySettingsEnvPassword()) {
    return {
      ok: false,
      error: 'Settings password is already managed in AI Studio Settings → Secrets.',
    };
  }
  if (storedConfig.passwordHash) {
    return { ok: false, error: 'Admin password has already been claimed. Please sign in instead.' };
  }
  const password = typeof passwordRaw === 'string' ? passwordRaw : '';
  if (password.length < MIN_PASSWORD_LEN || password.length > MAX_PASSWORD_LEN) {
    return {
      ok: false,
      error: `Choose an admin password between ${MIN_PASSWORD_LEN} and ${MAX_PASSWORD_LEN} characters.`,
    };
  }
  storedConfig.passwordHash = hashPassword(password);
  storedConfig.claimedAt = new Date().toISOString();
  saveAuthConfig();
  const session = createSession('settings');
  return { ok: true, token: session.token, scope: session.scope, expiresAt: session.expiresAt };
}

export function verifyAdminLogin(
  passwordRaw: unknown,
  ip: string,
  requestedScope: AuthScope = 'settings'
): {
  ok: boolean;
  status?: number;
  error?: string;
  retryAfterSec?: number;
  token?: string;
  scope?: AuthScope;
  expiresAt?: string;
} {
  loadAuthConfig();
  const lockout = checkLoginLockout(ip);
  if (lockout.locked) {
    return {
      ok: false,
      status: 429,
      retryAfterSec: lockout.retryAfterSec,
      error: `Too many failed attempts. Try again in ${Math.ceil(lockout.retryAfterSec / 60)} minute(s).`,
    };
  }

  const envSession = getEnvSessionPassword();
  const envSettings = getEnvSettingsPassword();
  const envAdmin = getEnvAdminPassword();
  const settingsConfigured = Boolean(envSettings || envAdmin || storedConfig.passwordHash);
  const sessionConfigured = Boolean(envSession || settingsConfigured);

  const label = requestedScope === 'session' ? 'session lock' : 'settings lock';
  if (requestedScope === 'session' ? !sessionConfigured : !settingsConfigured) {
    return {
      ok: false,
      status: 400,
      error: 'No password is set yet. Create one using the setup form or configure it in Settings → Secrets.',
    };
  }

  const password = typeof passwordRaw === 'string' ? passwordRaw : '';
  if (!password || password.length > MAX_PASSWORD_LEN) {
    const f = recordLoginFailure(ip);
    return {
      ok: false,
      status: f.locked ? 429 : 401,
      retryAfterSec: f.retryAfterSec || undefined,
      error: f.locked
        ? `Too many failed attempts. Locked for ${Math.ceil(f.retryAfterSec / 60)} minute(s).`
        : `Incorrect ${label} password (${f.remaining} attempt(s) remaining).`,
    };
  }

  // Evaluate env secret matches with constant-time comparisons
  const matchedEnvSettings = envSettings ? verifyEnvPassword(password, envSettings) : false;
  const matchedEnvAdmin = envAdmin ? verifyEnvPassword(password, envAdmin) : false;
  const matchedEnvSession = envSession ? verifyEnvPassword(password, envSession) : false;
  const canUseClaimedFallback = !envSettings && !envAdmin && Boolean(storedConfig.passwordHash);
  const matchedClaimed = canUseClaimedFallback && storedConfig.passwordHash
    ? verifyPasswordHash(password, storedConfig.passwordHash)
    : false;

  let grantedScope: AuthScope | null = null;
  if (matchedEnvSettings || matchedEnvAdmin || matchedClaimed) {
    grantedScope = 'settings';
  } else if (requestedScope === 'session' && matchedEnvSession) {
    grantedScope = 'session';
  }

  if (!grantedScope) {
    const f = recordLoginFailure(ip);
    return {
      ok: false,
      status: f.locked ? 429 : 401,
      retryAfterSec: f.retryAfterSec || undefined,
      error: f.locked
        ? `Too many failed attempts. Locked for ${Math.ceil(f.retryAfterSec / 60)} minute(s).`
        : `Incorrect ${label} password (${f.remaining} attempt(s) remaining).`,
    };
  }

  clearLoginFailures(ip);
  const session = createSession(grantedScope);
  return { ok: true, token: session.token, scope: session.scope, expiresAt: session.expiresAt };
}

function hashOtpCode(salt: string, code: string): string {
  return crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(`${salt}:${code}`).digest('hex');
}

export async function issueTelegramOtp(
  sendOtp: (code: string, expiresInMinutes: number) => Promise<{ ok: boolean; maskedChatId?: string; error?: string }>,
  ip: string
): Promise<{
  ok: boolean;
  status?: number;
  error?: string;
  retryAfterSec?: number;
  maskedChatId?: string;
  expiresInSec?: number;
  cooldownSec?: number;
}> {
  const lockout = checkLoginLockout(ip);
  if (lockout.locked) {
    return {
      ok: false,
      status: 429,
      retryAfterSec: lockout.retryAfterSec,
      error: `Too many failed attempts. Try again in ${Math.ceil(lockout.retryAfterSec / 60)} minute(s).`,
    };
  }

  const now = Date.now();
  if (pendingOtp && now - pendingOtp.createdAt < OTP_RESEND_COOLDOWN_MS) {
    const retryAfterSec = Math.ceil((OTP_RESEND_COOLDOWN_MS - (now - pendingOtp.createdAt)) / 1000);
    return {
      ok: false,
      status: 429,
      retryAfterSec,
      error: `Please wait ${retryAfterSec}s before requesting another OTP.`,
    };
  }

  if (otpInFlight) {
    return {
      ok: false,
      status: 429,
      retryAfterSec: 5,
      error: 'An OTP request is already being sent. Please wait a moment.',
    };
  }

  otpInFlight = true;
  try {
    const code = String(crypto.randomInt(100000, 1000000));
    const salt = crypto.randomBytes(16).toString('hex');
    const codeHash = hashOtpCode(salt, code);
    const expiresInMinutes = Math.round(OTP_TTL_MS / 60000);

    const delivery = await sendOtp(code, expiresInMinutes);
    if (!delivery.ok) {
      return {
        ok: false,
        status: 502,
        error: delivery.error || 'Could not deliver OTP to your primary Telegram chat.',
      };
    }

    const issuedAt = Date.now();
    pendingOtp = {
      salt,
      codeHash,
      createdAt: issuedAt,
      expiresAt: issuedAt + OTP_TTL_MS,
      attempts: 0,
      maskedTarget: delivery.maskedChatId || '••••',
    };

    return {
      ok: true,
      maskedChatId: pendingOtp.maskedTarget,
      expiresInSec: Math.round(OTP_TTL_MS / 1000),
      cooldownSec: Math.round(OTP_RESEND_COOLDOWN_MS / 1000),
    };
  } finally {
    otpInFlight = false;
  }
}

export function verifyTelegramOtp(
  codeRaw: unknown,
  ip: string
): {
  ok: boolean;
  status?: number;
  error?: string;
  retryAfterSec?: number;
  token?: string;
  expiresAt?: string;
} {
  const lockout = checkLoginLockout(ip);
  if (lockout.locked) {
    return {
      ok: false,
      status: 429,
      retryAfterSec: lockout.retryAfterSec,
      error: `Too many failed attempts. Try again in ${Math.ceil(lockout.retryAfterSec / 60)} minute(s).`,
    };
  }

  const now = Date.now();
  if (!pendingOtp || pendingOtp.expiresAt <= now) {
    pendingOtp = null;
    return {
      ok: false,
      status: 400,
      error: 'No active OTP found or it has expired. Request a new code on Telegram.',
    };
  }

  const code = String(codeRaw ?? '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(code)) {
    return {
      ok: false,
      status: 400,
      error: 'Enter the 6-digit OTP sent to your primary Telegram chat.',
    };
  }

  const candidateHex = hashOtpCode(pendingOtp.salt, code);
  const candidateBuf = Buffer.from(candidateHex, 'hex');
  const expectedBuf = Buffer.from(pendingOtp.codeHash, 'hex');
  const matches =
    candidateBuf.length === expectedBuf.length && crypto.timingSafeEqual(candidateBuf, expectedBuf);

  if (!matches) {
    pendingOtp.attempts += 1;
    const f = recordLoginFailure(ip);
    if (pendingOtp.attempts >= MAX_OTP_ATTEMPTS) {
      pendingOtp = null;
      return {
        ok: false,
        status: f.locked ? 429 : 401,
        retryAfterSec: f.retryAfterSec || undefined,
        error: f.locked
          ? `Too many failed attempts. Locked for ${Math.ceil(f.retryAfterSec / 60)} minute(s).`
          : 'Too many wrong codes. This OTP has been invalidated — request a new one.',
      };
    }
    const left = MAX_OTP_ATTEMPTS - pendingOtp.attempts;
    return {
      ok: false,
      status: f.locked ? 429 : 401,
      retryAfterSec: f.retryAfterSec || undefined,
      error: f.locked
        ? `Too many failed attempts. Locked for ${Math.ceil(f.retryAfterSec / 60)} minute(s).`
        : `Invalid OTP (${left} attempt(s) left for this code).`,
    };
  }

  // Single-use: immediately wipe OTP on success
  pendingOtp = null;
  clearLoginFailures(ip);
  const session = createSession();
  return { ok: true, token: session.token, expiresAt: session.expiresAt };
}

export function updateSecurityPreferences(input: {
  fullLock?: boolean;
  currentPassword?: string;
  newPassword?: string;
}): { ok: boolean; error?: string; fullLock?: boolean; passwordChanged?: boolean } {
  loadAuthConfig();
  let passwordChanged = false;

  if (input.newPassword !== undefined) {
    if (hasAnySettingsEnvPassword()) {
      return {
        ok: false,
        error: 'Settings password is managed by APP_SETTINGS_LOCK_PASSWORD / APP_ADMIN_PASSWORD in AI Studio Settings → Secrets.',
      };
    }
    const curr = typeof input.currentPassword === 'string' ? input.currentPassword : '';
    if (!storedConfig.passwordHash || !verifyPasswordHash(curr, storedConfig.passwordHash)) {
      return { ok: false, error: 'Current password is incorrect.' };
    }
    const next = typeof input.newPassword === 'string' ? input.newPassword : '';
    if (next.length < MIN_PASSWORD_LEN || next.length > MAX_PASSWORD_LEN) {
      return {
        ok: false,
        error: `New password must be between ${MIN_PASSWORD_LEN} and ${MAX_PASSWORD_LEN} characters.`,
      };
    }
    storedConfig.passwordHash = hashPassword(next);
    passwordChanged = true;
    revokeAllSessions();
  }

  if (typeof input.fullLock === 'boolean') {
    storedConfig.fullLock = input.fullLock;
  }

  saveAuthConfig();
  return { ok: true, fullLock: Boolean(storedConfig.fullLock), passwordChanged };
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!isRequestAuthenticated(req)) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(401).json({
      error: 'Settings lock active. Authorize with Telegram OTP or your Settings Lock password.',
      authRequired: true,
      requiredScope: 'settings',
      needsSetup: getAuthSource() === 'unconfigured',
    });
    return;
  }
  next();
}

export function requireAccessWhenLocked(req: Request, res: Response, next: NextFunction) {
  if (isFullLockEnabled() && !isSessionAuthenticated(req)) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(401).json({
      error: 'Session locked. Authorize with Telegram OTP or your Session Lock password to continue.',
      authRequired: true,
      requiredScope: 'session',
      fullLock: true,
      needsSetup: getAuthSource() === 'unconfigured',
    });
    return;
  }
  next();
}

export function createRateLimiter(options: {
  name: string;
  windowMs: number;
  max: number;
  message?: string;
}) {
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = getClientIp(req);
    const key = `${options.name}:${ip}`;
    const now = Date.now();
    let bucket = rateBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 1, resetAt: now + options.windowMs };
      rateBuckets.set(key, bucket);
      next();
      return;
    }
    bucket.count += 1;
    if (bucket.count > options.max) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.setHeader('Cache-Control', 'no-store');
      res.status(429).json({
        error: options.message || `Rate limit exceeded. Please wait ${retryAfter}s before trying again.`,
      });
      return;
    }
    next();
  };
}

export function verifySameOriginOnMutations(req: Request, res: Response, next: NextFunction) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  const origin = req.headers.origin;
  if (!origin || typeof origin !== 'string') {
    next();
    return;
  }
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (rawHost && originHost !== rawHost) {
      res.status(403).json({ error: 'Cross-origin request blocked.' });
      return;
    }
  } catch {
    res.status(403).json({ error: 'Invalid request origin.' });
    return;
  }
  next();
}

export function securityHeadersMiddleware(req: Request, res: Response, next: NextFunction) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  if (isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  // Safe CSP compatible with Vite, React, Google Fonts, lightweight-charts canvas, blob PNG previews & iframe embed
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: blob:",
      "connect-src 'self' ws: wss:",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
    ].join('; ')
  );
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
}
