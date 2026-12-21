import { useState, type FormEvent } from "react";
import type { Bucket, BucketColor, BootstrapResponse } from "../../shared/types";
import { api } from "../api";
import { useApp } from "../store";
import { bucketColorClass, cn } from "../utils";
import { BUCKET_ICONS, BucketIcon } from "../utils";
import { Field, TextInput } from "./Field";
import { Modal } from "./Modal";

export const BUCKET_COLORS: Array<{ value: BucketColor; label: string }> = [
  { value: "amber", label: "琥珀" },
  { value: "indigo", label: "靛蓝" },
  { value: "emerald", label: "翠绿" },
  { value: "rose", label: "玫红" },
  { value: "sky", label: "天蓝" },
  { value: "violet", label: "紫色" },
];

export function BucketFormModal({ bucket, onClose }: { bucket?: Bucket; onClose: () => void }) {
  const { setBootstrap, toast, notifyError } = useApp();
  const [name, setName] = useState(bucket?.name ?? "");
  const [color, setColor] = useState<BucketColor>(bucket?.color ?? "indigo");
  const [icon, setIcon] = useState<string>(bucket?.icon ?? "gift");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return setError("请填写名称");
    setBusy(true);
    setError(null);
    try {
      const result = bucket
        ? await api.patch<{ bucket: Bucket; bootstrap: BootstrapResponse }>(`/api/buckets/${bucket.id}`, {
            name: name.trim(),
            color,
            icon,
          })
        : await api.post<{ bucket: Bucket; bootstrap: BootstrapResponse }>("/api/buckets", {
            name: name.trim(),
            color,
            icon,
          });
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: bucket ? "额度池已更新" : "额度池已创建" });
      onClose();
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={bucket ? "编辑额度池" : "新建额度池"} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Field label="名称">
          <TextInput
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：旅行基金"
            maxLength={20}
          />
        </Field>
        <Field label="颜色">
          <div className="flex gap-2">
            {BUCKET_COLORS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-label={option.label}
                aria-pressed={color === option.value}
                onClick={() => setColor(option.value)}
                className={cn(
                  "press grid size-10 place-items-center rounded-full",
                  color === option.value && "ring-2 ring-stone-900 ring-offset-2 dark:ring-white dark:ring-offset-slate-800",
                )}
              >
                <span className={`size-7 rounded-full bucket-solid ${bucketColorClass(option.value)}`} />
              </button>
            ))}
          </div>
        </Field>
        <Field label="图标">
          <div className="grid grid-cols-6 gap-2">
            {BUCKET_ICONS.map((key) => (
              <button
                key={key}
                type="button"
                aria-label={key}
                aria-pressed={icon === key}
                onClick={() => setIcon(key)}
                className={cn(
                  "press grid size-11 place-items-center rounded-2xl border transition-colors",
                  icon === key
                    ? "border-amber-400 bg-amber-50 text-amber-600 dark:bg-amber-400/10 dark:text-amber-300"
                    : "border-stone-200 text-stone-500 dark:border-slate-700 dark:text-slate-400",
                )}
              >
                <BucketIcon name={key} size={20} />
              </button>
            ))}
          </div>
        </Field>
        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm font-medium text-rose-600 dark:bg-rose-500/15 dark:text-rose-300">
            {error}
          </p>
        )}
        <button type="submit" className="btn-primary w-full" disabled={busy}>
          {busy ? "保存中…" : bucket ? "保存修改" : "创建额度池"}
        </button>
      </form>
    </Modal>
  );
}