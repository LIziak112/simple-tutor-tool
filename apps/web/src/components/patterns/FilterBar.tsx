import { cn } from "cn";
import { RotateCcw, Search, SlidersHorizontal, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface ActiveFilterChip {
  readonly key: string;
  readonly label: string;
  readonly onRemove?: (() => void) | undefined;
}

const EMPTY_CHIPS: readonly ActiveFilterChip[] = [];

export interface FilterBarProps {
  readonly ariaLabel?: string | undefined;
  readonly searchId?: string | undefined;
  readonly searchLabel?: string | undefined;
  readonly searchValue?: string | undefined;
  readonly onSearchChange?: ((next: string) => void) | undefined;
  readonly searchPlaceholder?: string | undefined;
  readonly searchMaxLength?: number | undefined;
  readonly activeCount?: number | undefined;
  readonly activeChips?: readonly ActiveFilterChip[] | undefined;
  readonly onClearAll?: (() => void) | undefined;
  readonly clearAllLabel?: string | undefined;
  readonly primarySlot?: ReactNode | undefined;
  readonly trailingSlot?: ReactNode | undefined;
  readonly children?: ReactNode | undefined;
  readonly className?: string | undefined;
}

export function FilterBar({
  ariaLabel = "列表筛选",
  searchId,
  searchLabel = "搜索",
  searchValue,
  onSearchChange,
  searchPlaceholder = "输入关键词搜索…",
  searchMaxLength = 200,
  activeCount,
  activeChips = EMPTY_CHIPS,
  onClearAll,
  clearAllLabel = "清除筛选",
  primarySlot,
  trailingSlot,
  children,
  className,
}: FilterBarProps) {
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const count = activeCount ?? activeChips.length;
  const hasSearch = searchValue !== undefined && onSearchChange !== undefined;

  const searchNode = hasSearch ? (
    <label
      {...(searchId !== undefined ? { htmlFor: searchId } : {})}
      className="flex min-w-0 flex-1 flex-col gap-1.5 text-xs font-medium text-muted-foreground"
    >
      <span className="flex items-center gap-1">
        <Search aria-hidden className="size-3.5 shrink-0" />
        <span>{searchLabel}</span>
      </span>
      <Input
        {...(searchId !== undefined ? { id: searchId } : {})}
        type="search"
        maxLength={searchMaxLength}
        value={searchValue}
        placeholder={searchPlaceholder}
        onChange={(e) => onSearchChange(e.target.value)}
      />
    </label>
  ) : (
    primarySlot
  );

  const collapseSecondaryOnMobile = Boolean(children && searchNode && !mobileExpanded);

  return (
    <fieldset
      aria-label={ariaLabel}
      className={cn(
        "flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-3.5 shadow-[var(--card-shadow)]",
        className,
      )}
    >
      <div className="flex min-w-0 flex-wrap items-end gap-2 md:gap-3">
        {children ? (
          <div
            className={cn(
              "w-full flex-col gap-3 md:order-1 md:w-auto md:flex-row md:flex-wrap md:items-end",
              collapseSecondaryOnMobile ? "hidden md:flex" : "order-2 flex",
            )}
          >
            {children}
          </div>
        ) : null}

        {searchNode ? (
          <div className="order-1 min-w-0 flex-1 md:order-2 md:min-w-[200px]">
            {searchNode}
          </div>
        ) : null}

        {children && searchNode ? (
          <Button
            type="button"
            variant={count > 0 ? "secondary" : "outline"}
            onClick={() => setMobileExpanded((prev) => !prev)}
            aria-expanded={mobileExpanded}
            className="order-1 shrink-0 gap-1.5 md:hidden"
          >
            <SlidersHorizontal aria-hidden className="size-4 shrink-0" />
            <span>筛选</span>
            {count > 0 ? (
              <span className="rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground tabular-nums">
                {count}
              </span>
            ) : null}
          </Button>
        ) : null}

        {trailingSlot ? (
          <div
            className={cn(
              "order-3 md:order-3",
              collapseSecondaryOnMobile ? "hidden md:block" : "block",
            )}
          >
            {trailingSlot}
          </div>
        ) : null}

        {onClearAll ? (
          <Button
            type="button"
            variant="outline"
            onClick={onClearAll}
            className={cn(
              "order-4 gap-1.5 md:order-4",
              collapseSecondaryOnMobile ? "hidden md:inline-flex" : "inline-flex",
            )}
          >
            <RotateCcw aria-hidden className="size-3.5 shrink-0" />
            <span>{clearAllLabel}</span>
          </Button>
        ) : null}
      </div>

      {activeChips.length > 0 && !mobileExpanded ? (
        <div className="flex flex-wrap items-center gap-1.5 md:hidden">
          {activeChips.map((chip) =>
            chip.onRemove ? (
              <button
                key={chip.key}
                type="button"
                onClick={chip.onRemove}
                className="inline-flex min-h-7 items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-xs text-foreground hover:bg-accent"
              >
                <span>{chip.label}</span>
                <X aria-hidden className="size-3 text-muted-foreground" />
              </button>
            ) : (
              <span
                key={chip.key}
                className="inline-flex items-center rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground"
              >
                {chip.label}
              </span>
            ),
          )}
        </div>
      ) : null}
    </fieldset>
  );
}
