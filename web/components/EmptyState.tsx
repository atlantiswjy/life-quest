import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

export function EmptyState({
  icon: Icon,
  title,
  hint,
  action,
}: {
  icon: LucideIcon;
  title: string;
  hint: string;
  action?: ReactNode;
}) {
  return (
    <div className="card flex flex-col items-center px-6 py-10 text-center">
      <span className="grid size-14 place-items-center rounded-2xl bg-amber-100/70 text-amber-600 dark:bg-amber-400/15 dark:text-amber-300">
        <Icon size={26} strokeWidth={1.8} aria-hidden />
      </span>
      <h3 className="mt-4 text-base font-bold">{title}</h3>
      <p className="mt-1 max-w-xs text-sm text-stone-500 dark:text-slate-400">{hint}</p>
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}