import { QueryClientContext } from '@tanstack/react-query';
import {
  ArrowRight,
  Check,
  CircleHelp,
  Flag,
  Info,
  Keyboard,
  MoreHorizontal,
  NotebookPen,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import { Component, type ReactNode, Suspense, useContext, useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ShortcutsCheatSheetDialog } from '@/features/command-palette/ShortcutsCheatSheetDialog';
import {
  MemoQuickCaptureDialog,
  useMemoQuickCaptureScope,
} from '@/features/memos/MemoQuickCapture';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import { AiQueueButton } from '@/features/student-ai/AiQueueButton';
import type { AnswerCardQuestionItem } from './KernelAttemptAnswerCard.js';
import { isEditableKeyboardTarget } from './use-attempt-viewport-guards.js';

const PURE_COARSE_TOUCH_QUERY = '(pointer: coarse) and (hover: none)';

export function useLgViewport(): boolean {
  const [isLg, setIsLg] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia('(min-width: 1024px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(min-width: 1024px)');
    const sync = () => setIsLg(mq.matches);
    sync();
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, []);

  return isLg;
}

function isLikelyHardwareKeyboardEvent(event: KeyboardEvent): boolean {
  if (event.key === 'Unidentified' || event.key === 'Process' || event.key === 'Dead') {
    return false;
  }
  if (typeof event.code === 'string' && event.code.length > 0) {
    return true;
  }
  if (
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.key === 'Escape' ||
    event.key === 'Tab' ||
    event.key.startsWith('Arrow')
  ) {
    return true;
  }
  const targetEl = event.target instanceof Element ? event.target : null;
  return !isEditableKeyboardTarget(targetEl);
}

/**
 * 纯粗指针无悬停触屏设备（`matchMedia('(pointer: coarse) and (hover: none)')`）默认隐藏键盘快捷键菜单项，
 * 一旦观测到实体外接键盘按键事件（如 iPad 妙控键盘 / 蓝牙键盘）则自动恢复显示。
 */
export function useHardwareKeyboardAvailable(): boolean {
  const [pureCoarseTouch, setPureCoarseTouch] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia(PURE_COARSE_TOUCH_QUERY).matches;
  });
  const [hardwareKeyObserved, setHardwareKeyObserved] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia(PURE_COARSE_TOUCH_QUERY);
    const sync = () => setPureCoarseTouch(mq.matches);
    sync();
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, []);

  useEffect(() => {
    if (!pureCoarseTouch || hardwareKeyObserved || typeof window === 'undefined') {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (isLikelyHardwareKeyboardEvent(event)) {
        setHardwareKeyObserved(true);
      }
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [hardwareKeyObserved, pureCoarseTouch]);

  return !pureCoarseTouch || hardwareKeyObserved;
}

/** 仅在存在 QueryClient 上下文时挂载顶栏求助记录按钮，避免裸组件单测报错。 */
class AiQueueSafeBoundary extends Component<
  { readonly children: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    if (this.state.failed) return null;
    return this.props.children;
  }
}

export function OptionalAiQueueButton({
  currentAttemptId,
}: {
  readonly currentAttemptId?: string | undefined;
}) {
  const queryClient = useContext(QueryClientContext);
  const portalRuntime = useOptionalPortalRuntime();
  if (!queryClient || !portalRuntime) return null;
  return (
    <AiQueueSafeBoundary>
      <Suspense fallback={null}>
        <AiQueueButton currentAttemptId={currentAttemptId} />
      </Suspense>
    </AiQueueSafeBoundary>
  );
}

export interface KernelAttemptMoreMenuProps {
  readonly title: string;
  readonly infoSummary: ReactNode;
  readonly isLesson: boolean;
  readonly readOnly: boolean;
  readonly layoutMode: 'single' | 'list';
  readonly onLayoutModeChange?: ((mode: 'single' | 'list') => void) | undefined;
  readonly autoNextOnChoice: boolean;
  readonly onToggleAutoNextOnChoice: (next: boolean) => void;
  readonly keyboardShortcuts: boolean;
  readonly onToggleKeyboardShortcuts: (next: boolean) => void;
  readonly onOpenShortcutsDialog?: (() => void) | undefined;
  readonly onOverlayOpenChange?: ((open: boolean) => void) | undefined;
}

export function KernelAttemptMoreMenu({
  title,
  infoSummary,
  isLesson,
  readOnly,
  layoutMode,
  onLayoutModeChange,
  autoNextOnChoice,
  onToggleAutoNextOnChoice,
  keyboardShortcuts,
  onToggleKeyboardShortcuts,
  onOpenShortcutsDialog,
  onOverlayOpenChange,
}: KernelAttemptMoreMenuProps) {
  const memoScope = useMemoQuickCaptureScope();
  const portalRuntime = useOptionalPortalRuntime();
  const showKeyboardShortcutControls = useHardwareKeyboardAvailable();
  const [menuOpen, setMenuOpen] = useState(false);
  const [localShortcutsOpen, setLocalShortcutsOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [fallbackMemoOpen, setFallbackMemoOpen] = useState(false);

  const anyOpen = menuOpen || localShortcutsOpen || infoOpen || fallbackMemoOpen;
  useEffect(() => {
    onOverlayOpenChange?.(anyOpen);
  }, [anyOpen, onOverlayOpenChange]);

  const hasPracticeTogglesSection = !isLesson && (!readOnly || showKeyboardShortcutControls);

  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="练习更多"
            title="练习更多"
            className="size-11 shrink-0 p-0 text-foreground/85 hover:bg-accent hover:text-foreground"
          >
            <MoreHorizontal aria-hidden className="size-5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56 max-w-[calc(100vw-24px)]">
          {!isLesson && onLayoutModeChange ? (
            <>
              <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">
                做题方式
              </div>
              <DropdownMenuRadioGroup
                value={layoutMode}
                onValueChange={(val) => {
                  if (val === 'single' || val === 'list') {
                    onLayoutModeChange(val);
                  }
                }}
              >
                <DropdownMenuRadioItem value="list">列表模式</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="single">单题模式</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
            </>
          ) : null}

          {hasPracticeTogglesSection ? (
            <>
              {!readOnly ? (
                <DropdownMenuItem
                  role="menuitemcheckbox"
                  aria-checked={autoNextOnChoice}
                  onSelect={() => onToggleAutoNextOnChoice(!autoNextOnChoice)}
                >
                  <Check aria-hidden className={`size-4 ${autoNextOnChoice ? 'opacity-100' : 'opacity-0'}`} />
                  <span>单选自动下一题</span>
                </DropdownMenuItem>
              ) : null}
              {showKeyboardShortcutControls ? (
                <>
                  <DropdownMenuItem
                    role="menuitemcheckbox"
                    aria-checked={keyboardShortcuts}
                    onSelect={() => onToggleKeyboardShortcuts(!keyboardShortcuts)}
                  >
                    <Check aria-hidden className={`size-4 ${keyboardShortcuts ? 'opacity-100' : 'opacity-0'}`} />
                    <span>键盘快捷键</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => {
                      if (onOpenShortcutsDialog) {
                        onOpenShortcutsDialog();
                      } else {
                        setLocalShortcutsOpen(true);
                      }
                    }}
                  >
                    <Keyboard aria-hidden className="size-4" />
                    <span>快捷键</span>
                  </DropdownMenuItem>
                </>
              ) : null}
              <DropdownMenuSeparator />
            </>
          ) : null}

          <DropdownMenuItem
            onSelect={() => {
              if (memoScope) {
                memoScope.openCapture();
              } else {
                setFallbackMemoOpen(true);
              }
            }}
          >
            <NotebookPen aria-hidden className="size-4" />
            <span>随手记</span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setInfoOpen(true)}>
            <Info aria-hidden className="size-4" />
            <span>练习信息</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {!memoScope ? (
        <MemoQuickCaptureDialog
          source={{ anchor: { kind: 'none' } }}
          open={fallbackMemoOpen}
          onOpenChange={setFallbackMemoOpen}
        />
      ) : null}

      {!onOpenShortcutsDialog ? (
        <ShortcutsCheatSheetDialog
          open={localShortcutsOpen}
          onOpenChange={setLocalShortcutsOpen}
          portal={portalRuntime?.portal ?? 'student'}
          view={portalRuntime?.view ?? 'learning'}
          accountKind={portalRuntime?.accountKind ?? 'class'}
          focusCabinMode
        />
      ) : null}

      <Dialog open={infoOpen} onOpenChange={setInfoOpen}>
        <DialogContent className="max-h-[70dvh] max-w-md overflow-y-auto rounded-xl">
          <DialogHeader>
            <DialogTitle className="break-words">{title}</DialogTitle>
            <DialogDescription>练习信息</DialogDescription>
          </DialogHeader>
          <div className="space-y-2 text-sm text-muted-foreground">
            {infoSummary}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function resolveRailTileTone(item: AnswerCardQuestionItem, readOnly: boolean): string {
  const currentRing = item.current
    ? 'ring-2 ring-primary ring-offset-2 ring-offset-background'
    : '';
  if (readOnly) {
    if (item.outcome === 'correct') {
      return `border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success-fg)] ${currentRing}`;
    }
    if (item.outcome === 'incorrect') {
      return `border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)] ${currentRing}`;
    }
    if (item.outcome === 'pending') {
      return `border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)] ${currentRing}`;
    }
  }
  if (item.status === 'submitted' || item.status === 'answered' || item.status === 'correct' || item.status === 'incorrect' || item.status === 'pending') {
    return `border-primary bg-primary text-primary-foreground ${currentRing}`;
  }
  if (item.status === 'partial') {
    return `border-primary bg-primary/10 text-primary ${currentRing}`;
  }
  return `border-border bg-card text-foreground hover:bg-accent/50 ${currentRing}`;
}

export interface KernelDesktopAnswerRailProps {
  readonly items: readonly AnswerCardQuestionItem[];
  readonly readOnly: boolean;
  readonly collapsed: boolean;
  readonly onToggleCollapsed: () => void;
  readonly onSelectQuestion: (nodeId: string) => void;
  readonly onJumpNextUnanswered: () => void;
}

export function KernelDesktopAnswerRail({
  items,
  readOnly,
  collapsed,
  onToggleCollapsed,
  onSelectQuestion,
  onJumpNextUnanswered,
}: KernelDesktopAnswerRailProps) {
  const navId = useId();
  const hasIncomplete = items.some(
    (it) => it.status === 'empty' || it.status === 'partial',
  );

  return (
    <aside
      aria-label="答题定位"
      data-slot="desktop-answer-rail"
      data-collapsed={collapsed ? 'true' : 'false'}
      className="sticky top-20 hidden max-h-[calc(100dvh-9.5rem)] flex-col self-start overflow-hidden lg:flex"
    >
      <div className={collapsed ? '' : 'mb-2.5 shrink-0'}>
        <Button
          type="button"
          variant="outline"
          aria-label={collapsed ? '展开答题卡' : '收起答题卡'}
          title={collapsed ? '展开答题卡' : '收起答题卡'}
          aria-expanded={!collapsed}
          aria-controls={navId}
          onClick={onToggleCollapsed}
          className={`min-h-11 rounded-xl border-border bg-card text-sm font-semibold text-foreground shadow-2xs ${
            collapsed ? 'size-11 justify-center p-0' : 'w-full justify-between px-3.5'
          }`}
        >
          {!collapsed ? <span>答题卡</span> : null}
          {collapsed ? (
            <PanelLeftOpen aria-hidden className="size-4 text-muted-foreground" />
          ) : (
            <PanelLeftClose aria-hidden className="size-4 text-muted-foreground" />
          )}
        </Button>
      </div>

      <nav
        id={navId}
        aria-label="答题卡"
        hidden={collapsed}
        className={collapsed ? 'hidden' : 'flex min-h-0 flex-1 flex-col overflow-hidden'}
      >
        {!readOnly ? (
          <Button
            type="button"
            variant="outline"
            disabled={!hasIncomplete}
            onClick={onJumpNextUnanswered}
            className="mb-3 min-h-11 w-full shrink-0 justify-between rounded-xl border-border bg-card px-3.5 text-sm font-medium text-foreground shadow-2xs"
          >
            <span>
              {hasIncomplete
                ? '下一道未答'
                : items.length === 0
                  ? '暂无题目'
                  : '全部已填写'}
            </span>
            {hasIncomplete ? (
              <ArrowRight aria-hidden className="size-4" />
            ) : (
              <Check aria-hidden className="size-4" />
            )}
          </Button>
        ) : null}

        <div className="mb-2.5 flex shrink-0 flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {readOnly ? (
            <>
              <span>✓ 答对</span>
              <span>✕ 答错</span>
              <span>◷ 待批</span>
            </>
          ) : (
            <>
              <span>○ 未填写</span>
              <span>◐ 部分填写</span>
              <span>● 已填写</span>
            </>
          )}
        </div>

        <ol className="grid min-h-0 grid-cols-[repeat(3,44px)] justify-start gap-2 overflow-y-auto overscroll-contain p-1">
          {items.map((item) => {
            const tags = [item.statusLabel];
            if (item.flagged) tags.push('待检查');
            if (item.unsure) tags.push('标过不会');
            return (
              <li key={item.nodeId}>
                <button
                  type="button"
                  aria-label={`第 ${item.index + 1} 题，${tags.join('，')}`}
                  aria-current={item.current ? 'location' : undefined}
                  onClick={() => onSelectQuestion(item.nodeId)}
                  className={`relative flex size-11 items-center justify-center rounded-xl border text-sm font-medium tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 ${resolveRailTileTone(item, readOnly)}`}
                >
                  <span>{item.index + 1}</span>
                  {!readOnly && item.status === 'partial' ? (
                    <span
                      aria-hidden="true"
                      className="absolute bottom-1 h-0.5 w-3 bg-current"
                    />
                  ) : null}
                  {item.flagged ? (
                    <Flag
                      aria-hidden="true"
                      className="absolute top-0.5 right-0.5 size-2.5"
                    />
                  ) : null}
                  {item.unsure ? (
                    <CircleHelp
                      aria-hidden="true"
                      className="absolute right-0.5 bottom-0.5 size-2.5 text-amber-600 dark:text-amber-400"
                    />
                  ) : null}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>
    </aside>
  );
}
