import type { BootstrapResponse } from "../shared/types";
import { ApiError, rest } from "./api";

const STORAGE_KEY = "lq-offline-queue-v2";
const DEDUPE_WINDOW_MS = 30_000;

export interface QueuedCheckin {
  id: string;
  kind: "checkin";
  actionId: string;
  date?: string;
  queuedAt: string;
}

export interface QueuedWeightLog {
  id: string;
  kind: "weight_log";
  goalId: string;
  weightKg: number;
  date?: string;
  note?: string;
  photoBase64?: string;
  queuedAt: string;
}

export type QueuedMutation = QueuedCheckin | QueuedWeightLog;

export type OfflineMutationInput =
  | { kind: "checkin"; actionId: string; date?: string }
  | {
      kind: "weight_log";
      goalId: string;
      weightKg: number;
      date?: string;
      note?: string;
      photoBase64?: string;
    };

type Listener = () => void;
const listeners = new Set<Listener>();

const notify = () => {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // A broken listener must never break queue persistence.
    }
  });
};

export const subscribeOfflineQueue = (listener: Listener) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;

/** True only for genuine connectivity failures — never for 4xx/5xx server answers. */
export const isNetworkError = (error: unknown) => {
  if (error instanceof ApiError) return false;
  if (error instanceof TypeError) return true;
  if (!(error instanceof Error)) return false;
  return /failed to fetch|networkerror|network request failed|load failed/i.test(error.message);
};

const parseQueue = (raw: string | null): QueuedMutation[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is QueuedMutation => {
      if (!item || typeof item !== "object") return false;
      const kind = (item as { kind?: unknown }).kind;
      return kind === "checkin" || kind === "weight_log";
    });
  } catch {
    return [];
  }
};

let initialized = false;
let memoryQueue: QueuedMutation[] = [];
let storageDegraded = false;
let activeFlush: Promise<FlushResult> | null = null;

const ensureLoaded = () => {
  if (initialized) return;
  initialized = true;
  try {
    memoryQueue = parseQueue(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    memoryQueue = [];
  }
};

export const isQueueStorageDegraded = () => storageDegraded;

export const readQueue = (): QueuedMutation[] => {
  ensureLoaded();
  return [...memoryQueue];
};

const writeQueue = (items: QueuedMutation[]) => {
  ensureLoaded();
  memoryQueue = [...items];
  try {
    if (items.length === 0) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    storageDegraded = false;
  } catch {
    // Keep authoritative items in memoryQueue so nothing is silently lost!
    storageDegraded = true;
  }
  notify();
};

const newId = () => `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const samePayload = (a: QueuedMutation, b: OfflineMutationInput) => {
  if (a.kind !== b.kind) return false;
  if (a.kind === "checkin" && b.kind === "checkin") {
    return a.actionId === b.actionId && (a.date ?? "") === (b.date ?? "");
  }
  if (a.kind === "weight_log" && b.kind === "weight_log") {
    return a.goalId === b.goalId && (a.date ?? "") === (b.date ?? "") && a.weightKg === b.weightKg;
  }
  return false;
};

/** Queue a mutation for later replay. Returns the stored item. */
export const enqueueMutation = (input: OfflineMutationInput): QueuedMutation => {
  const queue = readQueue();
  const now = Date.now();
  const queuedAt = new Date(now).toISOString();

  if (input.kind === "weight_log") {
    // One pending weigh-in per goal + day: the latest value wins.
    const filtered = queue.filter(
      (item) =>
        !(
          item.kind === "weight_log" &&
          item.goalId === input.goalId &&
          (item.date ?? "") === (input.date ?? "")
        ),
    );
    const item: QueuedWeightLog = { ...input, id: newId(), queuedAt };
    writeQueue([...filtered, item]);
    return item;
  }

  const duplicate = queue.find(
    (item) =>
      samePayload(item, input) && now - Date.parse(item.queuedAt) < DEDUPE_WINDOW_MS,
  );
  if (duplicate) return duplicate;

  const item: QueuedCheckin = { ...input, id: newId(), queuedAt };
  writeQueue([...queue, item]);
  return item;
};

export const clearQueue = () => {
  storageDegraded = false;
  writeQueue([]);
};

const send = async (item: QueuedMutation): Promise<BootstrapResponse> => {
  if (item.kind === "checkin") {
    const result = await rest.checkin(item.actionId, item.date ? { date: item.date } : {});
    return result.bootstrap;
  }
  const result = await rest.logWeight(item.goalId, {
    weightKg: item.weightKg,
    date: item.date,
    note: item.note,
    photoBase64: item.photoBase64,
  });
  return result.bootstrap;
};

export interface FlushResult {
  flushed: number;
  remaining: number;
  bootstrap: BootstrapResponse | null;
}

const runFlush = async (): Promise<FlushResult> => {
  const initial = readQueue();
  if (initial.length === 0 || isOffline()) {
    return { flushed: 0, remaining: initial.length, bootstrap: null };
  }

  let flushed = 0;
  let bootstrap: BootstrapResponse | null = null;

  while (true) {
    const current = readQueue();
    if (current.length === 0 || isOffline()) break;
    const item = current[0];
    try {
      bootstrap = await send(item);
      flushed += 1;
      writeQueue(readQueue().filter((entry) => entry.id !== item.id));
    } catch (error) {
      if (isNetworkError(error)) break;
      if (error instanceof ApiError) {
        // 401 requires re-authentication — preserve the item instead of discarding it!
        if (error.status === 401) break;
        if (error.status >= 400 && error.status < 500) {
          writeQueue(readQueue().filter((entry) => entry.id !== item.id));
          continue;
        }
      }
      break;
    }
  }

  const remaining = readQueue().length;
  if (flushed > 0 && remaining === 0) {
    try {
      bootstrap = await rest.bootstrap();
    } catch {
      // Keep the last mutation's bootstrap if the refresh fails.
    }
  }

  return { flushed, remaining, bootstrap };
};

/**
 * Serialized queue flush (process-wide mutex prevents concurrent double-replay).
 */
export const flushOfflineQueue = (): Promise<FlushResult> => {
  if (activeFlush) return activeFlush;
  activeFlush = runFlush().finally(() => {
    activeFlush = null;
  });
  return activeFlush;
};
