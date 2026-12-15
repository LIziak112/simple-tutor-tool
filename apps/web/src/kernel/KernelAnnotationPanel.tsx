import type { RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import { type AnnotationDoc, annotationDocSchema } from '@tutor/contract';
import { Eye, EyeOff, Highlighter } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  isEditableKeyboardTarget,
  type SharedAnnotationTool,
  updateSharedAnnotationBrushPreset,
  useSharedAnnotationBrushPreset,
} from '@/features/ink/annotation-brush-preset-store';
import { CompactInkToolbar } from '@/features/ink/CompactInkToolbar';
import {
  type EvidenceStroke,
  KernelEvidenceCanvas,
} from '@/features/ink/components/ink-evidence-canvas';
import type { InkPenColor, InkPenSize } from '@/features/ink/engine/ink-engine';
import { SessionPrefToggleButton } from '@/features/ink/InkPad';
import { useInkProfileSelection } from '@/features/ink/ink-profile-store';
import {
  choosePlacement,
  eraserHitsProjectedStroke,
  type InkPlacement,
  inkChange,
  measureAnchors,
  type MeasuredQuestionAnchors,
  type NativeStroke,
  QUESTION_INK_SIZE,
  replayStroke,
} from './kernel-annotation-model.js';
import { useKernelAnnotationSync } from './use-kernel-annotation-sync.js';
import { useKernelInkPreferences } from './use-kernel-ink-preferences.js';

export { type EvidencePoint, type EvidenceStroke, KernelEvidenceCanvas } from '@/features/ink/components/ink-evidence-canvas';
export { optionInkAnchor, questionInkAnchor } from './question-ink-anchors.js';

const ANNOTATION_ACTION_BTN =
  'inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-lg border border-[var(--border-control)] bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50';

const ANNOTATION_PEN_COLORS: Readonly<Record<InkPenColor, string>> = {
  black: '#1f2328',
  blue: '#1d4ed8',
  red: '#dc2626',
};

const ANNOTATION_HIGHLIGHTER_COLOR = '#eab308';

const ANNOTATION_PEN_WEIGHTS: Readonly<Record<InkPenSize, number>> = {
  thin: 3.5,
  medium: 6,
  thick: 8.5,
};

const ANNOTATION_HIGHLIGHTER_WEIGHTS: Readonly<Record<InkPenSize, number>> = {
  thin: 12,
  medium: 16,
  thick: 20,
};

const OBSERVED_ANCHOR_SELECTOR =
  '[data-question-ink-anchor], [data-question-ink-fallback-anchor]';

type UndoSnapshot =
  | { readonly kind: 'native'; readonly strokes: NativeStroke[] }
  | { readonly kind: 'historical'; readonly strokes: AnnotationDoc['strokes'] };

function buildReplayDestinations(
  placements: MeasuredQuestionAnchors,
): Map<string, InkPlacement> {
  const destinations = new Map(placements.anchors.map((p) => [p.key, p]));
  for (const fb of placements.fallbackAnchors ?? []) {
    if (!destinations.has(fb.key)) {
      destinations.set(fb.key, fb);
    }
  }
  return destinations;
}

function useQuestionInkPlacements(target: HTMLElement | null) {
  const [placements, setPlacements] = useState<MeasuredQuestionAnchors>({
    anchors: [],
    fallbackAnchors: [],
    height: QUESTION_INK_SIZE,
  });
  useEffect(() => {
    if (!target) return;
    const measure = () => setPlacements(measureAnchors(target));
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    resize?.observe(target);
    for (const anchor of target.querySelectorAll(OBSERVED_ANCHOR_SELECTOR)) {
      resize?.observe(anchor);
    }
    const layout = new MutationObserver(() => {
      for (const anchor of target.querySelectorAll(OBSERVED_ANCHOR_SELECTOR)) {
        resize?.observe(anchor);
      }
      measure();
    });
    layout.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-question-ink-anchor', 'data-question-ink-fallback-anchor'],
    });
    window.addEventListener('resize', measure);
    measure();
    return () => {
      resize?.disconnect();
      layout.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [target]);
  return placements;
}

export function KernelAnnotationPanel({
  runId,
  nodeId,
  client,
  readOnly,
  onClose,
  active = true,
  targetId,
  draftScope,
  visible = true,
  showReadOnlyToggle = true,
  onStrokeCountChange,
}: {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly client: OwnClassKernelClient;
  readonly readOnly: boolean;
  readonly onClose: () => void;
  readonly active?: boolean;
  readonly targetId?: string | undefined;
  readonly draftScope?: string | undefined;
  readonly visible?: boolean | undefined;
  readonly showReadOnlyToggle?: boolean | undefined;
  readonly onStrokeCountChange?: ((count: number) => void) | undefined;
}) {
  const inkPrefs = useKernelInkPreferences();
  const profile = useInkProfileSelection();
  const sharedPreset = useSharedAnnotationBrushPreset(runId);
  const appliedPresetSeqRef = useRef(0);

  const sync = useKernelAnnotationSync({
    runId,
    nodeId,
    client,
    readOnly,
    active,
    draftScope,
  });

  const [baseStatus, setBaseStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [tool, setTool] = useState<SharedAnnotationTool>('pen');
  const [color, setColor] = useState<InkPenColor>(
    inkPrefs.hasCustomProfile ? profile.config.color : 'blue',
  );
  const [size, setSize] = useState<InkPenSize>(
    inkPrefs.hasCustomProfile ? profile.config.size : 'medium',
  );
  const [userPickedTool, setUserPickedTool] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [undoStack, setUndoStack] = useState<UndoSnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<UndoSnapshot[]>([]);
  const [readOnlyOverlayHidden, setReadOnlyOverlayHidden] = useState(false);

  useEffect(() => {
    if (!sharedPreset.customized) return;
    if (sharedPreset.updatedAtSeq <= appliedPresetSeqRef.current) return;
    appliedPresetSeqRef.current = sharedPreset.updatedAtSeq;
    setUserPickedTool(true);
    setTool(sharedPreset.tool);
    setColor(sharedPreset.color);
    setSize(sharedPreset.size);
  }, [sharedPreset]);

  useEffect(() => {
    if (!userPickedTool && inkPrefs.hasCustomProfile) {
      setColor(profile.config.color);
      setSize(profile.config.size);
    }
  }, [inkPrefs.hasCustomProfile, profile.config, userPickedTool]);

  useEffect(() => {
    if (!active) setConfirmingClear(false);
  }, [active]);

  useEffect(() => {
    if (visible) {
      setReadOnlyOverlayHidden(false);
    }
  }, [visible]);

  useEffect(() => {
    setBaseStatus('loading');
    setUndoStack([]);
    setRedoStack([]);
    setReadOnlyOverlayHidden(false);
  }, [client, nodeId, readOnly, runId, sync.retrySeq]);

  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(() =>
    targetId && typeof document !== 'undefined' ? document.getElementById(targetId) : null,
  );
  useLayoutEffect(() => {
    setPortalTarget(
      typeof document === 'undefined' || !targetId ? null : document.getElementById(targetId),
    );
  }, [targetId]);

  const {
    state,
    shown,
    pending,
    localSaved,
    saving,
    syncStatus,
    status,
    phase,
    correctionState,
  } = sync;

  const hasFailedUnsyncedPending =
    !readOnly && (syncStatus === 'failed' || syncStatus === 'denied') && !saving;
  const editable = active && !readOnly && !hasFailedUnsyncedPending;
  const workingNative =
    shown.kind === 'native' ? shown : state.kind === 'native' ? state : null;
  const confirmedNative = state.kind === 'native' ? state : workingNative;
  const workingHistorical =
    shown.kind === 'historical' ? shown : state.kind === 'historical' ? state : null;

  const target =
    portalTarget ??
    (targetId && typeof document !== 'undefined' ? document.getElementById(targetId) : null);
  const placements = useQuestionInkPlacements(shown.kind === 'native' ? target : null);
  const historicalEditable =
    shown.kind === 'historical' &&
    shown.source.access === 'editable' &&
    !shown.source.sealedAt &&
    shown.source.layout !== null &&
    !readOnly;
  const toolbarEditable =
    editable && (shown.kind !== 'historical' || historicalEditable);

  const isEraserMode = tool === 'eraser';
  const canvasTool: 'pen' | 'highlighter' = tool === 'highlighter' ? 'highlighter' : 'pen';
  const canvasColor =
    tool === 'highlighter'
      ? ANNOTATION_HIGHLIGHTER_COLOR
      : userPickedTool
        ? ANNOTATION_PEN_COLORS[color]
        : inkPrefs.evidenceCanvas.color;
  const canvasWeight =
    tool === 'highlighter'
      ? ANNOTATION_HIGHLIGHTER_WEIGHTS[size]
      : userPickedTool
        ? ANNOTATION_PEN_WEIGHTS[size]
        : inkPrefs.evidenceCanvas.weight;

  function applyBrushSelection(next: {
    readonly tool?: SharedAnnotationTool;
    readonly color?: InkPenColor;
    readonly size?: InkPenSize;
  }) {
    const resolvedTool = next.tool ?? tool;
    const resolvedColor = next.color ?? color;
    const resolvedSize = next.size ?? size;
    setUserPickedTool(true);
    setTool(resolvedTool);
    setColor(resolvedColor);
    setSize(resolvedSize);
    const updated = updateSharedAnnotationBrushPreset(
      { tool: resolvedTool, color: resolvedColor, size: resolvedSize },
      runId,
    );
    appliedPresetSeqRef.current = updated.updatedAtSeq;
  }

  function saveNativeInk(strokes: NativeStroke[]) {
    if (!workingNative || !confirmedNative || !editable) return;
    sync.scheduleSave(
      inkChange({
        draft: { ...confirmedNative, strokes },
        mutationId: crypto.randomUUID(),
      }),
      confirmedNative,
    );
  }

  function saveHistoricalInk(nextStrokes: AnnotationDoc['strokes']) {
    if (!workingHistorical || !historicalEditable || !editable) return;
    const doc = {
      ...workingHistorical.document,
      strokes: nextStrokes,
    };
    const parsed = annotationDocSchema.safeParse(doc);
    if (!parsed.success) {
      sync.setStatus('旧稿笔迹已达保存上限。');
      return false;
    }
    sync.scheduleSave({
      draft: { ...workingHistorical, document: parsed.data },
      mutationId: crypto.randomUUID(),
      payload: parsed.data,
    });
    return true;
  }

  function commitUserStrokeChange(nextStrokes: NativeStroke[]) {
    if (!workingNative || !editable) return;
    const currentStrokes = workingNative.strokes;
    setUndoStack((prev) => [...prev.slice(-39), { kind: 'native', strokes: currentStrokes }]);
    setRedoStack([]);
    saveNativeInk(nextStrokes);
  }

  function commitHistoricalStrokeChange(nextStrokes: AnnotationDoc['strokes']) {
    if (!workingHistorical || !historicalEditable || !editable) return;
    const currentStrokes = workingHistorical.document.strokes;
    if (saveHistoricalInk(nextStrokes)) {
      setUndoStack((prev) => [...prev.slice(-39), { kind: 'historical', strokes: currentStrokes }]);
      setRedoStack([]);
    }
  }

  function handleUndo() {
    if (!toolbarEditable || undoStack.length === 0) return;
    const previous = undoStack[undoStack.length - 1];
    if (!previous) return;
    if (previous.kind === 'native' && workingNative) {
      const currentStrokes = workingNative.strokes;
      setUndoStack((prev) => prev.slice(0, -1));
      setRedoStack((prev) => [...prev, { kind: 'native', strokes: currentStrokes }]);
      saveNativeInk(previous.strokes);
    } else if (previous.kind === 'historical' && workingHistorical && historicalEditable) {
      const currentStrokes = workingHistorical.document.strokes;
      setUndoStack((prev) => prev.slice(0, -1));
      setRedoStack((prev) => [...prev, { kind: 'historical', strokes: currentStrokes }]);
      saveHistoricalInk(previous.strokes);
    }
  }

  function handleRedo() {
    if (!toolbarEditable || redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    if (!next) return;
    if (next.kind === 'native' && workingNative) {
      const currentStrokes = workingNative.strokes;
      setRedoStack((prev) => prev.slice(0, -1));
      setUndoStack((prev) => [...prev, { kind: 'native', strokes: currentStrokes }]);
      saveNativeInk(next.strokes);
    } else if (next.kind === 'historical' && workingHistorical && historicalEditable) {
      const currentStrokes = workingHistorical.document.strokes;
      setRedoStack((prev) => prev.slice(0, -1));
      setUndoStack((prev) => [...prev, { kind: 'historical', strokes: currentStrokes }]);
      saveHistoricalInk(next.strokes);
    }
  }

  const undoRedoRef = useRef({ handleUndo, handleRedo, toolbarEditable });
  undoRedoRef.current = { handleUndo, handleRedo, toolbarEditable };

  useEffect(() => {
    if (!active || readOnly || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.isComposing) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      if (!undoRedoRef.current.toolbarEditable) return;
      if (isEditableKeyboardTarget(event)) return;
      const key = event.key.toLowerCase();
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault();
        undoRedoRef.current.handleUndo();
      } else if ((key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey)) {
        event.preventDefault();
        undoRedoRef.current.handleRedo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, readOnly]);

  function handleNativeCanvasGesture(stroke: EvidenceStroke) {
    if (!workingNative || !editable) return;
    if (isEraserMode) {
      const destinations = buildReplayDestinations(placements);
      let erasedAny = false;
      const updated = workingNative.strokes.map((existing) => {
        if (existing.deleted) return existing;
        const dest = existing.placement ? destinations.get(existing.placement.key) : undefined;
        if (!dest && (existing.placement || !target)) {
          return existing;
        }
        const projected = dest
          ? replayStroke(existing, placements.height, dest)
          : replayStroke(existing, placements.height);
        if (eraserHitsProjectedStroke(projected, stroke.points)) {
          erasedAny = true;
          return { ...existing, deleted: true };
        }
        return existing;
      });
      if (erasedAny) commitUserStrokeChange(updated);
      return;
    }
    const placement = target ? choosePlacement(target, stroke) : undefined;
    const next: NativeStroke = {
      strokeId: crypto.randomUUID(),
      tool: stroke.tool,
      color: stroke.color,
      width: stroke.weight,
      points: stroke.points.map(({ x, y, p, t }) => ({
        x,
        y,
        pressure: p,
        timestampMs: t,
      })),
      coordinateHeight: placements.height,
      ...(placement ? { placement } : {}),
    };
    commitUserStrokeChange([...workingNative.strokes, next]);
  }

  function handleHistoricalCanvasGesture(stroke: EvidenceStroke) {
    if (!workingHistorical || !historicalEditable || !editable || baseStatus !== 'ready') return;
    if (isEraserMode) {
      const remaining = workingHistorical.document.strokes.filter(
        (existing) => !eraserHitsProjectedStroke(existing, stroke.points),
      );
      if (remaining.length !== workingHistorical.document.strokes.length) {
        commitHistoricalStrokeChange(remaining);
      }
      return;
    }
    commitHistoricalStrokeChange([
      ...workingHistorical.document.strokes,
      {
        id: crypto.randomUUID(),
        tool: stroke.tool,
        color: stroke.color,
        weight: stroke.weight,
        points: stroke.points.map((point) => ({
          x: point.x,
          y: point.y,
          p: point.p,
          t: point.t,
        })),
      },
    ]);
  }

  function handleConfirmClear() {
    setConfirmingClear(false);
    if (shown.kind === 'historical' && workingHistorical && historicalEditable && editable) {
      if (workingHistorical.document.strokes.length > 0) {
        commitHistoricalStrokeChange([]);
      }
      return;
    }
    if (workingNative && editable) {
      const tombstoned = workingNative.strokes.map((existing) =>
        existing.deleted ? existing : { ...existing, deleted: true },
      );
      commitUserStrokeChange(tombstoned);
    }
  }

  const attached: EvidenceStroke[] = [];
  const unplaced: EvidenceStroke[] = [];
  if (shown.kind === 'native') {
    const destinations = buildReplayDestinations(placements);
    for (const stroke of shown.strokes) {
      if (stroke.deleted) continue;
      const destination = stroke.placement ? destinations.get(stroke.placement.key) : undefined;
      if (destination) {
        attached.push(replayStroke(stroke, placements.height, destination));
      } else if (!stroke.placement && target) {
        attached.push(replayStroke(stroke, placements.height));
      } else {
        unplaced.push(replayStroke(stroke, QUESTION_INK_SIZE));
      }
    }
  }

  const activeStrokeCount =
    shown.kind === 'native'
      ? shown.strokes.filter((s) => !s.deleted).length
      : shown.kind === 'historical'
        ? shown.document.strokes.length
        : 0;

  const hasScratchReadOnlyContent =
    state.kind === 'historical' ||
    (state.kind === 'native' && state.strokes.some((s) => !s.deleted));
  const hasCorrectionReadOnlyContent = correctionState !== null;
  const hasAnyReadOnlyContent =
    readOnly && (hasScratchReadOnlyContent || hasCorrectionReadOnlyContent);

  const reportedStrokeCount = readOnly
    ? hasAnyReadOnlyContent
      ? Math.max(1, activeStrokeCount)
      : 0
    : activeStrokeCount;

  useEffect(() => {
    onStrokeCountChange?.(reportedStrokeCount);
  }, [onStrokeCountChange, reportedStrokeCount]);

  const hasActiveStrokes = activeStrokeCount > 0;
  const showOverlay = readOnly ? visible && !readOnlyOverlayHidden : visible || active;
  const nativeCanvas =
    shown.kind === 'native' && target && showOverlay && (editable || attached.length > 0) ? (
      <KernelEvidenceCanvas
        width={QUESTION_INK_SIZE}
        height={placements.height}
        label="题干圈画画布"
        adaptToTheme
        tool={canvasTool}
        eraserMode={isEraserMode}
        isErasedByPath={eraserHitsProjectedStroke}
        color={canvasColor}
        weight={canvasWeight}
        allowTouchDraw={inkPrefs.allowTouchDraw}
        className="absolute inset-0 z-10 h-full w-full"
        strokes={attached}
        onStroke={editable ? handleNativeCanvasGesture : undefined}
      />
    ) : null;

  const showBottomBar =
    active &&
    !readOnly &&
    typeof document !== 'undefined' &&
    (shown.kind === 'native' ||
      shown.kind === 'loading' ||
      (shown.kind === 'historical' && historicalEditable));
  const showPhaseSwitcher = readOnly && correctionState !== null;
  const showReadOnlyTogglePill =
    readOnly &&
    showReadOnlyToggle &&
    hasAnyReadOnlyContent &&
    (hasActiveStrokes || shown.kind === 'historical');
  const showLoadingOrUnavailable =
    (active || (readOnly && shown.kind === 'unavailable')) &&
    (shown.kind === 'loading' || shown.kind === 'unavailable');
  const showReadOnlyEmptyNotice =
    shown.kind === 'native' &&
    readOnly &&
    !hasActiveStrokes &&
    (active || showPhaseSwitcher);
  const showLocalPendingStatus = localSaved !== undefined && Boolean(pending);
  const showPendingRetryActions = hasFailedUnsyncedPending;
  const showInlineSection = active || (readOnly && visible && hasAnyReadOnlyContent);
  const hasInlineNoticeContent =
    showPhaseSwitcher ||
    showReadOnlyTogglePill ||
    showLoadingOrUnavailable ||
    (unplaced.length > 0 && showOverlay) ||
    (shown.kind === 'historical' && showOverlay) ||
    showReadOnlyEmptyNotice ||
    Boolean(status) ||
    showLocalPendingStatus ||
    showPendingRetryActions;

  return (
    <>
      {target && nativeCanvas ? createPortal(nativeCanvas, target) : null}
      {showInlineSection && hasInlineNoticeContent ? (
        <section aria-label="题干圈画状态" className="mt-2 space-y-2 text-xs text-muted-foreground">
          {showPhaseSwitcher || showReadOnlyTogglePill ? (
            <div className="flex flex-wrap items-center gap-2">
              {showReadOnlyTogglePill ? (
                <button
                  type="button"
                  aria-pressed={showOverlay}
                  data-testid={`readonly-annotation-toggle-${nodeId}`}
                  onClick={() => setReadOnlyOverlayHidden((prev) => !prev)}
                  className={`${ANNOTATION_ACTION_BTN} pointer-coarse:min-h-11`}
                >
                  {showOverlay ? (
                    <EyeOff aria-hidden className="size-3.5" />
                  ) : (
                    <Eye aria-hidden className="size-3.5" />
                  )}
                  <span>{showOverlay ? '隐藏题面圈画' : '显示题面圈画'}</span>
                </button>
              ) : null}
              {showPhaseSwitcher ? (
                <div role="group" aria-label="历史圈画阶段" className="flex flex-wrap gap-2">
                  {(['scratch', 'correction'] as const).map((val) => (
                    <button
                      key={val}
                      type="button"
                      aria-pressed={phase === val}
                      onClick={() => {
                        if (val !== phase) {
                          setReadOnlyOverlayHidden(false);
                          sync.setPhase(val);
                          setBaseStatus('loading');
                        }
                      }}
                      className={
                        phase === val
                          ? 'min-h-11 min-w-11 pointer-coarse:min-h-11 rounded-lg border border-primary bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground shadow-2xs transition-colors'
                          : `${ANNOTATION_ACTION_BTN} pointer-coarse:min-h-11`
                      }
                    >
                      {val === 'scratch' ? '作答期圈画' : '订正期圈画'}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {showLoadingOrUnavailable ? <p role="status">{shown.message}</p> : null}
          {unplaced.length > 0 && showOverlay ? (
            <div className="space-y-2">
              <p>部分笔迹无法和当前题面定位，下面保留其原始画布坐标。</p>
              <KernelEvidenceCanvas
                width={QUESTION_INK_SIZE}
                height={QUESTION_INK_SIZE}
                label="未定位的原始圈画"
                adaptToTheme
                className="block aspect-square w-full rounded border"
                strokes={unplaced}
              />
            </div>
          ) : null}
          {shown.kind === 'historical' && showOverlay ? (
            <div className="space-y-2">
              <p>
                {baseStatus === 'error'
                  ? '旧稿原底图无法显示。'
                  : historicalEditable && baseStatus === 'ready'
                    ? '旧稿原底图 · 可续写'
                    : '旧稿原底图 · 只读回看'}
              </p>
              <div
                className="relative w-full"
                style={{ aspectRatio: `${shown.source.base.width}/${shown.source.base.height}` }}
              >
                <img
                  className="absolute inset-0 h-full w-full"
                  src={'data:image/png;base64,' + shown.source.base.pngBase64}
                  alt="旧稿题干原底图"
                  onLoad={(e) =>
                    setBaseStatus(
                      e.currentTarget.naturalWidth === shown.source.base.width &&
                        e.currentTarget.naturalHeight === shown.source.base.height
                        ? 'ready'
                        : 'error',
                    )
                  }
                  onError={() => setBaseStatus('error')}
                />
                {baseStatus === 'ready' ? (
                  <KernelEvidenceCanvas
                    width={shown.document.baseWidth}
                    height={shown.document.baseHeight}
                    strokes={shown.document.strokes}
                    label="旧稿圈画笔迹"
                    tool={canvasTool}
                    eraserMode={isEraserMode}
                    isErasedByPath={eraserHitsProjectedStroke}
                    color={canvasColor}
                    weight={canvasWeight}
                    allowTouchDraw={inkPrefs.allowTouchDraw}
                    className="absolute inset-0 h-full w-full"
                    onStroke={editable && historicalEditable ? handleHistoricalCanvasGesture : undefined}
                  />
                ) : null}
              </div>
            </div>
          ) : null}
          {showReadOnlyEmptyNotice ? <p>本题没有保存题干圈画。</p> : null}
          {status ? <p role="status">{status}</p> : null}
          {showLocalPendingStatus ? (
            <p role="status">{localSaved ? '本机已存 · 待云端确认' : '本机未能保存 · 待云端确认'}</p>
          ) : null}
          {showPendingRetryActions && pending ? (
            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => void sync.save(pending, state.kind === 'native' ? state : undefined)}
                className={ANNOTATION_ACTION_BTN}
              >
                重试保存圈画
              </button>
              <button
                type="button"
                onClick={sync.discardLocalAndReload}
                className={ANNOTATION_ACTION_BTN}
              >
                放弃本机改动并重新读取云端圈画
              </button>
            </div>
          ) : null}
        </section>
      ) : null}
      {showBottomBar
        ? createPortal(
            <div
              data-slot="attempt-bottom-bar"
              className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-card pb-[env(safe-area-inset-bottom)]"
            >
              <div className="mx-auto flex min-h-16 max-w-[1120px] items-center justify-center gap-1 px-2 py-2">
                <CompactInkToolbar
                  compact
                  label="题干圈画"
                  tool={tool}
                  onToolChange={(nextTool) => {
                    if (nextTool === 'pen' || nextTool === 'highlighter' || nextTool === 'eraser') {
                      applyBrushSelection({ tool: nextTool });
                    }
                  }}
                  color={color}
                  onColorChange={(nextColor) => {
                    applyBrushSelection({ color: nextColor, tool: 'pen' });
                  }}
                  size={size}
                  onSizeChange={(nextSize) => {
                    applyBrushSelection({
                      size: nextSize,
                      tool: tool === 'eraser' ? 'pen' : tool,
                    });
                  }}
                  canUndo={toolbarEditable && undoStack.length > 0}
                  canRedo={toolbarEditable && redoStack.length > 0}
                  onUndo={handleUndo}
                  onRedo={handleRedo}
                  disabled={!toolbarEditable}
                  fingerToggle={
                    <>
                      <Button
                        type="button"
                        variant={tool === 'highlighter' ? 'secondary' : 'ghost'}
                        className="size-11 shrink-0 p-0"
                        aria-label="荧光笔"
                        title="荧光笔"
                        aria-pressed={tool === 'highlighter'}
                        disabled={!toolbarEditable}
                        onClick={() => applyBrushSelection({ tool: 'highlighter' })}
                      >
                        <Highlighter aria-hidden className="size-4" />
                      </Button>
                      <SessionPrefToggleButton
                        disabled={!toolbarEditable}
                        iconOnly
                        className="size-11 shrink-0 p-0"
                      />
                    </>
                  }
                  onClearRequest={() => {
                    if (toolbarEditable && hasActiveStrokes) setConfirmingClear(true);
                  }}
                  clearLabel="清空标画"
                  moreLabel="更多标画操作"
                  moreTitle="更多（重做/颜色/粗细/清空）"
                >
                  <Button type="button" className="h-11 shrink-0 px-3" onClick={onClose}>
                    完成标画
                  </Button>
                </CompactInkToolbar>
              </div>
            </div>,
            document.body,
          )
        : null}
      <Dialog open={confirmingClear} onOpenChange={setConfirmingClear}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>清空标画？</DialogTitle>
            <DialogDescription>
              将清除本题标画的全部笔迹，清空后可用「撤销」恢复。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="h-11"
              onClick={() => setConfirmingClear(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="h-11"
              disabled={!toolbarEditable}
              onClick={handleConfirmClear}
            >
              确认清空
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
