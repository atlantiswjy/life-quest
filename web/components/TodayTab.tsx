import { Check, Plus, Scale, ShieldCheck, Zap } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import type { ActionItem, Goal } from "../../shared/types";
import { rest } from "../api";
import { useApp, useNow } from "../store";
import {
  bucketById,
  bucketColorClass,
  cn,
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
    try {
      const result = await rest.checkin(action.id);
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
      notifyError(error);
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
    <div className="space-y-4">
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
          <div className="-mx-1 mt-4 flex gap-2 overflow-x-auto px-1 pb-1 no-scrollbar">
            {activeBuckets.map((bucket) => (
              <div key={bucket.id} className="flex min-w-[150px] shrink-0 items-center justify-between gap-2 rounded-2xl bg-white/95 px-3 py-2.5 text-stone-900 shadow-sm dark:bg-slate-900/80 dark:text-white">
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

      {weightGoal && (
        <WeightQuickLog goal={weightGoal} />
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
        ))}
      </section>

      <section className="card px-4 py-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-bold">本周活跃</h2>
            <p className="tnum mt-0.5 text-xs text-stone-500 dark:text-slate-400">
              {weeklyBonus.claimed ? "周全勤奖已领取 🎉" : `满 ${weeklyBonus.requiredDays} 天得 +${yuan(weeklyBonus.bonusAmount)} 周全勤奖`}
            </p>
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

      {actionModal && <ActionFormModal action={actionModal.action} onClose={() => setActionModal(null)} />}
    </div>
  );
}

function WeightQuickLog({ goal }: { goal: Goal }) {
  const { data, setBootstrap, toast, toastMany, notifyError } = useApp();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const stabilization = goal.stabilization;
  const remaining = stabilization ? Math.max(0, stabilization.requiredDays - stabilization.consecutiveQualifyingDays) : 0;
  const latestLog = [...data.weightLogs].filter((log) => log.goalId === goal.id).sort((a, b) => b.logDate.localeCompare(a.logDate))[0];
  const loggedToday = latestLog?.logDate === data.today;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseWeight(value);
    if (parsed === null || parsed < 25 || parsed > 300) {
      toast({ kind: "info", title: "请输入 25–300 之间的体重" });
      return;
    }
    setBusy(true);
    try {
      const result = await rest.logWeight(goal.id, { weightKg: parsed });
      setBootstrap(result.bootstrap);
      setValue("");
      toast({ kind: "reward", title: "体重已记录", detail: `${parsed.toFixed(1)}kg` });
      toastMany(
        result.unlockedMilestones.map((milestone) => ({
          kind: "milestone" as const,
          title: `关卡通关 · ${milestone.title}`,
          detail: `+${milestone.rewardShards} 碎片  +${yuan(milestone.rewardAmount)} 奖金`,
        })),
      );
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  };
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
        {loggedToday && <span className="chip bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">今日已称</span>}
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
        <button type="submit" className="btn-emerald shrink-0" disabled={busy}>
          记录
        </button>
      </div>
    </form>
  );
}
