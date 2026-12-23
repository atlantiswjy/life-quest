import { Camera, Check, ChevronDown, ChevronUp, Clock, HeartHandshake, Plus, Radar, Scale, ShieldCheck, TrendingUp, Zap } from "lucide-react";
import { useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import type { ActionItem, FocusTask, Goal, RadarHealth, RadarProject } from "../../shared/types";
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
import { TransferModal } from "./TransferModal";

const RADAR_GROUPS: Array<{ health: RadarHealth; label: string; dot: string }> = [
  { health: "fresh", label: "活跃", dot: "bg-emerald-500" },
  { health: "attention", label: "待关注", dot: "bg-amber-500" },
  { health: "quiet", label: "静默", dot: "bg-stone-400 dark:bg-slate-500" },
];

export function TodayTab() {
  const { data, setBootstrap, toast, toastMany, notifyError } = useApp();
  const now = useNow(60000);
  const [actionModal, setActionModal] = useState<{ action?: ActionItem } | null>(null);
  const [transferTarget, setTransferTarget] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const [popping, setPopping] = useState<Record<string, number>>({});

  const { stats, actions, goals, buckets, recentCheckins } = data;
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
  const focusTasks = useMemo(
    () =>
      data.focusTasks
        .filter((task) => task.status === "active" || task.status === "pending_review")
        .sort((a, b) => {
          if (a.status !== b.status) return a.status === "active" ? -1 : 1;
          if (a.isUrgent !== b.isUrgent) return a.isUrgent ? -1 : 1;
          return b.priorityScore - a.priorityScore;
        })
        .slice(0, 3),
    [data.focusTasks],
  );

  const groups = useMemo(() => {
    const byGoal = new Map<string, { goal: Goal | null; items: ActionItem[] }>();
    for (const action of activeActions) {
      const key = action.goalId ?? "__none";
      if (!byGoal.has(key)) byGoal.set(key, { goal: action.goalId ? (goalsById.get(action.goalId) ?? null) : null, items: [] });
      byGoal.get(key)!.items.push(action);
    }
    return [...byGoal.values()];
  }, [activeActions, goalsById]);

  const handleCheckin = async (action: ActionItem, originKey: string) => {
    if (pendingId) return;
    setPendingId(action.id);
    if (isOffline()) {
      enqueueMutation({ kind: "checkin", actionId: action.id, date: data.today || undefined });
      toast({ kind: "info", title: "已暂存，联网后自动同步", detail: action.title });
      setPendingId(null);
      return;
    }
    try {
      const result = await rest.checkin(action.id, data.today ? { date: data.today } : {});
      setBootstrap(result.bootstrap);
      setPopping((current) => ({ ...current, [originKey]: Date.now() }));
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
        enqueueMutation({ kind: "checkin", actionId: action.id, date: data.today || undefined });
        toast({ kind: "info", title: "已暂存，联网后自动同步", detail: action.title });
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


  return (
    <div className="space-y-4 lg:space-y-6">
      <div className="lg:grid lg:grid-cols-12 lg:items-start lg:gap-5">
      <div className="space-y-4 lg:col-span-7 lg:space-y-0 xl:col-span-8">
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
            {activeBuckets.map((bucket) => (
              <div key={bucket.id} className="flex min-w-[150px] shrink-0 items-center justify-between gap-2 rounded-2xl bg-white/95 px-3 py-2.5 text-stone-900 shadow-sm sm:min-w-0 dark:bg-slate-900/80 dark:text-white">
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium text-stone-500 dark:text-slate-400">{bucket.name}</p>
                  <p className="tnum text-sm font-bold">{yuan(bucket.balance)}</p>
                </div>
                {!bucket.isDefault ? null : (
                  <button
                    type="button"
                    onClick={() => setTransferTarget("")}
                    className="press shrink-0 rounded-full bg-amber-100 px-2.5 py-1 text-[11px] font-bold text-amber-700 dark:bg-amber-400/20 dark:text-amber-300"
                  >
                    划转
                  </button>
                )}
              </div>
            ))}
          </div>
          {transferTarget !== null && <TransferModal targetId={transferTarget} onClose={() => setTransferTarget(null)} />}
        </div>
      </section>

      <div className="lg:hidden">
        <RealOutcomesStrip />
        <div className="mt-4">
          <WeeklyRhythmCard />
        </div>
      </div>
      </div>

      <div className="hidden lg:col-span-5 lg:flex lg:flex-col lg:gap-4 xl:col-span-4">
        <RealOutcomesStrip />
        <WeeklyRhythmCard />
      </div>
      </div>

      <div className="lg:grid lg:grid-cols-12 lg:items-start lg:gap-6">
      <div className="space-y-4 lg:col-span-7 lg:space-y-5 xl:col-span-8">
      {stats.recovery?.needsRecovery && <RecoveryCard />}

      {freezeActive && stats.redemptionFreezeUntil && (
        <p className="flex items-center gap-2 rounded-2xl bg-amber-50 px-4 py-3 text-xs font-semibold text-amber-700 dark:bg-amber-400/10 dark:text-amber-300">
          <Clock size={14} aria-hidden />
          账目核对冷静中，至 {formatShortDateTime(stats.redemptionFreezeUntil)} 恢复兑换
        </p>
      )}

      {focusTasks.length > 0 && <FocusTaskList tasks={focusTasks} />}

      {weightGoal && (
        <div className="lg:hidden">
          <WeightQuickLog goal={weightGoal} />
        </div>
      )}

      <section className="space-y-3">
        <header className="flex items-center justify-between px-1">
          <h2 className="text-base font-bold">今日行动</h2>
          <button type="button" onClick={() => setActionModal({})} className="press flex items-center gap-1 text-sm font-bold text-amber-600 dark:text-amber-300">
            <Plus size={16} aria-hidden /> 新建行动
          </button>
        </header>
        {groups.length === 0 && (
          <div className="card px-5 py-8 text-center text-sm text-stone-500 dark:text-slate-400">
            还没有行动，点「新建行动」开始攒额度吧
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
              const latestTodayCheckinId =
                action.todayCheckinIds[action.todayCheckinIds.length - 1] ??
                todayCheckins.find((item) => item.actionId === action.id)?.id;
              const busy = pendingId === action.id;
              return (
                <div key={action.id} className="card relative flex items-center gap-3 px-4 py-3.5">
                  {popping[`${action.id}_${done}`] && (
                    <span key={popping[`${action.id}_${done}`]} className="tnum pointer-events-none absolute right-4 top-1 animate-float-up text-sm font-black text-emerald-600 dark:text-emerald-300">
                      +{yuan(action.rewardAmount)}
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[15px] font-semibold">{action.title}</p>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      {bucket && <BucketBadge bucket={bucket} />}
                      <span className="chip bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">+{yuan(action.rewardAmount)}</span>
                      <span className="tnum text-xs text-stone-400 dark:text-slate-500">{done}/{action.maxPerDay}</span>
                    </div>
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
                      onClick={() => handleCheckin(action, `${action.id}_${done + 1}`)}
                      disabled={capped || busy}
                      aria-label={capped ? "今日已完成" : `打卡 ${action.title}`}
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
              );
            })}
            </div>
          </div>
        ))}
      </section>
      </div>

      <div className="space-y-4 lg:col-span-5 lg:space-y-5 lg:sticky lg:top-6 xl:col-span-4">
      {weightGoal && (
        <div className="hidden lg:block">
          <WeightQuickLog goal={weightGoal} />
        </div>
      )}

      <ProjectRadar projects={data.radarProjects} syncStale={Boolean(stats.syncHealth?.stale)} />
      </div>
      </div>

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

function FocusTaskList({ tasks }: { tasks: FocusTask[] }) {
  const { setBootstrap, toast, notifyError } = useApp();
  const [openId, setOpenId] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [evidenceUrl, setEvidenceUrl] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const submit = async (task: FocusTask) => {
    if (busyId) return;
    setBusyId(task.id);
    try {
      const result = await rest.submitFocusTask(task.id, {
        note: note.trim() || undefined,
        evidenceUrl: evidenceUrl.trim() || undefined,
      });
      setBootstrap(result.bootstrap);
      setOpenId(null);
      setNote("");
      setEvidenceUrl("");
      toast({ kind: "info", title: "已提交验收", detail: task.title });
    } catch (error) {
      notifyError(error);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="space-y-2">
      <header className="flex items-center justify-between px-1">
        <h2 className="text-base font-bold">今日重点推进</h2>
        <span className="text-xs text-stone-400 dark:text-slate-500">TOP {tasks.length}</span>
      </header>
      {tasks.map((task) => {
        const pending = task.status === "pending_review";
        const open = openId === task.id;
        return (
          <div key={task.id} className="card px-4 py-3.5">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[15px] font-semibold">{task.title}</p>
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
                {task.reason && <p className="mt-1.5 text-xs text-stone-400 dark:text-slate-500">{task.reason}</p>}
              </div>
              {pending ? (
                <span className="chip shrink-0 bg-amber-50 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300">待验收</span>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setOpenId(open ? null : task.id);
                    setNote("");
                    setEvidenceUrl("");
                  }}
                  className="press shrink-0 rounded-xl bg-emerald-500 px-2.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-600 dark:bg-emerald-400 dark:text-emerald-950"
                >
                  提交验收
                </button>
              )}
            </div>
            {open && (
              <div className="mt-3 space-y-2 border-t border-stone-100 pt-3 dark:border-slate-700/60">
                <input
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  placeholder="简述完成情况（可选）"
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
                <div className="flex gap-2">
                  <button type="button" className="btn-soft flex-1" onClick={() => setOpenId(null)} disabled={busyId === task.id}>
                    收起
                  </button>
                  <button type="button" className="btn-emerald flex-1" onClick={() => submit(task)} disabled={busyId === task.id}>
                    {busyId === task.id ? "提交中…" : "确认提交"}
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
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
  const [open, setOpen] = useState(
    () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(min-width: 1024px)").matches,
  );
  const [filter, setFilter] = useState<RadarFilter>("all");
  if (projects.length === 0) return null;
  const quietCount = projects.filter((project) => project.health === "quiet").length;
  const counts: Record<RadarFilter, number> = {
    all: projects.length,
    attention: projects.filter((project) => project.health === "attention").length,
    fresh: projects.filter((project) => project.health === "fresh").length,
    quiet: quietCount,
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
          项目雷达 · 共 {projects.length} 个项目（{quietCount} 个近期静默）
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
              const items = projects.filter((project) => project.health === group.health);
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
                        <p className="truncate text-sm font-semibold">{project.title}</p>
                        <p className="tnum mt-0.5 text-xs text-stone-400 dark:text-slate-500">
                          {project.daysSinceActivity} 天未动
                          {project.nextAction ? ` · 下一步：${project.nextAction}` : ""}
                        </p>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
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
