import { useState, type FormEvent } from "react";
import type { BootstrapResponse, Bucket, Goal, Milestone } from "../../shared/types";
import { api } from "../api";
import { useApp } from "../store";
import { parseAmount, parsePositiveInt, parseWeight, sortByOrder } from "../utils";
import { Field, TextInput } from "./Field";
import { Modal } from "./Modal";

export function MilestoneFormModal({
  goal,
  milestone,
  onClose,
}: {
  goal: Goal;
  milestone?: Milestone;
  onClose: () => void;
}) {
  const { data, setBootstrap, toast, notifyError } = useApp();
  const isWeight = goal.category === "weight";
  const buckets = sortByOrder(data.buckets).filter((bucket) => !bucket.archived);
  const [title, setTitle] = useState(milestone?.title ?? "");
  const [targetValue, setTargetValue] = useState(
    milestone?.targetValue !== null && milestone?.targetValue !== undefined ? String(milestone.targetValue) : "",
  );
  const [rewardShards, setRewardShards] = useState(String(milestone?.rewardShards ?? 1));
  const [rewardAmount, setRewardAmount] = useState(String(milestone?.rewardAmount ?? 200));
  const [rewardBucketId, setRewardBucketId] = useState(
    milestone?.rewardBucketId ?? data.buckets.find((bucket) => bucket.isDefault)?.id ?? "general",
  );
  const [isMajor, setIsMajor] = useState(milestone?.isMajor ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rewardsLocked = data.verifierEnabled;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const shards = parsePositiveInt(rewardShards);
    const amount = parseAmount(rewardAmount);
    const target = isWeight ? parseWeight(targetValue) : null;
    if (!title.trim()) return setError("请填写里程碑名称");
    if (isWeight && target === null) return setError("请填写目标体重");
    if (shards === null) return setError("碎片数需为非负整数");
    if (amount === null) return setError("奖励需为非负整数");
    setBusy(true);
    setError(null);
    try {
      const body = {
        title: title.trim(),
        targetValue: target,
        rewardShards: shards,
        rewardAmount: amount,
        rewardBucketId,
        isMajor,
      };
      const result = milestone
        ? await api.patch<{ milestone: Milestone; bootstrap: BootstrapResponse }>(
            `/api/milestones/${milestone.id}`,
            body,
          )
        : await api.post<{ milestone: Milestone; bootstrap: BootstrapResponse }>(
            `/api/goals/${goal.id}/milestones`,
            body,
          );
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: milestone ? "里程碑已更新" : "里程碑已添加" });
      onClose();
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={milestone ? "编辑里程碑" : "添加里程碑"} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Field label="里程碑名称">
          <TextInput
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={isWeight ? "例如：稳住 76kg" : "例如：完成第一章初稿"}
            maxLength={60}
          />
        </Field>
        {isWeight && (
          <Field label="目标体重（kg）" hint="最近连续达标天数均不超过该体重，即视为过关">
            <TextInput
              type="number"
              inputMode="decimal"
              min={25}
              max={300}
              step={0.1}
              value={targetValue}
              onChange={(event) => setTargetValue(event.target.value)}
              placeholder="例如 76.0"
            />
          </Field>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="碎片（◆）">
            <TextInput
              type="number"
              inputMode="numeric"
              min={0}
              step={1}
              value={rewardShards}
              disabled={rewardsLocked}
              onChange={(event) => setRewardShards(event.target.value)}
            />
          </Field>
          <Field label="奖金（¥）">
            <TextInput
              type="number"
              inputMode="numeric"
              min={0}
              step={1}
              value={rewardAmount}
              disabled={rewardsLocked}
              onChange={(event) => setRewardAmount(event.target.value)}
            />
          </Field>
        </div>
        {rewardsLocked && (
          <p className="text-xs text-stone-400 dark:text-slate-500">奖励额度由规则锁定</p>
        )}
        <Field label="奖金存入">
          <select value={rewardBucketId} onChange={(event) => setRewardBucketId(event.target.value)} className="input">
            {buckets.map((bucket: Bucket) => (
              <option key={bucket.id} value={bucket.id}>
                {bucket.name}
              </option>
            ))}
          </select>
        </Field>
        <label className="flex cursor-pointer items-center justify-between rounded-2xl bg-stone-100 px-4 py-3 text-sm font-semibold dark:bg-slate-800">
          <span>设为重大里程碑</span>
          <input
            type="checkbox"
            checked={isMajor}
            onChange={(event) => setIsMajor(event.target.checked)}
            className="size-5 accent-amber-500"
          />
        </label>
        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm font-medium text-rose-600 dark:bg-rose-500/15 dark:text-rose-300">
            {error}
          </p>
        )}
        <button type="submit" className="btn-primary w-full" disabled={busy}>
          {busy ? "保存中…" : milestone ? "保存修改" : "添加里程碑"}
        </button>
      </form>
    </Modal>
  );
}
