import {
  INK_LOGICAL_WIDTH,
  type InkDeletedStroke,
  type InkDoc,
  type InkStroke,
  type KernelInkDoc,
  type NoteBackground,
} from '@tutor/contract';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { InkPenColor, InkPenSize } from '@/features/ink/engine/ink-engine';
import {
  INK_HIGHLIGHTER,
  INK_PEN_COLORS,
  INK_PEN_SIZES,
} from '@/features/ink/engine/types';
import { useInkProfileSelection } from '@/features/ink/ink-profile-store';
import { MAX_PAPER_HEIGHT_LOGICAL } from '@/features/ink/PaperEditor';
import { PaperPresentation } from '@/features/ink/PaperPresentation';
import { type PaperActiveTool, PaperToolbar } from '@/features/ink/PaperToolbar';
import { KernelInkPad, type KernelInkPadController } from './KernelInkPad.js';

const DEFAULT_FORMAL_PAPER_HEIGHT_LOGICAL = 640;
const FORMAL_GROW_TRIGGER_LOGICAL = 120;
const FORMAL_GROW_STEP_LOGICAL = 400;
const FORMAL_HEIGHT_KEY_PREFIX = 'ownclass:formal-ink-height:v1:';
const FORMAL_BG_KEY = 'ownclass:formal-ink-bg:v1';

function normalizeStrokeId(rawId: string, index: number): string {
  const cleaned = rawId.replace(/[^0-9A-Za-z_-]/g, '_');
  if (cleaned.length >= 8 && cleaned.length <= 40) return cleaned;
  if (cleaned.length > 40) return cleaned.slice(0, 40);
  const padded = `ink_stk_${index}_${cleaned}`;
  return padded.length >= 8 ? padded.slice(0, 40) : `${padded}_00000000`.slice(0, 12);
}

export function kernelInkDocToAtramentDoc(doc: KernelInkDoc | undefined): InkDoc {
  if (!doc || doc.strokes.length === 0) {
    return {
      engine: 'atrament',
      version: 1,
      data: { width: INK_LOGICAL_WIDTH, strokes: [] },
      updatedAt: 0,
    };
  }
  const strokes: InkStroke[] = [];
  const deleted: InkDeletedStroke[] = [];
  doc.strokes.forEach((s, idx) => {
    const id = normalizeStrokeId(s.strokeId, idx);
    const points = s.points.map((pt) => ({
      x: pt.x,
      y: pt.y,
      p: Math.max(0, Math.min(1, pt.pressure)),
      t: Math.max(0, pt.timestampMs),
    }));
    if (points.length === 0) return;
    if (s.deleted) {
      const lastTs = Math.max(1, Math.round(s.points.at(-1)?.timestampMs ?? 1));
      deleted.push({
        id,
        tool: s.tool,
        color: s.color,
        weight: s.width,
        points,
        deletedAt: lastTs,
        deletedBy: 'eraser',
      });
    } else {
      strokes.push({
        id,
        tool: s.tool,
        color: s.color,
        weight: s.width,
        points,
      });
    }
  });
  return {
    engine: 'atrament',
    version: 1,
    data: {
      width: INK_LOGICAL_WIDTH,
      strokes,
      ...(deleted.length > 0 ? { deleted } : {}),
    },
    updatedAt: strokes.length + deleted.length,
  };
}

export function atramentDocToKernelInkDoc(doc: InkDoc): KernelInkDoc {
  if (doc.engine !== 'atrament') {
    return { engine: 'ink-kit', logicalWidth: 1000, strokes: [] };
  }
  const active = doc.data.strokes.map((s, idx) => ({
    strokeId: normalizeStrokeId(s.id ?? `formal_${idx}`, idx),
    tool: s.tool,
    color: s.color,
    width: s.weight,
    points: s.points.map((pt) => ({
      x: pt.x,
      y: pt.y,
      pressure: pt.p,
      timestampMs: pt.t,
    })),
  }));
  const erased = (doc.data.deleted ?? []).map((s, idx) => ({
    strokeId: normalizeStrokeId(s.id, active.length + idx),
    tool: s.tool,
    color: s.color,
    width: s.weight,
    deleted: true as const,
    points: s.points.map((pt) => ({
      x: pt.x,
      y: pt.y,
      pressure: pt.p,
      timestampMs: pt.t,
    })),
  }));
  return {
    engine: 'ink-kit',
    logicalWidth: 1000,
    strokes: [...active, ...erased],
  };
}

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
    Math.max(DEFAULT_FORMAL_PAPER_HEIGHT_LOGICAL + FORMAL_GROW_STEP_LOGICAL, Math.ceil(maxY + FORMAL_GROW_STEP_LOGICAL)),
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
 * - 对含 `ownclass.ink` 槽位的可写解答题默认展开，开启题干圈画或演算纸时绝不自动隐藏；
 * - 底层由 `@ownclass/ink-kit` (`KernelInkPad` + `deferEraseUntilPointerUp: true`) 驱动，确保刷新前后与橡皮擦取消（PR #214）像素严格一致；
 * - 顶栏挂载完整 `PaperToolbar`（粗细/多色/荧光笔/橡皮/清空二次确认/手指书写/纸纹切换/+加一页/全屏书写）。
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
  const [tool, setTool] = useState<PaperActiveTool>('pen');
  const [color, setColor] = useState<InkPenColor>(profile.config.color);
  const [size, setSize] = useState<InkPenSize>(profile.config.size);
  const [history, setHistory] = useState({ canUndo: false, canRedo: false });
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
    if (tool === 'highlighter') {
      ctrl.setToolbar({
        activeTool: 'highlighter',
        color: INK_HIGHLIGHTER.color,
        width: INK_HIGHLIGHTER.weight,
      });
    } else if (tool === 'eraser') {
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
    if (emitChange && latestKernelDocRef.current.strokes.some((s) => !s.deleted && s.points.length > 0)) {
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
          <span className="text-xs font-semibold text-foreground">正式手写答题区</span>
          {activeStrokeCount > 0 ? (
            <span className="rounded-md bg-card px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
              已写 {activeStrokeCount} 笔
            </span>
          ) : null}
        </div>
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={toggleExpanded}
          className="inline-flex min-h-11 min-w-11 items-center gap-1 rounded-lg border border-[var(--border-control)] bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)]"
        >
          {isExpanded ? (
            <>
              <ChevronUp aria-hidden className="size-3.5" />
              <span>收起手写纸</span>
            </>
          ) : (
            <>
              <ChevronDown aria-hidden className="size-3.5" />
              <span>展开手写纸</span>
            </>
          )}
        </button>
      </div>

      <div data-tool-surface="ownclass.ink" hidden={!isExpanded}>
        <PaperPresentation
          fullscreen={fullscreen}
          label={label}
          heading="正式手写答题区 · 全屏沉浸书写"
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
              <PaperToolbar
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
                onClearRequest={() => controllerRef.current?.clear()}
                clearLabel="清空"
                disabled={!effectiveEnabled}
                allowFingerWriting
                onAddPage={() => persistHeight(paperHeightLogical + FORMAL_GROW_STEP_LOGICAL)}
                canAddPage={paperHeightLogical < MAX_PAPER_HEIGHT_LOGICAL}
                background={background}
                onBackgroundChange={changeBackground}
                fullscreen={fullscreen}
                onToggleFullscreen={() => setFullscreen((cur) => !cur)}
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
    </section>
  );
}
