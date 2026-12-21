export function Segmented<T extends string>({
  value,
  onChange,
  options,
}: {
  value: T;
  onChange: (value: T) => void;
  options: Array<{ value: T; label: string; count?: number }>;
}) {
  return (
    <div className="card-soft flex gap-1 rounded-2xl p-1" role="tablist">
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(option.value)}
            className={`press tnum flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-xl px-2 text-sm font-semibold transition-colors ${
              active
                ? "bg-white text-stone-900 shadow-card dark:bg-slate-900 dark:text-white"
                : "text-stone-500 hover:text-stone-800 dark:text-slate-400 dark:hover:text-slate-100"
            }`}
          >
            {option.label}
            {option.count !== undefined && (
              <span
                className={`rounded-full px-1.5 text-[11px] ${
                  active ? "bg-amber-100 text-amber-700 dark:bg-amber-400/20 dark:text-amber-300" : "opacity-60"
                }`}
              >
                {option.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}