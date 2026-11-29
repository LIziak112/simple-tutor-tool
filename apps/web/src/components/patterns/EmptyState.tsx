import { cn } from "cn";
import type { LucideIcon } from "lucide-react";
import { type ElementType, isValidElement, type ReactNode } from "react";

export interface EmptyStateProps {
  readonly icon?: LucideIcon | ElementType | ReactNode | undefined;
  readonly title: string;
  readonly titleAs?: "p" | "h2" | undefined;
  readonly description?: ReactNode | undefined;
  readonly action?: ReactNode | undefined;
  readonly compact?: boolean | undefined;
  readonly className?: string | undefined;
}

function isRenderableComponent(
  candidate: unknown,
): candidate is ElementType<{ className?: string }> {
  if (typeof candidate === "function") return true;
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    !isValidElement(candidate) &&
    "$$typeof" in candidate
  );
}

export function EmptyState({
  icon,
  title,
  titleAs = "p",
  description,
  action,
  compact = false,
  className,
}: EmptyStateProps) {
  const IconComp = isRenderableComponent(icon) ? icon : null;
  const TitleTag = titleAs;

  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--border-control)] bg-card px-6 text-center",
        compact ? "py-8" : "py-14",
        className,
      )}
    >
      {icon != null && icon !== false ? (
        <span
          aria-hidden
          className="mb-1 flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:size-5"
        >
          {IconComp ? <IconComp className="size-5" /> : (icon as ReactNode)}
        </span>
      ) : null}
      <TitleTag className="text-sm font-medium text-foreground">{title}</TitleTag>
      {description !== undefined ? (
        <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
          {description}
        </p>
      ) : null}
      {action !== undefined ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}
