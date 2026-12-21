import { ArrowLeftRight } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { BootstrapResponse } from "../../shared/types";
import { api } from "../api";
import { useApp } from "../store";
import { bucketColorClass, bucketName, cn, parseAmount, sortByOrder, yuan } from "../utils";
import { Field, TextInput } from "./Field";
import { Modal } from "./Modal";

export function TransferModal({ targetId, onClose }: { targetId?: string; onClose: () => void }) {
  const { data, setBootstrap, toast, notifyError } = useApp();
  const defaultBucket = data.buckets.find((bucket) => bucket.isDefault);
  const targets = sortByOrder(data.buckets).filter(
    (bucket) => !bucket.archived && !bucket.isDefault,
  );
  const [toBucketId, setToBucketId] = useState(
    targetId && targets.some((bucket) => bucket.id === targetId) ? targetId : (targets[0]?.id ?? ""),
  );
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const value = parseAmount(amount);
    if (!defaultBucket) return setError("未找到综合额度");
    if (!toBucketId) return setError("请选择目标额度池");
    if (value === null || value <= 0) return setError("请输入大于 0 的整数金额");
    if (value > defaultBucket.balance) return setError(`综合额度仅剩 ${yuan(defaultBucket.balance)}`);
    setBusy(true);
    setError(null);
    try {
      const result = await api.post<{ ok: true; bootstrap: BootstrapResponse }>("/api/buckets/transfer", {
        fromBucketId: defaultBucket.id,
        toBucketId,
        amount: value,
      });
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: `已划转 ${yuan(value)}`, detail: `到 ${bucketName(data.buckets, toBucketId)}` });
      onClose();
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="划转额度" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <div className="card-soft flex items-center justify-between gap-3 px-4 py-3 text-sm">
          <span className="flex items-center gap-2 font-semibold text-stone-600 dark:text-slate-300">
            <ArrowLeftRight size={16} aria-hidden /> 从
            <span className="chip bucket-bg bucket-color-amber">{defaultBucket?.name ?? "综合额度"}</span>
          </span>
          <span className="tnum font-bold">{yuan(defaultBucket?.balance ?? 0)}</span>
        </div>
        <Field label="划转到">
          <div className="grid grid-cols-2 gap-2">
            {targets.map((bucket) => (
              <button
                key={bucket.id}
                type="button"
                onClick={() => setToBucketId(bucket.id)}
                className={cn(
                  "press flex items-center gap-2 rounded-2xl border px-3 py-2.5 text-left text-sm font-semibold transition-colors",
                  toBucketId === bucket.id
                    ? "border-amber-400 bg-amber-50 dark:bg-amber-400/10"
                    : "border-stone-200 dark:border-slate-700",
                )}
              >
                <span className={`size-2.5 rounded-full bucket-solid ${bucketColorClass(bucket.color)}`} />
                <span className="truncate">{bucket.name}</span>
              </button>
            ))}
          </div>
        </Field>
        <Field label="金额（¥）" hint={defaultBucket ? `最多可划转 ${yuan(defaultBucket.balance)}` : undefined}>
          <TextInput
            type="number"
            inputMode="numeric"
            min={1}
            step={1}
            autoFocus
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
            placeholder="例如 200"
          />
        </Field>
        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm font-medium text-rose-600 dark:bg-rose-500/15 dark:text-rose-300">
            {error}
          </p>
        )}
        <button type="submit" className="btn-primary w-full" disabled={busy || !toBucketId}>
          {busy ? "划转中…" : "确认划转"}
        </button>
      </form>
    </Modal>
  );
}