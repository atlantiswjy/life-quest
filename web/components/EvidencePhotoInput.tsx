import { Camera } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
} from "react";
import { useApp } from "../store";
import { cn, compressImageFile } from "../utils";

const EVIDENCE_PHOTO_PROMPT = "附完成截图（可选，支持拖入或 Ctrl+V 粘贴，外部平台操作贴图最快自动通过）";

export interface EvidencePhotoInputHandle {
  handlePaste: (event: ReactClipboardEvent<Element>) => void;
}

export interface EvidencePhotoInputProps {
  value: string | null;
  onChange: (value: string | null) => void;
  disabled?: boolean;
  className?: string;
  onBusyChange?: (busy: boolean) => void;
}

export const EvidencePhotoInput = forwardRef<EvidencePhotoInputHandle, EvidencePhotoInputProps>(
  function EvidencePhotoInput({ value, onChange, disabled = false, className, onBusyChange }, ref) {
    const { toast, notifyError } = useApp();
    const [busy, setBusy] = useState(false);
    const [dragging, setDragging] = useState(false);
    const fileInput = useRef<HTMLInputElement>(null);
    const photoRequestRef = useRef(0);
    const onBusyChangeRef = useRef(onBusyChange);
    onBusyChangeRef.current = onBusyChange;

    useEffect(
      () => () => {
        photoRequestRef.current += 1;
        onBusyChangeRef.current?.(false);
      },
      [],
    );

    const setProcessing = useCallback((next: boolean) => {
      setBusy(next);
      onBusyChangeRef.current?.(next);
    }, []);

    const applyPhoto = useCallback(
      async (file: File | null | undefined) => {
        if (!file) return;
        if (!file.type.startsWith("image/")) {
          toast({ kind: "info", title: "请选择图片文件" });
          return;
        }
        const requestId = ++photoRequestRef.current;
        setProcessing(true);
        try {
          const compressed = await compressImageFile(file);
          if (photoRequestRef.current === requestId) onChange(compressed);
        } catch (error) {
          if (photoRequestRef.current === requestId) notifyError(error, "图片处理失败，请重试");
        } finally {
          if (photoRequestRef.current === requestId) setProcessing(false);
        }
      },
      [notifyError, onChange, setProcessing, toast],
    );

    const handlePaste = useCallback(
      (event: ReactClipboardEvent<Element>) => {
        if (event.defaultPrevented || disabled) return;
        const items = Array.from(event.clipboardData?.items ?? []);
        const imageItem = items.find((item) => item.type.startsWith("image/"));
        const file =
          imageItem?.getAsFile() ??
          Array.from(event.clipboardData?.files ?? []).find((candidate) => candidate.type.startsWith("image/")) ??
          null;
        if (!file) return;
        event.preventDefault();
        void applyPhoto(file);
      },
      [applyPhoto, disabled],
    );

    useImperativeHandle(ref, () => ({ handlePaste }), [handlePaste]);

    const removePhoto = () => {
      photoRequestRef.current += 1;
      setProcessing(false);
      onChange(null);
    };

    const onPickPhoto = (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      void applyPhoto(file);
    };

    const openPicker = () => {
      if (disabled || busy) return;
      fileInput.current?.click();
    };

    return (
      <div
        className={cn("relative", className)}
        onDragOver={(event) => {
          if (disabled) return;
          event.preventDefault();
          if (!dragging) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (disabled) return;
          void applyPhoto(event.dataTransfer?.files?.[0]);
        }}
        onPaste={handlePaste}
      >
        <input
          ref={fileInput}
          type="file"
          accept="image/*"
          onChange={onPickPhoto}
          disabled={disabled}
          className="hidden"
        />
        {value ? (
          <div
            className={cn(
              "flex items-center gap-2 rounded-2xl border border-dashed px-2.5 py-2 transition-colors",
              dragging
                ? "border-amber-400 bg-amber-50/70 dark:border-amber-400/60 dark:bg-amber-400/10"
                : "border-emerald-200/80 bg-emerald-50/40 dark:border-emerald-400/30 dark:bg-emerald-500/5",
            )}
          >
            <img
              src={value}
              alt="完成截图预览"
              className="size-12 shrink-0 rounded-xl object-cover ring-1 ring-stone-200 dark:ring-slate-600"
            />
            <span className="min-w-0 flex-1 truncate text-xs font-semibold text-emerald-700 dark:text-emerald-300">
              已附完成截图
            </span>
            <button
              type="button"
              onClick={removePhoto}
              disabled={disabled}
              className="press shrink-0 rounded-lg bg-white px-2 py-1 text-[11px] font-semibold text-stone-500 hover:text-rose-600 disabled:opacity-50 dark:bg-slate-700 dark:text-slate-300 dark:hover:text-rose-300"
            >
              移除
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={openPicker}
            disabled={disabled || busy}
            title={EVIDENCE_PHOTO_PROMPT}
            className={cn(
              "press flex w-full min-w-0 items-center gap-2 rounded-2xl border border-dashed px-3 py-2 text-left transition-colors",
              dragging
                ? "border-amber-400 bg-amber-50/70 dark:border-amber-400/60 dark:bg-amber-400/10"
                : "border-stone-200 hover:border-stone-300 disabled:opacity-60 dark:border-slate-600 dark:hover:border-slate-500",
            )}
          >
            <Camera size={14} className="shrink-0 text-stone-400 dark:text-slate-500" aria-hidden />
            <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-stone-400 dark:text-slate-500">
              {busy ? "图片处理中…" : EVIDENCE_PHOTO_PROMPT}
            </span>
          </button>
        )}
      </div>
    );
  },
);
