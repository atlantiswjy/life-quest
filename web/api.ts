import type {
  ActionItem,
  AuthStatusResponse,
  BootstrapResponse,
  CheckinMutationResponse,
  FocusTask,
  Milestone,
  MilestoneCompleteResponse,
  ParsedWishLinkResponse,
  RadarProject,
  ReflectionRating,
  WeightLogMutationResponse,
} from "../shared/types";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

let unauthorizedHandler: (() => void) | null = null;

/** Register the callback fired whenever a request returns 401. */
export const onUnauthorized = (handler: (() => void) | null) => {
  unauthorizedHandler = handler;
};

async function parseError(response: Response): Promise<ApiError> {
  let code = "ERROR";
  let message = `请求失败（${response.status}）`;
  try {
    const body = (await response.json()) as { error?: string; message?: string };
    if (body && typeof body === "object") {
      if (typeof body.error === "string" && body.error) code = body.error;
      if (typeof body.message === "string" && body.message) message = body.message;
    }
  } catch {
    // Non-JSON error body: keep the fallback message.
  }
  return new ApiError(response.status, code, message);
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("X-Requested-With", "fetch");
  if (init.body !== undefined && init.body !== null) headers.set("Content-Type", "application/json");
  const response = await fetch(path, { ...init, headers, credentials: "include" });
  if (response.status === 401) {
    unauthorizedHandler?.();
    throw await parseError(response);
  }
  if (!response.ok) throw await parseError(response);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }),
  patch: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "PATCH", body: body === undefined ? undefined : JSON.stringify(body) }),
  delete: <T>(path: string) => request<T>(path, { method: "DELETE" }),
};

export const apiFetch = async (path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("X-Requested-With", "fetch");
  return fetch(path, { ...init, headers, credentials: "include" });
};

export const apiDownload = async (path: string, filename: string) => {
  const response = await apiFetch(path);
  if (response.status === 401) {
    unauthorizedHandler?.();
    throw await parseError(response);
  }
  if (!response.ok) throw await parseError(response);
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export const authApi = {
  status: () => api.get<AuthStatusResponse>("/api/auth/status"),
  login: (password: string) => api.post<{ ok: true }>("/api/auth/login", { password }),
  logout: () => api.post<{ ok: true }>("/api/auth/logout"),
  changePassword: (currentPassword: string, newPassword: string) =>
    api.post<{ ok: true }>("/api/auth/password", { currentPassword, newPassword }),
};

export const exportApi = {
  download: (filename: string) => apiDownload("/api/export", filename),
};

export const rest = {
  bootstrap: () => api.get<BootstrapResponse>("/api/bootstrap"),
  checkin: (actionId: string, body: { date?: string; note?: string; evidenceUrl?: string } = {}) => {
    const payload: { date?: string; note?: string; evidenceUrl?: string } = {};
    if (body.date) payload.date = body.date;
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (note) payload.note = note;
    const evidenceUrl = typeof body.evidenceUrl === "string" ? body.evidenceUrl.trim() : "";
    if (evidenceUrl) payload.evidenceUrl = evidenceUrl;
    return api.post<CheckinMutationResponse>(`/api/actions/${encodeURIComponent(actionId)}/checkin`, payload);
  },
  saveActionSteps: (actionId: string, completedStepIndexes: number[]) =>
    api.post<{ action: ActionItem; bootstrap: BootstrapResponse }>(
      `/api/actions/${encodeURIComponent(actionId)}/steps`,
      { completedStepIndexes: [...completedStepIndexes] },
    ),
  saveFocusTaskSteps: (taskId: string, completedStepIndexes: number[]) =>
    api.post<{ focusTask: FocusTask; bootstrap: BootstrapResponse }>(
      `/api/focus-tasks/${encodeURIComponent(taskId)}/steps`,
      { completedStepIndexes: [...completedStepIndexes] },
    ),
  snoozeFocusTask: (taskId: string, payload: { hours?: number; reason?: string } = {}) =>
    api.post<{ focusTask: FocusTask; bootstrap: BootstrapResponse }>(
      `/api/focus-tasks/${encodeURIComponent(taskId)}/snooze`,
      payload,
    ),
  unsnoozeFocusTask: (taskId: string) =>
    api.post<{ focusTask: FocusTask; bootstrap: BootstrapResponse }>(
      `/api/focus-tasks/${encodeURIComponent(taskId)}/unsnooze`,
      {},
    ),
  dismissFocusTask: (taskId: string, payload: { reason?: string } = {}) =>
    api.post<{ focusTask: FocusTask; bootstrap: BootstrapResponse }>(
      `/api/focus-tasks/${encodeURIComponent(taskId)}/dismiss`,
      payload,
    ),
  restoreFocusTask: (taskId: string) =>
    api.post<{ focusTask: FocusTask; bootstrap: BootstrapResponse }>(
      `/api/focus-tasks/${encodeURIComponent(taskId)}/restore`,
      {},
    ),
  withdrawFocusTask: (taskId: string) =>
    api.post<{ focusTask: FocusTask; bootstrap: BootstrapResponse }>(
      `/api/focus-tasks/${encodeURIComponent(taskId)}/withdraw`,
      {},
    ),
  dismissRadarProject: (projectId: string, payload: { reason?: string } = {}) =>
    api.post<{ radarProject: RadarProject; bootstrap: BootstrapResponse }>(
      `/api/radar-projects/${encodeURIComponent(projectId)}/dismiss`,
      payload,
    ),
  restoreRadarProject: (projectId: string) =>
    api.post<{ radarProject: RadarProject; bootstrap: BootstrapResponse }>(
      `/api/radar-projects/${encodeURIComponent(projectId)}/restore`,
      {},
    ),
  undoCheckin: (checkinId: string) => api.delete<{ ok: true; bootstrap: BootstrapResponse }>(
    `/api/checkins/${encodeURIComponent(checkinId)}`,
  ),
  logWeight: (
    goalId: string,
    body: { weightKg: number; date?: string; note?: string; photoBase64?: string },
  ) =>
    api.post<WeightLogMutationResponse>(`/api/goals/${encodeURIComponent(goalId)}/weight`, body),
  completeMilestone: (milestoneId: string) =>
    api.post<MilestoneCompleteResponse>(`/api/milestones/${encodeURIComponent(milestoneId)}/complete`, {}),
  submitMilestone: (
    milestoneId: string,
    body: { note?: string; evidenceUrl?: string; photoBase64?: string } = {},
  ) =>
    api.post<{ milestone: Milestone; bootstrap: BootstrapResponse }>(
      `/api/milestones/${encodeURIComponent(milestoneId)}/submit`,
      body,
    ),
  submitFocusTask: (
    focusTaskId: string,
    body: { note?: string; evidenceUrl?: string; photoBase64?: string } = {},
  ) =>
    api.post<{ focusTask: FocusTask; bootstrap: BootstrapResponse }>(
      `/api/focus-tasks/${encodeURIComponent(focusTaskId)}/submit`,
      body,
    ),
  weightLogPhotoUrl: (weightLogId: string) => `/api/weight-logs/${encodeURIComponent(weightLogId)}/photo`,
  focusTaskPhotoUrl: (taskId: string) => `/api/focus-tasks/${encodeURIComponent(taskId)}/photo`,
  milestonePhotoUrl: (milestoneId: string) => `/api/milestones/${encodeURIComponent(milestoneId)}/photo`,
  redeemWish: (wishId: string) =>
    api.post<{ wish: import("../shared/types").WishItem; bootstrap: BootstrapResponse }>(
      `/api/wishes/${encodeURIComponent(wishId)}/redeem`,
      {},
    ),
  resistWish: (wishId: string) =>
    api.post<{ wish: import("../shared/types").WishItem; bootstrap: BootstrapResponse }>(
      `/api/wishes/${encodeURIComponent(wishId)}/resist`,
      {},
    ),
  parseWishLink: (textOrUrl: string) =>
    api.post<ParsedWishLinkResponse>("/api/wishes/parse-link", { textOrUrl }),
  reflectWish: (wishId: string, body: { rating: ReflectionRating; note?: string }) =>
    api.post<{ wish: import("../shared/types").WishItem; bootstrap: BootstrapResponse }>(
      `/api/wishes/${encodeURIComponent(wishId)}/reflect`,
      body,
    ),
};
