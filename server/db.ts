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
  review_status TEXT NOT NULL DEFAULT 'idle',
  submitted_at TEXT,
  submission_note TEXT NOT NULL DEFAULT '',
  evidence_url TEXT NOT NULL DEFAULT '',
  evidence_photo_path TEXT,
  evidence_photo_sha256 TEXT,
  evidence_photo_mime TEXT,
  review_note TEXT NOT NULL DEFAULT '',
  spec_json TEXT NOT NULL DEFAULT '{}',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS actions (
  id TEXT PRIMARY KEY,
  goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  reward_amount INTEGER NOT NULL CHECK (reward_amount >= 0),
  bucket_id TEXT NOT NULL REFERENCES buckets(id),
  max_per_day INTEGER NOT NULL DEFAULT 1 CHECK (max_per_day >= 1),
  checkin_policy TEXT NOT NULL DEFAULT 'instant',
  spec_json TEXT NOT NULL DEFAULT '{}',
  step_progress_date TEXT NOT NULL DEFAULT '',
  step_progress_json TEXT NOT NULL DEFAULT '[]',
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
  photo_path TEXT,
  photo_sha256 TEXT,
  photo_mime TEXT,
  verification_status TEXT NOT NULL DEFAULT 'verified',
  review_note TEXT NOT NULL DEFAULT '',
  verified_at TEXT,
  UNIQUE (goal_id, log_date)
);

CREATE TABLE IF NOT EXISTS wishes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  wish_type TEXT NOT NULL DEFAULT 'item',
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
  reflection_rating TEXT,
  reflection_note TEXT NOT NULL DEFAULT '',
  reflected_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('checkin', 'checkin_undo', 'milestone', 'weekly_bonus', 'transfer', 'redeem', 'focus_task', 'revenue', 'revenue_refund', 'escrow_release', 'overflow_shard')),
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

CREATE TABLE IF NOT EXISTS focus_tasks (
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
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending_review', 'completed', 'archived', 'dismissed')),
  dismissed_at TEXT,
  dismiss_reason TEXT NOT NULL DEFAULT '',
  dismiss_synced_at TEXT,
  submitted_at TEXT,
  submission_note TEXT NOT NULL DEFAULT '',
  evidence_url TEXT NOT NULL DEFAULT '',
  evidence_photo_path TEXT,
  evidence_photo_sha256 TEXT,
  evidence_photo_mime TEXT,
  review_note TEXT NOT NULL DEFAULT '',
  completed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS radar_projects (
  id TEXT PRIMARY KEY,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'ops',
  status TEXT NOT NULL DEFAULT 'active',
  heartbeat_days INTEGER NOT NULL DEFAULT 7 CHECK (heartbeat_days >= 1),
  days_since_activity INTEGER NOT NULL DEFAULT 0 CHECK (days_since_activity >= 0),
  health TEXT NOT NULL DEFAULT 'fresh',
  last_activity_at TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  next_action TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  agent_task_count INTEGER NOT NULL DEFAULT 0,
  human_task_count INTEGER NOT NULL DEFAULT 0,
  needs_clarification_count INTEGER NOT NULL DEFAULT 0,
  player_dismissed INTEGER NOT NULL DEFAULT 0,
  dismissed_at TEXT,
  dismiss_reason TEXT NOT NULL DEFAULT '',
  dismiss_synced_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS escrow_rewards (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL CHECK (source_type IN ('milestone', 'focus_task')),
  ref_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount >= 0),
  bucket_id TEXT NOT NULL REFERENCES buckets(id),
  release_at TEXT NOT NULL,
  released_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS verification_audits (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  action TEXT NOT NULL,
  evidence_type TEXT NOT NULL DEFAULT '',
  evidence_summary TEXT NOT NULL DEFAULT '',
  evidence_hash TEXT NOT NULL DEFAULT '',
  verified_by TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS untracked_spends (
  id TEXT PRIMARY KEY,
  external_id TEXT,
  amount INTEGER NOT NULL CHECK (amount >= 0),
  summary TEXT NOT NULL DEFAULT '',
  occurred_date TEXT NOT NULL,
  freeze_until TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS revenue_events (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('revenue', 'refund')),
  net_revenue INTEGER NOT NULL DEFAULT 0,
  commission_rate REAL NOT NULL DEFAULT 0,
  awarded_amount INTEGER NOT NULL DEFAULT 0,
  bucket_id TEXT REFERENCES buckets(id) ON DELETE SET NULL,
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (source, event_kind, external_id)
);
`;

function getTableColumns(db: Db, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function ensureColumn(db: Db, table: string, column: string, definition: string): void {
  const columns = getTableColumns(db, table);
  if (columns.has(column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
}

function migrateFocusTaskStatuses(db: Db): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'focus_tasks'")
    .get() as { sql: string | null } | undefined;
  const sql = row?.sql ?? '';
  const statusCheck = /CHECK\s*\(\s*status\s+IN\s*\(([^)]*)\)\s*\)/i.exec(sql);
  if (!statusCheck || /'dismissed'/i.test(statusCheck[1])) return;

  const tableNameMatch = /^(\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?)(?:"focus_tasks"|\[focus_tasks\]|`focus_tasks`|focus_tasks)/i;
  if (!tableNameMatch) return;

  const rebuiltSql = sql
    .replace(
      tableNameMatch,
      '$1focus_tasks_v41',
    )
    .replace(
      statusCheck[0],
      "CHECK (status IN ('active', 'pending_review', 'completed', 'archived', 'dismissed'))",
    );
  const indexRows = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'focus_tasks' AND sql IS NOT NULL",
    )
    .all() as Array<{ sql: string }>;

  db.transaction(() => {
    const oldColumns = (
      db.prepare('PRAGMA table_info(focus_tasks)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    db.exec('DROP TABLE IF EXISTS focus_tasks_v41');
    db.exec(rebuiltSql);
    const newColumns = new Set(
      (
        db.prepare('PRAGMA table_info(focus_tasks_v41)').all() as Array<{ name: string }>
      ).map((column) => column.name),
    );
    const columns = oldColumns
      .filter((name) => newColumns.has(name))
      .map((name) => `"${name.replace(/"/g, '""')}"`)
      .join(', ');
    db.exec(`INSERT INTO focus_tasks_v41 (${columns}) SELECT ${columns} FROM focus_tasks`);
    db.exec('DROP TABLE focus_tasks');
    db.exec('ALTER TABLE focus_tasks_v41 RENAME TO focus_tasks');
    for (const index of indexRows) {
      db.exec(index.sql);
    }
  })();
}

function migrateLedgerTypes(db: Db): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ledger'")
    .get() as { sql: string | null } | undefined;
  const sql = row?.sql ?? '';
  const requiredTypes = ['checkin', 'checkin_undo', 'milestone', 'weekly_bonus', 'transfer', 'redeem', 'focus_task', 'revenue', 'revenue_refund', 'escrow_release', 'overflow_shard'];
  if (requiredTypes.every((type) => sql.includes(`'${type}'`))) return;

  db.transaction(() => {
    db.exec('DROP TABLE IF EXISTS ledger_v2');
    db.exec(`
      CREATE TABLE ledger_v2 (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('checkin', 'checkin_undo', 'milestone', 'weekly_bonus', 'transfer', 'redeem', 'focus_task', 'revenue', 'revenue_refund', 'escrow_release', 'overflow_shard')),
        amount_delta INTEGER NOT NULL DEFAULT 0,
        shards_delta INTEGER NOT NULL DEFAULT 0,
        bucket_id TEXT REFERENCES buckets(id) ON DELETE SET NULL,
        ref_id TEXT,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    db.exec(`
      INSERT INTO ledger_v2 (id, type, amount_delta, shards_delta, bucket_id, ref_id, summary, created_at)
      SELECT id, type, amount_delta, shards_delta, bucket_id, ref_id, summary, created_at FROM ledger;
    `);
    db.exec('DROP TABLE ledger');
    db.exec('ALTER TABLE ledger_v2 RENAME TO ledger');
  })();
}

function migrateRevenueEventsSchema(db: Db): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'revenue_events'")
    .get() as { sql: string | null } | undefined;
  const sql = row?.sql ?? '';
  if (sql && !sql.includes('UNIQUE (source, event_kind, external_id)')) {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS revenue_events_v3');
      db.exec(`
        CREATE TABLE revenue_events_v3 (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          external_id TEXT,
          event_kind TEXT NOT NULL CHECK (event_kind IN ('revenue', 'refund')),
          net_revenue INTEGER NOT NULL DEFAULT 0,
          commission_rate REAL NOT NULL DEFAULT 0,
          awarded_amount INTEGER NOT NULL DEFAULT 0,
          bucket_id TEXT REFERENCES buckets(id) ON DELETE SET NULL,
          summary TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          UNIQUE (source, event_kind, external_id)
        );
      `);
      db.exec(`
        INSERT INTO revenue_events_v3 (id, source, external_id, event_kind, net_revenue, commission_rate, awarded_amount, bucket_id, summary, created_at)
        SELECT id, source, external_id, event_kind, net_revenue, commission_rate, awarded_amount, bucket_id, summary, created_at FROM revenue_events;
      `);
      db.exec('DROP TABLE revenue_events');
      db.exec('ALTER TABLE revenue_events_v3 RENAME TO revenue_events');
    })();
  }
  db.exec('DROP INDEX IF EXISTS idx_revenue_events_source_external');
}

function backfillLegacyLedgerRevenue(db: Db): void {
  const legacyRows = db
    .prepare(
      `SELECT l.id, l.amount_delta, l.bucket_id, l.ref_id, l.summary, l.created_at
       FROM ledger l
       WHERE l.type = 'revenue'
         AND l.amount_delta > 0
         AND NOT EXISTS (
           SELECT 1 FROM revenue_events r
           WHERE r.id = l.ref_id OR (r.source = 'legacy' AND r.external_id = ('legacy:' || l.id))
         )`,
    )
    .all() as Array<{
      id: string;
      amount_delta: number;
      bucket_id: string | null;
      ref_id: string | null;
      summary: string;
      created_at: string;
    }>;
  if (legacyRows.length === 0) return;
  const insert = db.prepare(
    "INSERT OR IGNORE INTO revenue_events (id, source, external_id, event_kind, net_revenue, commission_rate, awarded_amount, bucket_id, summary, created_at) VALUES (?, 'legacy', ?, 'revenue', ?, 0.12, ?, ?, ?, ?)",
  );
  db.transaction(() => {
    for (const row of legacyRows) {
      const estimatedGross = Math.round(row.amount_delta / 0.12);
      insert.run(
        row.ref_id || `legacy-rev-${row.id}`,
        `legacy:${row.id}`,
        estimatedGross,
        row.amount_delta,
        row.bucket_id,
        row.summary,
        row.created_at,
      );
    }
  })();
}

export function migrate(db: Db): void {
  db.exec(SCHEMA_SQL);
  migrateFocusTaskStatuses(db);
  ensureColumn(db, 'milestones', 'review_status', "review_status TEXT NOT NULL DEFAULT 'idle'");
  ensureColumn(db, 'milestones', 'submitted_at', 'submitted_at TEXT');
  ensureColumn(db, 'milestones', 'submission_note', "submission_note TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'milestones', 'evidence_url', "evidence_url TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'milestones', 'evidence_photo_path', 'evidence_photo_path TEXT');
  ensureColumn(db, 'milestones', 'evidence_photo_sha256', 'evidence_photo_sha256 TEXT');
  ensureColumn(db, 'milestones', 'evidence_photo_mime', 'evidence_photo_mime TEXT');
  ensureColumn(db, 'milestones', 'review_note', "review_note TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'milestones', 'spec_json', "spec_json TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'weight_logs', 'photo_path', 'photo_path TEXT');
  ensureColumn(db, 'weight_logs', 'photo_sha256', 'photo_sha256 TEXT');
  ensureColumn(db, 'weight_logs', 'photo_mime', 'photo_mime TEXT');
  ensureColumn(db, 'weight_logs', 'verification_status', "verification_status TEXT NOT NULL DEFAULT 'verified'");
  ensureColumn(db, 'weight_logs', 'review_note', "review_note TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'weight_logs', 'verified_at', 'verified_at TEXT');
  ensureColumn(db, 'wishes', 'wish_type', "wish_type TEXT NOT NULL DEFAULT 'item'");
  ensureColumn(db, 'wishes', 'reflection_rating', 'reflection_rating TEXT');
  ensureColumn(db, 'wishes', 'reflection_note', "reflection_note TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'wishes', 'reflected_at', 'reflected_at TEXT');
  ensureColumn(db, 'untracked_spends', 'external_id', 'external_id TEXT');
  ensureColumn(db, 'actions', 'checkin_policy', "checkin_policy TEXT NOT NULL DEFAULT 'instant'");
  ensureColumn(db, 'actions', 'spec_json', "spec_json TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'actions', 'step_progress_date', "step_progress_date TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'actions', 'step_progress_json', "step_progress_json TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'focus_tasks', 'owner_type', "owner_type TEXT NOT NULL DEFAULT 'human'");
  ensureColumn(db, 'focus_tasks', 'readiness', "readiness TEXT NOT NULL DEFAULT 'actionable'");
  ensureColumn(db, 'focus_tasks', 'spec_json', "spec_json TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'focus_tasks', 'step_progress_json', "step_progress_json TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'focus_tasks', 'snoozed_until', 'snoozed_until TEXT');
  ensureColumn(db, 'focus_tasks', 'snooze_count', 'snooze_count INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'focus_tasks', 'dismissed_at', 'dismissed_at TEXT');
  ensureColumn(db, 'focus_tasks', 'dismiss_reason', "dismiss_reason TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'focus_tasks', 'dismiss_synced_at', 'dismiss_synced_at TEXT');
  ensureColumn(db, 'focus_tasks', 'player_restored', 'player_restored INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'focus_tasks', 'evidence_photo_path', 'evidence_photo_path TEXT');
  ensureColumn(db, 'focus_tasks', 'evidence_photo_sha256', 'evidence_photo_sha256 TEXT');
  ensureColumn(db, 'focus_tasks', 'evidence_photo_mime', 'evidence_photo_mime TEXT');
  ensureColumn(db, 'radar_projects', 'agent_task_count', 'agent_task_count INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'radar_projects', 'human_task_count', 'human_task_count INTEGER NOT NULL DEFAULT 0');
  ensureColumn(
    db,
    'radar_projects',
    'needs_clarification_count',
    'needs_clarification_count INTEGER NOT NULL DEFAULT 0',
  );
  ensureColumn(db, 'radar_projects', 'player_dismissed', 'player_dismissed INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'radar_projects', 'dismissed_at', 'dismissed_at TEXT');
  ensureColumn(db, 'radar_projects', 'dismiss_reason', "dismiss_reason TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'radar_projects', 'dismiss_synced_at', 'dismiss_synced_at TEXT');
  migrateLedgerTypes(db);
  migrateRevenueEventsSchema(db);
  backfillLegacyLedgerRevenue(db);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_checkins_action_date ON checkins (action_id, checkin_date);
    CREATE INDEX IF NOT EXISTS idx_checkins_date ON checkins (checkin_date);
    CREATE INDEX IF NOT EXISTS idx_weight_logs_goal_date ON weight_logs (goal_id, log_date);
    CREATE INDEX IF NOT EXISTS idx_milestones_goal ON milestones (goal_id);
    CREATE INDEX IF NOT EXISTS idx_ledger_created ON ledger (created_at);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_weight_logs_photo_sha ON weight_logs (photo_sha256) WHERE photo_sha256 IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_focus_tasks_external ON focus_tasks (external_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_radar_projects_external ON radar_projects (external_id);
    CREATE INDEX IF NOT EXISTS idx_escrow_unreleased ON escrow_rewards (released_at, release_at);
    CREATE INDEX IF NOT EXISTS idx_verification_audits_target ON verification_audits (target_type, target_id);
    CREATE INDEX IF NOT EXISTS idx_untracked_spends_created ON untracked_spends (created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_untracked_spends_external ON untracked_spends (external_id) WHERE external_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_revenue_events_source_kind_external ON revenue_events (source, event_kind, external_id) WHERE external_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_revenue_events_created ON revenue_events (created_at);
  `);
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
    "INSERT INTO milestones (id, goal_id, title, target_value, reward_shards, reward_amount, reward_bucket_id, is_major, completed, completed_at, spec_json, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)",
  );
  const insertAction = db.prepare(
    'INSERT INTO actions (id, goal_id, title, reward_amount, bucket_id, max_per_day, checkin_policy, spec_json, step_progress_date, step_progress_json, archived, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, \'\', \'[]\', 0, ?, ?)',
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
    const weightSpec = JSON.stringify({
      instruction: '连续三天早晨空腹称重并记录。',
      steps: ['睡前准备体重秤', '晨起空腹称重', '记录体重与照片'],
      doneCriteria: '三天体重均不超过阶段目标。',
      estimateMinutes: 5,
      proofHint: '提交连续三天的称重记录。',
      contextTag: 'life',
    });
    insertMilestone.run('milestone-weight-72', 'goal-weight-demo', '阶段一：稳定在 72kg', 72, 1, 100, 'general', 0, weightSpec, 0);
    insertMilestone.run('milestone-weight-70', 'goal-weight-demo', '阶段二：稳定在 70kg', 70, 2, 150, 'general', 0, weightSpec, 1);
    insertMilestone.run('milestone-weight-68', 'goal-weight-demo', '阶段三：稳定在 68kg', 68, 3, 200, 'general', 1, weightSpec, 2);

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
    insertMilestone.run(
      'milestone-project-scope',
      'goal-project-demo',
      '明确目标与范围',
      null,
      1,
      80,
      'general',
      0,
      JSON.stringify({
        instruction: '写出一页目标范围和边界。',
        steps: ['列出目标', '列出不做的事项', '确认验收标准'],
        doneCriteria: '范围说明已完成且边界清晰。',
        estimateMinutes: 60,
        proofHint: '提交范围说明链接或摘要。',
        contextTag: 'desk',
      }),
      0,
    );
    insertMilestone.run(
      'milestone-project-build',
      'goal-project-demo',
      '完成核心功能开发',
      null,
      2,
      100,
      'general',
      0,
      JSON.stringify({
        instruction: '完成核心功能并通过验收。',
        steps: ['实现功能', '补充测试', '完成自测'],
        doneCriteria: '核心功能可用且测试通过。',
        estimateMinutes: 240,
        proofHint: '提交测试结果或演示链接。',
        contextTag: 'desk',
      }),
      1,
    );
    insertMilestone.run(
      'milestone-project-launch',
      'goal-project-demo',
      '上线并复盘',
      null,
      3,
      200,
      'general',
      1,
      JSON.stringify({
        instruction: '完成上线并输出复盘。',
        steps: ['执行上线检查', '发布', '整理复盘'],
        doneCriteria: '功能已上线且有复盘记录。',
        estimateMinutes: 90,
        proofHint: '提交上线链接和复盘摘要。',
        contextTag: 'any',
      }),
      2,
    );

    insertAction.run(
      'action-morning-move',
      'goal-weight-demo',
      '晨间运动 30 分钟',
      15,
      'general',
      1,
      'instant',
      JSON.stringify({
        instruction: '完成 30 分钟晨间运动。',
        steps: ['热身 5 分钟', '主训练 20 分钟', '放松 5 分钟'],
        doneCriteria: '完成 30 分钟且身体无不适。',
        estimateMinutes: 30,
        proofHint: '记录运动内容或强度。',
        contextTag: 'life',
      }),
      0,
      createdAt,
    );
    insertAction.run(
      'action-core-project',
      'goal-project-demo',
      '推进核心项目 1 小时',
      15,
      'general',
      2,
      'instant',
      JSON.stringify({
        instruction: '推进核心项目至少 1 小时。',
        steps: ['写下一个具体任务', '专注执行 1 小时', '记录完成结果'],
        doneCriteria: '完成一个可验证的项目任务。',
        estimateMinutes: 60,
        proofHint: '记录推进的任务编号。',
        contextTag: 'desk',
      }),
      1,
      createdAt,
    );
    insertAction.run(
      'action-healthy-meal',
      'goal-weight-demo',
      '健康饮食打卡',
      10,
      'lifestyle',
      2,
      'instant',
      JSON.stringify({
        instruction: '完成一餐健康饮食记录。',
        steps: ['拍照记录餐食', '写下主要食材'],
        doneCriteria: '记录一餐内容且分量适度。',
        estimateMinutes: 5,
        proofHint: '记录餐食内容或感受。',
        contextTag: 'life',
      }),
      2,
      createdAt,
    );
  });

  run();
  return true;
}
