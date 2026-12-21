export type BucketColor = 'amber' | 'indigo' | 'emerald' | 'rose' | 'sky' | 'violet';
export type GoalCategory = 'weight' | 'project' | 'habit';
export type GoalStatus = 'active' | 'completed' | 'archived';
export type WishStatus = 'pending' | 'redeemed' | 'resisted';
export type LedgerType =
  | 'checkin'
  | 'checkin_undo'
  | 'milestone'
  | 'weekly_bonus'
  | 'transfer'
  | 'redeem';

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

export interface GameStats {
  totalBalance: number;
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
  recentActivity: DailyActivityPoint[];
}

export interface BootstrapResponse {
  today: string; // YYYY-MM-DD in Asia/Shanghai
  serverTime: string; // ISO
  authRequired: boolean;
  buckets: Bucket[];
  goals: Goal[];
  actions: ActionItem[];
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
