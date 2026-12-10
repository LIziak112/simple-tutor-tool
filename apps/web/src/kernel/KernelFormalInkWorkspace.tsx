import type { KernelInkDoc, NoteBackground } from '@tutor/contract';
import { Check, ChevronDown, ChevronUp, Maximize2, Minimize2, Plus } from 'lucide-react';
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import type { InkPenColor, InkPenSize } from '@/features/ink/engine/ink-engine';
import { INK_PEN_COLORS, INK_PEN_SIZES } from '@/features/ink/engine/types';
import { SessionPrefToggleButton } from '@/features/ink/InkPad';
import { useInkProfileSelection } from '@/features/ink/ink-profile-store';
import { NoteToolbar } from '@/features/ink/NoteToolbar';
import { MAX_PAPER_HEIGHT_LOGICAL } from '@/features/ink/PaperEditor';
import { PaperPresentation } from '@/features/ink/PaperPresentation';
import { KernelInkPad, type KernelInkPadController } from './KernelInkPad.js';

const DEFAULT_FORMAL_PAPER_HEIGHT_LOGICAL = 640;
const FORMAL_GROW_TRIGGER_LOGICAL = 120;
const FORMAL_GROW_STEP_LOGICAL = 400;
const FORMAL_HEIGHT_KEY_PREFIX = 'ownclass:formal-ink-height:v1:';
const FORMAL_BG_KEY = 'ownclass:formal-ink-bg:v1';

const PAPER_BG_OPTIONS: ReadonlyArray<{
  readonly value: NoteBackground;
  readonly label: string;
}> = [
  { value: 'grid', label: '方格' },
  { value: 'line', label: '横线' },
  { value: 'white', label: '白纸' },
];

function inferLogicalHeightFromStrokes(doc: KernelInkDoc | undefined): number {
  let maxY = 0;
  for (const stroke of doc?.strokes ?? []) {
    if (stroke.deleted) continue;
    for (const pt of stroke.points) {
      if (pt.y > maxY) maxY = pt.y;
    }
  }
  if (maxY <= DEFAULT_FORMAL_PAPER_HEIGHT_LOGICAL - FORMAL_GROW_TRIGGER_LOGICAL) {
    return DEFAULT_FORMAL_PAPER_HEIGHT_LOGICAL;
  }
  return Math.min(
    MAX_PAPER_HEIGHT_LOGICAL,
    Math.max(
      DEFAULT_FORMAL_PAPER_HEIGHT_LOGICAL + FORMAL_GROW_STEP_LOGICAL,
      Math.ceil(maxY + FORMAL_GROW_STEP_LOGICAL),
    ),
  );
}

function computeKernelInkAutoGrowHeight(doc: KernelInkDoc, currentHeight: number): number {
  if (currentHeight >= MAX_PAPER_HEIGHT_LOGICAL) return MAX_PAPER_HEIGHT_LOGICAL;
  const lastActive = [...doc.strokes].reverse().find((s) => !s.deleted && s.points.length > 0);
  if (!lastActive) return currentHeight;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const pt of lastActive.points) {
    if (pt.y > maxY) maxY = pt.y;
  }
  if (!Number.isFinite(maxY) || maxY < currentHeight - FORMAL_GROW_TRIGGER_LOGICAL) {
    return currentHeight;
  }
  return Math.min(
    MAX_PAPER_HEIGHT_LOGICAL,
    Math.max(currentHeight + FORMAL_GROW_STEP_LOGICAL, Math.ceil(maxY + FORMAL_GROW_STEP_LOGICAL)),
  );
}

function readStoredPaperHeight(draftKey: string, doc: KernelInkDoc | undefined): number {
  const inferred = inferLogicalHeightFromStrokes(doc);
  if (typeof window === 'undefined') return inferred;
  try {
    const raw = window.localStorage.getItem(`${FORMAL_HEIGHT_KEY_PREFIX}${draftKey}`);
    const parsed = raw ? Number(raw) : Number.NaN;
    if (Number.isFinite(parsed) && parsed >= 200) {
      return Math.min(MAX_PAPER_HEIGHT_LOGICAL, Math.max(inferred, Math.round(parsed)));
    }
  } catch {
    // Storage restricted in private mode
  }
  return inferred;
}

function readStoredBackground(): NoteBackground {
  if (typeof window === 'undefined') return 'grid';
  try {
    const raw = window.localStorage.getItem(FORMAL_BG_KEY);
    if (raw === 'grid' || raw === 'line' || raw === 'white') return raw;
  } catch {
    // Ignore storage read restrictions
  }
  return 'grid';
}

export interface KernelFormalInkWorkspaceProps {
  readonly draftKey: string;
  readonly inputEnabled: boolean;
  readonly initial?: KernelInkDoc | undefined;
  readonly onInkChange?: ((doc: KernelInkDoc) => void) | undefined;
  readonly stemPreview?: ReactNode | undefined;
  readonly expanded?: boolean | undefined;
  readonly defaultExpanded?: boolean | undefined;
  readonly onExpandedChange?: ((expanded: boolean) => void) | undefined;
  readonly label?: string | undefined;
}

/**
 * 正式手写答题区工作台：
 * - 底层由 `@ownclass/ink-kit` (`KernelInkPad` + `deferEraseUntilPointerUp: true`) 驱动；
 * - 顶栏与 V2 保持一致挂载精简 `<NoteToolbar compact>`，纸纹切换、加一页、全屏与清空确认收纳至更多菜单。
 */
export function KernelFormalInkWorkspace({
  draftKey,
  inputEnabled,
  initial,
  onInkChange,
  stemPreview,
  expanded: controlledExpanded,
  defaultExpanded = true,
  onExpandedChange,
  label = '正式手写答题纸',
}: KernelFormalInkWorkspaceProps) {
  const profile = useInkProfileSelection();
  const controllerRef = useRef<KernelInkPadController | null>(null);
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(defaultExpanded);
  const isExpanded = controlledExpanded ?? uncontrolledExpanded;
  const [fullscreen, setFullscreen] = useState(false);
  const [background, setBackground] = useState<NoteBackground>(readStoredBackground);
  const [tool, setTool] = useState<'pen' | 'eraser'>('pen');
  const [color, setColor] = useState<InkPenColor>(profile.config.color);
  const [size, setSize] = useState<InkPenSize>(profile.config.size);
  const [history, setHistory] = useState({ canUndo: false, canRedo: false });
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [paperHeightLogical, setPaperHeightLogical] = useState<number>(() =>
    readStoredPaperHeight(draftKey, initial),
  );
  const latestKernelDocRef = useRef<KernelInkDoc>(
    initial ?? { engine: 'ink-kit', logicalWidth: 1000, strokes: [] },
  );

  useEffect(() => {
    setColor(profile.config.color);
    setSize(profile.config.size);
  }, [profile.config]);

  useEffect(() => {
    setPaperHeightLogical(readStoredPaperHeight(draftKey, initial));
  }, [draftKey]);

  useEffect(() => {
    if (!initial) return;
    latestKernelDocRef.current = initial;
    const inferred = inferLogicalHeightFromStrokes(initial);
    setPaperHeightLogical((cur) => Math.max(cur, inferred));
  }, [initial]);

  useLayoutEffect(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    if (tool === 'eraser') {
      ctrl.setToolbar({ activeTool: 'eraser', eraserRadiusPx: 14 });
    } else {
      ctrl.setToolbar({
        activeTool: 'pen',
        color: INK_PEN_COLORS[color],
        width: INK_PEN_SIZES[size],
      });
    }
  }, [color, size, tool]);

  const activeStrokeCount = (initial ?? latestKernelDocRef.current).strokes.filter(
    (s) => !s.deleted && s.points.length > 0,
  ).length;
  const effectiveEnabled = inputEnabled && isExpanded;

  useEffect(() => {
    if (!effectiveEnabled) setConfirmClearOpen(false);
  }, [effectiveEnabled]);

  const toggleExpanded = () => {
    const next = !isExpanded;
    if (controlledExpanded === undefined) setUncontrolledExpanded(next);
    onExpandedChange?.(next);
  };

  const persistHeight = (nextHeight: number, emitChange = true) => {
    const clamped = Math.min(MAX_PAPER_HEIGHT_LOGICAL, Math.max(200, Math.round(nextHeight)));
    setPaperHeightLogical(clamped);
    try {
      window.localStorage.setItem(`${FORMAL_HEIGHT_KEY_PREFIX}${draftKey}`, String(clamped));
    } catch {
      // Ignore storage quota errors
    }
    if (
      emitChange &&
      latestKernelDocRef.current.strokes.some((s) => !s.deleted && s.points.length > 0)
    ) {
      onInkChange?.({ ...latestKernelDocRef.current });
    }
  };

  const changeBackground = (nextBg: NoteBackground) => {
    setBackground(nextBg);
    try {
      window.localStorage.setItem(FORMAL_BG_KEY, nextBg);
    } catch {
      // Ignore storage quota errors
    }
  };

  return (
    <section
      aria-label="正式手写答题区"
      data-formal-ink-workspace={draftKey}
      data-expanded={isExpanded ? 'true' : 'false'}
      className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-foreground">手写答题区</span>
          {activeStrokeCount > 0 ? (
            <span className="rounded-md bg-card px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
              {activeStrokeCount} 笔
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            className="size-11 p-0"
            title="全屏作答"
            aria-label="全屏作答"
            disabled={!effectiveEnabled}
            onClick={() => setFullscreen(true)}
          >
            <Maximize2 aria-hidden className="size-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            aria-expanded={isExpanded}
            onClick={toggleExpanded}
            className="h-11 gap-1 px-2.5 text-xs font-medium"
          >
            {isExpanded ? (
              <>
                <ChevronUp aria-hidden className="size-4" />
                <span>收起</span>
              </>
            ) : (
              <>
                <ChevronDown aria-hidden className="size-4" />
                <span>展开</span>
              </>
            )}
          </Button>
        </div>
      </div>

      <div data-tool-surface="ownclass.ink" hidden={!isExpanded}>
        <PaperPresentation
          fullscreen={fullscreen}
          label={label}
          heading="正式手写作答"
          contextLabel="题干对照（点击折叠或展开）"
          context={stemPreview}
          onClose={() => setFullscreen(false)}
        >
          <div
            data-slot="paper-editor"
            data-paper-height-logical={paperHeightLogical}
            className="flex min-w-0 flex-col gap-2"
          >
            <div inert={!effectiveEnabled}>
              <NoteToolbar
                compact
                label={label}
                tool={tool}
                onToolChange={setTool}
                color={color}
                onColorChange={setColor}
                size={size}
                onSizeChange={setSize}
                canUndo={history.canUndo}
                canRedo={history.canRedo}
                onUndo={() => controllerRef.current?.undo()}
                onRedo={() => controllerRef.current?.redo()}
                onClearRequest={() => setConfirmClearOpen(true)}
                clearLabel="清空作答纸"
                disabled={!effectiveEnabled}
                fingerToggle={
                  <SessionPrefToggleButton
                    disabled={!effectiveEnabled}
                    iconOnly
                    className="size-11 shrink-0 p-0"
                  />
                }
                menuExtras={
                  <>
                    {PAPER_BG_OPTIONS.map((item) => (
                      <DropdownMenuItem
                        key={item.value}
                        role="menuitemradio"
                        aria-checked={background === item.value}
                        onSelect={() => changeBackground(item.value)}
                      >
                        <Check
                          aria-hidden
                          className={background === item.value ? 'visible' : 'invisible'}
                        />
                        纸纹：{item.label}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      disabled={paperHeightLogical >= MAX_PAPER_HEIGHT_LOGICAL}
                      onSelect={() => persistHeight(paperHeightLogical + FORMAL_GROW_STEP_LOGICAL)}
                    >
                      <Plus aria-hidden />
                      加一页
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setFullscreen((cur) => !cur)}>
                      {fullscreen ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
                      {fullscreen ? '退出全屏' : '全屏书写'}
                    </DropdownMenuItem>
                  </>
                }
              />
            </div>

            <KernelInkPad
              showToolbar={false}
              canvasAriaLabel={label}
              inputEnabled={effectiveEnabled}
              initial={initial}
              logicalHeight={paperHeightLogical}
              paperBackground={background}
              autoAspectHeight
              controllerRef={controllerRef}
              onHistoryChange={setHistory}
              onDocChange={(doc) => {
                latestKernelDocRef.current = doc;
                const grown = computeKernelInkAutoGrowHeight(doc, paperHeightLogical);
                if (grown > paperHeightLogical) {
                  persistHeight(grown, false);
                }
                onInkChange?.(doc);
              }}
            />
          </div>
        </PaperPresentation>
      </div>

      <Dialog open={confirmClearOpen} onOpenChange={setConfirmClearOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>清空作答纸？</DialogTitle>
            <DialogDescription>
              将清除本题手写笔迹，清空后可用「撤销」恢复。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="h-11"
              onClick={() => setConfirmClearOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="h-11"
              onClick={() => {
                setConfirmClearOpen(false);
                controllerRef.current?.clear();
              }}
            >
              确认清空？
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
