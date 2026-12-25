import { createHash, timingSafeEqual } from 'node:crypto';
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
  ackVerifierDismissals,
  archiveAction,
  archiveGoal,
  approveFocusTask,
  approveMilestone,
  approveWeightLog,
  auditUntrackedSpend,
  completeMilestone,
  createAction,
  createBucket,
  createGoal,
  createMilestone,
  createVerifierWish,
  createWish,
  deleteMilestone,
  deleteWish,
  dismissFocusTask,
  dismissRadarProject,
  exportData,
  getBootstrap,
  getEvidencePhoto,
  getVerifierDismissals,
  getVerifierPending,
  getWeightPhoto,
  HttpError,
  logWeight,
  recordCheckin,
  recordRevenue,
  refundRevenue,
  reflectWish,
  redeemWish,
  rejectFocusTask,
  rejectMilestone,
  rejectWeightLog,
  releaseMatureEscrow,
  resistWish,
  restoreFocusTask,
  restoreRadarProject,
  submitFocusTask,
  submitMilestone,
  syncProjects,
  snoozeFocusTask,
  setActionStepProgress,
  setFocusTaskStepProgress,
  transferBucket,
  undoCheckin,
  updateAction,
  updateBucket,
  updateGoal,
  updateMilestone,
  updateWish,
  unsnoozeFocusTask,
  withdrawFocusTask,
} from './game.js';
import {
  parseWishLink,
  type LinkParserOptions,
  type WishLinkFetcher,
  type WishLinkLookup,
} from './link-parser.js';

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
  verifierApiKey?: string;
  wishLinkFetcher?: WishLinkFetcher;
  wishLinkLookup?: WishLinkLookup;
  escrowTimerMs?: number | false | null;
  escrowReleaseIntervalMs?: number | false | null;
}

const colorSchema = z.enum(['amber', 'indigo', 'emerald', 'rose', 'sky', 'violet']);
const goalCategorySchema = z.enum(['weight', 'project', 'habit']);
const goalStatusSchema = z.enum(['active', 'completed', 'archived']);
const wishTypeSchema = z.enum(['item', 'experience']);
const reflectionRatingSchema = z.enum(['worth_it', 'meh', 'regret']);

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

const checkinPolicySchema = z.enum(['instant', 'note', 'evidence']);
const taskSpecSchema = z.object({
  instruction: z.string().trim().max(140).optional(),
  steps: z.array(z.string().trim().min(1).max(100)).max(5).optional(),
  doneCriteria: z.string().trim().max(240).optional(),
  estimateMinutes: z.number().int().min(1).max(480).nullable().optional(),
  proofHint: z.string().trim().max(200).optional(),
  contextTag: z.enum(['desk', 'life', 'any']).optional(),
  sourceRef: z.string().trim().max(200).optional(),
  sourceUrl: z.string().trim().max(2048).optional(),
  blockedReason: z.string().trim().max(500).optional(),
});

const createActionSchema = z.object({
  title: z.string().trim().min(1).max(200),
  rewardAmount: z.number().int().min(0).max(1_000_000),
  bucketId: z.string().min(1),
  goalId: z.string().min(1).nullable().optional(),
  maxPerDay: z.number().int().min(1).max(100).optional(),
  checkinPolicy: checkinPolicySchema.optional(),
  spec: taskSpecSchema.optional(),
  sortOrder: z.number().int().min(0).max(100_000).optional(),
});

const updateActionSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  rewardAmount: z.number().int().min(0).max(1_000_000).optional(),
  bucketId: z.string().min(1).optional(),
  goalId: z.string().min(1).nullable().optional(),
  maxPerDay: z.number().int().min(1).max(100).optional(),
  checkinPolicy: checkinPolicySchema.optional(),
  spec: taskSpecSchema.optional(),
  archived: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(100_000).optional(),
});

const checkinSchema = z.object({
  date: z.string().optional(),
  note: z.string().max(500).optional(),
  evidenceUrl: z.string().trim().max(2048).optional(),
});

const actionStepsSchema = z.object({
  completedStepIndexes: z.array(z.number().int().min(0)),
});

const focusTaskStepsSchema = z.object({
  completedStepIndexes: z.array(z.number().int().min(0)),
});

const focusTaskSnoozeSchema = z.object({
  hours: z.number().finite().optional(),
  reason: z.string().max(500).optional(),
});

const dismissSchema = z.object({
  reason: z.string().max(300).optional(),
});

const weightLogSchema = z.object({
  weightKg: z.number().finite().min(25).max(300),
  date: z.string().optional(),
  note: z.string().max(500).optional(),
  photoBase64: z.string().max(9_000_000).optional(),
});

const milestoneInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  targetValue: z.number().finite().min(0).max(1000).nullable().optional(),
  rewardShards: z.number().int().min(0).max(10_000).optional(),
  rewardAmount: z.number().int().min(0).max(1_000_000).optional(),
  rewardBucketId: z.string().min(1).nullable().optional(),
  isMajor: z.boolean().optional(),
  spec: taskSpecSchema.optional(),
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
  wishType: wishTypeSchema.optional(),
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
  wishType: wishTypeSchema.optional(),
  price: z.number().int().min(0).max(100_000_000).optional(),
  bucketId: z.string().min(1).optional(),
  shardsRequired: z.number().int().min(0).max(10_000).optional(),
  coolingHours: z.number().int().min(0).max(24 * 365).optional(),
  coolingUntil: z.string().min(1).optional(),
  imageUrl: optionalHttpUrl,
  productUrl: optionalHttpUrl,
  note: z.string().max(2000).optional(),
});

const reflectWishSchema = z.object({
  rating: reflectionRatingSchema,
  note: z.string().max(2000).optional(),
});

const parseLinkSchema = z.object({
  textOrUrl: z.string().trim().min(1).max(8000),
});

const submitSchema = z.object({
  note: z.string().max(2000).optional(),
  evidenceUrl: z.string().max(2048).optional(),
  photoBase64: z.string().max(9_000_000).optional(),
});

const radarCategorySchema = z.enum(['urgent', 'ops', 'dev', 'creative', 'life']);
const radarStatusSchema = z.enum(['active', 'waiting', 'paused', 'done']);

const evidenceApproveSchema = z.object({
  evidenceType: z.string().trim().min(1).max(100),
  evidenceSummary: z.string().trim().min(1).max(2000),
  evidenceHash: z.string().trim().max(256).optional(),
  verifiedBy: z.string().trim().max(200).optional(),
});

const milestoneApproveSchema = evidenceApproveSchema.extend({
  splitRelease: z.boolean().optional(),
  expectedSubmittedAt: z.string().trim().min(1).max(64).optional(),
});

const rejectSchema = z.object({
  reason: z.string().trim().min(1).max(2000),
  verifiedBy: z.string().trim().max(200).optional(),
  expectedSubmittedAt: z.string().trim().min(1).max(64).optional(),
  expectedCreatedAt: z.string().trim().min(1).max(64).optional(),
});

const weightApproveSchema = z.object({
  verifiedWeightKg: z.number().finite().min(25).max(300).optional(),
  verifiedBy: z.string().trim().max(200).optional(),
  note: z.string().max(2000).optional(),
  expectedCreatedAt: z.string().trim().min(1).max(64).optional(),
});

const focusTaskApproveSchema = evidenceApproveSchema.extend({
  includeStarterBonus: z.boolean().optional(),
  splitRelease: z.boolean().optional(),
  expectedSubmittedAt: z.string().trim().min(1).max(64).optional(),
});

const revenueSchema = z.object({
  externalId: z.string().trim().max(200).nullable().optional(),
  source: z.string().trim().min(1).max(200),
  netRevenue: z.number().int().min(0).max(1_000_000_000_000),
  commissionRate: z.number().finite().min(0.05).max(0.3).optional(),
  bucketId: z.string().min(1).nullable().optional(),
  summary: z.string().max(2000).optional(),
  evidenceHash: z.string().trim().max(256).optional(),
  verifiedBy: z.string().trim().max(200).optional(),
});

const revenueRefundSchema = z.object({
  externalId: z.string().trim().min(1).max(200),
  source: z.string().trim().min(1).max(200),
  refundAmount: z.number().int().positive().max(1_000_000_000_000),
  reason: z.string().max(2000).optional(),
  verifiedBy: z.string().trim().max(200).optional(),
});

const syncProjectSchema = z.object({
  externalId: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(200),
  category: radarCategorySchema,
  status: radarStatusSchema,
  heartbeatDays: z.number().int().min(1).max(365),
  lastActivityAt: z.string().min(1).refine((value) => !Number.isNaN(Date.parse(value)), '时间格式不正确'),
  summary: z.string().max(2000).optional(),
  nextAction: z.string().max(2000).optional(),
  sourceUrl: z.string().trim().max(2048).optional(),
  agentTaskCount: z.number().int().min(0).max(100_000).optional(),
  humanTaskCount: z.number().int().min(0).max(100_000).optional(),
  needsClarificationCount: z.number().int().min(0).max(100_000).optional(),
});

const syncFocusTaskSchema = z.object({
  externalId: z.string().trim().min(1).max(200),
  projectExternalId: z.string().trim().max(200).nullable().optional(),
  projectTitle: z.string().trim().max(200).optional(),
  title: z.string().trim().min(1).max(200),
  priorityScore: z.number().finite().min(0).max(1_000_000),
  isUrgent: z.boolean().optional(),
  dueAt: z
    .string()
    .refine((value) => !Number.isNaN(Date.parse(value)), '时间格式不正确')
    .nullable()
    .optional(),
  baseRewardAmount: z.number().int().min(0).max(1_000_000),
  starterBonusAmount: z.number().int().min(0).max(1_000_000).optional(),
  rewardShards: z.number().int().min(0).max(10_000).optional(),
  bucketId: z.string().min(1).nullable().optional(),
  source: z.string().trim().max(100).optional(),
  reason: z.string().max(2000).optional(),
  ownerType: z.enum(['human', 'agent']).optional(),
  readiness: z.enum(['actionable', 'waiting', 'needs_clarification']).optional(),
  spec: taskSpecSchema.optional(),
});

const syncProjectsSchema = z.object({
  projects: z.array(syncProjectSchema).max(500),
  focusTasks: z.array(syncFocusTaskSchema).max(100).optional(),
  replaceFocusTasks: z.boolean().optional(),
  syncSource: z.string().trim().max(200).optional(),
});

const verifierDismissalsAckSchema = z.object({
  focusTaskIds: z.array(z.string().trim().min(1).max(200)).max(1000).optional(),
  radarProjectIds: z.array(z.string().trim().min(1).max(200)).max(1000).optional(),
});

const verifierWishSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  textOrUrl: z.string().trim().max(8000).optional(),
  wishType: wishTypeSchema.optional(),
  price: z.number().int().min(0).max(100_000_000).optional(),
  bucketId: z.string().min(1).nullable().optional(),
  shardsRequired: z.number().int().min(0).max(10_000).optional(),
  coolingHours: z.number().int().min(0).max(24 * 365).optional(),
  imageUrl: optionalHttpUrl,
  productUrl: optionalHttpUrl,
  note: z.string().max(2000).optional(),
});

const untrackedSpendSchema = z.object({
  externalId: z.string().trim().max(200).nullable().optional(),
  amount: z.number().int().min(0).max(1_000_000_000),
  summary: z.string().trim().min(1).max(2000),
  occurredDate: z.string().optional(),
  freezeHours: z.number().int().min(1).max(24 * 365).optional(),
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
  const verifierApiKey = (
    options.verifierApiKey !== undefined ? options.verifierApiKey : (process.env.VERIFIER_API_KEY ?? '')
  ).trim();
  const verifierEnabled = Boolean(verifierApiKey);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.locals.db = db;
  app.locals.authRequired = authRequired;
  app.locals.loginRateLimiter = rateLimiter;
  app.locals.verifierEnabled = verifierEnabled;

  const linkParserOptions: LinkParserOptions = {
    fetcher: options.wishLinkFetcher,
    lookup: options.wishLinkLookup,
  };

  const configuredEscrowTimer =
    options.escrowTimerMs !== undefined ? options.escrowTimerMs : options.escrowReleaseIntervalMs;
  const escrowTimerMs = configuredEscrowTimer === undefined ? 5 * 60_000 : configuredEscrowTimer;
  let escrowTimer: ReturnType<typeof setInterval> | null = null;
  if (escrowTimerMs !== false && escrowTimerMs !== null && escrowTimerMs > 0) {
    escrowTimer = setInterval(() => {
      try {
        if (!db.open) return;
        releaseMatureEscrow(db, now(), authRequired, verifierEnabled);
      } catch (error) {
        if (db.open) {
          console.error('[life-quest] Background escrow release failed:', error);
        }
      }
    }, escrowTimerMs);
    escrowTimer.unref();
  }
  app.locals.escrowTimer = escrowTimer;
  app.locals.stopEscrowTimer = () => {
    if (escrowTimer) {
      clearInterval(escrowTimer);
      escrowTimer = null;
    }
  };

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  const standardJsonParser = express.json({ limit: '2mb' });
  const photoJsonParser = express.json({ limit: '10mb' });
  app.use((req, res, next) => {
    if (
      req.method === 'POST' &&
      (/^\/api\/goals\/[^/]+\/weight\/?$/.test(req.path) ||
        /^\/api\/(focus-tasks|milestones)\/[^/]+\/submit\/?$/.test(req.path))
    ) {
      photoJsonParser(req, res, next);
    } else {
      standardJsonParser(req, res, next);
    }
  });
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

  const sendPhoto = (
    res: Response,
    photo: { buffer: Buffer; mime: string } | null,
    notFoundMessage = '照片不存在',
  ) => {
    if (!photo) {
      res.status(404).json({ error: 'PHOTO_NOT_FOUND', message: notFoundMessage });
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', photo.mime);
    res.status(200).send(photo.buffer);
  };

  const sendWeightPhoto = (res: Response, weightLogId: string) => {
    sendPhoto(res, getWeightPhoto(db, weightLogId), '体重秤照片不存在');
  };

  const requireVerifier: RequestHandler = (req, res, next) => {
    if (!verifierEnabled) {
      res.status(503).json({ error: 'VERIFIER_DISABLED', message: '验证器 API 未启用' });
      return;
    }
    const header = req.get('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    const provided = match ? match[1].trim() : '';
    if (!provided) {
      res.status(401).json({ error: 'UNAUTHORIZED', message: '缺少验证器令牌' });
      return;
    }
    const expectedDigest = createHash('sha256').update(verifierApiKey).digest();
    const providedDigest = createHash('sha256').update(provided).digest();
    if (!timingSafeEqual(expectedDigest, providedDigest)) {
      res.status(401).json({ error: 'UNAUTHORIZED', message: '验证器令牌无效' });
      return;
    }
    next();
  };

  app.use('/api/verifier', requireVerifier);

  const requireSelfServeOrReferee: RequestHandler = (_req, res, next) => {
    if (verifierEnabled) {
      res.status(403).json({ error: 'VERIFIER_REQUIRED', message: '独立验证模式下请使用裁判接口执行该修改' });
      return;
    }
    next();
  };

  const requireSelfServeWishGuard: RequestHandler = (req, res, next) => {
    if (!verifierEnabled) {
      next();
      return;
    }
    const wishId = String(req.params.id ?? '');
    const wish = db
      .prepare('SELECT status, price, shards_required, cooling_hours, cooling_until FROM wishes WHERE id = ?')
      .get(wishId) as
      | { status: string; price: number; shards_required: number; cooling_hours: number; cooling_until: string }
      | undefined;
    if (!wish) {
      next();
      return;
    }
    if (req.method === 'DELETE' && wish.status === 'pending') {
      res.status(403).json({
        error: 'VERIFIER_REQUIRED',
        message: '冷静期内的心愿请点「忍住了，不买了」；如确需删除请联系裁判',
      });
      return;
    }
    if (req.method === 'PATCH' && wish.status === 'pending') {
      const body = req.body as
        | { price?: number; shardsRequired?: number; coolingHours?: number; coolingUntil?: string }
        | undefined;
      const coolingUntilMs = Date.parse(wish.cooling_until);
      const inputCoolingUntilMs = body?.coolingUntil === undefined ? undefined : Date.parse(body.coolingUntil);
      if (
        (body?.price !== undefined && body.price < wish.price) ||
        (body?.shardsRequired !== undefined && body.shardsRequired < wish.shards_required) ||
        (body?.coolingHours !== undefined && body.coolingHours < wish.cooling_hours) ||
        (inputCoolingUntilMs !== undefined && inputCoolingUntilMs < coolingUntilMs)
      ) {
        res.status(403).json({ error: 'VERIFIER_REQUIRED', message: '独立验证模式下玩家不能降低心愿约束' });
        return;
      }
    }
    next();
  };

  app.get('/api/verifier/pending', (_req, res) => {
    res.json(getVerifierPending(db));
  });

  app.post('/api/verifier/actions', (req, res) => {
    const body = createActionSchema.parse(req.body ?? {});
    res.json(createAction(db, body, now(), authRequired, verifierEnabled, 'referee'));
  });

  app.patch('/api/verifier/actions/:id', (req, res) => {
    const body = updateActionSchema.parse(req.body ?? {});
    res.json(updateAction(db, String(req.params.id), body, now(), authRequired, verifierEnabled, 'referee'));
  });

  app.delete('/api/verifier/actions/:id', (req, res) => {
    res.json(archiveAction(db, String(req.params.id), now(), authRequired, verifierEnabled, 'referee'));
  });

  app.post('/api/verifier/goals', (req, res) => {
    const body = createGoalSchema.parse(req.body ?? {});
    res.json(createGoal(db, body, now(), authRequired, verifierEnabled, 'referee'));
  });

  app.patch('/api/verifier/goals/:id', (req, res) => {
    const body = updateGoalSchema.parse(req.body ?? {});
    res.json(updateGoal(db, String(req.params.id), body, now(), authRequired, verifierEnabled, 'referee'));
  });

  app.delete('/api/verifier/goals/:id', (req, res) => {
    res.json(archiveGoal(db, String(req.params.id), now(), authRequired, verifierEnabled, 'referee'));
  });

  app.post('/api/verifier/goals/:id/milestones', (req, res) => {
    const body = milestoneInputSchema.parse(req.body ?? {});
    res.json(createMilestone(db, String(req.params.id), body, now(), authRequired, verifierEnabled, 'referee'));
  });

  app.patch('/api/verifier/milestones/:id', (req, res) => {
    const body = milestoneUpdateSchema.parse(req.body ?? {});
    res.json(updateMilestone(db, String(req.params.id), body, now(), authRequired, verifierEnabled, 'referee'));
  });

  app.delete('/api/verifier/milestones/:id', (req, res) => {
    res.json(deleteMilestone(db, String(req.params.id), now(), authRequired, verifierEnabled, 'referee'));
  });

  app.patch('/api/verifier/wishes/:id', (req, res) => {
    const body = updateWishSchema.parse(req.body ?? {});
    res.json(updateWish(db, String(req.params.id), body, now(), authRequired, verifierEnabled, 'referee'));
  });

  app.delete('/api/verifier/wishes/:id', (req, res) => {
    res.json(deleteWish(db, String(req.params.id), now(), authRequired, verifierEnabled, 'referee'));
  });

  app.get('/api/verifier/weight-logs/:id/photo', (req, res) => {
    sendWeightPhoto(res, String(req.params.id));
  });

  app.get('/api/verifier/focus-tasks/:id/photo', (req, res) => {
    sendPhoto(res, getEvidencePhoto(db, 'focus_task', String(req.params.id)));
  });

  app.get('/api/verifier/milestones/:id/photo', (req, res) => {
    sendPhoto(res, getEvidencePhoto(db, 'milestone', String(req.params.id)));
  });

  app.post('/api/verifier/milestones/:id/approve', (req, res) => {
    const body = milestoneApproveSchema.parse(req.body ?? {});
    res.json(
      approveMilestone(db, String(req.params.id), body, now(), authRequired, verifierEnabled),
    );
  });

  app.post('/api/verifier/milestones/:id/reject', (req, res) => {
    const body = rejectSchema.parse(req.body ?? {});
    res.json(
      rejectMilestone(db, String(req.params.id), body, now(), authRequired, verifierEnabled),
    );
  });

  app.post('/api/verifier/weight-logs/:id/approve', (req, res) => {
    const body = weightApproveSchema.parse(req.body ?? {});
    res.json(
      approveWeightLog(db, String(req.params.id), body, now(), authRequired, verifierEnabled),
    );
  });

  app.post('/api/verifier/weight-logs/:id/reject', (req, res) => {
    const body = rejectSchema.parse(req.body ?? {});
    res.json(
      rejectWeightLog(db, String(req.params.id), body, now(), authRequired, verifierEnabled),
    );
  });

  app.post('/api/verifier/focus-tasks/:id/approve', (req, res) => {
    const body = focusTaskApproveSchema.parse(req.body ?? {});
    res.json(
      approveFocusTask(db, String(req.params.id), body, now(), authRequired, verifierEnabled),
    );
  });

  app.post('/api/verifier/focus-tasks/:id/reject', (req, res) => {
    const body = rejectSchema.parse(req.body ?? {});
    res.json(
      rejectFocusTask(db, String(req.params.id), body, now(), authRequired, verifierEnabled),
    );
  });

  app.post('/api/verifier/revenue', (req, res) => {
    const body = revenueSchema.parse(req.body ?? {});
    res.json(recordRevenue(db, body, now(), authRequired, verifierEnabled));
  });

  app.post('/api/verifier/revenue/refund', (req, res) => {
    const body = revenueRefundSchema.parse(req.body ?? {});
    res.json(refundRevenue(db, body, now(), authRequired, verifierEnabled));
  });

  app.post('/api/verifier/sync-projects', (req, res) => {
    const body = syncProjectsSchema.parse(req.body ?? {});
    res.json(syncProjects(db, body, now(), authRequired, verifierEnabled));
  });

  app.get('/api/verifier/dismissals', (_req, res) => {
    res.json(getVerifierDismissals(db));
  });

  app.post('/api/verifier/dismissals/ack', (req, res) => {
    const body = verifierDismissalsAckSchema.parse(req.body ?? {});
    res.json(ackVerifierDismissals(db, body, now()));
  });

  app.post('/api/verifier/wishes', async (req, res, next) => {
    try {
      const body = verifierWishSchema.parse(req.body ?? {});
      res.json(
        await createVerifierWish(
          db,
          body,
          now(),
          authRequired,
          verifierEnabled,
          linkParserOptions,
        ),
      );
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/verifier/audit/untracked-spend', (req, res) => {
    const body = untrackedSpendSchema.parse(req.body ?? {});
    res.json(auditUntrackedSpend(db, body, now(), authRequired, verifierEnabled));
  });

  app.post('/api/verifier/escrow/release', (req, res) => {
    res.json(releaseMatureEscrow(db, now(), authRequired, verifierEnabled));
  });

  app.use('/api', requireAuth);

  app.get('/api/bootstrap', (_req, res) => {
    res.json(getBootstrap(db, authRequired, now(), verifierEnabled));
  });

  app.get('/api/export', (_req, res) => {
    res.json(exportData(db, now(), verifierEnabled));
  });

  app.get('/api/weight-logs/:id/photo', (req, res) => {
    sendWeightPhoto(res, String(req.params.id));
  });

  app.get('/api/focus-tasks/:id/photo', (req, res) => {
    sendPhoto(res, getEvidencePhoto(db, 'focus_task', String(req.params.id)));
  });

  app.get('/api/milestones/:id/photo', (req, res) => {
    sendPhoto(res, getEvidencePhoto(db, 'milestone', String(req.params.id)));
  });

  app.post('/api/actions', requireSelfServeOrReferee, (req, res) => {
    const body = createActionSchema.parse(req.body ?? {});
    res.json(createAction(db, body, now(), authRequired, verifierEnabled, 'player'));
  });

  app.patch('/api/actions/:id', requireSelfServeOrReferee, (req, res) => {
    const body = updateActionSchema.parse(req.body ?? {});
    res.json(updateAction(db, String(req.params.id), body, now(), authRequired, verifierEnabled, 'player'));
  });

  app.delete('/api/actions/:id', requireSelfServeOrReferee, (req, res) => {
    res.json(archiveAction(db, String(req.params.id), now(), authRequired, verifierEnabled, 'player'));
  });

  app.post('/api/actions/:id/checkin', (req, res) => {
    const body = checkinSchema.parse(req.body ?? {});
    res.json(
      recordCheckin(
        db,
        String(req.params.id),
        body.date,
        body.note,
        now(),
        authRequired,
        verifierEnabled,
        body.evidenceUrl,
      ),
    );
  });

  app.post('/api/actions/:id/steps', (req, res) => {
    const body = actionStepsSchema.parse(req.body ?? {});
    res.json(
      setActionStepProgress(
        db,
        String(req.params.id),
        body.completedStepIndexes,
        now(),
        authRequired,
        verifierEnabled,
      ),
    );
  });

  app.delete('/api/checkins/:id', (req, res) => {
    res.json(undoCheckin(db, String(req.params.id), now(), authRequired, verifierEnabled));
  });

  app.post('/api/goals/:id/weight', (req, res) => {
    const body = weightLogSchema.parse(req.body ?? {});
    res.json(
      logWeight(
        db,
        String(req.params.id),
        body.weightKg,
        body.date,
        body.note,
        now(),
        authRequired,
        verifierEnabled,
        body.photoBase64,
      ),
    );
  });

  app.post('/api/goals', requireSelfServeOrReferee, (req, res) => {
    const body = createGoalSchema.parse(req.body ?? {});
    res.json(createGoal(db, body, now(), authRequired, verifierEnabled, 'player'));
  });

  app.patch('/api/goals/:id', requireSelfServeOrReferee, (req, res) => {
    const body = updateGoalSchema.parse(req.body ?? {});
    res.json(updateGoal(db, String(req.params.id), body, now(), authRequired, verifierEnabled, 'player'));
  });

  app.delete('/api/goals/:id', requireSelfServeOrReferee, (req, res) => {
    res.json(archiveGoal(db, String(req.params.id), now(), authRequired, verifierEnabled, 'player'));
  });

  app.post('/api/goals/:id/milestones', requireSelfServeOrReferee, (req, res) => {
    const body = milestoneInputSchema.parse(req.body ?? {});
    res.json(createMilestone(db, String(req.params.id), body, now(), authRequired, verifierEnabled, 'player'));
  });

  app.patch('/api/milestones/:id', requireSelfServeOrReferee, (req, res) => {
    const body = milestoneUpdateSchema.parse(req.body ?? {});
    res.json(updateMilestone(db, String(req.params.id), body, now(), authRequired, verifierEnabled, 'player'));
  });

  app.delete('/api/milestones/:id', requireSelfServeOrReferee, (req, res) => {
    res.json(deleteMilestone(db, String(req.params.id), now(), authRequired, verifierEnabled, 'player'));
  });

  app.post('/api/milestones/:id/complete', requireSelfServeOrReferee, (req, res) => {
    res.json(completeMilestone(db, String(req.params.id), now(), authRequired, verifierEnabled, 'player'));
  });

  app.post('/api/milestones/:id/submit', (req, res) => {
    const body = submitSchema.parse(req.body ?? {});
    res.json(submitMilestone(db, String(req.params.id), body, now(), authRequired, verifierEnabled));
  });

  app.post('/api/focus-tasks/:id/submit', (req, res) => {
    const body = submitSchema.parse(req.body ?? {});
    res.json(submitFocusTask(db, String(req.params.id), body, now(), authRequired, verifierEnabled));
  });

  app.post('/api/focus-tasks/:id/dismiss', (req, res) => {
    const body = dismissSchema.parse(req.body ?? {});
    res.json(dismissFocusTask(db, String(req.params.id), body, now(), authRequired, verifierEnabled));
  });

  app.post('/api/focus-tasks/:id/restore', (req, res) => {
    res.json(restoreFocusTask(db, String(req.params.id), now(), authRequired, verifierEnabled));
  });

  app.post('/api/focus-tasks/:id/withdraw', (req, res) => {
    res.json(withdrawFocusTask(db, String(req.params.id), now(), authRequired, verifierEnabled));
  });

  app.post('/api/focus-tasks/:id/steps', (req, res) => {
    const body = focusTaskStepsSchema.parse(req.body ?? {});
    res.json(
      setFocusTaskStepProgress(
        db,
        String(req.params.id),
        body.completedStepIndexes,
        now(),
        authRequired,
        verifierEnabled,
      ),
    );
  });

  app.post('/api/focus-tasks/:id/snooze', (req, res) => {
    const body = focusTaskSnoozeSchema.parse(req.body ?? {});
    res.json(
      snoozeFocusTask(db, String(req.params.id), body, now(), authRequired, verifierEnabled),
    );
  });

  app.post('/api/focus-tasks/:id/unsnooze', (req, res) => {
    res.json(unsnoozeFocusTask(db, String(req.params.id), now(), authRequired, verifierEnabled));
  });

  app.post('/api/radar-projects/:id/dismiss', (req, res) => {
    const body = dismissSchema.parse(req.body ?? {});
    res.json(
      dismissRadarProject(db, String(req.params.id), body, now(), authRequired, verifierEnabled),
    );
  });

  app.post('/api/radar-projects/:id/restore', (req, res) => {
    res.json(restoreRadarProject(db, String(req.params.id), now(), authRequired, verifierEnabled));
  });

  app.post('/api/buckets/transfer', (req, res) => {
    const body = transferSchema.parse(req.body ?? {});
    res.json(
      transferBucket(
        db,
        body.fromBucketId,
        body.toBucketId,
        body.amount,
        now(),
        authRequired,
        verifierEnabled,
      ),
    );
  });

  app.post('/api/buckets', (req, res) => {
    const body = createBucketSchema.parse(req.body ?? {});
    res.json(createBucket(db, body, now(), authRequired, verifierEnabled));
  });

  app.patch('/api/buckets/:id', (req, res) => {
    const body = updateBucketSchema.parse(req.body ?? {});
    res.json(updateBucket(db, String(req.params.id), body, now(), authRequired, verifierEnabled));
  });

  app.post('/api/wishes', (req, res) => {
    const body = createWishSchema.parse(req.body ?? {});
    res.json(createWish(db, body, now(), authRequired, verifierEnabled));
  });

  app.post('/api/wishes/parse-link', async (req, res, next) => {
    try {
      const body = parseLinkSchema.parse(req.body ?? {});
      res.json(await parseWishLink(body.textOrUrl, linkParserOptions));
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/wishes/:id', requireSelfServeWishGuard, (req, res) => {
    const body = updateWishSchema.parse(req.body ?? {});
    res.json(updateWish(db, String(req.params.id), body, now(), authRequired, verifierEnabled, 'player'));
  });

  app.post('/api/wishes/:id/reflect', (req, res) => {
    const body = reflectWishSchema.parse(req.body ?? {});
    res.json(reflectWish(db, String(req.params.id), body, now(), authRequired, verifierEnabled));
  });

  app.post('/api/wishes/:id/redeem', (req, res) => {
    res.json(redeemWish(db, String(req.params.id), now(), authRequired, verifierEnabled));
  });

  app.post('/api/wishes/:id/resist', (req, res) => {
    res.json(resistWish(db, String(req.params.id), now(), authRequired, verifierEnabled));
  });

  app.delete('/api/wishes/:id', requireSelfServeWishGuard, (req, res) => {
    res.json(deleteWish(db, String(req.params.id), now(), authRequired, verifierEnabled, 'player'));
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
