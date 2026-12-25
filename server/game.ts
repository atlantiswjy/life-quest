import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ActionItem,
  BootstrapResponse,
  Bucket,
  BucketColor,
  CheckinMutationResponse,
  CheckinRecord,
  DailyActivityPoint,
  EscrowReward,
  FocusTask,
  GameStats,
  Goal,
  GoalCategory,
  GoalStatus,
  LedgerEntry,
  LedgerType,
  Milestone,
  MilestoneCompleteResponse,
  MonthlyBudgetStatus,
  ParsedWishLinkResponse,
  RadarCategory,
  RadarHealth,
  RadarProject,
  RadarStatus,
  RealOutcomesStats,
  RecoveryStatus,
  ReflectionRating,
  ReflectionSummary,
  ReviewStatus,
  SyncHealthStatus,
  TaskContextTag,
  TaskOwnerType,
  TaskReadiness,
  TaskSpec,
  UntrackedSpendRecord,
  WeeklyRecapStats,
  WeeklyBonusStatus,
  WeightLog,
  WeightLogMutationResponse,
  WeightVerificationStatus,
  WeightStabilizationStatus,
  WishItem,
  WishStatus,
  WishType,
} from '../shared/types.js';
import type { Db } from './db.js';
import { getSetting, setSetting } from './db.js';
import { HttpError } from './errors.js';
import {
  extractFirstHttpUrl,
  parseWishLink,
  sanitizeSafePublicHttpUrl,
  type LinkParserOptions,
} from './link-parser.js';
import {
  addDays,
  addHours,
  daysBetween,
  getIsoWeekBounds,
  isValidDateString,
  todayInShanghai,
} from './time.js';

export { HttpError };

export const WEEKLY_BONUS_REQUIRED_DAYS = 5;
export const WEEKLY_BONUS_AMOUNT = 50;
export const DEFAULT_MONTHLY_BASE_BUDGET_CAP = 1000;
export const OVERFLOW_SHARD_STEP = 150;
export const ESCROW_HOLD_HOURS = 48;
export const DEFAULT_UNTRACKED_FREEZE_HOURS = 72;
export const AUTO_REST_DAYS_PER_MONTH = 2;
export const RECOVERY_IDLE_DAYS = 3;
export const REFLECTION_PENDING_DAYS = 30;
export const SYNC_STALE_HOURS = 12;
const MAX_PHOTO_BYTES = 6 * 1024 * 1024;
const MONTHLY_BASE_BUDGET_CAP_SETTING = 'monthly_base_budget_cap';
const OVERFLOW_CREDIT_SETTING = 'overflow_credit';
const REDEMPTION_FREEZE_SETTING = 'redemption_freeze_until';
const LAST_SYNC_AT_SETTING = 'last_sync_at';
const LAST_SYNC_SOURCE_SETTING = 'last_sync_source';

const BUCKET_COLORS: readonly BucketColor[] = ['amber', 'indigo', 'emerald', 'rose', 'sky', 'violet'];
const GOAL_CATEGORIES: readonly GoalCategory[] = ['weight', 'project', 'habit'];
const GOAL_STATUSES: readonly GoalStatus[] = ['active', 'completed', 'archived'];
const RADAR_CATEGORIES: readonly RadarCategory[] = ['urgent', 'ops', 'dev', 'creative', 'life'];
const RADAR_STATUSES: readonly RadarStatus[] = ['active', 'waiting', 'paused', 'done'];
const WISH_TYPES: readonly WishType[] = ['item', 'experience'];
const REFLECTION_RATINGS: readonly ReflectionRating[] = ['worth_it', 'meh', 'regret'];
const CHECKIN_POLICIES: readonly ActionItem['checkinPolicy'][] = ['instant', 'note', 'evidence'];
const TASK_OWNER_TYPES: readonly TaskOwnerType[] = ['human', 'agent'];
const TASK_READINESS_TYPES: readonly TaskReadiness[] = ['actionable', 'waiting', 'needs_clarification'];
const TASK_CONTEXT_TAGS: readonly TaskContextTag[] = ['desk', 'life', 'any'];
const MAX_NOTE_LENGTH = 500;
const RECENT_CHECKIN_LIMIT = 50;
const RECENT_LEDGER_LIMIT = 50;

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
  review_status: string;
  submitted_at: string | null;
  submission_note: string;
  evidence_url: string;
  evidence_photo_path: string | null;
  evidence_photo_sha256: string | null;
  evidence_photo_mime: string | null;
  review_note: string;
  spec_json: string;
  sort_order: number;
}

interface ActionRow {
  id: string;
  goal_id: string | null;
  title: string;
  reward_amount: number;
  bucket_id: string;
  max_per_day: number;
  checkin_policy: string;
  spec_json: string;
  step_progress_date: string;
  step_progress_json: string;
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
  photo_path: string | null;
  photo_sha256: string | null;
  photo_mime: string | null;
  verification_status: string;
  review_note: string;
  verified_at: string | null;
}

interface WishRow {
  id: string;
  title: string;
  wish_type: string;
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
  reflection_rating: string | null;
  reflection_note: string;
  reflected_at: string | null;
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

interface FocusTaskRow {
  id: string;
  external_id: string;
  project_external_id: string | null;
  project_title: string;
  title: string;
  priority_score: number;
  is_urgent: number;
  due_at: string | null;
  base_reward_amount: number;
  starter_bonus_amount: number;
  reward_shards: number;
  bucket_id: string;
  source: string;
  reason: string;
  owner_type: string;
  readiness: string;
  spec_json: string;
  step_progress_json: string;
  snoozed_until: string | null;
  snooze_count: number;
  status: string;
  dismissed_at: string | null;
  dismiss_reason: string;
  dismiss_synced_at: string | null;
  submitted_at: string | null;
  submission_note: string;
  evidence_url: string;
  evidence_photo_path: string | null;
  evidence_photo_sha256: string | null;
  evidence_photo_mime: string | null;
  review_note: string;
  completed_at: string | null;
  updated_at: string;
}

interface RadarProjectRow {
  id: string;
  external_id: string;
  title: string;
  category: string;
  status: string;
  heartbeat_days: number;
  days_since_activity: number;
  health: string;
  last_activity_at: string;
  summary: string;
  next_action: string;
  source_url: string;
  agent_task_count: number;
  human_task_count: number;
  needs_clarification_count: number;
  player_dismissed: number;
  dismissed_at: string | null;
  dismiss_reason: string;
  dismiss_synced_at: string | null;
  updated_at: string;
}

interface EscrowRewardRow {
  id: string;
  source_type: string;
  ref_id: string;
  summary: string;
  amount: number;
  bucket_id: string;
  release_at: string;
  released_at: string | null;
  created_at: string;
}

interface UntrackedSpendRow {
  id: string;
  external_id: string | null;
  amount: number;
  summary: string;
  occurred_date: string;
  freeze_until: string;
  created_at: string;
}

interface RevenueEventRow {
  id: string;
  source: string;
  external_id: string | null;
  event_kind: string;
  net_revenue: number;
  commission_rate: number;
  awarded_amount: number;
  bucket_id: string | null;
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

function assertWishType(value: string | null | undefined): WishType {
  if (value === undefined || value === null || value === '') return 'item';
  if (!WISH_TYPES.includes(value as WishType)) {
    throw new HttpError(400, 'VALIDATION_ERROR', '心愿类型不正确');
  }
  return value as WishType;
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

function assertSafeEvidenceUrl(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.length > 2048) {
    throw new HttpError(400, 'INVALID_URL', '证明材料链接过长');
  }
  const safeUrl = sanitizeSafePublicHttpUrl(trimmed);
  if (!safeUrl) {
    throw new HttpError(400, 'INVALID_URL', '证明材料链接必须是有效的公网 http(s) 链接');
  }
  return safeUrl;
}

export type MutationActor = 'player' | 'referee';

export function assertRefereeMutation(verifierEnabled: boolean, actor: MutationActor = 'player'): void {
  if (verifierEnabled && actor === 'player') {
    throw new HttpError(403, 'VERIFIER_REQUIRED', '独立验证模式下请使用裁判接口执行该修改');
  }
}

function parseTaskSpecJson(value: string | null | undefined): TaskSpec {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as TaskSpec) : {};
  } catch {
    return {};
  }
}

function parseNumberArray(value: string | null | undefined): number[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is number => Number.isInteger(item) && item >= 0)
      : [];
  } catch {
    return [];
  }
}

export function sanitizeTaskSpec(input: TaskSpec | null | undefined): TaskSpec {
  const spec: TaskSpec = {};
  const source = input ?? {};
  const instruction = (source.instruction ?? '').trim();
  if (instruction) {
    if (instruction.length > 140) {
      throw new HttpError(400, 'VALIDATION_ERROR', '任务指令不能超过 140 字');
    }
    spec.instruction = instruction;
  }
  if (source.steps !== undefined) {
    const steps = source.steps
      .map((step) => step.trim())
      .filter((step) => step.length > 0)
      .slice(0, 5);
    if (steps.some((step) => step.length > 100)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '任务步骤不能超过 100 字');
    }
    if (steps.length > 5) throw new HttpError(400, 'VALIDATION_ERROR', '任务步骤最多 5 条');
    spec.steps = steps;
  }
  const doneCriteria = (source.doneCriteria ?? '').trim();
  if (doneCriteria) {
    if (doneCriteria.length > 240) {
      throw new HttpError(400, 'VALIDATION_ERROR', '完成标准不能超过 240 字');
    }
    spec.doneCriteria = doneCriteria;
  }
  if (source.estimateMinutes !== undefined) {
    const estimateMinutes = source.estimateMinutes;
    if (estimateMinutes !== null && (!Number.isInteger(estimateMinutes) || estimateMinutes <= 0 || estimateMinutes > 480)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '预计耗时需为 1–480 分钟');
    }
    spec.estimateMinutes = estimateMinutes;
  }
  const proofHint = (source.proofHint ?? '').trim();
  if (proofHint) spec.proofHint = proofHint.slice(0, 200);
  if (source.contextTag !== undefined) {
    if (!TASK_CONTEXT_TAGS.includes(source.contextTag)) {
      throw new HttpError(400, 'VALIDATION_ERROR', '任务场景不正确');
    }
    spec.contextTag = source.contextTag;
  }
  const sourceRef = (source.sourceRef ?? '').trim();
  if (sourceRef) spec.sourceRef = sourceRef.slice(0, 200);
  if (source.sourceUrl !== undefined) {
    spec.sourceUrl = sanitizeSafePublicHttpUrl(source.sourceUrl);
  }
  const blockedReason = (source.blockedReason ?? '').trim();
  if (blockedReason) spec.blockedReason = blockedReason.slice(0, 500);
  return spec;
}

function assertCheckinPolicy(value: string | null | undefined): ActionItem['checkinPolicy'] {
  if (value === undefined || value === null || value === '') return 'instant';
  if (!CHECKIN_POLICIES.includes(value as ActionItem['checkinPolicy'])) {
    throw new HttpError(400, 'VALIDATION_ERROR', '打卡策略不正确');
  }
  return value as ActionItem['checkinPolicy'];
}

function assertTaskOwnerType(value: string | null | undefined): TaskOwnerType {
  if (value === undefined || value === null || value === '') return 'human';
  if (!TASK_OWNER_TYPES.includes(value as TaskOwnerType)) {
    throw new HttpError(400, 'VALIDATION_ERROR', '任务归属不正确');
  }
  return value as TaskOwnerType;
}

function assertTaskReadiness(value: string | null | undefined): TaskReadiness {
  if (value === undefined || value === null || value === '') return 'actionable';
  if (!TASK_READINESS_TYPES.includes(value as TaskReadiness)) {
    throw new HttpError(400, 'VALIDATION_ERROR', '任务就绪状态不正确');
  }
  return value as TaskReadiness;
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
  const hasEvidencePhoto = Boolean(row.evidence_photo_sha256);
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
    reviewStatus: (row.review_status || 'idle') as ReviewStatus,
    submittedAt: row.submitted_at ?? null,
    submissionNote: row.submission_note ?? '',
    evidenceUrl: sanitizeSafePublicHttpUrl(row.evidence_url ?? ''),
    hasEvidencePhoto,
    evidencePhotoUrl: hasEvidencePhoto
      ? `/api/milestones/${encodeURIComponent(row.id)}/photo`
      : null,
    reviewNote: row.review_note ?? '',
    sortOrder: row.sort_order,
    spec: sanitizeTaskSpec(parseTaskSpecJson(row.spec_json)),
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

function mapAction(row: ActionRow, todayCheckinIds: string[], today: string): ActionItem {
  return {
    id: row.id,
    goalId: row.goal_id,
    title: row.title,
    rewardAmount: row.reward_amount,
    bucketId: row.bucket_id,
    maxPerDay: row.max_per_day,
    checkinPolicy: (row.checkin_policy || 'instant') as ActionItem['checkinPolicy'],
    spec: sanitizeTaskSpec(parseTaskSpecJson(row.spec_json)),
    completedStepIndexes:
      row.step_progress_date === today ? parseNumberArray(row.step_progress_json) : [],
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
  const hasPhoto = Boolean(row.photo_sha256);
  return {
    id: row.id,
    goalId: row.goal_id,
    logDate: row.log_date,
    weightKg: row.weight_kg,
    note: row.note,
    hasPhoto,
    photoUrl: hasPhoto ? `/api/weight-logs/${encodeURIComponent(row.id)}/photo` : null,
    verificationStatus: (row.verification_status || 'verified') as WeightVerificationStatus,
    reviewNote: row.review_note ?? '',
    verifiedAt: row.verified_at ?? null,
    createdAt: row.created_at,
  };
}

function mapWish(row: WishRow): WishItem {
  return {
    id: row.id,
    title: row.title,
    wishType: (row.wish_type || 'item') as WishType,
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
    reflectionRating: (row.reflection_rating ?? null) as ReflectionRating | null,
    reflectionNote: row.reflection_note ?? '',
    reflectedAt: row.reflected_at ?? null,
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

function mapFocusTask(row: FocusTaskRow): FocusTask {
  const hasEvidencePhoto = Boolean(row.evidence_photo_sha256);
  return {
    id: row.id,
    externalId: row.external_id,
    projectExternalId: row.project_external_id,
    projectTitle: row.project_title,
    title: row.title,
    priorityScore: row.priority_score,
    isUrgent: Boolean(row.is_urgent),
    dueAt: row.due_at,
    baseRewardAmount: row.base_reward_amount,
    starterBonusAmount: row.starter_bonus_amount,
    rewardShards: row.reward_shards,
    bucketId: row.bucket_id,
    source: row.source,
    reason: row.reason,
    ownerType: (row.owner_type || 'human') as TaskOwnerType,
    readiness: (row.readiness || 'actionable') as TaskReadiness,
    spec: sanitizeTaskSpec(parseTaskSpecJson(row.spec_json)),
    completedStepIndexes: parseNumberArray(row.step_progress_json),
    snoozedUntil: row.snoozed_until ?? null,
    snoozeCount: row.snooze_count,
    status: row.status as FocusTask['status'],
    dismissedAt: row.dismissed_at ?? null,
    dismissReason: row.dismiss_reason ?? '',
    submittedAt: row.submitted_at,
    submissionNote: row.submission_note,
    evidenceUrl: sanitizeSafePublicHttpUrl(row.evidence_url ?? ''),
    hasEvidencePhoto,
    evidencePhotoUrl: hasEvidencePhoto
      ? `/api/focus-tasks/${encodeURIComponent(row.id)}/photo`
      : null,
    reviewNote: row.review_note,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
  };
}

function mapRadarProject(row: RadarProjectRow): RadarProject {
  return {
    id: row.id,
    externalId: row.external_id,
    title: row.title,
    category: row.category as RadarCategory,
    status: row.status as RadarStatus,
    heartbeatDays: row.heartbeat_days,
    daysSinceActivity: row.days_since_activity,
    health: row.health as RadarHealth,
    lastActivityAt: row.last_activity_at,
    summary: row.summary,
    nextAction: row.next_action,
    sourceUrl: row.source_url,
    agentTaskCount: row.agent_task_count,
    humanTaskCount: row.human_task_count,
    needsClarificationCount: row.needs_clarification_count,
    playerDismissed: Boolean(row.player_dismissed),
    dismissedAt: row.dismissed_at ?? null,
    dismissReason: row.dismiss_reason ?? '',
    updatedAt: row.updated_at,
  };
}

function mapEscrowReward(row: EscrowRewardRow): EscrowReward {
  return {
    id: row.id,
    sourceType: row.source_type as EscrowReward['sourceType'],
    refId: row.ref_id,
    summary: row.summary,
    amount: row.amount,
    bucketId: row.bucket_id,
    releaseAt: row.release_at,
    releasedAt: row.released_at,
    createdAt: row.created_at,
  };
}

function mapUntrackedSpend(row: UntrackedSpendRow): UntrackedSpendRecord {
  return {
    id: row.id,
    externalId: row.external_id ?? null,
    amount: row.amount,
    summary: row.summary,
    occurredDate: row.occurred_date,
    freezeUntil: row.freeze_until,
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

function requireWeightLogRow(db: Db, weightLogId: string): WeightLogRow {
  const row = db.prepare('SELECT * FROM weight_logs WHERE id = ?').get(weightLogId) as WeightLogRow | undefined;
  if (!row) throw new HttpError(404, 'WEIGHT_LOG_NOT_FOUND', '体重记录不存在');
  return row;
}

function requireFocusTaskRow(db: Db, focusTaskId: string): FocusTaskRow {
  const row = db.prepare('SELECT * FROM focus_tasks WHERE id = ?').get(focusTaskId) as FocusTaskRow | undefined;
  if (!row) throw new HttpError(404, 'FOCUS_TASK_NOT_FOUND', '重点任务不存在');
  return row;
}

function requireRadarProjectRow(db: Db, radarProjectId: string): RadarProjectRow {
  const row = db.prepare('SELECT * FROM radar_projects WHERE id = ?').get(radarProjectId) as
    | RadarProjectRow
    | undefined;
  if (!row) throw new HttpError(404, 'RADAR_PROJECT_NOT_FOUND', '雷达项目不存在');
  return row;
}

function requireEscrowRow(db: Db, escrowId: string): EscrowRewardRow {
  const row = db.prepare('SELECT * FROM escrow_rewards WHERE id = ?').get(escrowId) as EscrowRewardRow | undefined;
  if (!row) throw new HttpError(404, 'ESCROW_NOT_FOUND', '托管奖励不存在');
  return row;
}

function requireUntrackedSpendRow(db: Db, spendId: string): UntrackedSpendRow {
  const row = db.prepare('SELECT * FROM untracked_spends WHERE id = ?').get(spendId) as UntrackedSpendRow | undefined;
  if (!row) throw new HttpError(404, 'UNTRACKED_SPEND_NOT_FOUND', '未入账记录不存在');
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

function parseSettingInteger(value: string | null | undefined, allowZero: boolean): number | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  if (!allowZero && parsed === 0) return null;
  return parsed;
}

export function getMonthlyBaseBudgetCap(db: Db): number {
  const fromSetting = parseSettingInteger(getSetting(db, MONTHLY_BASE_BUDGET_CAP_SETTING), false);
  if (fromSetting !== null) return fromSetting;
  const fromEnv = parseSettingInteger(process.env.MONTHLY_BASE_BUDGET_CAP, false);
  if (fromEnv !== null) return fromEnv;
  return DEFAULT_MONTHLY_BASE_BUDGET_CAP;
}

function ledgerMonthKey(createdAt: string): string {
  const parsed = new Date(createdAt);
  if (Number.isNaN(parsed.getTime())) return '';
  return todayInShanghai(parsed).slice(0, 7);
}

function sumMonthlyLedger(db: Db, monthKey: string, types: readonly string[]): number {
  const placeholders = types.map(() => '?').join(', ');
  const rows = db
    .prepare(`SELECT amount_delta, created_at FROM ledger WHERE type IN (${placeholders})`)
    .all(...types) as Array<{ amount_delta: number; created_at: string }>;
  let total = 0;
  for (const row of rows) {
    if (ledgerMonthKey(row.created_at) === monthKey) total += row.amount_delta;
  }
  return total;
}

function getMonthlyBaseEarned(db: Db, monthKey: string): number {
  return Math.max(
    0,
    sumMonthlyLedger(db, monthKey, ['checkin', 'checkin_undo', 'milestone', 'weekly_bonus', 'focus_task']),
  );
}

function getMonthlyRevenueEarned(db: Db, monthKey: string): number {
  return Math.max(0, sumMonthlyLedger(db, monthKey, ['revenue', 'revenue_refund']));
}

export interface CreditBaseRewardInput {
  amount: number;
  bucketId: string;
  type: 'checkin' | 'milestone' | 'weekly_bonus' | 'focus_task';
  refId: string;
  summary: string;
  shards?: number;
  createdAt?: string;
}

export interface CreditBaseRewardResult {
  cashPortion: number;
  overflow: number;
  shardsAwarded: number;
}

export function creditBaseReward(
  db: Db,
  input: CreditBaseRewardInput,
  nowInput: Date | string = new Date(),
): CreditBaseRewardResult {
  const now = toDate(nowInput);
  const amount = Math.max(0, Math.round(input.amount));
  const shards = Math.max(0, Math.round(input.shards ?? 0));
  const createdAt = input.createdAt ?? now.toISOString();
  const monthKey = todayInShanghai(now).slice(0, 7);
  const cap = getMonthlyBaseBudgetCap(db);
  const monthlyEarned = getMonthlyBaseEarned(db, monthKey);
  const remaining = Math.max(0, cap - monthlyEarned);
  const cashPortion = Math.max(0, Math.min(amount, remaining));
  const overflow = amount - cashPortion;

  if (cashPortion > 0) {
    db.prepare('UPDATE buckets SET balance = balance + ? WHERE id = ?').run(cashPortion, input.bucketId);
  }
  if (cashPortion > 0 || shards > 0) {
    insertLedger(db, {
      type: input.type,
      amountDelta: cashPortion,
      shardsDelta: shards,
      bucketId: input.bucketId,
      refId: input.refId,
      summary: input.summary,
      createdAt,
    });
  }

  let shardsAwarded = 0;
  if (overflow > 0) {
    const currentCredit = parseSettingInteger(getSetting(db, OVERFLOW_CREDIT_SETTING), true) ?? 0;
    const totalCredit = currentCredit + overflow;
    const earnedShards = Math.floor(totalCredit / OVERFLOW_SHARD_STEP);
    const remainder = totalCredit % OVERFLOW_SHARD_STEP;
    setSetting(db, OVERFLOW_CREDIT_SETTING, String(remainder));
    if (earnedShards > 0) {
      insertLedger(db, {
        type: 'overflow_shard',
        amountDelta: 0,
        shardsDelta: earnedShards,
        bucketId: input.bucketId,
        refId: input.refId,
        summary: `效率超额转化碎片 +${earnedShards}`,
        createdAt,
      });
      shardsAwarded = earnedShards;
    }
  }

  return { cashPortion, overflow, shardsAwarded };
}

function awardMilestoneRewards(db: Db, milestone: MilestoneRow, now: Date): void {
  creditBaseReward(
    db,
    {
      amount: milestone.reward_amount,
      bucketId: milestone.reward_bucket_id,
      type: 'milestone',
      refId: milestone.id,
      summary: `达成里程碑：${milestone.title}`,
      shards: milestone.reward_shards,
    },
    now,
  );
}

function insertEscrowRow(
  db: Db,
  input: {
    sourceType: 'milestone' | 'focus_task';
    refId: string;
    summary: string;
    amount: number;
    bucketId: string;
    releaseAt: string;
    createdAt: string;
  },
): EscrowRewardRow {
  const id = randomUUID();
  db.prepare(
    'INSERT INTO escrow_rewards (id, source_type, ref_id, summary, amount, bucket_id, release_at, released_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)',
  ).run(
    id,
    input.sourceType,
    input.refId,
    input.summary,
    input.amount,
    input.bucketId,
    input.releaseAt,
    input.createdAt,
  );
  return requireEscrowRow(db, id);
}

function releaseMatureEscrowInternal(
  db: Db,
  now: Date,
): { releasedCount: number; releasedAmount: number } {
  const nowIso = now.toISOString();
  const rows = db
    .prepare(
      'SELECT * FROM escrow_rewards WHERE released_at IS NULL AND release_at <= ? ORDER BY release_at ASC, created_at ASC, rowid ASC',
    )
    .all(nowIso) as EscrowRewardRow[];
  let releasedAmount = 0;
  for (const row of rows) {
    db.prepare('UPDATE escrow_rewards SET released_at = ? WHERE id = ? AND released_at IS NULL').run(
      nowIso,
      row.id,
    );
    if (row.amount > 0) {
      db.prepare('UPDATE buckets SET balance = balance + ? WHERE id = ?').run(row.amount, row.bucket_id);
    }
    insertLedger(db, {
      type: 'escrow_release',
      amountDelta: row.amount,
      shardsDelta: 0,
      bucketId: row.bucket_id,
      refId: row.id,
      summary: `托管解冻：${row.summary}`,
      createdAt: nowIso,
    });
    releasedAmount += row.amount;
  }
  return { releasedCount: rows.length, releasedAmount };
}

export function releaseMatureEscrow(
  db: Db,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { releasedCount: number; releasedAmount: number; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const released = releaseMatureEscrowInternal(db, now);
    return {
      ...released,
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

interface VerificationAuditInput {
  targetType: string;
  targetId: string;
  action: string;
  evidenceType?: string;
  evidenceSummary?: string;
  evidenceHash?: string;
  verifiedBy?: string;
  note?: string;
}

function insertVerificationAudit(db: Db, input: VerificationAuditInput, now: Date): void {
  db.prepare(
    'INSERT INTO verification_audits (id, target_type, target_id, action, evidence_type, evidence_summary, evidence_hash, verified_by, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    randomUUID(),
    input.targetType,
    input.targetId,
    input.action,
    input.evidenceType ?? '',
    input.evidenceSummary ?? '',
    input.evidenceHash ?? '',
    input.verifiedBy ?? '',
    input.note ?? '',
    now.toISOString(),
  );
}

interface ValidatedPhoto {
  buffer: Buffer;
  sha256: string;
  ext: string;
  mime: string;
}

const memoryPhotoStore = new Map<string, { buffer: Buffer; mime: string }>();

function isValidPngStructure(buffer: Buffer): boolean {
  if (buffer.length < 33) return false;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i += 1) {
    if (buffer[i] !== sig[i]) return false;
  }
  let offset = 8;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return false;
    const nextOffset = offset + 12 + length;
    if (nextOffset > buffer.length) return false;
    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) return false;
      const width = buffer.readUInt32BE(offset + 8);
      const height = buffer.readUInt32BE(offset + 12);
      if (width < 1 || width > 16384 || height < 1 || height > 16384) return false;
      sawIhdr = true;
    } else if (type === 'IDAT') {
      sawIdat = true;
    } else if (type === 'IEND') {
      if (length !== 0) return false;
      sawIend = true;
      offset = nextOffset;
      break;
    }
    offset = nextOffset;
  }
  return sawIhdr && sawIdat && sawIend && offset === buffer.length;
}

function isValidJpegStructure(buffer: Buffer): boolean {
  if (buffer.length < 16) return false;
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) return false;
  if (buffer[buffer.length - 2] !== 0xff || buffer[buffer.length - 1] !== 0xd9) return false;

  const sofMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  let offset = 2;
  let sawSof = false;
  let sawSos = false;
  while (offset + 1 < buffer.length - 2) {
    if (buffer[offset] !== 0xff) return false;
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) return false;
    const marker = buffer[offset];
    offset += 1;
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buffer.length) return false;
    const segLen = buffer.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buffer.length) return false;
    if (sofMarkers.has(marker)) {
      if (segLen < 8) return false;
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      if (width < 1 || width > 16384 || height < 1 || height > 16384) return false;
      sawSof = true;
    } else if (marker === 0xda) {
      sawSos = true;
      break;
    }
    offset += segLen;
  }
  return sawSof && sawSos;
}

function isValidWebpStructure(buffer: Buffer): boolean {
  if (buffer.length < 24) return false;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') {
    return false;
  }
  const riffSize = buffer.readUInt32LE(4);
  if (riffSize + 8 !== buffer.length) return false;
  const chunkType = buffer.toString('ascii', 12, 16);
  const chunkSize = buffer.readUInt32LE(16);
  if (20 + chunkSize > buffer.length) return false;
  if (chunkType === 'VP8 ') {
    if (chunkSize < 10) return false;
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return false;
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    return width >= 1 && height >= 1;
  }
  if (chunkType === 'VP8L') {
    if (chunkSize < 5 || buffer[20] !== 0x2f) return false;
    const bits = buffer.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return width >= 1 && width <= 16384 && height >= 1 && height <= 16384;
  }
  if (chunkType === 'VP8X') {
    if (chunkSize < 10) return false;
    const width = (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)) + 1;
    const height = (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)) + 1;
    return width >= 1 && width <= 16384 && height >= 1 && height <= 16384;
  }
  return false;
}

function parseAndValidatePhotoBase64(raw: string): ValidatedPhoto {
  let payload = raw.trim();
  const dataUrlMatch = /^data:image\/[a-zA-Z0-9.+-]+;base64,/i.exec(payload);
  if (dataUrlMatch) payload = payload.slice(dataUrlMatch[0].length);
  payload = payload.replace(/\s+/g, '');
  if (!payload) throw new HttpError(400, 'INVALID_PHOTO', '图片数据为空');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload) || payload.length % 4 === 1) {
    throw new HttpError(400, 'INVALID_PHOTO', '图片必须是合法的 Base64 数据');
  }
  const buffer = Buffer.from(payload, 'base64');
  if (buffer.length === 0) throw new HttpError(400, 'INVALID_PHOTO', '图片数据为空');
  if (buffer.length > MAX_PHOTO_BYTES) {
    throw new HttpError(400, 'PHOTO_TOO_LARGE', '图片不能超过 6MB');
  }

  let ext: string;
  let mime: string;
  if (isValidJpegStructure(buffer)) {
    ext = 'jpg';
    mime = 'image/jpeg';
  } else if (isValidPngStructure(buffer)) {
    ext = 'png';
    mime = 'image/png';
  } else if (isValidWebpStructure(buffer)) {
    ext = 'webp';
    mime = 'image/webp';
  } else {
    throw new HttpError(400, 'INVALID_PHOTO', '仅支持结构完整的真实 JPEG/PNG/WebP 图片');
  }

  const sha256 = createHash('sha256').update(buffer).digest('hex');
  return { buffer, sha256, ext, mime };
}

function deriveUploadsDir(db: Db): string | null {
  const dbName = (db as unknown as { name?: string }).name;
  if (!dbName || dbName === ':memory:' || dbName.startsWith('file::memory:')) return null;
  return path.join(path.dirname(path.resolve(dbName)), 'uploads');
}

function persistPhoto(db: Db, photo: ValidatedPhoto): string | null {
  const uploadsDir = deriveUploadsDir(db);
  if (!uploadsDir) {
    memoryPhotoStore.set(photo.sha256, { buffer: photo.buffer, mime: photo.mime });
    return null;
  }
  fs.mkdirSync(uploadsDir, { recursive: true });
  const filePath = path.join(uploadsDir, `${photo.sha256}.${photo.ext}`);
  fs.writeFileSync(filePath, photo.buffer);
  return filePath;
}

function persistEvidencePhoto(db: Db, photo: ValidatedPhoto, evidenceType: string): string | null {
  const uploadsDir = deriveUploadsDir(db);
  if (!uploadsDir) {
    memoryPhotoStore.set(photo.sha256, { buffer: photo.buffer, mime: photo.mime });
    return null;
  }
  fs.mkdirSync(uploadsDir, { recursive: true });
  const fileName = `evidence-${evidenceType}-${randomUUID()}.${photo.ext}`;
  const filePath = path.join(uploadsDir, fileName);
  fs.writeFileSync(filePath, photo.buffer);
  return filePath;
}

function readStoredPhoto(
  db: Db,
  photoPath: string | null,
  photoSha256: string | null,
  photoMime: string | null,
): WeightPhotoResult | null {
  if (!photoSha256) return null;
  if (photoPath) {
    const uploadsDir = deriveUploadsDir(db);
    if (!uploadsDir) return null;
    try {
      const resolvedUploadsDir = fs.realpathSync(uploadsDir);
      const resolvedPhotoPath = fs.realpathSync(path.resolve(photoPath));
      const relativePath = path.relative(resolvedUploadsDir, resolvedPhotoPath);
      if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) return null;
      if (!fs.statSync(resolvedPhotoPath).isFile()) return null;
      return {
        buffer: fs.readFileSync(resolvedPhotoPath),
        mime: photoMime ?? 'application/octet-stream',
      };
    } catch {
      // Fall back to the in-memory store if the file is unavailable.
    }
  }
  const cached = memoryPhotoStore.get(photoSha256);
  if (!cached) return null;
  return { buffer: cached.buffer, mime: photoMime ?? cached.mime };
}

export interface WeightPhotoResult {
  buffer: Buffer;
  mime: string;
}

export function getWeightPhoto(db: Db, weightLogId: string): WeightPhotoResult | null {
  const row = db.prepare('SELECT * FROM weight_logs WHERE id = ?').get(weightLogId) as WeightLogRow | undefined;
  if (!row) return null;
  return readStoredPhoto(db, row.photo_path, row.photo_sha256, row.photo_mime);
}

export function getEvidencePhoto(
  db: Db,
  targetType: 'focus_task' | 'milestone',
  targetId: string,
): WeightPhotoResult | null {
  if (targetType === 'focus_task') {
    const row = db.prepare('SELECT * FROM focus_tasks WHERE id = ?').get(targetId) as FocusTaskRow | undefined;
    if (!row) return null;
    return readStoredPhoto(db, row.evidence_photo_path, row.evidence_photo_sha256, row.evidence_photo_mime);
  }
  const row = db.prepare('SELECT * FROM milestones WHERE id = ?').get(targetId) as MilestoneRow | undefined;
  if (!row) return null;
  return readStoredPhoto(db, row.evidence_photo_path, row.evidence_photo_sha256, row.evidence_photo_mime);
}

function unlinkUploadFileSafely(db: Db, filePath: string | null | undefined): void {
  if (!filePath) return;
  const uploadsDir = deriveUploadsDir(db);
  if (!uploadsDir) return;
  try {
    const resolvedUploadsDir = fs.realpathSync(uploadsDir);
    const resolvedFilePath = fs.realpathSync(path.resolve(filePath));
    const relativePath = path.relative(resolvedUploadsDir, resolvedFilePath);
    if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) return;
    fs.unlinkSync(resolvedFilePath);
  } catch {
    // Ignore missing or already-removed files.
  }
}

function isPhotoPathStillReferenced(db: Db, filePath: string): boolean {
  return Boolean(
    db.prepare('SELECT id FROM focus_tasks WHERE evidence_photo_path = ? LIMIT 1').get(filePath) ||
      db.prepare('SELECT id FROM milestones WHERE evidence_photo_path = ? LIMIT 1').get(filePath) ||
      db.prepare('SELECT id FROM weight_logs WHERE photo_path = ? LIMIT 1').get(filePath),
  );
}

function assertPhotoHashUnused(
  db: Db,
  sha256: string,
  options: {
    excludeFocusTaskId?: string | null;
    excludeMilestoneId?: string | null;
    excludeWeightLogId?: string | null;
    errorMessage?: string;
  } = {},
): void {
  const focusTaskId = options.excludeFocusTaskId ?? null;
  const milestoneId = options.excludeMilestoneId ?? null;
  const weightLogId = options.excludeWeightLogId ?? null;
  const duplicate =
    db
      .prepare('SELECT id FROM focus_tasks WHERE evidence_photo_sha256 = ? AND (? IS NULL OR id != ?)')
      .get(sha256, focusTaskId, focusTaskId) ||
    db
      .prepare('SELECT id FROM milestones WHERE evidence_photo_sha256 = ? AND (? IS NULL OR id != ?)')
      .get(sha256, milestoneId, milestoneId) ||
    db
      .prepare('SELECT id FROM weight_logs WHERE photo_sha256 = ? AND (? IS NULL OR id != ?)')
      .get(sha256, weightLogId, weightLogId);
  if (duplicate) {
    throw new HttpError(
      409,
      'DUPLICATE_PHOTO',
      options.errorMessage ?? '这张图片已在其他记录中使用过，请提交本次新的真实照片或截图',
    );
  }
}

function nextDistinctTimestamp(now: Date, ...previousIsos: Array<string | null | undefined>): string {
  let targetMs = now.getTime();
  for (const prev of previousIsos) {
    if (!prev) continue;
    const prevMs = Date.parse(prev);
    if (Number.isFinite(prevMs) && prevMs >= targetMs) {
      targetMs = prevMs + 1;
    }
  }
  return new Date(targetMs).toISOString();
}

function syncGoalCurrentWeight(db: Db, goalId: string): void {
  const latest = db
    .prepare(
      "SELECT weight_kg FROM weight_logs WHERE goal_id = ? AND verification_status = 'verified' ORDER BY log_date DESC, created_at DESC, rowid DESC LIMIT 1",
    )
    .get(goalId) as { weight_kg: number } | undefined;
  if (latest) {
    db.prepare('UPDATE goals SET current_weight = ? WHERE id = ?').run(latest.weight_kg, goalId);
  }
}

function unlockWeightMilestones(db: Db, goalId: string, requiredDays: number, now: Date): Milestone[] {
  const verifiedLogs = db
    .prepare(
      "SELECT * FROM weight_logs WHERE goal_id = ? AND verification_status = 'verified' ORDER BY log_date DESC, created_at DESC",
    )
    .all(goalId) as WeightLogRow[];
  const normalizedLogsDesc = verifiedLogs.map((log) => ({
    logDate: log.log_date,
    weightKg: log.weight_kg,
  }));
  const required = Math.max(1, requiredDays);
  const candidates = db
    .prepare(
      'SELECT * FROM milestones WHERE goal_id = ? AND completed = 0 AND target_value IS NOT NULL ORDER BY target_value DESC, sort_order ASC, rowid ASC',
    )
    .all(goalId) as MilestoneRow[];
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
  return unlockedMilestones;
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

  creditBaseReward(
    db,
    {
      amount: WEEKLY_BONUS_AMOUNT,
      bucketId: defaultBucket.id,
      type: 'weekly_bonus',
      refId: weekKey,
      summary: `周全勤奖金（${weekKey}）`,
    },
    now,
  );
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

  const logsDesc = weightLogs
    .filter((log) => log.verificationStatus === 'verified')
    .sort((a, b) => (a.logDate < b.logDate ? 1 : a.logDate > b.logDate ? -1 : 0));
  const consecutiveQualifyingDays = countConsecutiveQualifyingDays(logsDesc, nextMilestone.targetValue);

  return {
    nextMilestoneId: nextMilestone.id,
    nextMilestoneTitle: nextMilestone.title,
    nextTargetWeight: nextMilestone.targetValue,
    consecutiveQualifyingDays,
    requiredDays,
  };
}

function computeMonthlyBudget(db: Db, now: Date): MonthlyBudgetStatus {
  const monthKey = todayInShanghai(now).slice(0, 7);
  return {
    monthKey,
    baseBudgetCap: getMonthlyBaseBudgetCap(db),
    baseEarned: getMonthlyBaseEarned(db, monthKey),
    revenueEarned: getMonthlyRevenueEarned(db, monthKey),
    overflowCredit: parseSettingInteger(getSetting(db, OVERFLOW_CREDIT_SETTING), true) ?? 0,
    overflowShardStep: OVERFLOW_SHARD_STEP,
  };
}

function getActiveRedemptionFreeze(db: Db, now: Date): string | null {
  const raw = getSetting(db, REDEMPTION_FREEZE_SETTING);
  if (!raw) return null;
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed) || now.getTime() >= parsed) return null;
  return new Date(parsed).toISOString();
}

function computeStreakProgress(
  dateSet: Set<string>,
  today: string,
): { currentStreakDays: number; restDaysUsedThisMonth: number } {
  if (dateSet.size === 0) return { currentStreakDays: 0, restDaysUsedThisMonth: 0 };
  let earliest: string | null = null;
  for (const date of dateSet) {
    if (!earliest || date < earliest) earliest = date;
  }
  if (!earliest || earliest > today) {
    return { currentStreakDays: 0, restDaysUsedThisMonth: 0 };
  }

  const restDaysByMonth = new Map<string, number>();
  const canUseRestDay = (date: string): boolean => {
    const monthKey = date.slice(0, 7);
    return (restDaysByMonth.get(monthKey) ?? 0) < AUTO_REST_DAYS_PER_MONTH;
  };
  const consumeRestDay = (date: string): void => {
    const monthKey = date.slice(0, 7);
    restDaysByMonth.set(monthKey, (restDaysByMonth.get(monthKey) ?? 0) + 1);
  };

  let currentStreakDays = 0;
  let cursor = earliest;
  while (cursor <= today) {
    if (dateSet.has(cursor)) {
      currentStreakDays += 1;
    } else if (cursor !== today) {
      const next = addDays(cursor, 1);
      const nextIsActive = dateSet.has(next);
      const nextIsTodayStillOpen = next === today && !nextIsActive;
      if (
        currentStreakDays > 0 &&
        (nextIsActive || nextIsTodayStillOpen) &&
        canUseRestDay(cursor)
      ) {
        consumeRestDay(cursor);
      } else {
        currentStreakDays = 0;
      }
    }
    cursor = addDays(cursor, 1);
  }

  return {
    currentStreakDays,
    restDaysUsedThisMonth: restDaysByMonth.get(today.slice(0, 7)) ?? 0,
  };
}

function computeRealOutcomes(db: Db, today: string): RealOutcomesStats {
  const monthKey = today.slice(0, 7);
  const revenueRows = db
    .prepare('SELECT event_kind, net_revenue, created_at FROM revenue_events')
    .all() as Array<{ event_kind: string; net_revenue: number; created_at: string }>;
  let grossRevenue = 0;
  for (const row of revenueRows) {
    if (ledgerMonthKey(row.created_at) !== monthKey) continue;
    grossRevenue += row.event_kind === 'refund' ? -row.net_revenue : row.net_revenue;
  }

  let monthlyDeliveries = 0;
  const milestoneRows = db
    .prepare("SELECT completed_at FROM milestones WHERE completed = 1 AND completed_at IS NOT NULL")
    .all() as Array<{ completed_at: string }>;
  for (const row of milestoneRows) {
    const parsed = Date.parse(row.completed_at);
    if (!Number.isNaN(parsed) && todayInShanghai(new Date(parsed)).slice(0, 7) === monthKey) {
      monthlyDeliveries += 1;
    }
  }
  const focusTaskRows = db
    .prepare("SELECT completed_at FROM focus_tasks WHERE status = 'completed' AND completed_at IS NOT NULL")
    .all() as Array<{ completed_at: string }>;
  for (const row of focusTaskRows) {
    const parsed = Date.parse(row.completed_at);
    if (!Number.isNaN(parsed) && todayInShanghai(new Date(parsed)).slice(0, 7) === monthKey) {
      monthlyDeliveries += 1;
    }
  }

  let weightDeltaKg: number | null = null;
  const weightGoal = db
    .prepare(
      "SELECT * FROM goals WHERE category = 'weight' AND status = 'active' ORDER BY sort_order ASC, created_at ASC, rowid ASC LIMIT 1",
    )
    .get() as GoalRow | undefined;
  if (weightGoal && weightGoal.start_weight !== null && weightGoal.start_weight !== undefined) {
    const latestWeight = db
      .prepare(
        "SELECT weight_kg FROM weight_logs WHERE goal_id = ? AND verification_status = 'verified' ORDER BY log_date DESC, created_at DESC, rowid DESC LIMIT 1",
      )
      .get(weightGoal.id) as { weight_kg: number } | undefined;
    if (latestWeight) {
      const rawDelta = latestWeight.weight_kg - weightGoal.start_weight;
      const delta = (Math.sign(rawDelta) * Math.round(Math.abs(rawDelta) * 10)) / 10;
      weightDeltaKg = Object.is(delta, -0) ? 0 : delta;
    }
  }

  return {
    monthlyGrossRevenue: Math.max(0, grossRevenue),
    monthlyDeliveries,
    weightDeltaKg,
  };
}

function computeLatestActivityDate(db: Db): string | null {
  let latest: string | null = null;
  const consider = (date: string | null | undefined): void => {
    if (!date) return;
    if (!latest || date > latest) latest = date;
  };

  const checkinRow = db.prepare('SELECT MAX(checkin_date) AS latest FROM checkins').get() as {
    latest: string | null;
  };
  consider(checkinRow.latest);

  const weightRow = db
    .prepare(
      "SELECT log_date FROM weight_logs WHERE verification_status = 'verified' ORDER BY log_date DESC, created_at DESC, rowid DESC LIMIT 1",
    )
    .get() as { log_date: string } | undefined;
  consider(weightRow?.log_date);

  const milestoneRows = db
    .prepare("SELECT completed_at FROM milestones WHERE completed = 1 AND completed_at IS NOT NULL")
    .all() as Array<{ completed_at: string }>;
  for (const row of milestoneRows) {
    const parsed = Date.parse(row.completed_at);
    if (!Number.isNaN(parsed)) consider(todayInShanghai(new Date(parsed)));
  }

  return latest;
}

function pickSuggestedActionTitle(db: Db): string | null {
  const focusTask = db
    .prepare(
      "SELECT title FROM focus_tasks WHERE status = 'active' ORDER BY priority_score DESC, is_urgent DESC, updated_at DESC, rowid DESC LIMIT 1",
    )
    .get() as { title: string } | undefined;
  if (focusTask) return focusTask.title;
  const action = db
    .prepare(
      'SELECT title FROM actions WHERE archived = 0 ORDER BY reward_amount ASC, sort_order ASC, created_at ASC, rowid ASC LIMIT 1',
    )
    .get() as { title: string } | undefined;
  return action?.title ?? null;
}

function computeRecovery(db: Db, today: string, restDaysUsedThisMonth: number): RecoveryStatus {
  const latest = computeLatestActivityDate(db);
  const hasAnyActivity = latest !== null;
  const daysSinceLastActivity = latest ? Math.max(0, daysBetween(latest, today)) : 0;
  return {
    daysSinceLastActivity,
    needsRecovery: hasAnyActivity && daysSinceLastActivity >= RECOVERY_IDLE_DAYS,
    restDaysUsedThisMonth,
    restDaysMaxPerMonth: AUTO_REST_DAYS_PER_MONTH,
    suggestedActionTitle: pickSuggestedActionTitle(db),
  };
}

function computeSyncHealth(db: Db, now: Date): SyncHealthStatus {
  const lastSyncAt = getSetting(db, LAST_SYNC_AT_SETTING);
  if (!lastSyncAt) {
    return { lastSyncAt: null, lastSyncSource: null, stale: false };
  }
  const lastSyncSourceRaw = getSetting(db, LAST_SYNC_SOURCE_SETTING);
  const lastSyncSource = lastSyncSourceRaw && lastSyncSourceRaw.trim() ? lastSyncSourceRaw : null;
  const parsed = Date.parse(lastSyncAt);
  const stale = Number.isNaN(parsed)
    ? true
    : now.getTime() - parsed > SYNC_STALE_HOURS * 3_600_000;
  return { lastSyncAt, lastSyncSource, stale };
}

function computeReflectionSummary(db: Db, today: string): ReflectionSummary {
  const rows = db
    .prepare('SELECT status, redeemed_at, reflection_rating FROM wishes')
    .all() as Array<{ status: string; redeemed_at: string | null; reflection_rating: string | null }>;
  let worthItCount = 0;
  let mehCount = 0;
  let regretCount = 0;
  let pendingReflectionCount = 0;
  for (const row of rows) {
    if (row.reflection_rating === 'worth_it') worthItCount += 1;
    else if (row.reflection_rating === 'meh') mehCount += 1;
    else if (row.reflection_rating === 'regret') regretCount += 1;
    if (row.status === 'redeemed' && row.reflection_rating === null && row.redeemed_at) {
      const parsed = Date.parse(row.redeemed_at);
      if (!Number.isNaN(parsed)) {
        const redeemedDate = todayInShanghai(new Date(parsed));
        if (daysBetween(redeemedDate, today) >= REFLECTION_PENDING_DAYS) {
          pendingReflectionCount += 1;
        }
      }
    }
  }
  const totalReflected = worthItCount + mehCount + regretCount;
  const worthItRatePct =
    totalReflected > 0 ? Math.round((worthItCount / totalReflected) * 100) : null;
  return {
    totalReflected,
    worthItCount,
    mehCount,
    regretCount,
    worthItRatePct,
    pendingReflectionCount,
  };
}

function computePendingReviewSummary(db: Db): GameStats['pendingReviewSummary'] {
  const focusTasks = (
    db.prepare("SELECT COUNT(*) AS count FROM focus_tasks WHERE status = 'pending_review'").get() as {
      count: number;
    }
  ).count;
  const milestones = (
    db.prepare("SELECT COUNT(*) AS count FROM milestones WHERE review_status = 'pending_review'").get() as {
      count: number;
    }
  ).count;
  const weightLogs = (
    db.prepare("SELECT COUNT(*) AS count FROM weight_logs WHERE verification_status = 'pending'").get() as {
      count: number;
    }
  ).count;
  return {
    focusTasks,
    milestones,
    weightLogs,
    total: focusTasks + milestones + weightLogs,
  };
}

function isDateInIsoWeek(value: string, start: string, end: string): boolean {
  const date = todayInShanghai(new Date(value));
  return !Number.isNaN(Date.parse(value)) && date >= start && date <= end;
}

function computeWeeklyRecap(
  db: Db,
  today: string,
  activeDays: number,
): WeeklyRecapStats {
  const { weekKey, start, end } = getIsoWeekBounds(today);
  const revenueRows = db
    .prepare('SELECT event_kind, net_revenue, created_at FROM revenue_events')
    .all() as Array<{ event_kind: string; net_revenue: number; created_at: string }>;
  let verifiedRevenue = 0;
  for (const row of revenueRows) {
    if (!isDateInIsoWeek(row.created_at, start, end)) continue;
    verifiedRevenue += row.event_kind === 'refund' ? -row.net_revenue : row.net_revenue;
  }

  let verifiedDeliveries = 0;
  const milestoneRows = db
    .prepare("SELECT completed_at FROM milestones WHERE completed = 1 AND completed_at IS NOT NULL")
    .all() as Array<{ completed_at: string }>;
  for (const row of milestoneRows) {
    if (isDateInIsoWeek(row.completed_at, start, end)) verifiedDeliveries += 1;
  }
  const focusTaskRows = db
    .prepare("SELECT completed_at FROM focus_tasks WHERE status = 'completed' AND completed_at IS NOT NULL")
    .all() as Array<{ completed_at: string }>;
  for (const row of focusTaskRows) {
    if (isDateInIsoWeek(row.completed_at, start, end)) verifiedDeliveries += 1;
  }

  const weightRows = db
    .prepare(
      "SELECT log_date, weight_kg FROM weight_logs WHERE verification_status = 'verified' ORDER BY log_date ASC, created_at ASC, rowid ASC",
    )
    .all() as Array<{ log_date: string; weight_kg: number }>;
  const inWeekWeights = weightRows.filter((row) => row.log_date >= start && row.log_date <= end);
  let weightDeltaKg: number | null = null;
  if (inWeekWeights.length > 0) {
    const priorWeights = weightRows.filter((row) => row.log_date < start);
    const baseline = priorWeights[priorWeights.length - 1] ?? inWeekWeights[0];
    const latest = inWeekWeights[inWeekWeights.length - 1];
    if (baseline && latest && baseline !== latest) {
      const rawDelta = latest.weight_kg - baseline.weight_kg;
      const delta = (Math.sign(rawDelta) * Math.round(Math.abs(rawDelta) * 10)) / 10;
      weightDeltaKg = Object.is(delta, -0) ? 0 : delta;
    }
  }

  const resistedRows = db
    .prepare("SELECT price, resisted_at FROM wishes WHERE status = 'resisted' AND resisted_at IS NOT NULL")
    .all() as Array<{ price: number; resisted_at: string }>;
  let resistedAmount = 0;
  let resistedCount = 0;
  for (const row of resistedRows) {
    if (!isDateInIsoWeek(row.resisted_at, start, end)) continue;
    resistedAmount += row.price;
    resistedCount += 1;
  }

  return {
    weekKey,
    verifiedRevenue,
    verifiedDeliveries,
    weightDeltaKg,
    resistedAmount,
    resistedCount,
    activeDays,
  };
}

function computeStats(db: Db, today: string, now: Date): GameStats {
  const totalBalanceRow = db.prepare('SELECT COALESCE(SUM(balance), 0) AS total FROM buckets').get() as {
    total: number;
  };
  const escrowRow = db
    .prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM escrow_rewards WHERE released_at IS NULL')
    .get() as { total: number };
  const shardsRow = db.prepare('SELECT COALESCE(SUM(shards_delta), 0) AS total FROM ledger').get() as {
    total: number;
  };
  const earnedRow = db
    .prepare(
      "SELECT COALESCE(SUM(amount_delta), 0) AS total FROM ledger WHERE type IN ('checkin', 'checkin_undo', 'milestone', 'weekly_bonus', 'focus_task', 'revenue', 'revenue_refund', 'escrow_release')",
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
  const { currentStreakDays, restDaysUsedThisMonth } = computeStreakProgress(dateSet, today);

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
    escrowBalance: escrowRow.total,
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
    monthlyBudget: computeMonthlyBudget(db, now),
    realOutcomes: computeRealOutcomes(db, today),
    recovery: computeRecovery(db, today, restDaysUsedThisMonth),
    syncHealth: computeSyncHealth(db, now),
    reflectionSummary: computeReflectionSummary(db, today),
    pendingReviewSummary: computePendingReviewSummary(db),
    weeklyRecap: computeWeeklyRecap(db, today, activeDaysRow.count),
    redemptionFreezeUntil: getActiveRedemptionFreeze(db, now),
    recentActivity,
  };
}

function buildBootstrap(
  db: Db,
  authRequired: boolean,
  now: Date,
  verifierEnabled = false,
): BootstrapResponse {
  const today = todayInShanghai(now);
  releaseMatureEscrowInternal(db, now);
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
  const focusTaskRows = db
    .prepare(
      "SELECT * FROM focus_tasks ORDER BY CASE status WHEN 'completed' THEN 1 WHEN 'archived' THEN 2 ELSE 0 END ASC, priority_score DESC, updated_at DESC, rowid DESC",
    )
    .all() as FocusTaskRow[];
  const radarProjectRows = db
    .prepare('SELECT * FROM radar_projects ORDER BY last_activity_at DESC, updated_at DESC, rowid DESC')
    .all() as RadarProjectRow[];
  const escrowRows = db
    .prepare('SELECT * FROM escrow_rewards WHERE released_at IS NULL ORDER BY release_at ASC, created_at ASC')
    .all() as EscrowRewardRow[];
  const untrackedSpendRows = db
    .prepare('SELECT * FROM untracked_spends ORDER BY occurred_date DESC, created_at DESC, rowid DESC')
    .all() as UntrackedSpendRow[];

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
  const actions: ActionItem[] = actionRows.map((row) =>
    mapAction(row, checkinIdsByAction.get(row.id) ?? [], today),
  );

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
    verifierEnabled,
    buckets: bucketRows.map(mapBucket),
    goals,
    actions,
    focusTasks: focusTaskRows.map(mapFocusTask),
    radarProjects: radarProjectRows.map(mapRadarProject),
    unreleasedEscrow: escrowRows.map(mapEscrowReward),
    untrackedSpends: untrackedSpendRows.map(mapUntrackedSpend),
    wishes: wishRows.map(mapWish),
    weightLogs: weightLogRows.map(mapWeightLog),
    recentCheckins: recentCheckinRows.map(mapCheckin),
    recentLedger: recentLedgerRows.map(mapLedger),
    stats: computeStats(db, today, now),
  };
}

export function getBootstrap(
  db: Db,
  authRequired: boolean,
  nowInput: Date | string = new Date(),
  verifierEnabled = false,
): BootstrapResponse {
  const now = toDate(nowInput);
  return db.transaction(() => buildBootstrap(db, authRequired, now, verifierEnabled))();
}

function loadActionItem(db: Db, actionId: string, now: Date): ActionItem {
  const row = requireActionRow(db, actionId);
  const today = todayInShanghai(now);
  const ids = (
    db
      .prepare('SELECT id FROM checkins WHERE action_id = ? AND checkin_date = ? ORDER BY created_at ASC, rowid ASC')
      .all(actionId, today) as Array<{ id: string }>
  ).map((item) => item.id);
  return mapAction(row, ids, todayInShanghai(now));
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
  verifierEnabled = false,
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
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function updateBucket(
  db: Db,
  bucketId: string,
  input: UpdateBucketInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  _actor: MutationActor = 'player',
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
    if (input.archived === true && existing.balance > 0) {
      throw new HttpError(409, 'BUCKET_HAS_BALANCE', '额度池还有余额，不能归档');
    }
    db.prepare('UPDATE buckets SET name = ?, icon = ?, color = ?, archived = ? WHERE id = ?').run(
      name,
      icon,
      color,
      archived,
      bucketId,
    );
    return {
      bucket: mapBucket(requireBucketRow(db, bucketId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export interface CreateActionInput {
  title: string;
  rewardAmount: number;
  bucketId: string;
  goalId?: string | null;
  maxPerDay?: number;
  checkinPolicy?: ActionItem['checkinPolicy'];
  spec?: TaskSpec;
  sortOrder?: number;
}

export interface UpdateActionInput {
  title?: string;
  rewardAmount?: number;
  bucketId?: string;
  goalId?: string | null;
  maxPerDay?: number;
  checkinPolicy?: ActionItem['checkinPolicy'];
  spec?: TaskSpec;
  archived?: boolean;
  sortOrder?: number;
}

export function createAction(
  db: Db,
  input: CreateActionInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  actor: MutationActor = 'player',
): { action: ActionItem; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  assertRefereeMutation(verifierEnabled, actor);
  const title = assertNonEmptyTitle(input.title, '行动名称');
  const rewardAmount = assertInteger(input.rewardAmount, '奖励金额', 0, 1_000_000);
  const maxPerDay = input.maxPerDay === undefined ? 1 : assertInteger(input.maxPerDay, '每日上限', 1, 100);
  if (verifierEnabled && actor === 'player' && rewardAmount > 30) {
    throw new HttpError(403, 'VERIFIER_REQUIRED', '独立验证模式下玩家创建的奖励金额上限为 30 元');
  }
  const checkinPolicy = assertCheckinPolicy(input.checkinPolicy);
  const spec = sanitizeTaskSpec(input.spec);
  const sortOrder =
    input.sortOrder === undefined
      ? undefined
      : assertInteger(input.sortOrder, '排序值', 0, 100_000);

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
      "INSERT INTO actions (id, goal_id, title, reward_amount, bucket_id, max_per_day, checkin_policy, spec_json, step_progress_date, step_progress_json, archived, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '[]', 0, ?, ?)",
    ).run(
      id,
      goalId,
      title,
      rewardAmount,
      input.bucketId,
      maxPerDay,
      checkinPolicy,
      JSON.stringify(spec),
      sortOrder ?? nextRow.next,
      now.toISOString(),
    );
    return {
      action: loadActionItem(db, id, now),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function updateAction(
  db: Db,
  actionId: string,
  input: UpdateActionInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  actor: MutationActor = 'player',
): { action: ActionItem; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  assertRefereeMutation(verifierEnabled, actor);
  return db.transaction(() => {
    const existing = requireActionRow(db, actionId);
    const title = input.title !== undefined ? assertNonEmptyTitle(input.title, '行动名称') : existing.title;
    const rewardAmount =
      input.rewardAmount !== undefined
        ? assertInteger(input.rewardAmount, '奖励金额', 0, 1_000_000)
        : existing.reward_amount;
    if (
      verifierEnabled &&
      actor === 'player' &&
      input.rewardAmount !== undefined &&
      (rewardAmount > existing.reward_amount || rewardAmount > 30)
    ) {
      throw new HttpError(403, 'VERIFIER_REQUIRED', '独立验证模式下玩家不能自行提高行动奖励金额');
    }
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
    const checkinPolicy =
      input.checkinPolicy !== undefined
        ? assertCheckinPolicy(input.checkinPolicy)
        : (existing.checkin_policy as ActionItem['checkinPolicy']);
    const spec =
      input.spec !== undefined ? sanitizeTaskSpec(input.spec) : sanitizeTaskSpec(parseTaskSpecJson(existing.spec_json));
    const stepProgress = input.spec?.steps !== undefined ? [] : parseNumberArray(existing.step_progress_json);
    const stepProgressDate =
      input.spec?.steps !== undefined ? '' : existing.step_progress_date;
    db.prepare(
      'UPDATE actions SET title = ?, reward_amount = ?, bucket_id = ?, goal_id = ?, max_per_day = ?, checkin_policy = ?, spec_json = ?, step_progress_date = ?, step_progress_json = ?, archived = ?, sort_order = ? WHERE id = ?',
    ).run(
      title,
      rewardAmount,
      bucketId,
      goalId,
      maxPerDay,
      checkinPolicy,
      JSON.stringify(spec),
      stepProgressDate,
      JSON.stringify(stepProgress),
      archived,
      sortOrder,
      actionId,
    );
    return {
      action: loadActionItem(db, actionId, now),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function archiveAction(
  db: Db,
  actionId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  actor: MutationActor = 'player',
): { ok: true; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  assertRefereeMutation(verifierEnabled, actor);
  return db.transaction(() => {
    requireActionRow(db, actionId);
    db.prepare('UPDATE actions SET archived = 1 WHERE id = ?').run(actionId);
    return { ok: true as const, bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled) };
  })();
}

export function recordCheckin(
  db: Db,
  actionId: string,
  date?: string | null,
  note?: string | null,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  evidenceUrl?: string,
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
  const safeEvidenceUrl = evidenceUrl !== undefined ? sanitizeSafePublicHttpUrl(evidenceUrl) : '';

  return db.transaction(() => {
    const action = requireActionRow(db, actionId);
    if (action.checkin_policy === 'note' && noteText.length < 2) {
      throw new HttpError(400, 'NOTE_REQUIRED', '请简短记录今天具体完成了什么');
    }
    if (action.checkin_policy === 'evidence') {
      if (!safeEvidenceUrl) {
        throw new HttpError(400, 'EVIDENCE_REQUIRED', '该行动需要附上有效的公开成果链接');
      }
    }
    const storedNote = safeEvidenceUrl
      ? (() => {
          if (!noteText) return safeEvidenceUrl;
          const separator = ' · ';
          const remaining = MAX_NOTE_LENGTH - safeEvidenceUrl.length - separator.length;
          if (remaining <= 0) return safeEvidenceUrl;
          const clippedNote = noteText.length > remaining ? noteText.slice(0, remaining).trimEnd() : noteText;
          return clippedNote ? `${clippedNote}${separator}${safeEvidenceUrl}` : safeEvidenceUrl;
        })()
      : noteText;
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
    ).run(checkinId, actionId, checkinDate, action.reward_amount, action.bucket_id, storedNote, createdAt);
    db.prepare("UPDATE actions SET step_progress_date = ?, step_progress_json = '[]' WHERE id = ?").run(
      today,
      actionId,
    );
    creditBaseReward(
      db,
      {
        amount: action.reward_amount,
        bucketId: action.bucket_id,
        type: 'checkin',
        refId: checkinId,
        summary: `打卡：${action.title}`,
        createdAt,
      },
      now,
    );

    const weeklyBonusAwarded = awardWeeklyBonusIfEligible(db, checkinDate, now);
    const checkinRow = db
      .prepare('SELECT c.*, a.title AS action_title FROM checkins c LEFT JOIN actions a ON a.id = c.action_id WHERE c.id = ?')
      .get(checkinId) as CheckinRow;
    return {
      checkin: mapCheckin(checkinRow),
      weeklyBonusAwarded,
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

function normalizeStepIndexes(
  indexes: number[],
  stepCount: number,
): number[] {
  if (
    !Array.isArray(indexes) ||
    indexes.some((index) => !Number.isInteger(index) || index < 0 || index >= stepCount)
  ) {
    throw new HttpError(400, 'VALIDATION_ERROR', '任务步骤序号不正确');
  }
  return [...new Set(indexes)].sort((a, b) => a - b);
}

export function setActionStepProgress(
  db: Db,
  actionId: string,
  completedStepIndexes: number[],
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { action: ActionItem; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const today = todayInShanghai(now);
  return db.transaction(() => {
    const action = requireActionRow(db, actionId);
    if (action.archived) {
      throw new HttpError(409, 'ACTION_ARCHIVED', '该行动已归档');
    }
    if (action.goal_id) {
      const linkedGoal = findGoalRow(db, action.goal_id);
      if (linkedGoal && linkedGoal.status !== 'active') {
        throw new HttpError(409, 'GOAL_INACTIVE', '该行动所属目标已停用或归档');
      }
    }
    const indexes = normalizeStepIndexes(completedStepIndexes, action.spec_json ? parseTaskSpecJson(action.spec_json).steps?.length ?? 0 : 0);
    db.prepare('UPDATE actions SET step_progress_date = ?, step_progress_json = ? WHERE id = ?').run(
      today,
      JSON.stringify(indexes),
      actionId,
    );
    return {
      action: loadActionItem(db, actionId, now),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function setFocusTaskStepProgress(
  db: Db,
  focusTaskId: string,
  completedStepIndexes: number[],
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { focusTask: FocusTask; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const task = requireFocusTaskRow(db, focusTaskId);
    if (task.status !== 'active') {
      throw new HttpError(409, 'FOCUS_TASK_NOT_ACTIVE', '只有进行中的重点任务可以更新步骤进度');
    }
    const indexes = normalizeStepIndexes(
      completedStepIndexes,
      parseTaskSpecJson(task.spec_json).steps?.length ?? 0,
    );
    db.prepare('UPDATE focus_tasks SET step_progress_json = ? WHERE id = ?').run(
      JSON.stringify(indexes),
      focusTaskId,
    );
    return {
      focusTask: mapFocusTask(requireFocusTaskRow(db, focusTaskId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function snoozeFocusTask(
  db: Db,
  focusTaskId: string,
  input: { hours?: number; reason?: string },
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { focusTask: FocusTask; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const rawHours = input.hours ?? 24;
  if (!Number.isFinite(rawHours)) {
    throw new HttpError(400, 'VALIDATION_ERROR', '延迟小时数必须是数字');
  }
  const hours = Math.min(72, Math.max(1, Math.round(rawHours)));
  const reason = assertNote(input.reason, 500);
  return db.transaction(() => {
    const task = requireFocusTaskRow(db, focusTaskId);
    if (task.status !== 'active') {
      throw new HttpError(409, 'FOCUS_TASK_NOT_ACTIVE', '只有进行中的重点任务可以延迟');
    }
    const snoozedUntil = new Date(now.getTime() + hours * 3_600_000).toISOString();
    db.prepare(
      'UPDATE focus_tasks SET snoozed_until = ?, snooze_count = snooze_count + 1, updated_at = ? WHERE id = ?',
    ).run(snoozedUntil, now.toISOString(), focusTaskId);
    return {
      focusTask: mapFocusTask(requireFocusTaskRow(db, focusTaskId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function unsnoozeFocusTask(
  db: Db,
  focusTaskId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { focusTask: FocusTask; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const task = requireFocusTaskRow(db, focusTaskId);
    if (task.status !== 'active') {
      throw new HttpError(409, 'FOCUS_TASK_NOT_ACTIVE', '只有进行中的重点任务可以取消延迟');
    }
    db.prepare('UPDATE focus_tasks SET snoozed_until = NULL, updated_at = ? WHERE id = ?').run(
      now.toISOString(),
      focusTaskId,
    );
    return {
      focusTask: mapFocusTask(requireFocusTaskRow(db, focusTaskId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

function getLedgerCreditedAmount(db: Db, type: LedgerType, refId: string): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(amount_delta), 0) AS total FROM ledger WHERE type = ? AND ref_id = ?')
    .get(type, refId) as { total: number };
  return Math.max(0, row.total);
}

export function undoCheckin(
  db: Db,
  checkinId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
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
    const checkinCash = getLedgerCreditedAmount(db, 'checkin', checkinId);
    const checkinOverflow = Math.max(0, row.reward_amount - checkinCash);
    const weeklyBonusCash = mustReverseWeeklyBonus && weeklyBonus
      ? getLedgerCreditedAmount(db, 'weekly_bonus', weekKey)
      : 0;
    const weeklyBonusOverflow = mustReverseWeeklyBonus && weeklyBonus
      ? Math.max(0, weeklyBonus.bonus_amount - weeklyBonusCash)
      : 0;
    const totalOverflowToReverse = checkinOverflow + weeklyBonusOverflow;

    if (mustReverseWeeklyBonus && defaultBucket && weeklyBonus) {
      if (defaultBucket.id === bucket.id) {
        if (bucket.balance < checkinCash + weeklyBonusCash) {
          throw new HttpError(409, 'INSUFFICIENT_BALANCE', '余额不足，无法同时撤销打卡与周全勤奖金');
        }
      } else {
        if (bucket.balance < checkinCash) {
          throw new HttpError(409, 'INSUFFICIENT_BALANCE', '额度余额不足，无法撤销该打卡');
        }
        if (defaultBucket.balance < weeklyBonusCash) {
          throw new HttpError(409, 'INSUFFICIENT_BALANCE', '综合额度余额不足，无法撤销周全勤奖金');
        }
      }
    } else if (bucket.balance < checkinCash) {
      throw new HttpError(409, 'INSUFFICIENT_BALANCE', '额度余额不足，无法撤销该打卡');
    }

    let nextOverflowCredit: number | null = null;
    let shardsToClawBack = 0;
    if (totalOverflowToReverse > 0) {
      const currentCredit = parseSettingInteger(getSetting(db, OVERFLOW_CREDIT_SETTING), true) ?? 0;
      if (currentCredit >= totalOverflowToReverse) {
        nextOverflowCredit = currentCredit - totalOverflowToReverse;
      } else {
        const shortfall = totalOverflowToReverse - currentCredit;
        shardsToClawBack = Math.ceil(shortfall / OVERFLOW_SHARD_STEP);
        const currentShardsRow = db
          .prepare('SELECT COALESCE(SUM(shards_delta), 0) AS total FROM ledger')
          .get() as { total: number };
        if (currentShardsRow.total < shardsToClawBack) {
          throw new HttpError(409, 'INSUFFICIENT_SHARDS', '超额转化的碎片已被使用，无法撤销该打卡');
        }
        nextOverflowCredit = shardsToClawBack * OVERFLOW_SHARD_STEP - shortfall;
      }
    }

    const createdAt = now.toISOString();
    if (checkinCash > 0) {
      db.prepare('UPDATE buckets SET balance = balance - ? WHERE id = ?').run(checkinCash, row.bucket_id);
    }
    db.prepare('DELETE FROM checkins WHERE id = ?').run(checkinId);
    insertLedger(db, {
      type: 'checkin_undo',
      amountDelta: -checkinCash,
      shardsDelta: 0,
      bucketId: row.bucket_id,
      refId: row.id,
      summary: `撤销打卡：${row.action_title ?? '打卡'}`,
      createdAt,
    });

    if (mustReverseWeeklyBonus && defaultBucket && weeklyBonus) {
      if (weeklyBonusCash > 0) {
        db.prepare('UPDATE buckets SET balance = balance - ? WHERE id = ?').run(
          weeklyBonusCash,
          defaultBucket.id,
        );
      }
      db.prepare('DELETE FROM weekly_bonuses WHERE week_key = ?').run(weekKey);
      insertLedger(db, {
        type: 'weekly_bonus',
        amountDelta: -weeklyBonusCash,
        shardsDelta: 0,
        bucketId: defaultBucket.id,
        refId: weekKey,
        summary: `撤销周全勤奖金（${weekKey}）`,
        createdAt,
      });
    }

    if (nextOverflowCredit !== null) {
      setSetting(db, OVERFLOW_CREDIT_SETTING, String(nextOverflowCredit));
      if (shardsToClawBack > 0) {
        insertLedger(db, {
          type: 'overflow_shard',
          amountDelta: 0,
          shardsDelta: -shardsToClawBack,
          bucketId: row.bucket_id,
          refId: row.id,
          summary: `撤销超额转化碎片 -${shardsToClawBack}`,
          createdAt,
        });
      }
    }

    return { ok: true as const, bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled) };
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
  verifierEnabled = false,
  photoBase64?: string | null,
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
  const hasPhotoInput = typeof photoBase64 === 'string' && photoBase64.trim().length > 0;
  if (verifierEnabled && !hasPhotoInput) {
    throw new HttpError(400, 'PHOTO_REQUIRED', '独立验证模式下称重必须上传体重秤照片');
  }
  const photo = hasPhotoInput ? parseAndValidatePhotoBase64(photoBase64 as string) : null;

  let supersededPhotoPath: string | null = null;
  let createdPhotoPath: string | null = null;
  let result: { weightLog: WeightLog; unlockedMilestones: Milestone[]; bootstrap: BootstrapResponse };
  try {
    result = db.transaction(() => {
      const goal = requireGoalRow(db, goalId);
      if (goal.category !== 'weight') {
        throw new HttpError(400, 'INVALID_GOAL_CATEGORY', '只有减重目标可以记录体重');
      }

      const existing = db
        .prepare('SELECT * FROM weight_logs WHERE goal_id = ? AND log_date = ?')
        .get(goalId, logDate) as WeightLogRow | undefined;
      if (existing && verifierEnabled && existing.verification_status === 'verified') {
        throw new HttpError(409, 'WEIGHT_LOG_VERIFIED', '当日体重已核验通过，不能覆盖修改');
      }
      if (photo) {
        assertPhotoHashUnused(db, photo.sha256, {
          errorMessage: '该照片已在其他记录中使用过，请重新拍摄',
        });
      }
      const createdAt = nextDistinctTimestamp(now, existing?.created_at);
      const photoPath = photo ? persistPhoto(db, photo) : null;
      createdPhotoPath = photoPath;
      if (existing?.photo_path && existing.photo_path !== photoPath) {
        supersededPhotoPath = existing.photo_path;
      }
      const verificationStatus = verifierEnabled ? 'pending' : 'verified';
      const verifiedAt = verifierEnabled ? null : createdAt;

      if (existing) {
        db.prepare(
          'UPDATE weight_logs SET weight_kg = ?, note = ?, created_at = ?, photo_path = ?, photo_sha256 = ?, photo_mime = ?, verification_status = ?, review_note = ?, verified_at = ? WHERE id = ?',
        ).run(
          roundedWeight,
          noteText,
          createdAt,
          photoPath,
          photo?.sha256 ?? null,
          photo?.mime ?? null,
          verificationStatus,
          '',
          verifiedAt,
          existing.id,
        );
      } else {
        db.prepare(
          'INSERT INTO weight_logs (id, goal_id, log_date, weight_kg, note, created_at, photo_path, photo_sha256, photo_mime, verification_status, review_note, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          randomUUID(),
          goalId,
          logDate,
          roundedWeight,
          noteText,
          createdAt,
          photoPath,
          photo?.sha256 ?? null,
          photo?.mime ?? null,
          verificationStatus,
          '',
          verifiedAt,
        );
      }

      const saved = db
        .prepare('SELECT * FROM weight_logs WHERE goal_id = ? AND log_date = ?')
        .get(goalId, logDate) as WeightLogRow;
      syncGoalCurrentWeight(db, goalId);
      const unlockedMilestones = verifierEnabled
        ? []
        : unlockWeightMilestones(db, goalId, goal.stabilize_days_required, now);

      return {
        weightLog: mapWeightLog(saved),
        unlockedMilestones,
        bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
      };
    })();
  } catch (error) {
    if (createdPhotoPath && !isPhotoPathStillReferenced(db, createdPhotoPath)) {
      unlinkUploadFileSafely(db, createdPhotoPath);
    }
    throw error;
  }
  if (supersededPhotoPath && !isPhotoPathStillReferenced(db, supersededPhotoPath)) {
    unlinkUploadFileSafely(db, supersededPhotoPath);
  }
  return result;
}

export function completeMilestone(
  db: Db,
  milestoneId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  actor: MutationActor = 'player',
): MilestoneCompleteResponse {
  const now = toDate(nowInput);
  assertRefereeMutation(verifierEnabled, actor);
  return db.transaction(() => {
    if (verifierEnabled) {
      throw new HttpError(403, 'VERIFIER_REQUIRED', '独立验证模式下请提交里程碑验收，不能直接完成');
    }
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
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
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
  spec?: TaskSpec;
}

export interface UpdateMilestoneInput {
  title?: string;
  targetValue?: number | null;
  rewardShards?: number;
  rewardAmount?: number;
  rewardBucketId?: string | null;
  isMajor?: boolean;
  spec?: TaskSpec;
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
  const spec = sanitizeTaskSpec(input.spec);
  const id = randomUUID();
  db.prepare(
    "INSERT INTO milestones (id, goal_id, title, target_value, reward_shards, reward_amount, reward_bucket_id, is_major, completed, completed_at, spec_json, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)",
  ).run(
    id,
    goalId,
    title,
    targetValue,
    rewardShards,
    rewardAmount,
    rewardBucketId,
    isMajor,
    JSON.stringify(spec),
    sortOrder,
  );
  return requireMilestoneRow(db, id);
}

export function createGoal(
  db: Db,
  input: CreateGoalInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  actor: MutationActor = 'player',
): { goal: Goal; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  assertRefereeMutation(verifierEnabled, actor);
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
    return { goal: loadGoal(db, id), bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled) };
  })();
}

export function updateGoal(
  db: Db,
  goalId: string,
  input: UpdateGoalInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  actor: MutationActor = 'player',
): { goal: Goal; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  assertRefereeMutation(verifierEnabled, actor);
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
    return { goal: loadGoal(db, goalId), bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled) };
  })();
}

export function archiveGoal(
  db: Db,
  goalId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  actor: MutationActor = 'player',
): { ok: true; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  assertRefereeMutation(verifierEnabled, actor);
  return db.transaction(() => {
    requireGoalRow(db, goalId);
    db.prepare("UPDATE goals SET status = 'archived' WHERE id = ?").run(goalId);
    db.prepare('UPDATE actions SET archived = 1 WHERE goal_id = ?').run(goalId);
    return { ok: true as const, bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled) };
  })();
}

export function createMilestone(
  db: Db,
  goalId: string,
  input: MilestoneInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  actor: MutationActor = 'player',
): { milestone: Milestone; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  assertRefereeMutation(verifierEnabled, actor);
  return db.transaction(() => {
    requireGoalRow(db, goalId);
    const nextRow = db
      .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM milestones WHERE goal_id = ?')
      .get(goalId) as { next: number };
    const row = insertMilestone(db, goalId, input, nextRow.next);
    return { milestone: mapMilestone(row), bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled) };
  })();
}

export function updateMilestone(
  db: Db,
  milestoneId: string,
  input: UpdateMilestoneInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  actor: MutationActor = 'player',
): { milestone: Milestone; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  assertRefereeMutation(verifierEnabled, actor);
  return db.transaction(() => {
    const existing = requireMilestoneRow(db, milestoneId);
    if (existing.completed) {
      throw new HttpError(409, 'MILESTONE_COMPLETED', '已完成的里程碑不能修改');
    }
    if (verifierEnabled && actor === 'player') {
      if (input.rewardAmount !== undefined && input.rewardAmount > existing.reward_amount) {
        throw new HttpError(403, 'VERIFIER_REQUIRED', '独立验证模式下玩家不能自行提高里程碑奖励金额');
      }
      if (input.rewardShards !== undefined && input.rewardShards > existing.reward_shards) {
        throw new HttpError(403, 'VERIFIER_REQUIRED', '独立验证模式下玩家不能自行提高里程碑碎片奖励');
      }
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
    const spec =
      input.spec !== undefined
        ? sanitizeTaskSpec(input.spec)
        : sanitizeTaskSpec(parseTaskSpecJson(existing.spec_json));
    db.prepare(
      'UPDATE milestones SET title = ?, target_value = ?, reward_shards = ?, reward_amount = ?, reward_bucket_id = ?, is_major = ?, spec_json = ? WHERE id = ?',
    ).run(
      title,
      targetValue,
      rewardShards,
      rewardAmount,
      rewardBucketId,
      isMajor,
      JSON.stringify(spec),
      milestoneId,
    );
    return {
      milestone: mapMilestone(requireMilestoneRow(db, milestoneId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function deleteMilestone(
  db: Db,
  milestoneId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  actor: MutationActor = 'player',
): { ok: true; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  assertRefereeMutation(verifierEnabled, actor);
  return db.transaction(() => {
    const milestone = requireMilestoneRow(db, milestoneId);
    if (milestone.completed) {
      throw new HttpError(409, 'MILESTONE_COMPLETED', '已完成的里程碑不能删除');
    }
    db.prepare('DELETE FROM milestones WHERE id = ?').run(milestoneId);
    return { ok: true as const, bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled) };
  })();
}

export function transferBucket(
  db: Db,
  fromBucketId: string,
  toBucketId: string,
  amount: number,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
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
    return { ok: true as const, bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled) };
  })();
}

export interface CreateWishInput {
  title: string;
  wishType?: WishType;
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
  wishType?: WishType;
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
  verifierEnabled = false,
): { wish: WishItem; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const title = assertNonEmptyTitle(input.title, '心愿名称');
  const wishType = assertWishType(input.wishType);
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
      'INSERT INTO wishes (id, title, wish_type, price, bucket_id, shards_required, cooling_hours, cooling_until, image_url, product_url, note, status, redeemed_at, resisted_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'pending\', NULL, NULL, ?)',
    ).run(id, title, wishType, price, input.bucketId, shardsRequired, coolingHours, coolingUntil, imageUrl, productUrl, note, createdAt);
    return {
      wish: mapWish(requireWishRow(db, id)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function updateWish(
  db: Db,
  wishId: string,
  input: UpdateWishInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  actor: MutationActor = 'player',
): { wish: WishItem; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const existing = requireWishRow(db, wishId);
    if (existing.status !== 'pending') {
      throw new HttpError(409, 'WISH_NOT_PENDING', '只能编辑待决定的心愿');
    }
    if (verifierEnabled && actor === 'player') {
      if (input.price !== undefined && input.price < existing.price) {
        throw new HttpError(403, 'VERIFIER_REQUIRED', '独立验证模式下玩家不能降低心愿价格');
      }
      if (input.shardsRequired !== undefined && input.shardsRequired < existing.shards_required) {
        throw new HttpError(403, 'VERIFIER_REQUIRED', '独立验证模式下玩家不能降低大件碎片要求');
      }
      if (input.coolingHours !== undefined && input.coolingHours < existing.cooling_hours) {
        throw new HttpError(403, 'VERIFIER_REQUIRED', '独立验证模式下玩家不能缩短冷静期');
      }
      if (input.coolingUntil !== undefined) {
        const parsedInput = Date.parse(input.coolingUntil);
        const parsedExisting = Date.parse(existing.cooling_until);
        if (
          !Number.isNaN(parsedInput) &&
          !Number.isNaN(parsedExisting) &&
          parsedInput < parsedExisting
        ) {
          throw new HttpError(403, 'VERIFIER_REQUIRED', '独立验证模式下玩家不能缩短冷静期');
        }
      }
    }

    const title = input.title !== undefined ? assertNonEmptyTitle(input.title, '心愿名称') : existing.title;
    const wishType =
      input.wishType !== undefined
        ? assertWishType(input.wishType)
        : assertWishType(existing.wish_type);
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

    if (actor === 'referee' && input.coolingHours !== undefined) {
      const hours = assertInteger(input.coolingHours, '冷静期小时数', 0, 24 * 365);
      const candidate = createdAtMs + hours * 3_600_000;
      if (input.coolingUntil === undefined || candidate > coolingUntilMs) {
        coolingUntilMs = candidate;
      }
      coolingHours = hours;
    } else if (input.coolingHours !== undefined) {
      const hours = assertInteger(input.coolingHours, '冷静期小时数', 0, 24 * 365);
      const candidate = createdAtMs + hours * 3_600_000;
      if (candidate >= coolingUntilMs) {
        coolingUntilMs = candidate;
        coolingHours = hours;
      }
    }

    if (actor === 'referee' && input.coolingUntil !== undefined) {
      const parsed = Date.parse(input.coolingUntil);
      if (Number.isNaN(parsed)) {
        throw new HttpError(400, 'VALIDATION_ERROR', '冷却截止时间格式不正确');
      }
      coolingUntilMs = parsed;
    } else if (input.coolingUntil !== undefined) {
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
      'UPDATE wishes SET title = ?, wish_type = ?, price = ?, bucket_id = ?, shards_required = ?, cooling_hours = ?, cooling_until = ?, image_url = ?, product_url = ?, note = ? WHERE id = ?',
    ).run(
      title,
      wishType,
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
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export interface ReflectWishInput {
  rating: ReflectionRating;
  note?: string;
}

export function reflectWish(
  db: Db,
  wishId: string,
  input: ReflectWishInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { wish: WishItem; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  if (!REFLECTION_RATINGS.includes(input.rating)) {
    throw new HttpError(400, 'VALIDATION_ERROR', '反思评价不正确');
  }
  const note = assertNote(input.note, 2000);
  return db.transaction(() => {
    const wish = requireWishRow(db, wishId);
    if (wish.status !== 'redeemed') {
      throw new HttpError(409, 'WISH_NOT_REDEEMED', '只能对已兑换的心愿进行反思');
    }
    db.prepare(
      'UPDATE wishes SET reflection_rating = ?, reflection_note = ?, reflected_at = ? WHERE id = ?',
    ).run(input.rating, note, now.toISOString(), wishId);
    return {
      wish: mapWish(requireWishRow(db, wishId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function redeemWish(
  db: Db,
  wishId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { wish: WishItem; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const wish = requireWishRow(db, wishId);
    if (wish.status !== 'pending') {
      throw new HttpError(409, 'WISH_NOT_PENDING', '该心愿已处理，不能重复兑换');
    }
    if (getActiveRedemptionFreeze(db, now)) {
      throw new HttpError(409, 'REDEMPTION_FROZEN', '账目核对冷静期内暂不可兑换');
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
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function resistWish(
  db: Db,
  wishId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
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
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function deleteWish(
  db: Db,
  wishId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
  actor: MutationActor = 'player',
): { ok: true; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const wish = requireWishRow(db, wishId);
    if (
      verifierEnabled &&
      actor === 'player' &&
      wish.status === 'pending'
    ) {
      throw new HttpError(
        403,
        'VERIFIER_REQUIRED',
        '冷静期内的心愿请点「忍住了，不买了」；如确需删除请联系裁判',
      );
    }
    db.prepare('DELETE FROM wishes WHERE id = ?').run(wishId);
    return { ok: true as const, bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled) };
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
  focusTasks: FocusTask[];
  radarProjects: RadarProject[];
  weightLogs: WeightLog[];
  unreleasedEscrow: EscrowReward[];
  untrackedSpends: UntrackedSpendRecord[];
  wishes: WishItem[];
  ledger: LedgerEntry[];
  stats: GameStats;
}

export function exportData(
  db: Db,
  nowInput: Date | string = new Date(),
  verifierEnabled = false,
): ExportSnapshot {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const bootstrap = buildBootstrap(db, false, now, verifierEnabled);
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
      focusTasks: bootstrap.focusTasks,
      radarProjects: bootstrap.radarProjects,
      weightLogs: bootstrap.weightLogs,
      unreleasedEscrow: bootstrap.unreleasedEscrow,
      untrackedSpends: bootstrap.untrackedSpends,
      wishes: bootstrap.wishes,
      ledger: ledgerRows.map(mapLedger),
      stats: bootstrap.stats,
    };
  })();
}

function assertRequiredText(value: string | null | undefined, label: string, maxLength = 2000): string {
  const text = (value ?? '').trim();
  if (!text) throw new HttpError(400, 'VALIDATION_ERROR', `${label}不能为空`);
  if (text.length > maxLength) throw new HttpError(400, 'VALIDATION_ERROR', `${label}过长`);
  return text;
}

function assertOptionalHash(value: string | null | undefined): string {
  const text = (value ?? '').trim();
  if (text.length > 256) throw new HttpError(400, 'VALIDATION_ERROR', '证据哈希过长');
  return text;
}

function assertOptionalVerifiedBy(value: string | null | undefined): string {
  const text = (value ?? '').trim();
  if (text.length > 200) throw new HttpError(400, 'VALIDATION_ERROR', '核验人标识过长');
  return text;
}

export interface MilestoneSubmitInput {
  note?: string;
  evidenceUrl?: string;
  photoBase64?: string;
}

export function submitMilestone(
  db: Db,
  milestoneId: string,
  input: MilestoneSubmitInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { milestone: Milestone; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const submissionNote = assertNote(input.note, 2000);
  const evidenceUrl = assertSafeEvidenceUrl(input.evidenceUrl);
  const hasPhotoInput = typeof input.photoBase64 === 'string' && input.photoBase64.trim().length > 0;
  const photo = hasPhotoInput ? parseAndValidatePhotoBase64(input.photoBase64 as string) : null;
  let supersededPhotoPath: string | null = null;
  let createdPhotoPath: string | null = null;
  let result: { milestone: Milestone; bootstrap: BootstrapResponse };
  try {
    result = db.transaction(() => {
      const milestone = requireMilestoneRow(db, milestoneId);
      const goal = requireGoalRow(db, milestone.goal_id);
      if (goal.category === 'weight') {
        throw new HttpError(400, 'WEIGHT_MILESTONE_LOCKED', '减重里程碑只能通过连续称重稳定达标自动解锁');
      }
      if (milestone.completed) {
        throw new HttpError(409, 'MILESTONE_ALREADY_COMPLETED', '该里程碑已完成');
      }
      if (photo) {
        assertPhotoHashUnused(db, photo.sha256, {
          excludeMilestoneId: milestoneId,
          errorMessage: '这张截图已在其他记录中使用过，请提交本次新的凭证截图',
        });
      }
      const photoPath = photo ? persistEvidencePhoto(db, photo, 'milestone') : null;
      createdPhotoPath = photoPath;
      if (photo && milestone.evidence_photo_path && milestone.evidence_photo_path !== photoPath) {
        supersededPhotoPath = milestone.evidence_photo_path;
      }
      const submittedAt = nextDistinctTimestamp(now, milestone.submitted_at);
      db.prepare(
        "UPDATE milestones SET review_status = 'pending_review', submitted_at = ?, submission_note = ?, evidence_url = ?, evidence_photo_path = ?, evidence_photo_sha256 = ?, evidence_photo_mime = ?, review_note = '' WHERE id = ?",
      ).run(
        submittedAt,
        submissionNote,
        evidenceUrl,
        photo ? photoPath : milestone.evidence_photo_path,
        photo ? photo.sha256 : milestone.evidence_photo_sha256,
        photo ? photo.mime : milestone.evidence_photo_mime,
        milestoneId,
      );
      return {
        milestone: mapMilestone(requireMilestoneRow(db, milestoneId)),
        bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
      };
    })();
  } catch (error) {
    if (createdPhotoPath && !isPhotoPathStillReferenced(db, createdPhotoPath)) {
      unlinkUploadFileSafely(db, createdPhotoPath);
    }
    throw error;
  }
  if (supersededPhotoPath && !isPhotoPathStillReferenced(db, supersededPhotoPath)) {
    unlinkUploadFileSafely(db, supersededPhotoPath);
  }
  return result;
}

export interface FocusTaskSubmitInput {
  note?: string;
  evidenceUrl?: string;
  photoBase64?: string;
}

export function submitFocusTask(
  db: Db,
  focusTaskId: string,
  input: FocusTaskSubmitInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { focusTask: FocusTask; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const submissionNote = assertNote(input.note, 2000);
  const evidenceUrl = assertSafeEvidenceUrl(input.evidenceUrl);
  const hasPhotoInput = typeof input.photoBase64 === 'string' && input.photoBase64.trim().length > 0;
  const photo = hasPhotoInput ? parseAndValidatePhotoBase64(input.photoBase64 as string) : null;
  let supersededPhotoPath: string | null = null;
  let createdPhotoPath: string | null = null;
  let result: { focusTask: FocusTask; bootstrap: BootstrapResponse };
  try {
    result = db.transaction(() => {
      const task = requireFocusTaskRow(db, focusTaskId);
      if (task.status === 'completed') {
        throw new HttpError(409, 'FOCUS_TASK_COMPLETED', '该重点任务已完成');
      }
      if (task.status !== 'active') {
        throw new HttpError(409, 'FOCUS_TASK_NOT_ACTIVE', '只有进行中的重点任务可以提交验收');
      }
      if (photo) {
        assertPhotoHashUnused(db, photo.sha256, {
          excludeFocusTaskId: focusTaskId,
          errorMessage: '这张截图已在其他记录中使用过，请提交本次新的凭证截图',
        });
      }
      const photoPath = photo ? persistEvidencePhoto(db, photo, 'focus-task') : null;
      createdPhotoPath = photoPath;
      if (photo && task.evidence_photo_path && task.evidence_photo_path !== photoPath) {
        supersededPhotoPath = task.evidence_photo_path;
      }
      const updatedAt =
        task.submitted_at || Date.parse(task.updated_at) > now.getTime()
          ? nextDistinctTimestamp(now, task.submitted_at, task.updated_at)
          : now.toISOString();
      db.prepare(
        "UPDATE focus_tasks SET status = 'pending_review', submitted_at = ?, submission_note = ?, evidence_url = ?, evidence_photo_path = ?, evidence_photo_sha256 = ?, evidence_photo_mime = ?, review_note = '', updated_at = ? WHERE id = ?",
      ).run(
        updatedAt,
        submissionNote,
        evidenceUrl,
        photo ? photoPath : task.evidence_photo_path,
        photo ? photo.sha256 : task.evidence_photo_sha256,
        photo ? photo.mime : task.evidence_photo_mime,
        updatedAt,
        focusTaskId,
      );
      return {
        focusTask: mapFocusTask(requireFocusTaskRow(db, focusTaskId)),
        bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
      };
    })();
  } catch (error) {
    if (createdPhotoPath && !isPhotoPathStillReferenced(db, createdPhotoPath)) {
      unlinkUploadFileSafely(db, createdPhotoPath);
    }
    throw error;
  }
  if (supersededPhotoPath && !isPhotoPathStillReferenced(db, supersededPhotoPath)) {
    unlinkUploadFileSafely(db, supersededPhotoPath);
  }
  return result;
}

export interface FocusTaskDismissInput {
  reason?: string;
}

export function dismissFocusTask(
  db: Db,
  focusTaskId: string,
  input: FocusTaskDismissInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { focusTask: FocusTask; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const reason = assertNote(input.reason, 300);
  return db.transaction(() => {
    const task = requireFocusTaskRow(db, focusTaskId);
    if (task.status !== 'active' && task.status !== 'pending_review') {
      throw new HttpError(409, 'FOCUS_TASK_IMMUTABLE', '只有进行中或待验收的重点任务可以弃用');
    }
    const nowIso = now.toISOString();
    db.prepare(
      `UPDATE focus_tasks
       SET status = 'dismissed',
           dismissed_at = ?,
           dismiss_reason = ?,
           dismiss_synced_at = NULL,
           player_restored = 0,
           submitted_at = NULL,
           snoozed_until = NULL,
           updated_at = ?
       WHERE id = ?`,
    ).run(nowIso, reason, nowIso, focusTaskId);
    return {
      focusTask: mapFocusTask(requireFocusTaskRow(db, focusTaskId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function restoreFocusTask(
  db: Db,
  focusTaskId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { focusTask: FocusTask; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const task = requireFocusTaskRow(db, focusTaskId);
    if (task.status !== 'dismissed') {
      throw new HttpError(409, 'FOCUS_TASK_NOT_DISMISSED', '只有已弃用的重点任务可以恢复');
    }
    if (task.project_external_id) {
      const parentProject = db
        .prepare('SELECT player_dismissed FROM radar_projects WHERE external_id = ?')
        .get(task.project_external_id) as { player_dismissed: number } | undefined;
      if (parentProject?.player_dismissed) {
        throw new HttpError(409, 'PROJECT_DISMISSED', '请先在项目雷达中恢复所属项目，再恢复此任务');
      }
    }
    db.prepare(
      `UPDATE focus_tasks
       SET status = 'active',
           dismissed_at = NULL,
           dismiss_reason = '',
           dismiss_synced_at = NULL,
           player_restored = 1,
           updated_at = ?
       WHERE id = ?`,
    ).run(now.toISOString(), focusTaskId);
    return {
      focusTask: mapFocusTask(requireFocusTaskRow(db, focusTaskId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function withdrawFocusTask(
  db: Db,
  focusTaskId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { focusTask: FocusTask; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    const task = requireFocusTaskRow(db, focusTaskId);
    if (task.status !== 'pending_review') {
      throw new HttpError(409, 'FOCUS_TASK_NOT_PENDING', '只有待验收的重点任务可以撤回');
    }
    const updatedAt = nextDistinctTimestamp(now, task.submitted_at, task.updated_at);
    db.prepare(
      `UPDATE focus_tasks
       SET status = 'active',
           submitted_at = NULL,
           updated_at = ?
       WHERE id = ?`,
    ).run(updatedAt, focusTaskId);
    return {
      focusTask: mapFocusTask(requireFocusTaskRow(db, focusTaskId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export interface RadarProjectDismissInput {
  reason?: string;
}

export function dismissRadarProject(
  db: Db,
  radarProjectId: string,
  input: RadarProjectDismissInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { radarProject: RadarProject; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const reason = assertNote(input.reason, 300);
  return db.transaction(() => {
    const project = requireRadarProjectRow(db, radarProjectId);
    const nowIso = now.toISOString();
    db.prepare(
      `UPDATE radar_projects
       SET player_dismissed = 1,
           dismissed_at = ?,
           dismiss_reason = ?,
           dismiss_synced_at = NULL,
           updated_at = ?
       WHERE id = ?`,
    ).run(nowIso, reason, nowIso, radarProjectId);
    db.prepare(
      `UPDATE focus_tasks
       SET status = 'dismissed',
           dismissed_at = ?,
           dismiss_reason = ?,
           dismiss_synced_at = ?,
           player_restored = 0,
           submitted_at = NULL,
           snoozed_until = NULL,
           updated_at = ?
       WHERE project_external_id = ?
         AND status IN ('active', 'pending_review')`,
    ).run(nowIso, reason || '所属项目已弃用', nowIso, nowIso, project.external_id);
    return {
      radarProject: mapRadarProject(requireRadarProjectRow(db, radarProjectId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export function restoreRadarProject(
  db: Db,
  radarProjectId: string,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = false,
): { radarProject: RadarProject; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  return db.transaction(() => {
    requireRadarProjectRow(db, radarProjectId);
    db.prepare(
      `UPDATE radar_projects
       SET player_dismissed = 0,
           dismissed_at = NULL,
           dismiss_reason = '',
           dismiss_synced_at = NULL,
           updated_at = ?
       WHERE id = ?`,
    ).run(now.toISOString(), radarProjectId);
    return {
      radarProject: mapRadarProject(requireRadarProjectRow(db, radarProjectId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export interface VerifierPendingResponse {
  pendingMilestones: Milestone[];
  pendingWeightLogs: WeightLog[];
  pendingFocusTasks: FocusTask[];
  unreleasedEscrow: EscrowReward[];
}

export function getVerifierPending(db: Db): VerifierPendingResponse {
  return db.transaction(() => {
    const pendingMilestones = (
      db
        .prepare(
          "SELECT * FROM milestones WHERE review_status = 'pending_review' AND completed = 0 ORDER BY submitted_at ASC, rowid ASC",
        )
        .all() as MilestoneRow[]
    ).map(mapMilestone);
    const pendingWeightLogs = (
      db
        .prepare(
          "SELECT * FROM weight_logs WHERE verification_status = 'pending' ORDER BY log_date DESC, created_at DESC, rowid DESC",
        )
        .all() as WeightLogRow[]
    ).map(mapWeightLog);
    const pendingFocusTasks = (
      db
        .prepare(
          "SELECT * FROM focus_tasks WHERE status = 'pending_review' ORDER BY priority_score DESC, submitted_at ASC, rowid ASC",
        )
        .all() as FocusTaskRow[]
    ).map(mapFocusTask);
    const unreleasedEscrow = (
      db
        .prepare('SELECT * FROM escrow_rewards WHERE released_at IS NULL ORDER BY release_at ASC, created_at ASC, rowid ASC')
        .all() as EscrowRewardRow[]
    ).map(mapEscrowReward);
    return { pendingMilestones, pendingWeightLogs, pendingFocusTasks, unreleasedEscrow };
  })();
}

export interface VerifierDismissalFocusTask {
  id: string;
  externalId: string;
  projectExternalId: string | null;
  projectTitle: string;
  title: string;
  sourceRef: string | null;
  dismissReason: string;
  dismissedAt: string | null;
}

export interface VerifierDismissalRadarProject {
  id: string;
  externalId: string;
  title: string;
  dismissReason: string;
  dismissedAt: string | null;
}

export interface VerifierDismissalsResponse {
  focusTasks: VerifierDismissalFocusTask[];
  radarProjects: VerifierDismissalRadarProject[];
}

export function getVerifierDismissals(db: Db): VerifierDismissalsResponse {
  return db.transaction(() => {
    const focusTaskRows = db
      .prepare(
        "SELECT * FROM focus_tasks WHERE status = 'dismissed' AND dismiss_synced_at IS NULL ORDER BY dismissed_at ASC, rowid ASC",
      )
      .all() as FocusTaskRow[];
    const radarProjectRows = db
      .prepare(
        'SELECT * FROM radar_projects WHERE player_dismissed = 1 AND dismiss_synced_at IS NULL ORDER BY dismissed_at ASC, rowid ASC',
      )
      .all() as RadarProjectRow[];
    return {
      focusTasks: focusTaskRows.map((row) => {
        const sourceRef = parseTaskSpecJson(row.spec_json).sourceRef;
        return {
          id: row.id,
          externalId: row.external_id,
          projectExternalId: row.project_external_id,
          projectTitle: row.project_title,
          title: row.title,
          sourceRef: typeof sourceRef === 'string' ? sourceRef.trim() || null : null,
          dismissReason: row.dismiss_reason ?? '',
          dismissedAt: row.dismissed_at ?? null,
        };
      }),
      radarProjects: radarProjectRows.map((row) => ({
        id: row.id,
        externalId: row.external_id,
        title: row.title,
        dismissReason: row.dismiss_reason ?? '',
        dismissedAt: row.dismissed_at ?? null,
      })),
    };
  })();
}

export interface VerifierDismissalsAckInput {
  focusTaskIds?: string[];
  radarProjectIds?: string[];
}

export function ackVerifierDismissals(
  db: Db,
  input: VerifierDismissalsAckInput,
  nowInput: Date | string = new Date(),
): { ok: true; ackedFocusTasks: number; ackedRadarProjects: number } {
  const nowIso = toDate(nowInput).toISOString();
  const focusTaskIds = [...new Set((input.focusTaskIds ?? []).map((id) => id.trim()).filter(Boolean))];
  const radarProjectIds = [...new Set((input.radarProjectIds ?? []).map((id) => id.trim()).filter(Boolean))];
  return db.transaction(() => {
    let ackedFocusTasks = 0;
    let ackedRadarProjects = 0;
    if (focusTaskIds.length > 0) {
      const placeholders = focusTaskIds.map(() => '?').join(', ');
      const result = db
        .prepare(
          `UPDATE focus_tasks SET dismiss_synced_at = ? WHERE status = 'dismissed' AND dismiss_synced_at IS NULL AND id IN (${placeholders})`,
        )
        .run(nowIso, ...focusTaskIds);
      ackedFocusTasks = result.changes;
    }
    if (radarProjectIds.length > 0) {
      const placeholders = radarProjectIds.map(() => '?').join(', ');
      const result = db
        .prepare(
          `UPDATE radar_projects SET dismiss_synced_at = ? WHERE player_dismissed = 1 AND dismiss_synced_at IS NULL AND id IN (${placeholders})`,
        )
        .run(nowIso, ...radarProjectIds);
      ackedRadarProjects = result.changes;
    }
    return { ok: true as const, ackedFocusTasks, ackedRadarProjects };
  })();
}

export interface MilestoneApproveInput {
  evidenceType: string;
  evidenceSummary: string;
  evidenceHash?: string;
  splitRelease?: boolean;
  verifiedBy?: string;
  expectedSubmittedAt?: string;
}

export function approveMilestone(
  db: Db,
  milestoneId: string,
  input: MilestoneApproveInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = true,
): { milestone: Milestone; escrow: EscrowReward | null; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const evidenceType = assertRequiredText(input.evidenceType, '证据类型', 100);
  const evidenceSummary = assertRequiredText(input.evidenceSummary, '证据摘要', 2000);
  const evidenceHash = assertOptionalHash(input.evidenceHash);
  const verifiedBy = assertOptionalVerifiedBy(input.verifiedBy);
  const expectedSubmittedAt = (input.expectedSubmittedAt ?? '').trim();

  return db.transaction(() => {
    const milestone = requireMilestoneRow(db, milestoneId);
    const goal = requireGoalRow(db, milestone.goal_id);
    if (goal.category === 'weight') {
      throw new HttpError(400, 'WEIGHT_MILESTONE_LOCKED', '减重里程碑请通过体重日志核验解锁');
    }
    if (milestone.completed) {
      throw new HttpError(409, 'MILESTONE_ALREADY_COMPLETED', '该里程碑已完成');
    }
    if (milestone.review_status !== 'pending_review') {
      throw new HttpError(409, 'MILESTONE_NOT_PENDING', '只有待核验状态的里程碑可以验收通过');
    }
    if (expectedSubmittedAt && milestone.submitted_at !== expectedSubmittedAt) {
      throw new HttpError(409, 'STALE_SUBMISSION', '该里程碑提交已更新，请基于最新提交重新核验');
    }

    const nowIso = now.toISOString();
    const rewardAmount = milestone.reward_amount;
    const shouldSplit = input.splitRelease ?? rewardAmount >= 100;
    const escrowAmount = shouldSplit && rewardAmount > 0 ? rewardAmount - Math.round(rewardAmount * 0.7) : 0;
    const immediateAmount = rewardAmount - escrowAmount;

    creditBaseReward(
      db,
      {
        amount: immediateAmount,
        bucketId: milestone.reward_bucket_id,
        type: 'milestone',
        refId: milestone.id,
        summary: `里程碑验收通过：${milestone.title}`,
        shards: milestone.reward_shards,
      },
      now,
    );

    let escrowRow: EscrowRewardRow | null = null;
    if (escrowAmount > 0) {
      escrowRow = insertEscrowRow(db, {
        sourceType: 'milestone',
        refId: milestone.id,
        summary: `里程碑尾款：${milestone.title}`,
        amount: escrowAmount,
        bucketId: milestone.reward_bucket_id,
        releaseAt: addHours(now, ESCROW_HOLD_HOURS).toISOString(),
        createdAt: nowIso,
      });
    }

    db.prepare(
      "UPDATE milestones SET completed = 1, completed_at = ?, review_status = 'approved', submitted_at = COALESCE(submitted_at, ?), review_note = '' WHERE id = ?",
    ).run(nowIso, nowIso, milestoneId);

    insertVerificationAudit(
      db,
      {
        targetType: 'milestone',
        targetId: milestoneId,
        action: 'approve',
        evidenceType,
        evidenceSummary,
        evidenceHash,
        verifiedBy,
        note: escrowAmount > 0 ? `immediate=${immediateAmount}, escrow=${escrowAmount}` : `immediate=${immediateAmount}`,
      },
      now,
    );

    return {
      milestone: mapMilestone(requireMilestoneRow(db, milestoneId)),
      escrow: escrowRow ? mapEscrowReward(escrowRow) : null,
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export interface MilestoneRejectInput {
  reason: string;
  verifiedBy?: string;
  expectedSubmittedAt?: string;
}

export function rejectMilestone(
  db: Db,
  milestoneId: string,
  input: MilestoneRejectInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = true,
): { milestone: Milestone; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const reason = assertRequiredText(input.reason, '驳回原因', 2000);
  const verifiedBy = assertOptionalVerifiedBy(input.verifiedBy);
  const expectedSubmittedAt = (input.expectedSubmittedAt ?? '').trim();
  return db.transaction(() => {
    const milestone = requireMilestoneRow(db, milestoneId);
    if (milestone.completed) {
      throw new HttpError(409, 'MILESTONE_ALREADY_COMPLETED', '已完成的里程碑不能驳回');
    }
    if (milestone.review_status !== 'pending_review') {
      throw new HttpError(409, 'MILESTONE_NOT_PENDING', '只有待核验状态的里程碑可以驳回');
    }
    if (expectedSubmittedAt && milestone.submitted_at !== expectedSubmittedAt) {
      throw new HttpError(409, 'STALE_SUBMISSION', '该里程碑提交已更新，请基于最新提交重新核验');
    }
    db.prepare("UPDATE milestones SET review_status = 'rejected', review_note = ? WHERE id = ?").run(
      reason,
      milestoneId,
    );
    insertVerificationAudit(
      db,
      {
        targetType: 'milestone',
        targetId: milestoneId,
        action: 'reject',
        verifiedBy,
        note: reason,
      },
      now,
    );
    return {
      milestone: mapMilestone(requireMilestoneRow(db, milestoneId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export interface WeightLogApproveInput {
  verifiedWeightKg?: number;
  verifiedBy?: string;
  note?: string;
  expectedCreatedAt?: string;
}

export function approveWeightLog(
  db: Db,
  weightLogId: string,
  input: WeightLogApproveInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = true,
): { weightLog: WeightLog; unlockedMilestones: Milestone[]; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const note = assertNote(input.note, 2000);
  const verifiedBy = assertOptionalVerifiedBy(input.verifiedBy);
  const expectedCreatedAt = (input.expectedCreatedAt ?? '').trim();
  return db.transaction(() => {
    const row = requireWeightLogRow(db, weightLogId);
    if (row.verification_status !== 'pending') {
      throw new HttpError(409, 'WEIGHT_LOG_NOT_PENDING', '只有待核验状态的称重记录可以核验通过');
    }
    if (expectedCreatedAt && row.created_at !== expectedCreatedAt) {
      throw new HttpError(409, 'STALE_SUBMISSION', '该称重记录已更新，请基于最新记录重新核验');
    }
    const goal = requireGoalRow(db, row.goal_id);
    const candidateWeight = input.verifiedWeightKg ?? row.weight_kg;
    if (!Number.isFinite(candidateWeight) || candidateWeight < 25 || candidateWeight > 300) {
      throw new HttpError(400, 'VALIDATION_ERROR', '体重需在 25–300kg 之间');
    }
    const roundedWeight = Math.round(candidateWeight * 100) / 100;
    const verifiedAt = now.toISOString();
    db.prepare(
      "UPDATE weight_logs SET weight_kg = ?, verification_status = 'verified', review_note = ?, verified_at = ? WHERE id = ?",
    ).run(roundedWeight, note, verifiedAt, weightLogId);
    syncGoalCurrentWeight(db, goal.id);
    const unlockedMilestones = unlockWeightMilestones(db, goal.id, goal.stabilize_days_required, now);
    insertVerificationAudit(
      db,
      {
        targetType: 'weight_log',
        targetId: weightLogId,
        action: 'approve',
        evidenceSummary: `verifiedWeightKg=${roundedWeight}`,
        verifiedBy,
        note,
      },
      now,
    );
    return {
      weightLog: mapWeightLog(requireWeightLogRow(db, weightLogId)),
      unlockedMilestones,
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export interface WeightLogRejectInput {
  reason: string;
  verifiedBy?: string;
  expectedCreatedAt?: string;
}

export function rejectWeightLog(
  db: Db,
  weightLogId: string,
  input: WeightLogRejectInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = true,
): { weightLog: WeightLog; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const reason = assertRequiredText(input.reason, '驳回原因', 2000);
  const verifiedBy = assertOptionalVerifiedBy(input.verifiedBy);
  const expectedCreatedAt = (input.expectedCreatedAt ?? '').trim();
  return db.transaction(() => {
    const row = requireWeightLogRow(db, weightLogId);
    if (row.verification_status !== 'pending') {
      throw new HttpError(409, 'WEIGHT_LOG_NOT_PENDING', '只有待核验状态的称重记录可以驳回');
    }
    if (expectedCreatedAt && row.created_at !== expectedCreatedAt) {
      throw new HttpError(409, 'STALE_SUBMISSION', '该称重记录已更新，请基于最新记录重新核验');
    }
    db.prepare(
      "UPDATE weight_logs SET verification_status = 'rejected', review_note = ?, verified_at = NULL WHERE id = ?",
    ).run(reason, weightLogId);
    syncGoalCurrentWeight(db, row.goal_id);
    insertVerificationAudit(
      db,
      {
        targetType: 'weight_log',
        targetId: weightLogId,
        action: 'reject',
        verifiedBy,
        note: reason,
      },
      now,
    );
    return {
      weightLog: mapWeightLog(requireWeightLogRow(db, weightLogId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export interface FocusTaskApproveInput {
  evidenceType: string;
  evidenceSummary: string;
  evidenceHash?: string;
  includeStarterBonus?: boolean;
  splitRelease?: boolean;
  verifiedBy?: string;
  expectedSubmittedAt?: string;
}

export function approveFocusTask(
  db: Db,
  focusTaskId: string,
  input: FocusTaskApproveInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = true,
): { focusTask: FocusTask; escrow: EscrowReward | null; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const evidenceType = assertRequiredText(input.evidenceType, '证据类型', 100);
  const evidenceSummary = assertRequiredText(input.evidenceSummary, '证据摘要', 2000);
  const evidenceHash = assertOptionalHash(input.evidenceHash);
  const verifiedBy = assertOptionalVerifiedBy(input.verifiedBy);
  const expectedSubmittedAt = (input.expectedSubmittedAt ?? '').trim();

  return db.transaction(() => {
    const task = requireFocusTaskRow(db, focusTaskId);
    if (task.status === 'completed') {
      throw new HttpError(409, 'FOCUS_TASK_COMPLETED', '该重点任务已完成');
    }
    if (task.status !== 'pending_review') {
      throw new HttpError(409, 'FOCUS_TASK_NOT_PENDING', '只有待核验状态的重点任务可以验收通过');
    }
    if (expectedSubmittedAt && task.submitted_at !== expectedSubmittedAt) {
      throw new HttpError(409, 'STALE_SUBMISSION', '该重点任务提交已更新，请基于最新提交重新核验');
    }

    const nowIso = now.toISOString();
    const total = task.base_reward_amount + (input.includeStarterBonus ? task.starter_bonus_amount : 0);
    const shouldSplit = input.splitRelease ?? total >= 100;
    const escrowAmount = shouldSplit && total > 0 ? total - Math.round(total * 0.7) : 0;
    const immediateAmount = total - escrowAmount;

    creditBaseReward(
      db,
      {
        amount: immediateAmount,
        bucketId: task.bucket_id,
        type: 'focus_task',
        refId: task.id,
        summary: `重点任务验收通过：${task.title}`,
        shards: task.reward_shards,
      },
      now,
    );

    let escrowRow: EscrowRewardRow | null = null;
    if (escrowAmount > 0) {
      escrowRow = insertEscrowRow(db, {
        sourceType: 'focus_task',
        refId: task.id,
        summary: `重点任务尾款：${task.title}`,
        amount: escrowAmount,
        bucketId: task.bucket_id,
        releaseAt: addHours(now, ESCROW_HOLD_HOURS).toISOString(),
        createdAt: nowIso,
      });
    }

    db.prepare(
      "UPDATE focus_tasks SET status = 'completed', completed_at = ?, submitted_at = COALESCE(submitted_at, ?), review_note = '', updated_at = ? WHERE id = ?",
    ).run(nowIso, nowIso, nowIso, focusTaskId);

    insertVerificationAudit(
      db,
      {
        targetType: 'focus_task',
        targetId: focusTaskId,
        action: 'approve',
        evidenceType,
        evidenceSummary,
        evidenceHash,
        verifiedBy,
        note: escrowAmount > 0 ? `immediate=${immediateAmount}, escrow=${escrowAmount}` : `immediate=${immediateAmount}`,
      },
      now,
    );

    return {
      focusTask: mapFocusTask(requireFocusTaskRow(db, focusTaskId)),
      escrow: escrowRow ? mapEscrowReward(escrowRow) : null,
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export interface FocusTaskRejectInput {
  reason: string;
  verifiedBy?: string;
  expectedSubmittedAt?: string;
}

export function rejectFocusTask(
  db: Db,
  focusTaskId: string,
  input: FocusTaskRejectInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = true,
): { focusTask: FocusTask; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const reason = assertRequiredText(input.reason, '驳回原因', 2000);
  const verifiedBy = assertOptionalVerifiedBy(input.verifiedBy);
  const expectedSubmittedAt = (input.expectedSubmittedAt ?? '').trim();
  return db.transaction(() => {
    const task = requireFocusTaskRow(db, focusTaskId);
    if (task.status === 'completed') {
      throw new HttpError(409, 'FOCUS_TASK_COMPLETED', '该重点任务已完成，不能驳回');
    }
    if (task.status !== 'pending_review') {
      throw new HttpError(409, 'FOCUS_TASK_NOT_PENDING', '只有待核验状态的重点任务可以驳回');
    }
    if (expectedSubmittedAt && task.submitted_at !== expectedSubmittedAt) {
      throw new HttpError(409, 'STALE_SUBMISSION', '该重点任务提交已更新，请基于最新提交重新核验');
    }
    const nowIso = now.toISOString();
    db.prepare("UPDATE focus_tasks SET status = 'active', review_note = ?, updated_at = ? WHERE id = ?").run(
      reason,
      nowIso,
      focusTaskId,
    );
    insertVerificationAudit(
      db,
      {
        targetType: 'focus_task',
        targetId: focusTaskId,
        action: 'reject',
        verifiedBy,
        note: reason,
      },
      now,
    );
    return {
      focusTask: mapFocusTask(requireFocusTaskRow(db, focusTaskId)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export interface RevenueInput {
  externalId?: string | null;
  source: string;
  netRevenue: number;
  commissionRate?: number;
  bucketId?: string | null;
  summary?: string;
  evidenceHash?: string;
  verifiedBy?: string;
}

export function recordRevenue(
  db: Db,
  input: RevenueInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = true,
): { ok: true; duplicate: boolean; awardedAmount: number; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const source = assertRequiredText(input.source, '营收来源', 200);
  const externalId =
    input.externalId && input.externalId.trim()
      ? assertRequiredText(input.externalId, '营收外部 ID', 200)
      : null;
  if (!Number.isInteger(input.netRevenue) || input.netRevenue < 0 || input.netRevenue > 1_000_000_000_000) {
    throw new HttpError(400, 'VALIDATION_ERROR', '净营收必须是非负整数');
  }
  const commissionRate = input.commissionRate ?? 0.12;
  if (!Number.isFinite(commissionRate) || commissionRate < 0.05 || commissionRate > 0.3) {
    throw new HttpError(400, 'VALIDATION_ERROR', '抽成比例需在 0.05–0.3 之间');
  }
  const summaryInput = (input.summary ?? '').trim();
  const summary = summaryInput
    ? assertNote(summaryInput, 2000)
    : `营收抽成：${source}（${Math.round(commissionRate * 100)}%）`;
  const evidenceHash = assertOptionalHash(input.evidenceHash);
  const verifiedBy = assertOptionalVerifiedBy(input.verifiedBy);
  const awardedAmount = Math.round(input.netRevenue * commissionRate);

  return db.transaction(() => {
    if (externalId) {
      const existing = db
        .prepare('SELECT * FROM revenue_events WHERE source = ? AND external_id = ? LIMIT 1')
        .get(source, externalId) as RevenueEventRow | undefined;
      if (existing) {
        return {
          ok: true as const,
          duplicate: true,
          awardedAmount: 0,
          bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
        };
      }
    }

    const bucketId = input.bucketId ? validateBucketRef(db, input.bucketId).id : getDefaultBucketRow(db).id;
    const nowIso = now.toISOString();
    const refId = randomUUID();
    db.prepare(
      "INSERT INTO revenue_events (id, source, external_id, event_kind, net_revenue, commission_rate, awarded_amount, bucket_id, summary, created_at) VALUES (?, ?, ?, 'revenue', ?, ?, ?, ?, ?, ?)",
    ).run(
      refId,
      source,
      externalId,
      input.netRevenue,
      commissionRate,
      awardedAmount,
      bucketId,
      summary,
      nowIso,
    );
    if (awardedAmount > 0) {
      db.prepare('UPDATE buckets SET balance = balance + ? WHERE id = ?').run(awardedAmount, bucketId);
      insertLedger(db, {
        type: 'revenue',
        amountDelta: awardedAmount,
        shardsDelta: 0,
        bucketId,
        refId,
        summary,
        createdAt: nowIso,
      });
    }
    insertVerificationAudit(
      db,
      {
        targetType: 'revenue',
        targetId: refId,
        action: 'credit',
        evidenceSummary: `${source} · net=${input.netRevenue} · rate=${commissionRate}`,
        evidenceHash,
        verifiedBy,
        note: summary,
      },
      now,
    );
    return {
      ok: true as const,
      duplicate: false,
      awardedAmount,
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export interface RevenueRefundInput {
  externalId: string;
  source: string;
  refundAmount: number;
  reason?: string;
  verifiedBy?: string;
}

export function refundRevenue(
  db: Db,
  input: RevenueRefundInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = true,
): { ok: true; duplicate: boolean; reversedAmount: number; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const externalId = assertRequiredText(input.externalId, '退款外部 ID', 200);
  const source = assertRequiredText(input.source, '营收来源', 200);
  const refundAmount = assertInteger(input.refundAmount, '退款金额', 1, 1_000_000_000_000);
  const reasonInput = (input.reason ?? '').trim();
  const reason = reasonInput ? assertNote(reasonInput, 2000) : '';
  const verifiedBy = assertOptionalVerifiedBy(input.verifiedBy);

  return db.transaction(() => {
    const existing = db
      .prepare(
        "SELECT * FROM revenue_events WHERE source = ? AND external_id = ? AND event_kind = 'refund' LIMIT 1",
      )
      .get(source, externalId) as RevenueEventRow | undefined;
    if (existing) {
      return {
        ok: true as const,
        duplicate: true,
        reversedAmount: 0,
        bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
      };
    }

    const exactRevenue = db
      .prepare(
        "SELECT * FROM revenue_events WHERE source = ? AND external_id = ? AND event_kind = 'revenue' LIMIT 1",
      )
      .get(source, externalId) as RevenueEventRow | undefined;
    const originalRevenue =
      exactRevenue ??
      (db
        .prepare(
          "SELECT * FROM revenue_events WHERE source = ? AND event_kind = 'revenue' ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )
        .get(source) as RevenueEventRow | undefined);
    if (!originalRevenue) {
      throw new HttpError(404, 'REVENUE_NOT_FOUND', '未找到对应来源的营收记录，无法冲回');
    }

    const totalAwardedRow = exactRevenue
      ? ({ total: exactRevenue.awarded_amount } as { total: number })
      : (db
          .prepare(
            "SELECT COALESCE(SUM(awarded_amount), 0) AS total FROM revenue_events WHERE source = ? AND event_kind = 'revenue'",
          )
          .get(source) as { total: number });
    const totalRefundedRow = exactRevenue
      ? (db
          .prepare(
            "SELECT COALESCE(SUM(awarded_amount), 0) AS total FROM revenue_events WHERE source = ? AND external_id = ? AND event_kind = 'refund'",
          )
          .get(source, externalId) as { total: number })
      : (db
          .prepare(
            "SELECT COALESCE(SUM(awarded_amount), 0) AS total FROM revenue_events WHERE source = ? AND event_kind = 'refund'",
          )
          .get(source) as { total: number });
    const unreversedAwarded = Math.max(0, totalAwardedRow.total - totalRefundedRow.total);

    const originalBucket = originalRevenue.bucket_id
      ? findBucketRow(db, originalRevenue.bucket_id)
      : undefined;
    const bucket = originalBucket ?? getDefaultBucketRow(db);
    const reversedAmount = Math.max(0, Math.min(bucket.balance, refundAmount, unreversedAwarded));
    const nowIso = now.toISOString();
    const refundId = randomUUID();
    const summary = reason ? `营收退款冲回：${source}（${reason}）` : `营收退款冲回：${source}`;

    db.prepare(
      "INSERT INTO revenue_events (id, source, external_id, event_kind, net_revenue, commission_rate, awarded_amount, bucket_id, summary, created_at) VALUES (?, ?, ?, 'refund', ?, ?, ?, ?, ?, ?)",
    ).run(
      refundId,
      source,
      externalId,
      refundAmount,
      originalRevenue?.commission_rate ?? 0,
      reversedAmount,
      bucket.id,
      summary,
      nowIso,
    );

    if (reversedAmount > 0) {
      db.prepare('UPDATE buckets SET balance = balance - ? WHERE id = ?').run(reversedAmount, bucket.id);
    }
    insertLedger(db, {
      type: 'revenue_refund',
      amountDelta: -reversedAmount,
      shardsDelta: 0,
      bucketId: bucket.id,
      refId: refundId,
      summary,
      createdAt: nowIso,
    });
    insertVerificationAudit(
      db,
      {
        targetType: 'revenue',
        targetId: refundId,
        action: 'refund',
        evidenceSummary: `${source} · refund=${refundAmount} · reversed=${reversedAmount}`,
        verifiedBy,
        note: reason || summary,
      },
      now,
    );
    return {
      ok: true as const,
      duplicate: false,
      reversedAmount,
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

function computeRadarHealth(
  lastActivityAt: string,
  heartbeatDays: number,
  now: Date,
): { daysSinceActivity: number; health: RadarHealth } {
  const parsed = Date.parse(lastActivityAt);
  if (Number.isNaN(parsed)) {
    throw new HttpError(400, 'INVALID_DATE', '项目活跃时间格式不正确');
  }
  const daysSinceActivity = Math.max(0, Math.floor((now.getTime() - parsed) / 86_400_000));
  const health: RadarHealth =
    daysSinceActivity <= heartbeatDays
      ? 'fresh'
      : daysSinceActivity <= heartbeatDays * 2
        ? 'attention'
        : 'quiet';
  return { daysSinceActivity, health };
}

export interface SyncProjectInput {
  externalId: string;
  title: string;
  category: RadarCategory;
  status: RadarStatus;
  heartbeatDays: number;
  lastActivityAt: string;
  summary?: string;
  nextAction?: string;
  sourceUrl?: string;
  agentTaskCount?: number;
  humanTaskCount?: number;
  needsClarificationCount?: number;
}

export interface SyncFocusTaskInput {
  externalId: string;
  projectExternalId?: string | null;
  projectTitle?: string;
  title: string;
  priorityScore: number;
  isUrgent?: boolean;
  dueAt?: string | null;
  baseRewardAmount: number;
  starterBonusAmount?: number;
  rewardShards?: number;
  bucketId?: string | null;
  source?: string;
  reason?: string;
  ownerType?: TaskOwnerType;
  readiness?: TaskReadiness;
  spec?: TaskSpec;
}

export interface SyncProjectsInput {
  projects: SyncProjectInput[];
  focusTasks?: SyncFocusTaskInput[];
  replaceFocusTasks?: boolean;
  syncSource?: string;
}

export function syncProjects(
  db: Db,
  input: SyncProjectsInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = true,
): {
  ok: true;
  syncedProjects: number;
  syncedFocusTasks: number;
  bootstrap: BootstrapResponse;
} {
  const now = toDate(nowInput);
  const nowIso = now.toISOString();
  const projects = input.projects ?? [];
  const focusTasks = input.focusTasks;
  const syncSource = input.syncSource
    ? assertRequiredText(input.syncSource, '同步来源', 200)
    : 'verifier-sync';

  return db.transaction(() => {
    const upsertRadar = db.prepare(`
        INSERT INTO radar_projects (id, external_id, title, category, status, heartbeat_days, days_since_activity, health, last_activity_at, summary, next_action, source_url, agent_task_count, human_task_count, needs_clarification_count, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(external_id) DO UPDATE SET
        title = excluded.title,
        category = excluded.category,
        status = excluded.status,
        heartbeat_days = excluded.heartbeat_days,
        days_since_activity = excluded.days_since_activity,
        health = excluded.health,
        last_activity_at = excluded.last_activity_at,
        summary = excluded.summary,
        next_action = excluded.next_action,
        source_url = excluded.source_url,
        agent_task_count = excluded.agent_task_count,
        human_task_count = excluded.human_task_count,
        needs_clarification_count = excluded.needs_clarification_count,
        updated_at = excluded.updated_at
    `);

    const explicitCountProjects = new Set<string>();
    for (const project of projects) {
      const externalId = assertRequiredText(project.externalId, '项目外部 ID', 200);
      const title = assertRequiredText(project.title, '项目名称', 200);
      if (!RADAR_CATEGORIES.includes(project.category)) {
        throw new HttpError(400, 'VALIDATION_ERROR', '项目分类不正确');
      }
      if (!RADAR_STATUSES.includes(project.status)) {
        throw new HttpError(400, 'VALIDATION_ERROR', '项目状态不正确');
      }
      const heartbeatDays = assertInteger(project.heartbeatDays, '心跳天数', 1, 365);
      if (Number.isNaN(Date.parse(project.lastActivityAt))) {
        throw new HttpError(400, 'INVALID_DATE', '项目活跃时间格式不正确');
      }
      const lastActivityAt = new Date(project.lastActivityAt).toISOString();
      const { daysSinceActivity, health } = computeRadarHealth(lastActivityAt, heartbeatDays, now);
      const summary = assertNote(project.summary, 2000);
      const nextAction = assertNote(project.nextAction, 2000);
      const sourceUrl = sanitizeSafePublicHttpUrl(project.sourceUrl);
      const hasExplicitCounts =
        project.agentTaskCount !== undefined ||
        project.humanTaskCount !== undefined ||
        project.needsClarificationCount !== undefined;
      if (hasExplicitCounts) explicitCountProjects.add(externalId);
      const agentTaskCount =
        project.agentTaskCount === undefined
          ? 0
          : assertInteger(project.agentTaskCount, 'AI 任务数', 0, 100_000);
      const humanTaskCount =
        project.humanTaskCount === undefined
          ? 0
          : assertInteger(project.humanTaskCount, '人工任务数', 0, 100_000);
      const needsClarificationCount =
        project.needsClarificationCount === undefined
          ? 0
          : assertInteger(project.needsClarificationCount, '待澄清数', 0, 100_000);
      upsertRadar.run(
        randomUUID(),
        externalId,
        title,
        project.category,
        project.status,
        heartbeatDays,
        daysSinceActivity,
        health,
        lastActivityAt,
        summary,
        nextAction,
        sourceUrl,
        agentTaskCount,
        humanTaskCount,
        needsClarificationCount,
        nowIso,
      );
    }

    let syncedFocusTasks = 0;
    if (focusTasks) {
      const getProjectDismissal = db.prepare(
        'SELECT player_dismissed, dismiss_reason FROM radar_projects WHERE external_id = ?',
      );
      const upsertFocusTask = db.prepare(`
        INSERT INTO focus_tasks (
          id, external_id, project_external_id, project_title, title, priority_score, is_urgent, due_at,
          base_reward_amount, starter_bonus_amount, reward_shards, bucket_id, source, reason, owner_type,
          readiness, spec_json, status, dismissed_at, dismiss_reason, dismiss_synced_at,
          submitted_at, submission_note, evidence_url, review_note, completed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '', '', '', NULL, ?)
        ON CONFLICT(external_id) DO UPDATE SET
          project_external_id = excluded.project_external_id,
          project_title = excluded.project_title,
          title = excluded.title,
          priority_score = excluded.priority_score,
          is_urgent = excluded.is_urgent,
          due_at = excluded.due_at,
          base_reward_amount = excluded.base_reward_amount,
          starter_bonus_amount = excluded.starter_bonus_amount,
          reward_shards = excluded.reward_shards,
          bucket_id = excluded.bucket_id,
          source = excluded.source,
          reason = excluded.reason,
          owner_type = excluded.owner_type,
          readiness = excluded.readiness,
          spec_json = excluded.spec_json,
          updated_at = excluded.updated_at
      `);

      for (const task of focusTasks) {
        const externalId = assertRequiredText(task.externalId, '任务外部 ID', 200);
        const title = assertRequiredText(task.title, '任务标题', 200);
        if (!Number.isFinite(task.priorityScore)) {
          throw new HttpError(400, 'VALIDATION_ERROR', '任务优先级必须是数字');
        }
        const baseRewardAmount = assertInteger(task.baseRewardAmount, '基础奖励', 0, 1_000_000);
        const starterBonusAmount =
          task.starterBonusAmount === undefined
            ? 0
            : assertInteger(task.starterBonusAmount, '启动奖励', 0, 1_000_000);
        const rewardShards =
          task.rewardShards === undefined ? 0 : assertInteger(task.rewardShards, '碎片奖励', 0, 10_000);
        if (task.dueAt !== undefined && task.dueAt !== null && task.dueAt !== '') {
          if (Number.isNaN(Date.parse(task.dueAt))) {
            throw new HttpError(400, 'INVALID_DATE', '截止时间格式不正确');
          }
        }
        const dueAt =
          task.dueAt !== undefined && task.dueAt !== null && task.dueAt !== ''
            ? new Date(task.dueAt).toISOString()
            : null;
        const existing = db
          .prepare('SELECT * FROM focus_tasks WHERE external_id = ?')
          .get(externalId) as FocusTaskRow | undefined;
        const bucketId = task.bucketId
          ? validateBucketRef(db, task.bucketId).id
          : (existing?.bucket_id ?? getDefaultBucketRow(db).id);
        const source = (task.source ?? syncSource).trim().slice(0, 100) || syncSource;
        const reason = assertNote(task.reason, 2000);
        const ownerType =
          task.ownerType !== undefined
            ? assertTaskOwnerType(task.ownerType)
            : existing
              ? assertTaskOwnerType(existing.owner_type)
              : 'human';
        const readiness =
          task.readiness !== undefined
            ? assertTaskReadiness(task.readiness)
            : existing
              ? assertTaskReadiness(existing.readiness)
              : 'actionable';
        const spec =
          task.spec !== undefined
            ? sanitizeTaskSpec(task.spec)
            : existing
              ? parseTaskSpecJson(existing.spec_json)
              : {};
        const projectExternalId =
          task.projectExternalId === undefined
            ? (existing?.project_external_id ?? null)
            : (task.projectExternalId ?? '').trim() || null;
        const projectTitle = (task.projectTitle ?? '').trim().slice(0, 200);
        const projectDismissal = projectExternalId
          ? (getProjectDismissal.get(projectExternalId) as
              | { player_dismissed: number; dismiss_reason: string }
              | undefined)
          : undefined;
        const projectDismissed = Boolean(projectDismissal?.player_dismissed);
        const projectDismissReason =
          (projectDismissal?.dismiss_reason ?? '').trim() || '所属项目已弃用';
        let status: FocusTask['status'] = 'active';
        let dismissedAt: string | null = null;
        let dismissReason = '';
        let dismissSyncedAt: string | null = null;
        if (existing) {
          if (existing.status === 'pending_review' || existing.status === 'completed') {
            status = existing.status;
          } else if (existing.status === 'dismissed') {
            status = 'dismissed';
            dismissedAt = existing.dismissed_at;
            dismissReason = existing.dismiss_reason;
            dismissSyncedAt = existing.dismiss_synced_at;
          } else if (projectDismissed) {
            status = 'dismissed';
            dismissedAt = nowIso;
            dismissReason = projectDismissReason;
            dismissSyncedAt = nowIso;
          } else {
            status = existing.status as FocusTask['status'];
          }
        } else if (projectDismissed) {
          status = 'dismissed';
          dismissedAt = nowIso;
          dismissReason = projectDismissReason;
          dismissSyncedAt = nowIso;
        }
        upsertFocusTask.run(
          randomUUID(),
          externalId,
          projectExternalId,
          projectTitle,
          title,
          task.priorityScore,
          task.isUrgent ? 1 : 0,
          dueAt,
          baseRewardAmount,
          starterBonusAmount,
          rewardShards,
          bucketId,
          source,
          reason,
          ownerType,
          readiness,
          JSON.stringify(spec),
          status,
          dismissedAt,
          dismissReason,
          dismissSyncedAt,
          nowIso,
        );
        if (
          existing &&
          projectDismissed &&
          existing.status !== 'completed' &&
          existing.status !== 'pending_review' &&
          existing.status !== 'dismissed'
        ) {
          db.prepare(
            `UPDATE focus_tasks
             SET status = 'dismissed',
                 dismissed_at = ?,
                 dismiss_reason = ?,
                 dismiss_synced_at = ?,
                 player_restored = 0,
                 submitted_at = NULL,
                 snoozed_until = NULL,
                 updated_at = ?
             WHERE id = ?`,
          ).run(nowIso, projectDismissReason, nowIso, nowIso, existing.id);
        } else if (existing && existing.status === 'active') {
          db.prepare('UPDATE focus_tasks SET player_restored = 0 WHERE id = ?').run(existing.id);
        }
        if (existing && task.spec !== undefined) {
          const preservedIndexes = parseNumberArray(existing.step_progress_json).filter(
            (index) => index < (spec.steps?.length ?? 0),
          );
          db.prepare('UPDATE focus_tasks SET step_progress_json = ? WHERE id = ?').run(
            JSON.stringify(preservedIndexes),
            existing.id,
          );
        }
        syncedFocusTasks += 1;
      }

      if (input.replaceFocusTasks === true) {
        const keepIds = focusTasks.map((task) => task.externalId);
        if (keepIds.length === 0) {
          db.prepare(
            "UPDATE focus_tasks SET status = 'archived', updated_at = ? WHERE status = 'active' AND source = ? AND player_restored = 0",
          ).run(nowIso, syncSource);
        } else {
          const placeholders = keepIds.map(() => '?').join(', ');
          db.prepare(
            `UPDATE focus_tasks SET status = 'archived', updated_at = ? WHERE status = 'active' AND source = ? AND player_restored = 0 AND external_id NOT IN (${placeholders})`,
          ).run(nowIso, syncSource, ...keepIds);
        }
      }

      const focusProjectIds = (
        db
          .prepare('SELECT DISTINCT project_external_id FROM focus_tasks WHERE project_external_id IS NOT NULL')
          .all() as Array<{ project_external_id: string }>
      )
        .map((row) => row.project_external_id)
        .filter((projectExternalId) => !explicitCountProjects.has(projectExternalId));
      if (focusProjectIds.length > 0) {
        const updateCounts = db.prepare(
          `UPDATE radar_projects SET
            agent_task_count = (
              SELECT COUNT(*) FROM focus_tasks ft
              WHERE ft.project_external_id = radar_projects.external_id
                AND ft.status != 'archived' AND ft.owner_type = 'agent'
            ),
            human_task_count = (
              SELECT COUNT(*) FROM focus_tasks ft
              WHERE ft.project_external_id = radar_projects.external_id
                AND ft.status != 'archived' AND ft.owner_type = 'human'
            ),
            needs_clarification_count = (
              SELECT COUNT(*) FROM focus_tasks ft
              WHERE ft.project_external_id = radar_projects.external_id
                AND ft.status != 'archived' AND ft.readiness = 'needs_clarification'
            )
          WHERE external_id = ?`,
        );
        for (const projectExternalId of focusProjectIds) {
          updateCounts.run(projectExternalId);
        }
      }
    }

    setSetting(db, LAST_SYNC_AT_SETTING, nowIso);
    setSetting(db, LAST_SYNC_SOURCE_SETTING, syncSource);

    return {
      ok: true as const,
      syncedProjects: projects.length,
      syncedFocusTasks,
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}

export interface VerifierWishInput {
  title?: string;
  textOrUrl?: string;
  wishType?: WishType;
  price?: number;
  bucketId?: string | null;
  shardsRequired?: number;
  coolingHours?: number;
  imageUrl?: string;
  productUrl?: string;
  note?: string;
}

function autoWishTiers(price: number): { coolingHours: number; shardsRequired: number } {
  const shardsRequired = price >= 1000 ? 3 : price >= 500 ? 2 : price >= 100 ? 1 : 0;
  const coolingHours = price >= 500 ? 168 : 72;
  return { coolingHours, shardsRequired };
}

function fallbackTitleFromInput(textOrUrl: string): string {
  const extracted = extractFirstHttpUrl(textOrUrl);
  if (extracted) {
    const cleaned = extracted
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./i, '')
      .replace(/\/+$/, '');
    return (cleaned || extracted).slice(0, 200);
  }
  const cleaned = textOrUrl.replace(/\s+/g, ' ').trim();
  return (cleaned || '心愿').slice(0, 200);
}

export async function createVerifierWish(
  db: Db,
  input: VerifierWishInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = true,
  linkOptions?: LinkParserOptions,
): Promise<{ wish: WishItem; bootstrap: BootstrapResponse }> {
  const now = toDate(nowInput);
  const textOrUrl = (input.textOrUrl ?? '').trim();
  const providedTitle = (input.title ?? '').trim();
  const needsTitle = providedTitle.length === 0;
  const needsPrice = input.price === undefined || input.price === null;

  if (needsTitle && !textOrUrl) {
    throw new HttpError(400, 'VALIDATION_ERROR', '心愿名称不能为空');
  }

  let parsed: ParsedWishLinkResponse | null = null;
  if (textOrUrl && (needsTitle || needsPrice)) {
    try {
      parsed = await parseWishLink(textOrUrl, linkOptions);
    } catch {
      parsed = null;
    }
  }

  const extractedUrl = textOrUrl ? extractFirstHttpUrl(textOrUrl) ?? '' : '';
  const title = needsTitle
    ? parsed?.title || fallbackTitleFromInput(textOrUrl)
    : providedTitle;
  const price = input.price ?? parsed?.price ?? 0;
  const wishType = assertWishType(input.wishType);
  const tiers = autoWishTiers(price);
  const bucketId = input.bucketId && input.bucketId.trim() ? input.bucketId : getDefaultBucketRow(db).id;
  return createWish(
    db,
    {
      title,
      wishType,
      price,
      bucketId,
      shardsRequired: input.shardsRequired ?? tiers.shardsRequired,
      coolingHours: input.coolingHours ?? tiers.coolingHours,
      imageUrl: input.imageUrl ?? parsed?.imageUrl ?? '',
      productUrl: input.productUrl ?? parsed?.productUrl ?? extractedUrl,
      note: input.note,
    },
    now,
    authRequired,
    verifierEnabled,
  );
}

export interface UntrackedSpendInput {
  externalId?: string | null;
  amount: number;
  summary: string;
  occurredDate?: string | null;
  freezeHours?: number;
}

export function auditUntrackedSpend(
  db: Db,
  input: UntrackedSpendInput,
  nowInput: Date | string = new Date(),
  authRequired = false,
  verifierEnabled = true,
): { ok: true; duplicate: boolean; record: UntrackedSpendRecord; bootstrap: BootstrapResponse } {
  const now = toDate(nowInput);
  const today = todayInShanghai(now);
  const externalId =
    input.externalId && input.externalId.trim()
      ? assertRequiredText(input.externalId, '未入账外部 ID', 200)
      : null;
  const amount = assertInteger(input.amount, '未入账金额', 0, 1_000_000_000);
  const summary = assertRequiredText(input.summary, '未入账说明', 2000);
  const occurredDate = (input.occurredDate ?? '').trim() || today;
  if (!isValidDateString(occurredDate)) {
    throw new HttpError(400, 'INVALID_DATE', '日期格式不正确');
  }
  if (daysBetween(occurredDate, today) < 0) {
    throw new HttpError(400, 'INVALID_DATE', '不能记录未来日期的支出');
  }
  const freezeHours =
    input.freezeHours === undefined
      ? DEFAULT_UNTRACKED_FREEZE_HOURS
      : assertInteger(input.freezeHours, '冻结小时数', 1, 24 * 365);
  const nowIso = now.toISOString();
  const freezeUntil = addHours(now, freezeHours).toISOString();

  return db.transaction(() => {
    if (externalId) {
      const existing = db
        .prepare('SELECT * FROM untracked_spends WHERE external_id = ? LIMIT 1')
        .get(externalId) as UntrackedSpendRow | undefined;
      if (existing) {
        return {
          ok: true as const,
          duplicate: true,
          record: mapUntrackedSpend(existing),
          bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
        };
      }
    }

    const id = randomUUID();
    db.prepare(
      'INSERT INTO untracked_spends (id, external_id, amount, summary, occurred_date, freeze_until, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, externalId, amount, summary, occurredDate, freezeUntil, nowIso);

    let effectiveFreeze = freezeUntil;
    const existingRaw = getSetting(db, REDEMPTION_FREEZE_SETTING);
    if (existingRaw) {
      const existingMs = Date.parse(existingRaw);
      if (!Number.isNaN(existingMs) && existingMs > now.getTime() && existingMs > Date.parse(freezeUntil)) {
        effectiveFreeze = new Date(existingMs).toISOString();
      }
    }
    setSetting(db, REDEMPTION_FREEZE_SETTING, effectiveFreeze);

    insertVerificationAudit(
      db,
      {
        targetType: 'untracked_spend',
        targetId: id,
        action: 'freeze',
        evidenceSummary: summary,
        note: `amount=${amount}, freezeUntil=${effectiveFreeze}`,
      },
      now,
    );
    return {
      ok: true as const,
      duplicate: false,
      record: mapUntrackedSpend(requireUntrackedSpendRow(db, id)),
      bootstrap: buildBootstrap(db, authRequired, now, verifierEnabled),
    };
  })();
}
