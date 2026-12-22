export type BucketColor = 'amber' | 'indigo' | 'emerald' | 'rose' | 'sky' | 'violet';
export type GoalCategory = 'weight' | 'project' | 'habit';
export type GoalStatus = 'active' | 'completed' | 'archived';
export type WishStatus = 'pending' | 'redeemed' | 'resisted';
export type ReviewStatus = 'idle' | 'pending_review' | 'approved' | 'rejected';
export type WeightVerificationStatus = 'pending' | 'verified' | 'rejected';
export type RadarCategory = 'urgent' | 'ops' | 'dev' | 'creative' | 'life';
export type RadarStatus = 'active' | 'waiting' | 'paused' | 'done';
export type RadarHealth = 'fresh' | 'attention' | 'quiet';
export type LedgerType =
  | 'checkin'
  | 'checkin_undo'
  | 'milestone'
  | 'weekly_bonus'
  | 'transfer'
  | 'redeem'
  | 'focus_task'
  | 'revenue'
  | 'escrow_release'
  | 'overflow_shard';

export interface Bucket {
  id: string;
  name: string;
  icon: string;
  color: BucketColor;
  balance: number; // integer CNY yuan >= 0
  isDefault: boolean;
  sortOrder: number;
  archived: boolean;
  createdAt: string;
}

export interface Milestone {
  id: string;
  goalId: string;
  title: string;
  targetValue: number | null; // for weight goals (kg)
  rewardShards: number;
  rewardAmount: number; // integer CNY yuan
  rewardBucketId: string;
  isMajor: boolean;
  completed: boolean;
  completedAt: string | null;
  reviewStatus: ReviewStatus;
  submittedAt: string | null;
  submissionNote: string;
  evidenceUrl: string;
  reviewNote: string;
  sortOrder: number;
}

export interface WeightStabilizationStatus {
  nextMilestoneId: string | null;
  nextMilestoneTitle: string | null;
  nextTargetWeight: number | null;
  consecutiveQualifyingDays: number;
  requiredDays: number;
}

export interface Goal {
  id: string;
  title: string;
  description: string;
  category: GoalCategory;
  status: GoalStatus;
  color: BucketColor;
  startWeight: number | null;
  targetWeight: number | null;
  currentWeight: number | null;
  stabilizeDaysRequired: number;
  sortOrder: number;
  createdAt: string;
  milestones: Milestone[];
  stabilization?: WeightStabilizationStatus;
}

export interface ActionItem {
  id: string;
  goalId: string | null;
  title: string;
  rewardAmount: number;
  bucketId: string;
  maxPerDay: number;
  archived: boolean;
  sortOrder: number;
  createdAt: string;
  todayCount: number;
  todayCheckinIds: string[];
}

export interface CheckinRecord {
  id: string;
  actionId: string;
  actionTitle?: string;
  checkinDate: string; // YYYY-MM-DD in Asia/Shanghai
  rewardAmount: number;
  bucketId: string;
  note: string;
  createdAt: string;
}

export interface WeightLog {
  id: string;
  goalId: string;
  logDate: string; // YYYY-MM-DD in Asia/Shanghai
  weightKg: number;
  note: string;
  hasPhoto: boolean;
  photoUrl: string | null;
  verificationStatus: WeightVerificationStatus;
  reviewNote: string;
  verifiedAt: string | null;
  createdAt: string;
}

export interface WishItem {
  id: string;
  title: string;
  price: number; // integer CNY yuan >= 0
  bucketId: string;
  shardsRequired: number; // integer >= 0
  coolingHours: number; // integer >= 0
  coolingUntil: string; // ISO timestamp
  imageUrl: string;
  productUrl: string;
  note: string;
  status: WishStatus;
  redeemedAt: string | null;
  resistedAt: string | null;
  createdAt: string;
}

export interface FocusTask {
  id: string;
  externalId: string;
  projectExternalId: string | null;
  projectTitle: string;
  title: string;
  priorityScore: number;
  isUrgent: boolean;
  dueAt: string | null;
  baseRewardAmount: number;
  starterBonusAmount: number;
  rewardShards: number;
  bucketId: string;
  source: string;
  reason: string;
  status: 'active' | 'pending_review' | 'completed' | 'archived';
  submittedAt: string | null;
  submissionNote: string;
  evidenceUrl: string;
  reviewNote: string;
  completedAt: string | null;
  updatedAt: string;
}

export interface RadarProject {
  id: string;
  externalId: string;
  title: string;
  category: RadarCategory;
  status: RadarStatus;
  heartbeatDays: number;
  daysSinceActivity: number;
  health: RadarHealth;
  lastActivityAt: string;
  summary: string;
  nextAction: string;
  sourceUrl: string;
  updatedAt: string;
}

export interface EscrowReward {
  id: string;
  sourceType: 'milestone' | 'focus_task';
  refId: string;
  summary: string;
  amount: number;
  bucketId: string;
  releaseAt: string;
  releasedAt: string | null;
  createdAt: string;
}

export interface UntrackedSpendRecord {
  id: string;
  amount: number;
  summary: string;
  occurredDate: string;
  freezeUntil: string;
  createdAt: string;
}

export interface LedgerEntry {
  id: string;
  type: LedgerType;
  amountDelta: number;
  shardsDelta: number;
  bucketId: string | null;
  refId: string | null;
  summary: string;
  createdAt: string;
}

export interface DailyActivityPoint {
  date: string; // YYYY-MM-DD
  checkinCount: number;
  earnedAmount: number;
}

export interface WeeklyBonusStatus {
  weekKey: string; // e.g. 2026-W52
  activeDays: number;
  requiredDays: number;
  bonusAmount: number;
  claimed: boolean;
}

export interface MonthlyBudgetStatus {
  monthKey: string; // YYYY-MM in Asia/Shanghai
  baseBudgetCap: number; // default 1000 CNY/month
  baseEarned: number; // base rewards earned this month (capped into cash, overflow -> shards)
  revenueEarned: number; // revenue commission earned this month (independent of base cap)
  overflowCredit: number; // accumulated overflow towards next bonus shard (1 shard per 150)
  overflowShardStep: number; // 150
}

export interface GameStats {
  totalBalance: number;
  escrowBalance: number;
  shardsBalance: number;
  totalEarned: number;
  totalRedeemedAmount: number;
  totalRedeemedCount: number;
  totalResistedAmount: number;
  totalResistedCount: number;
  currentStreakDays: number;
  todayEarned: number;
  todayCheckinCount: number;
  weeklyBonus: WeeklyBonusStatus;
  monthlyBudget: MonthlyBudgetStatus;
  redemptionFreezeUntil: string | null;
  recentActivity: DailyActivityPoint[];
}

export interface BootstrapResponse {
  today: string; // YYYY-MM-DD in Asia/Shanghai
  serverTime: string; // ISO
  authRequired: boolean;
  verifierEnabled: boolean;
  buckets: Bucket[];
  goals: Goal[];
  actions: ActionItem[];
  focusTasks: FocusTask[];
  radarProjects: RadarProject[];
  unreleasedEscrow: EscrowReward[];
  untrackedSpends: UntrackedSpendRecord[];
  wishes: WishItem[];
  weightLogs: WeightLog[];
  recentCheckins: CheckinRecord[];
  recentLedger: LedgerEntry[];
  stats: GameStats;
}

export interface AuthStatusResponse {
  authRequired: boolean;
  authenticated: boolean;
}

export interface CheckinMutationResponse {
  checkin: CheckinRecord;
  weeklyBonusAwarded: {
    weekKey: string;
    amount: number;
  } | null;
  bootstrap: BootstrapResponse;
}

export interface WeightLogMutationResponse {
  weightLog: WeightLog;
  unlockedMilestones: Milestone[];
  bootstrap: BootstrapResponse;
}

export interface MilestoneCompleteResponse {
  milestone: Milestone;
  bootstrap: BootstrapResponse;
}
