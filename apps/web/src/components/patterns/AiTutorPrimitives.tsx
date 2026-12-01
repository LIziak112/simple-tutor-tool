import { cn } from "cn";
import type { HTMLAttributes, ReactNode } from "react";

export interface TutorDrawerSurfaceProps extends HTMLAttributes<HTMLElement> {
  readonly as?: "aside" | "section" | "div";
  readonly children: ReactNode;
}

/**
 * Pure presentational v11 paper-ink AI companion container.
 * Keeps transform / filter / backdrop-filter / contain strictly unmounted so
 * adjacent or sibling PaperPresentation surfaces remain zero-drift.
 */
export function TutorDrawerSurface({
  as: Tag = "aside",
  className,
  children,
  ...rest
}: TutorDrawerSurfaceProps) {
  return (
    <Tag
      className={cn(
        "rounded-xl border border-[var(--border-hairline)] bg-card text-card-foreground shadow-[var(--card-shadow)]",
        className,
      )}
      {...rest}
    >
      {children}
    </Tag>
  );
}

export interface TutorStatusBannerProps {
  readonly tone?: "neutral" | "warning" | "danger" | undefined;
  readonly role?: "status" | "alert" | undefined;
  readonly icon?: ReactNode | undefined;
  readonly action?: ReactNode | undefined;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}

export function TutorStatusBanner({
  tone = "neutral",
  role,
  icon,
  action,
  className,
  children,
}: TutorStatusBannerProps) {
  const toneClass =
    tone === "warning"
      ? "border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]"
      : tone === "danger"
        ? "border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]"
        : "border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground";
  return (
    <div
      role={role}
      className={cn(
        "flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed",
        toneClass,
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        {icon}
        <span className="min-w-0 break-words">{children}</span>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

export interface TutorMessageBubbleProps {
  readonly speaker: "student" | "assistant";
  readonly label?: string | undefined;
  readonly children: ReactNode;
  readonly className?: string | undefined;
}

export function TutorMessageBubble({
  speaker,
  label,
  children,
  className,
}: TutorMessageBubbleProps) {
  const isStudent = speaker === "student";
  return (
    <div
      data-tutor-speaker={speaker}
      className={cn(
        "rounded-xl border px-3 py-2 leading-relaxed",
        isStudent
          ? "ml-4 border-primary/20 bg-[var(--surface-selected)] text-foreground"
          : "mr-2 border-[var(--border-hairline)] bg-[var(--surface-subtle)]/65 text-foreground",
        className,
      )}
    >
      {label ? (
        <span className="mr-1 font-semibold text-foreground">{label}</span>
      ) : null}
      {children}
    </div>
  );
}
