import { NotebookPen, Sparkles } from "lucide-react";
import { type RefObject, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { UI_COPY } from "@/lib/copy";

export interface SelectionQuotePayload {
  readonly selectedText: string;
  readonly questionId?: string | undefined;
  readonly anchorId?: string | undefined;
}

export interface SelectionTutorPopoverProps {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly enabled?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly allowAskTutor?: boolean | undefined;
  readonly onAskTutor?: ((payload: SelectionQuotePayload) => void) | undefined;
  readonly onQuoteMemo?: ((payload: SelectionQuotePayload) => void) | undefined;
}

interface BarPosition {
  readonly top: number;
  readonly left: number;
  readonly payload: SelectionQuotePayload;
}

const IGNORED_SELECTION_SELECTOR =
  'input, textarea, select, button, [contenteditable]:not([contenteditable="false"]), canvas, math-field, [data-ink-surface], [data-slot="ink-pad-canvas"], [data-ink-active="true"], [data-ink-visible="true"], [data-annotation-drawing="true"], [data-drawing="true"]';

function isIgnoredTarget(node: Node | null): boolean {
  const el = node instanceof HTMLElement ? node : node?.parentElement ?? null;
  if (!el || el.isContentEditable) return true;
  return Boolean(el.closest(IGNORED_SELECTION_SELECTOR));
}

/**
 * 题面/讲义划词浮动胶囊条（L2 无业务依赖层）：
 * - 背景采用主题感知 `--inverse-float` 令牌（暖纸模式呈深焙棕 `#261F19`，深夜模式呈抬升深灰 `#23262D`）；
 * - 严格隔离 `<canvas>`、`[data-ink-surface]`、输入控件、富文本编辑区与考试盲测封锁态。
 */
export function SelectionTutorPopover({
  containerRef,
  enabled = true,
  disabled = false,
  allowAskTutor = true,
  onAskTutor,
  onQuoteMemo,
}: SelectionTutorPopoverProps) {
  const [bar, setBar] = useState<BarPosition | null>(null);
  const canAsk = allowAskTutor && Boolean(onAskTutor);
  const hasAnyAction = canAsk || Boolean(onQuoteMemo);

  useEffect(() => {
    if (disabled || !enabled || !hasAnyAction) {
      setBar(null);
      return;
    }

    let timerId: number | null = null;

    const evaluateSelection = () => {
      const container = containerRef.current;
      const sel = window.getSelection();
      if (
        !container ||
        !sel ||
        sel.isCollapsed ||
        sel.rangeCount === 0 ||
        container.querySelector(
          '[data-drawing="true"], [data-ink-active="true"], [data-annotation-drawing="true"]',
        ) !== null
      ) {
        setBar(null);
        return;
      }
      const anchorNode = sel.anchorNode;
      const focusNode = sel.focusNode;
      if (
        !anchorNode ||
        !focusNode ||
        !container.contains(anchorNode) ||
        !container.contains(focusNode) ||
        isIgnoredTarget(anchorNode) ||
        isIgnoredTarget(focusNode)
      ) {
        setBar(null);
        return;
      }
      const raw = sel.toString().replace(/\s+/g, " ").trim();
      if (raw.length < 2) {
        setBar(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setBar(null);
        return;
      }
      const anchorEl =
        anchorNode instanceof HTMLElement
          ? anchorNode
          : anchorNode.parentElement;
      const questionCardEl = anchorEl?.closest<HTMLElement>(
        "[data-question-id],[data-review-question]",
      );
      const questionId =
        questionCardEl?.dataset.questionId ??
        questionCardEl?.dataset.reviewQuestion;
      const anchorId =
        anchorEl?.closest<HTMLElement>("[data-anchor-id]")?.dataset.anchorId;

      const clampedLeft = Math.max(
        16,
        Math.min(window.innerWidth - 200, rect.left + rect.width / 2 - 90),
      );
      const top = rect.top > 56 ? rect.top - 44 : rect.bottom + 8;

      setBar({
        top,
        left: clampedLeft,
        payload: {
          selectedText: raw.slice(0, 500),
          ...(questionId !== undefined ? { questionId } : {}),
          ...(anchorId !== undefined ? { anchorId } : {}),
        },
      });
    };

    const handlePointerUp = () => {
      if (timerId !== null) window.clearTimeout(timerId);
      timerId = window.setTimeout(() => {
        timerId = null;
        evaluateSelection();
      }, 20);
    };

    const handleDismiss = () => setBar(null);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setBar(null);
    };

    document.addEventListener("pointerup", handlePointerUp);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleDismiss, {
      capture: true,
      passive: true,
    });
    return () => {
      if (timerId !== null) window.clearTimeout(timerId);
      document.removeEventListener("pointerup", handlePointerUp);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleDismiss, true);
    };
  }, [containerRef, disabled, enabled, hasAnyAction]);

  if (!bar || !hasAnyAction || typeof document === "undefined") return null;

  const consumeAndRun = (fn: (payload: SelectionQuotePayload) => void) => {
    const snap = bar.payload;
    setBar(null);
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // ignore
    }
    fn(snap);
  };

  return createPortal(
    <div
      role="toolbar"
      aria-label={UI_COPY.selectionTutor.toolbarLabel}
      style={{ top: `${bar.top}px`, left: `${bar.left}px` }}
      className="fixed z-50 inline-flex items-center gap-1 rounded-[10px] border border-[var(--inverse-float-border)] bg-[var(--inverse-float)] p-1 text-xs font-medium text-[var(--inverse-float-fg)] shadow-[var(--overlay-shadow)]"
    >
      {canAsk && onAskTutor ? (
        <button
          type="button"
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => consumeAndRun(onAskTutor)}
          className="inline-flex min-h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg px-3 text-xs font-medium text-[var(--inverse-float-fg)] hover:bg-white/12 focus-visible:outline-2 focus-visible:outline-amber-300"
        >
          <Sparkles aria-hidden className="size-3.5 text-amber-300" />
          <span>{UI_COPY.selectionTutor.askAi}</span>
        </button>
      ) : null}

      {canAsk && onQuoteMemo ? (
        <span aria-hidden className="h-4 w-px bg-[var(--inverse-float-border)]" />
      ) : null}

      {onQuoteMemo ? (
        <button
          type="button"
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => consumeAndRun(onQuoteMemo)}
          className="inline-flex min-h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg px-3 text-xs text-[var(--inverse-float-muted)] hover:bg-white/12 hover:text-[var(--inverse-float-fg)] focus-visible:outline-2 focus-visible:outline-white"
        >
          <NotebookPen aria-hidden className="size-3.5" />
          <span>{UI_COPY.selectionTutor.quoteMemo}</span>
        </button>
      ) : null}
    </div>,
    document.body,
  );
}
