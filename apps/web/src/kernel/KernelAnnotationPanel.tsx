import type { RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import { annotationDocSchema } from '@tutor/contract';
import { useEffect, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  type EvidenceStroke,
  KernelEvidenceCanvas,
} from '@/features/ink/components/ink-evidence-canvas';
import type { InkPenColor, InkPenSize } from '@/features/ink/engine/ink-engine';
import { SessionPrefToggleButton } from '@/features/ink/InkPad';
import { useInkProfileSelection } from '@/features/ink/ink-profile-store';
import { NoteToolbar } from '@/features/ink/NoteToolbar';
import {
  choosePlacement,
  eraserHitsProjectedStroke,
  type InkPlacement,
  inkChange,
  measureAnchors,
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

const ANNOTATION_PEN_WEIGHTS: Readonly<Record<InkPenSize, number>> = {
  thin: 3.5,
  medium: 6,
  thick: 8.5,
};

function useQuestionInkPlacements(target: HTMLElement | null) {
  const [placements, setPlacements] = useState<{
    anchors: InkPlacement[];
    height: number;
  }>({ anchors: [], height: QUESTION_INK_SIZE });
  useEffect(() => {
    if (!target) return;
    const measure = () => setPlacements(measureAnchors(target));
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    resize?.observe(target);
    for (const anchor of target.querySelectorAll('[data-question-ink-anchor]')) resize?.observe(anchor);
    const layout = new MutationObserver(() => {
      for (const anchor of target.querySelectorAll('[data-question-ink-anchor]')) resize?.observe(anchor);
      measure();
    });
    layout.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-question-ink-anchor'],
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
  readonly onStrokeCountChange?: ((count: number) => void) | undefined;
}) {
  const inkPrefs = useKernelInkPreferences();
  const profile = useInkProfileSelection();
  const sync = useKernelAnnotationSync({
    runId,
    nodeId,
    client,
    readOnly,
    active,
    draftScope,
  });

  const [baseStatus, setBaseStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [tool, setTool] = useState<'pen' | 'eraser'>('pen');
  const [color, setColor] = useState<InkPenColor>(
    inkPrefs.hasCustomProfile ? profile.config.color : 'blue',
  );
  const [size, setSize] = useState<InkPenSize>(
    inkPrefs.hasCustomProfile ? profile.config.size : 'medium',
  );
  const [userPickedTool, setUserPickedTool] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [undoStack, setUndoStack] = useState<NativeStroke[][]>([]);
  const [redoStack, setRedoStack] = useState<NativeStroke[][]>([]);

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
    setBaseStatus('loading');
    setUndoStack([]);
    setRedoStack([]);
  }, [client, nodeId, readOnly, runId, sync.retrySeq]);

  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(() =>
    targetId && typeof document !== 'undefined' ? document.getElementById(targetId) : null,
  );
  useLayoutEffect(() => {
    setPortalTarget(
      typeof document === 'undefined' || !targetId ? null : document.getElementById(targetId),
    );
  }, [targetId]);

  const { state, shown, pending, localSaved, saving, status, phase, correctionState } = sync;
  // Keep canvas writable during active network RTT (`saving === true`); lock only on an unconfirmed failed sync
  const hasFailedUnsyncedPending = Boolean(pending && !saving);
  const editable = active && !readOnly && !hasFailedUnsyncedPending;
  const workingNative =
    shown.kind === 'native' ? shown : state.kind === 'native' ? state : null;
  const confirmedNative = state.kind === 'native' ? state : workingNative;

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

  const isEraserMode = tool === 'eraser';
  const canvasColor = userPickedTool
    ? ANNOTATION_PEN_COLORS[color]
    : inkPrefs.evidenceCanvas.color;
  const canvasWeight = userPickedTool
    ? ANNOTATION_PEN_WEIGHTS[size]
    : inkPrefs.evidenceCanvas.weight;

  function saveInk(strokes: NativeStroke[]) {
    if (!workingNative || !confirmedNative || !editable) return;
    void sync.save(
      inkChange({
        draft: { ...confirmedNative, strokes },
        mutationId: crypto.randomUUID(),
      }),
      confirmedNative,
    );
  }

  function commitUserStrokeChange(nextStrokes: NativeStroke[]) {
    if (!workingNative || !editable) return;
    const currentStrokes = workingNative.strokes;
    setUndoStack((prev) => [...prev.slice(-39), currentStrokes]);
    setRedoStack([]);
    saveInk(nextStrokes);
  }

  function handleUndo() {
    if (!workingNative || !editable || undoStack.length === 0) return;
    const previous = undoStack[undoStack.length - 1];
    if (!previous) return;
    const currentStrokes = workingNative.strokes;
    setUndoStack((prev) => prev.slice(0, -1));
    setRedoStack((prev) => [...prev, currentStrokes]);
    saveInk(previous);
  }

  function handleRedo() {
    if (!workingNative || !editable || redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    if (!next) return;
    const currentStrokes = workingNative.strokes;
    setRedoStack((prev) => prev.slice(0, -1));
    setUndoStack((prev) => [...prev, currentStrokes]);
    saveInk(next);
  }

  function handleNativeCanvasGesture(stroke: EvidenceStroke) {
    if (!workingNative || !editable) return;
    if (isEraserMode) {
      const destinations = new Map(placements.anchors.map((p) => [p.key, p]));
      let erasedAny = false;
      const updated = workingNative.strokes.map((existing) => {
        if (existing.deleted) return existing;
        const dest = existing.placement && destinations.get(existing.placement.key);
        const projected = dest
          ? replayStroke(existing, placements.height, dest)
          : replayStroke(existing, QUESTION_INK_SIZE);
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

  function addHistoricalStroke(stroke: EvidenceStroke) {
    if (state.kind !== 'historical' || !historicalEditable || baseStatus !== 'ready') return;
    const doc = {
      ...state.document,
      strokes: [...state.document.strokes, { ...stroke, id: crypto.randomUUID() }],
    };
    const parsed = annotationDocSchema.safeParse(doc);
    if (!parsed.success) {
      sync.setStatus('旧稿笔迹已达保存上限。');
      return;
    }
    void sync.save({
      draft: { ...state, document: parsed.data },
      mutationId: crypto.randomUUID(),
      payload: parsed.data,
    });
  }

  const attached: EvidenceStroke[] = [];
  const unplaced: EvidenceStroke[] = [];
  if (shown.kind === 'native') {
    const destinations = new Map(placements.anchors.map((p) => [p.key, p]));
    for (const stroke of shown.strokes) {
      if (stroke.deleted) continue;
      const destination = stroke.placement && destinations.get(stroke.placement.key);
      if (destination) attached.push(replayStroke(stroke, placements.height, destination));
      else unplaced.push(replayStroke(stroke, QUESTION_INK_SIZE));
    }
  }

  const activeStrokeCount =
    shown.kind === 'native'
      ? shown.strokes.filter((s) => !s.deleted).length
      : shown.kind === 'historical'
        ? shown.document.strokes.length
        : 0;

  useEffect(() => {
    onStrokeCountChange?.(activeStrokeCount);
  }, [activeStrokeCount, onStrokeCountChange]);

  const hasActiveStrokes = activeStrokeCount > 0;
  const showOverlay = visible || active;
  const nativeCanvas =
    shown.kind === 'native' && target && showOverlay && (editable || attached.length > 0) ? (
      <KernelEvidenceCanvas
        width={QUESTION_INK_SIZE}
        height={placements.height}
        label="题干圈画画布"
        adaptToTheme
        tool="pen"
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
    (shown.kind === 'native' || shown.kind === 'loading');
  const showPhaseSwitcher = readOnly && correctionState !== null;
  const showLoadingOrUnavailable = shown.kind === 'loading' || shown.kind === 'unavailable';
  const showReadOnlyEmptyNotice = shown.kind === 'native' && readOnly && !hasActiveStrokes;
  const showLocalPendingStatus = localSaved !== undefined && Boolean(pending);
  const showPendingRetryActions = Boolean(pending && !saving && !readOnly);
  const hasInlineNoticeContent =
    showPhaseSwitcher ||
    showLoadingOrUnavailable ||
    unplaced.length > 0 ||
    (shown.kind === 'historical' && showOverlay) ||
    showReadOnlyEmptyNotice ||
    Boolean(status) ||
    showLocalPendingStatus ||
    showPendingRetryActions;

  return (
    <>
      {target && nativeCanvas ? createPortal(nativeCanvas, target) : null}
      {active && hasInlineNoticeContent ? (
        <section aria-label="题干圈画状态" className="mt-2 space-y-2 text-xs text-muted-foreground">
          {showPhaseSwitcher ? (
            <div role="group" aria-label="历史圈画阶段" className="flex flex-wrap gap-2">
              {(['scratch', 'correction'] as const).map((val) => (
                <button
                  key={val}
                  type="button"
                  aria-pressed={phase === val}
                  onClick={() => {
                    if (val !== phase) {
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
          {showLoadingOrUnavailable ? <p role="status">{shown.message}</p> : null}
          {unplaced.length > 0 ? (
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
                    color={inkPrefs.evidenceCanvas.color}
                    weight={inkPrefs.evidenceCanvas.weight}
                    allowTouchDraw={inkPrefs.allowTouchDraw}
                    className="absolute inset-0 h-full w-full"
                    onStroke={editable && historicalEditable ? addHistoricalStroke : undefined}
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
                <NoteToolbar
                  compact
                  label="题干圈画"
                  tool={tool}
                  onToolChange={(nextTool) => {
                    setUserPickedTool(true);
                    setTool(nextTool);
                  }}
                  color={color}
                  onColorChange={(nextColor) => {
                    setUserPickedTool(true);
                    setColor(nextColor);
                  }}
                  size={size}
                  onSizeChange={(nextSize) => {
                    setUserPickedTool(true);
                    setSize(nextSize);
                  }}
                  canUndo={editable && undoStack.length > 0}
                  canRedo={editable && redoStack.length > 0}
                  onUndo={handleUndo}
                  onRedo={handleRedo}
                  disabled={!editable}
                  fingerToggle={
                    <SessionPrefToggleButton
                      disabled={!editable}
                      iconOnly
                      className="size-11 shrink-0 p-0"
                    />
                  }
                  onClearRequest={() => {
                    if (editable && hasActiveStrokes) setConfirmingClear(true);
                  }}
                  clearLabel="清空标画"
                  moreLabel="更多标画操作"
                >
                  <Button type="button" className="h-11 shrink-0 px-3" onClick={onClose}>
                    完成标画
                  </Button>
                </NoteToolbar>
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
              disabled={!editable}
              onClick={() => {
                setConfirmingClear(false);
                commitUserStrokeChange([]);
              }}
            >
              确认清空？
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
