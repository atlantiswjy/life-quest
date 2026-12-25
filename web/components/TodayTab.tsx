import {
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  HeartHandshake,
  Hourglass,
  Plus,
  Radar,
  Scale,
  ShieldCheck,
  TrendingUp,
  Zap,
} from "lucide-react";
import { useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import type { ActionItem, FocusTask, Goal, RadarHealth, RadarProject, TaskContextTag, TaskSpec } from "../../shared/types";
import { rest } from "../api";
import { enqueueMutation, isNetworkError, isOffline } from "../offlineQueue";
import { useApp, useNow } from "../store";
import {
  bucketById,
  bucketColorClass,
  cn,
  compressImageFile,
  formatShortDateTime,
  formatWeight,
  parseDateKey,
  parseWeight,
  sortByOrder,
  toDateKey,
  yuan,
} from "../utils";
import { ActionFormModal } from "./ActionFormModal";
import { BucketBadge } from "./BucketBadge";
import { CopyPromptButton } from "./CopyPromptButton";
import { EvidencePhotoInput, type EvidencePhotoInputHandle } from "./EvidencePhotoInput";
import { Modal } from "./Modal";
import { TransferModal } from "./TransferModal";

const RADAR_GROUPS: Array<{ health: RadarHealth; label: string; dot: string }> = [
  { health: "fresh", label: "活跃", dot: "bg-emerald-500" },
  { health: "attention", label: "待关注", dot: "bg-amber-500" },
  { health: "quiet", label: "静默", dot: "bg-stone-400 dark:bg-slate-500" },
];

type SceneFilter = "all" | "desk" | "life";

const SCENE_OPTIONS: Array<{ id: SceneFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "desk", label: "电脑可做" },
  { id: "life", label: "生活健身" },
];

const FOCUS_DISMISS_REASONS = ["已弃用项目", "已改方向", "无需再做"];
const PROJECT_DISMISS_REASONS = ["项目已弃用", "暂不推进", "已换方向"];

const NEW_ACTION_PROMPT = "我想新增一个日常行动：【填内容】，帮我定具体步骤、过关标准和奖励额度";

/** `any` (and a missing tag) belong to both scenes. */
const matchesScene = (tag: TaskContextTag | undefined, scene: SceneFilter) => {
  if (scene === "all") return true;
  if (!tag || tag === "any") return true;
  return tag === scene;
};

const toggleIndex = (indexes: number[], index: number) =>
  indexes.includes(index) ? indexes.filter((value) => value !== index) : [...indexes, index].sort((a, b) => a - b);

const checkedStepNote = (spec: TaskSpec, indexes: number[]) =>
  (spec.steps ?? []).filter((_, index) => indexes.includes(index)).join("；");

const isSnoozed = (task: FocusTask, now: number) => {
  if (!task.snoozedUntil) return false;
  const until = Date.parse(task.snoozedUntil);
  return Number.isFinite(until) && until > now;
};

const readinessRank = (task: FocusTask) => (task.readiness === "actionable" ? 0 : 1);

const isSafePublicLink = (raw: string | undefined | null): boolean => {
  const value = (raw ?? "").trim();
  if (!value) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!host || host === "localhost" || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host)) {
      return false;
    }
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)) {
      return false;
    }
    if (host === "::1" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
};

export function TodayTab() {
  const { data, setBootstrap, toast, toastMany, notifyError } = useApp();
  const now = useNow(60000);
  const [actionModal, setActionModal] = useState<{ action?: ActionItem } | null>(null);
  const [transferTarget, setTransferTarget] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const [popping, setPopping] = useState<Record<string, number>>({});
  const [scene, setScene] = useState<SceneFilter>("all");
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [noteText, setNoteText] = useState("");
  const [evidenceText, setEvidenceText] = useState("");
  const [stepBusyId, setStepBusyId] = useState<string | null>(null);

  const { stats, actions, goals, buckets, recentCheckins } = data;
  const verifierEnabled = data.verifierEnabled;
  const activeBuckets = useMemo(() => sortByOrder(buckets).filter((bucket) => !bucket.archived), [buckets]);
  const goalsById = useMemo(() => new Map(goals.map((goal) => [goal.id, goal])), [goals]);
  const activeActions = useMemo(
    () =>
      sortByOrder(actions).filter((action) => {
        if (action.archived) return false;
        if (!action.goalId) return true;
        const linkedGoal = goalsById.get(action.goalId);
        return !linkedGoal || linkedGoal.status === "active";
      }),
    [actions, goalsById],
  );
  const todayCheckins = recentCheckins.filter((checkin) => checkin.checkinDate === data.today);
  const weightGoal = goals.find((goal) => goal.category === "weight" && goal.status === "active");
  const { weeklyBonus } = stats;
  const monthlyBudget = stats.monthlyBudget;
  const freezeActive = stats.redemptionFreezeUntil ? Date.parse(stats.redemptionFreezeUntil) > now : false;

  const { focusTasks, snoozedTasks, dismissedTasks, hasFocusTasks } = useMemo(() => {
    const live = data.focusTasks.filter((task) => task.status === "active" || task.status === "pending_review");
    const snoozed = live
      .filter((task) => isSnoozed(task, now))
      .sort((a, b) => Date.parse(a.snoozedUntil ?? "") - Date.parse(b.snoozedUntil ?? ""));
    const active = live
      // Agent-owned tasks belong in Project Radar, not in today's human focus list.
      .filter((task) => task.ownerType !== "agent" && !isSnoozed(task, now))
      .filter((task) => matchesScene(task.spec?.contextTag, scene))
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === "active" ? -1 : 1;
        if (readinessRank(a) !== readinessRank(b)) return readinessRank(a) - readinessRank(b);
        if (a.isUrgent !== b.isUrgent) return a.isUrgent ? -1 : 1;
        return b.priorityScore - a.priorityScore;
      });
    const activeOnly = active.filter((task) => task.status === "active").slice(0, 3);
    const pendingOnly = active.filter((task) => task.status === "pending_review");
    const dismissed = data.focusTasks
      .filter((task) => task.status === "dismissed")
      .filter((task) => task.ownerType !== "agent")
      .filter((task) => matchesScene(task.spec?.contextTag, scene))
      .sort((a, b) => Date.parse(b.dismissedAt ?? b.updatedAt ?? "") - Date.parse(a.dismissedAt ?? a.updatedAt ?? ""));
    return {
      focusTasks: [...activeOnly, ...pendingOnly],
      snoozedTasks: snoozed,
      dismissedTasks: dismissed,
      hasFocusTasks: live.some((task) => task.ownerType !== "agent") || dismissed.length > 0,
    };
  }, [data.focusTasks, now, scene]);

  const groups = useMemo(() => {
    const byGoal = new Map<string, { goal: Goal | null; items: ActionItem[] }>();
    for (const action of activeActions.filter((item) => matchesScene(item.spec?.contextTag, scene))) {
      const key = action.goalId ?? "__none";
      if (!byGoal.has(key)) byGoal.set(key, { goal: action.goalId ? (goalsById.get(action.goalId) ?? null) : null, items: [] });
      byGoal.get(key)!.items.push(action);
    }
    return [...byGoal.values()];
  }, [activeActions, goalsById, scene]);

  const handleCheckin = async (action: ActionItem, originKey: string, note?: string, evidenceUrl?: string) => {
    if (pendingId) return;
    const trimmed = (note ?? "").trim();
    const trimmedEvidence = (evidenceUrl ?? "").trim();
    if (action.checkinPolicy === "note" && trimmed.length < 2) {
      toast({ kind: "info", title: "先写一句今天具体完成了什么" });
      return;
    }
    if (action.checkinPolicy === "evidence" && !isSafePublicLink(trimmedEvidence)) {
      toast({ kind: "info", title: "请填写有效的公开成果链接" });
      return;
    }
    setPendingId(action.id);
    if (isOffline()) {
      if (action.checkinPolicy !== "instant") {
        toast({ kind: "info", title: "这项需要填写说明或链接，联网后再提交", detail: action.title });
        setPendingId(null);
        return;
      }
      enqueueMutation({ kind: "checkin", actionId: action.id, date: data.today || undefined });
      toast({ kind: "info", title: "已暂存，联网后自动同步", detail: action.title });
      setPendingId(null);
      return;
    }
    try {
      const result = await rest.checkin(action.id, {
        ...(data.today ? { date: data.today } : {}),
        ...(trimmed ? { note: trimmed } : {}),
        ...(trimmedEvidence ? { evidenceUrl: trimmedEvidence } : {}),
      });
      setBootstrap(result.bootstrap);
      setPopping((current) => ({ ...current, [originKey]: Date.now() }));
      if (noteFor === action.id) {
        setNoteFor(null);
        setNoteText("");
        setEvidenceText("");
      }
      toast({ kind: "reward", title: `+${yuan(action.rewardAmount)}`, detail: `${action.title} · 已存入 ${bucketById(buckets, action.bucketId)?.name ?? ""}` });
      if (result.weeklyBonusAwarded) {
        toast({
          kind: "weekly",
          title: `周全勤奖 +${yuan(result.weeklyBonusAwarded.amount)}`,
          detail: "本周活跃满 5 天，额外奖励已到账",
        });
      }
    } catch (error) {
      if (isNetworkError(error)) {
        if (action.checkinPolicy === "instant") {
          enqueueMutation({ kind: "checkin", actionId: action.id, date: data.today || undefined });
          toast({ kind: "info", title: "已暂存，联网后自动同步", detail: action.title });
        } else {
          toast({ kind: "info", title: "网络不稳，请联网后再提交", detail: action.title });
        }
      } else {
        notifyError(error);
      }
    } finally {
      setPendingId(null);
    }
  };

  const handleUndo = async (checkinId: string, actionTitle?: string) => {
    if (undoingId) return;
    setUndoingId(checkinId);
    try {
      const result = await rest.undoCheckin(checkinId);
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: "已撤回", detail: actionTitle });
    } catch (error) {
      notifyError(error);
    } finally {
      setUndoingId(null);
    }
  };

  const handleToggleActionStep = async (action: ActionItem, index: number) => {
    if (stepBusyId) return;
    const next = toggleIndex(action.completedStepIndexes ?? [], index);
    setStepBusyId(action.id);
    try {
      const result = await rest.saveActionSteps(action.id, next);
      setBootstrap(result.bootstrap);
      if (noteFor === action.id) setNoteText(checkedStepNote(action.spec, next));
    } catch (error) {
      notifyError(error);
    } finally {
      setStepBusyId(null);
    }
  };

  const openNoteBar = (action: ActionItem) => {
    if (noteFor === action.id) {
      setNoteFor(null);
      setNoteText("");
      return;
    }
    setNoteFor(action.id);
    setNoteText(checkedStepNote(action.spec, action.completedStepIndexes ?? []));
  };

  const pendingReviewTotal = stats.pendingReviewSummary?.total ?? 0;

  return (
    <div className="space-y-4 lg:grid lg:grid-cols-12 lg:items-start lg:gap-6 lg:space-y-0">
      <div className="space-y-4 lg:col-span-7 lg:space-y-5 xl:col-span-8">
      <section className="relative overflow-hidden rounded-[28px] bg-gradient-to-br from-amber-400 via-amber-500 to-orange-500 p-5 text-white shadow-[0_18px_40px_-18px_rgb(245_158_11/0.9)]">
        <div className="pointer-events-none absolute -right-10 -top-10 size-40 rounded-full bg-white/15 blur-2xl" />
        <div className="pointer-events-none absolute -bottom-14 -left-6 size-44 rounded-full bg-orange-300/30 blur-2xl" />
        <div className="relative">
          <div className="flex items-start justify-between">
            <div>
              <p className="text-xs font-semibold tracking-wide text-white/80">可用额度</p>
              <p className="tnum mt-1 text-[44px] font-black leading-none tracking-tight">{yuan(stats.totalBalance)}</p>
            </div>
            <span className="flex items-center gap-1.5 rounded-full bg-white/20 px-3 py-1.5 text-sm font-bold backdrop-blur">
              <span className="text-base leading-none">◆</span>
              {stats.shardsBalance} 碎片
            </span>
          </div>
          {stats.totalResistedAmount > 0 && (
            <p className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-white/20 px-3 py-1 text-xs font-semibold backdrop-blur">
              <ShieldCheck size={14} aria-hidden />
              已忍住省下 {yuan(stats.totalResistedAmount)}
            </p>
          )}
          {monthlyBudget && (
            <div className="mt-3 rounded-2xl bg-white/15 px-3 py-2.5 backdrop-blur">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold">
                <span className="text-white/85">本月基础额度</span>
                <span className="tnum font-bold text-white">
                  {yuan(monthlyBudget.baseEarned)} / {yuan(monthlyBudget.baseBudgetCap)}
                </span>
              </div>
              <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-white/25">
                <div
                  className="h-full rounded-full bg-white transition-all"
                  style={{
                    width: `${Math.min(100, Math.round((monthlyBudget.baseEarned / Math.max(1, monthlyBudget.baseBudgetCap)) * 100))}%`,
                  }}
                />
              </div>
              {(monthlyBudget.revenueEarned > 0 || stats.escrowBalance > 0 || monthlyBudget.overflowCredit > 0) && (
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-semibold text-white/85">
                  {monthlyBudget.revenueEarned > 0 && <span className="tnum">营收抽成 +{yuan(monthlyBudget.revenueEarned)}</span>}
                  {stats.escrowBalance > 0 && <span className="tnum">托管待解冻 {yuan(stats.escrowBalance)}</span>}
                  {monthlyBudget.overflowCredit > 0 && (
                    <span className="tnum">
                      超额效率积攒 {yuan(monthlyBudget.overflowCredit)}/{yuan(monthlyBudget.overflowShardStep)} → +1 碎片
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
          <div className="-mx-1 mt-4 flex gap-2 overflow-x-auto px-1 pb-1 no-scrollbar sm:mx-0 sm:grid sm:grid-cols-2 sm:gap-2.5 sm:overflow-visible sm:px-0 sm:pb-0 xl:grid-cols-4">
            {activeBuckets.map((bucket) => {
              const anyPositive = activeBuckets.some((item) => item.balance > 0);
              const showTransfer = anyPositive ? bucket.balance > 0 : bucket.isDefault;
              return (
                <div key={bucket.id} className="flex min-w-[150px] shrink-0 items-center justify-between gap-2 rounded-2xl bg-white/95 px-3 py-2.5 text-stone-900 shadow-sm sm:min-w-0 dark:bg-slate-900/80 dark:text-white">
                  <div className="min-w-0">
                    <p className="truncate text-xs font-medium text-stone-500 dark:text-slate-400">{bucket.name}</p>
                    <p className="tnum text-sm font-bold">{yuan(bucket.balance)}</p>
                  </div>
                  {showTransfer && (
                    <button
                      type="button"
                      onClick={() => setTransferTarget(bucket.id)}
                      className="press shrink-0 rounded-full bg-amber-100 px-2.5 py-1 text-[11px] font-bold text-amber-700 hover:bg-amber-200/80 dark:bg-amber-400/20 dark:text-amber-300"
                    >
                      划转
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <div className="space-y-4 lg:hidden">
        <RealOutcomesStrip />
        <WeeklyRhythmCard />
      </div>

      {stats.recovery?.needsRecovery && <RecoveryCard />}

      {pendingReviewTotal > 0 && (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-2xl bg-stone-100/80 px-4 py-2.5 text-xs font-semibold text-stone-500 dark:bg-slate-800/60 dark:text-slate-400">
          <Hourglass size={13} className="shrink-0 text-amber-500 dark:text-amber-300" aria-hidden />
          <span>有 {pendingReviewTotal} 项等待核验 · 每 5 分钟自动核验（代码/看板自动核实，外部任务附截图自动识图放行）</span>
        </p>
      )}

      {freezeActive && stats.redemptionFreezeUntil && (
        <p className="flex items-center gap-2 rounded-2xl bg-amber-50 px-4 py-3 text-xs font-semibold text-amber-700 dark:bg-amber-400/10 dark:text-amber-300">
          <Clock size={14} aria-hidden />
          账目核对冷静中，至 {formatShortDateTime(stats.redemptionFreezeUntil)} 恢复兑换
        </p>
      )}

      {(hasFocusTasks || groups.length > 0) && (
        <div className="flex items-center justify-between gap-2 px-1">
          <span className="text-xs font-semibold text-stone-400 dark:text-slate-500">场景</span>
          <div className="card-soft flex gap-1 rounded-2xl p-1" role="tablist" aria-label="场景筛选">
            {SCENE_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                role="tab"
                aria-selected={scene === option.id}
                onClick={() => setScene(option.id)}
                className={cn(
                  "press rounded-xl px-2.5 py-1 text-xs font-semibold transition-colors",
                  scene === option.id
                    ? "bg-white text-stone-900 shadow-card dark:bg-slate-900 dark:text-white"
                    : "text-stone-500 hover:text-stone-800 dark:text-slate-400 dark:hover:text-slate-100",
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {hasFocusTasks && (
        <FocusTaskList tasks={focusTasks} snoozedTasks={snoozedTasks} dismissedTasks={dismissedTasks} />
      )}

      {weightGoal && (
        <div className="lg:hidden">
          <WeightQuickLog goal={weightGoal} />
        </div>
      )}

      <section className="space-y-3">
        <header className="flex items-center justify-between px-1">
          <h2 className="text-base font-bold">今日行动</h2>
          {verifierEnabled ? (
            <CopyPromptButton text={NEW_ACTION_PROMPT} label="提议新行动" className="text-amber-600 dark:text-amber-300" />
          ) : (
            <button type="button" onClick={() => setActionModal({})} className="press flex items-center gap-1 text-sm font-bold text-amber-600 dark:text-amber-300">
              <Plus size={16} aria-hidden /> 新建行动
            </button>
          )}
        </header>
        {groups.length === 0 && (
          <div className="card px-5 py-8 text-center text-sm text-stone-500 dark:text-slate-400">
            {scene === "all"
              ? verifierEnabled
                ? "还没有行动，直接跟我说想要什么日常行动，我来帮你定"
                : "还没有行动，点「新建行动」开始攒额度吧"
              : "这个场景下暂时没有行动"}
          </div>
        )}
        {groups.map((group) => (
          <div key={group.goal?.id ?? "__none"} className="space-y-2">
            {group.goal && (
              <p className="flex items-center gap-1.5 px-1 text-xs font-bold text-stone-500 dark:text-slate-400">
                <span className={`size-2 rounded-full bucket-solid ${bucketColorClass(group.goal.color)}`} />
                {group.goal.title}
              </p>
            )}
            <div className="space-y-2 md:grid md:grid-cols-2 md:gap-3 md:space-y-0">
            {group.items.map((action) => {
              const bucket = bucketById(buckets, action.bucketId);
              const done = action.todayCount;
              const capped = done >= action.maxPerDay;
              const spec = action.spec ?? {};
              const steps = spec.steps ?? [];
              const showSteps = steps.length >= 2 && !capped;
              const needsNote = action.checkinPolicy !== "instant";
              const completedIndexes = action.completedStepIndexes ?? [];
              const noteOpen = noteFor === action.id;
              const latestTodayCheckinId =
                action.todayCheckinIds[action.todayCheckinIds.length - 1] ??
                todayCheckins.find((item) => item.actionId === action.id)?.id;
              const busy = pendingId === action.id;
              return (
                <div key={action.id} className="card relative px-4 py-3.5">
                  <div className="flex items-center gap-3">
                  {popping[`${action.id}_${done}`] && (
                    <span key={popping[`${action.id}_${done}`]} className="tnum pointer-events-none absolute right-4 top-1 animate-float-up text-sm font-black text-emerald-600 dark:text-emerald-300">
                      +{yuan(action.rewardAmount)}
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[15px] font-semibold">{action.title}</p>
                    {spec.instruction && (
                      <p className="mt-1 text-xs leading-relaxed text-stone-500 dark:text-slate-400">{spec.instruction}</p>
                    )}
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      {bucket && <BucketBadge bucket={bucket} />}
                      <span className="chip bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">+{yuan(action.rewardAmount)}</span>
                      <span className="tnum text-xs text-stone-400 dark:text-slate-500">{done}/{action.maxPerDay}</span>
                      {spec.estimateMinutes ? (
                        <span className="chip bg-stone-100 text-stone-500 dark:bg-slate-700/70 dark:text-slate-300">
                          约 {spec.estimateMinutes} 分钟
                        </span>
                      ) : null}
                    </div>
                    {spec.doneCriteria && (
                      <p className="mt-1 text-[11px] text-stone-400 dark:text-slate-500">过关标准：{spec.doneCriteria}</p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {latestTodayCheckinId && (
                      <button
                        type="button"
                        onClick={() => handleUndo(latestTodayCheckinId, action.title)}
                        disabled={undoingId === latestTodayCheckinId}
                        className="press rounded-xl border border-stone-200 px-2.5 py-1.5 text-xs font-semibold text-stone-500 hover:bg-stone-100 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700/70"
                      >
                        撤回
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        if (needsNote && !capped) {
                          openNoteBar(action);
                          return;
                        }
                        void handleCheckin(action, `${action.id}_${done + 1}`);
                      }}
                      disabled={capped || busy}
                      aria-label={capped ? "今日已完成" : needsNote ? `写一句说明并打卡 ${action.title}` : `打卡 ${action.title}`}
                      className={cn(
                        "press grid size-12 shrink-0 place-items-center rounded-2xl transition-all",
                        capped
                          ? "bg-emerald-500 text-white"
                          : "bg-stone-100 text-stone-700 hover:bg-emerald-50 hover:text-emerald-600 dark:bg-slate-700/70 dark:text-slate-200 dark:hover:bg-emerald-500/20",
                      )}
                    >
                      {busy ? <Zap size={20} className="animate-pulse" aria-hidden /> : <Check size={22} strokeWidth={3} aria-hidden />}
                    </button>
                  </div>
                  </div>
                  {showSteps && (
                    <ul className="mt-2.5 space-y-1 border-t border-stone-100 pt-2.5 dark:border-slate-700/60">
                      {steps.map((step, index) => (
                        <li key={index}>
                          <label className="flex cursor-pointer items-start gap-2 text-xs text-stone-600 dark:text-slate-300">
                            <input
                              type="checkbox"
                              checked={completedIndexes.includes(index)}
                              disabled={stepBusyId === action.id}
                              onChange={() => void handleToggleActionStep(action, index)}
                              className="mt-0.5 size-4 shrink-0 accent-emerald-500"
                            />
                            <span className={cn(completedIndexes.includes(index) && "text-stone-400 line-through dark:text-slate-500")}>
                              {step}
                            </span>
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                  {noteOpen && !capped && (
                    <div className="mt-2.5 space-y-2">
                      {action.checkinPolicy === "evidence" && (
                        <input
                          value={evidenceText}
                          autoFocus
                          onChange={(event) => setEvidenceText(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              void handleCheckin(action, `${action.id}_${done + 1}`, noteText, evidenceText);
                            }
                          }}
                          placeholder="粘贴公开成果链接（必填，https://...）"
                          aria-label="公开成果链接"
                          className="input w-full py-2 text-sm"
                        />
                      )}
                      <div className="flex gap-2">
                        <input
                          value={noteText}
                          autoFocus={action.checkinPolicy !== "evidence"}
                          onChange={(event) => setNoteText(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              void handleCheckin(action, `${action.id}_${done + 1}`, noteText, evidenceText);
                            }
                          }}
                          placeholder={spec.proofHint || "简短写一句今天具体完成了什么"}
                          aria-label="今天具体完成了什么"
                          className="input min-w-0 flex-1 py-2 text-sm"
                        />
                        <button
                          type="button"
                          className="btn-emerald min-h-9 shrink-0 px-3 text-xs"
                          onClick={() => void handleCheckin(action, `${action.id}_${done + 1}`, noteText, evidenceText)}
                          disabled={busy}
                        >
                          打卡
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            </div>
          </div>
        ))}
      </section>
      </div>

      <div className="space-y-4 lg:col-span-5 lg:space-y-5 lg:sticky lg:top-6 xl:col-span-4">
      <div className="hidden lg:block">
        <RealOutcomesStrip />
      </div>
      <div className="hidden lg:block">
        <WeeklyRhythmCard />
      </div>
      {weightGoal && (
        <div className="hidden lg:block">
          <WeightQuickLog goal={weightGoal} />
        </div>
      )}

      <WeeklyRecapCard />

      <ProjectRadar projects={data.radarProjects} syncStale={Boolean(stats.syncHealth?.stale)} />
      </div>

      {transferTarget !== null && <TransferModal fromId={transferTarget || undefined} onClose={() => setTransferTarget(null)} />}
      {actionModal && <ActionFormModal action={actionModal.action} onClose={() => setActionModal(null)} />}
    </div>
  );
}

function WeeklyRhythmCard() {
  const { data } = useApp();
  const now = useNow(60000);
  const { stats } = data;
  const { weeklyBonus } = stats;

  const weekDays = useMemo(() => {
    const todayDate = parseDateKey(data.today || toDateKey(new Date(now)));
    const weekday = (todayDate.getDay() + 6) % 7;
    return Array.from({ length: 7 }, (_, index) => {
      const date = new Date(todayDate);
      date.setDate(todayDate.getDate() - weekday + index);
      const key = toDateKey(date);
      const point = stats.recentActivity.find((item) => item.date === key);
      return { key, label: ["一", "二", "三", "四", "五", "六", "日"][index], active: Boolean(point && point.checkinCount > 0), isFuture: key > (data.today || toDateKey(new Date(now))) };
    });
  }, [data.today, now, stats.recentActivity]);

  const stripDays = useMemo(() => {
    const todayKey = data.today || toDateKey(new Date(now));
    const todayDate = parseDateKey(todayKey);
    return Array.from({ length: 14 }, (_, index) => {
      const date = new Date(todayDate);
      date.setDate(todayDate.getDate() - 13 + index);
      const key = toDateKey(date);
      const point = stats.recentActivity.find((item) => item.date === key);
      return { key, count: point?.checkinCount ?? 0, earned: point?.earnedAmount ?? 0, isToday: key === todayKey };
    });
  }, [data.today, now, stats.recentActivity]);

  const maxStrip = Math.max(1, ...stripDays.map((day) => day.count));

  return (
      <section className="card px-4 py-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-bold">本周活跃</h2>
            <p className="tnum mt-0.5 text-xs text-stone-500 dark:text-slate-400">
              {weeklyBonus.claimed ? "周全勤奖已领取 🎉" : `满 ${weeklyBonus.requiredDays} 天得 +${yuan(weeklyBonus.bonusAmount)} 周全勤奖`}
            </p>
            {stats.recovery?.restDaysUsedThisMonth > 0 && (
              <p className="mt-1 text-[11px] font-medium text-stone-400 dark:text-slate-500">
                本月已自动启用 {stats.recovery.restDaysUsedThisMonth}/{stats.recovery.restDaysMaxPerMonth} 天休整保底
              </p>
            )}
          </div>
          <span className="tnum text-lg font-black text-amber-600 dark:text-amber-300">
            {weeklyBonus.activeDays}/{weeklyBonus.requiredDays} 天
          </span>
        </div>
        <div className="mt-3 flex gap-1.5">
          {weekDays.map((day) => (
            <div key={day.key} className="flex flex-1 flex-col items-center gap-1">
              <span
                className={cn(
                  "grid h-8 w-full place-items-center rounded-lg text-xs font-bold",
                  day.active
                    ? "bg-emerald-500 text-white"
                    : day.key === data.today
                      ? "border-2 border-dashed border-amber-400 text-amber-600 dark:text-amber-300"
                      : "bg-stone-100 text-stone-400 dark:bg-slate-700/60 dark:text-slate-500",
                )}
              >
                {day.active ? <Check size={14} strokeWidth={3} aria-hidden /> : day.label}
              </span>
            </div>
          ))}
        </div>
        <div className="mt-4">
          <p className="text-xs font-semibold text-stone-500 dark:text-slate-400">最近 14 天</p>
          <div className="mt-2 flex h-14 items-end gap-1">
            {stripDays.map((day) => (
              <div key={day.key} className="flex h-full flex-1 flex-col items-center justify-end gap-1">
                <div
                  className={cn(
                    "w-full rounded-md transition-all",
                    day.count > 0 ? "bg-amber-400 dark:bg-amber-400/90" : "bg-stone-200/70 dark:bg-slate-700/60",
                    day.isToday && "ring-2 ring-amber-500 ring-offset-1 ring-offset-white dark:ring-offset-slate-800",
                  )}
                  style={{ height: `${Math.max(14, (day.count / maxStrip) * 100)}%` }}
                  title={`${day.key}：${day.count} 次，+${yuan(day.earned)}`}
                />
              </div>
            ))}
          </div>
          <div className="mt-1 flex justify-between text-[10px] text-stone-400 dark:text-slate-500">
            <span>{stripDays[0]?.key.slice(5)}</span>
            <span>今天</span>
          </div>
        </div>
      </section>
  );
}

function FocusTaskList({
  tasks,
  snoozedTasks,
  dismissedTasks,
}: {
  tasks: FocusTask[];
  snoozedTasks: FocusTask[];
  dismissedTasks: FocusTask[];
}) {
  const { setBootstrap, toast, notifyError } = useApp();
  const [openId, setOpenId] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [evidenceUrl, setEvidenceUrl] = useState("");
  const [photo, setPhoto] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoPreview, setPhotoPreview] = useState<FocusTask | null>(null);
  const photoInputRef = useRef<EvidencePhotoInputHandle>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [stepBusyId, setStepBusyId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [showDismissed, setShowDismissed] = useState(false);
  const [dismissFor, setDismissFor] = useState<string | null>(null);
  const [dismissReason, setDismissReason] = useState("");

  const submit = async (task: FocusTask) => {
    if (busyId || photoBusy) return;
    setBusyId(task.id);
    try {
      const result = await rest.submitFocusTask(task.id, {
        note: note.trim() || undefined,
        evidenceUrl: evidenceUrl.trim() || undefined,
        photoBase64: photo ?? undefined,
      });
      setBootstrap(result.bootstrap);
      setOpenId(null);
      setNote("");
      setEvidenceUrl("");
      setPhoto(null);
      setPhotoBusy(false);
      toast({ kind: "info", title: "已提交验收", detail: task.title });
    } catch (error) {
      notifyError(error);
    } finally {
      setBusyId(null);
    }
  };

  const toggleStep = async (task: FocusTask, index: number) => {
    if (stepBusyId) return;
    const next = toggleIndex(task.completedStepIndexes ?? [], index);
    setStepBusyId(task.id);
    try {
      const result = await rest.saveFocusTaskSteps(task.id, next);
      setBootstrap(result.bootstrap);
    } catch (error) {
      notifyError(error);
    } finally {
      setStepBusyId(null);
    }
  };

  const snooze = async (task: FocusTask) => {
    if (busyId) return;
    setBusyId(task.id);
    try {
      const result = await rest.snoozeFocusTask(task.id, { hours: 24 });
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: "已暂缓 24 小时", detail: task.title });
    } catch (error) {
      notifyError(error);
    } finally {
      setBusyId(null);
    }
  };

  const unsnooze = async (task: FocusTask) => {
    if (busyId) return;
    setBusyId(task.id);
    try {
      const result = await rest.unsnoozeFocusTask(task.id);
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: "已恢复", detail: task.title });
    } catch (error) {
      notifyError(error);
    } finally {
      setBusyId(null);
    }
  };

  const withdraw = async (task: FocusTask) => {
    if (busyId) return;
    setBusyId(task.id);
    try {
      const result = await rest.withdrawFocusTask(task.id);
      setBootstrap(result.bootstrap);
      setDismissFor(null);
      setDismissReason("");
      setOpenId(task.id);
      setNote(result.focusTask.submissionNote ?? "");
      setEvidenceUrl(result.focusTask.evidenceUrl ?? "");
      setPhoto(null);
      setPhotoBusy(false);
      toast({ kind: "info", title: "已撤回，可修改后重新提交", detail: task.title });
    } catch (error) {
      notifyError(error);
    } finally {
      setBusyId(null);
    }
  };

  const toggleDismiss = (task: FocusTask) => {
    if (dismissFor === task.id) {
      setDismissFor(null);
      setDismissReason("");
      return;
    }
    setDismissFor(task.id);
    setDismissReason("");
  };

  const dismiss = async (task: FocusTask) => {
    if (busyId) return;
    setBusyId(task.id);
    try {
      const reason = dismissReason.trim();
      const result = await rest.dismissFocusTask(task.id, reason ? { reason } : {});
      setBootstrap(result.bootstrap);
      setDismissFor(null);
      setDismissReason("");
      if (openId === task.id) {
        setOpenId(null);
        setNote("");
        setEvidenceUrl("");
        setPhoto(null);
        setPhotoBusy(false);
      }
      toast({ kind: "info", title: "已标记弃用，不会再提醒（后台将同步关闭看板对应事项）", detail: task.title });
    } catch (error) {
      notifyError(error);
    } finally {
      setBusyId(null);
    }
  };

  const restore = async (task: FocusTask) => {
    if (busyId) return;
    setBusyId(task.id);
    try {
      const result = await rest.restoreFocusTask(task.id);
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: "已恢复", detail: task.title });
    } catch (error) {
      notifyError(error);
    } finally {
      setBusyId(null);
    }
  };

  const renderSteps = (task: FocusTask) => {
    const steps = task.spec?.steps ?? [];
    if (steps.length === 0) return null;
    const completed = task.completedStepIndexes ?? [];
    return (
      <ul className="mt-2.5 space-y-1">
        {steps.map((step, index) => (
          <li key={index}>
            <label className="flex cursor-pointer items-start gap-2 text-xs text-stone-600 dark:text-slate-300">
              <input
                type="checkbox"
                checked={completed.includes(index)}
                disabled={stepBusyId === task.id}
                onChange={() => void toggleStep(task, index)}
                className="mt-0.5 size-4 shrink-0 accent-emerald-500"
              />
              <span className={cn(completed.includes(index) && "text-stone-400 line-through dark:text-slate-500")}>{step}</span>
            </label>
          </li>
        ))}
      </ul>
    );
  };

  const renderBadges = (task: FocusTask) => (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {task.isUrgent && <span className="chip bg-rose-50 text-rose-600 dark:bg-rose-500/15 dark:text-rose-300">急单</span>}
      {task.dueAt && (
        <span className="chip bg-stone-100 text-stone-500 dark:bg-slate-700/70 dark:text-slate-300">
          截止 {formatShortDateTime(task.dueAt)}
        </span>
      )}
      {task.projectTitle && (
        <span className="chip bg-stone-100 text-stone-500 dark:bg-slate-700/70 dark:text-slate-300">{task.projectTitle}</span>
      )}
      {task.spec?.sourceRef && (
        isSafePublicLink(task.spec.sourceUrl) ? (
          <a
            href={task.spec.sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="chip bg-stone-100 text-stone-600 underline decoration-stone-300 hover:bg-stone-200 dark:bg-slate-700/70 dark:text-slate-300"
          >
            {task.spec.sourceRef}
            <ExternalLink size={11} aria-hidden />
          </a>
        ) : (
          <span className="chip bg-stone-100 text-stone-600 dark:bg-slate-700/70 dark:text-slate-300">{task.spec.sourceRef}</span>
        )
      )}
      {task.spec?.estimateMinutes ? (
        <span className="chip bg-stone-100 text-stone-500 dark:bg-slate-700/70 dark:text-slate-300">
          预计 {task.spec.estimateMinutes} 分钟
        </span>
      ) : null}
      {task.starterBonusAmount > 0 && (
        <span className="chip bg-amber-50 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300">
          15分钟启动 +{yuan(task.starterBonusAmount)}
        </span>
      )}
      {task.baseRewardAmount > 0 && (
        <span className="chip bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
          +{yuan(task.baseRewardAmount)}
        </span>
      )}
      {task.rewardShards > 0 && (
        <span className="chip bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300">
          +{task.rewardShards} 碎片
        </span>
      )}
    </div>
  );

  const renderPendingPhoto = (task: FocusTask) => {
    if (task.status !== "pending_review" || !task.hasEvidencePhoto) return null;
    return (
      <button
        type="button"
        onClick={() => setPhotoPreview(task)}
        className="press mt-1.5 inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-500/15 dark:text-emerald-300 dark:hover:bg-emerald-500/25"
      >
        <Camera size={12} aria-hidden />
        已附凭证截图
      </button>
    );
  };

  const openSubmit = (task: FocusTask, open: boolean) => {
    if (open) {
      setOpenId(null);
      setNote("");
      setEvidenceUrl("");
      setPhoto(null);
      setPhotoBusy(false);
      return;
    }
    setOpenId(task.id);
    setNote(task.submissionNote ?? "");
    setEvidenceUrl(task.evidenceUrl ?? "");
    setPhoto(null);
    setPhotoBusy(false);
  };

  const renderSubmitForm = (task: FocusTask) => {
    const steps = task.spec?.steps ?? [];
    const checkedCount = (task.completedStepIndexes ?? []).filter((index) => index >= 0 && index < steps.length).length;
    return (
      <div
        className="mt-3 space-y-2 border-t border-stone-100 pt-3 dark:border-slate-700/60"
        onPaste={(event) => photoInputRef.current?.handlePaste(event)}
      >
        {steps.length > 0 && (
          <p className="text-[11px] font-medium text-stone-400 dark:text-slate-500">
            已勾选 {checkedCount}/{steps.length} 步
          </p>
        )}
        <input
          value={note}
          onChange={(event) => setNote(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit(task);
            }
          }}
          placeholder="简短写一句你实际完成了什么、或现在推进到了哪一步（可选）"
          className="input py-2 text-sm"
          aria-label="验收说明"
        />
        <input
          value={evidenceUrl}
          onChange={(event) => setEvidenceUrl(event.target.value)}
          placeholder="成果链接（可选）"
          className="input py-2 text-sm"
          aria-label="成果链接"
        />
        <EvidencePhotoInput
          ref={photoInputRef}
          value={photo}
          onChange={setPhoto}
          disabled={busyId === task.id}
          onBusyChange={setPhotoBusy}
        />
        <div className="flex gap-2">
          <button type="button" className="btn-soft flex-1" onClick={() => setOpenId(null)} disabled={busyId === task.id}>
            收起
          </button>
          <button type="button" className="btn-emerald flex-1" onClick={() => void submit(task)} disabled={busyId === task.id || photoBusy}>
            {busyId === task.id ? "提交中…" : photoBusy ? "图片处理中…" : "确认提交"}
          </button>
        </div>
      </div>
    );
  };

  const renderDismissBar = (task: FocusTask) => {
    if (dismissFor !== task.id) return null;
    const busy = busyId === task.id;
    const close = () => {
      setDismissFor(null);
      setDismissReason("");
    };
    return (
      <div className="mt-2.5 space-y-2 rounded-2xl bg-stone-50 px-3 py-2.5 dark:bg-slate-900/50">
        <div className="flex flex-wrap items-center gap-1.5">
          {FOCUS_DISMISS_REASONS.map((reason) => (
            <button
              key={reason}
              type="button"
              onClick={() => setDismissReason(reason)}
              className={cn(
                "press rounded-full px-2.5 py-1 text-xs font-semibold transition-colors",
                dismissReason === reason
                  ? "bg-stone-900 text-white dark:bg-white dark:text-slate-900"
                  : "bg-white text-stone-500 hover:bg-stone-100 dark:bg-slate-700/70 dark:text-slate-300 dark:hover:bg-slate-700",
              )}
            >
              {reason}
            </button>
          ))}
        </div>
        <input
          value={dismissReason}
          onChange={(event) => setDismissReason(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void dismiss(task);
            } else if (event.key === "Escape") {
              event.preventDefault();
              close();
            }
          }}
          placeholder="或写一句原因（可选）"
          aria-label="弃用原因"
          className="input w-full py-1.5 text-xs"
        />
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={close}
            disabled={busy}
            className="press rounded-xl px-2.5 py-1 text-xs font-semibold text-stone-400 hover:text-stone-700 disabled:opacity-50 dark:text-slate-500 dark:hover:text-slate-200"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => void dismiss(task)}
            disabled={busy}
            className="press rounded-xl bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-600 hover:bg-rose-100 disabled:opacity-50 dark:bg-rose-500/15 dark:text-rose-300 dark:hover:bg-rose-500/25"
          >
            {busy ? "处理中…" : "确认弃用"}
          </button>
        </div>
      </div>
    );
  };

  const renderFooter = (task: FocusTask, pending: boolean) => (
    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-3">
        {pending ? (
          <button
            type="button"
            onClick={() => void withdraw(task)}
            disabled={busyId === task.id}
            className="press text-xs font-semibold text-amber-600 hover:text-amber-700 disabled:opacity-50 dark:text-amber-300 dark:hover:text-amber-200"
          >
            撤回修改
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void snooze(task)}
            disabled={busyId === task.id}
            className="press text-xs font-semibold text-stone-400 hover:text-stone-700 disabled:opacity-50 dark:text-slate-500 dark:hover:text-slate-200"
          >
            暂缓今天
          </button>
        )}
        <button
          type="button"
          onClick={() => toggleDismiss(task)}
          disabled={busyId === task.id}
          className="press text-xs font-semibold text-stone-400 hover:text-stone-700 disabled:opacity-50 dark:text-slate-500 dark:hover:text-slate-200"
        >
          不做了 / 弃用
        </button>
        <CopyPromptButton
          compact
          text={`关于「${task.title}」${task.spec?.sourceRef ? `（${task.spec.sourceRef}）` : ""}，我想调整步骤/范围：`}
          label="发给我调整"
        />
      </div>
      {!pending && task.snoozeCount >= 3 && (
        <span className="text-[11px] font-medium text-amber-600 dark:text-amber-300">
          已连续暂缓多次，建议点右侧发给我重新评估或拆小
        </span>
      )}
    </div>
  );

  const primary = tasks[0];
  const nextUp = tasks.slice(1);

  return (
    <section className="space-y-2">
      <header className="flex items-center justify-between px-1">
        <h2 className="text-base font-bold">今日重点推进</h2>
        <span className="text-xs text-stone-400 dark:text-slate-500">TOP {tasks.length}</span>
      </header>

      {tasks.length === 0 && (
        <p className="card px-4 py-5 text-center text-sm text-stone-500 dark:text-slate-400">
          这个场景下今天没有要推进的重点
        </p>
      )}

      {primary && (() => {
        const pending = primary.status === "pending_review";
        const open = openId === primary.id;
        const waiting = primary.readiness === "waiting";
        const spec = primary.spec ?? {};
        return (
          <div
            key={primary.id}
            className={cn(
              "card px-4 py-4",
              !pending && !waiting && "ring-2 ring-amber-300/70 dark:ring-amber-400/40",
            )}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  {!pending && !waiting && (
                    <span className="chip bg-amber-100 text-amber-800 dark:bg-amber-400/20 dark:text-amber-200">优先推荐</span>
                  )}
                  {pending && (
                    <span className="chip bg-amber-50 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300">等待核验</span>
                  )}
                </div>
                <p className="mt-1.5 text-base font-bold leading-snug">{primary.title}</p>
                {spec.instruction && (
                  <p className="mt-1 text-sm leading-relaxed text-stone-600 dark:text-slate-300">{spec.instruction}</p>
                )}
                {renderBadges(primary)}
                {renderPendingPhoto(primary)}
                {waiting && (
                  <p className="mt-2 rounded-xl bg-amber-50/80 px-2.5 py-1.5 text-xs font-semibold text-amber-700 dark:bg-amber-400/10 dark:text-amber-300">
                    等待中 · {spec.blockedReason || "还在等前置条件，先不用管"}
                  </p>
                )}
                {spec.doneCriteria && (
                  <p className="mt-2 text-xs font-medium text-stone-500 dark:text-slate-400">过关标准：{spec.doneCriteria}</p>
                )}
                {renderSteps(primary)}
                {primary.reason && <p className="mt-2 text-xs text-stone-400 dark:text-slate-500">{primary.reason}</p>}
              </div>
              {!pending && (
                <button
                  type="button"
                  onClick={() => openSubmit(primary, open)}
                  className="press shrink-0 rounded-xl bg-emerald-500 px-2.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-600 dark:bg-emerald-400 dark:text-emerald-950"
                >
                  提交验收
                </button>
              )}
            </div>
            {open && renderSubmitForm(primary)}
            {renderDismissBar(primary)}
            {renderFooter(primary, pending)}
          </div>
        );
      })()}

      {nextUp.map((task) => {
        const pending = task.status === "pending_review";
        const open = openId === task.id;
        const expanded = expandedId === task.id;
        const waiting = task.readiness === "waiting";
        const spec = task.spec ?? {};
        const hasSteps = (spec.steps?.length ?? 0) > 0;
        return (
          <div key={task.id} className="card px-4 py-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[15px] font-semibold">{task.title}</p>
                {spec.instruction && (
                  <p className="mt-1 text-xs leading-relaxed text-stone-500 dark:text-slate-400">{spec.instruction}</p>
                )}
                {renderBadges(task)}
                {renderPendingPhoto(task)}
                {waiting && (
                  <p className="mt-2 rounded-xl bg-amber-50/80 px-2.5 py-1.5 text-xs font-semibold text-amber-700 dark:bg-amber-400/10 dark:text-amber-300">
                    等待中 · {spec.blockedReason || "还在等前置条件，先不用管"}
                  </p>
                )}
                {spec.doneCriteria && (
                  <p className="mt-1.5 text-[11px] text-stone-400 dark:text-slate-500">过关标准：{spec.doneCriteria}</p>
                )}
              </div>
              {pending ? (
                <span className="chip shrink-0 bg-amber-50 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300">等待核验</span>
              ) : (
                <button
                  type="button"
                  onClick={() => openSubmit(task, open)}
                  className="press shrink-0 rounded-xl bg-emerald-500 px-2.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-600 dark:bg-emerald-400 dark:text-emerald-950"
                >
                  提交验收
                </button>
              )}
            </div>
            {hasSteps && (
              <>
                <button
                  type="button"
                  onClick={() => setExpandedId(expanded ? null : task.id)}
                  className="mt-2 flex items-center gap-1 text-xs font-semibold text-stone-400 hover:text-stone-700 dark:text-slate-500 dark:hover:text-slate-200"
                >
                  {expanded ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
                  {expanded ? "收起步骤" : `展开步骤（${task.completedStepIndexes?.length ?? 0}/${spec.steps?.length ?? 0}）`}
                </button>
                {expanded && renderSteps(task)}
              </>
            )}
            {open && renderSubmitForm(task)}
            {renderDismissBar(task)}
            {renderFooter(task, pending)}
          </div>
        );
      })}

      {snoozedTasks.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setShowSnoozed((current) => !current)}
            className="px-1 text-xs font-semibold text-stone-400 hover:text-stone-700 dark:text-slate-500 dark:hover:text-slate-200"
          >
            已暂缓 {snoozedTasks.length} 项（点此查看/恢复）
          </button>
          {showSnoozed && (
            <ul className="mt-2 space-y-1.5">
              {snoozedTasks.map((task) => (
                <li
                  key={task.id}
                  className="flex items-center justify-between gap-3 rounded-2xl bg-stone-100/70 px-3 py-2 dark:bg-slate-800/60"
                >
                  <div className="min-w-0">
                    <p className="truncate text-xs font-semibold text-stone-500 dark:text-slate-400">{task.title}</p>
                    <p className="tnum text-[11px] text-stone-400 dark:text-slate-500">
                      暂缓至 {formatShortDateTime(task.snoozedUntil)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void unsnooze(task)}
                    disabled={busyId === task.id}
                    className="press shrink-0 rounded-xl border border-stone-200 px-2.5 py-1 text-xs font-semibold text-stone-500 hover:bg-stone-100 disabled:opacity-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700/70"
                  >
                    恢复
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {dismissedTasks.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setShowDismissed((current) => !current)}
            className="px-1 text-xs font-semibold text-stone-400 hover:text-stone-700 dark:text-slate-500 dark:hover:text-slate-200"
          >
            已弃用 {dismissedTasks.length} 项（可查看或恢复）
          </button>
          {showDismissed && (
            <ul className="mt-2 space-y-1.5">
              {dismissedTasks.map((task) => (
                <li
                  key={task.id}
                  className="flex items-center justify-between gap-3 rounded-2xl bg-stone-100/70 px-3 py-2 dark:bg-slate-800/60"
                >
                  <div className="min-w-0">
                    <p className="truncate text-xs font-semibold text-stone-500 dark:text-slate-400">{task.title}</p>
                    {task.dismissReason && (
                      <p className="mt-0.5 truncate text-[11px] text-stone-400 dark:text-slate-500">
                        原因：{task.dismissReason}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void restore(task)}
                    disabled={busyId === task.id}
                    className="press shrink-0 rounded-xl border border-stone-200 px-2.5 py-1 text-xs font-semibold text-stone-500 hover:bg-stone-100 disabled:opacity-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700/70"
                  >
                    恢复
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {photoPreview && (
        <Modal title="凭证截图" onClose={() => setPhotoPreview(null)}>
          <img
            src={rest.focusTaskPhotoUrl(photoPreview.id)}
            alt="凭证截图"
            className="max-h-[60dvh] w-full rounded-2xl object-contain"
          />
        </Modal>
      )}
    </section>
  );
}

function WeeklyRecapCard() {
  const { data } = useApp();
  const [open, setOpen] = useState(false);
  const recap = data.stats.weeklyRecap;
  if (!recap) return null;
  const weightLabel =
    recap.weightDeltaKg === null || recap.weightDeltaKg === undefined
      ? "暂无"
      : `${recap.weightDeltaKg > 0 ? "+" : ""}${recap.weightDeltaKg.toFixed(1)}kg`;
  return (
    <section className="card px-4 py-3">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        className="flex w-full items-center justify-between rounded-2xl py-1 text-sm font-semibold text-stone-500 dark:text-slate-400"
      >
        <span>本周成果小结</span>
        {open ? <ChevronUp size={16} aria-hidden /> : <ChevronDown size={16} aria-hidden />}
      </button>
      {open && (
        <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
          <div className="min-w-0">
            <dt className="truncate text-[11px] font-medium text-stone-400 dark:text-slate-500">本周核验到账</dt>
            <dd className="tnum mt-0.5 truncate text-base font-black">{yuan(recap.verifiedRevenue)}</dd>
          </div>
          <div className="min-w-0">
            <dt className="truncate text-[11px] font-medium text-stone-400 dark:text-slate-500">本周真实交付</dt>
            <dd className="tnum mt-0.5 truncate text-base font-black">{recap.verifiedDeliveries} 项</dd>
          </div>
          <div className="min-w-0">
            <dt className="truncate text-[11px] font-medium text-stone-400 dark:text-slate-500">本周体重变化</dt>
            <dd className="tnum mt-0.5 truncate text-base font-black">{weightLabel}</dd>
          </div>
          <div className="min-w-0">
            <dt className="truncate text-[11px] font-medium text-stone-400 dark:text-slate-500">本周忍住冲动</dt>
            <dd className="tnum mt-0.5 truncate text-base font-black">
              {yuan(recap.resistedAmount)} · {recap.resistedCount} 次
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="truncate text-[11px] font-medium text-stone-400 dark:text-slate-500">活跃天数</dt>
            <dd className="tnum mt-0.5 truncate text-base font-black">{recap.activeDays} 天</dd>
          </div>
        </dl>
      )}
    </section>
  );
}

function RealOutcomesStrip() {
  const { data } = useApp();
  const outcomes = data.stats.realOutcomes;
  if (!outcomes) return null;
  const delta = outcomes.weightDeltaKg;
  const weightLabel =
    delta === null || delta === undefined
      ? "待称重"
      : `${delta > 0 ? "+" : ""}${delta.toFixed(1)}kg`;
  return (
    <section className="card px-4 py-3.5">
      <div className="flex items-center gap-1.5 text-xs font-bold text-stone-500 dark:text-slate-400">
        <TrendingUp size={14} aria-hidden />
        真实结果
      </div>
      <div className="mt-2.5 grid grid-cols-3 gap-2">
        <div className="min-w-0">
          <p className="truncate text-[11px] font-medium text-stone-400 dark:text-slate-500">本月真实入账</p>
          <p className="tnum mt-0.5 truncate text-base font-black">{yuan(outcomes.monthlyGrossRevenue)}</p>
        </div>
        <div className="min-w-0 border-l border-stone-100 pl-3 dark:border-slate-700/60">
          <p className="truncate text-[11px] font-medium text-stone-400 dark:text-slate-500">本月真实交付</p>
          <p className="tnum mt-0.5 truncate text-base font-black">{outcomes.monthlyDeliveries} 项</p>
        </div>
        <div className="min-w-0 border-l border-stone-100 pl-3 dark:border-slate-700/60">
          <p className="truncate text-[11px] font-medium text-stone-400 dark:text-slate-500">体重变化</p>
          <p className="tnum mt-0.5 truncate text-base font-black">{weightLabel}</p>
        </div>
      </div>
    </section>
  );
}

function RecoveryCard() {
  const { data } = useApp();
  const recovery = data.stats.recovery;
  if (!recovery?.needsRecovery) return null;
  return (
    <section className="rounded-3xl border border-amber-200/70 bg-amber-50/70 px-4 py-4 dark:border-amber-400/20 dark:bg-amber-400/10">
      <div className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-2xl bg-amber-100 text-amber-600 dark:bg-amber-400/20 dark:text-amber-300">
          <HeartHandshake size={18} aria-hidden />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-bold">欢迎回来 · 你的碎片和余额都完整保留着</p>
          <p className="mt-1 text-xs font-medium leading-relaxed text-stone-600 dark:text-slate-300">
            先做一件 15 分钟小事重新上轨：{recovery.suggestedActionTitle ?? "随便完成一项今日行动"}
          </p>
        </div>
      </div>
    </section>
  );
}

type RadarFilter = "all" | RadarHealth;

function ProjectRadar({ projects, syncStale }: { projects: RadarProject[]; syncStale: boolean }) {
  const { setBootstrap, toast, notifyError } = useApp();
  const [open, setOpen] = useState(
    () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(min-width: 1024px)").matches,
  );
  const [filter, setFilter] = useState<RadarFilter>("all");
  const [dismissFor, setDismissFor] = useState<string | null>(null);
  const [dismissReason, setDismissReason] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showDismissed, setShowDismissed] = useState(false);
  const activeProjects = useMemo(() => projects.filter((project) => !project.playerDismissed), [projects]);
  const dismissedProjects = useMemo(() => projects.filter((project) => project.playerDismissed), [projects]);
  if (projects.length === 0) return null;
  const quietCount = activeProjects.filter((project) => project.health === "quiet").length;
  const counts: Record<RadarFilter, number> = {
    all: activeProjects.length,
    attention: activeProjects.filter((project) => project.health === "attention").length,
    fresh: activeProjects.filter((project) => project.health === "fresh").length,
    quiet: quietCount,
  };

  const toggleDismiss = (project: RadarProject) => {
    if (dismissFor === project.id) {
      setDismissFor(null);
      setDismissReason("");
      return;
    }
    setDismissFor(project.id);
    setDismissReason("");
  };

  const dismiss = async (project: RadarProject) => {
    if (busyId) return;
    setBusyId(project.id);
    try {
      const reason = dismissReason.trim();
      const result = await rest.dismissRadarProject(project.id, reason ? { reason } : {});
      setBootstrap(result.bootstrap);
      setDismissFor(null);
      setDismissReason("");
      toast({ kind: "info", title: "已弃用该项目，不会再提醒", detail: project.title });
    } catch (error) {
      notifyError(error);
    } finally {
      setBusyId(null);
    }
  };

  const restore = async (project: RadarProject) => {
    if (busyId) return;
    setBusyId(project.id);
    try {
      const result = await rest.restoreRadarProject(project.id);
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: "已恢复项目", detail: project.title });
    } catch (error) {
      notifyError(error);
    } finally {
      setBusyId(null);
    }
  };
  const filterOptions: Array<{ id: RadarFilter; label: string }> = [
    { id: "all", label: "全部" },
    { id: "attention", label: "待关注" },
    { id: "fresh", label: "活跃" },
    { id: "quiet", label: "静默" },
  ];
  const visibleGroups = RADAR_GROUPS.filter((group) => filter === "all" || group.health === filter);
  return (
    <section className="card px-4 py-3">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        className="flex w-full items-center justify-between rounded-2xl py-1 text-sm font-semibold text-stone-500 dark:text-slate-400"
      >
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <Radar size={16} aria-hidden />
          项目雷达 · 共 {activeProjects.length} 个项目（{quietCount} 个近期静默）
          {syncStale && (
            <span className="flex items-center gap-1.5 text-xs font-medium text-amber-600 dark:text-amber-300">
              <span className="size-1.5 rounded-full bg-amber-500" aria-hidden />
              同步已超 12h 未更新
            </span>
          )}
        </span>
        {open ? <ChevronUp size={16} aria-hidden /> : <ChevronDown size={16} aria-hidden />}
      </button>
      {open && (
        <div className="mt-3">
          <div className="flex flex-wrap gap-1.5">
            {filterOptions.map((option) => (
              <button
                key={option.id}
                type="button"
                onClick={() => setFilter(option.id)}
                className={cn(
                  "press tnum rounded-full px-2.5 py-1 text-xs font-semibold transition-colors",
                  filter === option.id
                    ? "bg-stone-900 text-white dark:bg-white dark:text-slate-900"
                    : "bg-stone-100 text-stone-500 hover:bg-stone-200 dark:bg-slate-700/70 dark:text-slate-300 dark:hover:bg-slate-700",
                )}
              >
                {option.label} {counts[option.id]}
              </button>
            ))}
          </div>
          <div className="desktop-scroll mt-3 space-y-3 lg:max-h-[460px] lg:overflow-y-auto lg:pr-1">
            {visibleGroups.map((group) => {
              const items = activeProjects.filter((project) => project.health === group.health);
              if (items.length === 0) return null;
              return (
                <div key={group.health}>
                  <p className="flex items-center gap-2 px-1 text-xs font-bold text-stone-500 dark:text-slate-400">
                    <span className={`size-2 rounded-full ${group.dot}`} />
                    {group.label} · {items.length}
                  </p>
                  <ul className="mt-1.5 space-y-1">
                    {items.map((project) => (
                      <li
                        key={project.id}
                        className="rounded-2xl bg-stone-100/70 px-3 py-2 dark:bg-slate-800/60"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-semibold">{project.title}</p>
                            <p className="tnum mt-0.5 text-xs text-stone-400 dark:text-slate-500">
                              {project.daysSinceActivity} 天未动
                              {project.nextAction ? ` · 下一步：${project.nextAction}` : ""}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => toggleDismiss(project)}
                            disabled={busyId === project.id}
                            className="press shrink-0 text-[11px] font-semibold text-stone-400 hover:text-stone-700 disabled:opacity-50 dark:text-slate-500 dark:hover:text-slate-200"
                          >
                            弃用
                          </button>
                        </div>
                        {dismissFor === project.id && (
                          <div className="mt-2 space-y-2 rounded-xl bg-white/80 px-2.5 py-2 dark:bg-slate-900/50">
                            <p className="text-[11px] font-medium text-amber-700 dark:text-amber-300">
                              将同时隐藏该项目下的待办并同步暂停看板
                            </p>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {PROJECT_DISMISS_REASONS.map((reason) => (
                                <button
                                  key={reason}
                                  type="button"
                                  onClick={() => setDismissReason(reason)}
                                  className={cn(
                                    "press rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors",
                                    dismissReason === reason
                                      ? "bg-stone-900 text-white dark:bg-white dark:text-slate-900"
                                      : "bg-stone-100 text-stone-500 hover:bg-stone-200 dark:bg-slate-700/70 dark:text-slate-300 dark:hover:bg-slate-700",
                                  )}
                                >
                                  {reason}
                                </button>
                              ))}
                            </div>
                            <input
                              value={dismissReason}
                              onChange={(event) => setDismissReason(event.target.value)}
                              onKeyDown={(event) => {
                                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                                  event.preventDefault();
                                  void dismiss(project);
                                } else if (event.key === "Escape") {
                                  event.preventDefault();
                                  setDismissFor(null);
                                  setDismissReason("");
                                }
                              }}
                              placeholder="或写一句原因（可选）"
                              aria-label="弃用项目原因"
                              className="input w-full py-1.5 text-xs"
                            />
                            <div className="flex items-center justify-end gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setDismissFor(null);
                                  setDismissReason("");
                                }}
                                disabled={busyId === project.id}
                                className="press rounded-xl px-2.5 py-1 text-[11px] font-semibold text-stone-400 hover:text-stone-700 disabled:opacity-50 dark:text-slate-500 dark:hover:text-slate-200"
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                onClick={() => void dismiss(project)}
                                disabled={busyId === project.id}
                                className="press rounded-xl bg-rose-50 px-2.5 py-1 text-[11px] font-semibold text-rose-600 hover:bg-rose-100 disabled:opacity-50 dark:bg-rose-500/15 dark:text-rose-300 dark:hover:bg-rose-500/25"
                              >
                                {busyId === project.id ? "处理中…" : "确认弃用"}
                              </button>
                            </div>
                          </div>
                        )}
                        {((project.agentTaskCount ?? 0) > 0 || (project.needsClarificationCount ?? 0) > 0) && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            {(project.agentTaskCount ?? 0) > 0 && (
                              <span className="chip bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300">
                                可交给我推进 {project.agentTaskCount} 项
                              </span>
                            )}
                            {(project.needsClarificationCount ?? 0) > 0 && (
                              <span className="chip bg-amber-50 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300">
                                待补充步骤 {project.needsClarificationCount} 项
                              </span>
                            )}
                            <CopyPromptButton
                              compact
                              text={`关于项目「${project.title}」：${
                                (project.needsClarificationCount ?? 0) > 0
                                  ? `有 ${project.needsClarificationCount} 项需要补充步骤，请帮我把步骤补齐`
                                  : `有 ${project.agentTaskCount} 项可以交给你推进，请帮我推进`
                              }`}
                              label={(project.needsClarificationCount ?? 0) > 0 ? "让我补步骤" : "交给我推进"}
                            />
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
          {dismissedProjects.length > 0 && (
            <div className="mt-3 border-t border-stone-100 pt-2 dark:border-slate-700/60">
              <button
                type="button"
                onClick={() => setShowDismissed((current) => !current)}
                aria-expanded={showDismissed}
                className="flex w-full items-center justify-between rounded-2xl py-1 text-xs font-semibold text-stone-400 hover:text-stone-700 dark:text-slate-500 dark:hover:text-slate-200"
              >
                <span>已弃用项目 · {dismissedProjects.length}</span>
                {showDismissed ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
              </button>
              {showDismissed && (
                <ul className="mt-1.5 space-y-1">
                  {dismissedProjects.map((project) => (
                    <li
                      key={project.id}
                      className="flex items-center justify-between gap-3 rounded-2xl bg-stone-100/70 px-3 py-2 dark:bg-slate-800/60"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-stone-500 dark:text-slate-400">{project.title}</p>
                        {project.dismissReason && (
                          <p className="mt-0.5 truncate text-[11px] text-stone-400 dark:text-slate-500">
                            原因：{project.dismissReason}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => void restore(project)}
                        disabled={busyId === project.id}
                        className="press shrink-0 rounded-xl border border-stone-200 px-2.5 py-1 text-xs font-semibold text-stone-500 hover:bg-stone-100 disabled:opacity-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700/70"
                      >
                        恢复
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function WeightQuickLog({ goal }: { goal: Goal }) {
  const { data, setBootstrap, toast, toastMany, notifyError } = useApp();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [photo, setPhoto] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const photoRequestRef = useRef(0);
  const verifierEnabled = data.verifierEnabled;
  const stabilization = goal.stabilization;
  const remaining = stabilization ? Math.max(0, stabilization.requiredDays - stabilization.consecutiveQualifyingDays) : 0;
  const latestLog = [...data.weightLogs].filter((log) => log.goalId === goal.id).sort((a, b) => b.logDate.localeCompare(a.logDate))[0];
  const loggedToday = latestLog?.logDate === data.today;
  const todayPending = loggedToday && latestLog?.verificationStatus === "pending";

  const applyPhoto = async (file: File | undefined | null) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      toast({ kind: "info", title: "请选择图片文件" });
      return;
    }
    const requestId = ++photoRequestRef.current;
    setPhotoBusy(true);
    try {
      const compressed = await compressImageFile(file);
      if (photoRequestRef.current === requestId) {
        setPhoto(compressed);
      }
    } catch (error) {
      if (photoRequestRef.current === requestId) {
        notifyError(error, "照片处理失败，请重试");
      }
    } finally {
      if (photoRequestRef.current === requestId) {
        setPhotoBusy(false);
      }
    }
  };

  const onPickPhoto = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    await applyPhoto(file);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseWeight(value);
    if (parsed === null || parsed < 25 || parsed > 300) {
      toast({ kind: "info", title: "请输入 25–300 之间的体重" });
      return;
    }
    if (verifierEnabled && !photo) {
      toast({ kind: "info", title: "请先拍体重秤照片" });
      return;
    }
    setBusy(true);
    if (isOffline()) {
      enqueueMutation({
        kind: "weight_log",
        goalId: goal.id,
        weightKg: parsed,
        date: data.today || undefined,
        note: undefined,
        photoBase64: photo ?? undefined,
      });
      setBusy(false);
      setValue("");
      setPhoto(null);
      toast({ kind: "info", title: "已暂存，联网后自动同步", detail: `${parsed.toFixed(1)}kg` });
      return;
    }
    try {
      const result = await rest.logWeight(goal.id, {
        weightKg: parsed,
        date: data.today || undefined,
        note: undefined,
        photoBase64: photo ?? undefined,
      });
      setBootstrap(result.bootstrap);
      setValue("");
      setPhoto(null);
      toast({
        kind: "reward",
        title: verifierEnabled ? "已提交，待核验" : "体重已记录",
        detail: `${parsed.toFixed(1)}kg`,
      });
      toastMany(
        result.unlockedMilestones.map((milestone) => ({
          kind: "milestone" as const,
          title: `关卡通关 · ${milestone.title}`,
          detail: `+${milestone.rewardShards} 碎片  +${yuan(milestone.rewardAmount)} 奖金`,
        })),
      );
    } catch (error) {
      if (isNetworkError(error)) {
        enqueueMutation({
          kind: "weight_log",
          goalId: goal.id,
          weightKg: parsed,
          date: data.today || undefined,
          note: undefined,
          photoBase64: photo ?? undefined,
        });
        setValue("");
        setPhoto(null);
        toast({ kind: "info", title: "已暂存，联网后自动同步", detail: `${parsed.toFixed(1)}kg` });
      } else {
        notifyError(error);
      }
    } finally {
      setBusy(false);
    }
  };
  const canSubmit = !busy && !photoBusy && (!verifierEnabled || Boolean(photo));
  return (
    <form onSubmit={submit} className="card px-4 py-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-emerald-100 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300">
            <Scale size={18} aria-hidden />
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-bold">{goal.title}</p>
            <p className="tnum text-xs text-stone-500 dark:text-slate-400">
              {formatWeight(goal.currentWeight)} → 目标 {formatWeight(goal.targetWeight)}
            </p>
          </div>
        </div>
        {loggedToday && (
          <span
            className={cn(
              "chip",
              todayPending
                ? "bg-amber-50 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300"
                : "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
            )}
          >
            {todayPending ? "已提交，待核验" : "今日已称"}
          </span>
        )}
      </div>
      {stabilization?.nextMilestoneId && (
        <div className="mt-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-stone-600 dark:text-slate-300">
              {stabilization.nextMilestoneTitle}
            </span>
            <span className="tnum font-bold text-emerald-600 dark:text-emerald-300">
              稳住 {formatWeight(stabilization.nextTargetWeight)} · {stabilization.consecutiveQualifyingDays}/{stabilization.requiredDays} 天
            </span>
          </div>
          <div className="mt-1.5 flex gap-1">
            {Array.from({ length: stabilization.requiredDays }, (_, index) => (
              <span
                key={index}
                className={cn(
                  "h-1.5 flex-1 rounded-full",
                  index < stabilization.consecutiveQualifyingDays ? "bg-emerald-500" : "bg-stone-200 dark:bg-slate-700",
                )}
              />
            ))}
          </div>
          <p className="mt-1 text-[11px] text-stone-400 dark:text-slate-500">
            {stabilization.consecutiveQualifyingDays >= stabilization.requiredDays ? "已达标，记录体重即可过关" : `还需连续 ${remaining} 天达标`}
          </p>
        </div>
      )}
      <div className="mt-3 flex gap-2">
        <input
          type="number"
          inputMode="decimal"
          step={0.1}
          min={25}
          max={300}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder="输入今日体重 kg"
          className="input min-w-0 flex-1"
          aria-label="今日体重（kg）"
        />
        <button type="submit" className="btn-emerald shrink-0" disabled={!canSubmit}>
          记录
        </button>
      </div>
      <input
        ref={fileInput}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={onPickPhoto}
        className="hidden"
      />
      <div
        tabIndex={0}
        aria-label="体重秤照片上传区，可拖入或粘贴图片"
        onPaste={(event) => {
          const items = Array.from(event.clipboardData?.items ?? []);
          const imageItem = items.find((item) => item.type.startsWith("image/"));
          if (!imageItem) return;
          event.preventDefault();
          void applyPhoto(imageItem.getAsFile());
        }}
        onDragOver={(event) => {
          event.preventDefault();
          if (!dragging) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void applyPhoto(event.dataTransfer?.files?.[0]);
        }}
        className={cn(
          "mt-2 flex items-center gap-2 rounded-2xl border border-dashed px-3 py-2.5 outline-none transition-colors",
          dragging
            ? "border-amber-400 bg-amber-50/70 dark:border-amber-400/60 dark:bg-amber-400/10"
            : verifierEnabled && !photo
              ? "border-amber-300/80 bg-amber-50/50 dark:border-amber-400/30 dark:bg-amber-400/5"
              : "border-stone-200 hover:border-stone-300 dark:border-slate-600 dark:hover:border-slate-500",
        )}
      >
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            fileInput.current?.click();
          }}
          disabled={photoBusy}
          className={cn(
            "press flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold",
            verifierEnabled && !photo
              ? "bg-amber-100 text-amber-700 dark:bg-amber-400/20 dark:text-amber-300"
              : "bg-stone-100 text-stone-600 dark:bg-slate-700/70 dark:text-slate-300",
          )}
        >
          <Camera size={14} aria-hidden />
          {photoBusy ? "处理中…" : verifierEnabled ? "拍体重秤照片（必填）" : "拍体重秤照片（可选）"}
        </button>
        <span className="hidden min-w-0 flex-1 text-xs text-stone-400 lg:inline dark:text-slate-500">
          电脑端可拖入图片，或点此后按 Ctrl+V 粘贴
        </span>
        {photo && (
          <img src={photo} alt="体重秤照片预览" className="ml-auto size-11 shrink-0 rounded-xl object-cover ring-1 ring-stone-200 dark:ring-slate-600" />
        )}
      </div>
    </form>
  );
}
