import { cn } from "cn";
import type { MouseEvent } from "react";

export type QuestionPillStatus =
  | "empty"
  | "partial"
  | "answered"
  | "submitted"
  | "correct"
  | "incorrect"
  | "pending";

export interface QuestionPillItem {
  readonly id: string;
  readonly index: number;
  readonly displayText?: string | undefined;
  readonly ariaLabel: string;
  readonly href?: string | undefined;
  readonly current?: boolean | undefined;
  readonly status: QuestionPillStatus;
  readonly flagged?: boolean | undefined;
  readonly unsure?: boolean | undefined;
  readonly disabled?: boolean | undefined;
}

export interface QuestionPillStripProps {
  readonly items: readonly QuestionPillItem[];
  readonly onSelect?: ((id: string) => void) | undefined;
  readonly ariaLabel?: string | undefined;
  readonly layout?: "strip" | "grid" | undefined;
  readonly size?: "sm" | "md" | undefined;
  readonly className?: string | undefined;
}

function resolvePillTone(status: QuestionPillStatus, current: boolean): string {
  const currentRing =
    "ring-2 ring-[var(--accent-brand,var(--primary))] ring-offset-2 ring-offset-card shadow-2xs";

  if (current) {
    switch (status) {
      case "correct":
        return `border-[var(--status-success-border)] bg-[var(--status-success-bg)] font-semibold text-[var(--status-success-fg)] ${currentRing}`;
      case "incorrect":
        return `border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] font-semibold text-[var(--status-danger-fg)] ${currentRing}`;
      case "pending":
        return `border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] font-semibold text-[var(--status-warning-fg)] ${currentRing}`;
      case "submitted":
      case "answered":
        return "border-[var(--accent-brand,var(--primary))] bg-[var(--accent-brand,var(--primary))] font-semibold text-[var(--accent-brand-fg,var(--primary-foreground))] ring-2 ring-[var(--accent-brand-border,var(--border-strong))] ring-offset-2 ring-offset-card shadow-2xs";
      case "partial":
      case "empty":
      default:
        return "border-[var(--accent-brand,var(--primary))] bg-[var(--accent-brand,var(--primary))] font-semibold text-[var(--accent-brand-fg,var(--primary-foreground))] shadow-2xs";
    }
  }

  switch (status) {
    case "correct":
      return "border-[var(--status-success-border)] bg-[var(--status-success-bg)] font-semibold text-[var(--status-success-fg)] hover:opacity-90";
    case "incorrect":
      return "border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] font-semibold text-[var(--status-danger-fg)] hover:opacity-90";
    case "pending":
      return "border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] font-medium text-[var(--status-warning-fg)]";
    case "submitted":
    case "answered":
      return "border-[var(--accent-brand-border,var(--border-strong))] bg-[var(--accent-brand-soft,var(--card))] font-semibold text-[var(--accent-brand,var(--foreground))] hover:opacity-90";
    case "partial":
      return "border-[var(--border-control)] bg-[var(--surface-subtle)] font-medium text-foreground hover:bg-[var(--surface-hover)]";
    case "empty":
    default:
      return "border-[var(--border-hairline)] bg-[var(--surface-subtle)]/65 font-medium text-muted-foreground hover:border-[var(--border-control)] hover:bg-card hover:text-foreground";
  }
}

/**
 * 专注作答舱题号胶囊导航条（纯展示原语，零业务状态耦合，供三平面内核与传统门户共用）。
 * 严禁使用 transform / filter / backdrop-filter / contain。
 */
export function QuestionPillStrip({
  items,
  onSelect,
  ariaLabel = "题目导航",
  layout = "strip",
  size = "sm",
  className,
}: QuestionPillStripProps) {
  if (items.length === 0) return null;

  const sizeClass =
    size === "md"
      ? "size-10 max-md:size-11 pointer-coarse:size-11 rounded-lg text-xs"
      : "h-8 min-w-8 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-1.5 rounded-lg text-xs";

  return (
    <nav
      aria-label={ariaLabel}
      className={cn(
        layout === "grid"
          ? "grid grid-cols-5 gap-2"
          : "flex max-w-full items-center gap-1.5 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        className,
      )}
    >
      {items.map((item) => {
        const current = item.current === true;
        const showUnderline =
          !current &&
          (item.status === "answered" ||
            item.status === "submitted" ||
            item.status === "partial");
        const pillClass = cn(
          "relative inline-flex shrink-0 items-center justify-center border tabular-nums outline-none select-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50",
          sizeClass,
          resolvePillTone(item.status, current),
        );
        const content = (
          <>
            <span>{item.displayText ?? String(item.index + 1)}</span>
            {showUnderline ? (
              <span
                aria-hidden="true"
                className={cn(
                  "absolute bottom-1 h-[2px] rounded-full",
                  item.status === "partial"
                    ? "w-2 bg-muted-foreground/70"
                    : "w-3 bg-foreground/75",
                )}
              />
            ) : null}
            {item.flagged ? (
              <span
                aria-hidden="true"
                className="absolute -top-0.5 -right-0.5 size-2 rounded-full border border-card bg-[var(--status-warning-fg)]"
              />
            ) : null}
            {!item.flagged && item.unsure ? (
              <span
                aria-hidden="true"
                className="absolute -top-0.5 -right-0.5 size-2 rounded-full border border-card bg-[var(--status-info-fg)]"
              />
            ) : null}
          </>
        );

        if (item.href && !item.disabled) {
          return (
            <a
              key={item.id}
              href={item.href}
              aria-label={item.ariaLabel}
              aria-current={current ? "location" : undefined}
              data-current={current ? "true" : "false"}
              data-status={item.status}
              onClick={(_event: MouseEvent<HTMLAnchorElement>) => {
                onSelect?.(item.id);
              }}
              className={pillClass}
            >
              {content}
            </a>
          );
        }

        return (
          <button
            key={item.id}
            type="button"
            disabled={item.disabled}
            aria-label={item.ariaLabel}
            aria-current={current ? "location" : undefined}
            data-current={current ? "true" : "false"}
            data-status={item.status}
            onClick={() => onSelect?.(item.id)}
            className={pillClass}
          >
            {content}
          </button>
        );
      })}
    </nav>
  );
}
