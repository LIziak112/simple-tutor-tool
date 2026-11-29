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
        "w-full max-w-[420px] rounded-xl border border-[var(--border-hairline)] bg-card p-6 text-card-foreground shadow-sm sm:p-8",
        className,
      )}
    >
      <div className="flex flex-col items-center text-center">
        <span
          aria-hidden
          className={cn(
            "mb-3.5 flex size-12 items-center justify-center rounded-xl",
            iconTone === "danger"
              ? "bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]"
              : iconTone === "warning"
                ? "bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]"
                : "bg-primary text-primary-foreground",
          )}
        >
          <Icon className="size-6" />
        </span>
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          {title}
        </h1>
        {subtitle !== undefined ? (
          <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
            {subtitle}
          </p>
        ) : null}
      </div>

      {children !== undefined ? <div className="mt-6">{children}</div> : null}

      {footer !== undefined ? (
        <div className="mt-6 border-t border-border pt-4 text-center text-xs text-muted-foreground">
          {footer}
        </div>
      ) : null}
    </div>
  );
}
