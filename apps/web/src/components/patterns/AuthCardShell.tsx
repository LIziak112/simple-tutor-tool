import { cn } from "cn";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

export interface AuthCardShellProps {
  readonly icon: LucideIcon;
  readonly iconTone?: "primary" | "warning" | "danger" | undefined;
  readonly title: string;
  readonly subtitle?: ReactNode | undefined;
  readonly footer?: ReactNode | undefined;
  readonly children?: ReactNode | undefined;
  readonly className?: string | undefined;
}

export function AuthCardShell({
  icon: Icon,
  iconTone = "primary",
  title,
  subtitle,
  footer,
  children,
  className,
}: AuthCardShellProps) {
  return (
    <div
      className={cn(
        "w-full max-w-[420px] rounded-[14px] border border-[var(--border-hairline)] bg-card px-5 py-[clamp(1.25rem,2.8dvh,1.875rem)] text-card-foreground shadow-[var(--frame-shadow)] sm:px-7",
        className,
      )}
    >
      <div className="flex flex-col items-center text-center">
        <span
          aria-hidden
          className={cn(
            "mb-[clamp(0.625rem,1.4dvh,0.875rem)] flex size-11 items-center justify-center rounded-xl shadow-2xs",
            iconTone === "danger"
              ? "border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]"
              : iconTone === "warning"
                ? "border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]"
                : "bg-primary text-primary-foreground",
          )}
        >
          <Icon className="size-5" />
        </span>
        <h1 className="text-xl font-semibold tracking-[-0.01em] text-foreground [text-wrap:balance]">
          {title}
        </h1>
        {subtitle !== undefined ? (
          <p className="mt-1.5 text-[13.5px] leading-relaxed text-muted-foreground">
            {subtitle}
          </p>
        ) : null}
      </div>

      {children !== undefined ? (
        <div className="mt-[clamp(1rem,2.2dvh,1.5rem)]">{children}</div>
      ) : null}

      {footer !== undefined ? (
        <div className="mt-[clamp(1rem,2.2dvh,1.5rem)] border-t border-[var(--border-hairline)] pt-[clamp(0.75rem,1.5dvh,1rem)] text-center text-xs leading-relaxed text-muted-foreground">
          <div className="flex min-h-[42px] flex-col items-center justify-center gap-0.5">
            {footer}
          </div>
        </div>
      ) : null}
    </div>
  );
}
