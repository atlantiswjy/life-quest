import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z, ZodError } from 'zod';
import type { Db } from './db.js';
import { openDatabase } from './db.js';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  createCsrfGuard,
  createSession,
  deleteAllSessions,
  deleteSessionByToken,
  findValidSession,
  getPasswordHash,
  getSessionTokenFromRequest,
  hashPassword,
  initAuth,
  isSecureRequest,
  LoginRateLimiter,
  setPasswordHash,
  verifyPassword,
} from './auth.js';
import {
  archiveAction,
  archiveGoal,
  completeMilestone,
  createAction,
  createBucket,
  createGoal,
  createMilestone,
  createWish,
  deleteMilestone,
  deleteWish,
  exportData,
  getBootstrap,
  HttpError,
  logWeight,
  recordCheckin,
  redeemWish,
  resistWish,
  transferBucket,
  undoCheckin,
  updateAction,
  updateBucket,
  updateGoal,
  updateMilestone,
  updateWish,
} from './game.js';

export interface CreateAppOptions {
  db?: Db;
  dbPath?: string;
  authRequired?: boolean;
  authPassword?: string;
  authPasswordHash?: string;
  cookieSecure?: boolean;
  trustProxy?: boolean | number | string;
  allowedOrigins?: string[];
  rateLimit?: { maxAttempts?: number; windowMs?: number; maxEntries?: number };
  now?: () => Date;
  staticDir?: string | null;
  serveStatic?: boolean;
}

const colorSchema = z.enum(['amber', 'indigo', 'emerald', 'rose', 'sky', 'violet']);
const goalCategorySchema = z.enum(['weight', 'project', 'habit']);
const goalStatusSchema = z.enum(['active', 'completed', 'archived']);

const loginSchema = z.object({
  password: z.string().min(1).max(200),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(8).max(200),
});

const createBucketSchema = z.object({
  name: z.string().trim().min(1).max(60),
  icon: z.string().trim().max(50).optional(),
  color: colorSchema.optional(),
});

const updateBucketSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  icon: z.string().trim().max(50).optional(),
  color: colorSchema.optional(),
  archived: z.boolean().optional(),
});

const transferSchema = z.object({
  fromBucketId: z.string().min(1),
  toBucketId: z.string().min(1),
  amount: z.number().int().positive(),
});

const createActionSchema = z.object({
  title: z.string().trim().min(1).max(200),
  rewardAmount: z.number().int().min(0).max(1_000_000),
  bucketId: z.string().min(1),
  goalId: z.string().min(1).nullable().optional(),
  maxPerDay: z.number().int().min(1).max(100).optional(),
});

const updateActionSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  rewardAmount: z.number().int().min(0).max(1_000_000).optional(),
  bucketId: z.string().min(1).optional(),
  goalId: z.string().min(1).nullable().optional(),
  maxPerDay: z.number().int().min(1).max(100).optional(),
  archived: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(100_000).optional(),
});

const checkinSchema = z.object({
  date: z.string().optional(),
  note: z.string().max(500).optional(),
});

const weightLogSchema = z.object({
  weightKg: z.number().finite().min(25).max(300),
  date: z.string().optional(),
  note: z.string().max(500).optional(),
});

const milestoneInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  targetValue: z.number().finite().min(0).max(1000).nullable().optional(),
  rewardShards: z.number().int().min(0).max(10_000).optional(),
  rewardAmount: z.number().int().min(0).max(1_000_000).optional(),
  rewardBucketId: z.string().min(1).nullable().optional(),
  isMajor: z.boolean().optional(),
});

const milestoneUpdateSchema = milestoneInputSchema.partial();

const createGoalSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  category: goalCategorySchema,
  color: colorSchema.optional(),
  startWeight: z.number().finite().min(20).max(500).nullable().optional(),
  targetWeight: z.number().finite().min(20).max(500).nullable().optional(),
  stabilizeDaysRequired: z.number().int().min(1).max(60).optional(),
  milestones: z.array(milestoneInputSchema).max(100).optional(),
});

const updateGoalSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  status: goalStatusSchema.optional(),
  color: colorSchema.optional(),
  stabilizeDaysRequired: z.number().int().min(1).max(60).optional(),
});

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

const optionalHttpUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => value === '' || isHttpUrl(value), '链接必须是 http:// 或 https://')
  .optional();

const createWishSchema = z.object({
  title: z.string().trim().min(1).max(200),
  price: z.number().int().min(0).max(100_000_000),
  bucketId: z.string().min(1),
  shardsRequired: z.number().int().min(0).max(10_000).optional(),
  coolingHours: z.number().int().min(0).max(24 * 365).optional(),
  imageUrl: optionalHttpUrl,
  productUrl: optionalHttpUrl,
  note: z.string().max(2000).optional(),
});

const updateWishSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  price: z.number().int().min(0).max(100_000_000).optional(),
  bucketId: z.string().min(1).optional(),
  shardsRequired: z.number().int().min(0).max(10_000).optional(),
  coolingHours: z.number().int().min(0).max(24 * 365).optional(),
  coolingUntil: z.string().min(1).optional(),
  imageUrl: optionalHttpUrl,
  productUrl: optionalHttpUrl,
  note: z.string().max(2000).optional(),
});

function isBodyParserError(err: unknown): err is { status?: number; type?: string } {
  if (!err || typeof err !== 'object') return false;
  const type = (err as { type?: unknown }).type;
  return type === 'entity.parse.failed' || type === 'entity.too.large';
}

function resolveTrustProxy(input?: boolean | number | string): boolean | number | string {
  if (input === true) return 1;
  if (input === false || input === undefined) return false;
  if (typeof input === 'number') return input;
  const trimmed = input.trim();
  if (!trimmed || trimmed.toLowerCase() === 'false' || trimmed === '0') return false;
  if (trimmed.toLowerCase() === 'true') return 1;
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  return trimmed;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const db = options.db ?? openDatabase(options.dbPath);
  const authPassword = options.authPassword ?? process.env.AUTH_PASSWORD;
  const authPasswordHash = options.authPasswordHash ?? process.env.AUTH_PASSWORD_HASH;
  const storedHash = initAuth(db, {
    password: authPassword,
    passwordHash: authPasswordHash,
  });

  const envAuthRaw = process.env.AUTH_REQUIRED?.trim().toLowerCase();
  const authRequired =
    options.authRequired !== undefined
      ? options.authRequired
      : envAuthRaw === 'false'
        ? false
        : envAuthRaw === 'true'
          ? true
          : process.env.NODE_ENV === 'production' || Boolean(storedHash);

  if (authRequired && !storedHash) {
    throw new Error(
      'AUTH_REQUIRED is enabled, but neither AUTH_PASSWORD, AUTH_PASSWORD_HASH, nor a stored database password hash is configured.',
    );
  }

  const cookieSecure = options.cookieSecure ?? process.env.COOKIE_SECURE === 'true';
  const trustProxy = resolveTrustProxy(
    options.trustProxy !== undefined ? options.trustProxy : process.env.TRUST_PROXY,
  );
  const allowedOrigins =
    options.allowedOrigins ??
    (process.env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);
  const now = options.now ?? (() => new Date());
  const rateLimiter = new LoginRateLimiter(options.rateLimit);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.locals.db = db;
  app.locals.authRequired = authRequired;
  app.locals.loginRateLimiter = rateLimiter;

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(createCsrfGuard(allowedOrigins));

  const getAuthSession = (req: Request) => {
    const token = getSessionTokenFromRequest(req);
    if (!token) return null;
    return findValidSession(db, token, now());
  };

  const requireAuth: RequestHandler = (req, res, next) => {
    if (!authRequired) {
      next();
      return;
    }
    if (!getAuthSession(req)) {
      res.status(401).json({ error: 'UNAUTHORIZED', message: '请先登录' });
      return;
    }
    next();
  };

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, time: now().toISOString() });
  });

  app.get('/api/auth/status', (req, res) => {
    const session = getAuthSession(req);
    res.json({ authRequired, authenticated: !authRequired || Boolean(session) });
  });

  app.post('/api/auth/login', (req, res) => {
    const current = now();
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    if (rateLimiter.isBlocked(ip, current)) {
      const retryAfter = rateLimiter.retryAfterSeconds(ip, current);
      if (retryAfter > 0) res.setHeader('Retry-After', String(retryAfter));
      throw new HttpError(429, 'RATE_LIMITED', '登录尝试过于频繁，请稍后再试');
    }

    const body = loginSchema.parse(req.body ?? {});
    const stored = getPasswordHash(db);
    if (!stored || !verifyPassword(body.password, stored)) {
      rateLimiter.recordFailure(ip, current);
      throw new HttpError(401, 'INVALID_CREDENTIALS', '密码不正确');
    }

    rateLimiter.reset(ip);
    const { token } = createSession(db, current);
    res.setHeader(
      'Set-Cookie',
      buildSessionCookie(token, {
        secure: isSecureRequest(req, cookieSecure, trustProxy),
        now: current,
      }),
    );
    res.json({ ok: true });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = getSessionTokenFromRequest(req);
    if (token) deleteSessionByToken(db, token);
    res.setHeader(
      'Set-Cookie',
      buildClearSessionCookie({ secure: isSecureRequest(req, cookieSecure, trustProxy) }),
    );
    res.json({ ok: true });
  });

  app.post('/api/auth/password', requireAuth, (req, res) => {
    const current = now();
    const body = changePasswordSchema.parse(req.body ?? {});
    const { token } = db.transaction(() => {
      const stored = getPasswordHash(db);
      if (!stored || !verifyPassword(body.currentPassword, stored)) {
        throw new HttpError(401, 'INVALID_CREDENTIALS', '当前密码不正确');
      }
      setPasswordHash(db, hashPassword(body.newPassword));
      deleteAllSessions(db);
      return createSession(db, current);
    })();
    res.setHeader(
      'Set-Cookie',
      buildSessionCookie(token, {
        secure: isSecureRequest(req, cookieSecure, trustProxy),
        now: current,
      }),
    );
    res.json({ ok: true });
  });

  app.use('/api', requireAuth);

  app.get('/api/bootstrap', (_req, res) => {
    res.json(getBootstrap(db, authRequired, now()));
  });

  app.get('/api/export', (_req, res) => {
    res.json(exportData(db, now()));
  });

  app.post('/api/actions', (req, res) => {
    const body = createActionSchema.parse(req.body ?? {});
    res.json(createAction(db, body, now(), authRequired));
  });

  app.patch('/api/actions/:id', (req, res) => {
    const body = updateActionSchema.parse(req.body ?? {});
    res.json(updateAction(db, String(req.params.id), body, now(), authRequired));
  });

  app.delete('/api/actions/:id', (req, res) => {
    res.json(archiveAction(db, String(req.params.id), now(), authRequired));
  });

  app.post('/api/actions/:id/checkin', (req, res) => {
    const body = checkinSchema.parse(req.body ?? {});
    res.json(recordCheckin(db, String(req.params.id), body.date, body.note, now(), authRequired));
  });

  app.delete('/api/checkins/:id', (req, res) => {
    res.json(undoCheckin(db, String(req.params.id), now(), authRequired));
  });

  app.post('/api/goals/:id/weight', (req, res) => {
    const body = weightLogSchema.parse(req.body ?? {});
    res.json(logWeight(db, String(req.params.id), body.weightKg, body.date, body.note, now(), authRequired));
  });

  app.post('/api/goals', (req, res) => {
    const body = createGoalSchema.parse(req.body ?? {});
    res.json(createGoal(db, body, now(), authRequired));
  });

  app.patch('/api/goals/:id', (req, res) => {
    const body = updateGoalSchema.parse(req.body ?? {});
    res.json(updateGoal(db, String(req.params.id), body, now(), authRequired));
  });

  app.delete('/api/goals/:id', (req, res) => {
    res.json(archiveGoal(db, String(req.params.id), now(), authRequired));
  });

  app.post('/api/goals/:id/milestones', (req, res) => {
    const body = milestoneInputSchema.parse(req.body ?? {});
    res.json(createMilestone(db, String(req.params.id), body, now(), authRequired));
  });

  app.patch('/api/milestones/:id', (req, res) => {
    const body = milestoneUpdateSchema.parse(req.body ?? {});
    res.json(updateMilestone(db, String(req.params.id), body, now(), authRequired));
  });

  app.delete('/api/milestones/:id', (req, res) => {
    res.json(deleteMilestone(db, String(req.params.id), now(), authRequired));
  });

  app.post('/api/milestones/:id/complete', (req, res) => {
    res.json(completeMilestone(db, String(req.params.id), now(), authRequired));
  });

  app.post('/api/buckets/transfer', (req, res) => {
    const body = transferSchema.parse(req.body ?? {});
    res.json(transferBucket(db, body.fromBucketId, body.toBucketId, body.amount, now(), authRequired));
  });

  app.post('/api/buckets', (req, res) => {
    const body = createBucketSchema.parse(req.body ?? {});
    res.json(createBucket(db, body, now(), authRequired));
  });

  app.patch('/api/buckets/:id', (req, res) => {
    const body = updateBucketSchema.parse(req.body ?? {});
    res.json(updateBucket(db, String(req.params.id), body, now(), authRequired));
  });

  app.post('/api/wishes', (req, res) => {
    const body = createWishSchema.parse(req.body ?? {});
    res.json(createWish(db, body, now(), authRequired));
  });

  app.patch('/api/wishes/:id', (req, res) => {
    const body = updateWishSchema.parse(req.body ?? {});
    res.json(updateWish(db, String(req.params.id), body, now(), authRequired));
  });

  app.post('/api/wishes/:id/redeem', (req, res) => {
    res.json(redeemWish(db, String(req.params.id), now(), authRequired));
  });

  app.post('/api/wishes/:id/resist', (req, res) => {
    res.json(resistWish(db, String(req.params.id), now(), authRequired));
  });

  app.delete('/api/wishes/:id', (req, res) => {
    res.json(deleteWish(db, String(req.params.id), now(), authRequired));
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'NOT_FOUND', message: '接口不存在' });
  });

  const shouldServeStatic = options.serveStatic ?? process.env.NODE_ENV !== 'test';
  const rawStaticDir =
    options.staticDir ?? (shouldServeStatic ? path.resolve(process.cwd(), 'dist') : null);
  const staticDir = rawStaticDir ? path.resolve(process.cwd(), rawStaticDir) : null;
  if (staticDir && fs.existsSync(staticDir)) {
    app.use(express.static(staticDir, { index: false }));
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        next();
        return;
      }
      if (req.path === '/api' || req.path.startsWith('/api/')) {
        next();
        return;
      }
      const indexFile = path.join(staticDir, 'index.html');
      if (!fs.existsSync(indexFile)) {
        next();
        return;
      }
      res.sendFile(indexFile);
    });
  } else {
    app.use((_req, res) => {
      res.status(404).json({ error: 'NOT_FOUND', message: '资源不存在' });
    });
  }

  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof ZodError) {
      const firstIssue = err.issues[0];
      const field = firstIssue && firstIssue.path.length > 0 ? firstIssue.path.join('.') : '请求体';
      const message = firstIssue ? `${field}: ${firstIssue.message}` : '请求参数不正确';
      res.status(400).json({ error: 'VALIDATION_ERROR', message });
      return;
    }
    if (isBodyParserError(err)) {
      const status = typeof err.status === 'number' ? err.status : 400;
      res.status(status).json({
        error: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON',
        message: status === 413 ? '请求体过大' : '请求体不是合法的 JSON',
      });
      return;
    }
    console.error('[life-quest] Unhandled error:', err);
    res.status(500).json({ error: 'INTERNAL_ERROR', message: '服务器内部错误' });
  });

  return app;
}
