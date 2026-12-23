import { useId, useState } from "react";
import type { Goal, WeightLog } from "../../shared/types";
import { cn, formatWeight, parseDateKey } from "../utils";

const PAD = { top: 16, right: 62, bottom: 24, left: 40 };

export function WeightTrendChart({ goal, logs }: { goal: Goal; logs: WeightLog[] }) {
  const gradientId = useId();
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const points = [...logs]
    .filter((log) => log.goalId === goal.id)
    .sort((a, b) => a.logDate.localeCompare(b.logDate))
    .map((log) => ({ x: parseDateKey(log.logDate).getTime(), y: log.weightKg, label: log.logDate }));

  const markers = goal.milestones
    .filter((milestone) => milestone.completed && milestone.completedAt)
    .map((milestone) => ({ at: new Date(milestone.completedAt as string).getTime(), title: milestone.title }))
    .sort((a, b) => a.at - b.at);

  const target = goal.targetWeight;
  const values = [...points.map((point) => point.y), ...(target !== null ? [target] : [])].filter(
    (value) => Number.isFinite(value),
  );
  if (values.length === 0) {
    return (
      <div className="card-soft px-4 py-8 text-center text-xs text-stone-500 dark:text-slate-400">
        还没有体重记录，称重后将自动绘制趋势曲线
      </div>
    );
  }
  const minValue = Math.min(...values);
  const maxValue = Math.max(...values);
  const span = Math.max(maxValue - minValue, 2);
  const xValues = points.length > 0 ? points.map((point) => point.x) : [Date.now()];
  const xMin = Math.min(...xValues);
  const xMax = Math.max(...xValues, xMin + 86400000);
  const width = 320;
  const height = 180;

  const toX = (value: number) => PAD.left + ((value - xMin) / Math.max(xMax - xMin, 1)) * (width - PAD.left - PAD.right);
  const toY = (value: number) => PAD.top + (1 - (value - minValue) / span) * (height - PAD.top - PAD.bottom);

  const linePath = points
    .map((point, index) => `${index === 0 ? "M" : "L"}${toX(point.x).toFixed(1)} ${toY(point.y).toFixed(1)}`)
    .join(" ");
  const areaPath = points.length
    ? `${linePath} L${toX(points[points.length - 1].x).toFixed(1)} ${height - PAD.bottom} L${toX(points[0].x).toFixed(1)} ${height - PAD.bottom} Z`
    : "";
  const latestIndex = points.length - 1;
  const active = activeIndex === null ? null : points[activeIndex];
  const latest = points[latestIndex];
  const yTicks = [maxValue, (maxValue + minValue) / 2, minValue];

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-auto max-h-56 w-full touch-pan-y"
        role="img"
        aria-label={`体重趋势图，最近记录 ${latest ? formatWeight(latest.y) : "暂无"}`}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="rgb(16 185 129)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="rgb(16 185 129)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {yTicks.map((tick) => (
          <g key={tick}>
            <line
              x1={PAD.left}
              x2={width - PAD.right}
              y1={toY(tick)}
              y2={toY(tick)}
              className="stroke-stone-200/80 dark:stroke-slate-700"
              strokeDasharray="3 5"
            />
            <text x={PAD.left - 8} y={toY(tick) + 4} textAnchor="end" className="fill-stone-400 text-[10px] dark:fill-slate-500">
              {tick.toFixed(1)}
            </text>
          </g>
        ))}
        {target !== null && (
          <g>
            <line
              x1={PAD.left}
              x2={width - PAD.right}
              y1={toY(target)}
              y2={toY(target)}
              className="stroke-amber-500"
              strokeWidth="1.5"
              strokeDasharray="6 4"
            />
            <text
              x={width - PAD.right + 6}
              y={toY(target) + 4}
              className="fill-amber-600 text-[10px] font-semibold dark:fill-amber-300"
            >
              目标 {target.toFixed(1)}
            </text>
          </g>
        )}
        {points.length > 1 && <path d={areaPath} fill={`url(#${gradientId})`} />}
        {points.length > 1 && (
          <path
            d={linePath}
            fill="none"
            className="stroke-emerald-500"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {points.map((point, index) => {
          const isLatest = index === latestIndex;
          return (
            <circle
              key={point.label}
              cx={toX(point.x)}
              cy={toY(point.y)}
              r={isLatest ? 4.5 : 2.6}
              className={isLatest ? "fill-emerald-500 stroke-white dark:stroke-slate-900" : "fill-emerald-400/70"}
              strokeWidth={isLatest ? 2 : 0}
            />
          );
        })}
        {markers.map((marker) => (
          <g key={marker.at}>
            <line
              x1={toX(marker.at)}
              x2={toX(marker.at)}
              y1={PAD.top}
              y2={height - PAD.bottom}
              className="stroke-violet-400/60 dark:stroke-violet-400/40"
              strokeDasharray="2 4"
            />
            <circle cx={toX(marker.at)} cy={PAD.top + 2} r="3" className="fill-violet-500" />
          </g>
        ))}
      </svg>

      {points.length > 0 && (
        <div className="absolute inset-0 flex">
          {points.map((point, index) => (
            <button
              key={point.label}
              type="button"
              aria-label={`${point.label} 体重 ${formatWeight(point.y)}`}
              onPointerEnter={() => setActiveIndex(index)}
              onPointerLeave={() => setActiveIndex(null)}
              onPointerDown={() => setActiveIndex((current) => (current === index ? null : index))}
              onFocus={() => setActiveIndex(index)}
              onBlur={() => setActiveIndex(null)}
              className="h-full flex-1 cursor-crosshair"
            />
          ))}
        </div>
      )}

      {(active ?? latest) && (
        <div
          className={cn(
            "tnum pointer-events-none absolute top-1 rounded-xl bg-slate-900 px-2.5 py-1 text-xs font-semibold text-white shadow-float dark:bg-white dark:text-slate-900",
            active ? "opacity-100" : "opacity-0",
          )}
          style={{
            left: `${Math.min(Math.max((toX((active ?? latest)!.x) / width) * 100, 18), 82)}%`,
          }}
        >
          {(active ?? latest)!.y.toFixed(1)}kg
        </div>
      )}

      <div className="mt-1 flex justify-between px-1 text-[11px] text-stone-400 dark:text-slate-500">
        <span>{points[0]?.label.slice(5).replace("-", "/")}</span>
        <span>{latest?.label.slice(5).replace("-", "/")}</span>
      </div>
    </div>
  );
}