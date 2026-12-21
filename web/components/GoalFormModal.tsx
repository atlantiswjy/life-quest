import { Sparkles } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { BootstrapResponse, Goal, GoalCategory } from "../../shared/types";
import { api } from "../api";
import { useApp } from "../store";
import { formatWeight, parsePositiveInt, parseWeight, sortByOrder } from "../utils";
import { BUCKET_COLORS } from "./BucketFormModal";
import { Field, SegmentPicker, TextInput } from "./Field";
import { Modal } from "./Modal";

export function GoalFormModal({ goal, onClose }: { goal?: Goal; onClose: () => void }) {
  const { data, setBootstrap, toast, notifyError } = useApp();
  const [category, setCategory] = useState<GoalCategory>(goal?.category ?? "project");
  const [title, setTitle] = useState(goal?.title ?? "");
  const [description, setDescription] = useState(goal?.description ?? "");
  const [color, setColor] = useState<Goal["color"]>(goal?.color ?? "emerald");
  const [startWeight, setStartWeight] = useState(goal?.startWeight !== null && goal?.startWeight !== undefined ? String(goal.startWeight) : "");
  const [targetWeight, setTargetWeight] = useState(goal?.targetWeight !== null && goal?.targetWeight !== undefined ? String(goal.targetWeight) : "");
  const [stabilizeDays, setStabilizeDays] = useState(String(goal?.stabilizeDaysRequired ?? 3));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const editing = Boolean(goal);
  const defaultBucketId = data.buckets.find((bucket) => bucket.isDefault)?.id ?? "general";
  const buckets = sortByOrder(data.buckets).filter((bucket) => !bucket.archived);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) return setError("请填写目标名称");
    const days = parsePositiveInt(stabilizeDays);
    if (category === "weight" && (days === null || days < 1)) return setError("稳住天数至少为 1 天");
    if (category === "weight" && !editing) {
      const start = parseWeight(startWeight);
      const target = parseWeight(targetWeight);
      if (start === null || target === null) return setError("请填写起始与目标体重");
      if (target >= start) return setError("目标体重需低于起始体重");
    }
    setBusy(true);
    setError(null);
    try {
      let body: Record<string, unknown>;
      if (editing) {
        body = { title: title.trim(), description: description.trim(), color, stabilizeDaysRequired: days ?? undefined };
      } else {
        body = {
          title: title.trim(),
          description: description.trim(),
          category,
          color,
        };
        if (category === "weight") {
          const start = parseWeight(startWeight) ?? 0;
          const target = parseWeight(targetWeight) ?? 0;
          const stepCount = Math.max(1, Math.round(start - target));
          const steps = Math.min(stepCount, 8);
          body.startWeight = start;
          body.targetWeight = target;
          body.stabilizeDaysRequired = days ?? 3;
          body.milestones = buildWeightMilestones(start, target, steps, defaultBucketId);
        }
      }
      const result = editing
        ? await api.patch<{ goal: Goal; bootstrap: BootstrapResponse }>(`/api/goals/${goal!.id}`, body)
        : await api.post<{ goal: Goal; bootstrap: BootstrapResponse }>("/api/goals", body);
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: editing ? "目标已更新" : "目标已创建" });
      onClose();
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={editing ? "编辑目标" : "新建目标"} onClose={onClose} wide>
      <form onSubmit={submit} className="space-y-4">
        {!editing && (
          <Field label="目标类型">
            <SegmentPicker
              value={category}
              onChange={setCategory}
              options={[
                { value: "weight", label: "体重管理" },
                { value: "project", label: "项目闯关" },
                { value: "habit", label: "习惯养成" },
              ]}
            />
          </Field>
        )}
        <Field label="目标名称">
          <TextInput
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={
              category === "weight" ? "例如：健康减重到 70kg" : category === "habit" ? "例如：每天阅读 20 分钟" : "例如：上线个人作品集"
            }
            maxLength={60}
          />
        </Field>
        <Field label="描述（可选）">
          <textarea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="写点让自己有动力的话"
            rows={2}
            className="input resize-none"
            maxLength={200}
          />
        </Field>
        {category === "weight" && (
          <div className="space-y-3 rounded-2xl bg-emerald-50/70 p-4 dark:bg-emerald-500/10">
            {!editing && (
              <div className="grid grid-cols-2 gap-3">
                <Field label="起始体重（kg）">
                  <TextInput
                    type="number"
                    inputMode="decimal"
                    step={0.1}
                    min={25}
                    max={300}
                    value={startWeight}
                    onChange={(event) => setStartWeight(event.target.value)}
                    placeholder="例如 82.5"
                  />
                </Field>
                <Field label="目标体重（kg）">
                  <TextInput
                    type="number"
                    inputMode="decimal"
                    step={0.1}
                    min={25}
                    max={300}
                    value={targetWeight}
                    onChange={(event) => setTargetWeight(event.target.value)}
                    placeholder="例如 70.0"
                  />
                </Field>
              </div>
            )}
            <Field
              label="每个节点需稳住（天）"
              hint={
                editing && goal?.currentWeight !== null && goal?.currentWeight !== undefined
                  ? `当前体重 ${formatWeight(goal.currentWeight)}`
                  : "自动生成阶段节点，每关需连续达标才算过关"
              }
            >
              <TextInput
                type="number"
                inputMode="numeric"
                min={1}
                step={1}
                value={stabilizeDays}
                onChange={(event) => setStabilizeDays(event.target.value)}
              />
            </Field>
          </div>
        )}
        <Field label="主题色">
          <div className="flex gap-2">
            {BUCKET_COLORS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-label={option.label}
                aria-pressed={color === option.value}
                onClick={() => setColor(option.value)}
                className={`press grid size-10 place-items-center rounded-full ${
                  color === option.value
                    ? "ring-2 ring-stone-900 ring-offset-2 dark:ring-white dark:ring-offset-slate-800"
                    : ""
                }`}
              >
                <span className={`bucket-solid bucket-color-${option.value} size-7 rounded-full`} />
              </button>
            ))}
          </div>
        </Field>
        {category === "weight" && !editing && startWeight && targetWeight && (
          <p className="flex items-center gap-2 text-xs text-stone-500 dark:text-slate-400">
            <Sparkles size={14} className="text-amber-500" aria-hidden />
            {(() => {
              const start = parseWeight(startWeight);
              const target = parseWeight(targetWeight);
              if (start === null || target === null || target >= start) return "填写起始与目标体重后自动生成关卡";
              const steps = Math.min(Math.max(1, Math.round(start - target)), 8);
              return `将自动生成 ${steps} 个阶段关卡，奖金默认存入「${buckets.find((bucket) => bucket.id === defaultBucketId)?.name ?? "综合额度"}」`;
            })()}
          </p>
        )}
        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm font-medium text-rose-600 dark:bg-rose-500/15 dark:text-rose-300">
            {error}
          </p>
        )}
        <button type="submit" className="btn-primary w-full" disabled={busy}>
          {busy ? "保存中…" : editing ? "保存修改" : "创建目标"}
        </button>
      </form>
    </Modal>
  );
}

/** Evenly spaced weight milestones from start down to the target weight. */
function buildWeightMilestones(start: number, target: number, steps: number, rewardBucketId: string) {
  const milestones: Array<{
    title: string;
    targetValue: number;
    rewardShards: number;
    rewardAmount: number;
    rewardBucketId: string;
    isMajor: boolean;
  }> = [];
  for (let index = 1; index <= steps; index += 1) {
    const raw = start - ((start - target) * index) / steps;
    const value = Math.round(raw * 10) / 10;
    const isFinal = index === steps;
    const isMajor = isFinal || index % 3 === 0;
    milestones.push({
      title: isFinal ? `抵达 ${value.toFixed(1)}kg` : `稳住 ${value.toFixed(1)}kg`,
      targetValue: value,
      rewardShards: isMajor ? 2 : 1,
      rewardAmount: isMajor ? 500 : 200,
      rewardBucketId,
      isMajor,
    });
  }
  return milestones;
}