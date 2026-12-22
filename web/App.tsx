import { CloudOff, Gem, Moon, Settings, Sparkles, Sun, Target } from "lucide-react";
import { useEffect, useState } from "react";
import {
  flushOfflineQueue,
  readQueue,
  subscribeOfflineQueue,
} from "./offlineQueue";
import { useApp, useTheme } from "./store";
import { LoginView } from "./components/LoginView";
import { GoalsTab } from "./components/GoalsTab";
import { SettingsDrawer } from "./components/SettingsDrawer";
import { ToastViewport } from "./components/ToastViewport";
import { TodayTab } from "./components/TodayTab";
import { WishesTab } from "./components/WishesTab";
import { cn } from "./utils";

type Tab = "today" | "goals" | "wishes";

const TABS: Array<{ id: Tab; label: string }> = [
  { id: "today", label: "今天" },
  { id: "goals", label: "目标" },
  { id: "wishes", label: "心愿" },
];

function TabIcon({ id, size = 20 }: { id: Tab; size?: number }) {
  if (id === "today") return <Sparkles size={size} aria-hidden />;
  if (id === "goals") return <Target size={size} aria-hidden />;
  return <Gem size={size} aria-hidden />;
}

export default function App() {
  const { auth, data, loaded, bootError, clearBootError, refresh, setBootstrap } = useApp();
  const { mode, resolved, setMode } = useTheme();
  const [tab, setTab] = useState<Tab>("today");
  const [settingsOpen, setSettingsOpen] = useState(false);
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
      if (!settingsOpen && ["1", "2", "3"].includes(event.key) && !(event.target instanceof HTMLInputElement)) {
        setTab(TABS[Number(event.key) - 1].id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen]);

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

  const toggleTheme = () => {
    setMode(resolved ? "light" : "dark");
  };

  return (
    <div className="flex min-h-dvh flex-col">
      {(!online || queued > 0) && (
        <div
          role="status"
          className="safe-top flex items-center justify-center gap-1.5 bg-stone-900/90 px-4 py-1.5 text-[11px] font-semibold text-stone-100 dark:bg-slate-800/90"
        >
          <CloudOff size={12} aria-hidden />
          离线模式 · 已暂存 {queued} 条记录，联网后自动同步
        </div>
      )}
      <header className="safe-top sticky top-0 z-40 border-b border-stone-200/70 bg-canvas/85 backdrop-blur-md dark:border-slate-700/60 dark:bg-canvas-dark/85">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-3 px-4">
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
              onClick={toggleTheme}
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
        <nav className="mx-auto hidden max-w-5xl gap-1 px-4 pb-2 sm:flex">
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

      <main className="mx-auto w-full max-w-5xl flex-1 px-4 pb-32 pt-4 sm:px-6 sm:pb-12">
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
      <ToastViewport />
    </div>
  );
}
