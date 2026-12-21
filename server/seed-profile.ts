import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import type { Db } from './db.js';
import { openDatabase, seedDefaults } from './db.js';

const colorSchema = z.enum(['amber', 'indigo', 'emerald', 'rose', 'sky', 'violet']);
const categorySchema = z.enum(['weight', 'project', 'habit']);
const statusSchema = z.enum(['active', 'completed', 'archived']);

const profileBucketSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  icon: z.string().optional(),
  color: colorSchema.optional(),
  balance: z.number().int().min(0).optional(),
  isDefault: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
  archived: z.boolean().optional(),
});

const profileMilestoneSchema = z.object({
  id: z.string().min(1).optional(),
  goalId: z.string().min(1).optional(),
  title: z.string().min(1),
  targetValue: z.number().finite().nullable().optional(),
  rewardShards: z.number().int().min(0).optional(),
  rewardAmount: z.number().int().min(0).optional(),
  rewardBucketId: z.string().min(1).optional(),
  isMajor: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
});

const profileGoalSchema = z.object({
  id: z.string().min(1).optional(),
  title: z.string().min(1),
  description: z.string().optional(),
  category: categorySchema,
  status: statusSchema.optional(),
  color: colorSchema.optional(),
  startWeight: z.number().finite().nullable().optional(),
  targetWeight: z.number().finite().nullable().optional(),
  currentWeight: z.number().finite().nullable().optional(),
  stabilizeDaysRequired: z.number().int().min(1).optional(),
  sortOrder: z.number().int().min(0).optional(),
  milestones: z.array(profileMilestoneSchema).optional(),
});

const profileActionSchema = z.object({
  id: z.string().min(1).optional(),
  goalId: z.string().min(1).nullable().optional(),
  title: z.string().min(1),
  rewardAmount: z.number().int().min(0),
  bucketId: z.string().min(1),
  maxPerDay: z.number().int().min(1).optional(),
  archived: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
});

const profileSchema = z.object({
  buckets: z.array(profileBucketSchema).optional(),
  goals: z.array(profileGoalSchema).optional(),
  milestones: z.array(profileMilestoneSchema).optional(),
  actions: z.array(profileActionSchema).optional(),
});

export type SeedProfile = z.infer<typeof profileSchema>;

export interface ApplyProfileOptions {
  reset?: boolean;
  now?: Date;
}

export interface ApplyProfileResult {
  buckets: number;
  goals: number;
  milestones: number;
  actions: number;
}

export function applyProfile(db: Db, rawProfile: unknown, options: ApplyProfileOptions = {}): ApplyProfileResult {
  const profile = profileSchema.parse(rawProfile);
  const reset = Boolean(options.reset);
  const now = options.now ?? new Date();
  const createdAt = now.toISOString();

  if (reset && (!profile.buckets || profile.buckets.length === 0)) {
    throw new Error('使用 --reset 时，profile 至少需要包含一个 bucket（额度池）');
  }

  return db.transaction(() => {
    if (reset) {
      db.prepare('DELETE FROM ledger').run();
      db.prepare('DELETE FROM weekly_bonuses').run();
      db.prepare('DELETE FROM checkins').run();
      db.prepare('DELETE FROM weight_logs').run();
      db.prepare('DELETE FROM wishes').run();
      db.prepare('DELETE FROM actions').run();
      db.prepare('DELETE FROM milestones').run();
      db.prepare('DELETE FROM goals').run();
      db.prepare('DELETE FROM buckets').run();
    }

    const existingBucketCount = (db.prepare('SELECT COUNT(*) AS count FROM buckets').get() as { count: number })
      .count;
    if (!reset && existingBucketCount === 0) {
      seedDefaults(db, now);
    }

    const upsertBucket = db.prepare(`
      INSERT INTO buckets (id, name, icon, color, balance, is_default, sort_order, archived, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        icon = excluded.icon,
        color = excluded.color,
        balance = excluded.balance,
        is_default = excluded.is_default,
        sort_order = excluded.sort_order,
        archived = excluded.archived
    `);

    let bucketCount = 0;
    for (const bucket of profile.buckets ?? []) {
      upsertBucket.run(
        bucket.id ?? randomUUID(),
        bucket.name,
        bucket.icon ?? 'wallet',
        bucket.color ?? 'amber',
        bucket.balance ?? 0,
        bucket.isDefault ? 1 : 0,
        bucket.sortOrder ?? bucketCount,
        bucket.archived ? 1 : 0,
        createdAt,
      );
      bucketCount += 1;
    }

    const totalBuckets = (db.prepare('SELECT COUNT(*) AS count FROM buckets').get() as { count: number }).count;
    if (totalBuckets === 0) {
      throw new Error('profile 至少需要包含一个 bucket（额度池）');
    }
    const defaultCount = (
      db.prepare('SELECT COUNT(*) AS count FROM buckets WHERE is_default = 1').get() as { count: number }
    ).count;
    if (defaultCount === 0) {
      const general = db.prepare("SELECT id FROM buckets WHERE id = 'general'").get() as { id: string } | undefined;
      const first = general ?? (db.prepare('SELECT id FROM buckets ORDER BY sort_order ASC, rowid ASC LIMIT 1').get() as { id: string });
      db.prepare('UPDATE buckets SET is_default = 1 WHERE id = ?').run(first.id);
    } else if (defaultCount > 1) {
      throw new Error('profile 中只能有一个默认额度池（isDefault: true）');
    }
    const defaultBucket = db
      .prepare('SELECT id FROM buckets WHERE is_default = 1 ORDER BY sort_order ASC LIMIT 1')
      .get() as { id: string };

    const upsertGoal = db.prepare(`
      INSERT INTO goals (id, title, description, category, status, color, start_weight, target_weight, current_weight, stabilize_days_required, sort_order, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        description = excluded.description,
        category = excluded.category,
        status = excluded.status,
        color = excluded.color,
        start_weight = excluded.start_weight,
        target_weight = excluded.target_weight,
        current_weight = excluded.current_weight,
        stabilize_days_required = excluded.stabilize_days_required,
        sort_order = excluded.sort_order
    `);

    const upsertMilestone = db.prepare(`
      INSERT INTO milestones (id, goal_id, title, target_value, reward_shards, reward_amount, reward_bucket_id, is_major, completed, completed_at, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
      ON CONFLICT(id) DO UPDATE SET
        goal_id = excluded.goal_id,
        title = excluded.title,
        target_value = excluded.target_value,
        reward_shards = excluded.reward_shards,
        reward_amount = excluded.reward_amount,
        reward_bucket_id = excluded.reward_bucket_id,
        is_major = excluded.is_major,
        sort_order = excluded.sort_order
    `);

    const bucketExists = (bucketId: string): boolean =>
      Boolean(db.prepare('SELECT 1 AS found FROM buckets WHERE id = ?').get(bucketId));
    const goalExists = (goalId: string): boolean =>
      Boolean(db.prepare('SELECT 1 AS found FROM goals WHERE id = ?').get(goalId));

    const insertMilestoneRow = (
      goalId: string,
      milestone: z.infer<typeof profileMilestoneSchema>,
      fallbackSortOrder: number,
    ): void => {
      if (!goalExists(goalId)) throw new Error(`里程碑「${milestone.title}」引用了不存在的目标: ${goalId}`);
      const rewardBucketId = milestone.rewardBucketId ?? defaultBucket.id;
      if (!bucketExists(rewardBucketId)) {
        throw new Error(`里程碑「${milestone.title}」引用了不存在的额度池: ${rewardBucketId}`);
      }
      upsertMilestone.run(
        milestone.id ?? randomUUID(),
        goalId,
        milestone.title,
        milestone.targetValue ?? null,
        milestone.rewardShards ?? 0,
        milestone.rewardAmount ?? 0,
        rewardBucketId,
        milestone.isMajor ? 1 : 0,
        milestone.sortOrder ?? fallbackSortOrder,
      );
    };

    let goalCount = 0;
    let milestoneCount = 0;
    for (const goal of profile.goals ?? []) {
      const goalId = goal.id ?? randomUUID();
      upsertGoal.run(
        goalId,
        goal.title,
        goal.description ?? '',
        goal.category,
        goal.status ?? 'active',
        goal.color ?? 'indigo',
        goal.startWeight ?? null,
        goal.targetWeight ?? null,
        goal.currentWeight ?? goal.startWeight ?? null,
        goal.stabilizeDaysRequired ?? 3,
        goal.sortOrder ?? goalCount,
        createdAt,
      );
      goalCount += 1;
      (goal.milestones ?? []).forEach((milestone, index) => {
        insertMilestoneRow(goalId, milestone, index);
        milestoneCount += 1;
      });
    }

    for (const milestone of profile.milestones ?? []) {
      if (!milestone.goalId) {
        throw new Error(`顶层里程碑「${milestone.title}」缺少 goalId`);
      }
      insertMilestoneRow(milestone.goalId, milestone, milestoneCount);
      milestoneCount += 1;
    }

    const upsertAction = db.prepare(`
      INSERT INTO actions (id, goal_id, title, reward_amount, bucket_id, max_per_day, archived, sort_order, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        goal_id = excluded.goal_id,
        title = excluded.title,
        reward_amount = excluded.reward_amount,
        bucket_id = excluded.bucket_id,
        max_per_day = excluded.max_per_day,
        archived = excluded.archived,
        sort_order = excluded.sort_order
    `);

    let actionCount = 0;
    for (const action of profile.actions ?? []) {
      if (!bucketExists(action.bucketId)) {
        throw new Error(`行动「${action.title}」引用了不存在的额度池: ${action.bucketId}`);
      }
      if (action.goalId && !goalExists(action.goalId)) {
        throw new Error(`行动「${action.title}」引用了不存在的目标: ${action.goalId}`);
      }
      upsertAction.run(
        action.id ?? randomUUID(),
        action.goalId ?? null,
        action.title,
        action.rewardAmount,
        action.bucketId,
        action.maxPerDay ?? 1,
        action.archived ? 1 : 0,
        action.sortOrder ?? actionCount,
        createdAt,
      );
      actionCount += 1;
    }

    return {
      buckets: bucketCount,
      goals: goalCount,
      milestones: milestoneCount,
      actions: actionCount,
    };
  })();
}

export function main(argv: string[] = process.argv.slice(2)): number {
  let filePath: string | undefined;
  let reset = false;
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        file: { type: 'string' },
        reset: { type: 'boolean', default: false },
      },
      allowPositionals: false,
    });
    filePath = parsed.values.file;
    reset = Boolean(parsed.values.reset);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error('用法: npx tsx server/seed-profile.ts --file <profile.json> [--reset]');
    return 1;
  }

  if (!filePath) {
    console.error('用法: npx tsx server/seed-profile.ts --file <profile.json> [--reset]');
    return 1;
  }

  const resolvedFile = path.resolve(process.cwd(), filePath);
  let rawProfile: unknown;
  try {
    const text = fs.readFileSync(resolvedFile, 'utf8').replace(/^\uFEFF/, '');
    rawProfile = JSON.parse(text);
  } catch (error) {
    console.error(`读取 profile 文件失败: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const db = openDatabase(process.env.DATABASE_PATH, { seed: false });
  try {
    const result = applyProfile(db, rawProfile, { reset });
    console.log(
      `已导入 profile: ${result.buckets} 个额度池, ${result.goals} 个目标, ${result.milestones} 个里程碑, ${result.actions} 个行动`,
    );
    return 0;
  } catch (error) {
    console.error(`导入失败: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    db.close();
  }
}

const isDirectRun =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  process.exitCode = main();
}
