import { createPortal } from "react-dom";

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel = "取消",
  tone = "primary",
  busy,
  onConfirm,
  onClose,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: "primary" | "danger" | "emerald";
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const content = (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/45 p-4 text-stone-900 backdrop-blur-[2px] dark:text-slate-100"
      onClick={onClose}
      role="alertdialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="card w-full max-w-sm animate-pop bg-white p-5 text-stone-900 dark:bg-slate-900 dark:text-slate-100" onClick={(event) => event.stopPropagation()}>
        <h3 className="text-base font-bold text-stone-900 dark:text-slate-100">{title}</h3>
        <p className="mt-2 text-sm leading-relaxed text-stone-600 dark:text-slate-300">{message}</p>
        <div className="mt-5 flex gap-2">
          <button type="button" className="btn-soft flex-1" onClick={onClose} disabled={busy}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`flex-1 ${tone === "danger" ? "btn-danger" : tone === "emerald" ? "btn-emerald" : "btn-primary"}`}
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? "处理中…" : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}