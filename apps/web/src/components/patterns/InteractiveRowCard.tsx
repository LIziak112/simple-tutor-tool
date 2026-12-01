import { cn } from "cn";
import type { ReactNode } from "react";
import { Link } from "react-router";

export type RowStatusTone =
  | "none"
  | "primary"
  | "success"
  | "warning"
  | "danger"
  | "info"
  | "muted";

const TONE_BAR_CLASS: Record<RowStatusTone, string> = {
  none: "",
  primary:
    "before:absolute before:top-2.5 before:bottom-2.5 before:start-0 before:w-[3px] before:rounded-e-full before:bg-primary",
  success:
    "before:absolute before:top-2.5 before:bottom-2.5 before:start-0 before:w-[3px] before:rounded-e-full before:bg-[var(--status-success-fg)]",
  warning:
    "before:absolute before:top-2.5 before:bottom-2.5 before:start-0 before:w-[3px] before:rounded-e-full before:bg-[var(--status-warning-fg)]",
  danger:
    "before:absolute before:top-2.5 before:bottom-2.5 before:start-0 before:w-[3px] before:rounded-e-full before:bg-[var(--status-danger-fg)]",
  info: "before:absolute before:top-2.5 before:bottom-2.5 before:start-0 before:w-[3px] before:rounded-e-full before:bg-[var(--status-info-fg)]",
  muted:
    "before:absolute before:top-2.5 before:bottom-2.5 before:start-0 before:w-[3px] before:rounded-e-full before:bg-muted-foreground/40",
};

export interface InteractiveRowCardProps {
  readonly statusTone?: RowStatusTone | undefined;
  readonly selectionSlot?: ReactNode | undefined;
  readonly leadingSlot?: ReactNode | undefined;
  readonly title: ReactNode;
  readonly ariaLabel?: string | undefined;
  readonly badges?: ReactNode | undefined;
  readonly meta?: ReactNode | undefined;
  readonly to?: string | undefined;
  readonly onActivate?: (() => void) | undefined;
  readonly active?: boolean | undefined;
  readonly actionsSlot?: ReactNode | undefined;
  readonly expandedContent?: ReactNode | undefined;
  readonly padding?: "compact" | "default" | "spacious" | undefined;
  readonly className?: string | undefined;
}

/**
 * 跨门户统一可交互行卡片（采用 stretched-link 模式，避免外层 button 包内层操作按钮的无障碍违规；
 * 左侧状态色条采用内缩圆角胶囊，根除圆角边缘 3px 月牙裁切穿帮）。
 */
export function InteractiveRowCard({
  statusTone = "none",
  selectionSlot,
  leadingSlot,
  title,
  ariaLabel,
  badges,
  meta,
  to,
  onActivate,
  active = false,
  actionsSlot,
  expandedContent,
  padding = "default",
  className,
}: InteractiveRowCardProps) {
  const interactive = to !== undefined || onActivate !== undefined;
  const padClass =
    padding === "compact"
      ? "px-3.5 py-2.5"
      : padding === "spacious"
        ? "p-5"
        : "p-4";

  const titleNode =
    to !== undefined ? (
      <Link
        to={to}
        {...(ariaLabel !== undefined ? { "aria-label": ariaLabel } : {})}
        className="font-semibold text-foreground outline-none after:absolute after:inset-0 focus-visible:underline"
      >
        {title}
      </Link>
    ) : onActivate !== undefined ? (
      <button
        type="button"
        onClick={onActivate}
        {...(ariaLabel !== undefined ? { "aria-label": ariaLabel } : {})}
        className="text-left font-semibold text-foreground outline-none after:absolute after:inset-0 focus-visible:underline"
      >
        {title}
      </button>
    ) : (
      <span className="font-semibold text-foreground">{title}</span>
    );

  return (
    <div
      className={cn(
        "group relative flex flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card text-card-foreground shadow-[var(--card-shadow)] transition-colors",
        statusTone !== "none" && "ps-4",
        TONE_BAR_CLASS[statusTone],
        interactive &&
          "hover:border-[var(--border-subtle)] hover:bg-[var(--surface-hover)]",
        active && "border-primary bg-accent/55",
        padClass,
        className,
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          {selectionSlot ? (
            <div className="relative z-10 mt-0.5 shrink-0">{selectionSlot}</div>
          ) : null}
          {leadingSlot ? <div className="shrink-0">{leadingSlot}</div> : null}
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-0 text-sm sm:text-[15px] break-words">
                {titleNode}
              </div>
              {badges ? (
                <div className="relative z-10 flex flex-wrap items-center gap-1.5">
                  {badges}
                </div>
              ) : null}
            </div>
            {meta !== undefined ? (
              <div className="text-xs leading-relaxed text-muted-foreground">
                {meta}
              </div>
            ) : null}
          </div>
        </div>
        {actionsSlot ? (
          <div className="relative z-10 flex shrink-0 flex-wrap items-center gap-1.5">
            {actionsSlot}
          </div>
        ) : null}
      </div>

      {expandedContent !== undefined ? (
        <div className="relative z-10 mt-3 border-t border-border pt-3">
          {expandedContent}
        </div>
      ) : null}
    </div>
  );
}
