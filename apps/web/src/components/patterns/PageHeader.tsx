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

/**
 * 页面主标题区（v11 去装饰化排版）：
 * - 收敛冗余大号装饰图标块与字阶，解决与顶栏面包屑叠床架屋的「双标题堆叠」压迫感；
 * - 100% 保留 `h1`、面包屑与操作插槽无障碍语义。
 */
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
    <header className={cn("flex min-w-0 flex-col gap-2.5", className)}>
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
        <div className="flex min-w-0 items-center gap-2.5">
          {icon != null && icon !== false ? (
            <span
              aria-hidden
              className={cn(
                "flex shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--subtle-surface)] text-muted-foreground [&_svg]:size-4",
                compact ? "size-7" : "size-8",
              )}
            >
              {IconComp ? <IconComp className="size-4" /> : (icon as ReactNode)}
            </span>
          ) : null}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1
                {...(titleId !== undefined ? { id: titleId } : {})}
                className={cn(
                  "font-semibold tracking-[-0.005em] text-foreground break-words [text-wrap:balance]",
                  compact
                    ? "text-base md:text-lg"
                    : "text-lg md:text-[22px] md:leading-[1.3]",
                )}
              >
                {title}
              </h1>
              {badge}
            </div>
            {description !== undefined ? (
              <p className="mt-1 text-[13.5px] leading-relaxed text-muted-foreground">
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
