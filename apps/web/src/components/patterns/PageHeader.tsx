import { cn } from "cn";
import { ArrowLeft, ChevronRight, type LucideIcon } from "lucide-react";
import { type ElementType, isValidElement, type ReactNode } from "react";
import { Link } from "react-router";

export interface PageBreadcrumbItem {
  readonly label: string;
  readonly to?: string | undefined;
  readonly onClick?: (() => void) | undefined;
}

export interface PageHeaderProps {
  readonly title: ReactNode;
  readonly titleId?: string | undefined;
  readonly badge?: ReactNode | undefined;
  readonly icon?: LucideIcon | ElementType | ReactNode | undefined;
  readonly description?: ReactNode | undefined;
  readonly backLink?:
    | {
        readonly label: string;
        readonly to?: string | undefined;
        readonly onBack?: (() => void) | undefined;
      }
    | undefined;
  readonly breadcrumbs?: readonly PageBreadcrumbItem[] | undefined;
  readonly actions?: ReactNode | undefined;
  readonly secondaryActions?: ReactNode | undefined;
  readonly primaryAction?: ReactNode | undefined;
  readonly tabsSlot?: ReactNode | undefined;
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

export function PageHeader({
  title,
  titleId,
  badge,
  icon,
  description,
  backLink,
  breadcrumbs,
  actions,
  secondaryActions,
  primaryAction,
  tabsSlot,
  compact = false,
  className,
}: PageHeaderProps) {
  const IconComp = isRenderableComponent(icon) ? icon : null;
  const hasActions = Boolean(actions || secondaryActions || primaryAction);

  return (
    <header className={cn("flex min-w-0 flex-col gap-3", className)}>
      {backLink ? (
        <div>
          {backLink.to !== undefined ? (
            <Link
              to={backLink.to}
              className="inline-flex min-h-9 pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg px-2 -ml-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <ArrowLeft aria-hidden className="size-3.5 shrink-0" />
              <span>{backLink.label}</span>
            </Link>
          ) : (
            <button
              type="button"
              onClick={backLink.onBack}
              className="inline-flex min-h-9 pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg px-2 -ml-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <ArrowLeft aria-hidden className="size-3.5 shrink-0" />
              <span>{backLink.label}</span>
            </button>
          )}
        </div>
      ) : null}

      {breadcrumbs && breadcrumbs.length > 0 ? (
        <nav
          aria-label="页面面包屑"
          className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground"
        >
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1;
            return (
              <span
                key={`${crumb.label}-${idx}`}
                className="inline-flex items-center gap-1"
              >
                {idx > 0 ? (
                  <ChevronRight aria-hidden className="size-3 shrink-0" />
                ) : null}
                {crumb.to !== undefined ? (
                  <Link
                    to={crumb.to}
                    className="hover:text-foreground hover:underline"
                  >
                    {crumb.label}
                  </Link>
                ) : crumb.onClick ? (
                  <button
                    type="button"
                    onClick={crumb.onClick}
                    className="hover:text-foreground hover:underline"
                  >
                    {crumb.label}
                  </button>
                ) : (
                  <span
                    {...(isLast ? { "aria-current": "page" as const } : {})}
                    className="font-medium text-foreground"
                  >
                    {crumb.label}
                  </span>
                )}
              </span>
            );
          })}
        </nav>
      ) : null}

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {icon != null && icon !== false ? (
            <span
              aria-hidden
              className={cn(
                "flex shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary [&_svg]:size-5",
                compact ? "size-9" : "size-10",
              )}
            >
              {IconComp ? <IconComp className="size-5" /> : (icon as ReactNode)}
            </span>
          ) : null}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1
                {...(titleId !== undefined ? { id: titleId } : {})}
                className={cn(
                  "font-semibold tracking-tight text-foreground break-words",
                  compact ? "text-lg md:text-xl" : "text-xl md:text-2xl",
                )}
              >
                {title}
              </h1>
              {badge}
            </div>
            {description !== undefined ? (
              <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                {description}
              </p>
            ) : null}
          </div>
        </div>

        {hasActions ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {actions}
            {secondaryActions}
            {primaryAction}
          </div>
        ) : null}
      </div>

      {tabsSlot ? <div>{tabsSlot}</div> : null}
    </header>
  );
}
