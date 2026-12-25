import { Archive, ArchiveRestore, Camera, Check, ChevronDown, ChevronUp, Crown, Lock, Pencil, Plus, Target, Trash2, Trophy } from "lucide-react";
import { useRef, useState } from "react";
import type { Goal, Milestone, WeightLog } from "../../shared/types";
import { api, rest } from "../api";
import { useApp } from "../store";
import { bucketById, bucketColorClass, cn, formatWeight, sortByOrder, yuan } from "../utils";
import { ConfirmDialog } from "./ConfirmDialog";
import { CopyPromptButton } from "./CopyPromptButton";
import { EmptyState } from "./EmptyState";
import { EvidencePhotoInput, type EvidencePhotoInputHandle } from "./EvidencePhotoInput";
import { GoalFormModal } from "./GoalFormModal";
import { MilestoneFormModal } from "./MilestoneFormModal";
import { Modal } from "./Modal";
import { WeightTrendChart } from "./WeightTrendChart";

type Panel =
  | { kind: "goal"; goal?: Goal }
  | { kind: "milestone"; goal: Goal; milestone?: Milestone }
  | { kind: "archive"; goal: Goal }
  | { kind: "deleteMilestone"; milestone: Milestone }
  | { kind: "claim"; milestone: Milestone }
  | { kind: "restore"; goal: Goal }
  | { kind: "submit"; milestone: Milestone }
  | { kind: "photo"; log: WeightLog }
  | { kind: "milestonePhoto"; milestone: Milestone };

const VERIFICATION_BADGES: Record<WeightLog["verificationStatus"], { label: string; className: string }> = {
  verified: { label: "已核验", className: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300" },
  pending: { label: "待核验", className: "bg-amber-50 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300" },
  rejected: { label: "已驳回", className: "bg-rose-50 text-rose-600 dark:bg-rose-500/15 dark:text-rose-300" },
};

const GOAL_PROMPT = "我想调整目标或里程碑：【填想改的内容】，帮我重新拆关卡和奖励";

export function GoalsTab() {
  const { data, setBootstrap, toast, notifyError } = useApp();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [busy, setBusy] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const verifierEnabled = data.verifierEnabled;

  const active = sortByOrder(data.goals).filter((goal) => goal.status === "active");
  const archived = sortByOrder(data.goals).filter((goal) => goal.status !== "active");
  const weightGoals = active.filter((goal) => goal.category === "weight");
  const otherGoals = active.filter((goal) => goal.category !== "weight");

  const run = async (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await task();
      setPanel(null);
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <header className="flex items-center justify-between px-1">
        <div>
          <h2 className="text-base font-bold">目标与里程碑</h2>
          <p className="text-xs text-stone-500 dark:text-slate-400">完成关卡，掉落碎片与奖金</p>
        </div>
        {verifierEnabled ? (
          <CopyPromptButton text={GOAL_PROMPT} label="向顾问提议调整目标" />
        ) : (
          <button type="button" className="btn-primary press" onClick={() => setPanel({ kind: "goal" })}>
            <Plus size={16} aria-hidden /> 新建目标
          </button>
        )}
      </header>

      {active.length === 0 && (
        <EmptyState
          icon={Target}
          title="还没有进行中的目标"
          hint={verifierEnabled ? "直接跟我说想要什么目标，我来帮你拆成一关一关的小胜利" : "创建一个体重、项目或习惯目标，把它拆成一关一关的小胜利"}
          action={
            verifierEnabled ? (
              <CopyPromptButton text={GOAL_PROMPT} label="向顾问提议调整目标" />
            ) : (
              <button type="button" className="btn-primary" onClick={() => setPanel({ kind: "goal" })}>
                <Plus size={16} aria-hidden /> 新建目标
              </button>
            )
          }
        />
      )}

      {weightGoals.map((goal) => (
        <GoalCard key={goal.id} goal={goal} onPanel={setPanel} />
      ))}

      {otherGoals.length > 0 && (
        <div className="space-y-4 lg:grid lg:grid-cols-2 lg:items-start lg:gap-5 lg:space-y-0">
          {otherGoals.map((goal) => (
            <GoalCard key={goal.id} goal={goal} onPanel={setPanel} />
          ))}
        </div>
      )}

      {archived.length > 0 && (
        <section className="pt-2">
          <button
            type="button"
            onClick={() => setShowArchived((current) => !current)}
            className="flex w-full items-center justify-between rounded-2xl px-4 py-3 text-sm font-semibold text-stone-500 dark:text-slate-400"
          >
            <span className="flex items-center gap-2">
              <Archive size={16} aria-hidden /> 已归档目标 · {archived.length}
            </span>
            {showArchived ? <ChevronUp size={16} aria-hidden /> : <ChevronDown size={16} aria-hidden />}
          </button>
          {showArchived && (
            <div className="mt-2 space-y-2 md:grid md:grid-cols-2 md:gap-3 md:space-y-0">
              {archived.map((goal) => (
                <div key={goal.id} className="card flex items-center justify-between gap-3 px-4 py-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className={`size-2.5 shrink-0 rounded-full bucket-solid ${bucketColorClass(goal.color)}`} />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold">{goal.title}</p>
                      <p className="text-xs text-stone-400 dark:text-slate-500">
                        {goal.status === "completed" ? "已完成" : "已归档"} · {goal.milestones.filter((m) => m.completed).length}/{goal.milestones.length} 关
                      </p>
                    </div>
                  </div>
                  {!verifierEnabled && (
                    <button type="button" className="btn-soft" onClick={() => setPanel({ kind: "restore", goal })}>
                      <ArchiveRestore size={14} aria-hidden /> 恢复
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {panel?.kind === "goal" && <GoalFormModal goal={panel.goal} onClose={() => setPanel(null)} />}
      {panel?.kind === "milestone" && (
        <MilestoneFormModal goal={panel.goal} milestone={panel.milestone} onClose={() => setPanel(null)} />
      )}
      {panel?.kind === "archive" && (
        <ConfirmDialog
          title="归档这个目标？"
          message={`「${panel.goal.title}」将移入归档，可随时恢复。已获得的碎片与额度不受影响。`}
          confirmLabel="归档"
          busy={busy}
          onConfirm={() =>
            run(async () => {
              const result = await api.patch<{ bootstrap: import("../../shared/types").BootstrapResponse }>(
                `/api/goals/${panel.goal.id}`,
                { status: "archived" },
              );
              setBootstrap(result.bootstrap);
              toast({ kind: "info", title: "目标已归档" });
            })
          }
          onClose={() => setPanel(null)}
        />
      )}
      {panel?.kind === "restore" && (
        <ConfirmDialog
          title="恢复这个目标？"
          message={`「${panel.goal.title}」将重新出现在进行中的目标里。`}
          confirmLabel="恢复"
          tone="emerald"
          busy={busy}
          onConfirm={() =>
            run(async () => {
              const result = await api.patch<{ bootstrap: import("../../shared/types").BootstrapResponse }>(
                `/api/goals/${panel.goal.id}`,
                { status: "active" },
              );
              setBootstrap(result.bootstrap);
              toast({ kind: "info", title: "目标已恢复" });
            })
          }
          onClose={() => setPanel(null)}
        />
      )}
      {panel?.kind === "deleteMilestone" && (
        <ConfirmDialog
          title="删除这个里程碑？"
          message={`「${panel.milestone.title}」尚未完成，删除后无法恢复。`}
          confirmLabel="删除"
          tone="danger"
          busy={busy}
          onConfirm={() =>
            run(async () => {
              const result = await api.delete<{ bootstrap: import("../../shared/types").BootstrapResponse }>(
                `/api/milestones/${panel.milestone.id}`,
              );
              setBootstrap(result.bootstrap);
              toast({ kind: "info", title: "里程碑已删除" });
            })
          }
          onClose={() => setPanel(null)}
        />
      )}
      {panel?.kind === "claim" && (
        <ConfirmDialog
          title="确认通关？"
          message={`确认已完成「${panel.milestone.title}」？通关后将领取 ${panel.milestone.rewardShards} 碎片与 ${yuan(panel.milestone.rewardAmount)} 奖金。`}
          confirmLabel="确认领取"
          tone="emerald"
          busy={busy}
          onConfirm={() =>
            run(async () => {
              const result = await rest.completeMilestone(panel.milestone.id);
              setBootstrap(result.bootstrap);
              const bucket = bucketById(data.buckets, result.milestone.rewardBucketId);
              toast({
                kind: "milestone",
                title: `关卡通关 · ${result.milestone.title}`,
                detail: `+${result.milestone.rewardShards} 碎片  +${yuan(result.milestone.rewardAmount)} 奖金${bucket ? ` · 存入 ${bucket.name}` : ""}`,
              });
            })
          }
          onClose={() => setPanel(null)}
        />
      )}
      {panel?.kind === "submit" && (
        <MilestoneSubmitModal milestone={panel.milestone} onClose={() => setPanel(null)} />
      )}
      {panel?.kind === "photo" && (
        <Modal title="体重秤照片" onClose={() => setPanel(null)}>
          <img
            src={rest.weightLogPhotoUrl(panel.log.id)}
            alt="体重秤照片"
            className="max-h-[60dvh] w-full rounded-2xl object-contain"
          />
        </Modal>
      )}
      {panel?.kind === "milestonePhoto" && (
        <Modal title="凭证截图" onClose={() => setPanel(null)}>
          <img
            src={rest.milestonePhotoUrl(panel.milestone.id)}
            alt="凭证截图"
            className="max-h-[60dvh] w-full rounded-2xl object-contain"
          />
        </Modal>
      )}
    </div>
  );
}

function MilestoneSubmitModal({ milestone, onClose }: { milestone: Milestone; onClose: () => void }) {
  const { setBootstrap, toast, notifyError } = useApp();
  const [note, setNote] = useState(milestone.submissionNote ?? "");
  const [evidenceUrl, setEvidenceUrl] = useState(milestone.evidenceUrl ?? "");
  const [photo, setPhoto] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const photoInputRef = useRef<EvidencePhotoInputHandle>(null);

  const submit = async () => {
    if (busy || photoBusy) return;
    setBusy(true);
    try {
      const result = await rest.submitMilestone(milestone.id, {
        note: note.trim() || undefined,
        evidenceUrl: evidenceUrl.trim() || undefined,
        photoBase64: photo ?? undefined,
      });
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: "已提交验收", detail: milestone.title });
      onClose();
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="提交验收" onClose={onClose}>
      <div className="space-y-3" onPaste={(event) => photoInputRef.current?.handlePaste(event)}>
        <p className="text-sm text-stone-500 dark:text-slate-400">「{milestone.title}」完成后提交给裁判验收。</p>
        <input
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder="简述完成情况（可选）"
          className="input"
          aria-label="验收说明"
        />
        <input
          value={evidenceUrl}
          onChange={(event) => setEvidenceUrl(event.target.value)}
          placeholder="成果链接（可选）"
          className="input"
          aria-label="成果链接"
        />
        <EvidencePhotoInput
          ref={photoInputRef}
          value={photo}
          onChange={setPhoto}
          disabled={busy}
          onBusyChange={setPhotoBusy}
        />
        <button type="button" className="btn-emerald w-full" onClick={submit} disabled={busy || photoBusy}>
          {busy ? "提交中…" : photoBusy ? "图片处理中…" : "确认提交"}
        </button>
      </div>
    </Modal>
  );
}

function GoalCard({ goal, onPanel }: { goal: Goal; onPanel: (panel: Panel) => void }) {
  const { data } = useApp();
  const [expanded, setExpanded] = useState(goal.category !== "weight");
  const verifierEnabled = data.verifierEnabled;
  const completed = goal.milestones.filter((milestone) => milestone.completed).length;
  const total = goal.milestones.length;
  const progress = total === 0 ? 0 : Math.round((completed / total) * 100);
  const isWeight = goal.category === "weight";
  const nextMilestone = goal.milestones.find((milestone) => !milestone.completed) ?? null;
  const logs = data.weightLogs.filter((log) => log.goalId === goal.id);
  const accent = `bucket-solid ${bucketColorClass(goal.color)}`;

  return (
    <article className={cn("card overflow-hidden", isWeight && "w-full")}>
      <header className="px-4 pt-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className={`size-3 shrink-0 rounded-full ${accent}`} />
            <div className="min-w-0">
              <h3 className="truncate text-base font-bold">{goal.title}</h3>
              <p className="text-xs text-stone-500 dark:text-slate-400">
                {isWeight
                  ? `${formatWeight(goal.currentWeight)} → 目标 ${formatWeight(goal.targetWeight)}`
                  : `${completed}/${total} 关已通关`}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {!verifierEnabled && (
              <>
                <button type="button" className="btn-ghost size-9 rounded-full px-0" onClick={() => onPanel({ kind: "goal", goal })} aria-label="编辑目标">
                  <Pencil size={16} aria-hidden />
                </button>
                <button type="button" className="btn-ghost size-9 rounded-full px-0" onClick={() => onPanel({ kind: "archive", goal })} aria-label="归档目标">
                  <Archive size={16} aria-hidden />
                </button>
              </>
            )}
          </div>
        </div>
        {goal.description && <p className="mt-2 text-sm text-stone-500 dark:text-slate-400">{goal.description}</p>}
        {!isWeight && (
          <div className="mt-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-stone-500 dark:text-slate-400">进度</span>
              <span className="tnum font-bold">{progress}%</span>
            </div>
            <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-stone-100 dark:bg-slate-700">
              <div className={`h-full rounded-full ${accent}`} style={{ width: `${progress}%` }} />
            </div>
          </div>
        )}
      </header>

      {isWeight && (
        <div className="px-4 pt-3 lg:grid lg:grid-cols-12 lg:items-start lg:gap-6">
          <div className="lg:col-span-7">
            <WeightTrendChart goal={goal} logs={logs} />
            {logs.length > 0 && <WeightLogList logs={logs} onPanel={onPanel} />}
          </div>
          <div className="mt-4 lg:col-span-5 lg:mt-0">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-stone-500 dark:text-slate-400">阶段关卡</span>
              {nextMilestone && (
                <span className="text-stone-400 dark:text-slate-500">下一关：{nextMilestone.title}</span>
              )}
            </div>
            <ol className="mt-2 space-y-1.5">
              {sortByOrder(goal.milestones).map((milestone) => (
                <MilestoneRow
                  key={milestone.id}
                  milestone={milestone}
                  goal={goal}
                  onPanel={onPanel}
                />
              ))}
            </ol>
          </div>
        </div>
      )}

      {!isWeight && (
        <div className="px-4 pb-4 pt-3">
          <button
            type="button"
            onClick={() => setExpanded((current) => !current)}
            className="flex w-full items-center justify-between rounded-xl px-1 py-1 text-sm font-semibold text-stone-500 dark:text-slate-400"
          >
            <span>里程碑 · {total}</span>
            {expanded ? <ChevronUp size={16} aria-hidden /> : <ChevronDown size={16} aria-hidden />}
          </button>
          {expanded && (
            <ol className="mt-2 space-y-2">
              {sortByOrder(goal.milestones).map((milestone) => (
                <MilestoneRow key={milestone.id} milestone={milestone} goal={goal} onPanel={onPanel} />
              ))}
              {total === 0 && (
                <li className="rounded-2xl border border-dashed border-stone-300 px-3 py-3 text-center text-xs text-stone-400 dark:border-slate-600 dark:text-slate-500">
                  {verifierEnabled ? "还没有关卡，直接跟我说想要什么关卡" : "还没有里程碑，添加第一关吧"}
                </li>
              )}
            </ol>
          )}
        </div>
      )}

      <footer className="flex items-center justify-between border-t border-stone-100 px-4 py-3 dark:border-slate-700/60">
        {verifierEnabled ? (
          <CopyPromptButton
            compact
            text={`关于目标「${goal.title}」，我想加一关或调整关卡：【填内容】`}
            label="向顾问提议调整目标"
          />
        ) : (
          <button
            type="button"
            onClick={() => onPanel({ kind: "milestone", goal })}
            className="press flex items-center gap-1.5 text-sm font-bold text-amber-600 dark:text-amber-300"
          >
            <Plus size={16} aria-hidden /> 添加里程碑
          </button>
        )}
        {isWeight && <span className="text-xs text-stone-400 dark:text-slate-500">称重达标自动过关</span>}
      </footer>
    </article>
  );
}

function WeightLogList({ logs, onPanel }: { logs: WeightLog[]; onPanel: (panel: Panel) => void }) {
  const recent = [...logs].sort((a, b) => b.logDate.localeCompare(a.logDate)).slice(0, 5);
  return (
    <ul className="mt-3 space-y-1">
      {recent.map((log) => {
        const badge = VERIFICATION_BADGES[log.verificationStatus] ?? VERIFICATION_BADGES.pending;
        return (
          <li key={log.id} className="flex items-center gap-2 rounded-xl bg-stone-100/70 px-2.5 py-1.5 text-xs dark:bg-slate-800/60">
            <span className="tnum font-semibold">{log.logDate.slice(5)}</span>
            <span className="tnum font-bold">{formatWeight(log.weightKg)}</span>
            <span className={cn("chip", badge.className)}>{badge.label}</span>
            {log.verificationStatus === "rejected" && log.reviewNote && (
              <span className="min-w-0 flex-1 truncate text-stone-500 dark:text-slate-400">需补充：{log.reviewNote}</span>
            )}
            {log.hasPhoto && (
              <button
                type="button"
                onClick={() => onPanel({ kind: "photo", log })}
                className="ml-auto grid size-7 shrink-0 place-items-center rounded-lg bg-white text-stone-500 dark:bg-slate-700 dark:text-slate-300"
                aria-label="查看体重秤照片"
              >
                <Camera size={14} aria-hidden />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function MilestoneRow({
  milestone,
  goal,
  onPanel,
}: {
  milestone: Milestone;
  goal: Goal;
  onPanel: (panel: Panel) => void;
}) {
  const { data } = useApp();
  const bucket = bucketById(data.buckets, milestone.rewardBucketId);
  const isWeight = goal.category === "weight";
  const verifierEnabled = data.verifierEnabled;
  const isNext = isWeight && goal.stabilization?.nextMilestoneId === milestone.id;
  const stabilizing = isNext && goal.stabilization ? goal.stabilization.consecutiveQualifyingDays : 0;
  const required = goal.stabilization?.requiredDays ?? goal.stabilizeDaysRequired;
  const spec = milestone.spec ?? {};

  return (
    <li
      className={cn(
        "flex items-center gap-3 rounded-2xl px-3 py-2.5",
        milestone.completed
          ? "bg-emerald-50/70 dark:bg-emerald-500/10"
          : isNext
            ? "bg-amber-50/80 ring-1 ring-amber-300/60 dark:bg-amber-400/10 dark:ring-amber-400/30"
            : "bg-stone-100/70 dark:bg-slate-800/60",
      )}
    >
      <span
        className={cn(
          "grid size-9 shrink-0 place-items-center rounded-xl",
          milestone.completed
            ? "bg-emerald-500 text-white"
            : isNext
              ? "bg-amber-400 text-stone-950"
              : "bg-white text-stone-400 dark:bg-slate-700 dark:text-slate-400",
        )}
      >
        {milestone.completed ? (
          <Check size={18} strokeWidth={3} aria-hidden />
        ) : isNext ? (
          <span className="tnum text-xs font-black">{stabilizing}/{required}</span>
        ) : (
          <Lock size={16} aria-hidden />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 text-sm font-semibold">
          <span className="truncate">{milestone.title}</span>
          {milestone.isMajor && <Crown size={14} className="shrink-0 text-amber-500" aria-label="重大里程碑" />}
        </p>
        <p className="tnum mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-stone-500 dark:text-slate-400">
          {milestone.targetValue !== null && <span>≤ {formatWeight(milestone.targetValue)}</span>}
          <span className={milestone.isMajor ? "font-bold text-amber-600 dark:text-amber-300" : ""}>
            +{milestone.rewardShards} 碎片 +{yuan(milestone.rewardAmount)}
          </span>
          {bucket && <span className="text-stone-400 dark:text-slate-500">· {bucket.name}</span>}
        </p>
        {isNext && (
          <p className="mt-1 text-xs font-semibold text-amber-700 dark:text-amber-300">
            稳住中 · 已连续 {stabilizing}/{required} 天
          </p>
        )}
        {!isWeight && milestone.reviewStatus === "pending_review" && (
          <p className="mt-1 text-xs font-semibold text-amber-700 dark:text-amber-300">等待裁判验收</p>
        )}
        {!isWeight && milestone.reviewStatus === "rejected" && (
          <p className="mt-1 text-xs font-semibold text-rose-600 dark:text-rose-300">
            需补充：{milestone.reviewNote || "请补充说明后重新提交"}
          </p>
        )}
        {milestone.hasEvidencePhoto && (
          <button
            type="button"
            onClick={() => onPanel({ kind: "milestonePhoto", milestone })}
            className="press mt-1 inline-flex items-center gap-1 rounded-full bg-white/80 px-2 py-0.5 text-[11px] font-semibold text-stone-500 hover:text-stone-800 dark:bg-slate-700/70 dark:text-slate-300 dark:hover:text-white"
          >
            <Camera size={11} aria-hidden />
            凭证截图
          </button>
        )}
        {spec.instruction && (
          <p className="mt-1.5 text-xs leading-relaxed text-stone-500 dark:text-slate-400">{spec.instruction}</p>
        )}
        {(spec.steps?.length ?? 0) > 0 && (
          <ol className="mt-1 list-decimal space-y-0.5 pl-4 text-xs text-stone-500 dark:text-slate-400">
            {(spec.steps ?? []).map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ol>
        )}
        {spec.doneCriteria && (
          <p className="mt-1 text-[11px] text-stone-400 dark:text-slate-500">过关标准：{spec.doneCriteria}</p>
        )}
        {spec.proofHint && (
          <p className="mt-0.5 text-[11px] text-stone-400 dark:text-slate-500">凭证提示：{spec.proofHint}</p>
        )}
      </div>
      {milestone.completed ? (
        <Trophy size={18} className="shrink-0 text-emerald-500" aria-hidden />
      ) : isWeight ? (
        <span className="shrink-0 text-xs text-stone-400 dark:text-slate-500">{isNext ? "稳住中" : "未解锁"}</span>
      ) : (
        <div className="flex shrink-0 items-center gap-1">
          {!verifierEnabled && (
            <>
              <button type="button" className="btn-ghost size-8 rounded-full px-0" onClick={() => onPanel({ kind: "milestone", goal, milestone })} aria-label="编辑里程碑">
                <Pencil size={14} aria-hidden />
              </button>
              <button type="button" className="btn-ghost size-8 rounded-full px-0" onClick={() => onPanel({ kind: "deleteMilestone", milestone })} aria-label="删除里程碑">
                <Trash2 size={14} aria-hidden />
              </button>
            </>
          )}
          {verifierEnabled ? (
            milestone.reviewStatus === "pending_review" ? (
              <span className="chip shrink-0 bg-amber-50 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300">待验收</span>
            ) : (
              <button
                type="button"
                onClick={() => onPanel({ kind: "submit", milestone })}
                className="press shrink-0 rounded-xl bg-emerald-500 px-2.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-600 disabled:opacity-40 dark:bg-emerald-400 dark:text-emerald-950"
              >
                {milestone.reviewStatus === "rejected" ? "重新提交" : "提交验收"}
              </button>
            )
          ) : (
            <button
              type="button"
              onClick={() => onPanel({ kind: "claim", milestone })}
              className="press shrink-0 rounded-xl bg-emerald-500 px-2.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-600 disabled:opacity-40 dark:bg-emerald-400 dark:text-emerald-950"
            >
              通关领取
            </button>
          )}
        </div>
      )}
    </li>
  );
}
