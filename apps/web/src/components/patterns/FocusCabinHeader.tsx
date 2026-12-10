import { cn } from "cn";
import { ArrowLeft, ListChecks } from "lucide-react";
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
  readonly leadingActionsSlot?: ReactNode | undefined;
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

const SAVE_DOT_CLASS: Partial<Record<FocusCabinSaveTone, string>> = {
  saving: "bg-[var(--status-info-fg)] animate-pulse",
  offline: "bg-[var(--status-warning-fg)]",
  error: "bg-[var(--status-danger-fg)]",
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
 * 专注作答与讲练舱顶部极简导航栏（对齐 V2 AttemptHeader，纯不透明 bg-card，零 backdrop-filter / transform / contain）。
 */
export function FocusCabinHeader({
  title,
  subtitle,
  badge,
  backHref,
  backLabel = "返回",
  backAriaLabel,
  compactBackIconOnly: _compactBackIconOnly = true,
  onBack,
  centerSlot,
  leadingActionsSlot,
  saveStatus,
  timerSlot,
  layoutMode,
  onLayoutModeChange,
  onOpenAnswerCard,
  answerCardOpen,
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
  const backButtonClass =
    "size-11 max-md:size-11 max-md:min-h-11 pointer-coarse:size-11 pointer-coarse:min-h-11 shrink-0 p-0 text-foreground/85 hover:bg-accent hover:text-foreground";

  const backControl = backHref ? (
    <Button
      asChild
      variant="ghost"
      size="icon"
      className={backButtonClass}
    >
      <Link to={backHref} aria-label={resolvedBackAria} title={resolvedBackAria}>
        <ArrowLeft aria-hidden className="size-5" />
      </Link>
    </Button>
  ) : onBack ? (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={resolvedBackAria}
      title={resolvedBackAria}
      onClick={onBack}
      className={backButtonClass}
    >
      <ArrowLeft aria-hidden className="size-5" />
    </Button>
  ) : null;

  const hasRightControls = Boolean(
    leadingActionsSlot ||
      timerSlot ||
      saveStatus ||
      (layoutMode && onLayoutModeChange) ||
      onOpenAnswerCard ||
      actionsSlot,
  );

  const dotClass = saveStatus ? SAVE_DOT_CLASS[saveStatus.tone] : undefined;

  return (
    <header
      ref={headerRef}
      data-slot="focus-cabin-header"
      {...(readingHidden !== undefined
        ? { "data-reading-hidden": readingHidden }
        : {})}
      className={cn(
        "z-20 border-b border-[var(--border-hairline)] bg-card text-card-foreground",
        sticky && "sticky top-0",
        readingHidden !== undefined && "reading-toolbar",
        className,
      )}
    >
      <div
        className={cn(
          "mx-auto flex min-h-14 w-full max-w-[1120px] items-center justify-between gap-x-2 px-3 py-1.5 sm:min-h-16 sm:px-6 sm:py-2",
          innerClassName,
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {backControl}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <h1 className="truncate text-base leading-[1.45] font-semibold tracking-tight text-foreground sm:text-lg">
                {title}
              </h1>
              {badge ? <span className="shrink-0">{badge}</span> : null}
            </div>
            {subtitle ? (
              <div className="mt-0.5 hidden flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums sm:flex">
                {subtitle}
              </div>
            ) : null}
          </div>
        </div>

        {centerSlot ? (
          <div className="hidden min-w-0 items-center justify-center lg:flex lg:max-w-[44%]">
            {centerSlot}
          </div>
        ) : null}

        {hasRightControls ? (
          <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
            {leadingActionsSlot}
            {timerSlot}
            {saveStatus ? (
              <span
                role="status"
                aria-live="polite"
                className={cn(
                  "hidden items-center gap-1.5 px-1.5 py-1 text-xs tabular-nums sm:inline-flex",
                  SAVE_TEXT_CLASS[saveStatus.tone],
                )}
              >
                {dotClass ? (
                  <span
                    aria-hidden="true"
                    className={cn("size-1.5 rounded-full", dotClass)}
                  />
                ) : null}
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
                variant="ghost"
                size="icon"
                aria-label="打开答题卡"
                title="答题卡"
                aria-expanded={answerCardOpen}
                onClick={onOpenAnswerCard}
                className="hidden size-11 shrink-0 p-0 text-foreground/80 hover:bg-accent hover:text-foreground sm:inline-flex"
              >
                <ListChecks aria-hidden className="size-4.5" />
              </Button>
            ) : null}
            {actionsSlot}
          </div>
        ) : null}
      </div>

      {subbarSlot ? (
        <div className="border-t border-[var(--border-hairline)] bg-[var(--surface-subtle)]/55">
          <div className="mx-auto flex w-full max-w-[1120px] flex-wrap items-center justify-between gap-2 px-3 py-1.5 sm:px-6">
            {subbarSlot}
          </div>
        </div>
      ) : null}

      {children}
    </header>
  );
}
