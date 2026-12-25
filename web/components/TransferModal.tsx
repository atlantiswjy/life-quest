import { useState, type FormEvent } from "react";
import type { BootstrapResponse } from "../../shared/types";
import { api } from "../api";
import { useApp } from "../store";
import { bucketColorClass, bucketName, cn, parseAmount, sortByOrder, yuan } from "../utils";
import { Field, TextInput } from "./Field";
import { Modal } from "./Modal";

export function TransferModal({
  fromId,
  targetId,
  onClose,
}: {
  fromId?: string;
  targetId?: string;
  onClose: () => void;
}) {
  const { data, setBootstrap, toast, notifyError } = useApp();
  const activeBuckets = sortByOrder(data.buckets).filter((bucket) => !bucket.archived);

  const pickInitialFrom = (): string => {
    if (fromId && activeBuckets.some((bucket) => bucket.id === fromId)) return fromId;
    const richest = [...activeBuckets].sort((a, b) => b.balance - a.balance)[0];
    if (richest && richest.balance > 0) return richest.id;
    return activeBuckets.find((bucket) => bucket.isDefault)?.id ?? activeBuckets[0]?.id ?? "";
  };

  const [fromBucketId, setFromBucketId] = useState(pickInitialFrom);
  const fromBucket = activeBuckets.find((bucket) => bucket.id === fromBucketId);
  const targets = activeBuckets.filter((bucket) => bucket.id !== fromBucketId);

  const [toBucketId, setToBucketId] = useState(() => {
    const initialFrom = pickInitialFrom();
    const initialTargets = activeBuckets.filter((bucket) => bucket.id !== initialFrom);
    if (targetId && initialTargets.some((bucket) => bucket.id === targetId)) return targetId;
    return initialTargets.find((bucket) => bucket.isDefault)?.id ?? initialTargets[0]?.id ?? "";
  });
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectFrom = (nextFromId: string) => {
    setFromBucketId(nextFromId);
    setError(null);
    if (toBucketId === nextFromId) {
      const nextTarget = activeBuckets.find((bucket) => bucket.id !== nextFromId);
      setToBucketId(nextTarget?.id ?? "");
    }
  };

  const maxTransfer = fromBucket?.balance ?? 0;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const value = parseAmount(amount);
    if (!fromBucket) return setError("请选择转出额度池");
    if (!toBucketId || toBucketId === fromBucket.id) return setError("请选择不同的转入额度池");
    if (value === null || value <= 0) return setError("请输入大于 0 的整数金额");
    if (value > fromBucket.balance) return setError(`${fromBucket.name}仅剩 ${yuan(fromBucket.balance)}`);
    setBusy(true);
    setError(null);
    try {
      const result = await api.post<{ ok: true; bootstrap: BootstrapResponse }>("/api/buckets/transfer", {
        fromBucketId: fromBucket.id,
        toBucketId,
        amount: value,
      });
      setBootstrap(result.bootstrap);
      toast({
        kind: "info",
        title: `已划转 ${yuan(value)}`,
        detail: `${fromBucket.name} → ${bucketName(data.buckets, toBucketId)}`,
      });
      onClose();
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="划转额度" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4 text-stone-900 dark:text-slate-100">
        <Field label="从哪个额度池转出">
          <div className="grid grid-cols-2 gap-2">
            {activeBuckets.map((bucket) => {
              const selected = fromBucketId === bucket.id;
              return (
                <button
                  key={bucket.id}
                  type="button"
                  onClick={() => selectFrom(bucket.id)}
                  className={cn(
                    "press flex items-center justify-between gap-2 rounded-2xl border px-3 py-2.5 text-left text-sm font-semibold transition-colors",
                    selected
                      ? "border-amber-400 bg-amber-50 text-stone-900 dark:border-amber-400/80 dark:bg-amber-400/15 dark:text-white"
                      : "border-stone-200 bg-white text-stone-700 hover:bg-stone-50 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-200 dark:hover:bg-slate-800",
                    bucket.balance === 0 && !selected && "opacity-65",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className={`size-2.5 shrink-0 rounded-full bucket-solid ${bucketColorClass(bucket.color)}`} />
                    <span className="truncate">{bucket.name}</span>
                  </span>
                  <span className="tnum shrink-0 text-xs font-bold text-stone-500 dark:text-slate-300">
                    {yuan(bucket.balance)}
                  </span>
                </button>
              );
            })}
          </div>
        </Field>

        <Field label="划转到">
          <div className="grid grid-cols-2 gap-2">
            {targets.map((bucket) => {
              const selected = toBucketId === bucket.id;
              return (
                <button
                  key={bucket.id}
                  type="button"
                  onClick={() => {
                    setToBucketId(bucket.id);
                    setError(null);
                  }}
                  className={cn(
                    "press flex items-center justify-between gap-2 rounded-2xl border px-3 py-2.5 text-left text-sm font-semibold transition-colors",
                    selected
                      ? "border-amber-400 bg-amber-50 text-stone-900 dark:border-amber-400/80 dark:bg-amber-400/15 dark:text-white"
                      : "border-stone-200 bg-white text-stone-700 hover:bg-stone-50 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-200 dark:hover:bg-slate-800",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className={`size-2.5 shrink-0 rounded-full bucket-solid ${bucketColorClass(bucket.color)}`} />
                    <span className="truncate">{bucket.name}</span>
                  </span>
                  <span className="tnum shrink-0 text-xs font-bold text-stone-400 dark:text-slate-400">
                    {yuan(bucket.balance)}
                  </span>
                </button>
              );
            })}
          </div>
        </Field>

        <Field
          label="金额（¥）"
          hint={
            fromBucket
              ? maxTransfer > 0
                ? `${fromBucket.name}最多可划转 ${yuan(maxTransfer)}`
                : `${fromBucket.name}当前余额为 ¥0，请先选择有余额的额度池`
              : undefined
          }
        >
          <div className="space-y-2">
            <TextInput
              type="number"
              inputMode="numeric"
              min={1}
              max={maxTransfer > 0 ? maxTransfer : undefined}
              step={1}
              autoFocus
              value={amount}
              onChange={(event) => {
                setAmount(event.target.value);
                setError(null);
              }}
              placeholder={maxTransfer > 0 ? `例如 ${Math.min(maxTransfer, 100)}` : "暂无可划转余额"}
              disabled={maxTransfer <= 0}
            />
            {maxTransfer > 0 && (
              <div className="flex flex-wrap gap-2">
                {maxTransfer >= 2 && (
                  <button
                    type="button"
                    onClick={() => {
                      setAmount(String(Math.floor(maxTransfer / 2)));
                      setError(null);
                    }}
                    className="press rounded-full bg-stone-100 px-3 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-200/80 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    转一半 ({yuan(Math.floor(maxTransfer / 2))})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setAmount(String(maxTransfer));
                    setError(null);
                  }}
                  className="press rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-800 hover:bg-amber-200/80 dark:bg-amber-400/20 dark:text-amber-300"
                >
                  全部划转 ({yuan(maxTransfer)})
                </button>
              </div>
            )}
          </div>
        </Field>

        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm font-medium text-rose-600 dark:bg-rose-500/15 dark:text-rose-300">
            {error}
          </p>
        )}

        <button
          type="submit"
          className="btn-primary w-full"
          disabled={busy || !toBucketId || maxTransfer <= 0}
        >
          {busy ? "划转中…" : "确认划转"}
        </button>
      </form>
    </Modal>
  );
}