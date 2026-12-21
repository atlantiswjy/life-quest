import type { InputHTMLAttributes, ReactNode, SelectHTMLAttributes } from "react";

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-stone-400 dark:text-slate-500">{hint}</span>}
    </label>
  );
}

type InputProps = InputHTMLAttributes<HTMLInputElement>;
export const TextInput = (props: InputProps) => <input {...props} className={`input ${props.className ?? ""}`} />;

type SelectProps = SelectHTMLAttributes<HTMLSelectElement>;
export const SelectInput = ({ children, ...props }: SelectProps & { children: ReactNode }) => (
  <select {...props} className={`input ${props.className ?? ""}`}>
    {children}
  </select>
);

export function SegmentPicker<T extends string>({
  value,
  onChange,
  options,
}: {
  value: T;
  onChange: (value: T) => void;
  options: Array<{ value: T; label: string }>;
}) {
  return (
    <div className="card-soft flex gap-1 rounded-2xl p-1">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          onClick={() => onChange(option.value)}
          className={`press flex min-h-10 flex-1 items-center justify-center rounded-xl px-2 text-sm font-semibold transition-colors ${
            option.value === value
              ? "bg-white text-stone-900 shadow-card dark:bg-slate-900 dark:text-white"
              : "text-stone-500 dark:text-slate-400"
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}