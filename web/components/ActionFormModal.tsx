import { useState, type FormEvent } from "react";
import type { ActionItem, Bucket, Goal } from "../../shared/types";
import { api, ApiError } from "../api";
import { useApp } from "../store";
import { cn, parseAmount, parsePositiveInt, sortByOrder } from "../utils";
import { Field, SelectInput, TextInput } from "./Field";
import { Modal } from "./Modal";

export function ActionFormModal({
  action,
  onClose,
}: {
  action?: ActionItem;
  onClose: () => void;
}) {
  const { data, setBootstrap, toast, notifyError } = useApp();
  const [title, setTitle] = useState(action?.title ?? "");
  const [rewardAmount, setRewardAmount] = useState(action ? String(action.rewardAmount) : "50");
  const [bucketId, setBucketId] = useState(action?.bucketId ?? data.buckets[0]?.id ?? "general");
  const [goalId, setGoalId] = useState<string>(action?.goalId ?? "");
  const [maxPerDay, setMaxPerDay] = useState(action ? String(action.maxPerDay) : "1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rewardsLocked = data.verifierEnabled;

  const buckets = sortByOrder(data.buckets).filter((bucket) => !bucket.archived);
  const goals = sortByOrder(data.goals).filter((goal) => goal.status === "active");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const amount = parseAmount(rewardAmount);
    const maxPerDayValue = parsePositiveInt(maxPerDay);
    if (!title.trim()) return setError("请填写行动名称");
    if (amount === null || amount <= 0) return setError("奖励需为大于 0 的整数");
    if (maxPerDayValue === null || maxPerDayValue < 1) return setError("每日上限至少为 1 次");
    setBusy(true);
    setError(null);
    try {
      const body = {
        title: title.trim(),
        rewardAmount: amount,
        bucketId,
        goalId: goalId || null,
        maxPerDay: maxPerDayValue,
      };
      const result = action
        ? await api.patch<{ action: ActionItem; bootstrap: import("../../shared/types").BootstrapResponse }>(
            `/api/actions/${action.id}`,
            body,
          )
        : await api.post<{ action: ActionItem; bootstrap: import("../../shared/types").BootstrapResponse }>(
            "/api/actions",
            body,
          );
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: action ? "行动已更新" : "行动已创建" });
      onClose();
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={action ? "编辑行动" : "新建行动"} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Field label="行动名称">
          <TextInput
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="例如：完成 30 分钟力量训练"
            maxLength={60}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="每次奖励（¥）">
            <TextInput
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              value={rewardAmount}
              disabled={rewardsLocked}
              onChange={(event) => setRewardAmount(event.target.value)}
            />
          </Field>
          <Field label="每日上限（次）">
            <TextInput
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              value={maxPerDay}
              onChange={(event) => setMaxPerDay(event.target.value)}
            />
          </Field>
        </div>
        {rewardsLocked && (
          <p className="text-xs text-stone-400 dark:text-slate-500">奖励额度由规则锁定</p>
        )}
        <Field label="攒入额度池">
          <SelectInput value={bucketId} onChange={(event) => setBucketId(event.target.value)}>
            {buckets.map((bucket: Bucket) => (
              <option key={bucket.id} value={bucket.id}>
                {bucket.name}
              </option>
            ))}
          </SelectInput>
        </Field>
        <Field label="归属目标（可选）">
          <SelectInput value={goalId} onChange={(event) => setGoalId(event.target.value)}>
            <option value="">不归属目标</option>
            {goals.map((goal: Goal) => (
              <option key={goal.id} value={goal.id}>
                {goal.title}
              </option>
            ))}
          </SelectInput>
        </Field>
        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm font-medium text-rose-600 dark:bg-rose-500/15 dark:text-rose-300">
            {error}
          </p>
        )}
        <button type="submit" className="btn-primary w-full" disabled={busy}>
          {busy ? "保存中…" : action ? "保存修改" : "创建行动"}
        </button>
      </form>
    </Modal>
  );
}
