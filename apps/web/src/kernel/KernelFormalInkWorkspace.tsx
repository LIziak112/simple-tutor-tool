import {
  INK_LOGICAL_WIDTH,
  INK_MAX_DELETED_POINTS,
  type InkDeletedStroke,
  type InkDoc,
  type InkStroke,
  type KernelInkDoc,
  type NoteBackground,
} from '@tutor/contract';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import type { InkEngine } from '@/features/ink/engine/ink-engine';
import { MAX_PAPER_HEIGHT_LOGICAL, PaperEditor } from '@/features/ink/PaperEditor';
import { PaperPresentation } from '@/features/ink/PaperPresentation';

const DEFAULT_FORMAL_PAPER_HEIGHT_LOGICAL = 640;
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
  return maxY > 0
    ? Math.min(MAX_PAPER_HEIGHT_LOGICAL, Math.max(DEFAULT_FORMAL_PAPER_HEIGHT_LOGICAL, Math.ceil(maxY + 160)))
    : DEFAULT_FORMAL_PAPER_HEIGHT_LOGICAL;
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

function docSignature(doc: KernelInkDoc | undefined): string {
  if (!doc || doc.strokes.length === 0) return '';
  return JSON.stringify(
    doc.strokes.map((s) => [s.strokeId, Boolean(s.deleted), s.points.length]),
  );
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
 * - 支持带顶部可折叠题干对照的全屏沉浸书写弹层（复用零 transform 的 PaperPresentation）；
 * - 笔迹与纸高变更实时同步至 `slotId__ink` 草稿通道（根治刷新丢未交手写稿隐患 K3）。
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
  const engineRef = useRef<InkEngine | null>(null);
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(defaultExpanded);
  const isExpanded = controlledExpanded ?? uncontrolledExpanded;
  const [fullscreen, setFullscreen] = useState(false);
  const [background, setBackground] = useState<NoteBackground>(readStoredBackground);
  const [paperHeightLogical, setPaperHeightLogical] = useState<number>(() =>
    readStoredPaperHeight(draftKey, initial),
  );

  const initialAtrament = useMemo(() => kernelInkDocToAtramentDoc(initial), [initial]);
  const lastEmittedSigRef = useRef<string>(docSignature(initial));
  const latestKernelDocRef = useRef<KernelInkDoc>(
    initial ?? { engine: 'ink-kit', logicalWidth: 1000, strokes: [] },
  );

  useEffect(() => {
    setPaperHeightLogical(readStoredPaperHeight(draftKey, initial));
  }, [draftKey]);

  useEffect(() => {
    const incomingSig = docSignature(initial);
    if (incomingSig === lastEmittedSigRef.current) return;
    lastEmittedSigRef.current = incomingSig;
    const nextKernel = initial ?? { engine: 'ink-kit', logicalWidth: 1000, strokes: [] };
    latestKernelDocRef.current = nextKernel;
    engineRef.current?.load(kernelInkDocToAtramentDoc(initial));
    const inferred = inferLogicalHeightFromStrokes(initial);
    setPaperHeightLogical((cur) => Math.max(cur, inferred));
  }, [initial]);

  const activeStrokeCount = (initial ?? latestKernelDocRef.current).strokes.filter(
    (s) => !s.deleted && s.points.length > 0,
  ).length;

  const toggleExpanded = () => {
    const next = !isExpanded;
    if (controlledExpanded === undefined) setUncontrolledExpanded(next);
    onExpandedChange?.(next);
  };

  const persistHeight = (nextHeight: number) => {
    const clamped = Math.min(MAX_PAPER_HEIGHT_LOGICAL, Math.max(200, Math.round(nextHeight)));
    setPaperHeightLogical(clamped);
    try {
      window.localStorage.setItem(`${FORMAL_HEIGHT_KEY_PREFIX}${draftKey}`, String(clamped));
    } catch {
      // Ignore storage quota errors
    }
    if (latestKernelDocRef.current.strokes.some((s) => !s.deleted && s.points.length > 0)) {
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
          <PaperEditor
            label={label}
            initial={initialAtrament}
            engineRef={engineRef}
            inputEnabled={inputEnabled && isExpanded}
            allowFingerWriting
            background={background}
            onBackgroundChange={changeBackground}
            paperHeightLogical={paperHeightLogical}
            maxPaperHeightLogical={MAX_PAPER_HEIGHT_LOGICAL}
            onPaperHeightLogicalChange={persistHeight}
            maxDeletedPoints={INK_MAX_DELETED_POINTS}
            clearLabel="清空"
            onClearRequest={() => engineRef.current?.clear()}
            fullscreen={fullscreen}
            onToggleFullscreen={() => setFullscreen((cur) => !cur)}
            onDocChange={(doc, reason) => {
              if (reason === 'load') return;
              const converted = atramentDocToKernelInkDoc(doc);
              latestKernelDocRef.current = converted;
              lastEmittedSigRef.current = docSignature(converted);
              onInkChange?.(converted);
            }}
          />
        </PaperPresentation>
      </div>
    </section>
  );
}
