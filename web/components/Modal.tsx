import { X } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";

export function Modal({
  title,
  onClose,
  children,
  footer,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Enter") return;
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);

  const content = (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center bg-slate-950/45 p-0 text-stone-900 backdrop-blur-[2px] sm:items-center sm:p-4 dark:text-slate-100"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className={`card flex max-h-[88dvh] w-full animate-toast-in flex-col overflow-hidden rounded-b-none bg-white text-stone-900 sm:rounded-3xl dark:bg-slate-900 dark:text-slate-100 ${wide ? "sm:max-w-2xl" : "sm:max-w-md"}`}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex shrink-0 items-center justify-between border-b border-stone-200/70 px-5 py-4 dark:border-slate-700/60">
          <h2 className="text-base font-bold text-stone-900 dark:text-slate-100">{title}</h2>
          <button type="button" className="btn-ghost size-9 rounded-full px-0" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </header>
        <div className="desktop-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && (
          <footer className="safe-bottom shrink-0 border-t border-stone-200/70 px-5 py-3 dark:border-slate-700/60">
            {footer}
          </footer>
        )}
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
