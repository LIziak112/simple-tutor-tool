import { cn } from "cn";
import type { ElementType, HTMLAttributes, ReactNode } from "react";

export type CardPadding = "none" | "compact" | "default" | "spacious";

export interface SectionCardProps
  extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  readonly as?: "section" | "div" | "article" | undefined;
  readonly title?: ReactNode | undefined;
  readonly description?: ReactNode | undefined;
  readonly headerActions?: ReactNode | undefined;
  readonly footer?: ReactNode | undefined;
  readonly padding?: CardPadding | undefined;
  readonly children: ReactNode;
}

export function SectionCard({
  as = "section",
  title,
  description,
  headerActions,
  footer,
  padding = "default",
  className,
  children,
  ...props
}: SectionCardProps) {
  const Tag: ElementType = as;
  const padClass =
    padding === "none"
      ? ""
      : padding === "compact"
        ? "p-3.5"
        : padding === "spacious"
          ? "p-5 sm:p-6"
          : "p-4 sm:p-5";

  return (
    <Tag
      className={cn(
        "rounded-xl border border-[var(--border-hairline)] bg-card text-card-foreground shadow-[var(--card-shadow)]",
        padClass,
        className,
      )}
      {...props}
    >
      {title !== undefined || headerActions !== undefined ? (
        <div className="mb-3.5 flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            {title !== undefined ? (
              <h2 className="text-[15px] font-semibold tracking-[-0.005em] text-foreground">
                {title}
              </h2>
            ) : null}
            {description !== undefined ? (
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                {description}
              </p>
            ) : null}
          </div>
          {headerActions ? <div className="shrink-0">{headerActions}</div> : null}
        </div>
      ) : null}
      {children}
      {footer !== undefined ? (
        <div className="mt-4 border-t border-border pt-3.5">{footer}</div>
      ) : null}
    </Tag>
  );
}
