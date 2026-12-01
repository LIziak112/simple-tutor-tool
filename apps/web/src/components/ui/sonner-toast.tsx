import { CheckCircle2, Info, TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

export type ToastTone = "neutral" | "success" | "warning" | "error";

export interface ToastAction {
  readonly label: string;
  readonly onClick: () => void;
}

export interface ToastItem {
  readonly id: string;
  readonly message: string;
  readonly tone: ToastTone;
  readonly durationMs: number;
  readonly action?: ToastAction | undefined;
}

let toastSeq = 0;
let toastsState: readonly ToastItem[] = [];
const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) listener();
}

function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getToastsSnapshot(): readonly ToastItem[] {
  return toastsState;
}

const EMPTY_TOASTS: readonly ToastItem[] = [];
function getServerSnapshot(): readonly ToastItem[] {
  return EMPTY_TOASTS;
}

export function dismissToast(id: string): void {
  const next = toastsState.filter((t) => t.id !== id);
  if (next.length !== toastsState.length) {
    toastsState = next;
    emitChange();
  }
}

function pushToast(
  message: string,
  tone: ToastTone,
  opts?: {
    readonly durationMs?: number | undefined;
    readonly action?: ToastAction | undefined;
  },
): string {
  const id = `oc-toast-${++toastSeq}`;
  const durationMs = opts?.durationMs ?? (opts?.action ? 6000 : 4000);
  const item: ToastItem = {
    id,
    message,
    tone,
    durationMs,
    action: opts?.action,
  };
  toastsState = [...toastsState.slice(-2), item];
  emitChange();
  return id;
}

export const toast = {
  info: (
    message: string,
    opts?: { durationMs?: number | undefined; action?: ToastAction | undefined },
  ) => pushToast(message, "neutral", opts),
  success: (
    message: string,
    opts?: { durationMs?: number | undefined; action?: ToastAction | undefined },
  ) => pushToast(message, "success", opts),
  warning: (
    message: string,
    opts?: { durationMs?: number | undefined; action?: ToastAction | undefined },
  ) => pushToast(message, "warning", opts),
  error: (
    message: string,
    opts?: { durationMs?: number | undefined; action?: ToastAction | undefined },
  ) => pushToast(message, "error", opts),
  dismiss: dismissToast,
};

function ToastCard({ item }: { readonly item: ToastItem }) {
  const [paused, setPaused] = useState(false);
  const remainingRef = useRef(item.durationMs);
  const startedAtRef = useRef(Date.now());

  useEffect(() => {
    if (paused) return;
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(() => {
      dismissToast(item.id);
    }, Math.max(200, remainingRef.current));
    return () => {
      window.clearTimeout(timer);
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
    };
  }, [item.id, paused]);

  const Icon =
    item.tone === "success"
      ? CheckCircle2
      : item.tone === "warning" || item.tone === "error"
        ? TriangleAlert
        : Info;

  return (
    <div
      role={item.tone === "error" ? "alert" : "status"}
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={() => setPaused(false)}
      className="pointer-events-auto flex w-full max-w-sm items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-popover px-3.5 py-2.5 text-xs font-medium text-popover-foreground shadow-[var(--overlay-shadow)]"
    >
      <span className="flex min-w-0 items-center gap-2">
        <Icon
          aria-hidden
          className={
            item.tone === "success"
              ? "size-4 shrink-0 text-[var(--status-success-fg)]"
              : item.tone === "warning"
                ? "size-4 shrink-0 text-[var(--status-warning-fg)]"
                : item.tone === "error"
                  ? "size-4 shrink-0 text-[var(--status-danger-fg)]"
                  : "size-4 shrink-0 text-primary"
          }
        />
        <span className="leading-relaxed">{item.message}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        {item.action ? (
          <button
            type="button"
            onClick={() => {
              item.action?.onClick();
              dismissToast(item.id);
            }}
            className="min-h-7 rounded-md bg-primary px-2.5 py-1 text-xs font-semibold text-primary-foreground hover:opacity-90"
          >
            {item.action.label}
          </button>
        ) : null}
        <button
          type="button"
          aria-label="关闭提示"
          onClick={() => dismissToast(item.id)}
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X aria-hidden className="size-3.5" />
        </button>
      </span>
    </div>
  );
}

export function Toaster() {
  const items = useSyncExternalStore(
    subscribeToasts,
    getToastsSnapshot,
    getServerSnapshot,
  );
  if (typeof document === "undefined" || items.length === 0) return null;
  return createPortal(
    <div
      aria-label="全局通知提示"
      className="pointer-events-none fixed right-4 bottom-4 z-[80] flex flex-col gap-2 max-md:left-4 max-md:bottom-18"
    >
      {items.map((item) => (
        <ToastCard key={item.id} item={item} />
      ))}
    </div>,
    document.body,
  );
}
