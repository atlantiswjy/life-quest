import { Gem, KeyRound } from "lucide-react";
import { useState, type FormEvent } from "react";
import { ApiError, authApi } from "../api";
import { useApp } from "../store";

export function LoginView() {
  const { refresh } = useApp();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await authApi.login(password);
      await refresh();
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 429) setError("尝试次数过多，请 15 分钟后再试");
        else if (err.status === 401 || err.status === 403) setError("密码不正确，请重试");
        else setError(err.message);
      } else {
        setError("无法连接服务器，请检查网络后重试");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative flex min-h-dvh items-center justify-center overflow-hidden px-4 py-10">
      <div
        className="pointer-events-none absolute -top-32 left-1/2 size-[520px] -translate-x-1/2 rounded-full bg-amber-200/40 blur-3xl dark:bg-amber-500/10"
        aria-hidden
      />
      <div
        className="pointer-events-none absolute -bottom-40 right-1/4 size-[420px] rounded-full bg-orange-200/30 blur-3xl dark:bg-orange-500/5"
        aria-hidden
      />
      <form
        onSubmit={submit}
        className="card relative w-full max-w-sm animate-pop p-7 text-center sm:max-w-md sm:p-9"
        aria-label="登录"
      >
        <span className="mx-auto grid size-16 place-items-center rounded-2xl bg-gradient-to-br from-amber-400 to-orange-500 text-white shadow-[0_12px_28px_-10px_rgb(245_158_11/0.9)]">
          <Gem size={30} />
        </span>
        <h1 className="mt-5 text-2xl font-black tracking-tight">人生赏金</h1>
        <p className="mt-1.5 text-sm text-stone-500 dark:text-slate-400">
          行动攒额度 · 闯关掉碎片 · 花得明白
        </p>

        <label className="mt-7 block text-left">
          <span className="field-label">访问密码</span>
          <div className="relative">
            <KeyRound
              size={18}
              className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-stone-400"
              aria-hidden
            />
            <input
              type="password"
              autoComplete="current-password"
              autoFocus
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                if (error) setError(null);
              }}
              placeholder="请输入访问密码"
              className="input pl-10"
              aria-invalid={error !== null}
            />
          </div>
        </label>

        {error && (
          <p
            role="alert"
            className="mt-3 rounded-xl bg-rose-50 px-3 py-2 text-left text-sm font-medium text-rose-600 dark:bg-rose-500/15 dark:text-rose-300"
          >
            {error}
          </p>
        )}

        <button type="submit" className="btn-primary mt-5 w-full" disabled={busy || password.length === 0}>
          {busy ? "验证中…" : "进入我的赏金"}
        </button>
        <p className="mt-4 text-xs text-stone-400 dark:text-slate-500">数据仅保存在你自己的服务器</p>
      </form>
    </div>
  );
}
