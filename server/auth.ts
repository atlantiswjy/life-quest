import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import type { Db } from './db.js';
import { getSetting, setSetting } from './db.js';

export const PASSWORD_SETTING_KEY = 'password_hash';
export const SESSION_COOKIE_NAME = 'lq_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_SALT_BYTES = 16;

export function hashPassword(password: string): string {
  const salt = randomBytes(SCRYPT_SALT_BYTES).toString('hex');
  const hash = scryptSync(password, salt, SCRYPT_KEY_LENGTH).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function isValidPasswordHash(stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hash] = parts;
  return (
    salt.length === SCRYPT_SALT_BYTES * 2 &&
    hash.length === SCRYPT_KEY_LENGTH * 2 &&
    /^[0-9a-f]+$/i.test(salt) &&
    /^[0-9a-f]+$/i.test(hash)
  );
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex || !/^[0-9a-f]+$/i.test(hashHex) || hashHex.length % 2 !== 0) return false;
  const expected = Buffer.from(hashHex, 'hex');
  if (expected.length === 0) return false;
  const actual = scryptSync(password, salt, expected.length);
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

export function getPasswordHash(db: Db): string | null {
  const value = getSetting(db, PASSWORD_SETTING_KEY);
  return value && value.length > 0 ? value : null;
}

export function setPasswordHash(db: Db, hash: string): void {
  setSetting(db, PASSWORD_SETTING_KEY, hash);
}

export interface InitAuthOptions {
  password?: string;
  passwordHash?: string;
}

export function initAuth(db: Db, options: InitAuthOptions): string | null {
  const existing = getPasswordHash(db);
  if (existing) return existing;

  if (options.password && options.password.length > 0) {
    const hash = hashPassword(options.password);
    setPasswordHash(db, hash);
    return hash;
  }

  const passwordHash = options.passwordHash?.trim();
  if (passwordHash) {
    if (!isValidPasswordHash(passwordHash)) {
      throw new Error('AUTH_PASSWORD_HASH 格式不正确，应为 scrypt$salt$hash');
    }
    setPasswordHash(db, passwordHash);
    return passwordHash;
  }

  return null;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface SessionRow {
  token_hash: string;
  created_at: string;
  expires_at: string;
}

export function cleanupExpiredSessions(db: Db, now: Date = new Date()): void {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now.toISOString());
}

export function createSession(db: Db, now: Date = new Date()): { token: string; expiresAt: string } {
  cleanupExpiredSessions(db, now);
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  db.prepare('INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)').run(
    sha256Hex(token),
    now.toISOString(),
    expiresAt,
  );
  return { token, expiresAt };
}

export function findValidSession(db: Db, token: string, now: Date = new Date()): SessionRow | null {
  if (!token) return null;
  const tokenHash = sha256Hex(token);
  const row = db
    .prepare('SELECT token_hash, created_at, expires_at FROM sessions WHERE token_hash = ?')
    .get(tokenHash) as SessionRow | undefined;
  if (!row) return null;
  if (row.expires_at <= now.toISOString()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  return row;
}

export function deleteSessionByToken(db: Db, token: string): void {
  if (!token) return;
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(token));
}

export function deleteAllSessions(db: Db): void {
  db.prepare('DELETE FROM sessions').run();
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    if (!name) continue;
    const rawValue = part.slice(separator + 1).trim();
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}

export function getSessionTokenFromRequest(req: Request): string | null {
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE_NAME] ?? null;
}

export interface SessionCookieOptions {
  secure: boolean;
  now?: Date;
  maxAgeMs?: number;
}

export function buildSessionCookie(token: string, options: SessionCookieOptions): string {
  const now = options.now ?? new Date();
  const maxAgeMs = options.maxAgeMs ?? SESSION_TTL_MS;
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
    `Expires=${new Date(now.getTime() + maxAgeMs).toUTCString()}`,
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearSessionCookie(options: { secure: boolean }): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

export function isSecureRequest(
  req: Request,
  cookieSecure: boolean,
  trustProxy: boolean | number | string,
): boolean {
  if (cookieSecure) return true;
  if (req.secure) return true;
  if (!trustProxy) return false;
  const forwarded = req.headers['x-forwarded-proto'];
  const proto = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim().toLowerCase();
  return proto === 'https';
}

export function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '').toLowerCase();
}

export function isOriginAllowed(req: Request, origin: string, allowedOrigins: string[]): boolean {
  const normalized = normalizeOrigin(origin);
  if (allowedOrigins.some((item) => normalizeOrigin(item) === normalized)) return true;

  const host = req.headers.host;
  if (host && normalized === normalizeOrigin(`${req.protocol}://${host}`)) return true;

  if (process.env.NODE_ENV !== 'production') {
    try {
      const url = new URL(origin);
      const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
      if (url.protocol === 'http:' && loopbackHosts.has(url.hostname)) return true;
    } catch {
      return false;
    }
  }

  return false;
}

export function createCsrfGuard(allowedOrigins: string[]): RequestHandler {
  return (req, res, next) => {
    if (req.method !== 'POST' && req.method !== 'PATCH' && req.method !== 'DELETE' && req.method !== 'PUT') {
      next();
      return;
    }
    if (!(req.path === '/api' || req.path.startsWith('/api/'))) {
      next();
      return;
    }
    if (req.path === '/api/verifier' || req.path.startsWith('/api/verifier/')) {
      next();
      return;
    }

    const requestedWith = req.get('x-requested-with');
    if (!requestedWith || requestedWith.trim().toLowerCase() !== 'fetch') {
      res.status(403).json({ error: 'CSRF_FAILED', message: '缺少 X-Requested-With: fetch 请求头' });
      return;
    }

    const origin = req.get('origin');
    if (origin && !isOriginAllowed(req, origin, allowedOrigins)) {
      res.status(403).json({ error: 'CSRF_FAILED', message: '请求来源不被允许' });
      return;
    }

    next();
  };
}

export interface RateLimitOptions {
  maxAttempts?: number;
  windowMs?: number;
  maxEntries?: number;
}

export class LoginRateLimiter {
  private readonly attempts = new Map<string, number[]>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private opsSinceSweep = 0;
  private lastSweepMs = 0;

  constructor(options: RateLimitOptions = {}) {
    this.maxAttempts = options.maxAttempts ?? 10;
    this.windowMs = options.windowMs ?? 15 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 10_000;
  }

  private sweepExpired(nowMs: number): void {
    this.lastSweepMs = nowMs;
    for (const [key, timestamps] of this.attempts.entries()) {
      const fresh = timestamps.filter((timestamp) => nowMs - timestamp < this.windowMs);
      if (fresh.length === 0) {
        this.attempts.delete(key);
      } else if (fresh.length !== timestamps.length) {
        this.attempts.set(key, fresh);
      }
    }
    while (this.attempts.size > this.maxEntries) {
      const oldestKey = this.attempts.keys().next().value;
      if (oldestKey === undefined) break;
      this.attempts.delete(oldestKey);
    }
  }

  private maybeSweep(nowMs: number): void {
    this.opsSinceSweep += 1;
    if (
      this.opsSinceSweep >= 100 ||
      this.attempts.size > this.maxEntries ||
      (this.attempts.size > 0 && nowMs - this.lastSweepMs >= this.windowMs)
    ) {
      this.opsSinceSweep = 0;
      this.sweepExpired(nowMs);
    }
  }

  private prune(ip: string, nowMs: number): number[] {
    const existing = this.attempts.get(ip) ?? [];
    const fresh = existing.filter((timestamp) => nowMs - timestamp < this.windowMs);
    if (fresh.length === 0) {
      this.attempts.delete(ip);
    } else {
      this.attempts.set(ip, fresh);
    }
    return fresh;
  }

  isBlocked(ip: string, now: Date = new Date()): boolean {
    const nowMs = now.getTime();
    this.maybeSweep(nowMs);
    return this.prune(ip, nowMs).length >= this.maxAttempts;
  }

  recordFailure(ip: string, now: Date = new Date()): void {
    const nowMs = now.getTime();
    this.maybeSweep(nowMs);
    const fresh = this.prune(ip, nowMs);
    fresh.push(nowMs);
    this.attempts.delete(ip);
    this.attempts.set(ip, fresh);
    if (this.attempts.size > this.maxEntries) {
      this.sweepExpired(nowMs);
    }
  }

  size(): number {
    return this.attempts.size;
  }

  reset(ip: string): void {
    this.attempts.delete(ip);
  }

  clear(): void {
    this.attempts.clear();
  }

  retryAfterSeconds(ip: string, now: Date = new Date()): number {
    const nowMs = now.getTime();
    const fresh = this.prune(ip, nowMs);
    if (fresh.length < this.maxAttempts) return 0;
    const oldest = fresh[0];
    return Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
  }
}
