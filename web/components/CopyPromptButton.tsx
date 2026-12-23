import { Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { useApp } from "../store";
import { cn } from "../utils";
import { Modal } from "./Modal";

const SUCCESS_TOAST = "已复制，可直接粘贴发给我调整";

/** Best-effort clipboard write; resolves to false whenever the browser refuses. */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the manual-selection popover below.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "true");
    area.style.position = "fixed";
    area.style.opacity = "0";
    area.style.pointerEvents = "none";
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand?.("copy") === true;
    area.remove();
    if (copied) return true;
  } catch {
    // Fall through to the manual-selection popover below.
  }
  return false;
}

export function CopyPromptButton({
  text,
  label = "发给我调整",
  className,
  compact = false,
}: {
  text: string;
  label?: string;
  className?: string;
  compact?: boolean;
}) {
  const { toast } = useApp();
  const [manual, setManual] = useState(false);

  useEffect(() => {
    if (!manual) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setManual(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [manual]);

  const copy = async () => {
    const copied = await writeClipboard(text);
    if (copied) {
      toast({ kind: "info", title: SUCCESS_TOAST });
      return;
    }
    // Copy must never silently fail: show the exact text so it can be selected by hand.
    setManual(true);
    toast({ kind: "info", title: "自动复制没成功，请手动选中下面的文字" });
  };

  return (
    <>
      <button
        type="button"
        onClick={() => void copy()}
        className={cn(
          "press inline-flex items-center gap-1.5 font-semibold text-stone-500 hover:text-stone-800 dark:text-slate-400 dark:hover:text-slate-100",
          compact ? "text-xs" : "text-sm",
          className,
        )}
      >
        <Copy size={compact ? 12 : 14} aria-hidden />
        {label}
      </button>
      {manual && (
        <Modal title="复制这段话发给我" onClose={() => setManual(false)}>
          <div className="space-y-3">
            <p className="text-xs text-stone-500 dark:text-slate-400">
              浏览器没允许自动复制。全选下面这段文字，粘贴发给我就行。
            </p>
            <textarea
              readOnly
              value={text}
              rows={4}
              aria-label="要复制的内容"
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
              className="input resize-none text-sm"
            />
            <button type="button" className="btn-soft w-full" onClick={() => setManual(false)}>
              知道了
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
