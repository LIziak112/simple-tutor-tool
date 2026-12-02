import { cn } from "cn";
import { RotateCcw, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";

export interface ErrorStateProps {
  readonly title?: string | undefined;
  readonly message: string;
  readonly onRetry?: (() => void) | undefined;
  readonly retryBusy?: boolean | undefined;
  readonly retryLabel?: string | undefined;
  readonly secondaryAction?: ReactNode | undefined;
  readonly variant?: "inline" | "panel" | undefined;
  readonly className?: string | undefined;
}

export function ErrorState({
  title = "无法完成请求",
  message,
  onRetry,
  retryBusy = false,
  retryLabel = "重试",
  secondaryAction,
  variant = "panel",
  className,
}: ErrorStateProps) {
  if (variant === "inline") {
    return (
      <div
        role="alert"
        className={cn(
          "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--status-danger-fg)]/35 bg-[var(--status-danger-bg)] px-4 py-3 text-sm",
          className,
        )}
      >
        <p className="flex items-center gap-2 text-[var(--status-danger-fg)]">
          <TriangleAlert aria-hidden className="size-4 shrink-0" />
          <span>{message}</span>
        </p>
        {onRetry ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            busy={retryBusy}
            onClick={onRetry}
          >
            <RotateCcw aria-hidden className="size-3.5" />
            <span>{retryLabel}</span>
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div
      role="alert"
      className={cn(
        "flex flex-col items-start gap-3 rounded-xl border border-[var(--status-danger-fg)]/35 bg-card p-5 shadow-[var(--card-shadow)]",
        className,
      )}
    >
      <div className="flex items-center gap-2 text-sm font-semibold text-[var(--status-danger-fg)]">
        <TriangleAlert aria-hidden className="size-4 shrink-0" />
        <span>{title}</span>
      </div>
      <p className="text-sm leading-relaxed text-muted-foreground">{message}</p>
      {onRetry !== undefined || secondaryAction !== undefined ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {onRetry ? (
            <Button
              type="button"
              variant="outline"
              busy={retryBusy}
              onClick={onRetry}
            >
              <RotateCcw aria-hidden className="size-3.5" />
              <span>{retryLabel}</span>
            </Button>
          ) : null}
          {secondaryAction}
        </div>
      ) : null}
    </div>
  );
}
