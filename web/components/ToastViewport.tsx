import { Flame, Info, Sparkles, Trophy, X } from "lucide-react";
import { useToasts, type ToastKind } from "../store";

const KIND_META: Record<ToastKind, { className: string; icon: typeof Sparkles }> = {
  reward: {
    className: "bg-amber-400 text-stone-950 shadow-[0_10px_24px_-10px_rgb(245_158_11/0.8)]",
    icon: Sparkles,
  },
  milestone: {
    className: "bg-slate-900 text-white shadow-[0_10px_24px_-10px_rgb(15_23_42/0.6)] dark:bg-white dark:text-slate-900",
    icon: Trophy,
  },
  weekly: {
    className: "bg-emerald-500 text-white shadow-[0_10px_24px_-10px_rgb(16_185_129/0.8)]",
    icon: Flame,
  },
  resist: {
    className: "bg-emerald-500 text-white shadow-[0_10px_24px_-10px_rgb(16_185_129/0.8)]",
    icon: Sparkles,
  },
  info: {
    className: "bg-slate-900 text-white shadow-[0_10px_24px_-10px_rgb(15_23_42/0.6)] dark:bg-white dark:text-slate-900",
    icon: Info,
  },
};

export function ToastViewport() {
  const toasts = useToasts();
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 top-0 z-[80] flex flex-col items-center gap-2 px-4 pt-[max(env(safe-area-inset-top),12px)] sm:inset-x-auto sm:right-6 sm:top-5 sm:items-end sm:px-0"
    >
      {toasts.map((item) => {
        const meta = KIND_META[item.kind];
        const Icon = meta.icon;
        return (
          <div
            key={item.id}
            className={`pointer-events-auto flex w-full max-w-sm animate-toast-in items-center gap-3 rounded-2xl px-4 py-3 ${meta.className}`}
          >
            <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-white/20">
              <Icon size={18} aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-bold leading-tight">{item.title}</p>
              {item.detail && <p className="mt-0.5 text-xs font-medium opacity-80">{item.detail}</p>}
            </div>
          </div>
        );
      })}
    </div>
  );
}
