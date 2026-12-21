import { randomUUID } from 'node:crypto';
import type {
  ActionItem,
  BootstrapResponse,
  Bucket,
  BucketColor,
  CheckinMutationResponse,
  CheckinRecord,
  DailyActivityPoint,
  GameStats,
  Goal,
  GoalCategory,
  GoalStatus,
  LedgerEntry,
  LedgerType,
  Milestone,
  MilestoneCompleteResponse,
  WeeklyBonusStatus,
  WeightLog,
  WeightLogMutationResponse,
  WeightStabilizationStatus,
  WishItem,
  WishStatus,
} from '../shared/types.js';
import type { Db } from './db.js';
import {
  addDays,
  addHours,
  daysBetween,
  getIsoWeekBounds,
  isValidDateString,
  todayInShanghai,
} from './time.js';

export const WEEKLY_BONUS_REQUIRED_DAYS = 5;
export const WEEKLY_BONUS_AMOUNT = 100;

const BUCKET_COLORS: readonly BucketColor[] = ['amber', 'indigo', 'emerald', 'rose', 'sky', 'violet'];
const GOAL_CATEGORIES: readonly GoalCategory[] = ['weight', 'project', 'habit'];
const GOAL_STATUSES: readonly GoalStatus[] = ['active', 'completed', 'archived'];
const MAX_NOTE_LENGTH = 500;
const RECENT_CHECKIN_LIMIT = 50;
const RECENT_LEDGER_LIMIT = 50;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

interface BucketRow {
  id: string;
  name: string;
  icon: string;
  color: string;
  balance: number;
  is_default: number;
  sort_order: number;
  archived: number;
  created_at: string;
}

interface GoalRow {
  id: string;
  title: string;
  description: string;
  category: string;
  status: string;
  color: string;
  start_weight: number | null;
  target_weight: number | null;
  current_weight: number | null;
  stabilize_days_required: number;
  sort_order: number;
  created_at: string;
}

interface MilestoneRow {
  id: string;
  goal_id: string;
  title: string;
  target_value: number | null;
  reward_shards: number;
  reward_amount: number;
  reward_bucket_id: string;
  is_major: number;
  completed: number;
  completed_at: string | null;
  sort_order: number;
}

interface ActionRow {
  id: string;
  goal_id: string | null;
  title: string;
  reward_amount: number;
  bucket_id: string;
  max_per_day: number;
  archived: number;
  sort_order: number;
  created_at: string;
}

interface CheckinRow {
  id: string;
  action_id: string;
  checkin_date: string;
  reward_amount: number;
  bucket_id: string;
  note: string;
  created_at: string;
  action_title?: string | null;
}

interface WeightLogRow {
  id: string;
  goal_id: string;
  log_date: string;
  weight_kg: number;
  note: string;
  created_at: string;
}

interface WishRow {
  id: string;
  title: string;
  price: number;
  bucket_id: string;
  shards_required: number;
  cooling_hours: number;
  cooling_until: string;
  image_url: string;
  product_url: string;
  note: string;
  status: string;
  redeemed_at: string | null;
  resisted_at: string | null;
  created_at: string;
}

interface LedgerRow {
  id: string;
  type: string;
  amount_delta: number;
  shards_delta: number;
  bucket_id: string | null;
  ref_id: string | null;
  summary: string;
  created_at: string;
}

function toDate(value?: Date | string): Date {
  if (!value) return new Date();
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new HttpError(400, 'INVALID_DATE', '时间格式不正确');
  }
  return date;
}

function assertNonEmptyTitle(value: string, label = '标题'): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed) throw new HttpError(400, 'VALIDATION_ERROR', `${label}不能为空`);
  if (trimmed.length > 200) throw new HttpError(400, 'VALIDATION_ERROR', `${label}过长`);
  return trimmed;
}

function assertInteger(value: number, label: string, min = 0, max = 1_000_000): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label}必须是 ${min}–${max} 之间的整数`);
  }
  return value;
}

function assertNote(value: string | null | undefined, maxLength = 2000): string {
  const text = (value ?? '').trim();
  if (text.length > maxLength) throw new HttpError(400, 'VALIDATION_ERROR', '备注内容过长');
  return text;
}

function assertColor(value: string): BucketColor {
  if (!BUCKET_COLORS.includes(value as BucketColor)) {
    throw new HttpError(400, 'VALIDATION_ERROR', '颜色不在可选范围内');
  }
  return value as BucketColor;
}

function assertHttpUrl(value: string | null | undefined, label: string): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.length > 2048) throw new HttpError(400, 'INVALID_URL', `${label}过长`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, 'INVALID_URL', `${label}必须是 http:// 或 https:// 链接`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'INVALID_URL', `${label}必须是 http:// 或 https:// 链接`);
  }
  return trimmed;
}

function assertOptionalGoalWeight(value: number | null | undefined, label: string): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isFinite(value) || value < 20 || value > 500) {
    throw new HttpError(400, 'VALIDATION_ERROR', `${label}需在 20–500kg 之间`);
  }
  return value;
}

function assertOptionalTargetValue(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isFinite(value) || value < 0 || value > 1000) {
    throw new HttpError(400, 'VALIDATION_ERROR', '目标数值需在 0–1000 之间');
  }
  return value;
}

function mapBucket(row: BucketRow): Bucket {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon,
    color: row.color as BucketColor,
    balance: row.balance,
    isDefault: Boolean(row.is_default),
    sortOrder: row.sort_order,
    archived: Boolean(row.archived),
    createdAt: row.created_at,
  };
}

function mapMilestone(row: MilestoneRow): Milestone {
  return {
    id: row.id,
    goalId: row.goal_id,
    title: row.title,
    targetValue: row.target_value,
    rewardShards: row.reward_shards,
    rewardAmount: row.reward_amount,
    rewardBucketId: row.reward_bucket_id,
    isMajor: Boolean(row.is_major),
    completed: Boolean(row.completed),
    completedAt: row.completed_at,
    sortOrder: row.sort_order,
  };
}

function mapGoal(row: GoalRow, milestones: Milestone[]): Goal {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    category: row.category as GoalCategory,
    status: row.status as GoalStatus,
    color: row.color as BucketColor,
    startWeight: row.start_weight,
    targetWeight: row.target_weight,
    currentWeight: row.current_weight,
    stabilizeDaysRequired: row.stabilize_days_required,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    milestones,
  };
}

function mapAction(row: ActionRow, todayCheckinIds: string[]): ActionItem {
  return {
    id: row.id,
    goalId: row.goal_id,
    title: row.title,
    rewardAmount: row.reward_amount,
    bucketId: row.bucket_id,
    maxPerDay: row.max_per_day,
    archived: Boolean(row.archived),
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    todayCount: todayCheckinIds.length,
    todayCheckinIds,
  };
}

function mapCheckin(row: CheckinRow): CheckinRecord {
  const record: CheckinRecord = {
    id: row.id,
    actionId: row.action_id,
    checkinDate: row.checkin_date,
    rewardAmount: row.reward_amount,
    bucketId: row.bucket_id,
    note: row.note,
    createdAt: row.created_at,
  };
  if (row.action_title) record.actionTitle = row.action_title;
  return record;
}

function mapWeightLog(row: WeightLogRow): WeightLog {
  return {
    id: row.id,
    goalId: row.goal_id,
    logDate: row.log_date,
    weightKg: row.weight_kg,
    note: row.note,
    createdAt: row.created_at,
  };
}

function mapWish(row: WishRow): WishItem {
  return {
    id: row.id,
    title: row.title,
    price: row.price,
    bucketId: row.bucket_id,
    shardsRequired: row.shards_required,
    coolingHours: row.cooling_hours,
    coolingUntil: row.cooling_until,
    imageUrl: row.image_url,
    productUrl: row.product_url,
    note: row.note,
    status: row.status as WishStatus,
    redeemedAt: row.redeemed_at,
    resistedAt: row.resisted_at,
    createdAt: row.created_at,
  };
}

function mapLedger(row: LedgerRow): LedgerEntry {
  return {
    id: row.id,
    type: row.type as LedgerType,
    amountDelta: row.amount_delta,
    shardsDelta: row.shards_delta,
    bucketId: row.bucket_id,
    refId: row.ref_id,
    summary: row.summary,
    createdAt: row.created_at,
  };
}

function findBucketRow(db: Db, bucketId: string): BucketRow | undefined {
  return db.prepare('SELECT * FROM buckets WHERE id = ?').get(bucketId) as BucketRow | undefined;
}

function requireBucketRow(db: Db, bucketId: string): BucketRow {
  const row = findBucketRow(db, bucketId);
  if (!row) throw new HttpError(404, 'BUCKET_NOT_FOUND', '额度池不存在');
  return row;
}

function validateBucketRef(db: Db, bucketId: string): BucketRow {
  const row = findBucketRow(db, bucketId);
  if (!row) throw new HttpError(400, 'INVALID_BUCKET', '额度池不存在');
  return row;
}

function getDefaultBucketRow(db: Db): BucketRow {
  const row = db
    .prepare('SELECT * FROM buckets WHERE is_default = 1 ORDER BY sort_order ASC, created_at ASC LIMIT 1')
    .get() as BucketRow | undefined;
  if (!row) throw new HttpError(500, 'DEFAULT_BUCKET_MISSING', '默认额度池不存在');
  return row;
}

function findGoalRow(db: Db, goalId: string): GoalRow | undefined {
  return db.prepare('SELECT * FROM goals WHERE id = ?').get(goalId) as GoalRow | undefined;
}

function requireGoalRow(db: Db, goalId: string): GoalRow {
  const row = findGoalRow(db, goalId);
  if (!row) throw new HttpError(404, 'GOAL_NOT_FOUND', '目标不存在');
  return row;
}

function validateGoalRef(db: Db, goalId: string): GoalRow {
  const row = findGoalRow(db, goalId);
  if (!row) throw new HttpError(400, 'INVALID_GOAL', '目标不存在');
  return row;
}

function requireActionRow(db: Db, actionId: string): ActionRow {
  const row = db.prepare('SELECT * FROM actions WHERE id = ?').get(actionId) as ActionRow | undefined;
  if (!row) throw new HttpError(404, 'ACTION_NOT_FOUND', '行动不存在');
  return row;
}

function requireMilestoneRow(db: Db, milestoneId: string): MilestoneRow {
  const row = db.prepare('SELECT * FROM milestones WHERE id = ?').get(milestoneId) as MilestoneRow | undefined;
  if (!row) throw new HttpError(404, 'MILESTONE_NOT_FOUND', '里程碑不存在');
  return row;
}

function requireWishRow(db: Db, wishId: string): WishRow {
  const row = db.prepare('SELECT * FROM wishes WHERE id = ?').get(wishId) as WishRow | undefined;
  if (!row) throw new HttpError(404, 'WISH_NOT_FOUND', '心愿不存在');
  return row;
}

function getShardsBalance(db: Db): number {
  const row = db.prepare('SELECT COALESCE(SUM(shards_delta), 0) AS total FROM ledger').get() as { total: number };
  return row.total;
}

interface LedgerInsert {
  type: LedgerType;
  amountDelta: number;
  shardsDelta: number;
  bucketId: string | null;
  refId: string | null;
  summary: string;
  createdAt: string;
}

function insertLedger(db: Db, entry: LedgerInsert): void {
  db.prepare(
    'INSERT INTO ledger (id, type, amount_delta, shards_delta, bucket_id, ref_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    randomUUID(),
    entry.type,
    entry.amountDelta,
    entry.shardsDelta,
    entry.bucketId,
    entry.refId,
    entry.summary,
    entry.createdAt,
  );
}

function awardMilestoneRewards(db: Db, milestone: MilestoneRow, now: Date): void {
  if (milestone.reward_amount > 0) {
    db.prepare('UPDATE buckets SET balance = balance + ? WHERE id = ?').run(
      milestone.reward_amount,
      milestone.reward_bucket_id,
    );
  }
  insertLedger(db, {
    type: 'milestone',
    amountDelta: milestone.reward_amount,
    shardsDelta: milestone.reward_shards,
    bucketId: milestone.reward_bucket_id,
    refId: milestone.id,
    summary: `达成里程碑：${milestone.title}`,
    createdAt: now.toISOString(),
  });
}

export interface WeeklyBonusAward {
  weekKey: string;
  amount: number;
}

function awardWeeklyBonusIfEligible(db: Db, dateStr: string, now: Date): WeeklyBonusAward | null {
  const { weekKey, start, end } = getIsoWeekBounds(dateStr);
  const existing = db.prepare('SELECT 1 AS found FROM weekly_bonuses WHERE week_key = ?').get(weekKey) as
    | { found: number }
    | undefined;
  if (existing) return null;

  const activeRow = db
    .prepare(
      'SELECT COUNT(DISTINCT checkin_date) AS active_days FROM checkins WHERE checkin_date >= ? AND checkin_date <= ?',
    )
    .get(start, end) as { active_days: number };
  if (activeRow.active_days < WEEKLY_BONUS_REQUIRED_DAYS) return null;

  const defaultBucket = getDefaultBucketRow(db);
  const claimedAt = now.toISOString();
  const inserted = db
    .prepare(
      'INSERT OR IGNORE INTO weekly_bonuses (week_key, bonus_amount, active_days, claimed_at) VALUES (?, ?, ?, ?)',
    )
    .run(weekKey, WEEKLY_BONUS_AMOUNT, activeRow.active_days, claimedAt);
  if (inserted.changes === 0) return null;

  db.prepare('UPDATE buckets SET balance = balance + ? WHERE id = ?').run(
    WEEKLY_BONUS_AMOUNT,
    defaultBucket.id,
  );
  insertLedger(db, {
    type: 'weekly_bonus',
    amountDelta: WEEKLY_BONUS_AMOUNT,
    shardsDelta: 0,
    bucketId: defaultBucket.id,
    refId: weekKey,
    summary: `周全勤奖金（${weekKey}）`,
    createdAt: claimedAt,
  });
  return { weekKey, amount: WEEKLY_BONUS_AMOUNT };
}

function countConsecutiveQualifyingDays(
  logsDesc: Array<{ logDate: string; weightKg: number }>,
  targetWeight: number,
): number {
  let count = 0;
  let expectedDate: string | null = null;
  for (const log of logsDesc) {
    if (log.weightKg > targetWeight) break;
    if (expectedDate !== null && log.logDate !== expectedDate) break;
    count += 1;
    expectedDate = addDays(log.logDate, -1);
  }
  return count;
}

function computeStabilization(
  goalRow: GoalRow,
  milestones: Milestone[],
  weightLogs: WeightLog[],
): WeightStabilizationStatus {
  const requiredDays = goalRow.stabilize_days_required;
  const nextMilestone = milestones
    .filter((milestone) => !milestone.completed && milestone.targetValue !== null)
    .sort((a, b) => (b.targetValue ?? 0) - (a.targetValue ?? 0) || a.sortOrder - b.sortOrder)[0];

  if (!nextMilestone || nextMilestone.targetValue === null) {
    return {
      nextMilestoneId: null,
      nextMilestoneTitle: null,
      nextTargetWeight: null,
      consecutiveQualifyingDays: 0,
      requiredDays,
    };
  }

  const logsDesc = [...weightLogs].sort((a, b) => (a.logDate < b.logDate ? 1 : a.logDate > b.logDate ? -1 : 0));
  const consecutiveQualifyingDays = countConsecutiveQualifyingDays(logsDesc, nextMilestone.targetValue);

  return {
    nextMilestoneId: nextMilestone.id,
    nextMilestoneTitle: nextMilestone.title,
    nextTargetWeight: nextMilestone.targetValue,
    consecutiveQualifyingDays,
    requiredDays,
  };
}

function computeStats(db: Db, today: string): GameStats {
  const totalBalanceRow = db.prepare('SELECT COALESCE(SUM(balance), 0) AS total FROM buckets').get() as {
    total: number;
  };
  const shardsRow = db.prepare('SELECT COALESCE(SUM(shards_delta), 0) AS total FROM ledger').get() as {
    total: number;
  };
  const earnedRow = db
    .prepare(
      "SELECT COALESCE(SUM(amount_delta), 0) AS total FROM ledger WHERE type IN ('checkin', 'checkin_undo', 'milestone', 'weekly_bonus')",
    )
    .get() as { total: number };
  const redeemedRow = db
    .prepare("SELECT COALESCE(SUM(price), 0) AS amount, COUNT(*) AS count FROM wishes WHERE status = 'redeemed'")
    .get() as { amount: number; count: number };
  const resistedRow = db
    .prepare("SELECT COALESCE(SUM(price), 0) AS amount, COUNT(*) AS count FROM wishes WHERE status = 'resisted'")
    .get() as { amount: number; count: number };
  const todayRow = db
    .prepare('SELECT COUNT(*) AS count, COALESCE(SUM(reward_amount), 0) AS earned FROM checkins WHERE checkin_date = ?')
    .get(today) as { count: number; earned: number };

  const { weekKey, start, end } = getIsoWeekBounds(today);
  const activeDaysRow = db
    .prepare(
      'SELECT COUNT(DISTINCT checkin_date) AS count FROM checkins WHERE checkin_date >= ? AND checkin_date <= ?',
    )
    .get(start, end) as { count: number };
  const claimedRow = db.prepare('SELECT 1 AS found FROM weekly_bonuses WHERE week_key = ?').get(weekKey) as
    | { found: number }
    | undefined;

  const weeklyBonus: WeeklyBonusStatus = {
    weekKey,
    activeDays: activeDaysRow.count,
    requiredDays: WEEKLY_BONUS_REQUIRED_DAYS,
    bonusAmount: WEEKLY_BONUS_AMOUNT,
    claimed: Boolean(claimedRow),
  };

  const distinctDates = db.prepare('SELECT DISTINCT checkin_date FROM checkins').all() as Array<{
    checkin_date: string;
  }>;
  const dateSet = new Set(distinctDates.map((row) => row.checkin_date));
  const yesterday = addDays(today, -1);
  let cursor: string | null = dateSet.has(today) ? today : dateSet.has(yesterday) ? yesterday : null;
  let currentStreakDays = 0;
  while (cursor && dateSet.has(cursor)) {
    currentStreakDays += 1;
    cursor = addDays(cursor, -1);
  }

  const activityStart = addDays(today, -13);
  const activityRows = db
    .prepare(
      'SELECT checkin_date, COUNT(*) AS count, COALESCE(SUM(reward_amount), 0) AS earned FROM checkins WHERE checkin_date >= ? AND checkin_date <= ? GROUP BY checkin_date',
    )
    .all(activityStart, today) as Array<{ checkin_date: string; count: number; earned: number }>;
  const activityMap = new Map(activityRows.map((row) => [row.checkin_date, row]));
  const recentActivity: DailyActivityPoint[] = [];
  for (let offset = 13; offset >= 0; offset -= 1) {
    const date = addDays(today, -offset);
    const entry = activityMap.get(date);
    recentActivity.push({
      date,
      checkinCount: entry?.count ?? 0,
      earnedAmount: entry?.earned ?? 0,
    });
  }

  return {
    totalBalance: totalBalanceRow.total,
    shardsBalance: shardsRow.total,
    totalEarned: earnedRow.total,
    totalRedeemedAmount: redeemedRow.amount,
    totalRedeemedCount: redeemedRow.count,
    totalResistedAmount: resistedRow.amount,
    totalResistedCount: resistedRow.count,
    currentStreakDays,
    todayEarned: todayRow.earned,
    todayCheckinCount: todayRow.count,
    weeklyBonus,
    recentActivity,
  };
}

function buildBootstrap(db: Db, authRequired: boolean, now: Date): BootstrapResponse {
  const today = todayInShanghai(now);
  awardWeeklyBonusIfEligible(db, today, now);

  const bucketRows = db
    .prepare('SELECT * FROM buckets ORDER BY sort_order ASC, created_at ASC')
    .all() as BucketRow[];
  const goalRows = db.prepare('SELECT * FROM goals ORDER BY sort_order ASC, created_at ASC').all() as GoalRow[];
  const milestoneRows = db
    .prepare('SELECT * FROM milestones ORDER BY sort_order ASC, rowid ASC')
    .all() as MilestoneRow[];
  const actionRows = db
    .prepare('SELECT * FROM actions ORDER BY archived ASC, sort_order ASC, created_at ASC')
    .all() as ActionRow[];
  const wishRows = db.prepare('SELECT * FROM wishes ORDER BY created_at DESC, rowid DESC').all() as WishRow[];
  const weightLogRows = db
    .prepare('SELECT * FROM weight_logs ORDER BY log_date DESC, created_at DESC')
    .all() as WeightLogRow[];

  const milestonesByGoal = new Map<string, Milestone[]>();
  for (const row of milestoneRows) {
    const list = milestonesByGoal.get(row.goal_id) ?? [];
    list.push(mapMilestone(row));
    milestonesByGoal.set(row.goal_id, list);
  }

  const weightLogsByGoal = new Map<string, WeightLog[]>();
  for (const row of weightLogRows) {
    const list = weightLogsByGoal.get(row.goal_id) ?? [];
    list.push(mapWeightLog(row));
    weightLogsByGoal.set(row.goal_id, list);
  }

  const goals: Goal[] = goalRows.map((row) => {
    const milestones = milestonesByGoal.get(row.id) ?? [];
    const goal = mapGoal(row, milestones);
    if (row.category === 'weight') {
      goal.stabilization = computeStabilization(row, milestones, weightLogsByGoal.get(row.id) ?? []);
    }
    return goal;
  });

  const todayCheckinRows = db
    .prepare('SELECT id, action_id FROM checkins WHERE checkin_date = ? ORDER BY created_at ASC, rowid ASC')
    .all(today) as Array<{ id: string; action_id: string }>;
  const checkinIdsByAction = new Map<string, string[]>();
  for (const row of todayCheckinRows) {
    const list = checkinIdsByAction.get(row.action_id) ?? [];
    list.push(row.id);
    checkinIdsByAction.set(row.action_id, list);
  }
  const actions: ActionItem[] = actionRows.map((row) => mapAction(row, checkinIdsByAction.get(row.id) ?? []));

  const recentCheckinRows = db
    .prepare(
      'SELECT c.*, a.title AS action_title FROM checkins c LEFT JOIN actions a ON a.id = c.action_id ORDER BY c.checkin_date DESC, c.created_at DESC, c.rowid DESC LIMIT ?',
    )
    .all(RECENT_CHECKIN_LIMIT) as CheckinRow[];
  const recentLedgerRows = db
    .prepare('SELECT * FROM ledger ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .all(RECENT_LEDGER_LIMIT) as LedgerRow[];

  return {
    today,
    serverTime: now.toISOString(),
    authRequired,
    buckets: bucketRows.map(mapBucket),
    goals,
    actions,
    wishes: wishRows.map(mapWish),
    weightLogs: weightLogRows.map(mapWeightLog),
    recentCheckins: recentCheckinRows.map(mapCheckin),
    recentLedger: recentLedgerRows.map(mapLedger),
    stats: computeStats(db, today),
  };
}

export function getBootstrap(
  db: Db,
  authRequired: boolean,
  nowInput: Date | string = new Date(),
): BootstrapResponse {
  const now = toDate(nowInput);
  return db.transaction(() => buildBootstrap(db, authRequired, now))();
}

function loadActionItem(db: Db, actionId: string, now: Date): ActionItem {
  const row = requireActionRow(db, actionId);
  const today = todayInShanghai(now);
  const ids = (
    db
      .prepare('SELECT id FROM checkins WHERE action_id = ? AND checkin_date = ? ORDER BY created_at ASC, rowid ASC')
      .all(actionId, today) as Array<{ id: string }>
  ).map((item) => item.id);
  return mapAction(row, ids);
}

function loadGoal(db: Db, goalId: string): Goal {
  const row = requireGoalRow(db, goalId);
  const milestones = (
    db.prepare('SELECT * FROM milestones WHERE goal_id = ? ORDER BY sort_order ASC, rowid ASC').all(goalId) as MilestoneRow[]
  ).map(mapMilestone);
  const goal = mapGoal(row, milestones);
  if (row.category === 'weight') {
    const logs = (
      db
        .prepare('SELECT * FROM weight_logs WHERE goal_id = ? ORDER BY log_date DESC, created_at DESC')
        .all(goalId) as WeightLogRow[]
    ).map(mapWeightLog);
    goal.stabilization = computeStabilization(row, milestones, logs);
  }
  return goal;
}

export interface CreateBucketInput {
  name: string;
  icon?: string;
  color?: BucketColor;
}

export interface UpdateBucketInput {
  name?: string;
  icon?: string;
  color?: BucketColor;
  archived?: boolean;
}

export function createBucket(
  db: Db,
  input: CreateBucketInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { bucket: Bucket; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const name = assertNonEmptyTitle(input.name, '额度池名称');
  if (name.length > 60) throw new HttpError(400, 'VALIDATION_ERROR', '额度池名称过长');
  const icon = (input.icon ?? 'wallet').trim() || 'wallet';
  if (icon.length > 50) throw new HttpError(400, 'VALIDATION_ERROR', '图标名称过长');
  const color = assertColor(input.color ?? 'amber');

  return db.transaction(() => {
    const id = randomUUID();
    const nextRow = db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM buckets').get() as {
      next: number;
    };
    db.prepare(
      'INSERT INTO buckets (id, name, icon, color, balance, is_default, sort_order, archived, created_at) VALUES (?, ?, ?, ?, 0, 0, ?, 0, ?)',
    ).run(id, name, icon, color, nextRow.next, now.toISOString());
    return {
      bucket: mapBucket(requireBucketRow(db, id)),
      bootstrap: buildBootstrap(db, authRequired, now),
    };
  })();
}

export function updateBucket(
  db: Db,
  bucketId: string,
  input: UpdateBucketInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { bucket: Bucket; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const existing = requireBucketRow(db, bucketId);
    const name = input.name !== undefined ? assertNonEmptyTitle(input.name, '额度池名称') : existing.name;
    if (name.length > 60) throw new HttpError(400, 'VALIDATION_ERROR', '额度池名称过长');
    const icon = input.icon !== undefined ? input.icon.trim() || 'wallet' : existing.icon;
    if (icon.length > 50) throw new HttpError(400, 'VALIDATION_ERROR', '图标名称过长');
    const color = input.color !== undefined ? assertColor(input.color) : existing.color;
    const archived = input.archived !== undefined ? (input.archived ? 1 : 0) : existing.archived;
    db.prepare('UPDATE buckets SET name = ?, icon = ?, color = ?, archived = ? WHERE id = ?').run(
      name,
      icon,
      color,
      archived,
      bucketId,
    );
    return {
      bucket: mapBucket(requireBucketRow(db, bucketId)),
      bootstrap: buildBootstrap(db, authRequired, now),
    };
  })();
}

export interface CreateActionInput {
  title: string;
  rewardAmount: number;
  bucketId: string;
  goalId?: string | null;
  maxPerDay?: number;
}

export interface UpdateActionInput {
  title?: string;
  rewardAmount?: number;
  bucketId?: string;
  goalId?: string | null;
  maxPerDay?: number;
  archived?: boolean;
  sortOrder?: number;
}

export function createAction(
  db: Db,
  input: CreateActionInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { action: ActionItem; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const title = assertNonEmptyTitle(input.title, '行动名称');
  const rewardAmount = assertInteger(input.rewardAmount, '奖励金额', 0, 1_000_000);
  const maxPerDay = input.maxPerDay === undefined ? 1 : assertInteger(input.maxPerDay, '每日上限', 1, 100);

  return db.transaction(() => {
    validateBucketRef(db, input.bucketId);
    let goalId: string | null = null;
    if (input.goalId !== undefined && input.goalId !== null) {
      validateGoalRef(db, input.goalId);
      goalId = input.goalId;
    }
    const id = randomUUID();
    const nextRow = db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM actions').get() as {
      next: number;
    };
    db.prepare(
      'INSERT INTO actions (id, goal_id, title, reward_amount, bucket_id, max_per_day, archived, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
    ).run(id, goalId, title, rewardAmount, input.bucketId, maxPerDay, nextRow.next, now.toISOString());
    return {
      action: loadActionItem(db, id, now),
      bootstrap: buildBootstrap(db, authRequired, now),
    };
  })();
}

export function updateAction(
  db: Db,
  actionId: string,
  input: UpdateActionInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { action: ActionItem; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const existing = requireActionRow(db, actionId);
    const title = input.title !== undefined ? assertNonEmptyTitle(input.title, '行动名称') : existing.title;
    const rewardAmount =
      input.rewardAmount !== undefined
        ? assertInteger(input.rewardAmount, '奖励金额', 0, 1_000_000)
        : existing.reward_amount;
    const bucketId = input.bucketId !== undefined ? validateBucketRef(db, input.bucketId).id : existing.bucket_id;
    let goalId = existing.goal_id;
    if (input.goalId !== undefined) {
      if (input.goalId === null) {
        goalId = null;
      } else {
        validateGoalRef(db, input.goalId);
        goalId = input.goalId;
      }
    }
    const maxPerDay =
      input.maxPerDay !== undefined ? assertInteger(input.maxPerDay, '每日上限', 1, 100) : existing.max_per_day;
    const archived = input.archived !== undefined ? (input.archived ? 1 : 0) : existing.archived;
    const sortOrder =
      input.sortOrder !== undefined ? assertInteger(input.sortOrder, '排序值', 0, 100_000) : existing.sort_order;
    db.prepare(
      'UPDATE actions SET title = ?, reward_amount = ?, bucket_id = ?, goal_id = ?, max_per_day = ?, archived = ?, sort_order = ? WHERE id = ?',
    ).run(title, rewardAmount, bucketId, goalId, maxPerDay, archived, sortOrder, actionId);
    return {
      action: loadActionItem(db, actionId, now),
      bootstrap: buildBootstrap(db, authRequired, now),
    };
  })();
}

export function archiveAction(
  db: Db,
  actionId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { ok: true; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    requireActionRow(db, actionId);
    db.prepare('UPDATE actions SET archived = 1 WHERE id = ?').run(actionId);
    return { ok: true as const, bootstrap: buildBootstrap(db, authRequired, now) };
  })();
}

export function recordCheckin(
  db: Db,
  actionId: string,
  date?: string | null,
  note?: string | null,
  nowInput: Date | string = new Date(),
  authRequired = false,
): CheckinMutationResponse {
  const now = toDate(nowInput);
  const today = todayInShanghai(now);
  const checkinDate = date ?? today;
  if (!isValidDateString(checkinDate)) {
    throw new HttpError(400, 'INVALID_DATE', '日期格式不正确');
  }
  if (checkinDate !== today && checkinDate !== addDays(today, -1)) {
    throw new HttpError(400, 'INVALID_DATE', '只能打卡今天或昨天');
  }
  const noteText = assertNote(note, MAX_NOTE_LENGTH);

  return db.transaction(() => {
    const action = requireActionRow(db, actionId);
    if (action.archived) throw new HttpError(409, 'ACTION_ARCHIVED', '该行动已归档');
    if (action.goal_id) {
      const linkedGoal = findGoalRow(db, action.goal_id);
      if (linkedGoal && linkedGoal.status !== 'active') {
        throw new HttpError(409, 'GOAL_INACTIVE', '该行动所属目标已停用或归档');
      }
    }

    const countRow = db
      .prepare('SELECT COUNT(*) AS count FROM checkins WHERE action_id = ? AND checkin_date = ?')
      .get(actionId, checkinDate) as { count: number };
    if (countRow.count >= action.max_per_day) {
      throw new HttpError(409, 'DAILY_LIMIT_REACHED', '该行动今日已达打卡上限');
    }

    const checkinId = randomUUID();
    const createdAt = now.toISOString();
    db.prepare(
      'INSERT INTO checkins (id, action_id, checkin_date, reward_amount, bucket_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(checkinId, actionId, checkinDate, action.reward_amount, action.bucket_id, noteText, createdAt);
    db.prepare('UPDATE buckets SET balance = balance + ? WHERE id = ?').run(
      action.reward_amount,
      action.bucket_id,
    );
    insertLedger(db, {
      type: 'checkin',
      amountDelta: action.reward_amount,
      shardsDelta: 0,
      bucketId: action.bucket_id,
      refId: checkinId,
      summary: `打卡：${action.title}`,
      createdAt,
    });

    const weeklyBonusAwarded = awardWeeklyBonusIfEligible(db, checkinDate, now);
    const checkinRow = db
      .prepare('SELECT c.*, a.title AS action_title FROM checkins c LEFT JOIN actions a ON a.id = c.action_id WHERE c.id = ?')
      .get(checkinId) as CheckinRow;
    return {
      checkin: mapCheckin(checkinRow),
      weeklyBonusAwarded,
      bootstrap: buildBootstrap(db, authRequired, now),
    };
  })();
}

export function undoCheckin(
  db: Db,
  checkinId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { ok: true; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const today = todayInShanghai(now);
  const yesterday = addDays(today, -1);

  return db.transaction(() => {
    const row = db
      .prepare(
        'SELECT c.*, a.title AS action_title FROM checkins c LEFT JOIN actions a ON a.id = c.action_id WHERE c.id = ?',
      )
      .get(checkinId) as CheckinRow | undefined;
    if (!row) throw new HttpError(404, 'CHECKIN_NOT_FOUND', '打卡记录不存在');
    if (row.checkin_date !== today && row.checkin_date !== yesterday) {
      throw new HttpError(400, 'UNDO_WINDOW_EXPIRED', '只能撤销今天或昨天的打卡');
    }

    const bucket = findBucketRow(db, row.bucket_id);
    if (!bucket) throw new HttpError(404, 'BUCKET_NOT_FOUND', '额度池不存在');

    const { weekKey, start, end } = getIsoWeekBounds(row.checkin_date);
    const weeklyBonus = db
      .prepare('SELECT week_key, bonus_amount FROM weekly_bonuses WHERE week_key = ?')
      .get(weekKey) as { week_key: string; bonus_amount: number } | undefined;

    let mustReverseWeeklyBonus = false;
    if (weeklyBonus) {
      const remainingDaysRow = db
        .prepare(
          'SELECT COUNT(DISTINCT checkin_date) AS active_days FROM checkins WHERE checkin_date >= ? AND checkin_date <= ? AND id != ?',
        )
        .get(start, end, checkinId) as { active_days: number };
      if (remainingDaysRow.active_days < WEEKLY_BONUS_REQUIRED_DAYS) {
        mustReverseWeeklyBonus = true;
      }
    }

    const defaultBucket = mustReverseWeeklyBonus ? getDefaultBucketRow(db) : null;
    if (mustReverseWeeklyBonus && defaultBucket && weeklyBonus) {
      if (defaultBucket.id === bucket.id) {
        if (bucket.balance < row.reward_amount + weeklyBonus.bonus_amount) {
          throw new HttpError(409, 'INSUFFICIENT_BALANCE', '余额不足，无法同时撤销打卡与周全勤奖金');
        }
      } else {
        if (bucket.balance < row.reward_amount) {
          throw new HttpError(409, 'INSUFFICIENT_BALANCE', '额度余额不足，无法撤销该打卡');
        }
        if (defaultBucket.balance < weeklyBonus.bonus_amount) {
          throw new HttpError(409, 'INSUFFICIENT_BALANCE', '综合额度余额不足，无法撤销周全勤奖金');
        }
      }
    } else if (bucket.balance < row.reward_amount) {
      throw new HttpError(409, 'INSUFFICIENT_BALANCE', '额度余额不足，无法撤销该打卡');
    }

    const createdAt = now.toISOString();
    db.prepare('UPDATE buckets SET balance = balance - ? WHERE id = ?').run(row.reward_amount, row.bucket_id);
    db.prepare('DELETE FROM checkins WHERE id = ?').run(checkinId);
    insertLedger(db, {
      type: 'checkin_undo',
      amountDelta: -row.reward_amount,
      shardsDelta: 0,
      bucketId: row.bucket_id,
      refId: row.id,
      summary: `撤销打卡：${row.action_title ?? '打卡'}`,
      createdAt,
    });

    if (mustReverseWeeklyBonus && defaultBucket && weeklyBonus) {
      db.prepare('UPDATE buckets SET balance = balance - ? WHERE id = ?').run(
        weeklyBonus.bonus_amount,
        defaultBucket.id,
      );
      db.prepare('DELETE FROM weekly_bonuses WHERE week_key = ?').run(weekKey);
      insertLedger(db, {
        type: 'weekly_bonus',
        amountDelta: -weeklyBonus.bonus_amount,
        shardsDelta: 0,
        bucketId: defaultBucket.id,
        refId: weekKey,
        summary: `撤销周全勤奖金（${weekKey}）`,
        createdAt,
      });
    }

    return { ok: true as const, bootstrap: buildBootstrap(db, authRequired, now) };
  })();
}

export function logWeight(
  db: Db,
  goalId: string,
  weightKg: number,
  date?: string | null,
  note?: string | null,
  nowInput: Date | string = new Date(),
  authRequired = false,
): WeightLogMutationResponse {
  const now = toDate(nowInput);
  const today = todayInShanghai(now);
  if (!Number.isFinite(weightKg) || weightKg < 25 || weightKg > 300) {
    throw new HttpError(400, 'VALIDATION_ERROR', '体重需在 25–300kg 之间');
  }
  const roundedWeight = Math.round(weightKg * 100) / 100;
  const logDate = date ?? today;
  if (!isValidDateString(logDate)) {
    throw new HttpError(400, 'INVALID_DATE', '日期格式不正确');
  }
  const ageInDays = daysBetween(logDate, today);
  if (ageInDays < 0) throw new HttpError(400, 'INVALID_DATE', '不能记录未来日期的体重');
  if (ageInDays > 30) throw new HttpError(400, 'INVALID_DATE', '只能记录最近 30 天内的体重');
  const noteText = assertNote(note, MAX_NOTE_LENGTH);

  return db.transaction(() => {
    const goal = requireGoalRow(db, goalId);
    if (goal.category !== 'weight') {
      throw new HttpError(400, 'INVALID_GOAL_CATEGORY', '只有减重目标可以记录体重');
    }

    const createdAt = now.toISOString();
    const existing = db
      .prepare('SELECT * FROM weight_logs WHERE goal_id = ? AND log_date = ?')
      .get(goalId, logDate) as WeightLogRow | undefined;
    if (existing) {
      db.prepare('UPDATE weight_logs SET weight_kg = ?, note = ?, created_at = ? WHERE id = ?').run(
        roundedWeight,
        noteText,
        createdAt,
        existing.id,
      );
    } else {
      db.prepare(
        'INSERT INTO weight_logs (id, goal_id, log_date, weight_kg, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(randomUUID(), goalId, logDate, roundedWeight, noteText, createdAt);
    }

    const saved = db
      .prepare('SELECT * FROM weight_logs WHERE goal_id = ? AND log_date = ?')
      .get(goalId, logDate) as WeightLogRow;
    const latest = db
      .prepare('SELECT * FROM weight_logs WHERE goal_id = ? ORDER BY log_date DESC LIMIT 1')
      .get(goalId) as WeightLogRow;
    db.prepare('UPDATE goals SET current_weight = ? WHERE id = ?').run(latest.weight_kg, goalId);

    const logsDesc = db
      .prepare('SELECT * FROM weight_logs WHERE goal_id = ? ORDER BY log_date DESC, created_at DESC')
      .all(goalId) as WeightLogRow[];
    const required = Math.max(1, goal.stabilize_days_required);
    const candidates = db
      .prepare(
        'SELECT * FROM milestones WHERE goal_id = ? AND completed = 0 AND target_value IS NOT NULL ORDER BY target_value DESC, sort_order ASC, rowid ASC',
      )
      .all(goalId) as MilestoneRow[];

    const normalizedLogsDesc = logsDesc.map((log) => ({
      logDate: log.log_date,
      weightKg: log.weight_kg,
    }));
    const unlockedMilestones: Milestone[] = [];
    for (const milestone of candidates) {
      if (normalizedLogsDesc.length < required) break;
      const target = milestone.target_value as number;
      if (countConsecutiveQualifyingDays(normalizedLogsDesc, target) < required) continue;

      const completedAt = now.toISOString();
      db.prepare('UPDATE milestones SET completed = 1, completed_at = ? WHERE id = ?').run(
        completedAt,
        milestone.id,
      );
      const updated: MilestoneRow = { ...milestone, completed: 1, completed_at: completedAt };
      awardMilestoneRewards(db, updated, now);
      unlockedMilestones.push(mapMilestone(updated));
    }

    return {
      weightLog: mapWeightLog(saved),
      unlockedMilestones,
      bootstrap: buildBootstrap(db, authRequired, now),
    };
  })();
}

export function completeMilestone(
  db: Db,
  milestoneId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
): MilestoneCompleteResponse {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const milestone = requireMilestoneRow(db, milestoneId);
    const goal = requireGoalRow(db, milestone.goal_id);
    if (goal.category === 'weight') {
      throw new HttpError(400, 'WEIGHT_MILESTONE_LOCKED', '减重里程碑只能通过连续称重稳定达标自动解锁');
    }
    if (milestone.completed) {
      throw new HttpError(409, 'MILESTONE_ALREADY_COMPLETED', '该里程碑已完成');
    }
    const completedAt = now.toISOString();
    db.prepare('UPDATE milestones SET completed = 1, completed_at = ? WHERE id = ?').run(
      completedAt,
      milestone.id,
    );
    const updated: MilestoneRow = { ...milestone, completed: 1, completed_at: completedAt };
    awardMilestoneRewards(db, updated, now);
    return {
      milestone: mapMilestone(updated),
      bootstrap: buildBootstrap(db, authRequired, now),
    };
  })();
}

export interface MilestoneInput {
  title: string;
  targetValue?: number | null;
  rewardShards?: number;
  rewardAmount?: number;
  rewardBucketId?: string | null;
  isMajor?: boolean;
}

export interface UpdateMilestoneInput {
  title?: string;
  targetValue?: number | null;
  rewardShards?: number;
  rewardAmount?: number;
  rewardBucketId?: string | null;
  isMajor?: boolean;
}

export interface CreateGoalInput {
  title: string;
  description?: string;
  category: GoalCategory;
  color?: BucketColor;
  startWeight?: number | null;
  targetWeight?: number | null;
  stabilizeDaysRequired?: number;
  milestones?: MilestoneInput[];
}

export interface UpdateGoalInput {
  title?: string;
  description?: string;
  status?: GoalStatus;
  color?: BucketColor;
  stabilizeDaysRequired?: number;
}

function insertMilestone(db: Db, goalId: string, input: MilestoneInput, sortOrder: number): MilestoneRow {
  const title = assertNonEmptyTitle(input.title, '里程碑名称');
  const targetValue = assertOptionalTargetValue(input.targetValue);
  const rewardShards =
    input.rewardShards === undefined ? 0 : assertInteger(input.rewardShards, '碎片奖励', 0, 10_000);
  const rewardAmount =
    input.rewardAmount === undefined ? 0 : assertInteger(input.rewardAmount, '金额奖励', 0, 1_000_000);
  const rewardBucketId = input.rewardBucketId
    ? validateBucketRef(db, input.rewardBucketId).id
    : getDefaultBucketRow(db).id;
  const isMajor = input.isMajor ? 1 : 0;
  const id = randomUUID();
  db.prepare(
    'INSERT INTO milestones (id, goal_id, title, target_value, reward_shards, reward_amount, reward_bucket_id, is_major, completed, completed_at, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)',
  ).run(id, goalId, title, targetValue, rewardShards, rewardAmount, rewardBucketId, isMajor, sortOrder);
  return requireMilestoneRow(db, id);
}

export function createGoal(
  db: Db,
  input: CreateGoalInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { goal: Goal; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const title = assertNonEmptyTitle(input.title, '目标名称');
  const description = assertNote(input.description, 2000);
  if (!GOAL_CATEGORIES.includes(input.category)) {
    throw new HttpError(400, 'VALIDATION_ERROR', '目标类型不正确');
  }
  const color = assertColor(input.color ?? 'indigo');
  const startWeight = assertOptionalGoalWeight(input.startWeight, '起始体重');
  const targetWeight = assertOptionalGoalWeight(input.targetWeight, '目标体重');
  const stabilizeDaysRequired =
    input.stabilizeDaysRequired === undefined
      ? 3
      : assertInteger(input.stabilizeDaysRequired, '稳定天数', 1, 60);
  const milestones = input.milestones ?? [];

  return db.transaction(() => {
    const id = randomUUID();
    const nextRow = db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM goals').get() as {
      next: number;
    };
    db.prepare(
      "INSERT INTO goals (id, title, description, category, status, color, start_weight, target_weight, current_weight, stabilize_days_required, sort_order, created_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      id,
      title,
      description,
      input.category,
      color,
      startWeight,
      targetWeight,
      startWeight,
      stabilizeDaysRequired,
      nextRow.next,
      now.toISOString(),
    );
    milestones.forEach((milestone, index) => {
      insertMilestone(db, id, milestone, index);
    });
    return { goal: loadGoal(db, id), bootstrap: buildBootstrap(db, authRequired, now) };
  })();
}

export function updateGoal(
  db: Db,
  goalId: string,
  input: UpdateGoalInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { goal: Goal; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const existing = requireGoalRow(db, goalId);
    const title = input.title !== undefined ? assertNonEmptyTitle(input.title, '目标名称') : existing.title;
    const description =
      input.description !== undefined ? assertNote(input.description, 2000) : existing.description;
    let status = existing.status;
    if (input.status !== undefined) {
      if (!GOAL_STATUSES.includes(input.status)) {
        throw new HttpError(400, 'VALIDATION_ERROR', '目标状态不正确');
      }
      status = input.status;
    }
    const color = input.color !== undefined ? assertColor(input.color) : existing.color;
    const stabilizeDaysRequired =
      input.stabilizeDaysRequired !== undefined
        ? assertInteger(input.stabilizeDaysRequired, '稳定天数', 1, 60)
        : existing.stabilize_days_required;
    db.prepare(
      'UPDATE goals SET title = ?, description = ?, status = ?, color = ?, stabilize_days_required = ? WHERE id = ?',
    ).run(title, description, status, color, stabilizeDaysRequired, goalId);
    if (status === 'archived') {
      db.prepare('UPDATE actions SET archived = 1 WHERE goal_id = ?').run(goalId);
    }
    return { goal: loadGoal(db, goalId), bootstrap: buildBootstrap(db, authRequired, now) };
  })();
}

export function archiveGoal(
  db: Db,
  goalId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { ok: true; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    requireGoalRow(db, goalId);
    db.prepare("UPDATE goals SET status = 'archived' WHERE id = ?").run(goalId);
    db.prepare('UPDATE actions SET archived = 1 WHERE goal_id = ?').run(goalId);
    return { ok: true as const, bootstrap: buildBootstrap(db, authRequired, now) };
  })();
}

export function createMilestone(
  db: Db,
  goalId: string,
  input: MilestoneInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { milestone: Milestone; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    requireGoalRow(db, goalId);
    const nextRow = db
      .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM milestones WHERE goal_id = ?')
      .get(goalId) as { next: number };
    const row = insertMilestone(db, goalId, input, nextRow.next);
    return { milestone: mapMilestone(row), bootstrap: buildBootstrap(db, authRequired, now) };
  })();
}

export function updateMilestone(
  db: Db,
  milestoneId: string,
  input: UpdateMilestoneInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { milestone: Milestone; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const existing = requireMilestoneRow(db, milestoneId);
    if (existing.completed) {
      throw new HttpError(409, 'MILESTONE_COMPLETED', '已完成的里程碑不能修改');
    }
    const title =
      input.title !== undefined ? assertNonEmptyTitle(input.title, '里程碑名称') : existing.title;
    const targetValue =
      input.targetValue !== undefined ? assertOptionalTargetValue(input.targetValue) : existing.target_value;
    const rewardShards =
      input.rewardShards !== undefined
        ? assertInteger(input.rewardShards, '碎片奖励', 0, 10_000)
        : existing.reward_shards;
    const rewardAmount =
      input.rewardAmount !== undefined
        ? assertInteger(input.rewardAmount, '金额奖励', 0, 1_000_000)
        : existing.reward_amount;
    const rewardBucketId =
      input.rewardBucketId !== undefined
        ? input.rewardBucketId
          ? validateBucketRef(db, input.rewardBucketId).id
          : getDefaultBucketRow(db).id
        : existing.reward_bucket_id;
    const isMajor = input.isMajor !== undefined ? (input.isMajor ? 1 : 0) : existing.is_major;
    db.prepare(
      'UPDATE milestones SET title = ?, target_value = ?, reward_shards = ?, reward_amount = ?, reward_bucket_id = ?, is_major = ? WHERE id = ?',
    ).run(title, targetValue, rewardShards, rewardAmount, rewardBucketId, isMajor, milestoneId);
    return {
      milestone: mapMilestone(requireMilestoneRow(db, milestoneId)),
      bootstrap: buildBootstrap(db, authRequired, now),
    };
  })();
}

export function deleteMilestone(
  db: Db,
  milestoneId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { ok: true; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const milestone = requireMilestoneRow(db, milestoneId);
    if (milestone.completed) {
      throw new HttpError(409, 'MILESTONE_COMPLETED', '已完成的里程碑不能删除');
    }
    db.prepare('DELETE FROM milestones WHERE id = ?').run(milestoneId);
    return { ok: true as const, bootstrap: buildBootstrap(db, authRequired, now) };
  })();
}

export function transferBucket(
  db: Db,
  fromBucketId: string,
  toBucketId: string,
  amount: number,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { ok: true; bootstrap: BootstrapResponse } {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new HttpError(400, 'VALIDATION_ERROR', '转移金额必须为正整数');
  }
  const now = toDate(nowInput);
  return db.transaction(() => {
    const from = requireBucketRow(db, fromBucketId);
    if (!from.is_default) {
      throw new HttpError(400, 'TRANSFER_SOURCE_NOT_DEFAULT', '只能从默认综合额度池转出');
    }
    const to = requireBucketRow(db, toBucketId);
    if (to.id === from.id) {
      throw new HttpError(400, 'TRANSFER_SAME_BUCKET', '不能转入同一个额度池');
    }
    if (to.archived) {
      throw new HttpError(400, 'BUCKET_ARCHIVED', '目标额度池已归档');
    }
    if (from.balance < amount) {
      throw new HttpError(409, 'INSUFFICIENT_BALANCE', '额度余额不足');
    }

    db.prepare('UPDATE buckets SET balance = balance - ? WHERE id = ?').run(amount, from.id);
    db.prepare('UPDATE buckets SET balance = balance + ? WHERE id = ?').run(amount, to.id);
    const transferId = randomUUID();
    const createdAt = now.toISOString();
    insertLedger(db, {
      type: 'transfer',
      amountDelta: -amount,
      shardsDelta: 0,
      bucketId: from.id,
      refId: transferId,
      summary: `额度转出：${from.name} → ${to.name}`,
      createdAt,
    });
    insertLedger(db, {
      type: 'transfer',
      amountDelta: amount,
      shardsDelta: 0,
      bucketId: to.id,
      refId: transferId,
      summary: `额度转入：${to.name} ← ${from.name}`,
      createdAt,
    });
    return { ok: true as const, bootstrap: buildBootstrap(db, authRequired, now) };
  })();
}

export interface CreateWishInput {
  title: string;
  price: number;
  bucketId: string;
  shardsRequired?: number;
  coolingHours?: number;
  imageUrl?: string;
  productUrl?: string;
  note?: string;
}

export interface UpdateWishInput {
  title?: string;
  price?: number;
  bucketId?: string;
  shardsRequired?: number;
  coolingHours?: number;
  coolingUntil?: string;
  imageUrl?: string;
  productUrl?: string;
  note?: string;
}

export function createWish(
  db: Db,
  input: CreateWishInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { wish: WishItem; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const title = assertNonEmptyTitle(input.title, '心愿名称');
  const price = assertInteger(input.price, '价格', 0, 100_000_000);
  const shardsRequired =
    input.shardsRequired === undefined ? 0 : assertInteger(input.shardsRequired, '所需碎片', 0, 10_000);
  const coolingHours =
    input.coolingHours === undefined
      ? price < 500
        ? 72
        : 168
      : assertInteger(input.coolingHours, '冷静期小时数', 0, 24 * 365);
  const imageUrl = assertHttpUrl(input.imageUrl, '图片链接');
  const productUrl = assertHttpUrl(input.productUrl, '商品链接');
  const note = assertNote(input.note, 2000);

  return db.transaction(() => {
    validateBucketRef(db, input.bucketId);
    const id = randomUUID();
    const createdAt = now.toISOString();
    const coolingUntil = addHours(now, coolingHours).toISOString();
    db.prepare(
      'INSERT INTO wishes (id, title, price, bucket_id, shards_required, cooling_hours, cooling_until, image_url, product_url, note, status, redeemed_at, resisted_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'pending\', NULL, NULL, ?)',
    ).run(id, title, price, input.bucketId, shardsRequired, coolingHours, coolingUntil, imageUrl, productUrl, note, createdAt);
    return {
      wish: mapWish(requireWishRow(db, id)),
      bootstrap: buildBootstrap(db, authRequired, now),
    };
  })();
}

export function updateWish(
  db: Db,
  wishId: string,
  input: UpdateWishInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { wish: WishItem; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const existing = requireWishRow(db, wishId);
    if (existing.status !== 'pending') {
      throw new HttpError(409, 'WISH_NOT_PENDING', '只能编辑待决定的心愿');
    }

    const title = input.title !== undefined ? assertNonEmptyTitle(input.title, '心愿名称') : existing.title;
    const price =
      input.price !== undefined ? assertInteger(input.price, '价格', 0, 100_000_000) : existing.price;
    const bucketId =
      input.bucketId !== undefined ? validateBucketRef(db, input.bucketId).id : existing.bucket_id;
    const shardsRequired =
      input.shardsRequired !== undefined
        ? assertInteger(input.shardsRequired, '所需碎片', 0, 10_000)
        : existing.shards_required;
    const imageUrl =
      input.imageUrl !== undefined ? assertHttpUrl(input.imageUrl, '图片链接') : existing.image_url;
    const productUrl =
      input.productUrl !== undefined ? assertHttpUrl(input.productUrl, '商品链接') : existing.product_url;
    const note = input.note !== undefined ? assertNote(input.note, 2000) : existing.note;

    const createdAtMs = Date.parse(existing.created_at);
    let coolingUntilMs = Date.parse(existing.cooling_until);
    let coolingHours = existing.cooling_hours;

    if (input.coolingHours !== undefined) {
      const hours = assertInteger(input.coolingHours, '冷静期小时数', 0, 24 * 365);
      const candidate = createdAtMs + hours * 3_600_000;
      if (candidate >= coolingUntilMs) {
        coolingUntilMs = candidate;
        coolingHours = hours;
      }
    }

    if (input.coolingUntil !== undefined) {
      const parsed = Date.parse(input.coolingUntil);
      if (Number.isNaN(parsed)) {
        throw new HttpError(400, 'VALIDATION_ERROR', '冷却截止时间格式不正确');
      }
      if (parsed > coolingUntilMs) {
        coolingUntilMs = parsed;
        coolingHours = Math.max(coolingHours, Math.ceil((parsed - createdAtMs) / 3_600_000));
      }
    }

    db.prepare(
      'UPDATE wishes SET title = ?, price = ?, bucket_id = ?, shards_required = ?, cooling_hours = ?, cooling_until = ?, image_url = ?, product_url = ?, note = ? WHERE id = ?',
    ).run(
      title,
      price,
      bucketId,
      shardsRequired,
      coolingHours,
      new Date(coolingUntilMs).toISOString(),
      imageUrl,
      productUrl,
      note,
      wishId,
    );
    return {
      wish: mapWish(requireWishRow(db, wishId)),
      bootstrap: buildBootstrap(db, authRequired, now),
    };
  })();
}

export function redeemWish(
  db: Db,
  wishId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { wish: WishItem; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const wish = requireWishRow(db, wishId);
    if (wish.status !== 'pending') {
      throw new HttpError(409, 'WISH_NOT_PENDING', '该心愿已处理，不能重复兑换');
    }
    if (now.getTime() < Date.parse(wish.cooling_until)) {
      throw new HttpError(409, 'COOLING_NOT_FINISHED', '冷静期尚未结束');
    }
    const bucket = findBucketRow(db, wish.bucket_id);
    if (!bucket) throw new HttpError(404, 'BUCKET_NOT_FOUND', '额度池不存在');
    if (bucket.balance < wish.price) {
      throw new HttpError(409, 'INSUFFICIENT_BALANCE', '额度余额不足');
    }
    if (getShardsBalance(db) < wish.shards_required) {
      throw new HttpError(409, 'INSUFFICIENT_SHARDS', '大件碎片不足');
    }

    const redeemedAt = now.toISOString();
    db.prepare('UPDATE buckets SET balance = balance - ? WHERE id = ?').run(wish.price, wish.bucket_id);
    db.prepare("UPDATE wishes SET status = 'redeemed', redeemed_at = ? WHERE id = ?").run(redeemedAt, wishId);
    insertLedger(db, {
      type: 'redeem',
      amountDelta: -wish.price,
      shardsDelta: -wish.shards_required,
      bucketId: wish.bucket_id,
      refId: wish.id,
      summary: `兑换心愿：${wish.title}`,
      createdAt: redeemedAt,
    });
    return {
      wish: mapWish(requireWishRow(db, wishId)),
      bootstrap: buildBootstrap(db, authRequired, now),
    };
  })();
}

export function resistWish(
  db: Db,
  wishId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { wish: WishItem; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const wish = requireWishRow(db, wishId);
    if (wish.status !== 'pending') {
      throw new HttpError(409, 'WISH_NOT_PENDING', '该心愿已处理');
    }
    db.prepare("UPDATE wishes SET status = 'resisted', resisted_at = ? WHERE id = ?").run(
      now.toISOString(),
      wishId,
    );
    return {
      wish: mapWish(requireWishRow(db, wishId)),
      bootstrap: buildBootstrap(db, authRequired, now),
    };
  })();
}

export function deleteWish(
  db: Db,
  wishId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
): { ok: true; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const wish = requireWishRow(db, wishId);
    if (wish.status !== 'pending') {
      throw new HttpError(409, 'WISH_NOT_PENDING', '只能删除待决定的心愿');
    }
    db.prepare('DELETE FROM wishes WHERE id = ?').run(wishId);
    return { ok: true as const, bootstrap: buildBootstrap(db, authRequired, now) };
  })();
}

export interface ExportSnapshot {
  exportedAt: string;
  today: string;
  buckets: Bucket[];
  goals: Goal[];
  milestones: Milestone[];
  actions: ActionItem[];
  checkins: CheckinRecord[];
  weightLogs: WeightLog[];
  wishes: WishItem[];
  ledger: LedgerEntry[];
  stats: GameStats;
}

export function exportData(db: Db, nowInput: Date | string = new Date()): ExportSnapshot {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const bootstrap = buildBootstrap(db, false, now);
    const milestoneRows = db
      .prepare('SELECT * FROM milestones ORDER BY sort_order ASC, rowid ASC')
      .all() as MilestoneRow[];
    const checkinRows = db
      .prepare(
        'SELECT c.*, a.title AS action_title FROM checkins c LEFT JOIN actions a ON a.id = c.action_id ORDER BY c.checkin_date DESC, c.created_at DESC, c.rowid DESC',
      )
      .all() as CheckinRow[];
    const ledgerRows = db
      .prepare('SELECT * FROM ledger ORDER BY created_at DESC, rowid DESC')
      .all() as LedgerRow[];
    return {
      exportedAt: now.toISOString(),
      today: bootstrap.today,
      buckets: bootstrap.buckets,
      goals: bootstrap.goals,
      milestones: milestoneRows.map(mapMilestone),
      actions: bootstrap.actions,
      checkins: checkinRows.map(mapCheckin),
      weightLogs: bootstrap.weightLogs,
      wishes: bootstrap.wishes,
      ledger: ledgerRows.map(mapLedger),
      stats: bootstrap.stats,
    };
  })();
}
