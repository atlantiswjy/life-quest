import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type Db = Database.Database;

export const DEFAULT_DATABASE_PATH = './data/life-quest.db';

export function resolveDatabasePath(dbPath?: string): string {
  const raw = dbPath ?? process.env.DATABASE_PATH ?? DEFAULT_DATABASE_PATH;
  if (raw === ':memory:') return raw;
  return path.resolve(process.cwd(), raw);
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS buckets (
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

CREATE TABLE IF NOT EXISTS goals (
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

CREATE TABLE IF NOT EXISTS milestones (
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

CREATE TABLE IF NOT EXISTS actions (
  id TEXT PRIMARY KEY,
  goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  reward_amount INTEGER NOT NULL CHECK (reward_amount >= 0),
  bucket_id TEXT NOT NULL REFERENCES buckets(id),
  max_per_day INTEGER NOT NULL DEFAULT 1 CHECK (max_per_day >= 1),
  archived INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkins (
  id TEXT PRIMARY KEY,
  action_id TEXT NOT NULL REFERENCES actions(id) ON DELETE CASCADE,
  checkin_date TEXT NOT NULL,
  reward_amount INTEGER NOT NULL CHECK (reward_amount >= 0),
  bucket_id TEXT NOT NULL REFERENCES buckets(id),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS weight_logs (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  log_date TEXT NOT NULL,
  weight_kg REAL NOT NULL CHECK (weight_kg >= 0),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (goal_id, log_date)
);

CREATE TABLE IF NOT EXISTS wishes (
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

CREATE TABLE IF NOT EXISTS ledger (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('checkin', 'checkin_undo', 'milestone', 'weekly_bonus', 'transfer', 'redeem')),
  amount_delta INTEGER NOT NULL DEFAULT 0,
  shards_delta INTEGER NOT NULL DEFAULT 0,
  bucket_id TEXT REFERENCES buckets(id) ON DELETE SET NULL,
  ref_id TEXT,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS weekly_bonuses (
  week_key TEXT PRIMARY KEY,
  bonus_amount INTEGER NOT NULL,
  active_days INTEGER NOT NULL,
  claimed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_checkins_action_date ON checkins (action_id, checkin_date);
CREATE INDEX IF NOT EXISTS idx_checkins_date ON checkins (checkin_date);
CREATE INDEX IF NOT EXISTS idx_weight_logs_goal_date ON weight_logs (goal_id, log_date);
CREATE INDEX IF NOT EXISTS idx_milestones_goal ON milestones (goal_id);
CREATE INDEX IF NOT EXISTS idx_ledger_created ON ledger (created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
`;

export function migrate(db: Db): void {
  db.exec(SCHEMA_SQL);
}

export interface OpenDatabaseOptions {
  seed?: boolean;
  now?: Date;
}

export function openDatabase(dbPath?: string, options: OpenDatabaseOptions = {}): Db {
  const resolved = resolveDatabasePath(dbPath);
  if (resolved !== ':memory:') {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }
  const db = new Database(resolved);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  if (options.seed !== false) {
    seedDefaults(db, options.now);
  }
  return db;
}

export function getSetting(db: Db, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function setSetting(db: Db, key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

export function seedDefaults(db: Db, now: Date = new Date()): boolean {
  const row = db.prepare('SELECT COUNT(*) AS count FROM buckets').get() as { count: number };
  if (row.count > 0) return false;

  const createdAt = now.toISOString();
  const insertBucket = db.prepare(
    'INSERT INTO buckets (id, name, icon, color, balance, is_default, sort_order, archived, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, 0, ?)',
  );
  const insertGoal = db.prepare(
    "INSERT INTO goals (id, title, description, category, status, color, start_weight, target_weight, current_weight, stabilize_days_required, sort_order, created_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)",
  );
  const insertMilestone = db.prepare(
    'INSERT INTO milestones (id, goal_id, title, target_value, reward_shards, reward_amount, reward_bucket_id, is_major, completed, completed_at, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)',
  );
  const insertAction = db.prepare(
    'INSERT INTO actions (id, goal_id, title, reward_amount, bucket_id, max_per_day, archived, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
  );

  const run = db.transaction(() => {
    insertBucket.run('general', '综合额度', 'wallet', 'amber', 1, 0, createdAt);
    insertBucket.run('apparel', '衣服穿搭', 'shirt', 'indigo', 0, 1, createdAt);
    insertBucket.run('tech', '数码配置', 'cpu', 'sky', 0, 2, createdAt);
    insertBucket.run('lifestyle', '生活好物', 'sofa', 'emerald', 0, 3, createdAt);

    insertGoal.run(
      'goal-weight-demo',
      '健康减重目标',
      '通过稳定饮食与规律运动，逐步达到理想体重',
      'weight',
      'emerald',
      75,
      68,
      75,
      3,
      0,
      createdAt,
    );
    insertMilestone.run('milestone-weight-72', 'goal-weight-demo', '阶段一：稳定在 72kg', 72, 1, 100, 'general', 0, 0);
    insertMilestone.run('milestone-weight-70', 'goal-weight-demo', '阶段二：稳定在 70kg', 70, 2, 150, 'general', 0, 1);
    insertMilestone.run('milestone-weight-68', 'goal-weight-demo', '阶段三：稳定在 68kg', 68, 3, 300, 'general', 1, 2);

    insertGoal.run(
      'goal-project-demo',
      '个人核心项目推进',
      '把最重要的个人项目拆成阶段里程碑，稳步推进',
      'project',
      'indigo',
      null,
      null,
      null,
      3,
      1,
      createdAt,
    );
    insertMilestone.run('milestone-project-scope', 'goal-project-demo', '明确目标与范围', null, 1, 50, 'general', 0, 0);
    insertMilestone.run('milestone-project-build', 'goal-project-demo', '完成核心功能开发', null, 2, 100, 'general', 0, 1);
    insertMilestone.run('milestone-project-launch', 'goal-project-demo', '上线并复盘', null, 3, 200, 'general', 1, 2);

    insertAction.run('action-morning-move', 'goal-weight-demo', '晨间运动 30 分钟', 15, 'general', 1, 0, createdAt);
    insertAction.run('action-core-project', 'goal-project-demo', '推进核心项目 1 小时', 20, 'general', 2, 1, createdAt);
    insertAction.run('action-healthy-meal', 'goal-weight-demo', '健康饮食打卡', 10, 'lifestyle', 2, 2, createdAt);
  });

  run();
  return true;
}
