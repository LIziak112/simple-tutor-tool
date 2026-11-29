import { cn } from "cn";
import { RotateCcw, SlidersHorizontal } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";

export interface FilterChipItem {
  readonly key: string;
  readonly label: string;
}

const EMPTY_CHIP_LIST: readonly FilterChipItem[] = [];

/**
 * 响应式筛选工具条（`MobileFilterBar`，单实例 DOM 挂载确保无重复 id 与单测唯一查询）：
 * - 手机端（`<640px`）首行仅呈现 `primaryControl` 与「筛选 [N]」折叠按钮 + 已激活条件标签；
 * - 平板及桌面端（`>=640px`）自动平铺完整 `<fieldset aria-label={ariaLabel}>` 控件。
 */
export function MobileFilterBar({
  ariaLabel,
  activeCount = 0,
  chips = EMPTY_CHIP_LIST,
  onReset,
  primaryControl,
  children,
  className,
}: {
  readonly ariaLabel: string;
  readonly activeCount?: number | undefined;
  readonly chips?: readonly FilterChipItem[] | undefined;
  readonly onReset?: (() => void) | undefined;
  readonly primaryControl?: ReactNode | undefined;
  readonly children: ReactNode;
  readonly className?: string | undefined;
}) {
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const collapseOnMobile = Boolean(primaryControl && !mobileExpanded);

  return (
    <fieldset
      aria-label={ariaLabel}
      className={cn(
        "flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-3.5 shadow-[var(--card-shadow)]",
        className,
      )}
    >
      <div className="flex min-w-0 flex-wrap items-end gap-2 sm:gap-3">
        <div
          className={cn(
            "w-full flex-col gap-3 sm:order-1 sm:w-auto sm:flex-row sm:flex-wrap sm:items-end",
            collapseOnMobile ? "hidden sm:flex" : "order-2 flex",
          )}
        >
          {children}
        </div>

        {primaryControl ? (
          <div className="order-1 min-w-0 flex-1 sm:order-2 sm:min-w-[200px]">
            {primaryControl}
          </div>
        ) : null}

        {primaryControl ? (
          <Button
            type="button"
            variant={activeCount > 0 ? "secondary" : "outline"}
            onClick={() => setMobileExpanded((prev) => !prev)}
            aria-expanded={mobileExpanded}
            className="order-1 min-h-11 shrink-0 gap-1.5 px-3 sm:hidden"
          >
            <SlidersHorizontal aria-hidden className="size-4 shrink-0" />
            <span>筛选</span>
            {activeCount > 0 ? (
              <span className="rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground tabular-nums">
                {activeCount}
              </span>
            ) : null}
          </Button>
        ) : null}

        {onReset ? (
          <Button
            type="button"
            variant="outline"
            className={cn(
              "order-3 min-h-11 gap-1.5 sm:order-3",
              collapseOnMobile ? "hidden sm:inline-flex" : "inline-flex",
            )}
            onClick={onReset}
          >
            <RotateCcw aria-hidden className="size-3.5 shrink-0" />
            <span>清除筛选</span>
          </Button>
        ) : null}
      </div>

      {chips.length > 0 && !mobileExpanded ? (
        <div className="flex flex-wrap items-center gap-1.5 sm:hidden">
          {chips.map((chip) => (
            <span
              key={chip.key}
              className="inline-flex items-center rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground"
            >
              {chip.label}
            </span>
          ))}
        </div>
      ) : null}
    </fieldset>
  );
}
