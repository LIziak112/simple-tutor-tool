import { cn } from "cn";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";

export interface PaginationBarProps {
  readonly ariaLabel?: string | undefined;
  readonly page: number;
  readonly totalPages?: number | undefined;
  readonly pageCount?: number | undefined;
  readonly totalItems?: number | undefined;
  readonly itemUnit?: string | undefined;
  readonly summaryText?: ReactNode | undefined;
  readonly onPageChange: (nextPage: number) => void;
  readonly disabled?: boolean | undefined;
  readonly hideWhenSinglePage?: boolean | undefined;
  readonly className?: string | undefined;
}

export function PaginationBar({
  ariaLabel = "列表分页",
  page,
  totalPages,
  pageCount,
  totalItems,
  itemUnit = "条",
  summaryText,
  onPageChange,
  disabled = false,
  hideWhenSinglePage = false,
  className,
}: PaginationBarProps) {
  const safePages = Math.max(1, totalPages ?? pageCount ?? 1);
  if (hideWhenSinglePage && safePages <= 1) return null;

  return (
    <nav
      aria-label={ariaLabel}
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 pt-1",
        className,
      )}
    >
      <Button
        type="button"
        variant="outline"
        disabled={disabled || page <= 1}
        onClick={() => onPageChange(page - 1)}
        className="gap-1"
      >
        <ChevronLeft aria-hidden className="size-4 shrink-0" />
        <span>上一页</span>
      </Button>

      <span className="text-xs sm:text-sm text-muted-foreground tabular-nums">
        {summaryText ?? (
          <>
            {totalItems !== undefined ? `共 ${totalItems} ${itemUnit} · ` : ""}
            第 {page} / {safePages} 页
          </>
        )}
      </span>

      <Button
        type="button"
        variant="outline"
        disabled={disabled || page >= safePages}
        onClick={() => onPageChange(page + 1)}
        className="gap-1"
      >
        <span>下一页</span>
        <ChevronRight aria-hidden className="size-4 shrink-0" />
      </Button>
    </nav>
  );
}
