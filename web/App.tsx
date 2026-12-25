import { CloudOff, Gem, Monitor, Moon, Plus, Settings, Sparkles, Sun, Target } from "lucide-react";
import { useEffect, useState } from "react";
import {
  flushOfflineQueue,
  readQueue,
  subscribeOfflineQueue,
} from "./offlineQueue";
import { useApp, useNow, useTheme } from "./store";
import { LoginView } from "./components/LoginView";
import { GoalsTab } from "./components/GoalsTab";
import { SettingsDrawer } from "./components/SettingsDrawer";
import { ToastViewport } from "./components/ToastViewport";
import { TodayTab } from "./components/TodayTab";
import { WishesTab } from "./components/WishesTab";
import { WishFormModal } from "./components/WishFormModal";
import { cn, yuan } from "./utils";

type Tab = "today" | "goals" | "wishes";

const TABS: Array<{ id: Tab; label: string; shortcut: string }> = [
  { id: "today", label: "今天", shortcut: "1" },
  { id: "goals", label: "目标", shortcut: "2" },
  { id: "wishes", label: "心愿", shortcut: "3" },
];

function TabIcon({ id, size = 20 }: { id: Tab; size?: number }) {
  if (id === "today") return <Sparkles size={size} aria-hidden />;
  if (id === "goals") return <Target size={size} aria-hidden />;
  return <Gem size={size} aria-hidden />;
}

const THEME_OPTIONS = [
  { value: "system" as const, label: "跟随系统", icon: Monitor },
  { value: "light" as const, label: "浅色", icon: Sun },
  { value: "dark" as const, label: "深色", icon: Moon },
];

function isTypingTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export default function App() {
  const { auth, data, loaded, bootError, clearBootError, refresh, setBootstrap } = useApp();
  const { mode, resolved, setMode } = useTheme();
  const now = useNow(60000);
  const [tab, setTab] = useState<Tab>("today");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [quickWishOpen, setQuickWishOpen] = useState(false);
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  const [queued, setQueued] = useState(() => readQueue().length);

  useEffect(() => subscribeOfflineQueue(() => setQueued(readQueue().length)), []);

  useEffect(() => {
    let cancelled = false;
    const sync = async () => {
      if (typeof navigator !== "undefined") setOnline(navigator.onLine);
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      if (readQueue().length === 0) return;
      const result = await flushOfflineQueue();
      if (cancelled) return;
      if (result.bootstrap) setBootstrap(result.bootstrap);
    };
    void sync();
    window.addEventListener("online", sync);
    window.addEventListener("offline", sync);
    return () => {
      cancelled = true;
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", sync);
    };
  }, [setBootstrap]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (settingsOpen || quickWishOpen) return;
      if (isTypingTarget(event.target)) return;
      if (document.querySelector('[role="dialog"]')) return;
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (key === "1" || key === "2" || key === "3") {
        event.preventDefault();
        setTab(TABS[Number(key) - 1].id);
      } else if (key === "w") {
        event.preventDefault();
        setQuickWishOpen(true);
      } else if (key === ",") {
        event.preventDefault();
        setSettingsOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen, quickWishOpen]);

  const activeFocusCount = data.focusTasks.filter((task) => {
    if (task.status !== "active" && task.status !== "pending_review") return false;
    if (task.ownerType === "agent") return false;
    if (task.snoozedUntil) {
      const until = Date.parse(task.snoozedUntil);
      if (Number.isFinite(until) && until > now) return false;
    }
    return true;
  }).length;
  const readyWishCount = data.wishes.filter(
    (wish) => wish.status === "pending" && new Date(wish.coolingUntil).getTime() <= Date.now(),
  ).length;
  const badges: Record<Tab, number> = { today: activeFocusCount, goals: 0, wishes: readyWishCount };
  const monthlyBudget = data.stats.monthlyBudget;
  const budgetPct = monthlyBudget
    ? Math.min(100, Math.round((monthlyBudget.baseEarned / Math.max(1, monthlyBudget.baseBudgetCap)) * 100))
    : 0;

  if (!loaded) {
    return (
      <div className="flex min-h-dvh items-center justify-center">
        <div className="flex flex-col items-center gap-3 text-stone-400 dark:text-slate-500">
          <span className="grid size-14 animate-pulse place-items-center rounded-2xl bg-amber-100 text-amber-500 dark:bg-amber-400/15 dark:text-amber-300">
            <Gem size={26} aria-hidden />
          </span>
          <p className="text-sm font-semibold">正在加载…</p>
        </div>
      </div>
    );
  }

  if (bootError) {
    return (
      <div className="flex min-h-dvh items-center justify-center px-4">
        <div className="card w-full max-w-sm p-6 text-center">
          <h1 className="text-lg font-bold">连不上服务器</h1>
          <p className="mt-2 text-sm text-stone-500 dark:text-slate-400">{bootError}</p>
          <button
            type="button"
            className="btn-primary mt-5 w-full"
            onClick={() => {
              clearBootError();
              void refresh();
            }}
          >
            重试
          </button>
        </div>
      </div>
    );
  }

  if (auth.authRequired && !auth.authenticated) {
    return (
      <>
        <LoginView />
        <ToastViewport />
      </>
    );
  }

  return (
    <div className="flex min-h-dvh flex-col lg:flex-row">
      {(!online || queued > 0) && (
        <div
          role="status"
          className="safe-top flex items-center justify-center gap-1.5 bg-stone-900/90 px-4 py-1.5 text-[11px] font-semibold text-stone-100 lg:hidden dark:bg-slate-800/90"
        >
          <CloudOff size={12} aria-hidden />
          离线模式 · 已暂存 {queued} 条记录，联网后自动同步
        </div>
      )}

      <header className="safe-top sticky top-0 z-40 border-b border-stone-200/70 bg-canvas/85 backdrop-blur-md lg:hidden dark:border-slate-700/60 dark:bg-canvas-dark/85">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex items-center gap-2">
            <span className="grid size-8 place-items-center rounded-xl bg-gradient-to-br from-amber-400 to-orange-500 text-white">
              <Gem size={16} aria-hidden />
            </span>
            <span className="text-base font-black tracking-tight">人生赏金</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="tnum flex items-center gap-1 rounded-full bg-violet-100 px-3 py-1 text-sm font-bold text-violet-700 dark:bg-violet-500/20 dark:text-violet-200">
              <span className="text-base leading-none">◆</span>
              {data.stats.shardsBalance}
              <span className="hidden text-xs font-semibold sm:inline">碎片</span>
            </span>
            <button
              type="button"
              onClick={() => setMode(resolved ? "light" : "dark")}
              className="btn-ghost size-9 rounded-full px-0"
              aria-label={resolved ? "切换到浅色模式" : "切换到深色模式"}
              title={mode === "system" ? "跟随系统" : mode === "dark" ? "深色模式" : "浅色模式"}
            >
              {resolved ? <Sun size={18} aria-hidden /> : <Moon size={18} aria-hidden />}
            </button>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="btn-ghost size-9 rounded-full px-0"
              aria-label="设置"
            >
              <Settings size={18} aria-hidden />
            </button>
          </div>
        </div>
        <nav className="mx-auto hidden max-w-5xl gap-1 px-4 pb-2 sm:flex sm:px-6">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              aria-current={tab === item.id ? "page" : undefined}
              className={cn(
                "press flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-sm font-semibold transition-colors",
                tab === item.id
                  ? "bg-stone-900 text-white dark:bg-white dark:text-slate-900"
                  : "text-stone-500 hover:bg-stone-100 dark:text-slate-400 dark:hover:bg-slate-800",
              )}
            >
              <TabIcon id={item.id} size={16} />
              {item.label}
            </button>
          ))}
        </nav>
      </header>

      <aside className="desktop-scroll hidden lg:sticky lg:top-0 lg:flex lg:h-dvh lg:w-64 lg:shrink-0 lg:flex-col lg:gap-5 lg:overflow-y-auto lg:border-r lg:border-stone-200/70 lg:bg-white/70 lg:px-4 lg:py-6 dark:lg:border-slate-700/60 dark:lg:bg-slate-900/50">
        {(!online || queued > 0) && (
          <p
            role="status"
            className="flex items-center gap-1.5 rounded-2xl bg-stone-900/90 px-3 py-2 text-xs font-semibold text-stone-100 dark:bg-slate-800/90"
          >
            <CloudOff size={13} aria-hidden />
            离线 · 待同步 {queued} 条
          </p>
        )}
        <div className="flex items-center gap-2.5 px-1">
          <span className="grid size-9 place-items-center rounded-xl bg-gradient-to-br from-amber-400 to-orange-500 text-white">
            <Gem size={18} aria-hidden />
          </span>
          <span className="text-lg font-black tracking-tight">人生赏金</span>
        </div>

        <section className="rounded-2xl border border-stone-200/80 bg-stone-50/90 p-3.5 dark:border-slate-700/70 dark:bg-slate-800/70">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-stone-500 dark:text-slate-400">可用额度</p>
            <span className="tnum inline-flex items-center gap-1 rounded-full bg-violet-100 px-2 py-0.5 text-[11px] font-bold text-violet-700 dark:bg-violet-500/20 dark:text-violet-200">
              <span className="text-xs leading-none">◆</span>
              {data.stats.shardsBalance} 碎片
            </span>
          </div>
          <p className="tnum mt-1.5 text-2xl font-black leading-none tracking-tight text-amber-600 dark:text-amber-300">
            {yuan(data.stats.totalBalance)}
          </p>
          {monthlyBudget && (
            <div className="mt-3">
              <div className="flex items-center justify-between gap-2 text-[11px] font-semibold">
                <span className="text-stone-500 dark:text-slate-400">本月基础额度</span>
                <span className="tnum font-bold text-stone-700 dark:text-slate-200">{budgetPct}%</span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-stone-200/80 dark:bg-slate-700">
                <div className="h-full rounded-full bg-amber-500 transition-all dark:bg-amber-400" style={{ width: `${budgetPct}%` }} />
              </div>
            </div>
          )}
        </section>

        <nav className="flex flex-col gap-1" aria-label="主导航">
          {TABS.map((item) => {
            const active = tab === item.id;
            const badge = badges[item.id];
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "press flex min-h-10 items-center gap-2.5 rounded-2xl px-3 py-2 text-sm font-semibold transition-colors",
                  active
                    ? "bg-stone-900 text-white dark:bg-white dark:text-slate-900"
                    : "text-stone-600 hover:bg-stone-100 dark:text-slate-300 dark:hover:bg-slate-800",
                )}
              >
                <TabIcon id={item.id} size={18} />
                <span className="flex-1 text-left">{item.label}</span>
                {badge > 0 && (
                  <span
                    className={cn(
                      "tnum rounded-full px-1.5 text-[11px] font-bold",
                      active
                        ? "bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-900"
                        : "bg-amber-100 text-amber-700 dark:bg-amber-400/20 dark:text-amber-300",
                    )}
                  >
                    {badge}
                  </span>
                )}
                <kbd
                  className={cn(
                    "rounded-md px-1.5 py-0.5 text-[10px] font-semibold",
                    active ? "text-white/60 dark:text-slate-900/50" : "text-stone-400 dark:text-slate-500",
                  )}
                >
                  {item.shortcut}
                </kbd>
              </button>
            );
          })}
        </nav>

        <button
          type="button"
          onClick={() => setQuickWishOpen(true)}
          className="btn-soft min-h-10 w-full justify-start px-3"
        >
          <Plus size={16} aria-hidden /> 记一个心愿
        </button>

        <div className="mt-auto space-y-3 pt-2">
          <div className="card-soft flex gap-1 rounded-2xl p-1" role="radiogroup" aria-label="外观">
            {THEME_OPTIONS.map((option) => {
              const Icon = option.icon;
              const active = mode === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setMode(option.value)}
                  className={cn(
                    "press flex min-h-9 flex-1 items-center justify-center gap-1 rounded-xl px-1 text-[11px] font-semibold transition-colors",
                    active
                      ? "bg-white text-stone-900 shadow-card dark:bg-slate-900 dark:text-white"
                      : "text-stone-500 hover:text-stone-800 dark:text-slate-400 dark:hover:text-slate-100",
                  )}
                >
                  <Icon size={13} aria-hidden />
                  {option.label}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="btn-ghost min-h-10 w-full justify-between px-3"
          >
            <span className="flex items-center gap-2">
              <Settings size={16} aria-hidden /> 设置
            </span>
            <kbd className="rounded-md px-1.5 py-0.5 text-[10px] font-semibold text-stone-400 dark:text-slate-500">,</kbd>
          </button>
        </div>
      </aside>

      <main className="mx-auto w-full max-w-[1280px] flex-1 px-4 pb-32 pt-4 sm:px-6 sm:pb-12 lg:px-8 lg:pb-10 lg:pt-6">
        <div className={cn(tab === "today" ? "block" : "hidden")}>
          <TodayTab />
        </div>
        <div className={cn(tab === "goals" ? "block" : "hidden")}>
          <GoalsTab />
        </div>
        <div className={cn(tab === "wishes" ? "block" : "hidden")}>
          <WishesTab />
        </div>
      </main>

      <nav
        className="safe-bottom fixed inset-x-0 bottom-0 z-40 border-t border-stone-200/70 bg-white/90 backdrop-blur-xl sm:hidden dark:border-slate-700/60 dark:bg-slate-900/90"
        aria-label="主导航"
      >
        <div className="mx-auto grid max-w-md grid-cols-3 px-2 pt-1.5">
          {TABS.map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "press flex flex-col items-center gap-0.5 rounded-2xl py-1.5 text-[11px] font-bold transition-colors",
                  active ? "text-amber-600 dark:text-amber-300" : "text-stone-400 dark:text-slate-500",
                )}
              >
                <span
                  className={cn(
                    "grid size-8 place-items-center rounded-xl transition-all",
                    active && "bg-amber-100 dark:bg-amber-400/15",
                  )}
                >
                  <TabIcon id={item.id} />
                </span>
                {item.label}
              </button>
            );
          })}
        </div>
      </nav>

      {settingsOpen && <SettingsDrawer onClose={() => setSettingsOpen(false)} />}
      {quickWishOpen && <WishFormModal onClose={() => setQuickWishOpen(false)} />}
      <ToastViewport />
    </div>
  );
}
