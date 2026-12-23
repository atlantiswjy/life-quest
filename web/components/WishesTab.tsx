import { Clock, ExternalLink, Pencil, Plus, ShoppingBag, Sparkles, Trash2, Trophy } from "lucide-react";
import { useMemo, useState } from "react";
import type { BootstrapResponse, ReflectionRating, WishItem } from "../../shared/types";
import { api, rest } from "../api";
import { useApp, useNow } from "../store";
import { bucketById, cn, formatDateTimeLabel, WishIcon, yuan } from "../utils";
import { ConfirmDialog } from "./ConfirmDialog";
import { EmptyState } from "./EmptyState";
import { Segmented } from "./Segmented";
import { WishFormModal } from "./WishFormModal";

type Filter = "pending" | "redeemed" | "resisted";

const REFLECTION_LABELS: Record<ReflectionRating, string> = {
  worth_it: "超值",
  meh: "一般",
  regret: "后悔",
};

const REFLECTION_OPTIONS = [
  { value: "worth_it" as const, label: "超值" },
  { value: "meh" as const, label: "一般" },
  { value: "regret" as const, label: "后悔" },
];

type Panel =
  | { kind: "edit"; wish: WishItem }
  | { kind: "delete"; wish: WishItem }
  | { kind: "redeem"; wish: WishItem }
  | { kind: "resist"; wish: WishItem };

export function WishesTab() {
  const { data, setBootstrap, toast, notifyError } = useApp();
  const now = useNow(60000);
  const [filter, setFilter] = useState<Filter>("pending");
  const [bucketFilter, setBucketFilter] = useState<string>("all");
  const [creating, setCreating] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [busy, setBusy] = useState(false);
  const [ratingId, setRatingId] = useState<string | null>(null);

  const reflection = data.stats.reflectionSummary;

  const rate = async (wish: WishItem, rating: ReflectionRating) => {
    if (ratingId) return;
    setRatingId(wish.id);
    try {
      const result = await rest.reflectWish(wish.id, { rating });
      setBootstrap(result.bootstrap);
    } catch (error) {
      notifyError(error);
    } finally {
      setRatingId(null);
    }
  };

  const lists = useMemo(() => {
    const sorted = [...data.wishes].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return {
      pending: sorted.filter((wish) => wish.status === "pending"),
      redeemed: sorted
        .filter((wish) => wish.status === "redeemed")
        .sort((a, b) => (b.redeemedAt ?? "").localeCompare(a.redeemedAt ?? "")),
      resisted: sorted
        .filter((wish) => wish.status === "resisted")
        .sort((a, b) => (b.resistedAt ?? "").localeCompare(a.resistedAt ?? "")),
    };
  }, [data.wishes]);

  const run = async (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await task();
      setPanel(null);
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  };

  const pendingReady = lists.pending.filter((wish) => new Date(wish.coolingUntil).getTime() <= now).length;
  const freezeUntil = data.stats.redemptionFreezeUntil;
  const freezeLeft = freezeUntil ? Date.parse(freezeUntil) - now : 0;
  const frozen = freezeLeft > 0;
  const escrow = data.unreleasedEscrow ?? [];
  const escrowTotal = escrow.reduce((sum, item) => sum + item.amount, 0);
  const earliestRelease = escrow
    .map((item) => Date.parse(item.releaseAt))
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b)[0];

  const bucketOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const wish of data.wishes) {
      const bucket = bucketById(data.buckets, wish.bucketId);
      if (bucket) seen.set(bucket.id, bucket.name);
    }
    return [...seen.entries()].map(([id, name]) => ({ id, name }));
  }, [data.wishes, data.buckets]);

  const visibleWishes = bucketFilter === "all" ? lists[filter] : lists[filter].filter((wish) => wish.bucketId === bucketFilter);

  return (
    <div className="space-y-4">
      <button
        type="button"
        onClick={() => setCreating(true)}
        className="press flex w-full items-center justify-center gap-2 rounded-[28px] bg-gradient-to-br from-amber-400 to-orange-500 py-4 text-base font-bold text-white shadow-[0_18px_40px_-18px_rgb(245_158_11/0.9)] lg:hidden"
      >
        <Plus size={20} strokeWidth={3} aria-hidden /> 记一个想买的东西
      </button>

      <div className="lg:flex lg:items-center lg:justify-between lg:gap-4">
        <div className="lg:flex lg:min-w-0 lg:flex-1 lg:items-center lg:gap-3">
          <div className="lg:w-80 lg:shrink-0">
            <Segmented
              value={filter}
              onChange={setFilter}
              options={[
                { value: "pending", label: "待兑换", count: lists.pending.length },
                { value: "redeemed", label: "已换到", count: lists.redeemed.length },
                { value: "resisted", label: "已忍住", count: lists.resisted.length },
              ]}
            />
          </div>
          {data.wishes.length > 0 && bucketOptions.length > 1 && (
            <div className="mt-2 flex flex-wrap gap-1.5 lg:mt-0">
              <button
                type="button"
                onClick={() => setBucketFilter("all")}
                className={cn(
                  "press rounded-full px-2.5 py-1 text-xs font-semibold transition-colors",
                  bucketFilter === "all"
                    ? "bg-stone-900 text-white dark:bg-white dark:text-slate-900"
                    : "bg-stone-100 text-stone-500 hover:bg-stone-200 dark:bg-slate-700/70 dark:text-slate-300 dark:hover:bg-slate-700",
                )}
              >
                全部
              </button>
              {bucketOptions.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => setBucketFilter(option.id)}
                  className={cn(
                    "press rounded-full px-2.5 py-1 text-xs font-semibold transition-colors",
                    bucketFilter === option.id
                      ? "bg-stone-900 text-white dark:bg-white dark:text-slate-900"
                      : "bg-stone-100 text-stone-500 hover:bg-stone-200 dark:bg-slate-700/70 dark:text-slate-300 dark:hover:bg-slate-700",
                  )}
                >
                  {option.name}
                </button>
              ))}
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="btn-primary press hidden shrink-0 lg:inline-flex lg:min-h-10"
        >
          <Plus size={16} aria-hidden /> 记一个想买的东西
        </button>
      </div>

      {escrow.length > 0 && (
        <p className="tnum px-1 text-xs font-semibold text-stone-500 dark:text-slate-400">
          托管中 {yuan(escrowTotal)} · 48h 后自动到账
          {earliestRelease ? `（最早 ${formatDateTimeLabel(new Date(earliestRelease).toISOString())}）` : ""}
        </p>
      )}

      {filter === "resisted" && lists.resisted.length > 0 && (
        <section className="card flex items-center justify-between gap-4 bg-emerald-500 px-4 py-3 text-white lg:py-3.5 dark:bg-emerald-600">
          <div>
            <p className="text-xs font-semibold text-white/80">成功忍住</p>
            <p className="tnum mt-0.5 text-2xl font-black">{yuan(data.stats.totalResistedAmount)}</p>
          </div>
          <Sparkles size={36} className="text-white/70" aria-hidden />
          <p className="text-right text-xs font-medium text-white/80">
            {data.stats.totalResistedCount} 次冲动
            <br />
            被你拦下来了
          </p>
        </section>
      )}

      {filter === "redeemed" && reflection && reflection.totalReflected > 0 && (
        <p className="tnum rounded-2xl bg-stone-100/80 px-3 py-2 text-xs font-semibold text-stone-500 lg:inline-block dark:bg-slate-800/60 dark:text-slate-400">
          消费复盘 · 超值率 {reflection.worthItRatePct ?? 0}%（超值 {reflection.worthItCount} / 一般 {reflection.mehCount} / 后悔{" "}
          {reflection.regretCount}）
        </p>
      )}

      {filter === "pending" && lists.pending.length === 0 && (
        <EmptyState
          icon={ShoppingBag}
          title="心愿单是空的"
          hint="看到想买的先放进来，等冷静期过了再决定"
          action={
            <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
              <Plus size={16} aria-hidden /> 记一个想买的东西
            </button>
          }
        />
      )}
      {filter === "redeemed" && lists.redeemed.length === 0 && (
        <EmptyState icon={Trophy} title="还没有兑换记录" hint="名正言顺兑换的心愿会陈列在这里" />
      )}
      {filter === "resisted" && lists.resisted.length === 0 && (
        <EmptyState icon={Sparkles} title="还没有忍住的记录" hint="冷静期内点「忍住了，不买了」，省钱成就从这里开始" />
      )}

      {filter === "pending" && pendingReady > 0 && (
        <p className="px-1 text-xs font-semibold text-emerald-600 dark:text-emerald-300">
          有 {pendingReady} 个心愿已过冷静期，可以兑换了
        </p>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3 xl:gap-4">
        {visibleWishes.length === 0 && lists[filter].length > 0 && (
          <p className="col-span-full px-1 text-sm text-stone-500 dark:text-slate-400">这个额度池下暂时没有心愿</p>
        )}
        {visibleWishes.map((wish) => (
          <WishCard
            key={wish.id}
            wish={wish}
            now={now}
            variant={filter}
            frozen={frozen}
            freezeLeft={freezeLeft}
            onPanel={setPanel}
            rating={ratingId === wish.id}
            onRate={(rating) => void rate(wish, rating)}
          />
        ))}
      </div>

      {creating && <WishFormModal onClose={() => setCreating(false)} />}
      {panel?.kind === "edit" && <WishFormModal wish={panel.wish} onClose={() => setPanel(null)} />}
      {panel?.kind === "delete" && (
        <ConfirmDialog
          title="删除这条心愿？"
          message={`「${panel.wish.title}」将被永久删除。`}
          confirmLabel="删除"
          tone="danger"
          busy={busy}
          onConfirm={() =>
            run(async () => {
              const result = await api.delete<{ bootstrap: import("../../shared/types").BootstrapResponse }>(
                `/api/wishes/${panel.wish.id}`,
              );
              setBootstrap(result.bootstrap);
              toast({ kind: "info", title: "心愿已删除" });
            })
          }
          onClose={() => setPanel(null)}
        />
      )}
      {panel?.kind === "redeem" && (
        <ConfirmDialog
          title="名正言顺兑换"
          message={`兑换「${panel.wish.title}」将使用 ${yuan(panel.wish.price)} 额度${panel.wish.shardsRequired > 0 ? ` 与 ${panel.wish.shardsRequired} 枚碎片` : ""}。`}
          confirmLabel="确认兑换"
          tone="emerald"
          busy={busy}
          onConfirm={() =>
            run(async () => {
              const result = await rest.redeemWish(panel.wish.id);
              setBootstrap(result.bootstrap);
              toast({ kind: "milestone", title: "兑换成功 🎉", detail: `${result.wish.title} · ${yuan(result.wish.price)}` });
            })
          }
          onClose={() => setPanel(null)}
        />
      )}
      {panel?.kind === "resist" && (
        <ConfirmDialog
          title="忍住了，不买了？"
          message={`「${panel.wish.title}」将标记为已忍住，${yuan(panel.wish.price)} 计入你的省钱成就。`}
          confirmLabel="忍住了，不买了"
          tone="emerald"
          busy={busy}
          onConfirm={() =>
            run(async () => {
              const result = await rest.resistWish(panel.wish.id);
              setBootstrap(result.bootstrap);
              toast({ kind: "resist", title: `又省下 ${yuan(result.wish.price)}`, detail: "这份定力值得被记住" });
            })
          }
          onClose={() => setPanel(null)}
        />
      )}
    </div>
  );
}

function formatRemaining(ms: number) {
  if (ms <= 0) return "";
  const totalHours = Math.floor(ms / 3600000);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (days > 0) return `${days} 天 ${hours} 小时`;
  const minutes = Math.max(1, Math.floor((ms % 3600000) / 60000));
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分钟`;
}

function WishCard({
  wish,
  now,
  variant,
  frozen,
  freezeLeft,
  onPanel,
  rating,
  onRate,
}: {
  wish: WishItem;
  now: number;
  variant: Filter;
  frozen?: boolean;
  freezeLeft?: number;
  onPanel: (panel: Panel) => void;
  rating?: boolean;
  onRate?: (rating: ReflectionRating) => void;
}) {
  const { data } = useApp();
  const verifierEnabled = data.verifierEnabled;
  const bucket = bucketById(data.buckets, wish.bucketId);
  const coolingLeft = new Date(wish.coolingUntil).getTime() - now;
  const cooling = coolingLeft > 0;
  const bucketShortfall = Math.max(0, wish.price - (bucket?.balance ?? 0));
  const shardShortfall = Math.max(0, wish.shardsRequired - data.stats.shardsBalance);
  const affordable = bucketShortfall === 0 && shardShortfall === 0;
  const canRedeem = affordable && !frozen;
  const imageValid = /^https?:\/\//i.test(wish.imageUrl);
  const dimmed = variant !== "pending";

  return (
    <article
      className={cn(
        "card card-hover flex h-full gap-3 p-3 md:flex-col md:justify-between",
        dimmed && "opacity-80",
        variant === "pending" && !cooling && affordable && "ring-2 ring-emerald-400/70 shadow-[0_0_0_6px_rgb(16_185_129/0.08)]",
      )}
    >
      <div className="relative size-20 shrink-0 overflow-hidden rounded-2xl bg-stone-100 md:h-32 md:w-full dark:bg-slate-700/60">
        {imageValid ? (
          <img
            src={wish.imageUrl}
            alt=""
            loading="lazy"
            className="size-full object-cover"
            onError={(event) => {
              event.currentTarget.style.display = "none";
            }}
          />
        ) : (
          <span className="grid size-full place-items-center text-stone-400 dark:text-slate-500">
            <WishIcon bucket={bucket} size={26} />
          </span>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col md:w-full">
        <div className="flex items-start justify-between gap-2">
          <h3 className="truncate text-[15px] font-bold">{wish.title}</h3>
          <span className="tnum shrink-0 text-base font-black text-amber-600 dark:text-amber-300">{yuan(wish.price)}</span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
          {bucket && (
            <span className="chip bg-stone-100 text-stone-600 dark:bg-slate-700/70 dark:text-slate-300">{bucket.name}</span>
          )}
          {wish.shardsRequired > 0 && (
            <span className="chip bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300">◆ {wish.shardsRequired}</span>
          )}
          {wish.wishType === "experience" && (
            <span className="chip bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300">体验奖励</span>
          )}
        </div>

        {variant === "pending" && cooling && (
          <>
            <p className="mt-2 flex items-center gap-1.5 text-sm font-semibold text-sky-600 dark:text-sky-300">
              <Clock size={14} aria-hidden /> 冷静中 · 还剩 {formatRemaining(coolingLeft)}
            </p>
            {!affordable && (
              <p className="mt-1 text-xs font-medium text-stone-500 dark:text-slate-400">
                {[
                  bucketShortfall > 0 ? `还差 ${yuan(bucketShortfall)}` : "",
                  shardShortfall > 0 ? `差 ${shardShortfall} 枚碎片` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            )}
            <div className="mt-2 flex gap-2">
              <button type="button" className="btn-soft flex-1 whitespace-nowrap px-3" disabled>
                冷静期未满
              </button>
              <button
                type="button"
                onClick={() => onPanel({ kind: "resist", wish })}
                className="btn-emerald flex-1 whitespace-nowrap px-3"
              >
                忍住了不买
              </button>
            </div>
          </>
        )}

        {variant === "pending" && !cooling && (
          <>
            <p className={cn("mt-2 text-sm font-semibold", affordable ? "text-emerald-600 dark:text-emerald-300" : "text-stone-500 dark:text-slate-400")}>
              {affordable
                ? "额度与碎片已就位"
                : [
                    bucketShortfall > 0 ? `还差 ${yuan(bucketShortfall)}` : "",
                    shardShortfall > 0 ? `差 ${shardShortfall} 枚碎片` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
            </p>
            <div className="mt-2 flex gap-2">
              {wish.productUrl && (
                <a href={wish.productUrl} target="_blank" rel="noreferrer" className="btn-ghost" aria-label="打开商品链接">
                  <ExternalLink size={16} aria-hidden />
                </a>
              )}
              <button
                type="button"
                onClick={() => onPanel({ kind: "redeem", wish })}
                disabled={!canRedeem}
                className={cn("flex-1", canRedeem ? "btn-emerald animate-glow-pulse" : "btn-soft")}
              >
                {frozen
                  ? `核对冷静中 · 还剩 ${Math.max(1, Math.ceil((freezeLeft ?? 0) / 3600000))} 小时`
                  : affordable
                    ? "名正言顺兑换"
                    : "尚未达标"}
              </button>
            </div>
          </>
        )}

        {variant === "redeemed" && (
          <>
            <p className="mt-2 flex items-center gap-1.5 text-sm font-semibold text-emerald-600 dark:text-emerald-300">
              <Trophy size={14} aria-hidden /> 已换到 · {formatDateTimeLabel(wish.redeemedAt)}
              {wish.shardsRequired > 0 && <span className="text-stone-400 dark:text-slate-500">· 用了 {wish.shardsRequired} 碎片</span>}
            </p>
            {wish.reflectionRating ? (
              <span
                className={cn(
                  "chip mt-2",
                  wish.reflectionRating === "worth_it"
                    ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300"
                    : wish.reflectionRating === "meh"
                      ? "bg-stone-100 text-stone-600 dark:bg-slate-700/70 dark:text-slate-300"
                      : "bg-rose-50 text-rose-600 dark:bg-rose-500/15 dark:text-rose-300",
                )}
              >
                {REFLECTION_LABELS[wish.reflectionRating]}
              </span>
            ) : (
              onRate && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-stone-400 dark:text-slate-500">用得值吗</span>
                  {REFLECTION_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      disabled={rating}
                      onClick={() => onRate(option.value)}
                      className="press rounded-full border border-stone-200 px-2.5 py-1 text-xs font-semibold text-stone-600 hover:bg-stone-100 disabled:opacity-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700/70"
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              )
            )}
          </>
        )}
        {variant === "resisted" && (
          <p className="mt-2 text-sm font-semibold text-emerald-600 dark:text-emerald-300">
            忍住了 · {formatDateTimeLabel(wish.resistedAt)} · 省下 {yuan(wish.price)}
          </p>
        )}

        <div className="mt-auto">
        {wish.note && variant === "pending" && (
          <p className="mt-1.5 line-clamp-2 text-xs text-stone-500 dark:text-slate-400">{wish.note}</p>
        )}

        {variant === "pending" && (
          <div className="mt-2 flex justify-end gap-1">
            <button type="button" className="btn-ghost h-8 rounded-full px-2.5 text-xs" onClick={() => onPanel({ kind: "edit", wish })}>
              <Pencil size={13} aria-hidden /> 编辑
            </button>
            {!verifierEnabled && (
              <button type="button" className="btn-ghost h-8 rounded-full px-2.5 text-xs text-rose-500 dark:text-rose-300" onClick={() => onPanel({ kind: "delete", wish })}>
                <Trash2 size={13} aria-hidden /> 删除
              </button>
            )}
          </div>
        )}
        {variant !== "pending" && (
          <div className="mt-2 flex justify-end gap-1">
            <button type="button" className="btn-ghost h-8 rounded-full px-2.5 text-xs text-rose-500 dark:text-rose-300" onClick={() => onPanel({ kind: "delete", wish })}>
              <Trash2 size={13} aria-hidden /> 删除
            </button>
          </div>
        )}
        </div>
      </div>
    </article>
  );
}

