import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type {
  ActionItem,
  BootstrapResponse,
  Bucket,
  CheckinRecord,
  Goal,
  LedgerEntry,
  Milestone,
  WishItem,
} from '../shared/types.js';
import { openDatabase, seedDefaults, type Db } from './db.js';
import { createApp, type CreateAppOptions } from './app.js';
import { hashPassword, LoginRateLimiter, sha256Hex } from './auth.js';
import { getBootstrap, recordCheckin, undoCheckin } from './game.js';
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

async function earnGeneral55(api: ReturnType<typeof authed>): Promise<void> {
  expect((await api.post('/api/actions/action-morning-move/checkin').send({})).status).toBe(200);
  expect((await api.post('/api/actions/action-core-project/checkin').send({})).status).toBe(200);
  expect((await api.post('/api/actions/action-core-project/checkin').send({})).status).toBe(200);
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
        expect(res.body.weeklyBonusAwarded).toEqual({ weekKey: '2026-W10', amount: 100 });
      }
      if (day < 4) ctx.advanceDays(1);
    }

    const afterBonus = await api.get('/api/bootstrap');
    expect(afterBonus.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(175);
    expect(afterBonus.body.stats.weeklyBonus).toEqual({
      weekKey: '2026-W10',
      activeDays: 5,
      requiredDays: 5,
      bonusAmount: 100,
      claimed: true,
    });
    expect(afterBonus.body.stats.currentStreakDays).toBe(5);
    expect(afterBonus.body.stats.totalEarned).toBe(175);
    expect(afterBonus.body.recentLedger[0]).toMatchObject({
      type: 'weekly_bonus',
      amountDelta: 100,
      shardsDelta: 0,
      bucketId: 'general',
      refId: '2026-W10',
    });

    const extra = await api.post('/api/actions/action-healthy-meal/checkin').send({});
    expect(extra.status).toBe(200);
    expect(extra.body.weeklyBonusAwarded).toBeNull();
    const again = await api.get('/api/bootstrap');
    expect(again.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(175);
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
    expect(bootstrap.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(550);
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
    expect(bootstrap.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(50);
    expect(bootstrap.stats.shardsBalance).toBe(1);
    expect(bootstrap.recentLedger[0]).toMatchObject({
      type: 'milestone',
      amountDelta: 50,
      shardsDelta: 1,
      refId: 'milestone-project-scope',
    });

    const second = await api.post('/api/milestones/milestone-project-scope/complete').send({});
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('MILESTONE_ALREADY_COMPLETED');

    const after = await api.get('/api/bootstrap');
    expect(after.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(50);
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

  it('transfers only from the default bucket to an active bucket without overdraft', async () => {
    await earnGeneral55(api);
    const before = await api.get('/api/bootstrap');
    expect(before.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(55);

    const transfer = await api
      .post('/api/buckets/transfer')
      .send({ fromBucketId: 'general', toBucketId: 'tech', amount: 40 });
    expect(transfer.status).toBe(200);
    expect(transfer.body.ok).toBe(true);
    const bootstrap = transfer.body.bootstrap as BootstrapResponse;
    expect(bootstrap.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(15);
    expect(bootstrap.buckets.find((bucket) => bucket.id === 'tech')!.balance).toBe(40);
    expect(bootstrap.stats.totalBalance).toBe(55);
    expect(bootstrap.stats.totalEarned).toBe(55);
    const transfers = bootstrap.recentLedger.filter((entry) => entry.type === 'transfer');
    expect(transfers).toHaveLength(2);
    expect(transfers.map((entry) => entry.amountDelta).sort((a, b) => a - b)).toEqual([-40, 40]);

    const notDefault = await api
      .post('/api/buckets/transfer')
      .send({ fromBucketId: 'tech', toBucketId: 'apparel', amount: 10 });
    expect(notDefault.status).toBe(400);
    expect(notDefault.body.error).toBe('TRANSFER_SOURCE_NOT_DEFAULT');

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

    await api.patch('/api/buckets/tech').send({ archived: true });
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
    await earnGeneral55(api);
    const created = await api
      .post('/api/wishes')
      .send({ title: '新耳机', price: 50, bucketId: 'general', coolingHours: 72 });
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
      totalRedeemedAmount: 50,
      totalRedeemedCount: 1,
      totalBalance: 5,
    });
    expect(bootstrap.recentLedger[0]).toMatchObject({
      type: 'redeem',
      amountDelta: -50,
      shardsDelta: 0,
      bucketId: 'general',
      refId: wish.id,
    });

    expect((await api.post(`/api/wishes/${wish.id}/redeem`).send({})).status).toBe(409);
    expect((await api.patch(`/api/wishes/${wish.id}`).send({ title: '改名' })).status).toBe(409);
    expect((await api.delete(`/api/wishes/${wish.id}`)).status).toBe(409);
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
    expect((await api.delete(`/api/wishes/${wishId}`)).status).toBe(409);

    const second = await api
      .post('/api/wishes')
      .send({ title: '冲动消费 B', price: 80, bucketId: 'tech' });
    const secondResist = await api.post(`/api/wishes/${second.body.wish.id}/resist`).send({});
    expect(secondResist.status).toBe(200);
    expect(secondResist.body.bootstrap.stats).toMatchObject({
      totalResistedAmount: 280,
      totalResistedCount: 2,
    });
  });

  it('requires sufficient balance and shards for redemption and deducts both atomically', async () => {
    await earnGeneral55(api);
    expect((await api.post('/api/milestones/milestone-project-scope/complete').send({})).status).toBe(200);

    const before = await api.get('/api/bootstrap');
    expect(before.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(105);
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
    expect(unchanged.body.buckets.find((bucket: Bucket) => bucket.id === 'general').balance).toBe(105);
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
    expect(after.buckets.find((bucket) => bucket.id === 'general')!.balance).toBe(15);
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
          expect(res.body.weeklyBonusAwarded).toEqual({ weekKey: '2026-W10', amount: 100 });
          fifthCheckinId = res.body.checkin.id;
        }
      }

      // Balance is 5 * 15 + 100 = 175
      const beforeUndo = await request(ctx.app).get('/api/bootstrap');
      expect(beforeUndo.body.buckets.find((b: Bucket) => b.id === 'general').balance).toBe(175);
      expect(beforeUndo.body.stats.weeklyBonus.claimed).toBe(true);

      // Undoing the 5th day drops active days to 4 and reverses both +15 and +100
      const undoRes = await request(ctx.app)
        .delete(`/api/checkins/${fifthCheckinId}`)
        .set(CSRF_HEADER);
      expect(undoRes.status).toBe(200);
      expect(undoRes.body.bootstrap.buckets.find((b: Bucket) => b.id === 'general').balance).toBe(60);
      expect(undoRes.body.bootstrap.stats.weeklyBonus.claimed).toBe(false);

      // Re-checking in on day 5 grants the bonus cleanly again (still 175 total, not 275!)
      const reCheckin = await request(ctx.app)
        .post('/api/actions/action-morning-move/checkin')
        .set(CSRF_HEADER)
        .send({});
      expect(reCheckin.status).toBe(200);
      expect(reCheckin.body.weeklyBonusAwarded).toEqual({ weekKey: '2026-W10', amount: 100 });
      expect(reCheckin.body.bootstrap.buckets.find((b: Bucket) => b.id === 'general').balance).toBe(175);

      // Transfer 150 out of general so remaining general balance is 25 (< 15 + 100)
      const transfer = await request(ctx.app)
        .post('/api/buckets/transfer')
        .set(CSRF_HEADER)
        .send({ fromBucketId: 'general', toBucketId: 'tech', amount: 150 });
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
