import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { BootstrapResponse, GameStats } from "../shared/types";
import { ApiError, authApi, onUnauthorized, rest } from "./api";

export type ToastKind = "reward" | "milestone" | "weekly" | "resist" | "info";

export interface ToastItem {
  id: string;
  kind: ToastKind;
  title: string;
  detail?: string;
}

export interface Session {
  authRequired: boolean;
  authenticated: boolean;
}

export interface AppData {
  today: string;
  serverTime: string;
  verifierEnabled: boolean;
  buckets: BootstrapResponse["buckets"];
  goals: BootstrapResponse["goals"];
  weightLogs: BootstrapResponse["weightLogs"];
  actions: BootstrapResponse["actions"];
  focusTasks: BootstrapResponse["focusTasks"];
  radarProjects: BootstrapResponse["radarProjects"];
  unreleasedEscrow: BootstrapResponse["unreleasedEscrow"];
  untrackedSpends: BootstrapResponse["untrackedSpends"];
  recentCheckins: BootstrapResponse["recentCheckins"];
  recentLedger: BootstrapResponse["recentLedger"];
  wishes: BootstrapResponse["wishes"];
  stats: GameStats;
}

export interface AppContextValue {
  data: AppData;
  setBootstrap: (payload: BootstrapResponse) => void;
  auth: Session;
  setAuth: (auth: Session) => void;
  toast: (toast: Omit<ToastItem, "id">) => void;
  toastMany: (toasts: Array<Omit<ToastItem, "id">>) => void;
  notifyError: (error: unknown, fallback?: string) => void;
  refresh: () => Promise<void>;
  loaded: boolean;
  bootError: string | null;
  clearBootError: () => void;
}

export const emptyStats: GameStats = {
  totalBalance: 0,
  escrowBalance: 0,
  shardsBalance: 0,
  totalEarned: 0,
  totalRedeemedAmount: 0,
  totalRedeemedCount: 0,
  totalResistedAmount: 0,
  totalResistedCount: 0,
  currentStreakDays: 0,
  todayEarned: 0,
  todayCheckinCount: 0,
  weeklyBonus: { weekKey: "", activeDays: 0, requiredDays: 5, bonusAmount: 50, claimed: false },
  monthlyBudget: {
    monthKey: "",
    baseBudgetCap: 1000,
    baseEarned: 0,
    revenueEarned: 0,
    overflowCredit: 0,
    overflowShardStep: 150,
  },
  realOutcomes: {
    monthlyGrossRevenue: 0,
    monthlyDeliveries: 0,
    weightDeltaKg: null,
  },
  recovery: {
    daysSinceLastActivity: 0,
    needsRecovery: false,
    restDaysUsedThisMonth: 0,
    restDaysMaxPerMonth: 2,
    suggestedActionTitle: null,
  },
  syncHealth: {
    lastSyncAt: null,
    lastSyncSource: null,
    stale: false,
  },
  reflectionSummary: {
    totalReflected: 0,
    worthItCount: 0,
    mehCount: 0,
    regretCount: 0,
    worthItRatePct: null,
    pendingReflectionCount: 0,
  },
  pendingReviewSummary: {
    total: 0,
    focusTasks: 0,
    milestones: 0,
    weightLogs: 0,
  },
  weeklyRecap: {
    weekKey: "",
    verifiedRevenue: 0,
    verifiedDeliveries: 0,
    weightDeltaKg: null,
    resistedAmount: 0,
    resistedCount: 0,
    activeDays: 0,
  },
  redemptionFreezeUntil: null,
  recentActivity: [],
};

const initialData = (): AppData => ({
  today: "",
  serverTime: "",
  verifierEnabled: false,
  buckets: [],
  goals: [],
  weightLogs: [],
  actions: [],
  focusTasks: [],
  radarProjects: [],
  unreleasedEscrow: [],
  untrackedSpends: [],
  recentCheckins: [],
  recentLedger: [],
  wishes: [],
  stats: emptyStats,
});

const AppContext = createContext<AppContextValue | null>(null);
const ToastContext = createContext<ToastItem[]>([]);

export type ThemeMode = "light" | "dark" | "system";

export function useMediaQuery(query: string) {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false,
  );

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(query);
    const listener = () => setMatches(media.matches);
    listener();
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, [query]);

  return matches;
}

export const useTheme = () => {
  const [mode, setModeState] = useState<ThemeMode>(() => {
    try {
      const stored = window.localStorage.getItem("lq-theme");
      return stored === "light" || stored === "dark" || stored === "system" ? stored : "system";
    } catch {
      return "system";
    }
  });

  const systemDark = useMediaQuery("(prefers-color-scheme: dark)");
  const resolved = mode === "system" ? systemDark : mode === "dark";

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", resolved);
    root.style.colorScheme = resolved ? "dark" : "light";
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) themeColor.setAttribute("content", resolved ? "#0f172a" : "#fafaf9");
  }, [resolved]);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    try {
      window.localStorage.setItem("lq-theme", next);
    } catch {
      // Storage may be unavailable (private mode); the choice still applies for this session.
    }
  }, []);

  return { mode, resolved, setMode };
};

export const useNow = (intervalMs = 30000) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
};

export function AppProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<AppData>(initialData);
  const [auth, setAuth] = useState<Session>({ authRequired: false, authenticated: true });
  const [loaded, setLoaded] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastId = useRef(0);
  const [bootError, setBootError] = useState<string | null>(null);

  const setBootstrap = useCallback((payload: BootstrapResponse) => {
    setData((current) => ({ ...current, ...payload }));
  }, []);

  const toast = useCallback((item: Omit<ToastItem, "id">) => {
    const id = `${Date.now()}_${++toastId.current}`;
    setToasts((current) => [...current, { ...item, id }].slice(-3));
  }, []);

  const toastMany = useCallback(
    (items: Array<Omit<ToastItem, "id">>) => {
      items.forEach((item) => toast(item));
    },
    [toast],
  );

  const notifyError = useCallback(
    (error: unknown, fallback = "操作失败，请稍后再试") => {
      toast({
        kind: "info",
        title: fallback,
        detail: error instanceof ApiError ? error.message : undefined,
      });
    },
    [toast],
  );

  const refresh = useCallback(async () => {
    const payload = await rest.bootstrap();
    setAuth({ authRequired: payload.authRequired, authenticated: true });
    setBootstrap(payload);
  }, [setBootstrap]);

  useEffect(() => {
    onUnauthorized(() =>
      setAuth((current) => (current.authenticated ? { ...current, authenticated: false } : current)),
    );
    return () => onUnauthorized(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const status = await authApi.status();
        if (cancelled) return;
        setAuth({ authRequired: status.authRequired, authenticated: status.authenticated });
        if (!status.authRequired || status.authenticated) {
          const payload = await rest.bootstrap();
          if (cancelled) return;
          setBootstrap(payload);
        }
      } catch {
        if (!cancelled) setBootError("无法连接服务器，请稍后刷新重试");
      } finally {
        if (!cancelled) setLoaded(true);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [setBootstrap]);

  useEffect(() => {
    if (toasts.length === 0) return;
    const timer = window.setTimeout(() => setToasts((current) => current.slice(1)), 3600);
    return () => window.clearTimeout(timer);
  }, [toasts]);

  const value = useMemo<AppContextValue>(
    () => ({
      data,
      setBootstrap,
      auth,
      setAuth,
      toast,
      toastMany,
      notifyError,
      refresh,
      loaded,
      bootError,
      clearBootError: () => setBootError(null),
    }),
    [data, setBootstrap, auth, toast, toastMany, notifyError, refresh, loaded, bootError],
  );

  return (
    <AppContext.Provider value={value}>
      <ToastContext.Provider value={toasts}>{children}</ToastContext.Provider>
    </AppContext.Provider>
  );
}

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) throw new Error("useApp must be used within AppProvider");
  return context;
};

export const useToasts = () => useContext(ToastContext);
