import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type {
  ActionItem,
  BootstrapResponse,
  Bucket,
  CheckinRecord,
  EscrowReward,
  FocusTask,
  Goal,
  LedgerEntry,
  Milestone,
  RadarProject,
  TaskSpec,
  WishItem,
} from '../shared/types.js';
import { migrate, openDatabase, seedDefaults, type Db } from './db.js';
import { createApp, type CreateAppOptions } from './app.js';
import { hashPassword, LoginRateLimiter, sha256Hex } from './auth.js';
import { getBootstrap, recordCheckin, undoCheckin } from './game.js';
import { parseWishLink } from './link-parser.js';
import { applyProfile } from './seed-profile.js';

const TEST_PASSWORD = 'correct-horse-battery';
const TEST_PASSWORD_HASH = hashPassword(TEST_PASSWORD);
const NEW_PASSWORD = 'new-correct-horse-battery';
const CSRF_HEADER = { 'X-Requested-With': 'fetch' };
const BASE_CLOCK = '2026-03-02T04:00:00.000Z';

interface TestContext {
  db: Db;
  app: Express;
  getNow: () => Date;
  setNow: (value: Date | string) => void;
  advanceDays: (days: number) => void;
  advanceHours: (hours: number) => void;
}

function createTestContext(
  overrides: Partial<CreateAppOptions> & { clock?: Date | string } = {},
): TestContext {
  const { clock, ...appOptions } = overrides;
  const db = appOptions.db ?? openDatabase(':memory:');
  let current = new Date(clock ?? BASE_CLOCK);
  const app = createApp({
    db,
    authRequired: true,
    authPasswordHash: TEST_PASSWORD_HASH,
    cookieSecure: false,
    trustProxy: false,
    now: () => new Date(current),
    ...appOptions,
  });
  return {
    db,
    app,
    getNow: () => new Date(current),
    setNow: (value) => {
      current = new Date(value);
    },
    advanceDays: (days) => {
      current = new Date(current.getTime() + days * 86_400_000);
    },
    advanceHours: (hours) => {
      current = new Date(current.getTime() + hours * 3_600_000);
    },
  };
}

function rawSetCookie(res: request.Response): string {
  const value = res.headers['set-cookie'];
  const raw = Array.isArray(value) ? value[0] : value;
  expect(raw).toBeTruthy();
  return String(raw);
}

function extractCookie(res: request.Response): string {
  return rawSetCookie(res).split(';')[0];
}

async function login(ctx: TestContext, password = TEST_PASSWORD): Promise<string> {
  const res = await request(ctx.app)
    .post('/api/auth/login')
    .set(CSRF_HEADER)
    .send({ password });
  expect(res.status).toBe(200);
  return extractCookie(res);
}

function authed(ctx: TestContext, cookie: string) {
  return {
    get: (url: string) => request(ctx.app).get(url).set('Cookie', cookie),
    post: (url: string) => request(ctx.app).post(url).set('Cookie', cookie).set(CSRF_HEADER),
    patch: (url: string) => request(ctx.app).patch(url).set('Cookie', cookie).set(CSRF_HEADER),
    delete: (url: string) => request(ctx.app).delete(url).set('Cookie', cookie).set(CSRF_HEADER),
  };
}

async function earnGeneral45(api: ReturnType<typeof authed>): Promise<void> {
  expect((await api.post('/api/actions/action-morning-move/checkin').send({})).status).toBe(200);
  expect((await api.post('/api/actions/action-core-project/checkin').send({})).status).toBe(200);
  expect((await api.post('/api/actions/action-core-project/checkin').send({})).status).toBe(200);
}

const VERIFIER_KEY = ['unit', 'verifier', 'token', '01'].join('-');

function verifierApi(ctx: TestContext, key = VERIFIER_KEY) {
  return {
    get: (url: string) => request(ctx.app).get(url).set('Authorization', `Bearer ${key}`),
    post: (url: string) => request(ctx.app).post(url).set('Authorization', `Bearer ${key}`),
  };
}

function binaryParser(
  res: NodeJS.ReadableStream,
  callback: (err: Error | null, body: Buffer) => void,
): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}

function pngCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(pngCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function pngBuffer(seed: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idatPayload = Buffer.from([0x78, 0x01, 0x63, seed & 0xff, (seed * 7) & 0xff, (seed * 13) & 0xff, 0x00, 0x00, 0x00, 0x05, 0x00, 0x01]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idatPayload),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function jpegBuffer(seed: number): Buffer {
  // Minimal structurally valid JPEG: SOI + SOF0(1x1) + SOS + entropy bytes + EOI
  const soi = Buffer.from([0xff, 0xd8]);
  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x0b, // marker + length 11
    0x08, // precision
    0x00, 0x01, // height = 1
    0x00, 0x01, // width = 1
    0x01, // 1 component
    0x01, 0x11, 0x00,
  ]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
  const entropy = Buffer.from([seed & 0x7f, ((seed * 3) & 0x7f) | 0x01]);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, sof0, sos, entropy, eoi]);
}

function webpBuffer(seed: number): Buffer {
  // Minimal structurally valid lossless VP8L WebP container (1x1)
  const vp8lData = Buffer.from([0x2f, 0x00, 0x00, 0x00, 0x00, seed & 0xff]);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write('VP8L', 0, 'ascii');
  chunkHeader.writeUInt32LE(vp8lData.length, 4);
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunkHeader, vp8lData]);
  const riffHeader = Buffer.alloc(8);
  riffHeader.write('RIFF', 0, 'ascii');
  riffHeader.writeUInt32LE(body.length, 4);
  return Buffer.concat([riffHeader, body]);
}

function photoDataUrl(buffer: Buffer, mime = 'image/png'): string {
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

let ctx: TestContext;
let cookie: string;
let api: ReturnType<typeof authed>;

beforeEach(async () => {
  ctx = createTestContext();
  cookie = await login(ctx);
  api = authed(ctx, cookie);
});

afterEach(() => {
  if (ctx.db.open) ctx.db.close();
});

describe('default seed and health', () => {
  it('seeds four buckets, two goals and three starter actions only once', async () => {
    const res = await api.get('/api/bootstrap');
    expect(res.status).toBe(200);
    const body = res.body as BootstrapResponse;
    expect(body.today).toBe('2026-03-02');
    expect(body.authRequired).toBe(true);
    expect(body.buckets.map((bucket) => bucket.id)).toEqual(['general', 'apparel', 'tech', 'lifestyle']);
    expect(body.buckets[0]).toMatchObject({ name: '综合额度', isDefault: true, balance: 0 });
    expect(body.goals).toHaveLength(2);

    const weightGoal = body.goals.find((goal) => goal.category === 'weight');
    expect(weightGoal).toBeTruthy();
    expect(weightGoal).toMatchObject({
      title: '健康减重目标',
      startWeight: 75,
      targetWeight: 68,
      currentWeight: 75,
      stabilizeDaysRequired: 3,
    });
    expect(weightGoal!.milestones).toHaveLength(3);
    expect(weightGoal!.stabilization).toEqual({
      nextMilestoneId: 'milestone-weight-72',
      nextMilestoneTitle: '阶段一：稳定在 72kg',
      nextTargetWeight: 72,
      consecutiveQualifyingDays: 0,
      requiredDays: 3,
    });

    const projectGoal = body.goals.find((goal) => goal.category === 'project');
    expect(projectGoal).toBeTruthy();
    expect(projectGoal!.milestones).toHaveLength(3);
    expect(projectGoal!.stabilization).toBeUndefined();

    expect(body.actions).toHaveLength(3);
    expect(body.wishes).toEqual([]);
    expect(body.weightLogs).toEqual([]);
    expect(body.stats.recentActivity).toHaveLength(14);
    expect(body.stats.recentActivity[13].date).toBe('2026-03-02');
    expect(seedDefaults(ctx.db)).toBe(false);
  });

  it('serves /api/health publicly with security headers', async () => {
    const res = await request(ctx.app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(typeof res.body.time).toBe('string');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('returns JSON 404 for unknown API routes', async () => {
    const res = await api.get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'NOT_FOUND', message: '接口不存在' });
  });
});

describe('authentication and CSRF', () => {
  it('reports auth status and protects API routes', async () => {
    const statusBefore = await request(ctx.app).get('/api/auth/status');
    expect(statusBefore.body).toEqual({ authRequired: true, authenticated: false });
    const statusAfter = await request(ctx.app).get('/api/auth/status').set('Cookie', cookie);
    expect(statusAfter.body).toEqual({ authRequired: true, authenticated: true });

    const unauthorized = await request(ctx.app).get('/api/bootstrap');
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.body.error).toBe('UNAUTHORIZED');
    expect(typeof unauthorized.body.message).toBe('string');

    expect((await request(ctx.app).get('/api/export')).status).toBe(401);
    expect(
      (
        await request(ctx.app)
          .post('/api/actions/action-morning-move/checkin')
          .set(CSRF_HEADER)
          .send({})
      ).status,
    ).toBe(401);
  });

  it('logs in with a hardened cookie and stores only the hashed session token', async () => {
    const res = await request(ctx.app)
      .post('/api/auth/login')
      .set(CSRF_HEADER)
      .send({ password: TEST_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    const rawCookie = rawSetCookie(res);
    expect(rawCookie).toContain('lq_session=');
    expect(rawCookie).toContain('HttpOnly');
    expect(rawCookie).toContain('SameSite=Lax');
    expect(rawCookie).toContain('Path=/');
    expect(rawCookie).toContain('Max-Age=2592000');
    expect(rawCookie).not.toContain('Secure');

    const token = rawCookie.split(';')[0].replace('lq_session=', '');
    const stored = ctx.db
      .prepare('SELECT token_hash, expires_at FROM sessions WHERE token_hash = ?')
      .get(sha256Hex(token)) as { token_hash: string; expires_at: string } | undefined;
    expect(stored).toBeTruthy();
    expect(stored!.token_hash).not.toBe(token);
    const rawTokenRow = ctx.db
      .prepare('SELECT COUNT(*) AS count FROM sessions WHERE token_hash = ?')
      .get(token) as { count: number };
    expect(rawTokenRow.count).toBe(0);
  });

  it('rejects a wrong password without setting a cookie', async () => {
    const res = await request(ctx.app)
      .post('/api/auth/login')
      .set(CSRF_HEADER)
      .send({ password: 'totally-wrong-password' });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('INVALID_CREDENTIALS');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('rate limits login after 10 failed attempts within 15 minutes', async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const res = await request(ctx.app)
        .post('/api/auth/login')
        .set(CSRF_HEADER)
        .send({ password: 'totally-wrong-password' });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('INVALID_CREDENTIALS');
    }

    const blocked = await request(ctx.app)
      .post('/api/auth/login')
      .set(CSRF_HEADER)
      .send({ password: TEST_PASSWORD });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toBe('RATE_LIMITED');
    expect(blocked.headers['retry-after']).toBeDefined();

    ctx.advanceHours(0.26);
    const afterWindow = await request(ctx.app)
      .post('/api/auth/login')
      .set(CSRF_HEADER)
      .send({ password: TEST_PASSWORD });
    expect(afterWindow.status).toBe(200);
  });

  it('enforces CSRF header and origin checks on mutating /api requests', async () => {
    const missingHeader = await request(ctx.app)
      .post('/api/auth/login')
      .send({ password: TEST_PASSWORD });
    expect(missingHeader.status).toBe(403);
    expect(missingHeader.body.error).toBe('CSRF_FAILED');

    const deleteMissingHeader = await request(ctx.app)
      .delete('/api/checkins/whatever')
      .set('Cookie', cookie);
    expect(deleteMissingHeader.status).toBe(403);

    const evilOrigin = await request(ctx.app)
      .post('/api/auth/login')
      .set(CSRF_HEADER)
      .set('Host', 'lq.test')
      .set('Origin', 'https://evil.example')
      .send({ password: TEST_PASSWORD });
    expect(evilOrigin.status).toBe(403);
    expect(evilOrigin.body.error).toBe('CSRF_FAILED');

    const sameOrigin = await request(ctx.app)
      .post('/api/auth/login')
      .set(CSRF_HEADER)
      .set('Host', 'lq.test')
      .set('Origin', 'http://lq.test')
      .send({ password: TEST_PASSWORD });
    expect(sameOrigin.status).toBe(200);

    const allowedCtx = createTestContext({ allowedOrigins: ['https://allowed.example'] });
    try {
      const allowed = await request(allowedCtx.app)
        .post('/api/auth/login')
        .set(CSRF_HEADER)
        .set('Origin', 'https://allowed.example')
        .send({ password: TEST_PASSWORD });
      expect(allowed.status).toBe(200);
    } finally {
      allowedCtx.db.close();
    }
  });

  it('marks cookies Secure when configured or behind a trusted HTTPS proxy', async () => {
    const secureCtx = createTestContext({ cookieSecure: true });
    try {
      const res = await request(secureCtx.app)
        .post('/api/auth/login')
        .set(CSRF_HEADER)
        .send({ password: TEST_PASSWORD });
      expect(rawSetCookie(res)).toContain('Secure');
    } finally {
      secureCtx.db.close();
    }

    const proxyCtx = createTestContext({ trustProxy: true });
    try {
      const plain = await request(proxyCtx.app)
        .post('/api/auth/login')
        .set(CSRF_HEADER)
        .send({ password: TEST_PASSWORD });
      expect(rawSetCookie(plain)).not.toContain('Secure');

      const https = await request(proxyCtx.app)
        .post('/api/auth/login')
        .set(CSRF_HEADER)
        .set('X-Forwarded-Proto', 'https')
        .send({ password: TEST_PASSWORD });
      expect(rawSetCookie(https)).toContain('Secure');
    } finally {
      proxyCtx.db.close();
    }
  });

  it('logout deletes the session and clears the cookie', async () => {
    const logout = await api.post('/api/auth/logout');
    expect(logout.status).toBe(200);
    expect(logout.body).toEqual({ ok: true });
    expect(rawSetCookie(logout)).toContain('Max-Age=0');
    expect((await api.get('/api/bootstrap')).status).toBe(401);
  });

  it('changing password revokes old sessions and rotates the current one', async () => {
    const secondCookie = await login(ctx);
    const change = await api
      .post('/api/auth/password')
      .send({ currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD });
    expect(change.status).toBe(200);
    expect(change.body).toEqual({ ok: true });
    const rotatedCookie = extractCookie(change);
    expect(rotatedCookie).not.toBe(cookie);

    expect((await api.get('/api/bootstrap')).status).toBe(401);
    expect((await authed(ctx, secondCookie).get('/api/bootstrap')).status).toBe(401);
    expect((await authed(ctx, rotatedCookie).get('/api/bootstrap')).status).toBe(200);

    const oldLogin = await request(ctx.app)
      .post('/api/auth/login')
      .set(CSRF_HEADER)
      .send({ password: TEST_PASSWORD });
    expect(oldLogin.status).toBe(401);
    const newLogin = await request(ctx.app)
      .post('/api/auth/login')
      .set(CSRF_HEADER)
      .send({ password: NEW_PASSWORD });
    expect(newLogin.status).toBe(200);
  });

  it('validates password change input and current password', async () => {
    const wrongCurrent = await api
      .post('/api/auth/password')
      .send({ currentPassword: 'wrong-current-password', newPassword: NEW_PASSWORD });
    expect(wrongCurrent.status).toBe(401);
    expect(wrongCurrent.body.error).toBe('INVALID_CREDENTIALS');

    const tooShort = await api
      .post('/api/auth/password')
      .send({ currentPassword: TEST_PASSWORD, newPassword: 'short' });
    expect(tooShort.status).toBe(400);
    expect((await api.get('/api/bootstrap')).status).toBe(200);
  });

  it('allows access without a session when authRequired is false', async () => {
    const openCtx = createTestContext({ authRequired: false });
    try {
      const status = await request(openCtx.app).get('/api/auth/status');
      expect(status.body).toEqual({ authRequired: false, authenticated: true });
      const bootstrap = await request(openCtx.app).get('/api/bootstrap');
      expect(bootstrap.status).toBe(200);
      expect(bootstrap.body.authRequired).toBe(false);
      const checkin = await request(openCtx.app)
        .post('/api/actions/action-morning-move/checkin')
        .set(CSRF_HEADER)
        .send({});
      expect(checkin.status).toBe(200);
    } finally {
      openCtx.db.close();
    }
  });
});

describe('daily actions and check-ins', () => {
  it('credits buckets, records ledger and reports bootstrap activity', async () => {
    const res = await api
      .post('/api/actions/action-morning-move/checkin')
      .send({ note: '晨跑' });
    expect(res.status).toBe(200);
    expect(res.body.checkin).toMatchObject({
      actionId: 'action-morning-move',
      actionTitle: '晨间运动 30 分钟',
      checkinDate: '2026-03-02',
      rewardAmount: 15,
      bucketId: 'general',
      note: '晨跑',
    });
    expect(res.body.weeklyBonusAwarded).toBeNull();

    const bootstrap = res.body.bootstrap as BootstrapResponse;
    expect(bootstrap.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(15);
    const action = bootstrap.actions.find((item) => item.id === 'action-morning-move')!;
    expect(action.todayCount).toBe(1);
    expect(action.todayCheckinIds).toEqual([res.body.checkin.id]);
    expect(bootstrap.stats).toMatchObject({
      totalBalance: 15,
      totalEarned: 15,
      todayEarned: 15,
      todayCheckinCount: 1,
      currentStreakDays: 1,
    });
    expect(bootstrap.stats.recentActivity).toHaveLength(14);
    expect(bootstrap.stats.recentActivity[13]).toEqual({
      date: '2026-03-02',
      checkinCount: 1,
      earnedAmount: 15,
    });
    expect(bootstrap.recentCheckins[0]).toMatchObject({ id: res.body.checkin.id, actionTitle: '晨间运动 30 分钟' });
    expect(bootstrap.recentLedger[0]).toMatchObject({
      type: 'checkin',
      amountDelta: 15,
      shardsDelta: 0,
      bucketId: 'general',
      refId: res.body.checkin.id,
    });
  });

  it('enforces daily limits per date and only allows today or yesterday', async () => {
    expect((await api.post('/api/actions/action-morning-move/checkin').send({})).status).toBe(200);

    const duplicate = await api.post('/api/actions/action-morning-move/checkin').send({});
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toBe('DAILY_LIMIT_REACHED');

    const yesterday = await api
      .post('/api/actions/action-morning-move/checkin')
      .send({ date: '2026-03-01' });
    expect(yesterday.status).toBe(200);
    expect(yesterday.body.checkin.checkinDate).toBe('2026-03-01');
    expect(yesterday.body.bootstrap.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(30);
    expect(
      yesterday.body.bootstrap.actions.find((item: ActionItem) => item.id === 'action-morning-move').todayCount,
    ).toBe(1);
    expect(yesterday.body.bootstrap.stats.recentActivity[12]).toEqual({
      date: '2026-03-01',
      checkinCount: 1,
      earnedAmount: 15,
    });

    const tooOld = await api
      .post('/api/actions/action-morning-move/checkin')
      .send({ date: '2026-02-28' });
    expect(tooOld.status).toBe(400);
    expect(tooOld.body.error).toBe('INVALID_DATE');

    expect((await api.post('/api/actions/action-core-project/checkin').send({})).status).toBe(200);
    expect((await api.post('/api/actions/action-core-project/checkin').send({})).status).toBe(200);
    const overLimit = await api.post('/api/actions/action-core-project/checkin').send({});
    expect(overLimit.status).toBe(409);
    expect(overLimit.body.error).toBe('DAILY_LIMIT_REACHED');
  });

  it('undoes a check-in and reverses the bucket credit', async () => {
    const checkinRes = await api.post('/api/actions/action-morning-move/checkin').send({});
    const checkinId = checkinRes.body.checkin.id as string;

    const undo = await api.delete(`/api/checkins/${checkinId}`);
    expect(undo.status).toBe(200);
    expect(undo.body.ok).toBe(true);
    const bootstrap = undo.body.bootstrap as BootstrapResponse;
    expect(bootstrap.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(0);
    expect(bootstrap.actions.find((item) => item.id === 'action-morning-move')!.todayCount).toBe(0);
    expect(bootstrap.recentCheckins.some((item) => item.id === checkinId)).toBe(false);
    expect(bootstrap.recentLedger[0]).toMatchObject({
      type: 'checkin_undo',
      amountDelta: -15,
      bucketId: 'general',
      refId: checkinId,
    });
    expect(bootstrap.stats.todayEarned).toBe(0);
    expect(bootstrap.stats.totalEarned).toBe(0);
  });

  it('rejects undo with 409 when the credited balance was already spent', async () => {
    const checkinRes = await api.post('/api/actions/action-morning-move/checkin').send({});
    const checkinId = checkinRes.body.checkin.id as string;

    const wishRes = await api
      .post('/api/wishes')
      .send({ title: '奶茶', price: 15, bucketId: 'general', coolingHours: 0 });
    expect(wishRes.status).toBe(200);
    const redeem = await api.post(`/api/wishes/${wishRes.body.wish.id}/redeem`).send({});
    expect(redeem.status).toBe(200);

    const undo = await api.delete(`/api/checkins/${checkinId}`);
    expect(undo.status).toBe(409);
    expect(undo.body.error).toBe('INSUFFICIENT_BALANCE');

    const after = await api.get('/api/bootstrap');
    expect(after.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(0);
    expect(after.body.recentCheckins.some((item: CheckinRecord) => item.id === checkinId)).toBe(true);
  });

  it('rejects undo of check-ins older than yesterday', async () => {
    ctx.setNow('2026-02-27T04:00:00.000Z');
    const old = await api.post('/api/actions/action-morning-move/checkin').send({});
    expect(old.status).toBe(200);
    ctx.setNow(BASE_CLOCK);

    const undo = await api.delete(`/api/checkins/${old.body.checkin.id}`);
    expect(undo.status).toBe(400);
    expect(undo.body.error).toBe('UNDO_WINDOW_EXPIRED');
  });

  it('awards the weekly bonus once when 5 distinct active days are reached', async () => {
    for (let day = 0; day < 5; day += 1) {
      const res = await api.post('/api/actions/action-morning-move/checkin').send({});
      expect(res.status).toBe(200);
      if (day < 4) {
        expect(res.body.weeklyBonusAwarded).toBeNull();
      } else {
        expect(res.body.weeklyBonusAwarded).toEqual({ weekKey: '2026-W10', amount: 50 });
      }
      if (day < 4) ctx.advanceDays(1);
    }

    const afterBonus = await api.get('/api/bootstrap');
    expect(afterBonus.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(125);
    expect(afterBonus.body.stats.weeklyBonus).toEqual({
      weekKey: '2026-W10',
      activeDays: 5,
      requiredDays: 5,
      bonusAmount: 50,
      claimed: true,
    });
    expect(afterBonus.body.stats.currentStreakDays).toBe(5);
    expect(afterBonus.body.stats.totalEarned).toBe(125);
    expect(afterBonus.body.recentLedger[0]).toMatchObject({
      type: 'weekly_bonus',
      amountDelta: 50,
      shardsDelta: 0,
      bucketId: 'general',
      refId: '2026-W10',
    });

    const extra = await api.post('/api/actions/action-healthy-meal/checkin').send({});
    expect(extra.status).toBe(200);
    expect(extra.body.weeklyBonusAwarded).toBeNull();
    const again = await api.get('/api/bootstrap');
    expect(again.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(125);
    expect(
      (ctx.db.prepare('SELECT COUNT(*) AS count FROM weekly_bonuses').get() as { count: number }).count,
    ).toBe(1);

    ctx.setNow('2026-03-09T04:00:00.000Z');
    const nextWeek = await api.post('/api/actions/action-morning-move/checkin').send({});
    expect(nextWeek.status).toBe(200);
    expect(nextWeek.body.weeklyBonusAwarded).toBeNull();
    expect(nextWeek.body.bootstrap.stats.weeklyBonus).toMatchObject({
      weekKey: '2026-W11',
      activeDays: 1,
      requiredDays: 5,
      claimed: false,
    });
    expect(nextWeek.body.bootstrap.stats.currentStreakDays).toBe(1);
  });

  it('does not award the weekly bonus for multiple check-ins on a single day', async () => {
    expect((await api.post('/api/actions/action-morning-move/checkin').send({})).status).toBe(200);
    expect((await api.post('/api/actions/action-core-project/checkin').send({})).status).toBe(200);
    expect((await api.post('/api/actions/action-core-project/checkin').send({})).status).toBe(200);
    expect((await api.post('/api/actions/action-healthy-meal/checkin').send({})).status).toBe(200);
    const fifth = await api.post('/api/actions/action-healthy-meal/checkin').send({});
    expect(fifth.status).toBe(200);
    expect(fifth.body.weeklyBonusAwarded).toBeNull();
    expect(fifth.body.bootstrap.stats.weeklyBonus.activeDays).toBe(1);
    expect(
      (ctx.db.prepare('SELECT COUNT(*) AS count FROM weekly_bonuses').get() as { count: number }).count,
    ).toBe(0);
  });

  it('supports action CRUD and archiving', async () => {
    const created = await api.post('/api/actions').send({
      title: '拉伸 10 分钟',
      rewardAmount: 5,
      bucketId: 'general',
      goalId: 'goal-weight-demo',
      maxPerDay: 3,
    });
    expect(created.status).toBe(200);
    const action = created.body.action as ActionItem;
    expect(action).toMatchObject({
      title: '拉伸 10 分钟',
      rewardAmount: 5,
      bucketId: 'general',
      goalId: 'goal-weight-demo',
      maxPerDay: 3,
      archived: false,
      todayCount: 0,
      todayCheckinIds: [],
    });

    const patched = await api
      .patch(`/api/actions/${action.id}`)
      .send({ title: '拉伸 15 分钟', rewardAmount: 8, maxPerDay: 2 });
    expect(patched.status).toBe(200);
    expect(patched.body.action).toMatchObject({ title: '拉伸 15 分钟', rewardAmount: 8, maxPerDay: 2 });

    const archived = await api.delete(`/api/actions/${action.id}`);
    expect(archived.status).toBe(200);
    expect(
      archived.body.bootstrap.actions.find((item: ActionItem) => item.id === action.id).archived,
    ).toBe(true);

    const archivedCheckin = await api.post(`/api/actions/${action.id}/checkin`).send({});
    expect(archivedCheckin.status).toBe(409);
    expect(archivedCheckin.body.error).toBe('ACTION_ARCHIVED');

    expect(
      (await api.post('/api/actions').send({ title: '坏行动', rewardAmount: 5, bucketId: 'nope' })).status,
    ).toBe(400);
  });
});

describe('weight logs and stabilization', () => {
  it('does not unlock a milestone for a single-day dip', async () => {
    const res = await api
      .post('/api/goals/goal-weight-demo/weight')
      .send({ weightKg: 71.5, note: '早上称重' });
    expect(res.status).toBe(200);
    expect(res.body.unlockedMilestones).toEqual([]);
    expect(res.body.weightLog).toMatchObject({
      goalId: 'goal-weight-demo',
      logDate: '2026-03-02',
      weightKg: 71.5,
      note: '早上称重',
    });

    const bootstrap = res.body.bootstrap as BootstrapResponse;
    const goal = bootstrap.goals.find((item) => item.id === 'goal-weight-demo')!;
    expect(goal.currentWeight).toBe(71.5);
    expect(goal.stabilization).toEqual({
      nextMilestoneId: 'milestone-weight-72',
      nextMilestoneTitle: '阶段一：稳定在 72kg',
      nextTargetWeight: 72,
      consecutiveQualifyingDays: 1,
      requiredDays: 3,
    });
    expect(bootstrap.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(0);
    expect(bootstrap.stats.shardsBalance).toBe(0);

    ctx.advanceDays(1);
    const rebound = await api.post('/api/goals/goal-weight-demo/weight').send({ weightKg: 73 });
    expect(rebound.status).toBe(200);
    expect(rebound.body.unlockedMilestones).toEqual([]);
    expect(
      rebound.body.bootstrap.goals.find((item: Goal) => item.id === 'goal-weight-demo').stabilization
        .consecutiveQualifyingDays,
    ).toBe(0);
  });

  it('unlocks a weight milestone after 3 distinct qualifying days and never double-awards', async () => {
    const day1 = await api.post('/api/goals/goal-weight-demo/weight').send({ weightKg: 71.9 });
    expect(day1.body.unlockedMilestones).toEqual([]);
    expect(
      day1.body.bootstrap.goals.find((item: Goal) => item.id === 'goal-weight-demo').stabilization
        .consecutiveQualifyingDays,
    ).toBe(1);

    ctx.advanceDays(1);
    const day2 = await api.post('/api/goals/goal-weight-demo/weight').send({ weightKg: 71.6 });
    expect(day2.body.unlockedMilestones).toEqual([]);
    expect(
      day2.body.bootstrap.goals.find((item: Goal) => item.id === 'goal-weight-demo').stabilization
        .consecutiveQualifyingDays,
    ).toBe(2);

    ctx.advanceDays(1);
    const day3 = await api.post('/api/goals/goal-weight-demo/weight').send({ weightKg: 71.2 });
    expect(day3.status).toBe(200);
    expect(day3.body.unlockedMilestones).toHaveLength(1);
    expect(day3.body.unlockedMilestones[0]).toMatchObject({
      id: 'milestone-weight-72',
      completed: true,
      completedAt: '2026-03-04T04:00:00.000Z',
      rewardShards: 1,
      rewardAmount: 100,
    });

    const bootstrap = day3.body.bootstrap as BootstrapResponse;
    expect(bootstrap.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(100);
    expect(bootstrap.stats.shardsBalance).toBe(1);
    expect(bootstrap.recentLedger[0]).toMatchObject({
      type: 'milestone',
      amountDelta: 100,
      shardsDelta: 1,
      refId: 'milestone-weight-72',
    });
    const goal = bootstrap.goals.find((item) => item.id === 'goal-weight-demo')!;
    expect(goal.stabilization).toMatchObject({
      nextMilestoneId: 'milestone-weight-70',
      nextTargetWeight: 70,
      consecutiveQualifyingDays: 0,
      requiredDays: 3,
    });
    expect(goal.milestones.find((item) => item.id === 'milestone-weight-72')!.completed).toBe(true);

    const reLog = await api.post('/api/goals/goal-weight-demo/weight').send({ weightKg: 71.0 });
    expect(reLog.status).toBe(200);
    expect(reLog.body.unlockedMilestones).toEqual([]);
    const after = reLog.body.bootstrap as BootstrapResponse;
    expect(after.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(100);
    expect(after.stats.shardsBalance).toBe(1);
    const logs = after.weightLogs.filter((log) => log.goalId === 'goal-weight-demo');
    expect(logs).toHaveLength(3);
    expect(logs.find((log) => log.logDate === '2026-03-04')!.weightKg).toBe(71);
  });

  it('unlocks multiple weight milestones in order when the latest logs qualify for all', async () => {
    await api.post('/api/goals/goal-weight-demo/weight').send({ weightKg: 68 });
    ctx.advanceDays(1);
    await api.post('/api/goals/goal-weight-demo/weight').send({ weightKg: 68 });
    ctx.advanceDays(1);
    const third = await api.post('/api/goals/goal-weight-demo/weight').send({ weightKg: 68 });
    expect(third.status).toBe(200);
    expect(third.body.unlockedMilestones.map((item: Milestone) => item.id)).toEqual([
      'milestone-weight-72',
      'milestone-weight-70',
      'milestone-weight-68',
    ]);
    const bootstrap = third.body.bootstrap as BootstrapResponse;
    expect(bootstrap.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(450);
    expect(bootstrap.stats.shardsBalance).toBe(6);
    const goal = bootstrap.goals.find((item) => item.id === 'goal-weight-demo')!;
    expect(goal.stabilization).toEqual({
      nextMilestoneId: null,
      nextMilestoneTitle: null,
      nextTargetWeight: null,
      consecutiveQualifyingDays: 0,
      requiredDays: 3,
    });
  });

  it('validates weight range, date window and goal category', async () => {
    expect((await api.post('/api/goals/goal-weight-demo/weight').send({ weightKg: 24 })).status).toBe(400);
    expect((await api.post('/api/goals/goal-weight-demo/weight').send({ weightKg: 301 })).status).toBe(400);
    expect(
      (await api.post('/api/goals/goal-weight-demo/weight').send({ weightKg: 70, date: '2026-03-03' })).status,
    ).toBe(400);
    expect(
      (await api.post('/api/goals/goal-weight-demo/weight').send({ weightKg: 70, date: '2026-01-30' })).status,
    ).toBe(400);
    expect(
      (await api.post('/api/goals/goal-weight-demo/weight').send({ weightKg: 70, date: '2026-01-31' })).status,
    ).toBe(200);

    const wrongCategory = await api.post('/api/goals/goal-project-demo/weight').send({ weightKg: 70 });
    expect(wrongCategory.status).toBe(400);
    expect(wrongCategory.body.error).toBe('INVALID_GOAL_CATEGORY');
    expect((await api.post('/api/goals/missing-goal/weight').send({ weightKg: 70 })).status).toBe(404);
  });
});

describe('goals and milestones', () => {
  it('blocks manual completion of weight milestones', async () => {
    const res = await api.post('/api/milestones/milestone-weight-72/complete').send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('WEIGHT_MILESTONE_LOCKED');
  });

  it('completes project milestones once, awards rewards and blocks duplicates', async () => {
    const first = await api.post('/api/milestones/milestone-project-scope/complete').send({});
    expect(first.status).toBe(200);
    expect(first.body.milestone).toMatchObject({
      id: 'milestone-project-scope',
      completed: true,
      completedAt: '2026-03-02T04:00:00.000Z',
    });
    const bootstrap = first.body.bootstrap as BootstrapResponse;
    expect(bootstrap.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(80);
    expect(bootstrap.stats.shardsBalance).toBe(1);
    expect(bootstrap.recentLedger[0]).toMatchObject({
      type: 'milestone',
      amountDelta: 80,
      shardsDelta: 1,
      refId: 'milestone-project-scope',
    });

    const second = await api.post('/api/milestones/milestone-project-scope/complete').send({});
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('MILESTONE_ALREADY_COMPLETED');

    const after = await api.get('/api/bootstrap');
    expect(after.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(80);
    expect(after.body.stats.shardsBalance).toBe(1);

    const deleteCompleted = await api.delete('/api/milestones/milestone-project-scope');
    expect(deleteCompleted.status).toBe(409);
    expect(deleteCompleted.body.error).toBe('MILESTONE_COMPLETED');
  });

  it('supports goal and milestone CRUD', async () => {
    const created = await api.post('/api/goals').send({
      title: '阅读习惯',
      description: '每天阅读 20 分钟',
      category: 'habit',
      color: 'rose',
      milestones: [{ title: '读完第一本书', rewardShards: 1, rewardAmount: 20 }],
    });
    expect(created.status).toBe(200);
    const goalId = created.body.goal.id as string;
    expect(created.body.goal).toMatchObject({
      title: '阅读习惯',
      description: '每天阅读 20 分钟',
      category: 'habit',
      color: 'rose',
      status: 'active',
    });
    expect(created.body.goal.milestones).toHaveLength(1);
    expect(created.body.goal.milestones[0]).toMatchObject({
      title: '读完第一本书',
      rewardBucketId: 'general',
      completed: false,
    });

    const patched = await api
      .patch(`/api/goals/${goalId}`)
      .send({ title: '阅读习惯养成', status: 'completed' });
    expect(patched.status).toBe(200);
    expect(patched.body.goal).toMatchObject({ title: '阅读习惯养成', status: 'completed' });

    const added = await api
      .post(`/api/goals/${goalId}/milestones`)
      .send({ title: '写一篇读书笔记', rewardShards: 2, rewardAmount: 30 });
    expect(added.status).toBe(200);
    expect(added.body.milestone).toMatchObject({
      goalId,
      rewardBucketId: 'general',
      completed: false,
    });
    const milestoneId = added.body.milestone.id as string;

    const updated = await api
      .patch(`/api/milestones/${milestoneId}`)
      .send({ title: '写两篇读书笔记', rewardAmount: 40 });
    expect(updated.status).toBe(200);
    expect(updated.body.milestone).toMatchObject({ title: '写两篇读书笔记', rewardAmount: 40 });

    const removed = await api.delete(`/api/milestones/${milestoneId}`);
    expect(removed.status).toBe(200);
    expect(
      removed.body.bootstrap.goals.find((goal: Goal) => goal.id === goalId).milestones,
    ).toHaveLength(1);

    const archived = await api.delete(`/api/goals/${goalId}`);
    expect(archived.status).toBe(200);
    expect(archived.body.bootstrap.goals.find((goal: Goal) => goal.id === goalId).status).toBe('archived');

    expect((await api.post('/api/goals').send({ title: '无效目标', category: 'invalid' })).status).toBe(400);
    expect((await api.patch('/api/goals/nope').send({ title: 'x' })).status).toBe(404);
  });
});

describe('buckets and transfers', () => {
  it('supports bucket CRUD', async () => {
    const created = await api
      .post('/api/buckets')
      .send({ name: '旅行基金', icon: 'plane', color: 'sky' });
    expect(created.status).toBe(200);
    expect(created.body.bucket).toMatchObject({
      name: '旅行基金',
      icon: 'plane',
      color: 'sky',
      balance: 0,
      isDefault: false,
      archived: false,
      sortOrder: 4,
    });
    const bucketId = created.body.bucket.id as string;

    const patched = await api.patch(`/api/buckets/${bucketId}`).send({ name: '年度旅行', archived: true });
    expect(patched.status).toBe(200);
    expect(patched.body.bucket).toMatchObject({ name: '年度旅行', archived: true });
    expect(patched.body.bootstrap.buckets).toHaveLength(5);

    expect((await api.patch('/api/buckets/nope').send({ name: 'x' })).status).toBe(404);
    expect((await api.post('/api/buckets').send({ name: '   ' })).status).toBe(400);
  });

  it('transfers between any active buckets without overdraft and blocks archived buckets', async () => {
    await earnGeneral45(api);
    const before = await api.get('/api/bootstrap');
    expect(before.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(45);

    const transfer = await api
      .post('/api/buckets/transfer')
      .send({ fromBucketId: 'general', toBucketId: 'tech', amount: 40 });
    expect(transfer.status).toBe(200);
    expect(transfer.body.ok).toBe(true);
    const bootstrap = transfer.body.bootstrap as BootstrapResponse;
    expect(bootstrap.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(5);
    expect(bootstrap.buckets.find((bucket) => bucket.id === 'tech')!.balance).toBe(40);
    expect(bootstrap.stats.totalBalance).toBe(45);
    expect(bootstrap.stats.totalEarned).toBe(45);
    const transfers = bootstrap.recentLedger.filter((entry) => entry.type === 'transfer');
    expect(transfers).toHaveLength(2);
    expect(transfers.map((entry) => entry.amountDelta).sort((a, b) => a - b)).toEqual([-40, 40]);

    const subTransfer = await api
      .post('/api/buckets/transfer')
      .send({ fromBucketId: 'tech', toBucketId: 'apparel', amount: 10 });
    expect(subTransfer.status).toBe(200);
    expect(subTransfer.body.bootstrap.buckets.find((b: Bucket) => b.id === 'tech')!.balance).toBe(30);
    expect(subTransfer.body.bootstrap.buckets.find((b: Bucket) => b.id === 'apparel')!.balance).toBe(10);
    expect(subTransfer.body.bootstrap.stats.totalBalance).toBe(45);

    // Move back so subsequent assertions see tech=40
    const backTransfer = await api
      .post('/api/buckets/transfer')
      .send({ fromBucketId: 'apparel', toBucketId: 'tech', amount: 10 });
    expect(backTransfer.status).toBe(200);

    const overdraft = await api
      .post('/api/buckets/transfer')
      .send({ fromBucketId: 'general', toBucketId: 'tech', amount: 20 });
    expect(overdraft.status).toBe(409);
    expect(overdraft.body.error).toBe('INSUFFICIENT_BALANCE');

    expect(
      (
        await api
          .post('/api/buckets/transfer')
          .send({ fromBucketId: 'general', toBucketId: 'tech', amount: 0 })
      ).status,
    ).toBe(400);
    expect(
      (
        await api
          .post('/api/buckets/transfer')
          .send({ fromBucketId: 'general', toBucketId: 'tech', amount: -5 })
      ).status,
    ).toBe(400);
    expect(
      (
        await api
          .post('/api/buckets/transfer')
          .send({ fromBucketId: 'general', toBucketId: 'tech', amount: 1.5 })
      ).status,
    ).toBe(400);
    expect(
      (
        await api
          .post('/api/buckets/transfer')
          .send({ fromBucketId: 'general', toBucketId: 'general', amount: 5 })
      ).status,
    ).toBe(400);
    expect(
      (
        await api
          .post('/api/buckets/transfer')
          .send({ fromBucketId: 'general', toBucketId: 'nope', amount: 5 })
      ).status,
    ).toBe(404);

    const archiveWithBalance = await api.patch('/api/buckets/tech').send({ archived: true });
    expect(archiveWithBalance.status).toBe(409);
    expect(archiveWithBalance.body.error).toBe('BUCKET_HAS_BALANCE');
    ctx.db.prepare("UPDATE buckets SET balance = 0 WHERE id = 'tech'").run();
    const archived = await api.patch('/api/buckets/tech').send({ archived: true });
    expect(archived.status).toBe(200);
    const archivedTarget = await api
      .post('/api/buckets/transfer')
      .send({ fromBucketId: 'general', toBucketId: 'tech', amount: 5 });
    expect(archivedTarget.status).toBe(400);
    expect(archivedTarget.body.error).toBe('BUCKET_ARCHIVED');
  });
});

describe('wishlist', () => {
  it('creates wishes with default cooling periods and validates URLs', async () => {
    const cheap = await api.post('/api/wishes').send({ title: '机械键盘', price: 100, bucketId: 'tech' });
    expect(cheap.status).toBe(200);
    expect(cheap.body.wish).toMatchObject({
      title: '机械键盘',
      price: 100,
      bucketId: 'tech',
      shardsRequired: 0,
      coolingHours: 72,
      coolingUntil: '2026-03-05T04:00:00.000Z',
      imageUrl: '',
      productUrl: '',
      note: '',
      status: 'pending',
      redeemedAt: null,
      resistedAt: null,
    });

    const mid = await api.post('/api/wishes').send({ title: '耳机', price: 499, bucketId: 'tech' });
    expect(mid.body.wish.coolingHours).toBe(72);
    const explicit = await api
      .post('/api/wishes')
      .send({ title: '显示器', price: 500, bucketId: 'tech', coolingHours: 24 });
    expect(explicit.body.wish.coolingHours).toBe(24);
    const defaultExpensive = await api
      .post('/api/wishes')
      .send({ title: '相机', price: 500, bucketId: 'tech' });
    expect(defaultExpensive.body.wish.coolingHours).toBe(168);
    expect(defaultExpensive.body.wish.coolingUntil).toBe('2026-03-09T04:00:00.000Z');

    expect(
      (
        await api.post('/api/wishes').send({
          title: '坏图',
          price: 10,
          bucketId: 'general',
          imageUrl: 'javascript:alert(1)',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api.post('/api/wishes').send({
          title: '坏链',
          price: 10,
          bucketId: 'general',
          productUrl: 'ftp://example.com/x',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api.post('/api/wishes').send({
          title: '坏链',
          price: 10,
          bucketId: 'general',
          productUrl: 'not-a-url',
        })
      ).status,
    ).toBe(400);

    const valid = await api.post('/api/wishes').send({
      title: '好链',
      price: 10,
      bucketId: 'general',
      imageUrl: 'https://example.com/a.png',
      productUrl: 'http://example.com/b',
    });
    expect(valid.status).toBe(200);
    expect(valid.body.wish.imageUrl).toBe('https://example.com/a.png');
    expect(valid.body.wish.productUrl).toBe('http://example.com/b');

    expect(
      (await api.post('/api/wishes').send({ title: '无池', price: 10, bucketId: 'nope' })).status,
    ).toBe(400);
  });

  it('enforces the cooling lock, prevents shortening via PATCH, and redeems atomically', async () => {
    await earnGeneral45(api);
    const created = await api
      .post('/api/wishes')
      .send({ title: '新耳机', price: 40, bucketId: 'general', coolingHours: 72 });
    const wish = created.body.wish as WishItem;
    expect(wish.coolingUntil).toBe('2026-03-05T04:00:00.000Z');

    const early = await api.post(`/api/wishes/${wish.id}/redeem`).send({});
    expect(early.status).toBe(409);
    expect(early.body.error).toBe('COOLING_NOT_FINISHED');

    const shortenHours = await api.patch(`/api/wishes/${wish.id}`).send({ coolingHours: 1 });
    expect(shortenHours.status).toBe(200);
    expect(shortenHours.body.wish.coolingUntil).toBe(wish.coolingUntil);
    expect(shortenHours.body.wish.coolingHours).toBe(72);

    const shortenUntil = await api
      .patch(`/api/wishes/${wish.id}`)
      .send({ coolingUntil: '2026-03-02T06:00:00.000Z' });
    expect(shortenUntil.status).toBe(200);
    expect(shortenUntil.body.wish.coolingUntil).toBe(wish.coolingUntil);

    const extend = await api.patch(`/api/wishes/${wish.id}`).send({ coolingHours: 168 });
    expect(extend.status).toBe(200);
    expect(extend.body.wish.coolingUntil).toBe('2026-03-09T04:00:00.000Z');
    expect(extend.body.wish.coolingHours).toBe(168);

    ctx.advanceHours(167);
    const stillLocked = await api.post(`/api/wishes/${wish.id}/redeem`).send({});
    expect(stillLocked.status).toBe(409);
    expect(stillLocked.body.error).toBe('COOLING_NOT_FINISHED');

    ctx.advanceHours(1);
    const redeemed = await api.post(`/api/wishes/${wish.id}/redeem`).send({});
    expect(redeemed.status).toBe(200);
    expect(redeemed.body.wish.status).toBe('redeemed');
    expect(redeemed.body.wish.redeemedAt).toBe(ctx.getNow().toISOString());
    const bootstrap = redeemed.body.bootstrap as BootstrapResponse;
    expect(bootstrap.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(5);
    expect(bootstrap.stats).toMatchObject({
      totalRedeemedAmount: 40,
      totalRedeemedCount: 1,
      totalBalance: 5,
    });
    expect(bootstrap.recentLedger[0]).toMatchObject({
      type: 'redeem',
      amountDelta: -40,
      shardsDelta: 0,
      bucketId: 'general',
      refId: wish.id,
    });

    expect((await api.post(`/api/wishes/${wish.id}/redeem`).send({})).status).toBe(409);
    expect((await api.patch(`/api/wishes/${wish.id}`).send({ title: '改名' })).status).toBe(409);
    expect((await api.delete(`/api/wishes/${wish.id}`)).status).toBe(200);
  });

  it('records resisted wishes as savings and blocks further actions', async () => {
    const first = await api
      .post('/api/wishes')
      .send({ title: '冲动消费 A', price: 200, bucketId: 'tech' });
    const wishId = first.body.wish.id as string;
    const resisted = await api.post(`/api/wishes/${wishId}/resist`).send({});
    expect(resisted.status).toBe(200);
    expect(resisted.body.wish).toMatchObject({
      status: 'resisted',
      resistedAt: '2026-03-02T04:00:00.000Z',
    });
    expect(resisted.body.bootstrap.stats).toMatchObject({
      totalResistedAmount: 200,
      totalResistedCount: 1,
    });

    expect((await api.post(`/api/wishes/${wishId}/redeem`).send({})).status).toBe(409);
    expect((await api.post(`/api/wishes/${wishId}/resist`).send({})).status).toBe(409);
    expect((await api.delete(`/api/wishes/${wishId}`)).status).toBe(200);

    const second = await api
      .post('/api/wishes')
      .send({ title: '冲动消费 B', price: 80, bucketId: 'tech' });
    const secondResist = await api.post(`/api/wishes/${second.body.wish.id}/resist`).send({});
    expect(secondResist.status).toBe(200);
    expect(secondResist.body.bootstrap.stats).toMatchObject({
      totalResistedAmount: 80,
      totalResistedCount: 1,
    });
  });

  it('requires sufficient balance and shards for redemption and deducts both atomically', async () => {
    await earnGeneral45(api);
    expect((await api.post('/api/milestones/milestone-project-scope/complete').send({})).status).toBe(200);

    const before = await api.get('/api/bootstrap');
    expect(before.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(125);
    expect(before.body.stats.shardsBalance).toBe(1);

    const needShards = await api.post('/api/wishes').send({
      title: '大件',
      price: 100,
      bucketId: 'general',
      shardsRequired: 2,
      coolingHours: 0,
    });
    const shardFail = await api.post(`/api/wishes/${needShards.body.wish.id}/redeem`).send({});
    expect(shardFail.status).toBe(409);
    expect(shardFail.body.error).toBe('INSUFFICIENT_SHARDS');

    const tooPricey = await api.post('/api/wishes').send({
      title: '太贵',
      price: 200,
      bucketId: 'general',
      coolingHours: 0,
    });
    const balanceFail = await api.post(`/api/wishes/${tooPricey.body.wish.id}/redeem`).send({});
    expect(balanceFail.status).toBe(409);
    expect(balanceFail.body.error).toBe('INSUFFICIENT_BALANCE');

    const unchanged = await api.get('/api/bootstrap');
    expect(unchanged.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(125);
    expect(unchanged.body.stats.shardsBalance).toBe(1);

    const okWish = await api.post('/api/wishes').send({
      title: '小奖励',
      price: 90,
      bucketId: 'general',
      shardsRequired: 1,
      coolingHours: 0,
    });
    const redeem = await api.post(`/api/wishes/${okWish.body.wish.id}/redeem`).send({});
    expect(redeem.status).toBe(200);
    expect(redeem.body.wish.status).toBe('redeemed');
    const after = redeem.body.bootstrap as BootstrapResponse;
    expect(after.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(35);
    expect(after.stats.shardsBalance).toBe(0);
    expect(after.stats.totalRedeemedAmount).toBe(90);
    expect(after.stats.totalRedeemedCount).toBe(1);
    expect(after.recentLedger[0]).toMatchObject({
      type: 'redeem',
      amountDelta: -90,
      shardsDelta: -1,
    });
  });

  it('deletes pending wishes', async () => {
    const created = await api.post('/api/wishes').send({ title: '待定', price: 10, bucketId: 'general' });
    const wishId = created.body.wish.id as string;
    const removed = await api.delete(`/api/wishes/${wishId}`);
    expect(removed.status).toBe(200);
    expect(removed.body.bootstrap.wishes.some((wish: WishItem) => wish.id === wishId)).toBe(false);
    expect((await api.delete(`/api/wishes/${wishId}`)).status).toBe(404);
  });
});

describe('export, direct game functions and profile seeding', () => {
  it('exports all user data without secrets', async () => {
    await api.post('/api/actions/action-morning-move/checkin').send({});
    const res = await api.get('/api/export');
    expect(res.status).toBe(200);
    for (const key of [
      'buckets',
      'goals',
      'milestones',
      'actions',
      'checkins',
      'weightLogs',
      'wishes',
      'ledger',
      'stats',
    ]) {
      expect(res.body).toHaveProperty(key);
    }
    expect(res.body.checkins).toHaveLength(1);
    expect(res.body.ledger.length).toBeGreaterThanOrEqual(1);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('scrypt$');
    expect(serialized).not.toContain(TEST_PASSWORD_HASH);
  });

  it('exposes game functions that accept an explicit clock', () => {
    const db = openDatabase(':memory:');
    try {
      const now = new Date(BASE_CLOCK);
      const checkin = recordCheckin(db, 'action-morning-move', '2026-03-02', 'direct', now);
      expect(checkin.checkin.checkinDate).toBe('2026-03-02');
      expect(checkin.bootstrap.authRequired).toBe(false);

      const bootstrap = getBootstrap(db, true, now);
      expect(bootstrap.authRequired).toBe(true);
      expect(bootstrap.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(15);

      const undo = undoCheckin(db, checkin.checkin.id, now);
      expect(undo.ok).toBe(true);
      expect(undo.bootstrap.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(0);
    } finally {
      db.close();
    }
  });

  it('applies an external profile JSON', () => {
    const db = openDatabase(':memory:', { seed: false });
    try {
      const result = applyProfile(
        db,
        {
          buckets: [
            { id: 'general', name: '综合额度', isDefault: true, sortOrder: 0 },
            { id: 'travel', name: '旅行基金', color: 'sky', sortOrder: 1 },
          ],
          goals: [
            {
              id: 'goal-1',
              title: '示例目标',
              category: 'project',
              milestones: [
                { id: 'ms-1', title: '示例里程碑', rewardShards: 1, rewardAmount: 10, isMajor: true },
              ],
            },
          ],
          actions: [
            { id: 'act-1', title: '示例行动', rewardAmount: 5, bucketId: 'general', goalId: 'goal-1' },
          ],
        },
        { reset: true, now: new Date(BASE_CLOCK) },
      );
      expect(result).toEqual({ buckets: 2, goals: 1, milestones: 1, actions: 1 });

      const bootstrap = getBootstrap(db, false, new Date(BASE_CLOCK));
      expect(bootstrap.buckets.map((bucket) => bucket.id)).toEqual(['general', 'travel']);
      expect(bootstrap.goals[0].milestones[0]).toMatchObject({
        id: 'ms-1',
        rewardBucketId: 'general',
        isMajor: true,
      });
      expect(bootstrap.actions[0]).toMatchObject({
        id: 'act-1',
        bucketId: 'general',
        goalId: 'goal-1',
      });
    } finally {
      db.close();
    }
  });
});

describe('adversarial review regressions', () => {
  it('reverses weekly bonus atomically when undoing the 5th active day check-in and blocks undo if bonus was spent', async () => {
    const ctx = createTestContext({ authRequired: false });
    try {
      let fifthCheckinId = '';
      for (let day = 0; day < 5; day += 1) {
        if (day > 0) ctx.advanceDays(1);
        const res = await request(ctx.app)
          .post('/api/actions/action-morning-move/checkin')
          .set(CSRF_HEADER)
          .send({});
        expect(res.status).toBe(200);
        if (day === 4) {
          expect(res.body.weeklyBonusAwarded).toEqual({ weekKey: '2026-W10', amount: 50 });
          fifthCheckinId = res.body.checkin.id;
        }
      }

      // Balance is 5 * 15 + 50 = 125
      const beforeUndo = await request(ctx.app).get('/api/bootstrap');
      expect(beforeUndo.body.buckets.find((b: Bucket) => b.id === 'general').balance).toBe(125);
      expect(beforeUndo.body.stats.weeklyBonus.claimed).toBe(true);

      // Undoing the 5th day drops active days to 4 and reverses both +15 and +50
      const undoRes = await request(ctx.app)
        .delete(`/api/checkins/${fifthCheckinId}`)
        .set(CSRF_HEADER);
      expect(undoRes.status).toBe(200);
      expect(undoRes.body.bootstrap.buckets.find((b: Bucket) => b.id === 'general').balance).toBe(60);
      expect(undoRes.body.bootstrap.stats.weeklyBonus.claimed).toBe(false);

      // Re-checking in on day 5 grants the bonus cleanly again (still 125 total, not 225!)
      const reCheckin = await request(ctx.app)
        .post('/api/actions/action-morning-move/checkin')
        .set(CSRF_HEADER)
        .send({});
      expect(reCheckin.status).toBe(200);
      expect(reCheckin.body.weeklyBonusAwarded).toEqual({ weekKey: '2026-W10', amount: 50 });
      expect(reCheckin.body.bootstrap.buckets.find((b: Bucket) => b.id === 'general').balance).toBe(125);

      // Transfer 100 out of general so remaining general balance is 25 (< 15 + 50)
      const transfer = await request(ctx.app)
        .post('/api/buckets/transfer')
        .set(CSRF_HEADER)
        .send({ fromBucketId: 'general', toBucketId: 'tech', amount: 100 });
      expect(transfer.status).toBe(200);

      // Now undoing the 5th check-in must be rejected with 409 because weekly bonus cannot be clawed back
      const blockedUndo = await request(ctx.app)
        .delete(`/api/checkins/${reCheckin.body.checkin.id}`)
        .set(CSRF_HEADER);
      expect(blockedUndo.status).toBe(409);
      expect(blockedUndo.body.error).toBe('INSUFFICIENT_BALANCE');
    } finally {
      ctx.db.close();
    }
  });

  it('requires consecutive calendar days for weight milestone stabilization (gaps reset streak)', async () => {
    const ctx = createTestContext({ authRequired: false });
    try {
      // Log March 2 (71.5), skip March 3, log March 4 (71.4), skip March 5, log March 6 (71.2)
      const r1 = await request(ctx.app)
        .post('/api/goals/goal-weight-demo/weight')
        .set(CSRF_HEADER)
        .send({ weightKg: 71.5, date: '2026-03-02' });
      expect(r1.status).toBe(200);
      expect(r1.body.unlockedMilestones).toHaveLength(0);

      ctx.advanceDays(2);
      const r2 = await request(ctx.app)
        .post('/api/goals/goal-weight-demo/weight')
        .set(CSRF_HEADER)
        .send({ weightKg: 71.4, date: '2026-03-04' });
      expect(r2.status).toBe(200);
      expect(r2.body.unlockedMilestones).toHaveLength(0);

      ctx.advanceDays(2);
      const r3 = await request(ctx.app)
        .post('/api/goals/goal-weight-demo/weight')
        .set(CSRF_HEADER)
        .send({ weightKg: 71.2, date: '2026-03-06' });
      expect(r3.status).toBe(200);
      expect(r3.body.unlockedMilestones).toHaveLength(0);
      const weightGoal = r3.body.bootstrap.goals.find((g: Goal) => g.id === 'goal-weight-demo');
      expect(weightGoal.stabilization.consecutiveQualifyingDays).toBe(1);

      // Now log March 7 and March 8 consecutively -> unlocks 72kg milestone!
      ctx.advanceDays(1);
      await request(ctx.app)
        .post('/api/goals/goal-weight-demo/weight')
        .set(CSRF_HEADER)
        .send({ weightKg: 71.1, date: '2026-03-07' });
      ctx.advanceDays(1);
      const r5 = await request(ctx.app)
        .post('/api/goals/goal-weight-demo/weight')
        .set(CSRF_HEADER)
        .send({ weightKg: 71.0, date: '2026-03-08' });
      expect(r5.status).toBe(200);
      expect(r5.body.unlockedMilestones.map((m: Milestone) => m.id)).toEqual(['milestone-weight-72']);
    } finally {
      ctx.db.close();
    }
  });

  it('bounds LoginRateLimiter memory and sweeps expired entries', () => {
    const limiter = new LoginRateLimiter({ maxAttempts: 3, windowMs: 1000, maxEntries: 5 });
    const t0 = new Date('2026-03-02T00:00:00.000Z');
    for (let i = 0; i < 20; i += 1) {
      limiter.recordFailure(`10.0.0.${i}`, t0);
    }
    expect(limiter.size()).toBeLessThanOrEqual(5);

    const tLater = new Date(t0.getTime() + 2000);
    expect(limiter.isBlocked('10.0.0.19', tLater)).toBe(false);
    limiter.recordFailure('10.0.0.99', tLater);
    expect(limiter.size()).toBe(1);
  });

  it('fails closed on startup when authRequired is enabled without password or hash, and maps trustProxy=true to single hop', () => {
    const db = openDatabase(':memory:');
    try {
      expect(() => createApp({ db, authRequired: true })).toThrow(/AUTH_REQUIRED/);
      const app = createApp({ db, authRequired: false, trustProxy: true });
      expect(app.get('trust proxy')).toBe(1);
    } finally {
      db.close();
    }
  });

  it('archives linked actions when a goal is archived and rejects check-ins for inactive goals', async () => {
    const ctx = createTestContext({ authRequired: false });
    try {
      const archiveRes = await request(ctx.app)
        .delete('/api/goals/goal-project-demo')
        .set(CSRF_HEADER);
      expect(archiveRes.status).toBe(200);
      const linked = archiveRes.body.bootstrap.actions.find((a: ActionItem) => a.id === 'action-core-project');
      expect(linked.archived).toBe(true);

      const checkinRes = await request(ctx.app)
        .post('/api/actions/action-core-project/checkin')
        .set(CSRF_HEADER)
        .send({});
      expect(checkinRes.status).toBe(409);

      // Even if action were unarchived while goal stays completed/archived, check-in must still fail
      ctx.db.prepare('UPDATE actions SET archived = 0 WHERE id = ?').run('action-core-project');
      const blockedByGoal = await request(ctx.app)
        .post('/api/actions/action-core-project/checkin')
        .set(CSRF_HEADER)
        .send({});
      expect(blockedByGoal.status).toBe(409);
      expect(blockedByGoal.body.error).toBe('GOAL_INACTIVE');
    } finally {
      ctx.db.close();
    }
  });

  it('rejects editing completed milestones to keep ledger immutable', async () => {
    const ctx = createTestContext({ authRequired: false });
    try {
      const done = await request(ctx.app)
        .post('/api/milestones/milestone-project-scope/complete')
        .set(CSRF_HEADER)
        .send({});
      expect(done.status).toBe(200);

      const patch = await request(ctx.app)
        .patch('/api/milestones/milestone-project-scope')
        .set(CSRF_HEADER)
        .send({ rewardAmount: 999 });
      expect(patch.status).toBe(409);
      expect(patch.body.error).toBe('MILESTONE_COMPLETED');
    } finally {
      ctx.db.close();
    }
  });
});

describe('v2 schema migration and photo storage', () => {
  it('migrates an existing v1 database in place without losing data and is idempotent', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-quest-v1-'));
    const dbPath = path.join(tempDir, 'life-quest.db');
    try {
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE buckets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          icon TEXT NOT NULL DEFAULT 'wallet',
          color TEXT NOT NULL DEFAULT 'amber',
          balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
          is_default INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE goals (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          category TEXT NOT NULL CHECK (category IN ('weight', 'project', 'habit')),
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'archived')),
          color TEXT NOT NULL DEFAULT 'indigo',
          start_weight REAL,
          target_weight REAL,
          current_weight REAL,
          stabilize_days_required INTEGER NOT NULL DEFAULT 3 CHECK (stabilize_days_required >= 1),
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE milestones (
          id TEXT PRIMARY KEY,
          goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          target_value REAL,
          reward_shards INTEGER NOT NULL DEFAULT 0 CHECK (reward_shards >= 0),
          reward_amount INTEGER NOT NULL DEFAULT 0 CHECK (reward_amount >= 0),
          reward_bucket_id TEXT NOT NULL REFERENCES buckets(id),
          is_major INTEGER NOT NULL DEFAULT 0,
          completed INTEGER NOT NULL DEFAULT 0,
          completed_at TEXT,
          sort_order INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE weight_logs (
          id TEXT PRIMARY KEY,
          goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
          log_date TEXT NOT NULL,
          weight_kg REAL NOT NULL CHECK (weight_kg >= 0),
          note TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          UNIQUE (goal_id, log_date)
        );
        CREATE TABLE ledger (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL CHECK (type IN ('checkin', 'checkin_undo', 'milestone', 'weekly_bonus', 'transfer', 'redeem')),
          amount_delta INTEGER NOT NULL DEFAULT 0,
          shards_delta INTEGER NOT NULL DEFAULT 0,
          bucket_id TEXT REFERENCES buckets(id) ON DELETE SET NULL,
          ref_id TEXT,
          summary TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      legacy
        .prepare(
          "INSERT INTO buckets (id, name, icon, color, balance, is_default, sort_order, archived, created_at) VALUES ('general', '旧额度池', 'wallet', 'amber', 12, 1, 0, 0, '2026-03-01T00:00:00.000Z')",
        )
        .run();
      legacy
        .prepare(
          "INSERT INTO goals (id, title, description, category, status, color, start_weight, target_weight, current_weight, stabilize_days_required, sort_order, created_at) VALUES ('goal-legacy', '旧目标', '', 'weight', 'active', 'emerald', 75, 70, 72, 3, 0, '2026-03-01T00:00:00.000Z')",
        )
        .run();
      legacy
        .prepare(
          "INSERT INTO milestones (id, goal_id, title, target_value, reward_shards, reward_amount, reward_bucket_id, is_major, completed, completed_at, sort_order) VALUES ('ms-legacy', 'goal-legacy', '旧里程碑', 72, 1, 80, 'general', 0, 0, NULL, 0)",
        )
        .run();
      legacy
        .prepare(
          "INSERT INTO weight_logs (id, goal_id, log_date, weight_kg, note, created_at) VALUES ('wl-legacy', 'goal-legacy', '2026-03-01', 72.1, '旧称重', '2026-03-01T00:00:00.000Z')",
        )
        .run();
      legacy
        .prepare(
          "INSERT INTO ledger (id, type, amount_delta, shards_delta, bucket_id, ref_id, summary, created_at) VALUES ('led-legacy', 'checkin', 12, 0, 'general', 'ref-legacy', '旧打卡', '2026-03-01T00:00:00.000Z')",
        )
        .run();
      legacy.close();

      const db = openDatabase(dbPath, { seed: false });
      let milestoneColumnCount = 0;
      try {
        const milestoneColumns = (db.prepare('PRAGMA table_info(milestones)').all() as Array<{ name: string }>).map(
          (row) => row.name,
        );
        milestoneColumnCount = milestoneColumns.length;
        expect(milestoneColumns).toEqual(
          expect.arrayContaining([
            'review_status',
            'submitted_at',
            'submission_note',
            'evidence_url',
            'review_note',
          ]),
        );
        const weightColumns = (db.prepare('PRAGMA table_info(weight_logs)').all() as Array<{ name: string }>).map(
          (row) => row.name,
        );
        expect(weightColumns).toEqual(
          expect.arrayContaining([
            'photo_path',
            'photo_sha256',
            'photo_mime',
            'verification_status',
            'review_note',
            'verified_at',
          ]),
        );
        for (const table of [
          'focus_tasks',
          'radar_projects',
          'escrow_rewards',
          'verification_audits',
          'untracked_spends',
        ]) {
          const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
          expect(row).toBeTruthy();
        }

        const bootstrap = getBootstrap(db, false, new Date(BASE_CLOCK));
        expect(bootstrap.verifierEnabled).toBe(false);
        expect(bootstrap.buckets[0]).toMatchObject({ id: 'general', balance: 12 });
        const goal = bootstrap.goals.find((item) => item.id === 'goal-legacy')!;
        expect(goal.milestones[0]).toMatchObject({
          id: 'ms-legacy',
          reviewStatus: 'idle',
          submittedAt: null,
          submissionNote: '',
          evidenceUrl: '',
          reviewNote: '',
        });
        expect(bootstrap.weightLogs[0]).toMatchObject({
          id: 'wl-legacy',
          hasPhoto: false,
          photoUrl: null,
          verificationStatus: 'verified',
          reviewNote: '',
          verifiedAt: null,
        });
        expect(bootstrap.recentLedger.some((entry) => entry.id === 'led-legacy')).toBe(true);
        expect(bootstrap.stats.monthlyBudget).toMatchObject({
          baseBudgetCap: 1000,
          overflowShardStep: 150,
        });

        // Rebuilt ledger accepts all new v2 types while keeping legacy rows.
        db.prepare(
          "INSERT INTO ledger (id, type, amount_delta, shards_delta, bucket_id, ref_id, summary, created_at) VALUES ('led-v2', 'overflow_shard', 0, 1, 'general', 'ms-legacy', '迁移测试', '2026-03-02T00:00:00.000Z')",
        ).run();
        const overflowEntry = db.prepare("SELECT * FROM ledger WHERE id = 'led-v2'").get() as
          | { type: string; shards_delta: number }
          | undefined;
        expect(overflowEntry).toMatchObject({ type: 'overflow_shard', shards_delta: 1 });
        expect((db.prepare("SELECT COUNT(*) AS count FROM ledger WHERE id = 'led-legacy'").get() as { count: number }).count).toBe(1);
      } finally {
        db.close();
      }

      const reopened = openDatabase(dbPath, { seed: false });
      try {
        const columnsAfter = (reopened.prepare('PRAGMA table_info(milestones)').all() as Array<{ name: string }>).length;
        expect(columnsAfter).toBe(milestoneColumnCount);
        expect((reopened.prepare("SELECT COUNT(*) AS count FROM ledger WHERE type IN ('overflow_shard')").get() as { count: number }).count).toBe(1);
        expect(
          (reopened.prepare('SELECT COUNT(*) AS count FROM milestones WHERE id = ?').get('ms-legacy') as { count: number })
            .count,
        ).toBe(1);
      } finally {
        reopened.close();
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('persists uploaded photos under <DATA_DIR>/uploads and serves them from disk', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-quest-uploads-'));
    const dbPath = path.join(tempDir, 'life-quest.db');
    let diskDb: Db | null = null;
    try {
      diskDb = openDatabase(dbPath, { seed: true, now: new Date(BASE_CLOCK) });
      const app = createApp({
        db: diskDb,
        authRequired: false,
        verifierApiKey: '',
        cookieSecure: false,
        trustProxy: false,
        now: () => new Date(BASE_CLOCK),
        serveStatic: false,
      });
      const bytes = pngBuffer(77);
      const logged = await request(app)
        .post('/api/goals/goal-weight-demo/weight')
        .set(CSRF_HEADER)
        .send({ weightKg: 71.5, photoBase64: photoDataUrl(bytes) });
      expect(logged.status).toBe(200);
      expect(logged.body.weightLog).toMatchObject({ verificationStatus: 'verified', hasPhoto: true });

      const uploadsDir = path.join(tempDir, 'uploads');
      const files = fs.readdirSync(uploadsDir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^[0-9a-f]{64}\.png$/);
      expect(fs.readFileSync(path.join(uploadsDir, files[0])).equals(bytes)).toBe(true);

      const served = await request(app)
        .get(`/api/weight-logs/${logged.body.weightLog.id}/photo`)
        .buffer(true)
        .parse(binaryParser);
      expect(served.status).toBe(200);
      expect(served.headers['content-type']).toContain('image/png');
      expect(Buffer.compare(served.body, bytes)).toBe(0);
    } finally {
      if (diskDb?.open) diskDb.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('v4.2 evidence screenshots', () => {
  interface DiskEvidenceContext extends TestContext {
    tempDir: string;
  }

  function createDiskEvidenceContext(): DiskEvidenceContext {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-quest-evidence-'));
    const db = openDatabase(path.join(tempDir, 'life-quest.db'), {
      seed: true,
      now: new Date(BASE_CLOCK),
    });
    return {
      ...createTestContext({ db, verifierApiKey: VERIFIER_KEY }),
      tempDir,
    };
  }

  it('stores valid focus task and milestone photos and serves them to player and verifier', async () => {
    const vctx = createDiskEvidenceContext();
    try {
      const vapi = verifierApi(vctx);
      const playerCookie = await login(vctx);
      const player = authed(vctx, playerCookie);

      const created = await vapi.post('/api/verifier/goals').send({
        title: '截图验收目标',
        category: 'project',
        milestones: [{ title: '交付截图', rewardAmount: 20 }],
      });
      expect(created.status).toBe(200);
      const milestoneId = (created.body.goal.milestones as Milestone[])[0].id;

      const synced = await vapi.post('/api/verifier/sync-projects').send({
        projects: [],
        focusTasks: [
          {
            externalId: 'task-evidence-photo',
            title: '上传验收截图',
            priorityScore: 80,
            baseRewardAmount: 20,
          },
        ],
      });
      expect(synced.status).toBe(200);
      const taskId = (synced.body.bootstrap.focusTasks as FocusTask[])[0].id;

      const milestoneBytes = pngBuffer(701);
      const taskBytes = pngBuffer(702);
      const milestoneSubmitted = await player
        .post(`/api/milestones/${milestoneId}/submit`)
        .send({ note: '里程碑截图', photoBase64: photoDataUrl(milestoneBytes) });
      expect(milestoneSubmitted.status).toBe(200);
      expect(milestoneSubmitted.body.milestone).toMatchObject({
        hasEvidencePhoto: true,
        evidencePhotoUrl: `/api/milestones/${encodeURIComponent(milestoneId)}/photo`,
      });

      const taskSubmitted = await player
        .post(`/api/focus-tasks/${taskId}/submit`)
        .send({ note: '任务截图', photoBase64: photoDataUrl(taskBytes) });
      expect(taskSubmitted.status).toBe(200);
      expect(taskSubmitted.body.focusTask).toMatchObject({
        hasEvidencePhoto: true,
        evidencePhotoUrl: `/api/focus-tasks/${encodeURIComponent(taskId)}/photo`,
      });

      const uploadsDir = path.join(vctx.tempDir, 'uploads');
      const files = fs.readdirSync(uploadsDir).sort();
      expect(files).toEqual([
        expect.stringMatching(/^evidence-focus-task-[0-9a-f-]{36}\.png$/),
        expect.stringMatching(/^evidence-milestone-[0-9a-f-]{36}\.png$/),
      ]);
      for (const fileName of files) {
        expect(path.basename(fileName)).toBe(fileName);
      }

      const milestoneRow = vctx.db
        .prepare('SELECT evidence_photo_path, evidence_photo_sha256, evidence_photo_mime FROM milestones WHERE id = ?')
        .get(milestoneId) as { evidence_photo_path: string; evidence_photo_sha256: string; evidence_photo_mime: string };
      expect(milestoneRow.evidence_photo_path).toContain(path.join(vctx.tempDir, 'uploads'));
      expect(milestoneRow.evidence_photo_mime).toBe('image/png');
      expect(milestoneRow.evidence_photo_sha256).toHaveLength(64);

      expect((await request(vctx.app).get(`/api/milestones/${milestoneId}/photo`)).status).toBe(401);
      expect((await request(vctx.app).get(`/api/focus-tasks/${taskId}/photo`)).status).toBe(401);

      for (const [url, bytes] of [
        [`/api/milestones/${milestoneId}/photo`, milestoneBytes],
        [`/api/focus-tasks/${taskId}/photo`, taskBytes],
      ] as const) {
        const playerPhoto = await request(vctx.app)
          .get(url)
          .set('Cookie', playerCookie)
          .buffer(true)
          .parse(binaryParser);
        expect(playerPhoto.status).toBe(200);
        expect(playerPhoto.headers['x-content-type-options']).toBe('nosniff');
        expect(playerPhoto.headers['cache-control']).toBe('private, no-store');
        expect(playerPhoto.headers['content-type']).toContain('image/png');
        expect(Buffer.compare(playerPhoto.body, bytes)).toBe(0);

        const verifierPhoto = await vapi
          .get(url.replace('/api/', '/api/verifier/'))
          .buffer(true)
          .parse(binaryParser);
        expect(verifierPhoto.status).toBe(200);
        expect(verifierPhoto.headers['x-content-type-options']).toBe('nosniff');
        expect(verifierPhoto.headers['cache-control']).toBe('private, no-store');
        expect(Buffer.compare(verifierPhoto.body, bytes)).toBe(0);
      }

      const pending = await vapi.get('/api/verifier/pending');
      expect(pending.status).toBe(200);
      expect(
        (pending.body.pendingMilestones as Milestone[]).find((milestone) => milestone.id === milestoneId),
      ).toMatchObject({ hasEvidencePhoto: true });
      expect(
        (pending.body.pendingFocusTasks as FocusTask[]).find((task) => task.id === taskId),
      ).toMatchObject({ hasEvidencePhoto: true });
    } finally {
      vctx.db.close();
      fs.rmSync(vctx.tempDir, { recursive: true, force: true });
    }
  });

  it('rejects fake image bytes and duplicate screenshots across record types', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const playerCookie = await login(vctx);
      const player = authed(vctx, playerCookie);

      const created = await vapi.post('/api/verifier/goals').send({
        title: '防重用目标',
        category: 'project',
        milestones: [{ title: '防重里程碑', rewardAmount: 20 }],
      });
      expect(created.status).toBe(200);
      const milestoneId = (created.body.goal.milestones as Milestone[])[0].id;
      const synced = await vapi.post('/api/verifier/sync-projects').send({
        projects: [],
        focusTasks: [
          {
            externalId: 'task-duplicate-photo',
            title: '防重任务',
            priorityScore: 70,
            baseRewardAmount: 20,
          },
        ],
      });
      expect(synced.status).toBe(200);
      const taskId = (synced.body.bootstrap.focusTasks as FocusTask[])[0].id;

      const fakePng = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(25),
      ]);
      const invalid = await player
        .post(`/api/focus-tasks/${taskId}/submit`)
        .send({ photoBase64: photoDataUrl(fakePng) });
      expect(invalid.status).toBe(400);
      expect(invalid.body.error).toBe('INVALID_PHOTO');

      const sharedBytes = pngBuffer(801);
      const weight = await player.post('/api/goals/goal-weight-demo/weight').send({
        weightKg: 71.5,
        photoBase64: photoDataUrl(sharedBytes),
      });
      expect(weight.status).toBe(200);

      const duplicateMilestone = await player
        .post(`/api/milestones/${milestoneId}/submit`)
        .send({ photoBase64: photoDataUrl(sharedBytes) });
      expect(duplicateMilestone.status).toBe(409);
      expect(duplicateMilestone.body.error).toBe('DUPLICATE_PHOTO');
      expect(duplicateMilestone.body.message).toBe('这张截图已在其他记录中使用过，请提交本次新的凭证截图');

      const duplicateTask = await player
        .post(`/api/focus-tasks/${taskId}/submit`)
        .send({ photoBase64: photoDataUrl(sharedBytes) });
      expect(duplicateTask.status).toBe(409);
      expect(duplicateTask.body.error).toBe('DUPLICATE_PHOTO');
    } finally {
      vctx.db.close();
    }
  });

  it('keeps evidence photos optional and preserves them on resubmission without a new photo', async () => {
    const vctx = createDiskEvidenceContext();
    try {
      const vapi = verifierApi(vctx);
      const playerCookie = await login(vctx);
      const player = authed(vctx, playerCookie);

      const created = await vapi.post('/api/verifier/goals').send({
        title: '可选截图目标',
        category: 'project',
        milestones: [
          { title: '无图里程碑', rewardAmount: 10 },
          { title: '保留截图里程碑', rewardAmount: 10 },
        ],
      });
      expect(created.status).toBe(200);
      const milestones = created.body.goal.milestones as Milestone[];
      const synced = await vapi.post('/api/verifier/sync-projects').send({
        projects: [],
        focusTasks: [
          { externalId: 'task-no-photo', title: '无图任务', priorityScore: 50, baseRewardAmount: 10 },
          { externalId: 'task-keep-photo', title: '保留截图任务', priorityScore: 60, baseRewardAmount: 10 },
        ],
      });
      expect(synced.status).toBe(200);
      const tasks = synced.body.bootstrap.focusTasks as FocusTask[];
      const optionalTask = tasks.find((task) => task.externalId === 'task-no-photo')!;
      const preservedTask = tasks.find((task) => task.externalId === 'task-keep-photo')!;

      const optionalTaskSubmitted = await player
        .post(`/api/focus-tasks/${optionalTask.id}/submit`)
        .send({ note: '文字说明' });
      expect(optionalTaskSubmitted.status).toBe(200);
      expect(optionalTaskSubmitted.body.focusTask).toMatchObject({
        hasEvidencePhoto: false,
        evidencePhotoUrl: null,
      });

      const optionalMilestoneSubmitted = await player
        .post(`/api/milestones/${milestones[0].id}/submit`)
        .send({ note: '文字说明' });
      expect(optionalMilestoneSubmitted.status).toBe(200);
      expect(optionalMilestoneSubmitted.body.milestone).toMatchObject({
        hasEvidencePhoto: false,
        evidencePhotoUrl: null,
      });

      const preservedTaskSubmitted = await player
        .post(`/api/focus-tasks/${preservedTask.id}/submit`)
        .send({ photoBase64: photoDataUrl(pngBuffer(901)) });
      expect(preservedTaskSubmitted.status).toBe(200);
      const withdrawn = await player.post(`/api/focus-tasks/${preservedTask.id}/withdraw`).send({});
      expect(withdrawn.status).toBe(200);
      const resubmittedTask = await player
        .post(`/api/focus-tasks/${preservedTask.id}/submit`)
        .send({ note: '补充后重新提交' });
      expect(resubmittedTask.status).toBe(200);
      expect(resubmittedTask.body.focusTask).toMatchObject({
        hasEvidencePhoto: true,
        evidencePhotoUrl: `/api/focus-tasks/${encodeURIComponent(preservedTask.id)}/photo`,
      });

      const preservedMilestoneSubmitted = await player
        .post(`/api/milestones/${milestones[1].id}/submit`)
        .send({ photoBase64: photoDataUrl(pngBuffer(902)) });
      expect(preservedMilestoneSubmitted.status).toBe(200);
      const rejected = await vapi
        .post(`/api/verifier/milestones/${milestones[1].id}/reject`)
        .send({ reason: '请补充说明' });
      expect(rejected.status).toBe(200);
      const resubmittedMilestone = await player
        .post(`/api/milestones/${milestones[1].id}/submit`)
        .send({ note: '已补充说明' });
      expect(resubmittedMilestone.status).toBe(200);
      expect(resubmittedMilestone.body.milestone).toMatchObject({
        hasEvidencePhoto: true,
        evidencePhotoUrl: `/api/milestones/${encodeURIComponent(milestones[1].id)}/photo`,
      });
    } finally {
      vctx.db.close();
      fs.rmSync(vctx.tempDir, { recursive: true, force: true });
    }
  });

  it('enforces symmetric photo dedup, stale submission locks, legacy URL sanitization, in-memory metadata, and orphan cleanup', async () => {
    // 1. In-memory DB: hasEvidencePhoto is true and photo is retrievable, plus symmetric dedup focus_task -> weight_log
    const memCtx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(memCtx);
      const playerCookie = await login(memCtx);
      const player = authed(memCtx, playerCookie);

      const synced = await vapi.post('/api/verifier/sync-projects').send({
        projects: [],
        focusTasks: [
          { externalId: 'task-mem-1', title: '内存截图任务', priorityScore: 80, baseRewardAmount: 40 },
        ],
      });
      const taskId = (synced.body.bootstrap.focusTasks as FocusTask[]).find(
        (t) => t.externalId === 'task-mem-1',
      )!.id;

      const sharedPng = pngBuffer(951);
      const submitted1 = await player
        .post(`/api/focus-tasks/${taskId}/submit`)
        .send({ note: '首次提交', photoBase64: photoDataUrl(sharedPng) });
      expect(submitted1.status).toBe(200);
      expect(submitted1.body.focusTask.hasEvidencePhoto).toBe(true);
      expect(submitted1.body.focusTask.evidencePhotoUrl).toBe(`/api/focus-tasks/${encodeURIComponent(taskId)}/photo`);
      const photoRes = await vapi.get(`/api/verifier/focus-tasks/${taskId}/photo`);
      expect(photoRes.status).toBe(200);

      // Symmetric dedup: same screenshot cannot be reused as weight evidence
      const dupWeight = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 74.5, photoBase64: photoDataUrl(sharedPng) });
      expect(dupWeight.status).toBe(409);
      expect(dupWeight.body.error).toBe('DUPLICATE_PHOTO');

      // Stale focus-task verdict after withdraw + resubmit is blocked by expectedSubmittedAt
      const firstSubmittedAt = submitted1.body.focusTask.submittedAt as string;
      expect((await player.post(`/api/focus-tasks/${taskId}/withdraw`).send({})).status).toBe(200);
      const submitted2 = await player
        .post(`/api/focus-tasks/${taskId}/submit`)
        .send({ note: '重新提交' });
      expect(submitted2.status).toBe(200);
      expect(submitted2.body.focusTask.submittedAt).not.toBe(firstSubmittedAt);

      const staleFocusApprove = await vapi.post(`/api/verifier/focus-tasks/${taskId}/approve`).send({
        evidenceType: 'screenshot',
        evidenceSummary: '旧裁决',
        expectedSubmittedAt: firstSubmittedAt,
      });
      expect(staleFocusApprove.status).toBe(409);
      expect(staleFocusApprove.body.error).toBe('STALE_SUBMISSION');

      // Milestone non-pending and stale expectedSubmittedAt blocked
      const created = await vapi.post('/api/verifier/goals').send({
        title: '状态锁目标',
        category: 'project',
        milestones: [{ title: '阶段一', rewardAmount: 60 }],
      });
      const milestoneId = (created.body.goal.milestones as Milestone[])[0].id;

      // Idle milestone cannot be approved or rejected
      expect(
        (
          await vapi.post(`/api/verifier/milestones/${milestoneId}/approve`).send({
            evidenceType: 'git',
            evidenceSummary: '未提交',
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await vapi.post(`/api/verifier/milestones/${milestoneId}/reject`).send({
            reason: '未提交',
          })
        ).status,
      ).toBe(409);

      const msSub1 = await player.post(`/api/milestones/${milestoneId}/submit`).send({ note: '第一版' });
      const msSub1At = msSub1.body.milestone.submittedAt as string;
      expect(
        (await vapi.post(`/api/verifier/milestones/${milestoneId}/reject`).send({ reason: '补充' })).status,
      ).toBe(200);
      // Rejected milestone cannot be approved directly
      expect(
        (
          await vapi.post(`/api/verifier/milestones/${milestoneId}/approve`).send({
            evidenceType: 'git',
            evidenceSummary: '已驳回不能直接通过',
          })
        ).status,
      ).toBe(409);
      const msSub2 = await player.post(`/api/milestones/${milestoneId}/submit`).send({ note: '第二版' });
      expect(msSub2.body.milestone.submittedAt).not.toBe(msSub1At);
      const staleMsApprove = await vapi.post(`/api/verifier/milestones/${milestoneId}/approve`).send({
        evidenceType: 'git',
        evidenceSummary: '旧版本裁决',
        expectedSubmittedAt: msSub1At,
      });
      expect(staleMsApprove.status).toBe(409);
      expect(staleMsApprove.body.error).toBe('STALE_SUBMISSION');

      // Weight log non-pending and stale expectedCreatedAt blocked
      const w1 = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 74.1, photoBase64: photoDataUrl(pngBuffer(952)) });
      const w1Id = w1.body.weightLog.id as string;
      const w1CreatedAt = w1.body.weightLog.createdAt as string;
      const w2 = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 74.0, photoBase64: photoDataUrl(pngBuffer(953)) });
      expect(w2.body.weightLog.id).toBe(w1Id);
      expect(w2.body.weightLog.createdAt).not.toBe(w1CreatedAt);
      const staleWeightApprove = await vapi.post(`/api/verifier/weight-logs/${w1Id}/approve`).send({
        verifiedWeightKg: 74.1,
        expectedCreatedAt: w1CreatedAt,
      });
      expect(staleWeightApprove.status).toBe(409);
      expect(staleWeightApprove.body.error).toBe('STALE_SUBMISSION');
      const freshWeightReject = await vapi.post(`/api/verifier/weight-logs/${w1Id}/reject`).send({
        reason: '照片模糊',
        expectedCreatedAt: w2.body.weightLog.createdAt,
      });
      expect(freshWeightReject.status).toBe(200);
      // Already rejected weight log cannot be approved
      expect(
        (await vapi.post(`/api/verifier/weight-logs/${w1Id}/approve`).send({ verifiedWeightKg: 74.0 })).status,
      ).toBe(409);

      // Legacy credential-bearing evidence_url (including second '?' in query/fragment) is sanitized
      memCtx.db
        .prepare("UPDATE focus_tasks SET evidence_url = 'https://example.com/doc?access_token=dummy&next=/view?page=2' WHERE id = ?")
        .run(taskId);
      memCtx.db
        .prepare("UPDATE milestones SET evidence_url = 'https://example.com/doc#access_token=dummy&next=/view?page=2' WHERE id = ?")
        .run(milestoneId);
      const pending = await vapi.get('/api/verifier/pending');
      expect(pending.status).toBe(200);
      const pendingTask = (pending.body.pendingFocusTasks as FocusTask[]).find((t) => t.id === taskId)!;
      const pendingMs = (pending.body.pendingMilestones as Milestone[]).find((m) => m.id === milestoneId)!;
      expect(pendingTask.evidenceUrl).toBe('');
      expect(pendingMs.evidenceUrl).toBe('');
    } finally {
      memCtx.db.close();
    }

    // 2. Disk-backed DB: replacing an evidence photo unlinks the superseded file
    const diskCtx = createDiskEvidenceContext();
    try {
      const vapi = verifierApi(diskCtx);
      const playerCookie = await login(diskCtx);
      const player = authed(diskCtx, playerCookie);
      const synced = await vapi.post('/api/verifier/sync-projects').send({
        projects: [],
        focusTasks: [
          { externalId: 'task-orphan', title: '替换截图任务', priorityScore: 70, baseRewardAmount: 20 },
        ],
      });
      const taskId = (synced.body.bootstrap.focusTasks as FocusTask[]).find(
        (t) => t.externalId === 'task-orphan',
      )!.id;
      await player
        .post(`/api/focus-tasks/${taskId}/submit`)
        .send({ photoBase64: photoDataUrl(pngBuffer(961)) });
      const firstPath = (
        diskCtx.db.prepare('SELECT evidence_photo_path FROM focus_tasks WHERE id = ?').get(taskId) as {
          evidence_photo_path: string;
        }
      ).evidence_photo_path;
      expect(fs.existsSync(firstPath)).toBe(true);

      await player.post(`/api/focus-tasks/${taskId}/withdraw`).send({});
      await player
        .post(`/api/focus-tasks/${taskId}/submit`)
        .send({ photoBase64: photoDataUrl(pngBuffer(962)) });
      const secondPath = (
        diskCtx.db.prepare('SELECT evidence_photo_path FROM focus_tasks WHERE id = ?').get(taskId) as {
          evidence_photo_path: string;
        }
      ).evidence_photo_path;
      expect(secondPath).not.toBe(firstPath);
      expect(fs.existsSync(secondPath)).toBe(true);
      expect(fs.existsSync(firstPath)).toBe(false);
    } finally {
      diskCtx.db.close();
      fs.rmSync(diskCtx.tempDir, { recursive: true, force: true });
    }
  });
});

describe('v2 monthly base budget cap and revenue', () => {
  it('caps base cash at 1000 CNY, converts overflow into shards without value loss, and lets revenue bypass the cap', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const playerCookie = await login(vctx);
      const player = authed(vctx, playerCookie);

      const created = await vapi.post('/api/verifier/goals').send({
        title: '大额交付目标',
        category: 'project',
        milestones: [
          { title: '交付一', rewardAmount: 600 },
          { title: '交付二', rewardAmount: 600 },
          { title: '交付三', rewardAmount: 600 },
        ],
      });
      expect(created.status).toBe(200);
      const milestones = created.body.goal.milestones as Milestone[];
      expect(milestones).toHaveLength(3);

      const approve = async (milestoneId: string) => {
        const submitted = await player.post(`/api/milestones/${milestoneId}/submit`).send({ note: '已交付' });
        expect(submitted.status).toBe(200);
        const approved = await vapi.post(`/api/verifier/milestones/${milestoneId}/approve`).send({
          evidenceType: 'delivery',
          evidenceSummary: '已验收',
          splitRelease: false,
          verifiedBy: 'verifier-1',
        });
        expect(approved.status).toBe(200);
        return approved.body.bootstrap as BootstrapResponse;
      };

      let bs = await approve(milestones[0].id);
      expect(bs.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(600);
      expect(bs.stats.monthlyBudget).toEqual({
        monthKey: '2026-03',
        baseBudgetCap: 1000,
        baseEarned: 600,
        revenueEarned: 0,
        overflowCredit: 0,
        overflowShardStep: 150,
      });
      expect(bs.stats.shardsBalance).toBe(0);

      bs = await approve(milestones[1].id);
      expect(bs.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(1000);
      expect(bs.stats.monthlyBudget).toMatchObject({
        baseEarned: 1000,
        revenueEarned: 0,
        overflowCredit: 50,
      });
      expect(bs.stats.shardsBalance).toBe(1);
      expect(bs.recentLedger.some((entry) => entry.type === 'overflow_shard' && entry.shardsDelta === 1)).toBe(true);

      bs = await approve(milestones[2].id);
      expect(bs.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(1000);
      expect(bs.stats.monthlyBudget).toMatchObject({
        baseEarned: 1000,
        revenueEarned: 0,
        overflowCredit: 50,
      });
      expect(bs.stats.shardsBalance).toBe(5);
      expect(bs.stats.totalEarned).toBe(1000);
      // 1800 CNY base earnings = 1000 cash + 5 shards (750) + 50 overflow credit.

      const revenue = await vapi.post('/api/verifier/revenue').send({
        source: 'freelance-delivery',
        netRevenue: 10000,
        commissionRate: 0.12,
        bucketId: 'tech',
        summary: '接单抽成',
        verifiedBy: 'verifier-1',
      });
      expect(revenue.status).toBe(200);
      expect(revenue.body.awardedAmount).toBe(1200);
      const revenueBs = revenue.body.bootstrap as BootstrapResponse;
      expect(revenueBs.buckets.find((bucket) => bucket.id === 'tech')!.balance).toBe(1200);
      expect(revenueBs.stats.monthlyBudget).toMatchObject({
        baseBudgetCap: 1000,
        baseEarned: 1000,
        revenueEarned: 1200,
        overflowCredit: 50,
      });
      expect(revenueBs.recentLedger[0]).toMatchObject({
        type: 'revenue',
        amountDelta: 1200,
        shardsDelta: 0,
        bucketId: 'tech',
      });
      expect(revenueBs.stats.totalEarned).toBe(2200);
      expect(revenueBs.stats.shardsBalance).toBe(5);

      // Cap is configurable via settings.
      vctx.db
        .prepare(
          "INSERT INTO settings (key, value) VALUES ('monthly_base_budget_cap', '2500') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run();
      const recapped = await player.get('/api/bootstrap');
      expect(recapped.body.stats.monthlyBudget.baseBudgetCap).toBe(2500);
      expect(recapped.body.stats.monthlyBudget.baseEarned).toBe(1000);
    } finally {
      vctx.db.close();
    }
  });
});

describe('v2 verifier isolation and escrow', () => {
  it('enforces bearer auth, blocks player inflation/direct completion, and handles 70/30 escrow + audits', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const playerCookie = await login(vctx);
      const player = authed(vctx, playerCookie);

      const bootstrap = await player.get('/api/bootstrap');
      expect(bootstrap.body.verifierEnabled).toBe(true);

      expect((await request(vctx.app).get('/api/verifier/pending')).status).toBe(401);
      expect(
        (
          await request(vctx.app)
            .get('/api/verifier/pending')
            .set('Authorization', 'Bearer definitely-wrong')
        ).status,
      ).toBe(401);
      expect((await request(vctx.app).post('/api/verifier/escrow/release').send({})).status).toBe(401);

      const pendingEmpty = await vapi.get('/api/verifier/pending');
      expect(pendingEmpty.status).toBe(200);
      expect(pendingEmpty.body).toEqual({
        pendingMilestones: [],
        pendingWeightLogs: [],
        pendingFocusTasks: [],
        unreleasedEscrow: [],
      });

      const directComplete = await player.post('/api/milestones/milestone-project-scope/complete').send({});
      expect(directComplete.status).toBe(403);
      expect(directComplete.body.error).toBe('VERIFIER_REQUIRED');

      const raiseAmount = await player
        .patch('/api/milestones/milestone-project-scope')
        .send({ rewardAmount: 200 });
      expect(raiseAmount.status).toBe(403);
      expect(raiseAmount.body.error).toBe('VERIFIER_REQUIRED');
      const raiseShards = await player
        .patch('/api/milestones/milestone-project-scope')
        .send({ rewardShards: 5 });
      expect(raiseShards.status).toBe(403);
      const lowerMilestone = await player
        .patch('/api/milestones/milestone-project-scope')
        .send({ rewardAmount: 70 });
      expect(lowerMilestone.status).toBe(403);
      expect(lowerMilestone.body.error).toBe('VERIFIER_REQUIRED');
      const refereeLower = await request(vctx.app)
        .patch('/api/verifier/milestones/milestone-project-scope')
        .set('Authorization', `Bearer ${VERIFIER_KEY}`)
        .send({ rewardAmount: 70 });
      expect(refereeLower.status).toBe(200);

      const overCapAction = await player
        .post('/api/actions')
        .send({ title: '超额行动', rewardAmount: 31, bucketId: 'general' });
      expect(overCapAction.status).toBe(403);
      expect(overCapAction.body.error).toBe('VERIFIER_REQUIRED');
      const cappedAction = await player
        .post('/api/actions')
        .send({ title: '上限行动', rewardAmount: 30, bucketId: 'general' });
      expect(cappedAction.status).toBe(403);
      expect(cappedAction.body.error).toBe('VERIFIER_REQUIRED');
      const raiseAction = await player
        .patch('/api/actions/action-morning-move')
        .send({ rewardAmount: 20 });
      expect(raiseAction.status).toBe(403);
      expect(raiseAction.body.error).toBe('VERIFIER_REQUIRED');
      const lowerAction = await player
        .patch('/api/actions/action-morning-move')
        .send({ rewardAmount: 10 });
      expect(lowerAction.status).toBe(403);
      expect(lowerAction.body.error).toBe('VERIFIER_REQUIRED');

      const submitted = await player
        .post('/api/milestones/milestone-project-build/submit')
        .send({ note: '核心功能完成', evidenceUrl: 'https://example.com/pr/1' });
      expect(submitted.status).toBe(200);
      expect(submitted.body.milestone).toMatchObject({
        reviewStatus: 'pending_review',
        submissionNote: '核心功能完成',
        evidenceUrl: 'https://example.com/pr/1',
        submittedAt: vctx.getNow().toISOString(),
      });

      const pending = await vapi.get('/api/verifier/pending');
      expect(pending.body.pendingMilestones.map((item: Milestone) => item.id)).toEqual([
        'milestone-project-build',
      ]);

      const approveBody = {
        evidenceType: 'ci-log',
        evidenceSummary: 'All tests green',
        evidenceHash: 'abc123',
        verifiedBy: 'verifier-1',
      };
      const approved = await vapi
        .post('/api/verifier/milestones/milestone-project-build/approve')
        .send(approveBody);
      expect(approved.status).toBe(200);
      expect(approved.body.milestone).toMatchObject({
        id: 'milestone-project-build',
        completed: true,
        reviewStatus: 'approved',
      });
      expect(approved.body.escrow).toMatchObject({
        sourceType: 'milestone',
        refId: 'milestone-project-build',
        amount: 30,
        releaseAt: '2026-03-04T04:00:00.000Z',
        releasedAt: null,
      });
      let bs = approved.body.bootstrap as BootstrapResponse;
      expect(bs.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(70);
      expect(bs.stats.escrowBalance).toBe(30);
      expect(bs.unreleasedEscrow).toHaveLength(1);
      expect(bs.stats.shardsBalance).toBe(2);
      expect(bs.recentLedger[0]).toMatchObject({
        type: 'milestone',
        amountDelta: 70,
        shardsDelta: 2,
        refId: 'milestone-project-build',
      });

      const audit = vctx.db
        .prepare(
          "SELECT * FROM verification_audits WHERE target_type = 'milestone' AND target_id = ? AND action = 'approve'",
        )
        .get('milestone-project-build') as Record<string, unknown>;
      expect(audit).toMatchObject({
        target_type: 'milestone',
        target_id: 'milestone-project-build',
        action: 'approve',
        evidence_type: 'ci-log',
        evidence_summary: 'All tests green',
        evidence_hash: 'abc123',
        verified_by: 'verifier-1',
      });

      // Escrow remains held at 47h.
      vctx.advanceHours(47);
      const mid = await player.get('/api/bootstrap');
      expect(mid.body.stats.escrowBalance).toBe(30);
      expect(mid.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(70);
      expect(mid.body.unreleasedEscrow).toHaveLength(1);

      // Auto-released by getBootstrap once 48h mature.
      vctx.advanceHours(2);
      const after = await player.get('/api/bootstrap');
      expect(after.body.stats.escrowBalance).toBe(0);
      expect(after.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(100);
      expect(after.body.unreleasedEscrow).toEqual([]);
      expect(after.body.recentLedger[0]).toMatchObject({
        type: 'escrow_release',
        amountDelta: 30,
        refId: approved.body.escrow.id,
      });
      expect(after.body.stats.totalEarned).toBe(100);

      // Explicit escrow release endpoint.
      await player.post('/api/milestones/milestone-project-scope/submit').send({});
      const splitApprove = await vapi
        .post('/api/verifier/milestones/milestone-project-scope/approve')
        .send({ ...approveBody, splitRelease: true });
      expect(splitApprove.status).toBe(200);
      expect(splitApprove.body.escrow.amount).toBe(21);
      expect(
        splitApprove.body.bootstrap.buckets.find((bucket: Bucket) => bucket.id === 'general').balance,
      ).toBe(149);
      vctx.advanceHours(49);
      const released = await vapi.post('/api/verifier/escrow/release').send({});
      expect(released.status).toBe(200);
      expect(released.body.releasedCount).toBe(1);
      expect(released.body.releasedAmount).toBe(21);
      expect(
        released.body.bootstrap.buckets.find((bucket: Bucket) => bucket.id === 'general').balance,
      ).toBe(170);

      // Reject -> audit + resubmission clears the rejection note.
      await player.post('/api/milestones/milestone-project-launch/submit').send({ note: '准备上线' });
      const rejected = await vapi
        .post('/api/verifier/milestones/milestone-project-launch/reject')
        .send({ reason: '缺少复盘材料', verifiedBy: 'verifier-1' });
      expect(rejected.status).toBe(200);
      expect(rejected.body.milestone).toMatchObject({
        completed: false,
        reviewStatus: 'rejected',
        reviewNote: '缺少复盘材料',
      });
      const rejectAuditCount = vctx.db
        .prepare(
          "SELECT COUNT(*) AS count FROM verification_audits WHERE target_id = ? AND action = 'reject'",
        )
        .get('milestone-project-launch') as { count: number };
      expect(rejectAuditCount.count).toBe(1);
      const resubmitted = await player
        .post('/api/milestones/milestone-project-launch/submit')
        .send({ note: '已补复盘' });
      expect(resubmitted.body.milestone).toMatchObject({ reviewStatus: 'pending_review', reviewNote: '' });
    } finally {
      vctx.db.close();
    }
  });

  it('returns 503 on verifier routes and reports verifierEnabled=false when no key is configured', async () => {
    const openCtx = createTestContext({ verifierApiKey: '' });
    try {
      const pending = await request(openCtx.app).get('/api/verifier/pending');
      expect(pending.status).toBe(503);
      expect(pending.body.error).toBe('VERIFIER_DISABLED');
      const release = await request(openCtx.app).post('/api/verifier/escrow/release').send({});
      expect(release.status).toBe(503);
      const openCookie = await login(openCtx);
      const bootstrap = await authed(openCtx, openCookie).get('/api/bootstrap');
      expect(bootstrap.body.verifierEnabled).toBe(false);
    } finally {
      openCtx.db.close();
    }
  });
});

describe('v2 weight photo verification', () => {
  it('requires valid unique photos in verifier mode and unlocks only after verifier approval of 3 consecutive verified days', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const playerCookie = await login(vctx);
      const player = authed(vctx, playerCookie);

      const missing = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 71.5 });
      expect(missing.status).toBe(400);
      expect(missing.body.error).toBe('PHOTO_REQUIRED');

      const fake = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 71.5, photoBase64: Buffer.from('not-an-image').toString('base64') });
      expect(fake.status).toBe(400);
      expect(fake.body.error).toBe('INVALID_PHOTO');

      const fakeGif = await player.post('/api/goals/goal-weight-demo/weight').send({
        weightKg: 71.5,
        photoBase64: photoDataUrl(Buffer.from('GIF89a-not-supported'), 'image/gif'),
      });
      expect(fakeGif.status).toBe(400);
      expect(fakeGif.body.error).toBe('INVALID_PHOTO');

      const huge = Buffer.alloc(6 * 1024 * 1024 + 1);
      huge[0] = 0xff;
      huge[1] = 0xd8;
      huge[2] = 0xff;
      const tooBig = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 71.5, photoBase64: huge.toString('base64') });
      expect(tooBig.status).toBe(400);
      expect(tooBig.body.error).toBe('PHOTO_TOO_LARGE');

      const png1 = pngBuffer(1);
      const log1 = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 71.5, note: 'day1', photoBase64: photoDataUrl(png1) });
      expect(log1.status).toBe(200);
      expect(log1.body.weightLog).toMatchObject({
        verificationStatus: 'pending',
        hasPhoto: true,
        verifiedAt: null,
        reviewNote: '',
      });
      expect(log1.body.weightLog.photoUrl).toBe(`/api/weight-logs/${log1.body.weightLog.id}/photo`);
      expect(log1.body.unlockedMilestones).toEqual([]);
      let bs = log1.body.bootstrap as BootstrapResponse;
      const goalAfterPending = bs.goals.find((item) => item.id === 'goal-weight-demo')!;
      expect(goalAfterPending.currentWeight).toBe(75);
      expect(goalAfterPending.stabilization!.consecutiveQualifyingDays).toBe(0);

      expect(
        (await request(vctx.app).get(`/api/weight-logs/${log1.body.weightLog.id}/photo`)).status,
      ).toBe(401);
      const playerPhoto = await request(vctx.app)
        .get(`/api/weight-logs/${log1.body.weightLog.id}/photo`)
        .set('Cookie', playerCookie)
        .buffer(true)
        .parse(binaryParser);
      expect(playerPhoto.status).toBe(200);
      expect(playerPhoto.headers['content-type']).toContain('image/png');
      expect(Buffer.compare(playerPhoto.body, png1)).toBe(0);

      expect(
        (
          await request(vctx.app).get(
            `/api/verifier/weight-logs/${log1.body.weightLog.id}/photo`,
          )
        ).status,
      ).toBe(401);
      const verifierPhoto = await vapi
        .get(`/api/verifier/weight-logs/${log1.body.weightLog.id}/photo`)
        .buffer(true)
        .parse(binaryParser);
      expect(verifierPhoto.status).toBe(200);
      expect(Buffer.compare(verifierPhoto.body, png1)).toBe(0);

      vctx.advanceDays(1);
      const duplicate = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 71.4, photoBase64: photoDataUrl(png1) });
      expect(duplicate.status).toBe(409);
      expect(duplicate.body.error).toBe('DUPLICATE_PHOTO');

      const jpeg2 = jpegBuffer(2);
      const log2 = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 71.4, photoBase64: photoDataUrl(jpeg2, 'image/jpeg') });
      expect(log2.status).toBe(200);
      expect(log2.body.weightLog.verificationStatus).toBe('pending');

      vctx.advanceDays(1);
      const webp3 = webpBuffer(3);
      const log3 = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 71.3, photoBase64: photoDataUrl(webp3, 'image/webp') });
      expect(log3.status).toBe(200);
      expect(log3.body.unlockedMilestones).toEqual([]);
      bs = log3.body.bootstrap as BootstrapResponse;
      expect(
        bs.goals.find((item) => item.id === 'goal-weight-demo')!.stabilization!.consecutiveQualifyingDays,
      ).toBe(0);
      expect(bs.goals.find((item) => item.id === 'goal-weight-demo')!.milestones.find(
        (milestone) => milestone.id === 'milestone-weight-72',
      )!.completed).toBe(false);
      expect(bs.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(0);

      const pending = await vapi.get('/api/verifier/pending');
      expect(pending.body.pendingWeightLogs).toHaveLength(3);

      const approve1 = await vapi
        .post(`/api/verifier/weight-logs/${log1.body.weightLog.id}/approve`)
        .send({ verifiedWeightKg: 71.8, note: '清晰', verifiedBy: 'verifier-1' });
      expect(approve1.status).toBe(200);
      expect(approve1.body.weightLog).toMatchObject({
        weightKg: 71.8,
        verificationStatus: 'verified',
        verifiedAt: vctx.getNow().toISOString(),
      });
      expect(approve1.body.unlockedMilestones).toEqual([]);
      expect(
        approve1.body.bootstrap.goals.find((goal: Goal) => goal.id === 'goal-weight-demo').currentWeight,
      ).toBe(71.8);
      expect(
        approve1.body.bootstrap.goals.find((goal: Goal) => goal.id === 'goal-weight-demo').stabilization
          .consecutiveQualifyingDays,
      ).toBe(1);

      const approve2 = await vapi
        .post(`/api/verifier/weight-logs/${log2.body.weightLog.id}/approve`)
        .send({});
      expect(approve2.status).toBe(200);
      expect(approve2.body.unlockedMilestones).toEqual([]);
      expect(
        approve2.body.bootstrap.goals.find((goal: Goal) => goal.id === 'goal-weight-demo').stabilization
          .consecutiveQualifyingDays,
      ).toBe(2);

      const approve3 = await vapi
        .post(`/api/verifier/weight-logs/${log3.body.weightLog.id}/approve`)
        .send({ verifiedWeightKg: 71.0, verifiedBy: 'verifier-1' });
      expect(approve3.status).toBe(200);
      expect(approve3.body.weightLog.verificationStatus).toBe('verified');
      expect(approve3.body.unlockedMilestones.map((item: Milestone) => item.id)).toEqual([
        'milestone-weight-72',
      ]);
      const bs3 = approve3.body.bootstrap as BootstrapResponse;
      expect(bs3.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(100);
      expect(bs3.stats.shardsBalance).toBe(1);
      expect(
        bs3.goals.find((goal) => goal.id === 'goal-weight-demo')!.stabilization,
      ).toMatchObject({
        nextMilestoneId: 'milestone-weight-70',
        consecutiveQualifyingDays: 0,
      });

      vctx.advanceDays(1);
      const png4 = pngBuffer(4);
      const log4 = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 69.9, photoBase64: photoDataUrl(png4) });
      expect(log4.status).toBe(200);
      const rejected = await vapi
        .post(`/api/verifier/weight-logs/${log4.body.weightLog.id}/reject`)
        .send({ reason: '照片模糊', verifiedBy: 'verifier-1' });
      expect(rejected.status).toBe(200);
      expect(rejected.body.weightLog).toMatchObject({
        verificationStatus: 'rejected',
        reviewNote: '照片模糊',
        verifiedAt: null,
      });
      expect(
        rejected.body.bootstrap.goals.find((goal: Goal) => goal.id === 'goal-weight-demo').stabilization
          .consecutiveQualifyingDays,
      ).toBe(0);
      expect(
        rejected.body.bootstrap.goals
          .find((goal: Goal) => goal.id === 'goal-weight-demo')
          .milestones.find((milestone: Milestone) => milestone.id === 'milestone-weight-70')!.completed,
      ).toBe(false);

      // With verifier disabled, photos stay optional and logs auto-verify.
      const openCtx = createTestContext();
      try {
        const openCookie = await login(openCtx);
        const openPlayer = authed(openCtx, openCookie);
        const openBoot = await openPlayer.get('/api/bootstrap');
        expect(openBoot.body.verifierEnabled).toBe(false);
        const noPhoto = await openPlayer
          .post('/api/goals/goal-weight-demo/weight')
          .send({ weightKg: 71.5 });
        expect(noPhoto.status).toBe(200);
        expect(noPhoto.body.weightLog).toMatchObject({
          verificationStatus: 'verified',
          hasPhoto: false,
          photoUrl: null,
          verifiedAt: openCtx.getNow().toISOString(),
        });
        openCtx.advanceDays(1);
        const openPng = pngBuffer(9);
        const withPhoto = await openPlayer
          .post('/api/goals/goal-weight-demo/weight')
          .send({ weightKg: 71.4, photoBase64: photoDataUrl(openPng) });
        expect(withPhoto.status).toBe(200);
        expect(withPhoto.body.weightLog).toMatchObject({
          verificationStatus: 'verified',
          hasPhoto: true,
        });
        openCtx.advanceDays(1);
        const duplicateOpen = await openPlayer
          .post('/api/goals/goal-weight-demo/weight')
          .send({ weightKg: 71.3, photoBase64: photoDataUrl(openPng) });
        expect(duplicateOpen.status).toBe(409);
        expect(duplicateOpen.body.error).toBe('DUPLICATE_PHOTO');
      } finally {
        openCtx.db.close();
      }
    } finally {
      vctx.db.close();
    }
  });
});

describe('v2 untracked spend audit freeze', () => {
  it('freezes redemptions for 72h without creating a negative balance and lifts automatically', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const playerCookie = await login(vctx);
      const player = authed(vctx, playerCookie);
      await earnGeneral45(player);

      const future = await vapi
        .post('/api/verifier/audit/untracked-spend')
        .send({ amount: 10, summary: '未来支出', occurredDate: '2026-03-03' });
      expect(future.status).toBe(400);
      expect(future.body.error).toBe('INVALID_DATE');

      const wishRes = await player
        .post('/api/wishes')
        .send({ title: '咖啡机', price: 20, bucketId: 'general', coolingHours: 0 });
      expect(wishRes.status).toBe(200);
      const wishId = wishRes.body.wish.id as string;

      const audit = await vapi
        .post('/api/verifier/audit/untracked-spend')
        .send({ amount: 88, summary: '现金咖啡' });
      expect(audit.status).toBe(200);
      expect(audit.body.record).toMatchObject({
        amount: 88,
        summary: '现金咖啡',
        occurredDate: '2026-03-02',
        freezeUntil: '2026-03-05T04:00:00.000Z',
        createdAt: '2026-03-02T04:00:00.000Z',
      });
      const bs = audit.body.bootstrap as BootstrapResponse;
      expect(bs.stats.redemptionFreezeUntil).toBe('2026-03-05T04:00:00.000Z');
      expect(bs.untrackedSpends).toHaveLength(1);
      expect(bs.untrackedSpends[0]).toMatchObject({
        id: audit.body.record.id,
        amount: 88,
        summary: '现金咖啡',
      });
      // No negative balance and no ledger deduction.
      expect(bs.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(45);
      expect(bs.stats.totalBalance).toBe(45);
      expect(bs.stats.totalEarned).toBe(45);

      const frozen = await player.post(`/api/wishes/${wishId}/redeem`).send({});
      expect(frozen.status).toBe(409);
      expect(frozen.body.error).toBe('REDEMPTION_FROZEN');

      vctx.advanceHours(71);
      const stillFrozen = await player.post(`/api/wishes/${wishId}/redeem`).send({});
      expect(stillFrozen.status).toBe(409);
      expect(stillFrozen.body.error).toBe('REDEMPTION_FROZEN');

      vctx.advanceHours(2);
      const redeemed = await player.post(`/api/wishes/${wishId}/redeem`).send({});
      expect(redeemed.status).toBe(200);
      expect(
        redeemed.body.bootstrap.buckets.find((bucket: Bucket) => bucket.id === 'general').balance,
      ).toBe(25);
      expect(redeemed.body.bootstrap.stats.redemptionFreezeUntil).toBeNull();

      const custom = await vapi
        .post('/api/verifier/audit/untracked-spend')
        .send({ amount: 5, summary: '小额', occurredDate: '2026-03-04', freezeHours: 24 });
      expect(custom.status).toBe(200);
      expect(custom.body.record).toMatchObject({
        occurredDate: '2026-03-04',
        freezeUntil: '2026-03-06T05:00:00.000Z',
      });
      expect(custom.body.bootstrap.stats.redemptionFreezeUntil).toBe('2026-03-06T05:00:00.000Z');
      expect(custom.body.bootstrap.untrackedSpends).toHaveLength(2);
    } finally {
      vctx.db.close();
    }
  });
});

describe('v2 verifier project sync and focus tasks', () => {
  it('silently upserts radar projects with health and supports focus task submit/approve/reject/replace', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const playerCookie = await login(vctx);
      const player = authed(vctx, playerCookie);
      const baseNow = vctx.getNow();
      const isoDaysAgo = (days: number): string =>
        new Date(baseNow.getTime() - days * 86_400_000).toISOString();

      const projects = [
        {
          externalId: 'proj-fresh',
          title: 'Fresh Dev',
          category: 'dev',
          status: 'active',
          heartbeatDays: 3,
          lastActivityAt: isoDaysAgo(1),
          summary: 'healthy',
          nextAction: 'ship',
        },
        {
          externalId: 'proj-attn',
          title: 'Ops Attn',
          category: 'ops',
          status: 'active',
          heartbeatDays: 3,
          lastActivityAt: isoDaysAgo(6),
          summary: 'delayed',
          nextAction: 'follow up',
        },
        {
          externalId: 'proj-quiet',
          title: 'Quiet Creative',
          category: 'creative',
          status: 'waiting',
          heartbeatDays: 2,
          lastActivityAt: isoDaysAgo(10),
          sourceUrl: 'https://example.com/quiet',
        },
      ];
      const focusTasks = [
        {
          externalId: 'ft-1',
          projectExternalId: 'proj-attn',
          projectTitle: 'Ops Attn',
          title: '跟进急单',
          priorityScore: 95,
          isUrgent: true,
          dueAt: '2026-03-05T00:00:00.000Z',
          baseRewardAmount: 100,
          starterBonusAmount: 20,
          rewardShards: 1,
          bucketId: 'tech',
          source: 'workspace-sync',
          reason: '客户等待',
        },
        {
          externalId: 'ft-2',
          projectExternalId: 'proj-fresh',
          projectTitle: 'Fresh Dev',
          title: '继续开发',
          priorityScore: 70,
          baseRewardAmount: 60,
          starterBonusAmount: 15,
          rewardShards: 0,
          source: 'workspace-sync',
        },
        {
          externalId: 'ft-3',
          projectExternalId: 'proj-quiet',
          title: '整理创意',
          priorityScore: 40,
          baseRewardAmount: 40,
          source: 'workspace-sync',
        },
      ];

      const synced = await vapi
        .post('/api/verifier/sync-projects')
        .send({ projects, focusTasks });
      expect(synced.status).toBe(200);
      expect(synced.body.ok).toBe(true);
      expect(synced.body.syncedProjects).toBe(3);
      expect(synced.body.syncedFocusTasks).toBe(3);
      let bs = synced.body.bootstrap as BootstrapResponse;
      expect(bs.radarProjects).toHaveLength(3);
      const radarByExt = (externalId: string): RadarProject =>
        bs.radarProjects.find((project) => project.externalId === externalId)!;
      expect(radarByExt('proj-fresh')).toMatchObject({
        daysSinceActivity: 1,
        health: 'fresh',
        heartbeatDays: 3,
        summary: 'healthy',
        nextAction: 'ship',
      });
      expect(radarByExt('proj-attn')).toMatchObject({ daysSinceActivity: 6, health: 'attention' });
      expect(radarByExt('proj-quiet')).toMatchObject({
        daysSinceActivity: 10,
        health: 'quiet',
        sourceUrl: 'https://example.com/quiet',
      });
      expect(bs.focusTasks).toHaveLength(3);
      const task1 = bs.focusTasks.find((task) => task.externalId === 'ft-1')!;
      expect(task1).toMatchObject({
        projectExternalId: 'proj-attn',
        projectTitle: 'Ops Attn',
        title: '跟进急单',
        priorityScore: 95,
        isUrgent: true,
        dueAt: '2026-03-05T00:00:00.000Z',
        baseRewardAmount: 100,
        starterBonusAmount: 20,
        rewardShards: 1,
        bucketId: 'tech',
        source: 'workspace-sync',
        reason: '客户等待',
        status: 'active',
        submittedAt: null,
        completedAt: null,
      });
      const task2 = bs.focusTasks.find((task) => task.externalId === 'ft-2')!;
      expect(task2.bucketId).toBe('general');
      expect(task2.dueAt).toBeNull();
      const task3 = bs.focusTasks.find((task) => task.externalId === 'ft-3')!;

      // Re-sync updates in place without duplicating rows.
      const updatedProject = {
        ...projects[0],
        title: 'Fresh Dev Updated',
        lastActivityAt: isoDaysAgo(0),
      };
      const resynced = await vapi
        .post('/api/verifier/sync-projects')
        .send({ projects: [updatedProject, projects[1], projects[2]], focusTasks });
      expect(resynced.status).toBe(200);
      bs = resynced.body.bootstrap as BootstrapResponse;
      expect(bs.radarProjects).toHaveLength(3);
      expect(bs.radarProjects.find((project) => project.externalId === 'proj-fresh')).toMatchObject({
        title: 'Fresh Dev Updated',
        daysSinceActivity: 0,
        health: 'fresh',
      });
      expect(bs.focusTasks).toHaveLength(3);
      expect(bs.focusTasks.find((task) => task.externalId === 'ft-1')!.id).toBe(task1.id);

      const submitted = await player
        .post(`/api/focus-tasks/${task1.id}/submit`)
        .send({ note: '已联系客户', evidenceUrl: 'https://example.com/evidence' });
      expect(submitted.status).toBe(200);
      expect(submitted.body.focusTask).toMatchObject({
        status: 'pending_review',
        submissionNote: '已联系客户',
        evidenceUrl: 'https://example.com/evidence',
        submittedAt: vctx.getNow().toISOString(),
      });
      const duplicateSubmit = await player.post(`/api/focus-tasks/${task1.id}/submit`).send({});
      expect(duplicateSubmit.status).toBe(409);
      expect(duplicateSubmit.body.error).toBe('FOCUS_TASK_NOT_ACTIVE');

      const pending = await vapi.get('/api/verifier/pending');
      expect(pending.body.pendingFocusTasks.map((task: FocusTask) => task.id)).toEqual([task1.id]);

      // Approve ft-1 without starter bonus: 100 total -> 70/30 split by default.
      const approve1 = await vapi
        .post(`/api/verifier/focus-tasks/${task1.id}/approve`)
        .send({
          evidenceType: 'screenshot',
          evidenceSummary: '客户确认',
          evidenceHash: 'hash-1',
          verifiedBy: 'verifier-1',
        });
      expect(approve1.status).toBe(200);
      expect(approve1.body.focusTask).toMatchObject({
        status: 'completed',
        reviewNote: '',
        completedAt: vctx.getNow().toISOString(),
      });
      expect(approve1.body.escrow).toMatchObject({
        sourceType: 'focus_task',
        refId: task1.id,
        amount: 30,
        releaseAt: '2026-03-04T04:00:00.000Z',
      });
      bs = approve1.body.bootstrap as BootstrapResponse;
      expect(bs.buckets.find((bucket) => bucket.id === 'tech')!.balance).toBe(70);
      expect(bs.stats.escrowBalance).toBe(30);
      expect(bs.stats.shardsBalance).toBe(1);
      expect(bs.recentLedger[0]).toMatchObject({
        type: 'focus_task',
        amountDelta: 70,
        shardsDelta: 1,
        bucketId: 'tech',
        refId: task1.id,
      });

      // Reject and resubmit ft-3, then approve without starter bonus and without split.
      await player.post(`/api/focus-tasks/${task3.id}/submit`).send({ note: '初稿' });
      const reject3 = await vapi
        .post(`/api/verifier/focus-tasks/${task3.id}/reject`)
        .send({ reason: '证据不足', verifiedBy: 'verifier-1' });
      expect(reject3.status).toBe(200);
      expect(reject3.body.focusTask).toMatchObject({ status: 'active', reviewNote: '证据不足' });
      await player.post(`/api/focus-tasks/${task3.id}/submit`).send({ note: '补充证据' });
      const approve3 = await vapi
        .post(`/api/verifier/focus-tasks/${task3.id}/approve`)
        .send({
          evidenceType: 'link',
          evidenceSummary: '已整理',
          includeStarterBonus: false,
          splitRelease: false,
        });
      expect(approve3.status).toBe(200);
      expect(approve3.body.escrow).toBeNull();
      expect(
        approve3.body.bootstrap.buckets.find((bucket: Bucket) => bucket.id === 'general').balance,
      ).toBe(40);
      expect(approve3.body.bootstrap.stats.escrowBalance).toBe(30);

      // ft-2 with starter bonus: 60 + 15 = 75 (< 100, no split).
      await player.post(`/api/focus-tasks/${task2.id}/submit`).send({});
      const approve2 = await vapi
        .post(`/api/verifier/focus-tasks/${task2.id}/approve`)
        .send({
          evidenceType: 'log',
          evidenceSummary: 'done',
          includeStarterBonus: true,
        });
      expect(approve2.status).toBe(200);
      expect(approve2.body.escrow).toBeNull();
      expect(
        approve2.body.bootstrap.buckets.find((bucket: Bucket) => bucket.id === 'general').balance,
      ).toBe(115);

      // replaceFocusTasks archives stale active tasks but keeps completed history.
      const extra = await vapi.post('/api/verifier/sync-projects').send({
        projects,
        syncSource: 'workspace-sync',
        focusTasks: [
          {
            ...focusTasks[0],
            externalId: 'ft-4',
            projectTitle: 'Temp',
            title: '临时任务',
            priorityScore: 20,
            bucketId: 'general',
          },
        ],
      });
      expect(extra.status).toBe(200);
      const task4 = (extra.body.bootstrap as BootstrapResponse).focusTasks.find(
        (task) => task.externalId === 'ft-4',
      )!;
      expect(task4.status).toBe('active');

      const replaced = await vapi.post('/api/verifier/sync-projects').send({
        projects,
        syncSource: 'workspace-sync',
        focusTasks: [focusTasks[0]],
        replaceFocusTasks: true,
      });
      expect(replaced.status).toBe(200);
      const replacedBs = replaced.body.bootstrap as BootstrapResponse;
      expect(replacedBs.focusTasks).toHaveLength(4);
      expect(replacedBs.focusTasks.find((task) => task.externalId === 'ft-4')!.status).toBe('archived');
      expect(replacedBs.focusTasks.find((task) => task.externalId === 'ft-1')!.status).toBe('completed');

      // Focus-task escrow matures and releases automatically after 48h.
      vctx.advanceHours(48);
      const released = await player.get('/api/bootstrap');
      expect(released.body.stats.escrowBalance).toBe(0);
      expect(released.body.buckets.find((bucket: Bucket) => bucket.id === 'tech').balance).toBe(100);
      expect(released.body.recentLedger[0]).toMatchObject({
        type: 'escrow_release',
        amountDelta: 30,
      });
    } finally {
      vctx.db.close();
    }
  });

  it('creates verifier wishes with automatic price-tier cooling and shards', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const cheap = await vapi.post('/api/verifier/wishes').send({ title: '小物', price: 50 });
      expect(cheap.status).toBe(200);
      expect(cheap.body.wish).toMatchObject({
        title: '小物',
        price: 50,
        bucketId: 'general',
        shardsRequired: 0,
        coolingHours: 72,
        status: 'pending',
      });

      const mid = await vapi
        .post('/api/verifier/wishes')
        .send({ title: '中件', price: 200, bucketId: 'tech' });
      expect(mid.status).toBe(200);
      expect(mid.body.wish).toMatchObject({
        bucketId: 'tech',
        shardsRequired: 1,
        coolingHours: 72,
      });

      const big = await vapi.post('/api/verifier/wishes').send({ title: '大件', price: 1200 });
      expect(big.status).toBe(200);
      expect(big.body.wish).toMatchObject({ shardsRequired: 3, coolingHours: 168 });

      const explicit = await vapi.post('/api/verifier/wishes').send({
        title: '定制',
        price: 1200,
        shardsRequired: 0,
        coolingHours: 12,
      });
      expect(explicit.status).toBe(200);
      expect(explicit.body.wish).toMatchObject({ shardsRequired: 0, coolingHours: 12 });
    } finally {
      vctx.db.close();
    }
  });
});

describe('v2 adversarial review regressions', () => {
  it('reverses overflow credit and minted overflow shards atomically on check-in undo (blocks shard farming)', async () => {
    const vctx = createTestContext({ authRequired: false });
    try {
      // Lower monthly cap to 1 so action-core-project (reward 15) creates 1 cash + 14 overflow -> push over 150
      vctx.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('monthly_base_budget_cap', '1')").run();
      vctx.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('overflow_credit', '140')").run();

      const c1 = await request(vctx.app)
        .post('/api/actions/action-core-project/checkin')
        .set(CSRF_HEADER)
        .send({});
      expect(c1.status).toBe(200);
      // 1 cash + (140 + 14 = 154) -> +1 shard, overflowCredit = 4
      expect(c1.body.bootstrap.stats.shardsBalance).toBe(1);
      expect(c1.body.bootstrap.stats.monthlyBudget.overflowCredit).toBe(4);
      expect(c1.body.bootstrap.buckets.find((b: Bucket) => b.id === 'general').balance).toBe(1);

      // Undoing must reverse cash, the +1 shard, and restore overflowCredit back to 140
      const u1 = await request(vctx.app)
        .delete(`/api/checkins/${c1.body.checkin.id}`)
        .set(CSRF_HEADER);
      expect(u1.status).toBe(200);
      expect(u1.body.bootstrap.stats.shardsBalance).toBe(0);
      expect(u1.body.bootstrap.stats.monthlyBudget.overflowCredit).toBe(140);
      expect(u1.body.bootstrap.buckets.find((b: Bucket) => b.id === 'general').balance).toBe(0);

      // Re-checking in and spending the shard must block undo with 409 INSUFFICIENT_SHARDS
      const c2 = await request(vctx.app)
        .post('/api/actions/action-core-project/checkin')
        .set(CSRF_HEADER)
        .send({});
      expect(c2.status).toBe(200);
      expect(c2.body.bootstrap.stats.shardsBalance).toBe(1);

      const wish = await request(vctx.app)
        .post('/api/wishes')
        .set(CSRF_HEADER)
        .send({ title: '碎片兑换物', price: 0, bucketId: 'general', shardsRequired: 1, coolingHours: 0 });
      expect(wish.status).toBe(200);
      const redeemed = await request(vctx.app)
        .post(`/api/wishes/${wish.body.wish.id}/redeem`)
        .set(CSRF_HEADER)
        .send({});
      expect(redeemed.status).toBe(200);
      expect(redeemed.body.bootstrap.stats.shardsBalance).toBe(0);

      const blockedUndo = await request(vctx.app)
        .delete(`/api/checkins/${c2.body.checkin.id}`)
        .set(CSRF_HEADER);
      expect(blockedUndo.status).toBe(409);
      expect(blockedUndo.body.error).toBe('INSUFFICIENT_SHARDS');
    } finally {
      vctx.db.close();
    }
  });

  it('rejects arbitrary garbage bytes that only carry PNG/JPEG/WebP magic prefixes', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const playerCookie = await login(vctx);
      const player = authed(vctx, playerCookie);

      const fakePng = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from('arbitrary-garbage-not-a-real-png'),
      ]);
      const fakeJpeg = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        Buffer.from('arbitrary-garbage-not-a-real-jpeg'),
      ]);
      const fakeWebp = Buffer.concat([
        Buffer.from('RIFF'),
        Buffer.from([0x20, 0x00, 0x00, 0x00]),
        Buffer.from('WEBP'),
        Buffer.from('arbitrary-garbage-not-a-real-webp'),
      ]);

      for (const [buf, mime] of [
        [fakePng, 'image/png'],
        [fakeJpeg, 'image/jpeg'],
        [fakeWebp, 'image/webp'],
      ] as const) {
        const res = await player
          .post('/api/goals/goal-weight-demo/weight')
          .send({ weightKg: 71.5, photoBase64: photoDataUrl(buf, mime) });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('INVALID_PHOTO');
      }
    } finally {
      vctx.db.close();
    }
  });

  it('blocks overwriting a verified weight log and blocks reusing the same photo hash on the same date', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const playerCookie = await login(vctx);
      const player = authed(vctx, playerCookie);
      const vapi = verifierApi(vctx);

      const p1 = pngBuffer(301);
      const first = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 71.8, photoBase64: photoDataUrl(p1) });
      expect(first.status).toBe(200);

      // Re-posting the same date with the identical photo hash while still pending must fail 409 DUPLICATE_PHOTO
      const samePhotoSameDay = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 71.2, photoBase64: photoDataUrl(p1) });
      expect(samePhotoSameDay.status).toBe(409);
      expect(samePhotoSameDay.body.error).toBe('DUPLICATE_PHOTO');

      // Approve the log -> verified logs cannot be overwritten even with a brand-new photo!
      const approved = await vapi
        .post(`/api/verifier/weight-logs/${first.body.weightLog.id}/approve`)
        .send({ verifiedWeightKg: 71.8 });
      expect(approved.status).toBe(200);

      const p2 = pngBuffer(302);
      const overwriteVerified = await player
        .post('/api/goals/goal-weight-demo/weight')
        .send({ weightKg: 70.0, photoBase64: photoDataUrl(p2) });
      expect(overwriteVerified.status).toBe(409);
      expect(overwriteVerified.body.error).toBe('WEIGHT_LOG_VERIFIED');
    } finally {
      vctx.db.close();
    }
  });
});

describe('v3 migration, idempotency, outcomes, recovery and safe link parsing', () => {
  it('migrates a v2 database to v3 in place without losing data and enforces new unique constraints', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-quest-v2-'));
    const dbPath = path.join(tempDir, 'life-quest.db');
    try {
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE buckets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          icon TEXT NOT NULL DEFAULT 'wallet',
          color TEXT NOT NULL DEFAULT 'amber',
          balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
          is_default INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE wishes (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          price INTEGER NOT NULL CHECK (price >= 0),
          bucket_id TEXT NOT NULL REFERENCES buckets(id),
          shards_required INTEGER NOT NULL DEFAULT 0 CHECK (shards_required >= 0),
          cooling_hours INTEGER NOT NULL CHECK (cooling_hours >= 0),
          cooling_until TEXT NOT NULL,
          image_url TEXT NOT NULL DEFAULT '',
          product_url TEXT NOT NULL DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'redeemed', 'resisted')),
          redeemed_at TEXT,
          resisted_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE ledger (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL CHECK (type IN ('checkin', 'checkin_undo', 'milestone', 'weekly_bonus', 'transfer', 'redeem', 'focus_task', 'revenue', 'escrow_release', 'overflow_shard')),
          amount_delta INTEGER NOT NULL DEFAULT 0,
          shards_delta INTEGER NOT NULL DEFAULT 0,
          bucket_id TEXT REFERENCES buckets(id) ON DELETE SET NULL,
          ref_id TEXT,
          summary TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE untracked_spends (
          id TEXT PRIMARY KEY,
          amount INTEGER NOT NULL CHECK (amount >= 0),
          summary TEXT NOT NULL DEFAULT '',
          occurred_date TEXT NOT NULL,
          freeze_until TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      legacy
        .prepare(
          "INSERT INTO buckets (id, name, icon, color, balance, is_default, sort_order, archived, created_at) VALUES ('general', '综合额度', 'wallet', 'amber', 20, 1, 0, 0, '2026-02-01T00:00:00.000Z')",
        )
        .run();
      legacy
        .prepare(
          "INSERT INTO wishes (id, title, price, bucket_id, shards_required, cooling_hours, cooling_until, image_url, product_url, note, status, redeemed_at, resisted_at, created_at) VALUES ('wish-legacy', '旧心愿', 20, 'general', 0, 0, '2026-02-15T00:00:00.000Z', '', '', '旧备注', 'redeemed', '2026-02-16T00:00:00.000Z', NULL, '2026-02-15T00:00:00.000Z')",
        )
        .run();
      legacy
        .prepare(
          "INSERT INTO ledger (id, type, amount_delta, shards_delta, bucket_id, ref_id, summary, created_at) VALUES ('led-legacy', 'checkin', 20, 0, 'general', 'ref-legacy', '旧打卡', '2026-02-15T00:00:00.000Z')",
        )
        .run();
      legacy
        .prepare(
          "INSERT INTO untracked_spends (id, amount, summary, occurred_date, freeze_until, created_at) VALUES ('spend-legacy', 30, '旧支出', '2026-02-15', '2026-02-18T00:00:00.000Z', '2026-02-15T00:00:00.000Z')",
        )
        .run();
      legacy.close();

      const db = openDatabase(dbPath, { seed: false });
      let wishColumnCount = 0;
      try {
        const wishColumns = (
          db.prepare('PRAGMA table_info(wishes)').all() as Array<{ name: string }>
        ).map((row) => row.name);
        wishColumnCount = wishColumns.length;
        expect(wishColumns).toEqual(
          expect.arrayContaining([
            'wish_type',
            'reflection_rating',
            'reflection_note',
            'reflected_at',
          ]),
        );
        const spendColumns = (
          db.prepare('PRAGMA table_info(untracked_spends)').all() as Array<{ name: string }>
        ).map((row) => row.name);
        expect(spendColumns).toContain('external_id');
        expect(
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'revenue_events'").get(),
        ).toBeTruthy();

        const legacyWish = db.prepare("SELECT * FROM wishes WHERE id = 'wish-legacy'").get() as {
          wish_type: string;
          reflection_rating: string | null;
          reflection_note: string;
          reflected_at: string | null;
        };
        expect(legacyWish).toMatchObject({
          wish_type: 'item',
          reflection_rating: null,
          reflection_note: '',
          reflected_at: null,
        });

        db.prepare(
          "INSERT INTO ledger (id, type, amount_delta, shards_delta, bucket_id, ref_id, summary, created_at) VALUES ('led-refund', 'revenue_refund', -10, 0, 'general', 'ref-refund', '退款冲回', '2026-02-17T00:00:00.000Z')",
        ).run();
        expect(
          (
            db.prepare('SELECT COUNT(*) AS count FROM ledger').get() as { count: number }
          ).count,
        ).toBe(2);

        const insertRevenueEvent = db.prepare(
          'INSERT INTO revenue_events (id, source, external_id, event_kind, net_revenue, commission_rate, awarded_amount, bucket_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        );
        insertRevenueEvent.run(
          'rev-1',
          'shop',
          'ext-1',
          'revenue',
          100,
          0.12,
          12,
          'general',
          '营收',
          '2026-02-15T00:00:00.000Z',
        );
        expect(() =>
          insertRevenueEvent.run(
            'rev-2',
            'shop',
            'ext-1',
            'revenue',
            100,
            0.12,
            12,
            'general',
            '重复营收',
            '2026-02-15T00:00:00.000Z',
          ),
        ).toThrow();
        insertRevenueEvent.run(
          'rev-3',
          'shop',
          null,
          'revenue',
          50,
          0.12,
          6,
          'general',
          '无外部 ID 1',
          '2026-02-15T00:00:00.000Z',
        );
        insertRevenueEvent.run(
          'rev-4',
          'shop',
          null,
          'revenue',
          50,
          0.12,
          6,
          'general',
          '无外部 ID 2',
          '2026-02-15T00:00:00.000Z',
        );

        const insertSpend = db.prepare(
          'INSERT INTO untracked_spends (id, external_id, amount, summary, occurred_date, freeze_until, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        insertSpend.run(
          'spend-ext-1',
          'spend-ext',
          10,
          '外部支出',
          '2026-02-15',
          '2026-02-18T00:00:00.000Z',
          '2026-02-15T00:00:00.000Z',
        );
        expect(() =>
          insertSpend.run(
            'spend-ext-2',
            'spend-ext',
            10,
            '重复外部支出',
            '2026-02-15',
            '2026-02-18T00:00:00.000Z',
            '2026-02-15T00:00:00.000Z',
          ),
        ).toThrow();
        insertSpend.run(
          'spend-null-1',
          null,
          11,
          '无外部 ID 1',
          '2026-02-15',
          '2026-02-18T00:00:00.000Z',
          '2026-02-15T00:00:00.000Z',
        );
        insertSpend.run(
          'spend-null-2',
          null,
          12,
          '无外部 ID 2',
          '2026-02-15',
          '2026-02-18T00:00:00.000Z',
          '2026-02-15T00:00:00.000Z',
        );

        const bootstrap = getBootstrap(db, false, new Date(BASE_CLOCK));
        const mappedWish = bootstrap.wishes.find((item) => item.id === 'wish-legacy')!;
        expect(mappedWish).toMatchObject({
          wishType: 'item',
          reflectionRating: null,
          reflectionNote: '',
          reflectedAt: null,
        });
        expect(
          bootstrap.untrackedSpends.find((item) => item.id === 'spend-legacy')!.externalId,
        ).toBeNull();
        expect(bootstrap.stats.realOutcomes).toEqual({
          monthlyGrossRevenue: 0,
          monthlyDeliveries: 0,
          weightDeltaKg: null,
        });
      } finally {
        db.close();
      }

      const reopened = openDatabase(dbPath, { seed: false });
      try {
        const columnsAfter = (
          reopened.prepare('PRAGMA table_info(wishes)').all() as Array<{ name: string }>
        ).length;
        expect(columnsAfter).toBe(wishColumnCount);
        expect(
          (
            reopened.prepare("SELECT COUNT(*) AS count FROM ledger WHERE type = 'revenue_refund'").get() as {
              count: number;
            }
          ).count,
        ).toBe(1);
        expect(
          (
            reopened.prepare("SELECT COUNT(*) AS count FROM wishes WHERE id = 'wish-legacy'").get() as {
              count: number;
            }
          ).count,
        ).toBe(1);
      } finally {
        reopened.close();
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('deduplicates revenue, reverses refunds safely without negative balances, and deduplicates untracked spends', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);

      const rev1 = await vapi.post('/api/verifier/revenue').send({
        externalId: 'order-100',
        source: 'shop',
        netRevenue: 1000,
        commissionRate: 0.12,
        bucketId: 'tech',
      });
      expect(rev1.status).toBe(200);
      expect(rev1.body).toMatchObject({ ok: true, duplicate: false, awardedAmount: 120 });
      let bs = rev1.body.bootstrap as BootstrapResponse;
      expect(bs.buckets.find((bucket) => bucket.id === 'tech')!.balance).toBe(120);
      expect(bs.stats.realOutcomes.monthlyGrossRevenue).toBe(1000);

      const revDup = await vapi.post('/api/verifier/revenue').send({
        externalId: 'order-100',
        source: 'shop',
        netRevenue: 1000,
        commissionRate: 0.12,
        bucketId: 'tech',
      });
      expect(revDup.status).toBe(200);
      expect(revDup.body).toMatchObject({ ok: true, duplicate: true, awardedAmount: 0 });
      bs = revDup.body.bootstrap as BootstrapResponse;
      expect(bs.buckets.find((bucket) => bucket.id === 'tech')!.balance).toBe(120);
      expect(
        (
          vctx.db
            .prepare("SELECT COUNT(*) AS count FROM revenue_events WHERE event_kind = 'revenue'")
            .get() as { count: number }
        ).count,
      ).toBe(1);
      expect(
        (
          vctx.db.prepare("SELECT COUNT(*) AS count FROM ledger WHERE type = 'revenue'").get() as {
            count: number;
          }
        ).count,
      ).toBe(1);

      const ref1 = await vapi.post('/api/verifier/revenue/refund').send({
        externalId: 'refund-100',
        source: 'shop',
        refundAmount: 50,
        reason: 'partial refund',
        verifiedBy: 'verifier-1',
      });
      expect(ref1.status).toBe(200);
      expect(ref1.body).toMatchObject({ ok: true, duplicate: false, reversedAmount: 50 });
      bs = ref1.body.bootstrap as BootstrapResponse;
      expect(bs.buckets.find((bucket) => bucket.id === 'tech')!.balance).toBe(70);
      expect(bs.stats.realOutcomes.monthlyGrossRevenue).toBe(950);
      expect(bs.stats.monthlyBudget.revenueEarned).toBe(70);
      expect(bs.recentLedger[0]).toMatchObject({
        type: 'revenue_refund',
        amountDelta: -50,
        bucketId: 'tech',
      });

      const refDup = await vapi.post('/api/verifier/revenue/refund').send({
        externalId: 'refund-100',
        source: 'shop',
        refundAmount: 50,
      });
      expect(refDup.status).toBe(200);
      expect(refDup.body).toMatchObject({ ok: true, duplicate: true, reversedAmount: 0 });
      expect(
        (refDup.body.bootstrap as BootstrapResponse).buckets.find((bucket) => bucket.id === 'tech')!
          .balance,
      ).toBe(70);
      expect(
        (
          vctx.db
            .prepare("SELECT COUNT(*) AS count FROM revenue_events WHERE event_kind = 'refund'")
            .get() as { count: number }
        ).count,
      ).toBe(1);

      const ref2 = await vapi.post('/api/verifier/revenue/refund').send({
        externalId: 'refund-101',
        source: 'shop',
        refundAmount: 1000,
      });
      expect(ref2.status).toBe(200);
      expect(ref2.body).toMatchObject({ ok: true, duplicate: false, reversedAmount: 70 });
      bs = ref2.body.bootstrap as BootstrapResponse;
      expect(bs.buckets.find((bucket) => bucket.id === 'tech')!.balance).toBe(0);
      expect(bs.stats.realOutcomes.monthlyGrossRevenue).toBe(0);
      expect(bs.stats.monthlyBudget.revenueEarned).toBe(0);

      const badRefund = await vapi.post('/api/verifier/revenue/refund').send({
        externalId: 'refund-bad',
        source: 'shop',
        refundAmount: 0,
      });
      expect(badRefund.status).toBe(400);

      // Without externalId, revenue is not deduplicated and multiple NULL external ids are allowed.
      const adhoc1 = await vapi
        .post('/api/verifier/revenue')
        .send({ source: 'adhoc', netRevenue: 100, commissionRate: 0.12 });
      const adhoc2 = await vapi
        .post('/api/verifier/revenue')
        .send({ source: 'adhoc', netRevenue: 100, commissionRate: 0.12 });
      expect(adhoc1.status).toBe(200);
      expect(adhoc2.status).toBe(200);
      expect(adhoc1.body).toMatchObject({ ok: true, duplicate: false, awardedAmount: 12 });
      expect(adhoc2.body).toMatchObject({ ok: true, duplicate: false, awardedAmount: 12 });
      expect(
        (
          vctx.db
            .prepare("SELECT COUNT(*) AS count FROM revenue_events WHERE source = 'adhoc' AND external_id IS NULL")
            .get() as { count: number }
        ).count,
      ).toBe(2);

      const spend1 = await vapi.post('/api/verifier/audit/untracked-spend').send({
        externalId: 'spend-1',
        amount: 88,
        summary: '现金咖啡',
      });
      expect(spend1.status).toBe(200);
      expect(spend1.body).toMatchObject({
        ok: true,
        duplicate: false,
        record: { externalId: 'spend-1', amount: 88 },
      });
      const firstFreeze = spend1.body.record.freezeUntil as string;
      expect(firstFreeze).toBe('2026-03-05T04:00:00.000Z');

      vctx.advanceHours(10);
      const spendDup = await vapi.post('/api/verifier/audit/untracked-spend').send({
        externalId: 'spend-1',
        amount: 999,
        summary: '重复推送',
      });
      expect(spendDup.status).toBe(200);
      expect(spendDup.body).toMatchObject({
        ok: true,
        duplicate: true,
        record: { id: spend1.body.record.id, amount: 88, summary: '现金咖啡' },
      });
      expect(spendDup.body.record.freezeUntil).toBe(firstFreeze);
      expect(spendDup.body.bootstrap.stats.redemptionFreezeUntil).toBe(firstFreeze);
      expect(spendDup.body.bootstrap.untrackedSpends).toHaveLength(1);
      expect(
        (
          vctx.db
            .prepare("SELECT COUNT(*) AS count FROM verification_audits WHERE target_type = 'untracked_spend'")
            .get() as { count: number }
        ).count,
      ).toBe(1);
    } finally {
      vctx.db.close();
    }
  });

  it('supports wishType, reflections on redeemed wishes, and 30-day pending reflection summary', async () => {
    const ctx = createTestContext();
    try {
      const cookie = await login(ctx);
      const api = authed(ctx, cookie);

      const defaultWish = await api
        .post('/api/wishes')
        .send({ title: '默认心愿', price: 10, bucketId: 'general', coolingHours: 0 });
      expect(defaultWish.status).toBe(200);
      expect(defaultWish.body.wish.wishType).toBe('item');

      const invalidType = await api
        .post('/api/wishes')
        .send({ title: '非法类型', wishType: 'service', price: 10, bucketId: 'general' });
      expect(invalidType.status).toBe(400);

      const created = await api.post('/api/wishes').send({
        title: '露营椅',
        wishType: 'experience',
        price: 30,
        bucketId: 'general',
        coolingHours: 0,
      });
      expect(created.status).toBe(200);
      expect(created.body.wish).toMatchObject({
        wishType: 'experience',
        reflectionRating: null,
        reflectionNote: '',
        reflectedAt: null,
      });
      const wishId = created.body.wish.id as string;

      const patched = await api.patch(`/api/wishes/${wishId}`).send({ wishType: 'item' });
      expect(patched.status).toBe(200);
      expect(patched.body.wish.wishType).toBe('item');
      const patchedBack = await api
        .patch(`/api/wishes/${wishId}`)
        .send({ wishType: 'experience' });
      expect(patchedBack.body.wish.wishType).toBe('experience');

      const pendingReflect = await api
        .post(`/api/wishes/${wishId}/reflect`)
        .send({ rating: 'worth_it' });
      expect(pendingReflect.status).toBe(409);
      expect(pendingReflect.body.error).toBe('WISH_NOT_REDEEMED');

      await earnGeneral45(api);
      const redeemed = await api.post(`/api/wishes/${wishId}/redeem`).send({});
      expect(redeemed.status).toBe(200);

      const reflected = await api
        .post(`/api/wishes/${wishId}/reflect`)
        .send({ rating: 'worth_it', note: '很值' });
      expect(reflected.status).toBe(200);
      expect(reflected.body.wish).toMatchObject({
        status: 'redeemed',
        reflectionRating: 'worth_it',
        reflectionNote: '很值',
        reflectedAt: ctx.getNow().toISOString(),
      });
      expect(reflected.body.bootstrap.stats.reflectionSummary).toEqual({
        totalReflected: 1,
        worthItCount: 1,
        mehCount: 0,
        regretCount: 0,
        worthItRatePct: 100,
        pendingReflectionCount: 0,
      });

      const badRating = await api
        .post(`/api/wishes/${wishId}/reflect`)
        .send({ rating: 'amazing' });
      expect(badRating.status).toBe(400);

      ctx.advanceDays(1);
      await earnGeneral45(api);
      const second = await api.post('/api/wishes').send({
        title: '咖啡机',
        wishType: 'item',
        price: 20,
        bucketId: 'general',
        coolingHours: 0,
      });
      expect(second.status).toBe(200);
      const secondId = second.body.wish.id as string;
      expect((await api.post(`/api/wishes/${secondId}/redeem`).send({})).status).toBe(200);

      ctx.advanceDays(30);
      const freshApi = authed(ctx, await login(ctx));
      let bs = (await freshApi.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.reflectionSummary).toEqual({
        totalReflected: 1,
        worthItCount: 1,
        mehCount: 0,
        regretCount: 0,
        worthItRatePct: 100,
        pendingReflectionCount: 1,
      });

      const secondReflect = await freshApi
        .post(`/api/wishes/${secondId}/reflect`)
        .send({ rating: 'meh', note: '一般' });
      expect(secondReflect.status).toBe(200);
      bs = secondReflect.body.bootstrap as BootstrapResponse;
      expect(bs.stats.reflectionSummary).toEqual({
        totalReflected: 2,
        worthItCount: 1,
        mehCount: 1,
        regretCount: 0,
        worthItRatePct: 50,
        pendingReflectionCount: 0,
      });

      const secondRegret = await freshApi
        .post(`/api/wishes/${secondId}/reflect`)
        .send({ rating: 'regret' });
      expect(secondRegret.status).toBe(200);
      expect(secondRegret.body.bootstrap.stats.reflectionSummary).toEqual({
        totalReflected: 2,
        worthItCount: 1,
        mehCount: 0,
        regretCount: 1,
        worthItRatePct: 50,
        pendingReflectionCount: 0,
      });
    } finally {
      ctx.db.close();
    }
  });

  it('computes real outcomes from verified revenue, completed deliveries and verified weight logs', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const cookie = await login(vctx);
      const player = authed(vctx, cookie);

      let bs = (await player.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.realOutcomes).toEqual({
        monthlyGrossRevenue: 0,
        monthlyDeliveries: 0,
        weightDeltaKg: null,
      });

      const goalRes = await vapi.post('/api/verifier/goals').send({
        title: '交付目标',
        category: 'project',
        milestones: [{ title: '上线', rewardAmount: 100 }],
      });
      expect(goalRes.status).toBe(200);
      const milestoneId = goalRes.body.goal.milestones[0].id as string;
      expect(
        (await player.post(`/api/milestones/${milestoneId}/submit`).send({ note: '已交付' })).status,
      ).toBe(200);
      expect(
        (
          await vapi.post(`/api/verifier/milestones/${milestoneId}/approve`).send({
            evidenceType: 'delivery',
            evidenceSummary: '已验证',
            splitRelease: false,
          })
        ).status,
      ).toBe(200);

      const sync = await vapi.post('/api/verifier/sync-projects').send({
        projects: [],
        focusTasks: [
          {
            externalId: 'task-delivery',
            title: '交付功能',
            priorityScore: 90,
            baseRewardAmount: 50,
          },
        ],
      });
      expect(sync.status).toBe(200);
      const taskId = (
        sync.body.bootstrap.focusTasks as FocusTask[]
      ).find((task) => task.externalId === 'task-delivery')!.id;
      expect(
        (await player.post(`/api/focus-tasks/${taskId}/submit`).send({ note: '完成' })).status,
      ).toBe(200);
      expect(
        (
          await vapi.post(`/api/verifier/focus-tasks/${taskId}/approve`).send({
            evidenceType: 'delivery',
            evidenceSummary: '已验收',
            splitRelease: false,
          })
        ).status,
      ).toBe(200);

      const weightRes = await player.post('/api/goals/goal-weight-demo/weight').send({
        weightKg: 73.4,
        photoBase64: photoDataUrl(pngBuffer(401)),
      });
      expect(weightRes.status).toBe(200);
      expect(weightRes.body.weightLog.verificationStatus).toBe('pending');
      const weightLogId = weightRes.body.weightLog.id as string;
      expect(
        (
          await vapi
            .post(`/api/verifier/weight-logs/${weightLogId}/approve`)
            .send({ verifiedWeightKg: 73.4 })
        ).status,
      ).toBe(200);

      expect(
        (
          await vapi.post('/api/verifier/revenue').send({
            externalId: 'order-real',
            source: 'consulting',
            netRevenue: 5000,
            commissionRate: 0.12,
          })
        ).status,
      ).toBe(200);

      bs = (await player.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.realOutcomes).toEqual({
        monthlyGrossRevenue: 5000,
        monthlyDeliveries: 2,
        weightDeltaKg: -1.6,
      });
    } finally {
      vctx.db.close();
    }
  });

  it('grants two automatic rest days per month and flags recovery after 3 idle days', async () => {
    const ctx = createTestContext();
    try {
      const cookie = await login(ctx);
      const api = authed(ctx, cookie);

      let bs = (await api.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.recovery).toEqual({
        daysSinceLastActivity: 0,
        needsRecovery: false,
        restDaysUsedThisMonth: 0,
        restDaysMaxPerMonth: 2,
        suggestedActionTitle: '健康饮食打卡',
      });

      expect((await api.post('/api/actions/action-morning-move/checkin').send({})).status).toBe(200);
      ctx.advanceDays(2);
      expect((await api.post('/api/actions/action-morning-move/checkin').send({})).status).toBe(200);
      bs = (await api.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.currentStreakDays).toBe(2);
      expect(bs.stats.recovery.restDaysUsedThisMonth).toBe(1);

      ctx.advanceDays(2);
      expect((await api.post('/api/actions/action-morning-move/checkin').send({})).status).toBe(200);
      bs = (await api.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.currentStreakDays).toBe(3);
      expect(bs.stats.recovery.restDaysUsedThisMonth).toBe(2);

      ctx.advanceDays(2);
      expect((await api.post('/api/actions/action-morning-move/checkin').send({})).status).toBe(200);
      bs = (await api.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.currentStreakDays).toBe(1);
      expect(bs.stats.recovery.restDaysUsedThisMonth).toBe(2);

      ctx.advanceDays(3);
      bs = (await api.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.recovery).toMatchObject({
        daysSinceLastActivity: 3,
        needsRecovery: true,
        restDaysUsedThisMonth: 2,
        restDaysMaxPerMonth: 2,
        suggestedActionTitle: '健康饮食打卡',
      });
    } finally {
      ctx.db.close();
    }
  });

  it('suggests the highest-priority active focus task during recovery', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const cookie = await login(vctx);
      const player = authed(vctx, cookie);
      expect(
        (
          await vapi.post('/api/verifier/sync-projects').send({
            projects: [],
            focusTasks: [
              { externalId: 'task-low', title: '整理桌面', priorityScore: 10, baseRewardAmount: 10 },
              {
                externalId: 'task-high',
                title: '完成关键交付',
                priorityScore: 95,
                baseRewardAmount: 80,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        (await player.post('/api/actions/action-morning-move/checkin').send({})).status,
      ).toBe(200);
      vctx.advanceDays(3);
      const bs = (await player.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.recovery).toMatchObject({
        daysSinceLastActivity: 3,
        needsRecovery: true,
        suggestedActionTitle: '完成关键交付',
      });
    } finally {
      vctx.db.close();
    }
  });

  it('tracks sync health and flags stale syncs after 12 hours', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const cookie = await login(vctx);
      const player = authed(vctx, cookie);

      let bs = (await player.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.syncHealth).toEqual({
        lastSyncAt: null,
        lastSyncSource: null,
        stale: false,
      });

      expect(
        (
          await vapi
            .post('/api/verifier/sync-projects')
            .send({ projects: [], syncSource: 'github-radar' })
        ).status,
      ).toBe(200);
      bs = (await player.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.syncHealth).toEqual({
        lastSyncAt: '2026-03-02T04:00:00.000Z',
        lastSyncSource: 'github-radar',
        stale: false,
      });

      vctx.advanceHours(12);
      bs = (await player.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.syncHealth.stale).toBe(false);

      vctx.advanceHours(1);
      bs = (await player.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.syncHealth.stale).toBe(true);

      expect(
        (
          await vapi
            .post('/api/verifier/sync-projects')
            .send({ projects: [], syncSource: 'cron' })
        ).status,
      ).toBe(200);
      bs = (await player.get('/api/bootstrap')).body as BootstrapResponse;
      expect(bs.stats.syncHealth).toMatchObject({
        lastSyncAt: '2026-03-02T17:00:00.000Z',
        lastSyncSource: 'cron',
        stale: false,
      });
    } finally {
      vctx.db.close();
    }
  });

  it('releases mature escrow rewards from the background timer', async () => {
    const ctx = createTestContext({ escrowTimerMs: 20 });
    const stop = ctx.app.locals.stopEscrowTimer as (() => void) | undefined;
    try {
      const nowIso = ctx.getNow().toISOString();
      const pastIso = new Date(ctx.getNow().getTime() - 3_600_000).toISOString();
      ctx.db
        .prepare(
          "INSERT INTO escrow_rewards (id, source_type, ref_id, summary, amount, bucket_id, release_at, released_at, created_at) VALUES ('escrow-timer', 'milestone', 'ms-1', '计时器测试', 40, 'general', ?, NULL, ?)",
        )
        .run(pastIso, nowIso);

      let released = false;
      for (let attempt = 0; attempt < 25; attempt += 1) {
        const row = ctx.db
          .prepare("SELECT released_at FROM escrow_rewards WHERE id = 'escrow-timer'")
          .get() as { released_at: string | null };
        if (row.released_at) {
          released = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(released).toBe(true);
      const bucket = ctx.db
        .prepare("SELECT balance FROM buckets WHERE id = 'general'")
        .get() as { balance: number };
      expect(bucket.balance).toBe(40);
    } finally {
      stop?.();
      ctx.db.close();
    }
  });

  it('blocks SSRF targets and private DNS/redirects in POST /api/wishes/parse-link', async () => {
    const blockedTargets = [
      'http://127.0.0.1/secret',
      'http://169.254.169.254/latest/meta-data',
      'http://10.0.0.1/admin',
      'http://192.168.1.10/',
      'http://0.0.0.0/',
      'http://[::1]/',
      'http://localhost:3000/',
      'file:///etc/passwd',
      'ftp://example.com/file',
    ];
    const ctx = createTestContext();
    try {
      const cookie = await login(ctx);
      const api = authed(ctx, cookie);
      for (const target of blockedTargets) {
        const res = await api.post('/api/wishes/parse-link').send({ textOrUrl: target });
        expect(res.status).toBe(400);
        expect(['UNSAFE_URL', 'INVALID_URL']).toContain(res.body.error);
      }
    } finally {
      ctx.db.close();
    }

    const privateCtx = createTestContext({
      wishLinkLookup: async () => ['10.0.0.5'],
      wishLinkFetcher: async () => ({ status: 200, headers: {}, body: '<title>never</title>' }),
    });
    try {
      const privateCookie = await login(privateCtx);
      const privateApi = authed(privateCtx, privateCookie);
      const res = await privateApi
        .post('/api/wishes/parse-link')
        .send({ textOrUrl: 'http://rebind.example/' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('UNSAFE_URL');
    } finally {
      privateCtx.db.close();
    }
  });

  it('re-validates every redirect hop and blocks redirects to localhost', async () => {
    let fetchCount = 0;
    const ctx = createTestContext({
      wishLinkLookup: async (hostname) => (hostname === 'public.example' ? ['93.184.216.34'] : []),
      wishLinkFetcher: async () => {
        fetchCount += 1;
        return {
          status: 302,
          headers: { location: 'http://127.0.0.1/secret' },
          body: '',
        };
      },
    });
    try {
      const cookie = await login(ctx);
      const api = authed(ctx, cookie);
      const res = await api
        .post('/api/wishes/parse-link')
        .send({ textOrUrl: 'https://public.example/start' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('UNSAFE_URL');
      expect(fetchCount).toBe(1);
    } finally {
      ctx.db.close();
    }
  });

  it('extracts og metadata and price hints from public HTML with a mock fetcher', async () => {
    const lookup = async (hostname: string): Promise<string[]> =>
      hostname === 'shop.example' ? ['93.184.216.34'] : [];
    const fetcher = async (url: string) => {
      if (url === 'https://shop.example/products/chair') {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: `<!doctype html><html><head>
            <title>Fallback Chair</title>
            <meta property="og:title" content="Cozy &amp; Comfy Chair" />
            <meta property="og:image" content="/images/chair.jpg" />
            <meta property="og:price:amount" content="1,299.00" />
          </head><body>Buy now</body></html>`,
        };
      }
      if (url === 'https://shop.example/lamp') {
        return {
          status: 200,
          headers: {},
          body: '<html><head><title>Nice Lamp</title></head><body>价格 ￥123 包邮</body></html>',
        };
      }
      return { status: 404, headers: {}, body: '' };
    };
    const ctx = createTestContext({ wishLinkLookup: lookup, wishLinkFetcher: fetcher });
    try {
      const cookie = await login(ctx);
      const api = authed(ctx, cookie);

      const chair = await api.post('/api/wishes/parse-link').send({
        textOrUrl: '朋友推荐这个 https://shop.example/products/chair 很舒服',
      });
      expect(chair.status).toBe(200);
      expect(chair.body).toEqual({
        title: 'Cozy & Comfy Chair',
        price: 1299,
        imageUrl: 'https://shop.example/images/chair.jpg',
        productUrl: 'https://shop.example/products/chair',
      });

      const lamp = await api
        .post('/api/wishes/parse-link')
        .send({ textOrUrl: 'https://shop.example/lamp' });
      expect(lamp.status).toBe(200);
      expect(lamp.body).toEqual({
        title: 'Nice Lamp',
        price: 123,
        imageUrl: '',
        productUrl: 'https://shop.example/lamp',
      });
    } finally {
      ctx.db.close();
    }

    const redirectFetcher = async (url: string) => {
      if (url === 'https://shop.example/old') {
        return { status: 301, headers: { location: '/products/chair' }, body: '' };
      }
      return fetcher(url);
    };
    const redirectCtx = createTestContext({
      wishLinkLookup: lookup,
      wishLinkFetcher: redirectFetcher,
    });
    try {
      const rcookie = await login(redirectCtx);
      const rapi = authed(redirectCtx, rcookie);
      const redirected = await rapi
        .post('/api/wishes/parse-link')
        .send({ textOrUrl: 'https://shop.example/old' });
      expect(redirected.status).toBe(200);
      expect(redirected.body.productUrl).toBe('https://shop.example/products/chair');
      expect(redirected.body.title).toBe('Cozy & Comfy Chair');
    } finally {
      redirectCtx.db.close();
    }
  });

  it('enforces redirect limits, body size limits, and request timeouts in the link parser', async () => {
    const publicLookup = async () => ['93.184.216.34'];
    let hops = 0;
    await expect(
      parseWishLink('https://loop.example/start', {
        lookup: publicLookup,
        fetcher: async () => {
          hops += 1;
          return { status: 302, headers: { location: `/hop-${hops}` }, body: '' };
        },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'TOO_MANY_REDIRECTS' });
    expect(hops).toBe(4);

    await expect(
      parseWishLink('https://big.example/', {
        lookup: publicLookup,
        fetcher: async () => ({ status: 200, headers: {}, body: 'x'.repeat(1024 * 1024 + 1) }),
      }),
    ).rejects.toMatchObject({ status: 400, code: 'LINK_TOO_LARGE' });

    await expect(
      parseWishLink('https://slow.example/', {
        lookup: publicLookup,
        timeoutMs: 30,
        fetcher: () => new Promise(() => {}),
      }),
    ).rejects.toMatchObject({ status: 400, code: 'LINK_TIMEOUT' });
  });

  it('auto-parses verifier wishes from textOrUrl and falls back gracefully when fetching fails', async () => {
    const lookup = async (hostname: string): Promise<string[]> => {
      if (hostname === 'shop.example' || hostname === 'cdn.shop.example') return ['93.184.216.34'];
      if (hostname === 'down.example') return ['93.184.216.35'];
      return [];
    };
    const fetcher = async (url: string) => {
      if (url === 'https://shop.example/products/chair') {
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><head><meta property="og:title" content="露营椅"><meta property="og:image" content="https://cdn.shop.example/chair.jpg"><meta property="og:price:amount" content="1299"></head></html>',
        };
      }
      throw new Error('network down');
    };
    const vctx = createTestContext({
      verifierApiKey: VERIFIER_KEY,
      wishLinkLookup: lookup,
      wishLinkFetcher: fetcher,
    });
    try {
      const vapi = verifierApi(vctx);
      const parsed = await vapi.post('/api/verifier/wishes').send({
        textOrUrl: 'https://shop.example/products/chair',
        wishType: 'experience',
      });
      expect(parsed.status).toBe(200);
      expect(parsed.body.wish).toMatchObject({
        title: '露营椅',
        wishType: 'experience',
        price: 1299,
        imageUrl: 'https://cdn.shop.example/chair.jpg',
        productUrl: 'https://shop.example/products/chair',
        shardsRequired: 3,
        coolingHours: 168,
      });

      const fallback = await vapi.post('/api/verifier/wishes').send({
        textOrUrl: 'https://down.example/item',
        price: 80,
        wishType: 'item',
      });
      expect(fallback.status).toBe(200);
      expect(fallback.body.wish).toMatchObject({
        title: 'down.example/item',
        wishType: 'item',
        price: 80,
        productUrl: 'https://down.example/item',
        coolingHours: 72,
        shardsRequired: 0,
      });

      const plainText = await vapi.post('/api/verifier/wishes').send({
        textOrUrl: '朋友推荐的露营椅',
      });
      expect(plainText.status).toBe(200);
      expect(plainText.body.wish).toMatchObject({
        title: '朋友推荐的露营椅',
        price: 0,
        wishType: 'item',
      });
    } finally {
      vctx.db.close();
    }
  });
});

describe('v3 adversarial review regressions', () => {
  it('strips intranet/private og:image URLs during link parsing and passes pinned resolved IP to fetcher', async () => {
    let observedAddress: string | undefined;
    const vctx = createTestContext({
      authRequired: false,
      wishLinkLookup: async (host) => (host === 'safe.example' ? ['93.184.216.34'] : ['127.0.0.1']),
      wishLinkFetcher: async (_url, init) => {
        observedAddress = init.resolvedAddress;
        return {
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><head><meta property="og:title" content="商品"/><meta property="og:image" content="http://127.0.0.1:8080/admin.png"/></head><body>¥199</body></html>',
        };
      },
    });
    try {
      const res = await request(vctx.app)
        .post('/api/wishes/parse-link')
        .set(CSRF_HEADER)
        .send({ textOrUrl: 'https://safe.example/item' });
      expect(res.status).toBe(200);
      expect(observedAddress).toBe('93.184.216.34');
      expect(res.body.title).toBe('商品');
      expect(res.body.imageUrl).toBe('');
    } finally {
      vctx.db.close();
    }
  });

  it('allows revenue and refund sharing the same externalId, caps refunds at awarded commission, and rejects unknown sources', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      // Seed 500 unrelated funds in general
      vctx.db.prepare("UPDATE buckets SET balance = 500 WHERE id = 'general'").run();

      // Unknown source refund -> 404
      const unknownRefund = await vapi
        .post('/api/verifier/revenue/refund')
        .send({ source: 'nonexistent', externalId: 'ord-1', refundAmount: 100 });
      expect(unknownRefund.status).toBe(404);
      expect(unknownRefund.body.error).toBe('REVENUE_NOT_FOUND');

      // Record 1000 net revenue at 12% = 120 commission with externalId 'ord-42'
      const rev = await vapi
        .post('/api/verifier/revenue')
        .send({ source: 'shop', externalId: 'ord-42', netRevenue: 1000, commissionRate: 0.12 });
      expect(rev.status).toBe(200);
      expect(rev.body.awardedAmount).toBe(120);

      // Refund referencing the SAME externalId 'ord-42' with refundAmount 500 must NOT collide (200) and MUST cap at 120 (not drain the 500 unrelated funds!)
      const ref = await vapi
        .post('/api/verifier/revenue/refund')
        .send({ source: 'shop', externalId: 'ord-42', refundAmount: 500, reason: '全额退款' });
      expect(ref.status).toBe(200);
      expect(ref.body.duplicate).toBe(false);
      expect(ref.body.reversedAmount).toBe(120);
      expect(ref.body.bootstrap.buckets.find((b: Bucket) => b.id === 'general').balance).toBe(500);
    } finally {
      vctx.db.close();
    }
  });

  it('backfills legacy v2 ledger revenue rows into revenue_events during migration', () => {
    const db = openDatabase(':memory:', { seed: true });
    try {
      // Simulate a legacy v2 revenue ledger row created without a revenue_events entry
      db.prepare('DELETE FROM revenue_events').run();
      db.prepare(
        "INSERT INTO ledger (id, type, amount_delta, shards_delta, bucket_id, ref_id, summary, created_at) VALUES ('leg-rev-1', 'revenue', 120, 0, 'general', 'legacy-ref-1', '旧版营收', ?)",
      ).run(BASE_CLOCK);

      // Re-run migrate() -> should backfill without duplicating
      migrate(db);
      migrate(db);
      const bootstrap = getBootstrap(db, false, new Date(BASE_CLOCK));
      expect(bootstrap.stats.realOutcomes.monthlyGrossRevenue).toBe(1000);
    } finally {
      db.close();
    }
  });
});

describe('v4 schema migration and task specs', () => {
  it('migrates v3 rows in place and preserves their data with safe defaults', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`
        CREATE TABLE buckets (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT 'wallet',
          color TEXT NOT NULL DEFAULT 'amber', balance INTEGER NOT NULL DEFAULT 0,
          is_default INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
        );
        CREATE TABLE goals (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
          category TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', color TEXT NOT NULL DEFAULT 'indigo',
          start_weight REAL, target_weight REAL, current_weight REAL,
          stabilize_days_required INTEGER NOT NULL DEFAULT 3, sort_order INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE milestones (
          id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
          title TEXT NOT NULL, target_value REAL, reward_shards INTEGER NOT NULL DEFAULT 0,
          reward_amount INTEGER NOT NULL DEFAULT 0, reward_bucket_id TEXT NOT NULL REFERENCES buckets(id),
          is_major INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0,
          completed_at TEXT, review_status TEXT NOT NULL DEFAULT 'idle', submitted_at TEXT,
          submission_note TEXT NOT NULL DEFAULT '', evidence_url TEXT NOT NULL DEFAULT '',
          review_note TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE actions (
          id TEXT PRIMARY KEY, goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL, title TEXT NOT NULL,
          reward_amount INTEGER NOT NULL, bucket_id TEXT NOT NULL REFERENCES buckets(id),
          max_per_day INTEGER NOT NULL DEFAULT 1, archived INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
        );
        CREATE TABLE focus_tasks (
          id TEXT PRIMARY KEY, external_id TEXT NOT NULL, project_external_id TEXT, project_title TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL, priority_score REAL NOT NULL DEFAULT 0, is_urgent INTEGER NOT NULL DEFAULT 0, due_at TEXT,
          base_reward_amount INTEGER NOT NULL DEFAULT 0, starter_bonus_amount INTEGER NOT NULL DEFAULT 0,
          reward_shards INTEGER NOT NULL DEFAULT 0, bucket_id TEXT NOT NULL REFERENCES buckets(id), source TEXT NOT NULL DEFAULT '',
          reason TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', submitted_at TEXT,
          submission_note TEXT NOT NULL DEFAULT '', evidence_url TEXT NOT NULL DEFAULT '', review_note TEXT NOT NULL DEFAULT '',
          completed_at TEXT, updated_at TEXT NOT NULL
        );
        CREATE TABLE radar_projects (
          id TEXT PRIMARY KEY, external_id TEXT NOT NULL, title TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'ops',
          status TEXT NOT NULL DEFAULT 'active', heartbeat_days INTEGER NOT NULL DEFAULT 7,
          days_since_activity INTEGER NOT NULL DEFAULT 0, health TEXT NOT NULL DEFAULT 'fresh',
          last_activity_at TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', next_action TEXT NOT NULL DEFAULT '',
          source_url TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
        );
      `);
      db.prepare(
        "INSERT INTO buckets (id, name, created_at) VALUES ('general', '旧综合池', '2026-01-01T00:00:00.000Z')",
      ).run();
      db.prepare(
        "INSERT INTO goals (id, title, category, created_at) VALUES ('old-goal', '旧目标', 'project', '2026-01-01T00:00:00.000Z')",
      ).run();
      db.prepare(
        "INSERT INTO milestones (id, goal_id, title, reward_bucket_id, sort_order) VALUES ('old-milestone', 'old-goal', '旧里程碑', 'general', 0)",
      ).run();
      db.prepare(
        "INSERT INTO actions (id, goal_id, title, reward_amount, bucket_id, created_at) VALUES ('old-action', 'old-goal', '旧行动', 12, 'general', '2026-01-01T00:00:00.000Z')",
      ).run();
      db.prepare(
        "INSERT INTO focus_tasks (id, external_id, title, base_reward_amount, bucket_id, updated_at) VALUES ('old-focus', 'old-ext', '旧重点', 20, 'general', '2026-01-01T00:00:00.000Z')",
      ).run();
      db.prepare(
        "INSERT INTO radar_projects (id, external_id, title, last_activity_at, updated_at) VALUES ('old-radar', 'old-project', '旧项目', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ).run();

      migrate(db);
      migrate(db);

      expect(db.prepare('SELECT * FROM actions WHERE id = ?').get('old-action')).toMatchObject({
        title: '旧行动',
        checkin_policy: 'instant',
        spec_json: '{}',
        step_progress_date: '',
        step_progress_json: '[]',
      });
      expect(db.prepare('SELECT * FROM focus_tasks WHERE id = ?').get('old-focus')).toMatchObject({
        title: '旧重点',
        owner_type: 'human',
        readiness: 'actionable',
        spec_json: '{}',
        step_progress_json: '[]',
        snoozed_until: null,
        snooze_count: 0,
      });
      expect(db.prepare('SELECT * FROM milestones WHERE id = ?').get('old-milestone')).toMatchObject({
        title: '旧里程碑',
        spec_json: '{}',
      });
      expect(db.prepare('SELECT * FROM radar_projects WHERE id = ?').get('old-radar')).toMatchObject({
        title: '旧项目',
        agent_task_count: 0,
        human_task_count: 0,
        needs_clarification_count: 0,
      });
    } finally {
      db.close();
    }
  });

  it('seeds concrete v4 specs and policies without personal data', async () => {
    const bs = (await api.get('/api/bootstrap')).body as BootstrapResponse;
    expect(bs.actions).toHaveLength(3);
    expect(bs.actions.every((action) => action.spec.instruction?.length)).toBe(true);
    expect(bs.actions.every((action) => action.spec.steps?.length)).toBe(true);
    expect(bs.actions.every((action) => action.spec.doneCriteria?.length)).toBe(true);
    expect(bs.actions.every((action) => action.checkinPolicy === 'instant')).toBe(true);
    expect(bs.goals.flatMap((goal) => goal.milestones)).toHaveLength(6);
    expect(
      bs.goals
        .flatMap((goal) => goal.milestones)
        .every((milestone) => milestone.spec.instruction?.length && milestone.spec.steps?.length),
    ).toBe(true);
  });
});

describe('v4 strict referee isolation', () => {
  it('blocks every player-owned CRUD and direct completion mutation', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const cookie = await login(vctx);
      const player = authed(vctx, cookie);
      const blocked = [
        await player.post('/api/actions').send({ title: 'x', rewardAmount: 1, bucketId: 'general' }),
        await player.patch('/api/actions/action-morning-move').send({ title: 'x' }),
        await player.delete('/api/actions/action-morning-move'),
        await player.post('/api/goals').send({ title: 'x', category: 'project' }),
        await player.patch('/api/goals/goal-project-demo').send({ title: 'x' }),
        await player.delete('/api/goals/goal-project-demo'),
        await player.post('/api/goals/goal-project-demo/milestones').send({ title: 'x' }),
        await player.patch('/api/milestones/milestone-project-scope').send({ title: 'x' }),
        await player.delete('/api/milestones/milestone-project-scope'),
        await player.post('/api/milestones/milestone-project-scope/complete').send({}),
      ];
      for (const res of blocked) {
        expect(res.status).toBe(403);
        expect(res.body.error).toBe('VERIFIER_REQUIRED');
      }
    } finally {
      vctx.db.close();
    }
  });

  it('blocks pending wish weakening and deletion but allows metadata and raises', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const cookie = await login(vctx);
      const player = authed(vctx, cookie);
      const created = await player
        .post('/api/wishes')
        .send({ title: '大件', price: 100, bucketId: 'general', shardsRequired: 2, coolingHours: 72 });
      expect(created.status).toBe(200);
      const wishId = created.body.wish.id as string;
      const blocked = [
        await player.patch(`/api/wishes/${wishId}`).send({ price: 99 }),
        await player.patch(`/api/wishes/${wishId}`).send({ shardsRequired: 1 }),
        await player.patch(`/api/wishes/${wishId}`).send({ coolingHours: 71 }),
        await player.patch(`/api/wishes/${wishId}`).send({ coolingUntil: '2026-03-02T05:00:00.000Z' }),
        await player.delete(`/api/wishes/${wishId}`),
      ];
      for (const res of blocked) {
        expect(res.status).toBe(403);
        expect(res.body.error).toBe('VERIFIER_REQUIRED');
      }
      const allowed = await player
        .patch(`/api/wishes/${wishId}`)
        .send({ title: '大件改名', price: 101, shardsRequired: 3, coolingHours: 73 });
      expect(allowed.status).toBe(200);
      expect(allowed.body.wish).toMatchObject({ title: '大件改名', price: 101, shardsRequired: 3 });
    } finally {
      vctx.db.close();
    }
  });

  it('blocks positive-balance archive in all modes and succeeds once balance is zero', async () => {
    await earnGeneral45(api);
    const failed = await api.patch('/api/buckets/general').send({ archived: true });
    expect(failed.status).toBe(409);
    expect(failed.body.error).toBe('BUCKET_HAS_BALANCE');
    const moved = await api
      .post('/api/buckets/transfer')
      .send({ fromBucketId: 'general', toBucketId: 'tech', amount: 45 });
    expect(moved.status).toBe(200);
    const archived = await api.patch('/api/buckets/general').send({ archived: true });
    expect(archived.status).toBe(200);
    expect(archived.body.bucket.archived).toBe(true);
  });
});

describe('v4 verifier CRUD', () => {
  it('rejects referee CRUD without a bearer token', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const routes: Array<[string, string]> = [
        ['post', '/api/verifier/actions'],
        ['patch', '/api/verifier/actions/action-morning-move'],
        ['delete', '/api/verifier/actions/action-morning-move'],
        ['post', '/api/verifier/goals'],
        ['patch', '/api/verifier/goals/goal-project-demo'],
        ['delete', '/api/verifier/goals/goal-project-demo'],
        ['post', '/api/verifier/goals/goal-project-demo/milestones'],
        ['patch', '/api/verifier/milestones/milestone-project-scope'],
        ['delete', '/api/verifier/milestones/milestone-project-scope'],
        ['patch', '/api/verifier/wishes/nope'],
        ['delete', '/api/verifier/wishes/nope'],
      ];
      for (const [method, url] of routes) {
        const res =
          method === 'post'
            ? await request(vctx.app).post(url).send({})
            : method === 'patch'
              ? await request(vctx.app).patch(url).send({})
              : await request(vctx.app).delete(url);
        expect(res.status).toBe(401);
        expect(res.body.error).toBe('UNAUTHORIZED');
      }
    } finally {
      vctx.db.close();
    }
  });

  it('supports referee actions, goals, milestones, and wish fixes', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const spec: TaskSpec = {
        instruction: ' 交付一个可验证功能 ',
        steps: [' 写代码 ', ' 跑测试 '],
        doneCriteria: ' 测试通过 ',
        estimateMinutes: 120,
        proofHint: ' 测试链接 ',
        contextTag: 'desk',
        sourceUrl: 'ftp://example.com/invalid',
      };
      const action = await request(vctx.app)
        .post('/api/verifier/actions')
        .set('Authorization', `Bearer ${VERIFIER_KEY}`)
        .send({ title: '裁判行动', rewardAmount: 100, bucketId: 'general', checkinPolicy: 'note', spec });
      expect(action.status).toBe(200);
      expect(action.body.action.spec).toMatchObject({
        instruction: '交付一个可验证功能',
        steps: ['写代码', '跑测试'],
        doneCriteria: '测试通过',
        sourceUrl: '',
      });
      const actionId = action.body.action.id as string;
      const patchedAction = await request(vctx.app)
        .patch(`/api/verifier/actions/${actionId}`)
        .set('Authorization', `Bearer ${VERIFIER_KEY}`)
        .send({ rewardAmount: 120, maxPerDay: 2, sortOrder: 9, spec: { ...spec, steps: ['只做一步'] } });
      expect(patchedAction.status).toBe(200);
      expect(patchedAction.body.action).toMatchObject({ rewardAmount: 120, maxPerDay: 2, sortOrder: 9 });
      expect(((
        await request(vctx.app)
        .delete(`/api/verifier/actions/${actionId}`)
        .set('Authorization', `Bearer ${VERIFIER_KEY}`)
      ).body.bootstrap.actions as ActionItem[]).find((action) => action.id === actionId)!.archived).toBe(true);

      const goal = await request(vctx.app)
        .post('/api/verifier/goals')
        .set('Authorization', `Bearer ${VERIFIER_KEY}`)
        .send({
          title: '裁判目标',
          category: 'project',
          milestones: [{ title: '裁判里程碑', rewardAmount: 50, spec }],
        });
      expect(goal.status).toBe(200);
      const goalId = goal.body.goal.id as string;
      const milestoneId = goal.body.goal.milestones[0].id as string;
      const patchedGoal = await request(vctx.app)
        .patch(`/api/verifier/goals/${goalId}`)
        .set('Authorization', `Bearer ${VERIFIER_KEY}`)
        .send({ title: '裁判目标改名' });
      expect(patchedGoal.status).toBe(200);
      const patchedMilestone = await request(vctx.app)
        .patch(`/api/verifier/milestones/${milestoneId}`)
        .set('Authorization', `Bearer ${VERIFIER_KEY}`)
        .send({ rewardAmount: 60, spec: { ...spec, contextTag: 'any' } });
      expect(patchedMilestone.status).toBe(200);
      expect(patchedMilestone.body.milestone.spec.contextTag).toBe('any');
      expect((await request(vctx.app)
        .delete(`/api/verifier/milestones/${milestoneId}`)
        .set('Authorization', `Bearer ${VERIFIER_KEY}`)).status).toBe(200);
      expect((await request(vctx.app)
        .delete(`/api/verifier/goals/${goalId}`)
        .set('Authorization', `Bearer ${VERIFIER_KEY}`)).status).toBe(200);

      const cookie = await login(vctx);
      const player = authed(vctx, cookie);
      const wish = await player
        .post('/api/wishes')
        .send({ title: '需修正', price: 100, bucketId: 'general', shardsRequired: 2, coolingHours: 72 });
      const wishId = wish.body.wish.id as string;
      const fixed = await request(vctx.app)
        .patch(`/api/verifier/wishes/${wishId}`)
        .set('Authorization', `Bearer ${VERIFIER_KEY}`)
        .send({ price: 80, shardsRequired: 1, coolingHours: 1, coolingUntil: '2026-03-02T05:00:00.000Z' });
      expect(fixed.status).toBe(200);
      expect(fixed.body.wish).toMatchObject({ price: 80, shardsRequired: 1, coolingHours: 1 });
      expect((await request(vctx.app)
        .delete(`/api/verifier/wishes/${wishId}`)
        .set('Authorization', `Bearer ${VERIFIER_KEY}`)).status).toBe(200);
    } finally {
      vctx.db.close();
    }
  });
});

describe('v4 player task progress and snooze', () => {
  it('requires notes and persists action step progress with daily reset', async () => {
    const created = await api.post('/api/actions').send({
      title: '记录型行动',
      rewardAmount: 5,
      bucketId: 'general',
      checkinPolicy: 'note',
      spec: { steps: ['第一步', '第二步', '第三步'] },
    });
    expect(created.status).toBe(200);
    const actionId = created.body.action.id as string;
    const empty = await api.post(`/api/actions/${actionId}/checkin`).send({ note: ' x ' });
    expect(empty.status).toBe(400);
    expect(empty.body.error).toBe('NOTE_REQUIRED');
    expect(empty.body.message).toBe('请简短记录今天具体完成了什么');

    const steps = await api.post(`/api/actions/${actionId}/steps`).send({ completedStepIndexes: [2, 0] });
    expect(steps.status).toBe(200);
    expect(steps.body.action.completedStepIndexes).toEqual([0, 2]);
    expect((await api.get('/api/bootstrap')).body.actions.find((action: ActionItem) => action.id === actionId)!.completedStepIndexes).toEqual([0, 2]);

    ctx.advanceDays(1);
    expect((await api.get('/api/bootstrap')).body.actions.find((action: ActionItem) => action.id === actionId)!.completedStepIndexes).toEqual([]);
    const checkin = await api.post(`/api/actions/${actionId}/checkin`).send({ note: '已完成全部步骤' });
    expect(checkin.status).toBe(200);
    expect(checkin.body.bootstrap.actions.find((action: ActionItem) => action.id === actionId)!.completedStepIndexes).toEqual([]);
    const invalid = await api.post(`/api/actions/${actionId}/steps`).send({ completedStepIndexes: [3] });
    expect(invalid.status).toBe(400);
  });

  it('supports focus steps, snooze, unsnooze, and protected sync state', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const cookie = await login(vctx);
      const player = authed(vctx, cookie);
      const taskSpec = { steps: ['步骤一', '步骤二', '步骤三'] };
      const synced = await vapi.post('/api/verifier/sync-projects').send({
        projects: [{
          externalId: 'v4-project',
          title: 'V4 项目',
          category: 'dev',
          status: 'active',
          heartbeatDays: 7,
          lastActivityAt: vctx.getNow().toISOString(),
        }],
        syncSource: 'v4-sync',
        focusTasks: [
          {
            externalId: 'v4-pending',
            projectExternalId: 'v4-project',
            title: '待验收任务',
            priorityScore: 90,
            baseRewardAmount: 20,
            ownerType: 'agent',
            readiness: 'needs_clarification',
            spec: taskSpec,
          },
          {
            externalId: 'v4-completed',
            projectExternalId: 'v4-project',
            title: '已完成任务',
            priorityScore: 80,
            baseRewardAmount: 20,
            ownerType: 'human',
            readiness: 'actionable',
            spec: taskSpec,
          },
          {
            externalId: 'v4-stale',
            projectExternalId: 'v4-project',
            title: '过期任务',
            priorityScore: 70,
            baseRewardAmount: 20,
          },
        ],
      });
      expect(synced.status).toBe(200);
      const pendingTask = (synced.body.bootstrap.focusTasks as FocusTask[]).find(
        (task) => task.externalId === 'v4-pending',
      )!;
      const completedTask = (synced.body.bootstrap.focusTasks as FocusTask[]).find(
        (task) => task.externalId === 'v4-completed',
      )!;

      const steps = await player
        .post(`/api/focus-tasks/${pendingTask.id}/steps`)
        .send({ completedStepIndexes: [1, 2] });
      expect(steps.status).toBe(200);
      expect(steps.body.focusTask.completedStepIndexes).toEqual([1, 2]);
      const snoozed = await player
        .post(`/api/focus-tasks/${pendingTask.id}/snooze`)
        .send({ hours: 100, reason: '等待资料' });
      expect(snoozed.status).toBe(200);
      expect(snoozed.body.focusTask.snoozeCount).toBe(1);
      expect(snoozed.body.focusTask.snoozedUntil).toBe('2026-03-05T04:00:00.000Z');
      const unsnoozed = await player.post(`/api/focus-tasks/${pendingTask.id}/unsnooze`).send({});
      expect(unsnoozed.status).toBe(200);
      expect(unsnoozed.body.focusTask).toMatchObject({ snoozedUntil: null, snoozeCount: 1 });
      const snoozedAgain = await player
        .post(`/api/focus-tasks/${pendingTask.id}/snooze`)
        .send({ hours: 1 });
      expect(snoozedAgain.body.focusTask.snoozeCount).toBe(2);

      expect((await player.post(`/api/focus-tasks/${pendingTask.id}/submit`).send({ note: '待审' })).status).toBe(200);
      expect((await player.post(`/api/focus-tasks/${completedTask.id}/submit`).send({ note: '完成' })).status).toBe(200);
      expect((await vapi.post(`/api/verifier/focus-tasks/${completedTask.id}/approve`).send({
        evidenceType: 'log',
        evidenceSummary: 'verified',
        splitRelease: false,
      })).status).toBe(200);

      const resynced = await vapi.post('/api/verifier/sync-projects').send({
        projects: [{
          externalId: 'v4-project',
          title: 'V4 项目更新',
          category: 'dev',
          status: 'active',
          heartbeatDays: 7,
          lastActivityAt: vctx.getNow().toISOString(),
        }],
        syncSource: 'v4-sync',
        focusTasks: [
          {
            externalId: 'v4-pending',
            projectExternalId: 'v4-project',
            title: '待验收任务更新',
            priorityScore: 95,
            baseRewardAmount: 25,
            ownerType: 'agent',
            readiness: 'waiting',
            spec: { steps: ['新步骤一', '新步骤二'] },
          },
          {
            externalId: 'v4-completed',
            projectExternalId: 'v4-project',
            title: '已完成任务更新',
            priorityScore: 85,
            baseRewardAmount: 25,
          },
        ],
        replaceFocusTasks: true,
      });
      expect(resynced.status).toBe(200);
      const tasks = resynced.body.bootstrap.focusTasks as FocusTask[];
      const pending = tasks.find((task) => task.externalId === 'v4-pending')!;
      expect(pending).toMatchObject({
        status: 'pending_review',
        title: '待验收任务更新',
        completedStepIndexes: [1],
        snoozeCount: 2,
      });
      expect(pending.snoozedUntil).toBe(snoozedAgain.body.focusTask.snoozedUntil);
      expect(pending.submittedAt).toBeTruthy();
      expect(tasks.find((task) => task.externalId === 'v4-completed')!.status).toBe('completed');
      expect(tasks.find((task) => task.externalId === 'v4-stale')!.status).toBe('archived');
      const project = (resynced.body.bootstrap.radarProjects as RadarProject[]).find(
        (item) => item.externalId === 'v4-project',
      )!;
      expect(project).toMatchObject({ agentTaskCount: 1, humanTaskCount: 1, needsClarificationCount: 0 });
    } finally {
      vctx.db.close();
    }
  });
});

describe('v4 bootstrap statistics', () => {
  it('computes pending review totals and the Shanghai weekly recap', async () => {
    const now = ctx.getNow();
    ctx.db.prepare(
      `INSERT INTO focus_tasks (
        id, external_id, title, priority_score, base_reward_amount, bucket_id, source, reason,
        owner_type, readiness, spec_json, step_progress_json, snoozed_until, snooze_count,
        status, submitted_at, submission_note, evidence_url, review_note, completed_at, updated_at
      ) VALUES ('stat-focus', 'stat-focus', '统计任务', 1, 0, 'general', 'test', '',
        'human', 'actionable', '{}', '[]', NULL, 0, 'pending_review', ?, '', '', '', NULL, ?)`,
    ).run(now.toISOString(), now.toISOString());
    ctx.db.prepare(
      `INSERT INTO weight_logs (
        id, goal_id, log_date, weight_kg, note, created_at, verification_status
      ) VALUES ('stat-weight-pending', 'goal-weight-demo', '2026-03-03', 74, '', ?, 'pending')`,
    ).run(now.toISOString());
    ctx.db.prepare(
      `INSERT INTO milestones (
        id, goal_id, title, reward_shards, reward_amount, reward_bucket_id, is_major, completed,
        completed_at, review_status, submitted_at, submission_note, evidence_url, review_note,
        spec_json, sort_order
      ) VALUES ('stat-milestone', 'goal-project-demo', '统计里程碑', 0, 0, 'general', 0, 0,
        NULL, 'pending_review', ?, '', '', '', '{}', 99)`,
    ).run(now.toISOString());
    ctx.db.prepare(
      `INSERT INTO weight_logs (
        id, goal_id, log_date, weight_kg, note, created_at, verification_status, verified_at
      ) VALUES ('stat-weight', 'goal-weight-demo', '2026-03-01', 75, '', ?, 'verified', ?)`,
    ).run(now.toISOString(), now.toISOString());
    ctx.db.prepare(
      `INSERT INTO weight_logs (
        id, goal_id, log_date, weight_kg, note, created_at, verification_status, verified_at
      ) VALUES ('stat-weight-2', 'goal-weight-demo', '2026-03-02', 73.5, '', ?, 'verified', ?)`,
    ).run(now.toISOString(), now.toISOString());
    ctx.db.prepare(
      `INSERT INTO revenue_events (id, source, external_id, event_kind, net_revenue, commission_rate, awarded_amount, bucket_id, summary, created_at)
       VALUES ('stat-revenue', 'stat', 'r', 'revenue', 500, 0.1, 50, 'general', '', ?)`,
    ).run(now.toISOString());
    ctx.db.prepare(
      `INSERT INTO revenue_events (id, source, external_id, event_kind, net_revenue, commission_rate, awarded_amount, bucket_id, summary, created_at)
       VALUES ('stat-refund', 'stat', 'f', 'refund', 100, 0, 0, NULL, '', ?)`,
    ).run(now.toISOString());
    ctx.db.prepare(
      `INSERT INTO focus_tasks (
        id, external_id, title, priority_score, base_reward_amount, bucket_id, source, reason,
        owner_type, readiness, spec_json, step_progress_json, snoozed_until, snooze_count,
        status, submitted_at, submission_note, evidence_url, review_note, completed_at, updated_at
      ) VALUES ('stat-delivery', 'stat-delivery', '交付任务', 1, 0, 'general', 'test', '',
        'human', 'actionable', '{}', '[]', NULL, 0, 'completed', NULL, '', '', '', ?, ?)`,
    ).run(now.toISOString(), now.toISOString());
    ctx.db.prepare(
      "UPDATE milestones SET completed = 1, completed_at = ? WHERE id = 'milestone-project-scope'",
    ).run(now.toISOString());
    ctx.db.prepare(
      `INSERT INTO wishes (id, title, wish_type, price, bucket_id, shards_required, cooling_hours, cooling_until, status, resisted_at, created_at)
       VALUES ('stat-wish', '统计心愿', 'item', 120, 'general', 0, 0, ?, 'resisted', ?, ?)`,
    ).run(now.toISOString(), now.toISOString(), now.toISOString());
    expect((await api.post('/api/actions/action-morning-move/checkin').send({})).status).toBe(200);

    const bs = (await api.get('/api/bootstrap')).body as BootstrapResponse;
    expect(bs.stats.pendingReviewSummary).toEqual({
      total: 3,
      focusTasks: 1,
      milestones: 1,
      weightLogs: 1,
    });
    expect(bs.stats.weeklyRecap).toEqual({
      weekKey: '2026-W10',
      verifiedRevenue: 400,
      verifiedDeliveries: 2,
      weightDeltaKg: -1.5,
      resistedAmount: 120,
      resistedCount: 1,
      activeDays: 1,
    });
  });

  it('enforces evidence check-in policy, step-progress state guards, safe URLs, partial sync preservation, and true weekly weight baseline', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const cookie = await login(vctx);
      const player = authed(vctx, cookie);

      // 1. Evidence policy requires a valid public evidenceUrl (2-char note alone is rejected)
      const evAct = await vapi.post('/api/verifier/actions').send({
        title: '发布实证任务',
        rewardAmount: 20,
        bucketId: 'general',
        checkinPolicy: 'evidence',
        spec: {
          steps: ['步骤一', '步骤二'],
          sourceUrl: 'http://user:pass@127.0.0.1:8080/internal',
        },
      });
      expect(evAct.status).toBe(200);
      expect(evAct.body.action.spec.sourceUrl).toBe('');
      const actId = evAct.body.action.id as string;

      expect((await player.post(`/api/actions/${actId}/checkin`).send({ note: 'ok' })).status).toBe(400);
      expect(
        (await player.post(`/api/actions/${actId}/checkin`).send({ note: 'ok', evidenceUrl: 'http://127.0.0.1/secret' })).status,
      ).toBe(400);
      const longNote = '详'.repeat(499);
      const okCheckin = await player
        .post(`/api/actions/${actId}/checkin`)
        .send({ note: longNote, evidenceUrl: 'https://example.com/post/1' });
      expect(okCheckin.status).toBe(200);
      expect(okCheckin.body.checkin.note).toContain('https://example.com/post/1');
      // Restricted suffixes (.local/.internal/.lan) are also rejected by link parser even if DNS resolves publicly
      const localSuffixParse = await player.post('/api/wishes/parse-link').send({ textOrUrl: 'http://service.internal/item' });
      expect(localSuffixParse.status).toBe(400);

      // 2. Step progress cannot be mutated on archived actions or submitted/completed focus tasks
      expect(
        (await request(vctx.app).delete(`/api/verifier/actions/${actId}`).set('Authorization', `Bearer ${VERIFIER_KEY}`)).status,
      ).toBe(200);
      expect((await player.post(`/api/actions/${actId}/steps`).send({ completedStepIndexes: [0] })).status).toBe(409);

      const sync1 = await vapi.post('/api/verifier/sync-projects').send({
        projects: [{
          externalId: 'p1-proj',
          title: 'P1 校验项目',
          category: 'dev',
          status: 'active',
          heartbeatDays: 3,
          lastActivityAt: vctx.getNow().toISOString(),
          sourceUrl: 'http://localhost:3999/issues/1',
          agentTaskCount: 4,
          humanTaskCount: 1,
          needsClarificationCount: 2,
        }],
        syncSource: 'p1-sync',
        focusTasks: [{
          externalId: 'p1-agent-task',
          projectExternalId: 'p1-proj',
          title: 'AI 后台任务',
          priorityScore: 50,
          baseRewardAmount: 10,
          ownerType: 'agent',
          readiness: 'waiting',
          spec: { instruction: '保持路由与规格', steps: ['第一步'], sourceUrl: 'http://192.168.1.5/admin' },
        }],
      });
      expect(sync1.status).toBe(200);
      const proj1 = (sync1.body.bootstrap.radarProjects as RadarProject[]).find((p) => p.externalId === 'p1-proj')!;
      expect(proj1.sourceUrl).toBe('');
      expect(proj1).toMatchObject({ agentTaskCount: 4, humanTaskCount: 1, needsClarificationCount: 2 });

      const task1 = (sync1.body.bootstrap.focusTasks as FocusTask[]).find((t) => t.externalId === 'p1-agent-task')!;
      expect(task1.spec.sourceUrl).toBe('');

      // 3. Partial sync preserves existing ownerType, readiness, and spec when omitted
      const sync2 = await vapi.post('/api/verifier/sync-projects').send({
        projects: [{
          externalId: 'p1-proj',
          title: 'P1 校验项目',
          category: 'dev',
          status: 'active',
          heartbeatDays: 3,
          lastActivityAt: vctx.getNow().toISOString(),
          agentTaskCount: 4,
          humanTaskCount: 1,
          needsClarificationCount: 2,
        }],
        syncSource: 'p1-sync',
        focusTasks: [{
          externalId: 'p1-agent-task',
          projectExternalId: 'p1-proj',
          title: 'AI 后台任务（部分更新）',
          priorityScore: 55,
          baseRewardAmount: 10,
        }],
      });
      expect(sync2.status).toBe(200);
      const task2 = (sync2.body.bootstrap.focusTasks as FocusTask[]).find((t) => t.externalId === 'p1-agent-task')!;
      expect(task2.ownerType).toBe('agent');
      expect(task2.readiness).toBe('waiting');
      expect(task2.spec.instruction).toBe('保持路由与规格');

      // Submitted focus task rejects /steps mutation
      expect((await player.post(`/api/focus-tasks/${task2.id}/submit`).send({ note: '提交' })).status).toBe(200);
      expect((await player.post(`/api/focus-tasks/${task2.id}/steps`).send({ completedStepIndexes: [0] })).status).toBe(409);

      // 4. Weekly weight recap uses the latest verified weight BEFORE week start, not oldest historical weight
      const nowIso = vctx.getNow().toISOString();
      vctx.db.prepare(
        `INSERT INTO weight_logs (id, goal_id, log_date, weight_kg, note, created_at, verification_status, verified_at)
         VALUES ('w-old', 'goal-weight-demo', '2026-01-10', 85.0, '', ?, 'verified', ?),
                ('w-pre-week', 'goal-weight-demo', '2026-03-01', 76.0, '', ?, 'verified', ?),
                ('w-in-week', 'goal-weight-demo', '2026-03-02', 75.2, '', ?, 'verified', ?)`,
      ).run(nowIso, nowIso, nowIso, nowIso, nowIso, nowIso);
      const bs = (await player.get('/api/bootstrap')).body as BootstrapResponse;
      // Week 2026-W10 starts 2026-03-02; baseline is 2026-03-01 (76.0), NOT 2026-01-10 (85.0)
      expect(bs.stats.weeklyRecap.weightDeltaKg).toBe(-0.8);
    } finally {
      vctx.db.close();
    }
  });
});

describe('v4.1 dismissal tombstones and sync-back', () => {
  it('migrates the v4 focus_tasks CHECK constraint to allow dismissed without losing rows or indexes', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`
        CREATE TABLE buckets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          icon TEXT NOT NULL DEFAULT 'wallet',
          color TEXT NOT NULL DEFAULT 'amber',
          balance INTEGER NOT NULL DEFAULT 0,
          is_default INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE focus_tasks (
          id TEXT PRIMARY KEY,
          external_id TEXT NOT NULL,
          project_external_id TEXT,
          project_title TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL,
          priority_score REAL NOT NULL DEFAULT 0,
          is_urgent INTEGER NOT NULL DEFAULT 0,
          due_at TEXT,
          base_reward_amount INTEGER NOT NULL DEFAULT 0 CHECK (base_reward_amount >= 0),
          starter_bonus_amount INTEGER NOT NULL DEFAULT 0 CHECK (starter_bonus_amount >= 0),
          reward_shards INTEGER NOT NULL DEFAULT 0 CHECK (reward_shards >= 0),
          bucket_id TEXT NOT NULL REFERENCES buckets(id),
          source TEXT NOT NULL DEFAULT '',
          reason TEXT NOT NULL DEFAULT '',
          owner_type TEXT NOT NULL DEFAULT 'human',
          readiness TEXT NOT NULL DEFAULT 'actionable',
          spec_json TEXT NOT NULL DEFAULT '{}',
          step_progress_json TEXT NOT NULL DEFAULT '[]',
          snoozed_until TEXT,
          snooze_count INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending_review', 'completed', 'archived')),
          submitted_at TEXT,
          submission_note TEXT NOT NULL DEFAULT '',
          evidence_url TEXT NOT NULL DEFAULT '',
          review_note TEXT NOT NULL DEFAULT '',
          completed_at TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX idx_focus_tasks_project ON focus_tasks (project_external_id);
      `);
      db.prepare(
        "INSERT INTO buckets (id, name, created_at) VALUES ('general', '综合额度', '2026-01-01T00:00:00.000Z')",
      ).run();
      db.prepare(
        `INSERT INTO focus_tasks (
          id, external_id, project_external_id, project_title, title, priority_score, is_urgent, due_at,
          base_reward_amount, starter_bonus_amount, reward_shards, bucket_id, source, reason, owner_type,
          readiness, spec_json, step_progress_json, snoozed_until, snooze_count, status, submitted_at,
          submission_note, evidence_url, review_note, completed_at, updated_at
        ) VALUES (
          'old-focus', 'old-ext', 'old-project', '旧项目', '旧重点', 10, 0, NULL,
          20, 0, 1, 'general', 'legacy', '', 'human',
          'actionable', '{}', '[]', NULL, 0, 'active', NULL,
          '', '', '', NULL, '2026-01-01T00:00:00.000Z'
        )`,
      ).run();

      migrate(db);
      migrate(db);

      const tableSql = (
        db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'focus_tasks'").get() as {
          sql: string;
        }
      ).sql;
      expect(tableSql).toContain("'dismissed'");
      const columns = (
        db.prepare('PRAGMA table_info(focus_tasks)').all() as Array<{ name: string }>
      ).map((column) => column.name);
      expect(columns).toEqual(
        expect.arrayContaining(['dismissed_at', 'dismiss_reason', 'dismiss_synced_at']),
      );
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_focus_tasks_project'",
          )
          .get(),
      ).toBeTruthy();
      expect(db.prepare("SELECT * FROM focus_tasks WHERE id = 'old-focus'").get()).toMatchObject({
        title: '旧重点',
        base_reward_amount: 20,
        status: 'active',
        dismissed_at: null,
        dismiss_reason: '',
        dismiss_synced_at: null,
      });

      expect(() =>
        db
          .prepare(
            "UPDATE focus_tasks SET status = 'dismissed', dismissed_at = ?, dismiss_reason = ? WHERE id = 'old-focus'",
          )
          .run('2026-03-02T04:00:00.000Z', '重复任务'),
      ).not.toThrow();
      expect(db.prepare("SELECT * FROM focus_tasks WHERE id = 'old-focus'").get()).toMatchObject({
        status: 'dismissed',
        dismissed_at: '2026-03-02T04:00:00.000Z',
        dismiss_reason: '重复任务',
      });
      expect(() =>
        db.prepare("UPDATE focus_tasks SET status = 'bogus' WHERE id = 'old-focus'").run(),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('allows player focus task dismiss, restore, and withdraw in verifier mode with zero reward changes', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const player = authed(vctx, await login(vctx));
      const synced = await vapi.post('/api/verifier/sync-projects').send({
        projects: [
          {
            externalId: 'p-focus',
            title: '焦点项目',
            category: 'dev',
            status: 'active',
            heartbeatDays: 7,
            lastActivityAt: vctx.getNow().toISOString(),
          },
        ],
        syncSource: 'v41-focus',
        focusTasks: [
          {
            externalId: 't-active',
            projectExternalId: 'p-focus',
            projectTitle: '焦点项目',
            title: '可撤回任务',
            priorityScore: 80,
            baseRewardAmount: 20,
          },
          {
            externalId: 't-complete',
            projectExternalId: 'p-focus',
            projectTitle: '焦点项目',
            title: '将完成任务',
            priorityScore: 70,
            baseRewardAmount: 20,
          },
        ],
      });
      expect(synced.status).toBe(200);
      const tasks = synced.body.bootstrap.focusTasks as FocusTask[];
      const activeTask = tasks.find((task) => task.externalId === 't-active')!;
      const completedTask = tasks.find((task) => task.externalId === 't-complete')!;
      const initialBootstrap = (await player.get('/api/bootstrap')).body as BootstrapResponse;
      const initialBalance = initialBootstrap.stats.totalBalance;
      const initialShards = initialBootstrap.stats.shardsBalance;

      const tooLong = await player
        .post(`/api/focus-tasks/${activeTask.id}/dismiss`)
        .send({ reason: '长'.repeat(301) });
      expect(tooLong.status).toBe(400);
      expect(tooLong.body.error).toBe('VALIDATION_ERROR');

      expect(
        (
          await player
            .post(`/api/focus-tasks/${activeTask.id}/submit`)
            .send({ note: '草稿说明', evidenceUrl: 'https://example.com/proof' })
        ).status,
      ).toBe(200);
      const withdrawn = await player.post(`/api/focus-tasks/${activeTask.id}/withdraw`).send({});
      expect(withdrawn.status).toBe(200);
      expect(withdrawn.body.focusTask).toMatchObject({
        status: 'active',
        submittedAt: null,
        submissionNote: '草稿说明',
        evidenceUrl: 'https://example.com/proof',
      });
      const withdrawAgain = await player.post(`/api/focus-tasks/${activeTask.id}/withdraw`).send({});
      expect(withdrawAgain.status).toBe(409);
      expect(withdrawAgain.body.error).toBe('FOCUS_TASK_NOT_PENDING');
      expect(withdrawn.body.bootstrap.stats.totalBalance).toBe(initialBalance);
      expect(withdrawn.body.bootstrap.stats.shardsBalance).toBe(initialShards);

      expect(
        (await player.post(`/api/focus-tasks/${activeTask.id}/submit`).send({ note: '再次提交' })).status,
      ).toBe(200);
      const dismissed = await player
        .post(`/api/focus-tasks/${activeTask.id}/dismiss`)
        .send({ reason: '  重复任务  ' });
      expect(dismissed.status).toBe(200);
      expect(dismissed.body.focusTask).toMatchObject({
        status: 'dismissed',
        dismissedAt: vctx.getNow().toISOString(),
        dismissReason: '重复任务',
        submittedAt: null,
        snoozedUntil: null,
        submissionNote: '再次提交',
      });
      expect(dismissed.body.bootstrap.stats.totalBalance).toBe(initialBalance);
      expect(dismissed.body.bootstrap.stats.shardsBalance).toBe(initialShards);
      const dismissAgain = await player.post(`/api/focus-tasks/${activeTask.id}/dismiss`).send({});
      expect(dismissAgain.status).toBe(409);
      expect(dismissAgain.body.error).toBe('FOCUS_TASK_IMMUTABLE');

      const restored = await player.post(`/api/focus-tasks/${activeTask.id}/restore`).send({});
      expect(restored.status).toBe(200);
      expect(restored.body.focusTask).toMatchObject({
        status: 'active',
        dismissedAt: null,
        dismissReason: '',
      });
      expect(restored.body.bootstrap.stats.totalBalance).toBe(initialBalance);
      expect(restored.body.bootstrap.stats.shardsBalance).toBe(initialShards);
      const restoreAgain = await player.post(`/api/focus-tasks/${activeTask.id}/restore`).send({});
      expect(restoreAgain.status).toBe(409);
      expect(restoreAgain.body.error).toBe('FOCUS_TASK_NOT_DISMISSED');

      expect(
        (await player.post(`/api/focus-tasks/${completedTask.id}/submit`).send({ note: '完成' })).status,
      ).toBe(200);
      expect(
        (
          await vapi.post(`/api/verifier/focus-tasks/${completedTask.id}/approve`).send({
            evidenceType: 'log',
            evidenceSummary: 'verified',
            splitRelease: false,
          })
        ).status,
      ).toBe(200);
      const completedDismiss = await player
        .post(`/api/focus-tasks/${completedTask.id}/dismiss`)
        .send({});
      expect(completedDismiss.status).toBe(409);
      expect(completedDismiss.body.error).toBe('FOCUS_TASK_IMMUTABLE');
    } finally {
      vctx.db.close();
    }
  });

  it('cascades radar project dismissal to active and pending tasks and restores only the project', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const player = authed(vctx, await login(vctx));
      const synced = await vapi.post('/api/verifier/sync-projects').send({
        projects: [
          {
            externalId: 'p-one',
            title: '项目一',
            category: 'ops',
            status: 'active',
            heartbeatDays: 7,
            lastActivityAt: vctx.getNow().toISOString(),
          },
          {
            externalId: 'p-two',
            title: '项目二',
            category: 'dev',
            status: 'active',
            heartbeatDays: 7,
            lastActivityAt: vctx.getNow().toISOString(),
          },
        ],
        syncSource: 'v41-radar',
        focusTasks: [
          {
            externalId: 'p1-active',
            projectExternalId: 'p-one',
            title: '项目一活跃任务',
            priorityScore: 80,
            baseRewardAmount: 10,
          },
          {
            externalId: 'p1-pending',
            projectExternalId: 'p-one',
            title: '项目一待验收任务',
            priorityScore: 70,
            baseRewardAmount: 10,
          },
          {
            externalId: 'p1-completed',
            projectExternalId: 'p-one',
            title: '项目一已完成任务',
            priorityScore: 60,
            baseRewardAmount: 10,
          },
          {
            externalId: 'p2-active',
            projectExternalId: 'p-two',
            title: '项目二活跃任务',
            priorityScore: 50,
            baseRewardAmount: 10,
          },
        ],
      });
      expect(synced.status).toBe(200);
      const projects = synced.body.bootstrap.radarProjects as RadarProject[];
      const p1 = projects.find((project) => project.externalId === 'p-one')!;
      const p2 = projects.find((project) => project.externalId === 'p-two')!;
      const tasks = synced.body.bootstrap.focusTasks as FocusTask[];
      const p1Active = tasks.find((task) => task.externalId === 'p1-active')!;
      const p1Pending = tasks.find((task) => task.externalId === 'p1-pending')!;
      const p1Completed = tasks.find((task) => task.externalId === 'p1-completed')!;

      expect((await player.post(`/api/focus-tasks/${p1Active.id}/snooze`).send({ hours: 24 })).status).toBe(200);
      expect((await player.post(`/api/focus-tasks/${p1Pending.id}/submit`).send({ note: '待验收' })).status).toBe(200);
      expect((await player.post(`/api/focus-tasks/${p1Completed.id}/submit`).send({ note: '完成' })).status).toBe(200);
      expect(
        (
          await vapi.post(`/api/verifier/focus-tasks/${p1Completed.id}/approve`).send({
            evidenceType: 'log',
            evidenceSummary: 'verified',
            splitRelease: false,
          })
        ).status,
      ).toBe(200);
      const balanceBeforeDismiss = ((await player.get('/api/bootstrap')).body as BootstrapResponse).stats
        .totalBalance;

      const dismissed = await player
        .post(`/api/radar-projects/${p1.id}/dismiss`)
        .send({ reason: '  项目暂停  ' });
      expect(dismissed.status).toBe(200);
      expect(dismissed.body.radarProject).toMatchObject({
        playerDismissed: true,
        dismissedAt: vctx.getNow().toISOString(),
        dismissReason: '项目暂停',
      });
      const afterDismiss = dismissed.body.bootstrap.focusTasks as FocusTask[];
      const afterDismissByExternalId = (externalId: string) =>
        afterDismiss.find((task) => task.externalId === externalId)!;
      expect(afterDismissByExternalId('p1-active')).toMatchObject({
        status: 'dismissed',
        dismissReason: '项目暂停',
        submittedAt: null,
        snoozedUntil: null,
      });
      expect(afterDismissByExternalId('p1-pending')).toMatchObject({
        status: 'dismissed',
        dismissReason: '项目暂停',
        submittedAt: null,
      });
      expect(afterDismissByExternalId('p1-completed').status).toBe('completed');
      expect(afterDismissByExternalId('p2-active').status).toBe('active');
      expect(dismissed.body.bootstrap.stats.totalBalance).toBe(balanceBeforeDismiss);

      const restored = await player.post(`/api/radar-projects/${p1.id}/restore`).send({});
      expect(restored.status).toBe(200);
      expect(restored.body.radarProject).toMatchObject({
        playerDismissed: false,
        dismissedAt: null,
        dismissReason: '',
      });
      const afterRestore = restored.body.bootstrap.focusTasks as FocusTask[];
      expect(afterRestore.find((task) => task.externalId === 'p1-active')!.status).toBe('dismissed');
      expect(afterRestore.find((task) => task.externalId === 'p1-pending')!.status).toBe('dismissed');

      const dismissedWithoutReason = await player.post(`/api/radar-projects/${p2.id}/dismiss`).send({});
      expect(dismissedWithoutReason.status).toBe(200);
      expect(dismissedWithoutReason.body.radarProject).toMatchObject({
        playerDismissed: true,
        dismissReason: '',
      });
      expect(
        (dismissedWithoutReason.body.bootstrap.focusTasks as FocusTask[]).find(
          (task) => task.externalId === 'p2-active',
        ),
      ).toMatchObject({ status: 'dismissed', dismissReason: '所属项目已弃用' });
      expect((await player.post(`/api/radar-projects/${p2.id}/restore`).send({})).status).toBe(200);

      const missing = await player.post('/api/radar-projects/no-such-project/dismiss').send({});
      expect(missing.status).toBe(404);
      expect(missing.body.error).toBe('RADAR_PROJECT_NOT_FOUND');
    } finally {
      vctx.db.close();
    }
  });

  it('tombstones dismissed focus tasks and tasks under dismissed radar projects across future syncs', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const player = authed(vctx, await login(vctx));
      const synced = await vapi.post('/api/verifier/sync-projects').send({
        projects: [
          {
            externalId: 'p-live',
            title: '活跃项目',
            category: 'dev',
            status: 'active',
            heartbeatDays: 7,
            lastActivityAt: vctx.getNow().toISOString(),
          },
          {
            externalId: 'p-dismissed',
            title: '将被弃用项目',
            category: 'ops',
            status: 'active',
            heartbeatDays: 7,
            lastActivityAt: vctx.getNow().toISOString(),
          },
        ],
        syncSource: 'v41-sync',
        focusTasks: [
          {
            externalId: 't-dismissed',
            projectExternalId: 'p-live',
            projectTitle: '活跃项目',
            title: '玩家弃用任务',
            priorityScore: 90,
            baseRewardAmount: 20,
            spec: { sourceRef: 'GERE-7' },
          },
          {
            externalId: 't-project-active',
            projectExternalId: 'p-dismissed',
            projectTitle: '将被弃用项目',
            title: '项目内活跃任务',
            priorityScore: 80,
            baseRewardAmount: 20,
          },
          {
            externalId: 't-project-pending',
            projectExternalId: 'p-dismissed',
            projectTitle: '将被弃用项目',
            title: '项目内待验收任务',
            priorityScore: 70,
            baseRewardAmount: 20,
          },
          {
            externalId: 't-project-completed',
            projectExternalId: 'p-dismissed',
            projectTitle: '将被弃用项目',
            title: '项目内已完成任务',
            priorityScore: 60,
            baseRewardAmount: 20,
          },
          {
            externalId: 't-live',
            projectExternalId: 'p-live',
            projectTitle: '活跃项目',
            title: '正常任务',
            priorityScore: 50,
            baseRewardAmount: 20,
          },
        ],
      });
      expect(synced.status).toBe(200);
      const initialTasks = synced.body.bootstrap.focusTasks as FocusTask[];
      const dismissedTask = initialTasks.find((task) => task.externalId === 't-dismissed')!;
      const projectPending = initialTasks.find((task) => task.externalId === 't-project-pending')!;
      const projectCompleted = initialTasks.find((task) => task.externalId === 't-project-completed')!;

      expect(
        (await player.post(`/api/focus-tasks/${dismissedTask.id}/dismiss`).send({ reason: '重复任务' })).status,
      ).toBe(200);
      const ack = await vapi
        .post('/api/verifier/dismissals/ack')
        .send({ focusTaskIds: [dismissedTask.id] });
      expect(ack.status).toBe(200);
      expect(ack.body.ackedFocusTasks).toBe(1);
      const dismissedRowBefore = vctx.db
        .prepare(
          "SELECT status, dismissed_at, dismiss_reason, dismiss_synced_at FROM focus_tasks WHERE id = ?",
        )
        .get(dismissedTask.id) as {
        status: string;
        dismissed_at: string | null;
        dismiss_reason: string;
        dismiss_synced_at: string | null;
      };
      expect(dismissedRowBefore.dismiss_synced_at).toBe(vctx.getNow().toISOString());

      expect(
        (await player.post(`/api/focus-tasks/${projectPending.id}/submit`).send({ note: '待验收' })).status,
      ).toBe(200);
      expect(
        (await player.post(`/api/focus-tasks/${projectCompleted.id}/submit`).send({ note: '完成' })).status,
      ).toBe(200);
      expect(
        (
          await vapi.post(`/api/verifier/focus-tasks/${projectCompleted.id}/approve`).send({
            evidenceType: 'log',
            evidenceSummary: 'verified',
            splitRelease: false,
          })
        ).status,
      ).toBe(200);

      const projectTombstoneAt = '2026-03-03T00:00:00.000Z';
      vctx.db
        .prepare(
          `UPDATE radar_projects
           SET player_dismissed = 1, dismissed_at = ?, dismiss_reason = ?, dismiss_synced_at = ?
           WHERE external_id = 'p-dismissed'`,
        )
        .run(projectTombstoneAt, '上游弃用', projectTombstoneAt);

      const resynced = await vapi.post('/api/verifier/sync-projects').send({
        projects: [
          {
            externalId: 'p-live',
            title: '活跃项目更新',
            category: 'dev',
            status: 'active',
            heartbeatDays: 7,
            lastActivityAt: vctx.getNow().toISOString(),
          },
          {
            externalId: 'p-dismissed',
            title: '被弃用项目更新',
            category: 'ops',
            status: 'paused',
            heartbeatDays: 7,
            lastActivityAt: vctx.getNow().toISOString(),
          },
        ],
        syncSource: 'v41-sync',
        replaceFocusTasks: true,
        focusTasks: [
          {
            externalId: 't-dismissed',
            projectExternalId: 'p-live',
            projectTitle: '活跃项目',
            title: '玩家弃用任务更新',
            priorityScore: 95,
            baseRewardAmount: 25,
            spec: { sourceRef: 'GERE-7' },
          },
          {
            externalId: 't-project-active',
            projectExternalId: 'p-dismissed',
            projectTitle: '被弃用项目更新',
            title: '项目内活跃任务更新',
            priorityScore: 85,
            baseRewardAmount: 25,
          },
          {
            externalId: 't-project-pending',
            projectExternalId: 'p-dismissed',
            projectTitle: '被弃用项目更新',
            title: '项目内待验收任务更新',
            priorityScore: 75,
            baseRewardAmount: 25,
          },
          {
            externalId: 't-project-completed',
            projectExternalId: 'p-dismissed',
            projectTitle: '被弃用项目更新',
            title: '项目内已完成任务更新',
            priorityScore: 65,
            baseRewardAmount: 25,
          },
          {
            externalId: 't-project-new',
            projectExternalId: 'p-dismissed',
            projectTitle: '被弃用项目更新',
            title: '项目内新任务',
            priorityScore: 55,
            baseRewardAmount: 25,
          },
          {
            externalId: 't-live',
            projectExternalId: 'p-live',
            projectTitle: '活跃项目更新',
            title: '正常任务更新',
            priorityScore: 50,
            baseRewardAmount: 25,
          },
        ],
      });
      expect(resynced.status).toBe(200);
      const resyncedTasks = resynced.body.bootstrap.focusTasks as FocusTask[];
      const resyncedByExternalId = (externalId: string) =>
        resyncedTasks.find((task) => task.externalId === externalId)!;
      expect(resyncedByExternalId('t-dismissed')).toMatchObject({
        status: 'dismissed',
        dismissReason: '重复任务',
        dismissedAt: dismissedRowBefore.dismissed_at,
      });
      expect(resyncedByExternalId('t-project-active')).toMatchObject({
        status: 'dismissed',
        dismissReason: '上游弃用',
      });
      expect(resyncedByExternalId('t-project-pending').status).toBe('pending_review');
      expect(resyncedByExternalId('t-project-completed').status).toBe('completed');
      expect(resyncedByExternalId('t-project-new')).toMatchObject({
        status: 'dismissed',
        dismissReason: '上游弃用',
      });
      expect(resyncedByExternalId('t-live').status).toBe('active');

      const dismissedRowAfter = vctx.db
        .prepare(
          "SELECT status, dismissed_at, dismiss_reason, dismiss_synced_at FROM focus_tasks WHERE id = ?",
        )
        .get(dismissedTask.id) as typeof dismissedRowBefore;
      expect(dismissedRowAfter).toEqual(dismissedRowBefore);
      const autoDismissedRow = vctx.db
        .prepare(
          "SELECT status, dismiss_reason, dismiss_synced_at FROM focus_tasks WHERE external_id = 't-project-new'",
        )
        .get() as { status: string; dismiss_reason: string; dismiss_synced_at: string | null };
      expect(autoDismissedRow).toMatchObject({
        status: 'dismissed',
        dismiss_reason: '上游弃用',
        dismiss_synced_at: vctx.getNow().toISOString(),
      });
      expect(
        vctx.db
          .prepare(
            "SELECT player_dismissed, dismissed_at, dismiss_reason, dismiss_synced_at FROM radar_projects WHERE external_id = 'p-dismissed'",
          )
          .get(),
      ).toMatchObject({
        player_dismissed: 1,
        dismissed_at: projectTombstoneAt,
        dismiss_reason: '上游弃用',
        dismiss_synced_at: projectTombstoneAt,
      });

      const resyncedAgain = await vapi.post('/api/verifier/sync-projects').send({
        projects: [
          {
            externalId: 'p-live',
            title: '活跃项目再次更新',
            category: 'dev',
            status: 'active',
            heartbeatDays: 7,
            lastActivityAt: vctx.getNow().toISOString(),
          },
          {
            externalId: 'p-dismissed',
            title: '被弃用项目再次更新',
            category: 'ops',
            status: 'paused',
            heartbeatDays: 7,
            lastActivityAt: vctx.getNow().toISOString(),
          },
        ],
        syncSource: 'v41-sync',
        replaceFocusTasks: true,
        focusTasks: [
          {
            externalId: 't-live',
            projectExternalId: 'p-live',
            projectTitle: '活跃项目再次更新',
            title: '正常任务再次更新',
            priorityScore: 55,
            baseRewardAmount: 25,
          },
        ],
      });
      expect(resyncedAgain.status).toBe(200);
      const finalTasks = resyncedAgain.body.bootstrap.focusTasks as FocusTask[];
      expect(finalTasks.find((task) => task.externalId === 't-dismissed')!.status).toBe('dismissed');
      expect(finalTasks.find((task) => task.externalId === 't-project-new')!.status).toBe('dismissed');
      expect(finalTasks.find((task) => task.externalId === 't-project-pending')!.status).toBe(
        'pending_review',
      );
      expect(finalTasks.find((task) => task.externalId === 't-live')!.status).toBe('active');
    } finally {
      vctx.db.close();
    }
  });

  it('requires verifier bearer auth for dismissal sync-back and clears unsynced rows on ack', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const player = authed(vctx, await login(vctx));
      const synced = await vapi.post('/api/verifier/sync-projects').send({
        projects: [
          {
            externalId: 'p-task',
            title: '任务项目',
            category: 'dev',
            status: 'active',
            heartbeatDays: 7,
            lastActivityAt: vctx.getNow().toISOString(),
          },
          {
            externalId: 'p-empty',
            title: '空项目',
            category: 'ops',
            status: 'active',
            heartbeatDays: 7,
            lastActivityAt: vctx.getNow().toISOString(),
          },
        ],
        syncSource: 'v41-dismissals',
        focusTasks: [
          {
            externalId: 't-verifier-dismiss',
            projectExternalId: 'p-task',
            projectTitle: '任务项目',
            title: '弃用任务',
            priorityScore: 80,
            baseRewardAmount: 15,
            spec: { sourceRef: 'GERE-7' },
          },
        ],
      });
      expect(synced.status).toBe(200);
      const task = (synced.body.bootstrap.focusTasks as FocusTask[]).find(
        (item) => item.externalId === 't-verifier-dismiss',
      )!;
      const emptyProject = (synced.body.bootstrap.radarProjects as RadarProject[]).find(
        (item) => item.externalId === 'p-empty',
      )!;

      expect((await request(vctx.app).get('/api/verifier/dismissals')).status).toBe(401);
      expect(
        (await request(vctx.app).post('/api/verifier/dismissals/ack').send({})).status,
      ).toBe(401);
      expect(
        (
          await request(vctx.app)
            .get('/api/verifier/dismissals')
            .set('Authorization', 'Bearer wrong-token')
        ).status,
      ).toBe(401);

      expect(
        (
          await player
            .post(`/api/focus-tasks/${task.id}/dismiss`)
            .send({ reason: '  不再需要  ' })
        ).status,
      ).toBe(200);
      expect(
        (
          await player
            .post(`/api/radar-projects/${emptyProject.id}/dismiss`)
            .send({ reason: '暂停项目' })
        ).status,
      ).toBe(200);

      const pending = await vapi.get('/api/verifier/dismissals');
      expect(pending.status).toBe(200);
      expect(pending.body).toEqual({
        focusTasks: [
          {
            id: task.id,
            externalId: 't-verifier-dismiss',
            projectExternalId: 'p-task',
            projectTitle: '任务项目',
            title: '弃用任务',
            sourceRef: 'GERE-7',
            dismissReason: '不再需要',
            dismissedAt: vctx.getNow().toISOString(),
          },
        ],
        radarProjects: [
          {
            id: emptyProject.id,
            externalId: 'p-empty',
            title: '空项目',
            dismissReason: '暂停项目',
            dismissedAt: vctx.getNow().toISOString(),
          },
        ],
      });

      const ack = await vapi.post('/api/verifier/dismissals/ack').send({
        focusTaskIds: [task.id, 'missing-task'],
        radarProjectIds: [emptyProject.id, 'missing-project'],
      });
      expect(ack.status).toBe(200);
      expect(ack.body).toEqual({
        ok: true,
        ackedFocusTasks: 1,
        ackedRadarProjects: 1,
      });
      expect((await vapi.get('/api/verifier/dismissals')).body).toEqual({
        focusTasks: [],
        radarProjects: [],
      });
      expect(
        (
          vctx.db
            .prepare('SELECT dismiss_synced_at FROM focus_tasks WHERE id = ?')
            .get(task.id) as { dismiss_synced_at: string | null }
        ).dismiss_synced_at,
      ).toBe(vctx.getNow().toISOString());
      expect(
        (
          vctx.db
            .prepare('SELECT dismiss_synced_at FROM radar_projects WHERE id = ?')
            .get(emptyProject.id) as { dismiss_synced_at: string | null }
        ).dismiss_synced_at,
      ).toBe(vctx.getNow().toISOString());

      // Duplicate ack should return 0 changes (requires dismiss_synced_at IS NULL)
      const dupAck = await vapi.post('/api/verifier/dismissals/ack').send({
        focusTaskIds: [task.id],
        radarProjectIds: [emptyProject.id],
      });
      expect(dupAck.status).toBe(200);
      expect(dupAck.body).toEqual({ ok: true, ackedFocusTasks: 0, ackedRadarProjects: 0 });
    } finally {
      vctx.db.close();
    }
  });

  it('blocks stale approve/reject on dismissed or withdrawn tasks, preserves restored tasks across sync, and does not enqueue external issue cancellations on project dismissal', async () => {
    const vctx = createTestContext({ verifierApiKey: VERIFIER_KEY });
    try {
      const vapi = verifierApi(vctx);
      const player = authed(vctx, await login(vctx));
      const synced = await vapi.post('/api/verifier/sync-projects').send({
        projects: [
          {
            externalId: 'multica:p-keep',
            title: '保留项目',
            category: 'ops',
            status: 'active',
            heartbeatDays: 3,
            lastActivityAt: vctx.getNow().toISOString(),
          },
          {
            externalId: 'multica:p-drop',
            title: '弃用项目',
            category: 'ops',
            status: 'active',
            heartbeatDays: 3,
            lastActivityAt: vctx.getNow().toISOString(),
          },
        ],
        syncSource: 'v41-p1',
        focusTasks: [
          {
            externalId: 'focus:issue:t-withdraw',
            projectExternalId: 'multica:p-keep',
            title: '可撤回与弃用任务',
            priorityScore: 90,
            baseRewardAmount: 50,
            rewardShards: 1,
          },
          {
            externalId: 'focus:issue:t-child',
            projectExternalId: 'multica:p-drop',
            title: '弃用项目子任务',
            priorityScore: 80,
            baseRewardAmount: 40,
          },
        ],
      });
      expect(synced.status).toBe(200);
      const tWithdraw = (synced.body.bootstrap.focusTasks as FocusTask[]).find(
        (item) => item.externalId === 'focus:issue:t-withdraw',
      )!;
      const tChild = (synced.body.bootstrap.focusTasks as FocusTask[]).find(
        (item) => item.externalId === 'focus:issue:t-child',
      )!;
      const pDrop = (synced.body.bootstrap.radarProjects as RadarProject[]).find(
        (item) => item.externalId === 'multica:p-drop',
      )!;

      // 1. Stale approve/reject rejected with 409 on active, withdrawn, and dismissed tasks
      expect(
        (await vapi.post(`/api/verifier/focus-tasks/${tWithdraw.id}/approve`).send({ evidenceType: 'log', evidenceSummary: 'stale' })).status,
      ).toBe(409);
      expect((await player.post(`/api/focus-tasks/${tWithdraw.id}/submit`).send({ note: '提交' })).status).toBe(200);
      expect((await player.post(`/api/focus-tasks/${tWithdraw.id}/withdraw`).send({})).status).toBe(200);
      expect(
        (await vapi.post(`/api/verifier/focus-tasks/${tWithdraw.id}/approve`).send({ evidenceType: 'log', evidenceSummary: 'after withdraw' })).status,
      ).toBe(409);
      expect(
        (await vapi.post(`/api/verifier/focus-tasks/${tWithdraw.id}/reject`).send({ reason: 'after withdraw' })).status,
      ).toBe(409);

      expect((await player.post(`/api/focus-tasks/${tWithdraw.id}/dismiss`).send({ reason: '临时不要' })).status).toBe(200);
      expect(
        (await vapi.post(`/api/verifier/focus-tasks/${tWithdraw.id}/approve`).send({ evidenceType: 'log', evidenceSummary: 'after dismiss' })).status,
      ).toBe(409);
      expect(
        (await vapi.post(`/api/verifier/focus-tasks/${tWithdraw.id}/reject`).send({ reason: 'after dismiss' })).status,
      ).toBe(409);

      // 2. Restored task survives subsequent replaceFocusTasks sync even if absent from open issues
      expect((await player.post(`/api/focus-tasks/${tWithdraw.id}/restore`).send({})).status).toBe(200);
      const resyncAfterRestore = await vapi.post('/api/verifier/sync-projects').send({
        projects: [
          {
            externalId: 'multica:p-keep',
            title: '保留项目',
            category: 'ops',
            status: 'active',
            heartbeatDays: 3,
            lastActivityAt: vctx.getNow().toISOString(),
          },
        ],
        syncSource: 'v41-p1',
        focusTasks: [
          {
            externalId: 'focus:issue:t-child',
            projectExternalId: 'multica:p-drop',
            title: '弃用项目子任务',
            priorityScore: 80,
            baseRewardAmount: 40,
          },
        ],
        replaceFocusTasks: true,
      });
      expect(resyncAfterRestore.status).toBe(200);
      expect(
        (resyncAfterRestore.body.bootstrap.focusTasks as FocusTask[]).find((item) => item.id === tWithdraw.id)!.status,
      ).toBe('active');

      // 3. Project dismissal suppresses child & future tasks locally WITHOUT enqueuing child issue cancellations
      expect((await player.post(`/api/radar-projects/${pDrop.id}/dismiss`).send({ reason: '项目停摆' })).status).toBe(200);
      // Child cannot be restored while parent project is still dismissed
      const childRestoreBlocked = await player.post(`/api/focus-tasks/${tChild.id}/restore`).send({});
      expect(childRestoreBlocked.status).toBe(409);
      expect(childRestoreBlocked.body.error).toBe('PROJECT_DISMISSED');

      // Future task imported under dismissed project is suppressed locally but NOT enqueued in /api/verifier/dismissals
      const resyncFuture = await vapi.post('/api/verifier/sync-projects').send({
        projects: [
          {
            externalId: 'multica:p-drop',
            title: '弃用项目',
            category: 'ops',
            status: 'active',
            heartbeatDays: 3,
            lastActivityAt: vctx.getNow().toISOString(),
          },
        ],
        syncSource: 'v41-p1',
        focusTasks: [
          {
            externalId: 'focus:issue:t-future-child',
            projectExternalId: 'multica:p-drop',
            title: '未来新建子任务',
            priorityScore: 85,
            baseRewardAmount: 40,
          },
        ],
      });
      expect(resyncFuture.status).toBe(200);
      const futureChild = (resyncFuture.body.bootstrap.focusTasks as FocusTask[]).find(
        (item) => item.externalId === 'focus:issue:t-future-child',
      )!;
      expect(futureChild.status).toBe('dismissed');

      const pendingDismissals = await vapi.get('/api/verifier/dismissals');
      expect(pendingDismissals.status).toBe(200);
      expect(pendingDismissals.body.focusTasks).toEqual([]);
      expect(pendingDismissals.body.radarProjects).toHaveLength(1);
      expect(pendingDismissals.body.radarProjects[0].id).toBe(pDrop.id);
    } finally {
      vctx.db.close();
    }
  });
});
