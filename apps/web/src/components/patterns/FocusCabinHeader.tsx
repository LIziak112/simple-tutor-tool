import { cn } from "cn";
import { ArrowLeft, LayoutGrid } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";

export type FocusCabinSaveTone =
  | "saved"
  | "saving"
  | "offline"
  | "error"
  | "readonly";

export interface FocusCabinSaveIndicator {
  readonly tone: FocusCabinSaveTone;
  readonly label: string;
}

export interface FocusCabinHeaderProps {
  readonly title: string;
  readonly subtitle?: ReactNode | undefined;
  readonly badge?: ReactNode | undefined;
  readonly backHref?: string | undefined;
  readonly backLabel?: string | undefined;
  readonly backAriaLabel?: string | undefined;
  readonly compactBackIconOnly?: boolean | undefined;
  readonly onBack?: (() => void) | undefined;
  readonly centerSlot?: ReactNode | undefined;
  readonly saveStatus?: FocusCabinSaveIndicator | undefined;
  readonly timerSlot?: ReactNode | undefined;
  readonly layoutMode?: "single" | "list" | undefined;
  readonly onLayoutModeChange?: ((mode: "single" | "list") => void) | undefined;
  readonly onOpenAnswerCard?: (() => void) | undefined;
  readonly answerCardOpen?: boolean | undefined;
  readonly answerCardBadgeCount?: number | undefined;
  readonly actionsSlot?: ReactNode | undefined;
  readonly subbarSlot?: ReactNode | undefined;
  readonly headerRef?: Ref<HTMLElement> | undefined;
  readonly readingHidden?: boolean | undefined;
  readonly sticky?: boolean | undefined;
  readonly className?: string | undefined;
  readonly innerClassName?: string | undefined;
  readonly children?: ReactNode | undefined;
}

const SAVE_DOT_CLASS: Record<FocusCabinSaveTone, string> = {
  saved: "bg-[var(--status-success-fg)]",
  saving: "bg-[var(--status-info-fg)] animate-pulse",
  offline: "bg-[var(--status-warning-fg)]",
  error: "bg-[var(--status-danger-fg)]",
  readonly: "bg-muted-foreground/70",
};

const SAVE_TEXT_CLASS: Record<FocusCabinSaveTone, string> = {
  saved: "text-muted-foreground",
  saving: "text-foreground",
  offline: "text-[var(--status-warning-fg)] font-medium",
  error: "text-[var(--status-danger-fg)] font-medium",
  readonly: "text-muted-foreground",
};

const LAYOUT_SEGMENTS = [
  ["single", "单题"],
  ["list", "列表"],
] as const;

/**
 * 专注作答与讲练舱顶部导航壳层（v11 零干扰 52px 紧凑顶栏，纯不透明卡片底色，零 backdrop-filter / transform / contain）。
 */
export function FocusCabinHeader({
  title,
  subtitle,
  badge,
  backHref,
  backLabel = "返回",
  backAriaLabel,
  compactBackIconOnly = false,
  onBack,
  centerSlot,
  saveStatus,
  timerSlot,
  layoutMode,
  onLayoutModeChange,
  onOpenAnswerCard,
  answerCardOpen,
  answerCardBadgeCount,
  actionsSlot,
  subbarSlot,
  headerRef,
  readingHidden,
  sticky = true,
  className,
  innerClassName,
  children,
}: FocusCabinHeaderProps) {
  const resolvedBackAria = backAriaLabel ?? backLabel;
  const backButtonClass = cn(
    "shrink-0 bg-card text-xs font-medium text-muted-foreground hover:text-foreground",
    compactBackIconOnly
      ? "size-9 max-md:size-11 pointer-coarse:size-11"
      : "h-8 max-md:min-h-11 pointer-coarse:min-h-11 px-2.5 gap-1",
  );

  const backControl = backHref ? (
    <Button
      asChild
      variant="outline"
      size={compactBackIconOnly ? "icon" : "sm"}
      className={backButtonClass}
    >
      <Link to={backHref} aria-label={resolvedBackAria} title={resolvedBackAria}>
        <ArrowLeft aria-hidden className="size-3.5" />
        {!compactBackIconOnly ? <span>{backLabel}</span> : null}
      </Link>
    </Button>
  ) : onBack ? (
    <Button
      type="button"
      variant="outline"
      size={compactBackIconOnly ? "icon" : "sm"}
      aria-label={resolvedBackAria}
      title={resolvedBackAria}
      onClick={onBack}
      className={backButtonClass}
    >
      <ArrowLeft aria-hidden className="size-3.5" />
      {!compactBackIconOnly ? <span>{backLabel}</span> : null}
    </Button>
  ) : null;

  const hasRightControls = Boolean(
    timerSlot ||
      saveStatus ||
      (layoutMode && onLayoutModeChange) ||
      onOpenAnswerCard ||
      actionsSlot,
  );

  return (
    <header
      ref={headerRef}
      data-slot="focus-cabin-header"
      {...(readingHidden !== undefined
        ? { "data-reading-hidden": readingHidden }
        : {})}
      className={cn(
        "z-20 border-b border-[var(--border-hairline)] bg-card text-card-foreground shadow-[0_1px_2px_rgba(0,0,0,0.025)]",
        sticky && "sticky top-0",
        readingHidden !== undefined && "reading-toolbar",
        className,
      )}
    >
      <div
        className={cn(
          "mx-auto flex min-h-13 w-full max-w-[1360px] flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-1.5 sm:px-6",
          innerClassName,
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {backControl}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <h1 className="truncate text-sm font-semibold tracking-tight text-foreground sm:text-[15px]">
                {title}
              </h1>
              {badge ? <span className="shrink-0">{badge}</span> : null}
            </div>
            {subtitle ? (
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
                {subtitle}
              </div>
            ) : null}
          </div>
        </div>

        {centerSlot ? (
          <div className="order-3 flex w-full min-w-0 items-center justify-start border-t border-[var(--border-hairline)] pt-1.5 lg:order-2 lg:w-auto lg:max-w-[48%] lg:justify-center lg:border-t-0 lg:pt-0">
            {centerSlot}
          </div>
        ) : null}

        {hasRightControls ? (
          <div className="order-2 flex shrink-0 flex-wrap items-center gap-2 lg:order-3">
            {timerSlot}
            {saveStatus ? (
              <span
                role="status"
                aria-live="polite"
                className={cn(
                  "hidden items-center gap-1.5 rounded-md px-2 py-1 text-xs tabular-nums sm:inline-flex",
                  SAVE_TEXT_CLASS[saveStatus.tone],
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn("size-1.5 rounded-full", SAVE_DOT_CLASS[saveStatus.tone])}
                />
                <span>{saveStatus.label}</span>
              </span>
            ) : null}
            {layoutMode && onLayoutModeChange ? (
              <div
                role="group"
                aria-label="做题布局"
                className="inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] p-0.5 text-xs"
              >
                {LAYOUT_SEGMENTS.map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={layoutMode === mode}
                    onClick={() => onLayoutModeChange(mode)}
                    className={cn(
                      "h-7 max-md:min-h-11 pointer-coarse:min-h-11 rounded-md px-2.5 font-medium transition-colors",
                      layoutMode === mode
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : null}
            {onOpenAnswerCard ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label="打开答题卡"
                aria-expanded={answerCardOpen}
                onClick={onOpenAnswerCard}
                className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 gap-1.5 bg-card px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
              >
                <LayoutGrid aria-hidden className="size-3.5" />
                <span className="hidden sm:inline">答题卡</span>
                {answerCardBadgeCount !== undefined && answerCardBadgeCount > 0 ? (
                  <span className="rounded bg-[var(--surface-subtle)] px-1 py-0.5 text-[10px] font-semibold text-foreground tabular-nums">
                    {answerCardBadgeCount}
                  </span>
                ) : null}
              </Button>
            ) : null}
            {actionsSlot}
          </div>
        ) : null}
      </div>

      {subbarSlot ? (
        <div className="border-t border-[var(--border-hairline)] bg-[var(--surface-subtle)]/55">
          <div className="mx-auto flex w-full max-w-[1360px] flex-wrap items-center justify-between gap-2 px-3 py-1.5 sm:px-6">
            {subbarSlot}
          </div>
        </div>
      ) : null}

      {children}
    </header>
  );
}
