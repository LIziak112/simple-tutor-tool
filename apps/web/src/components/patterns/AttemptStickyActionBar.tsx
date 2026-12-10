import { cn } from "cn";
import type { ReactNode } from "react";

export interface AttemptStickyActionBarProps {
  readonly variant?: "fixed-bottom" | "inline-card" | undefined;
  readonly leadingSlot?: ReactNode | undefined;
  readonly progressText?: ReactNode | undefined;
  readonly progressRatio?: number | undefined;
  readonly noticesSlot?: ReactNode | undefined;
  readonly actionsSlot: ReactNode;
  readonly maxWidthClassName?: string | undefined;
  readonly className?: string | undefined;
}

/**
 * 专注作答与复盘共用吸底/卡底操作栏（1120px 版心，纯不透明 bg-card，零 backdrop-filter / transform）。
 */
export function AttemptStickyActionBar({
  variant = "fixed-bottom",
  leadingSlot,
  progressText,
  progressRatio,
  noticesSlot,
  actionsSlot,
  maxWidthClassName = "max-w-[1120px]",
  className,
}: AttemptStickyActionBarProps) {
  const clampedRatio =
    progressRatio !== undefined
      ? Math.max(0, Math.min(1, progressRatio))
      : undefined;

  if (variant === "inline-card") {
    return (
      <footer
        data-slot="attempt-sticky-action-bar"
        className={cn(
          "flex flex-col gap-2 rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-3 text-card-foreground shadow-[var(--card-shadow)]",
          className,
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
            {leadingSlot}
            {progressText ? (
              <div className="flex min-w-0 flex-col gap-1">
                <div className="text-xs text-muted-foreground tabular-nums sm:text-sm">
                  {progressText}
                </div>
                {clampedRatio !== undefined ? (
                  <div
                    aria-hidden="true"
                    className="h-1.5 w-36 overflow-hidden rounded-full bg-muted sm:w-48"
                  >
                    <div
                      className="h-full rounded-full bg-primary motion-safe:transition-[width]"
                      style={{ width: `${Math.round(clampedRatio * 100)}%` }}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {actionsSlot}
          </div>
        </div>
        {noticesSlot ? (
          <div role="status" className="flex flex-col gap-1 text-xs">
            {noticesSlot}
          </div>
        ) : null}
      </footer>
    );
  }

  return (
    <footer
      data-slot="attempt-bottom-bar"
      className={cn(
        "fixed inset-x-0 bottom-0 z-30 border-t border-[var(--border-hairline)] bg-card pb-[env(safe-area-inset-bottom)] text-card-foreground shadow-[0_-1px_3px_rgba(0,0,0,0.03)] group-data-[keyboard-open=true]/workspace:hidden",
        className,
      )}
    >
      <div
        className={cn(
          "mx-auto flex min-h-14 w-full items-center justify-between gap-3 px-3 py-1.5 sm:min-h-16 sm:px-6 sm:py-2",
          maxWidthClassName,
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {leadingSlot}
          {progressText ? (
            <div
              className={cn(
                "min-w-0 flex-1 flex-col gap-1.5",
                leadingSlot ? "hidden sm:flex" : "flex",
              )}
            >
              <div className="text-xs text-foreground tabular-nums sm:text-sm">
                {progressText}
              </div>
              {clampedRatio !== undefined ? (
                <div
                  aria-hidden="true"
                  className="h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-muted"
                >
                  <div
                    className="h-full rounded-full bg-primary motion-safe:transition-[width]"
                    style={{ width: `${Math.round(clampedRatio * 100)}%` }}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">{actionsSlot}</div>
      </div>

      {noticesSlot ? (
        <div
          role="status"
          className={cn(
            "mx-auto flex w-full flex-col gap-1 px-3 pb-2 text-xs sm:px-6",
            maxWidthClassName,
          )}
        >
          {noticesSlot}
        </div>
      ) : null}
    </footer>
  );
}
