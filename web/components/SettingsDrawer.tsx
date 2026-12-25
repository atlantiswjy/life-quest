import { Archive, ArchiveRestore, ChevronDown, ChevronUp, Download, KeyRound, LogOut, Monitor, Moon, Pencil, Plus, Settings, Sun, X } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { ActionItem, Bucket, LedgerEntry, LedgerType } from "../../shared/types";
import { api, ApiError, authApi, exportApi } from "../api";
import { clearQueue } from "../offlineQueue";
import { useApp, useTheme, type ThemeMode } from "../store";
import { bucketColorClass, bucketName, BucketIcon, cn, formatDateTimeLabel, sortByOrder, yuan } from "../utils";
import { ActionFormModal } from "./ActionFormModal";
import { BucketFormModal } from "./BucketFormModal";
import { CopyPromptButton } from "./CopyPromptButton";
import { ConfirmDialog } from "./ConfirmDialog";
import { TextInput } from "./Field";
import { Segmented } from "./Segmented";

type Section = "buckets" | "actions" | "ledger";

const THEME_OPTIONS: Array<{ value: ThemeMode; label: string; icon: typeof Sun }> = [
  { value: "system", label: "跟随系统", icon: Monitor },
  { value: "light", label: "浅色", icon: Sun },
  { value: "dark", label: "深色", icon: Moon },
];

const ACTION_PROMPT = "我想新增或调整日常行动：【填内容】，帮我定具体步骤、过关标准和奖励额度";

const CHECKIN_POLICY_LABELS: Record<ActionItem["checkinPolicy"], string> = {
  instant: "一键打卡",
  note: "写一句说明",
  evidence: "需要说明和凭证",
};

export function SettingsDrawer({ onClose }: { onClose: () => void }) {
  const { data, setBootstrap, toast, notifyError, auth, setAuth } = useApp();
  const { mode, setMode } = useTheme();
  const [section, setSection] = useState<Section>("buckets");
  const [bucketModal, setBucketModal] = useState<{ bucket?: Bucket } | null>(null);
  const [actionModal, setActionModal] = useState<{ action?: ActionItem } | null>(null);
  const [confirmArchiveAction, setConfirmArchiveAction] = useState<ActionItem | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordMessage, setPasswordMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);

  const buckets = sortByOrder(data.buckets);
  const actions = sortByOrder(data.actions).filter((action) => !action.archived);
  const archivedActions = sortByOrder(data.actions).filter((action) => action.archived);
  const [showArchivedActions, setShowArchivedActions] = useState(false);

  const archiveAction = async (action: ActionItem) => {
    setBusyId(action.id);
    try {
      const result = await api.delete<{ bootstrap: import("../../shared/types").BootstrapResponse }>(`/api/actions/${action.id}`);
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: "行动已归档", detail: action.title });
      setConfirmArchiveAction(null);
    } catch (error) {
      notifyError(error);
    } finally {
      setBusyId(null);
    }
  };

  const restoreAction = async (action: ActionItem) => {
    setBusyId(action.id);
    try {
      const result = await api.patch<{ bootstrap: import("../../shared/types").BootstrapResponse }>(`/api/actions/${action.id}`, { archived: false });
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: "行动已恢复" });
    } catch (error) {
      notifyError(error);
    } finally {
      setBusyId(null);
    }
  };

  const archiveBucket = async (bucket: Bucket) => {
    setBusyId(bucket.id);
    try {
      const result = await api.patch<{ bootstrap: import("../../shared/types").BootstrapResponse }>(`/api/buckets/${bucket.id}`, { archived: true });
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: "额度池已隐藏", detail: bucket.name });
    } catch (error) {
      notifyError(error);
    } finally {
      setBusyId(null);
    }
  };

  const restoreBucket = async (bucket: Bucket) => {
    setBusyId(bucket.id);
    try {
      const result = await api.patch<{ bootstrap: import("../../shared/types").BootstrapResponse }>(`/api/buckets/${bucket.id}`, { archived: false });
      setBootstrap(result.bootstrap);
      toast({ kind: "info", title: "额度池已恢复" });
    } catch (error) {
      notifyError(error);
    } finally {
      setBusyId(null);
    }
  };

  const exportBackup = async () => {
    setExporting(true);
    try {
      await exportApi.download(`life-quest-backup-${data.today || new Date().toISOString().slice(0, 10)}.json`);
      toast({ kind: "info", title: "备份已导出" });
    } catch (error) {
      notifyError(error, "导出失败");
    } finally {
      setExporting(false);
    }
  };

  const logout = async () => {
    setLoggingOut(true);
    try {
      await authApi.logout();
      clearQueue();
      setAuth({ authRequired: auth.authRequired, authenticated: false });
      onClose();
    } catch (error) {
      notifyError(error);
    } finally {
      setLoggingOut(false);
    }
  };

  const changePassword = async (event: FormEvent) => {
    event.preventDefault();
    setPasswordMessage(null);
    if (newPassword.length < 8) {
      setPasswordMessage({ tone: "error", text: "新密码至少 8 位" });
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordMessage({ tone: "error", text: "两次输入的新密码不一致" });
      return;
    }
    setPasswordBusy(true);
    try {
      await authApi.changePassword(currentPassword, newPassword);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPasswordMessage({ tone: "ok", text: "密码已更新，其他设备已退出登录" });
    } catch (error) {
      setPasswordMessage({
        tone: "error",
        text: error instanceof ApiError ? error.message : "更新失败，请重试",
      });
    } finally {
      setPasswordBusy(false);
    }
  };

  const drawer = (
    <div className="fixed inset-0 z-[60] flex justify-end bg-slate-950/45 text-stone-900 backdrop-blur-[2px] dark:text-slate-100" onClick={onClose} role="dialog" aria-modal="true" aria-label="设置">
      <aside
        className="card flex h-full w-full max-w-md flex-col rounded-none border-y-0 border-r-0 bg-white text-stone-900 animate-toast-in sm:max-w-lg sm:rounded-l-3xl dark:bg-slate-900 dark:text-slate-100"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="safe-top flex items-center justify-between border-b border-stone-200/70 px-5 py-4 dark:border-slate-700/60">
          <div>
            <h2 className="text-base font-bold">设置</h2>
            <p className="text-xs text-stone-500 dark:text-slate-400">额度池 · 行动 · 账本 · 备份</p>
          </div>
          <button type="button" className="btn-ghost size-9 rounded-full px-0" onClick={onClose} aria-label="关闭设置">
            <X size={18} />
          </button>
        </header>

        <div className="px-5 pt-4">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "chip",
                data.verifierEnabled
                  ? "bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300"
                  : "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
              )}
            >
              {data.verifierEnabled ? "独立裁判模式已开启" : "自助模式"}
            </span>
            <span className="chip bg-stone-100 text-stone-600 dark:bg-slate-700/70 dark:text-slate-300">
              {yuan(data.stats.monthlyBudget?.baseBudgetCap ?? 1000)}/月 + 营收抽成
            </span>
          </div>
          <Segmented
            value={section}
            onChange={setSection}
            options={[
              { value: "buckets", label: "额度池" },
              { value: "actions", label: "行动" },
              { value: "ledger", label: "账本" },
            ]}
          />
          <div className="card-soft mt-3 flex gap-1 rounded-2xl p-1" role="radiogroup" aria-label="外观">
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
                    "press flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-xl px-2 text-xs font-semibold transition-colors",
                    active
                      ? "bg-white text-stone-900 shadow-card dark:bg-slate-900 dark:text-white"
                      : "text-stone-500 hover:text-stone-800 dark:text-slate-400 dark:hover:text-slate-100",
                  )}
                >
                  <Icon size={14} aria-hidden />
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {section === "buckets" && (
            <div className="space-y-2">
              {buckets.map((bucket) => (
                <div key={bucket.id} className={cn("flex items-center gap-3 rounded-2xl border px-3 py-2.5", bucket.archived ? "border-dashed border-stone-300 opacity-60 dark:border-slate-600" : "border-stone-200/70 bg-white dark:border-slate-700/60 dark:bg-slate-800/60")}>
                  <span className={cn("grid size-9 place-items-center rounded-xl bucket-bg", bucketColorClass(bucket.color))}>
                    <BucketGlyph icon={bucket.icon} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold">
                      {bucket.name}
                      {bucket.isDefault && <span className="ml-1.5 text-xs text-amber-600 dark:text-amber-300">默认</span>}
                    </p>
                    <p className="tnum text-xs text-stone-500 dark:text-slate-400">{yuan(bucket.balance)}</p>
                  </div>
                  {!bucket.archived && (
                    <button type="button" className="btn-ghost size-8 rounded-full px-0" onClick={() => setBucketModal({ bucket })} aria-label={`编辑 ${bucket.name}`}>
                      <Pencil size={14} />
                    </button>
                  )}
                  {bucket.archived ? (
                    <button type="button" className="btn-ghost size-8 rounded-full px-0" onClick={() => restoreBucket(bucket)} disabled={busyId === bucket.id} aria-label="恢复额度池">
                      <ArchiveRestore size={14} />
                    </button>
                  ) : (
                    !bucket.isDefault && (
                      bucket.balance > 0 ? (
                        <span
                          className="grid size-8 place-items-center rounded-full text-stone-300 dark:text-slate-600"
                          title="需先划转余额"
                          aria-label="需先划转余额"
                        >
                          <Archive size={14} />
                        </span>
                      ) : (
                        <button type="button" className="btn-ghost size-8 rounded-full px-0" onClick={() => archiveBucket(bucket)} disabled={busyId === bucket.id} aria-label="隐藏额度池">
                          <Archive size={14} />
                        </button>
                      )
                    )
                  )}
                </div>
              ))}
              <button type="button" className="btn-soft w-full" onClick={() => setBucketModal({})}>
                <Plus size={16} aria-hidden /> 新建额度池
              </button>
              <p className="px-1 text-xs leading-relaxed text-stone-400 dark:text-slate-500">
                划转：在「今天」页点击综合额度旁的「划转」，即可把额度分到各额度池。
              </p>
            </div>
          )}

          {section === "actions" && (
            <div className="space-y-2">
              {data.verifierEnabled ? (
                <>
                  <p className="px-1 text-xs leading-relaxed text-stone-500 dark:text-slate-400">
                    行动与奖励由顾问统一制定，想新增或调整直接跟我说
                  </p>
                  {actions.length === 0 && <p className="px-1 py-4 text-sm text-stone-500 dark:text-slate-400">暂无行动</p>}
                  {actions.map((action) => {
                    const steps = action.spec?.steps ?? [];
                    return (
                      <div key={action.id} className="rounded-2xl border border-stone-200/70 bg-white px-3 py-2.5 dark:border-slate-700/60 dark:bg-slate-800/60">
                        <p className="truncate text-sm font-semibold">{action.title}</p>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <span className="chip bg-stone-100 text-stone-600 dark:bg-slate-700/70 dark:text-slate-300">
                            {CHECKIN_POLICY_LABELS[action.checkinPolicy] ?? "一键打卡"}
                          </span>
                          <span className="chip bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
                            +{yuan(action.rewardAmount)}
                          </span>
                          <span className="tnum text-xs text-stone-500 dark:text-slate-400">
                            {bucketName(data.buckets, action.bucketId)} · 每日 {action.maxPerDay} 次
                          </span>
                        </div>
                        {action.spec?.instruction && (
                          <p className="mt-1.5 text-xs leading-relaxed text-stone-500 dark:text-slate-400">
                            {action.spec.instruction}
                          </p>
                        )}
                        {steps.length > 0 && (
                          <ol className="mt-1.5 list-decimal space-y-0.5 pl-4 text-xs text-stone-500 dark:text-slate-400">
                            {steps.map((step, index) => (
                              <li key={index}>{step}</li>
                            ))}
                          </ol>
                        )}
                        {action.spec?.doneCriteria && (
                          <p className="mt-1 text-[11px] text-stone-400 dark:text-slate-500">
                            过关标准：{action.spec.doneCriteria}
                          </p>
                        )}
                      </div>
                    );
                  })}
                  <div className="px-1 pt-1">
                    <CopyPromptButton text={ACTION_PROMPT} label="发给我新增或调整行动" className="text-amber-600 dark:text-amber-300" />
                  </div>
                </>
              ) : (
                <>
                  {actions.length === 0 && <p className="px-1 py-4 text-sm text-stone-500 dark:text-slate-400">暂无行动</p>}
                  {actions.map((action) => (
                    <div key={action.id} className="flex items-center gap-3 rounded-2xl border border-stone-200/70 bg-white px-3 py-2.5 dark:border-slate-700/60 dark:bg-slate-800/60">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-semibold">{action.title}</p>
                        <p className="tnum text-xs text-stone-500 dark:text-slate-400">
                          +{yuan(action.rewardAmount)} · {bucketName(data.buckets, action.bucketId)} · 每日 {action.maxPerDay} 次
                        </p>
                      </div>
                      <button type="button" className="btn-ghost size-8 rounded-full px-0" onClick={() => setActionModal({ action })} aria-label="编辑行动">
                        <Pencil size={14} />
                      </button>
                      <button type="button" className="btn-ghost size-8 rounded-full px-0 text-rose-500 dark:text-rose-300" onClick={() => setConfirmArchiveAction(action)} aria-label="归档行动">
                        <Archive size={14} />
                      </button>
                    </div>
                  ))}
                  <button type="button" className="btn-soft w-full" onClick={() => setActionModal({ action: undefined })}>
                    <Plus size={16} aria-hidden /> 新建行动
                  </button>
                  {archivedActions.length > 0 && (
                    <>
                      <button type="button" onClick={() => setShowArchivedActions((current) => !current)} className="flex w-full items-center justify-between px-1 py-2 text-xs font-semibold text-stone-500 dark:text-slate-400">
                        <span>已归档行动 · {archivedActions.length}</span>
                        {showArchivedActions ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                      </button>
                      {showArchivedActions && archivedActions.map((action) => (
                        <div key={action.id} className="flex items-center gap-3 rounded-2xl border border-dashed border-stone-300 px-3 py-2 dark:border-slate-600">
                          <p className="min-w-0 flex-1 truncate text-sm text-stone-500 line-through dark:text-slate-400">{action.title}</p>
                          <button type="button" className="btn-ghost size-8 rounded-full px-0" onClick={() => restoreAction(action)} disabled={busyId === action.id} aria-label="恢复行动">
                            <ArchiveRestore size={14} />
                          </button>
                        </div>
                      ))}
                    </>
                  )}
                </>
              )}
            </div>
          )}

          {section === "ledger" && (
            <div>
              <p className="mb-3 px-1 text-xs text-stone-500 dark:text-slate-400">最近 {data.recentLedger.length} 条</p>
              {data.recentLedger.length === 0 && <p className="px-1 py-4 text-sm text-stone-500 dark:text-slate-400">还没有记录</p>}
              <ol className="space-y-1.5">
                {data.recentLedger.map((entry) => (
                  <li key={entry.id} className="flex items-center gap-3 rounded-2xl bg-stone-100/70 px-3 py-2.5 dark:bg-slate-800/60">
                    <LedgerIcon type={entry.type} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{entry.summary}</p>
                      <p className="text-[11px] text-stone-400 dark:text-slate-500">
                        {formatDateTimeLabel(entry.createdAt)}
                        {entry.bucketId && ` · ${bucketName(data.buckets, entry.bucketId)}`}
                      </p>
                    </div>
                    <div className="tnum shrink-0 text-right text-sm font-bold">
                      {entry.amountDelta !== 0 && (
                        <span className={entry.amountDelta > 0 ? "text-emerald-600 dark:text-emerald-300" : "text-rose-500 dark:text-rose-300"}>
                          {entry.amountDelta > 0 ? "+" : "-"}{yuan(Math.abs(entry.amountDelta))}
                        </span>
                      )}
                      {entry.shardsDelta !== 0 && (
                        <span className={cn("ml-1.5", entry.shardsDelta > 0 ? "text-violet-600 dark:text-violet-300" : "text-rose-500 dark:text-rose-300")}>
                          {entry.shardsDelta > 0 ? "+" : "-"}◆{Math.abs(entry.shardsDelta)}
                        </span>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </div>

        <footer className="safe-bottom space-y-3 border-t border-stone-200/70 px-5 py-4 dark:border-slate-700/60">
          {auth.authRequired && (
            <form onSubmit={changePassword} className="space-y-2 rounded-2xl bg-stone-100/80 p-3 dark:bg-slate-800/60">
              <p className="flex items-center gap-1.5 text-xs font-bold text-stone-600 dark:text-slate-300">
                <KeyRound size={14} aria-hidden /> 修改登录密码
              </p>
              <TextInput type="password" autoComplete="current-password" placeholder="当前密码" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} className="py-2 text-sm" />
              <TextInput type="password" autoComplete="new-password" placeholder="新密码（至少 8 位）" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} className="py-2 text-sm" />
              <TextInput type="password" autoComplete="new-password" placeholder="再输入一次新密码" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} className="py-2 text-sm" />
              {passwordMessage && (
                <p role="status" className={cn("text-xs font-semibold", passwordMessage.tone === "ok" ? "text-emerald-600 dark:text-emerald-300" : "text-rose-600 dark:text-rose-300")}>
                  {passwordMessage.text}
                </p>
              )}
              <button type="submit" className="btn-soft w-full" disabled={passwordBusy || !currentPassword}>
                {passwordBusy ? "更新中…" : "更新密码"}
              </button>
            </form>
          )}
          <div className="flex gap-2">
            <button type="button" className="btn-soft flex-1" onClick={exportBackup} disabled={exporting}>
              <Download size={16} aria-hidden /> {exporting ? "导出中…" : "导出 JSON 备份"}
            </button>
            {auth.authRequired && (
              <button type="button" className="btn-danger" onClick={logout} disabled={loggingOut}>
                <LogOut size={16} aria-hidden /> {loggingOut ? "退出中…" : "退出登录"}
              </button>
            )}
          </div>
        </footer>
      </aside>
      {!data.verifierEnabled && actionModal && (
        <ActionFormModal action={actionModal.action} onClose={() => setActionModal(null)} />
      )}
      {!data.verifierEnabled && confirmArchiveAction && (
        <ConfirmDialog
          title="归档这个行动？"
          message={`「${confirmArchiveAction.title}」将移入归档，可随时恢复。已获得的额度不受影响。`}
          confirmLabel="归档"
          busy={busyId === confirmArchiveAction.id}
          onConfirm={() => void archiveAction(confirmArchiveAction)}
          onClose={() => setConfirmArchiveAction(null)}
        />
      )}
    </div>
  );

  return typeof document !== "undefined" ? createPortal(drawer, document.body) : drawer;
}

function LedgerIcon({ type }: { type: LedgerType }) {
  const palette: Record<LedgerType, string> = {
    checkin: "bg-emerald-100 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300",
    checkin_undo: "bg-rose-100 text-rose-600 dark:bg-rose-500/15 dark:text-rose-300",
    milestone: "bg-violet-100 text-violet-600 dark:bg-violet-500/15 dark:text-violet-300",
    weekly_bonus: "bg-amber-100 text-amber-600 dark:bg-amber-400/15 dark:text-amber-300",
    transfer: "bg-sky-100 text-sky-600 dark:bg-sky-500/15 dark:text-sky-300",
    redeem: "bg-stone-200 text-stone-600 dark:bg-slate-700 dark:text-slate-300",
    focus_task: "bg-indigo-100 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-300",
    revenue: "bg-teal-100 text-teal-600 dark:bg-teal-500/15 dark:text-teal-300",
    revenue_refund: "bg-rose-100 text-rose-600 dark:bg-rose-500/15 dark:text-rose-300",
    escrow_release: "bg-amber-100 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300",
    overflow_shard: "bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300",
  };
  const labels: Record<LedgerType, string> = {
    checkin: "打卡",
    checkin_undo: "撤回",
    milestone: "关卡",
    weekly_bonus: "周奖",
    transfer: "划转",
    redeem: "兑换",
    focus_task: "重点",
    revenue: "营收",
    revenue_refund: "营收退款冲正",
    escrow_release: "解冻",
    overflow_shard: "超额",
  };
  return <span className={cn("grid size-9 shrink-0 place-items-center rounded-xl text-[11px] font-bold", palette[type])}>{labels[type]}</span>;
}

function BucketGlyph({ icon }: { icon: string }) {
  return <BucketIcon name={icon} size={18} className="bucket-text" />;
}
