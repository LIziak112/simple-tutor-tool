import type { RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import {
  annotationDocSchema,
  historicalAnnotationSchema,
  type AnnotationDoc,
  type HistoricalAnnotation,
} from '@tutor/contract';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { z } from 'zod';
import { KernelEvidenceCanvas, type EvidenceStroke } from '@/features/ink/components/ink-evidence-canvas';
import { usePwaUpdateGuard } from '@/lib/pwa-update-safety';
import { questionInkAnchor } from './question-ink-anchors.js';
import { useKernelInkPreferences } from './use-kernel-ink-preferences.js';

export { KernelEvidenceCanvas, type EvidencePoint, type EvidenceStroke } from '@/features/ink/components/ink-evidence-canvas';
export { optionInkAnchor, questionInkAnchor } from './question-ink-anchors.js';

const ANNOTATION_ACTION_BTN =
  'inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-lg border border-[var(--border-control)] bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50';

const ANNOTATION_ACTIVE_BTN =
  'inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-lg border border-primary bg-[var(--surface-selected)] px-2.5 py-1 text-xs font-semibold text-primary shadow-2xs transition-colors disabled:opacity-50';

type AnnotationToolPreset = {
  readonly id: string;
  readonly label: string;
  readonly kind: 'pen' | 'highlighter' | 'eraser';
  readonly color: string;
  readonly weight: number;
  readonly swatchBg: string;
};

const ANNOTATION_TOOL_PRESETS: readonly AnnotationToolPreset[] = [
  { id: 'pen-black', label: '墨黑', kind: 'pen', color: '#1f2328', weight: 4, swatchBg: '#1f2328' },
  { id: 'pen-red', label: '朱红', kind: 'pen', color: '#dc2626', weight: 4, swatchBg: '#dc2626' },
  { id: 'pen-blue', label: '靛蓝', kind: 'pen', color: '#1d4ed8', weight: 4, swatchBg: '#1d4ed8' },
  { id: 'hl-yellow', label: '荧光黄', kind: 'highlighter', color: 'rgba(250, 204, 21, 0.45)', weight: 16, swatchBg: '#facc15' },
  { id: 'hl-green', label: '荧光绿', kind: 'highlighter', color: 'rgba(74, 222, 128, 0.42)', weight: 16, swatchBg: '#4ade80' },
];

const ANNOTATION_ERASE_RADIUS = 18;

const markSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(['highlight', 'callout', 'underline']),
  range: z.tuple([z.number(), z.number()]),
  note: z.string().optional(),
});
type AnnotationMark = z.infer<typeof markSchema>;

const placementSchema = z.strictObject({
  key: z.string().regex(/^sha256:jcs-v1:[a-f0-9]{64}$/),
  x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive(),
});
type InkPlacement = z.infer<typeof placementSchema>;

const nativeStrokeSchema = z.strictObject({
  strokeId: z.string().min(1),
  tool: z.enum(['pen', 'highlighter']),
  color: z.string(),
  width: z.number().positive(),
  points: z.array(z.strictObject({
    x: z.number(), y: z.number(), pressure: z.number(), timestampMs: z.number(),
  })).min(1),
  layoutRevision: z.number().int().nonnegative().optional(),
  deleted: z.boolean().optional(),
});

const textDraftSchema = z.strictObject({ anchorTargetId: z.string().min(1), marks: z.array(markSchema) });
const extensionDraftSchema = z.strictObject({
  anchorTargetId: z.string().min(1), marks: z.array(nativeStrokeSchema).min(1),
});
const placedStrokeSchema = nativeStrokeSchema.extend({
  placement: placementSchema.optional(),
  coordinateHeight: z.number().positive().optional(),
});
type NativeStroke = z.infer<typeof placedStrokeSchema>;
const inkDraftSchema = z.strictObject({
  anchorTargetId: z.string().min(1),
  logicalWidth: z.literal(1000).optional(),
  marks: z.array(markSchema).optional(),
  strokes: z.array(placedStrokeSchema),
});

const responseSchema = z.object({
  revision: z.number().int().nonnegative(),
  draft: z.unknown(),
  historical: historicalAnnotationSchema.optional(),
  historicalIssue: z.string().optional(),
});

const MARK_KIND_LABELS = { highlight: '荧光标记', callout: '重点批注', underline: '下划线' } as const;

const nativeDraftSchema = z.strictObject({
  kind: z.literal('native'),
  revision: responseSchema.shape.revision,
  anchor: inkDraftSchema.shape.anchorTargetId,
  marks: z.array(markSchema),
  strokes: inkDraftSchema.shape.strokes,
});
const pendingInkSchema = z.strictObject({
  draft: nativeDraftSchema,
  mutationId: z.uuid(),
});
const storedInkSchema = z.strictObject({
  confirmed: nativeDraftSchema,
  pending: pendingInkSchema.optional(),
});
type NativeDraft = z.infer<typeof nativeDraftSchema>;
type PendingInk = z.infer<typeof pendingInkSchema>;
type ReadableDraft = NativeDraft
  | { kind: 'historical'; revision: number; source: HistoricalAnnotation; document: AnnotationDoc };
type AnnotationState = ReadableDraft | { kind: 'loading' | 'unavailable'; message: string };
type AnnotationChange = { draft: ReadableDraft; payload: unknown; mutationId: string; note: boolean };

function inkChange({ draft, mutationId }: PendingInk): AnnotationChange {
  return {
    draft, mutationId, note: false,
    payload: { anchorTargetId: draft.anchor, logicalWidth: 1000, strokes: draft.strokes },
  };
}

function mergeStrokes(base: NativeDraft | undefined, local: NativeDraft, remote: NativeDraft): NativeStroke[] {
  const original = new Set(base?.strokes.map(stroke => stroke.strokeId));
  const localIds = new Set(local.strokes.map(stroke => stroke.strokeId));
  const next = new Map(remote.strokes.filter(stroke => !original.has(stroke.strokeId) || localIds.has(stroke.strokeId))
    .map(stroke => [stroke.strokeId, stroke]));
  for (const stroke of local.strokes) {
    if (!original.has(stroke.strokeId) && !next.has(stroke.strokeId)) next.set(stroke.strokeId, stroke);
  }
  return [...next.values()];
}

function readDraft(raw: unknown, nodeId: string): AnnotationState {
  const parsed = responseSchema.safeParse(raw);
  const unavailable = { kind: 'unavailable', message: '题干圈画暂时无法读取。' } as const;
  if (!parsed.success) return unavailable;
  const { draft, revision, historical, historicalIssue } = parsed.data;
  if (historicalIssue) return { kind: 'unavailable', message: '旧稿原底图或笔迹无法核验。' };
  if (historical) {
    const document = annotationDocSchema.safeParse(draft);
    if (!document.success ||
      document.data.baseWidth !== historical.base.width || document.data.baseHeight !== historical.base.height) {
      return unavailable;
    }
    return { kind: 'historical', revision, source: historical, document: document.data };
  }
  if (draft === null && revision === 0) {
    return { kind: 'native', revision, anchor: nodeId, marks: [], strokes: [] };
  }
  const ink = inkDraftSchema.safeParse(draft);
  if (ink.success) {
    return { kind: 'native', revision, anchor: ink.data.anchorTargetId, marks: ink.data.marks ?? [], strokes: ink.data.strokes };
  }
  const text = textDraftSchema.safeParse(draft);
  if (text.success) {
    return { kind: 'native', revision, anchor: text.data.anchorTargetId, marks: text.data.marks, strokes: [] };
  }
  const extension = extensionDraftSchema.safeParse(draft);
  if (extension.success) {
    return { kind: 'native', revision, anchor: extension.data.anchorTargetId, marks: [], strokes: extension.data.marks };
  }
  return { kind: 'unavailable', message: '此格式的旧圈画无法在当前题目中回放。' };
}

const QUESTION_INK_SIZE = 1000;

function measureAnchors(target: HTMLElement): { anchors: InkPlacement[]; height: number } {
  const box = target.getBoundingClientRect();
  if (!(box.width > 0 && box.height > 0)) return { anchors: [], height: QUESTION_INK_SIZE };
  const scale = QUESTION_INK_SIZE / box.width;
  const height = Math.ceil(box.height * scale);
  const elements = Array.from(target.querySelectorAll<HTMLElement>('[data-question-ink-anchor]'));
  const counts = new Map<string, number>();
  for (const element of elements) {
    const key = element.dataset['questionInkAnchor'];
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const anchors = elements.flatMap((element) => {
    const key = element.dataset['questionInkAnchor'];
    const rect = element.getBoundingClientRect();
    if (!key || counts.get(key) !== 1 || rect.width <= 0 || rect.height <= 0) return [];
    return [{
      key, x: (rect.left - box.left) * scale, y: (rect.top - box.top) * scale,
      width: rect.width * scale, height: rect.height * scale,
    }];
  });
  anchors.push({ key: questionInkAnchor({ itemId: target.id }, 'root', ''), x: 0, y: 0, width: QUESTION_INK_SIZE, height });
  return { anchors, height };
}

function useQuestionInkPlacements(target: HTMLElement | null) {
  const [placements, setPlacements] = useState<{ anchors: InkPlacement[]; height: number }>({ anchors: [], height: QUESTION_INK_SIZE });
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
    layout.observe(target, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-question-ink-anchor'] });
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

function strokeCentre(points: readonly { x: number; y: number }[]) {
  let minX = points[0]?.x ?? 0;
  let maxX = minX;
  let minY = points[0]?.y ?? 0;
  let maxY = minY;
  for (const { x, y } of points) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
}

function choosePlacement(target: HTMLElement, stroke: EvidenceStroke): InkPlacement | undefined {
  const centre = strokeCentre(stroke.points);
  const { anchors } = measureAnchors(target);
  return anchors.find(({ x, y, width, height }) =>
    x <= centre.x && centre.x <= x + width && y <= centre.y && centre.y <= y + height);
}

function replayStroke(stroke: NativeStroke, canvasHeight: number, destination?: InkPlacement): EvidenceStroke {
  const source = stroke.placement;
  const scaleX = source && destination ? destination.width / source.width : 1;
  const scaleY = source && destination ? destination.height / source.height : 1;
  const scale = stroke.coordinateHeight ? Math.min(scaleX, scaleY) : 1;
  const center = strokeCentre(stroke.points);
  const mapX = (x: number) => source && destination
    ? destination.x + (center.x - source.x) * scaleX + (x - center.x) * (stroke.coordinateHeight ? scale : scaleX)
    : x;
  const mapY = (y: number) => source && destination
    ? destination.y + (center.y - source.y) * scaleY + (y - center.y) * (stroke.coordinateHeight ? scale : scaleY)
    : y * canvasHeight / (stroke.coordinateHeight ?? QUESTION_INK_SIZE);
  return {
    weight: stroke.width * scale,
    tool: stroke.tool, color: stroke.color,
    points: stroke.points.map(({ x, y, pressure, timestampMs }) => ({
      x: mapX(x), y: mapY(y), p: pressure, t: timestampMs,
    })),
  };
}

function distSqToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return (px - cx) * (px - cx) + (py - cy) * (py - cy);
}

function eraserHitsProjectedStroke(projected: EvidenceStroke, gesturePoints: readonly { x: number; y: number }[]): boolean {
  if (projected.points.length === 0 || gesturePoints.length === 0) return false;
  const rSq = (ANNOTATION_ERASE_RADIUS + projected.weight / 2) ** 2;
  for (const gp of gesturePoints) {
    if (projected.points.length === 1) {
      const p0 = projected.points[0]!;
      if ((gp.x - p0.x) ** 2 + (gp.y - p0.y) ** 2 <= rSq) return true;
      continue;
    }
    for (let i = 1; i < projected.points.length; i += 1) {
      const prev = projected.points[i - 1]!;
      const cur = projected.points[i]!;
      if (distSqToSegment(gp.x, gp.y, prev.x, prev.y, cur.x, cur.y) <= rSq) return true;
    }
  }
  return false;
}

export function KernelAnnotationPanel({
  runId, nodeId, client, readOnly, onClose, active = true, targetId, draftScope,
}: {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly client: OwnClassKernelClient;
  readonly readOnly: boolean;
  readonly onClose: () => void;
  readonly active?: boolean;
  readonly targetId?: string | undefined;
  readonly draftScope?: string | undefined;
}) {
  const inkPrefs = useKernelInkPreferences();
  const [state, setState] = useState<AnnotationState>({ kind: 'loading', message: '正在读取题干圈画…' });
  const [phase, setPhase] = useState<'scratch' | 'correction'>('scratch');
  const [correctionState, setCorrectionState] = useState<AnnotationState | null>(null);
  const probedCorrectionKeyRef = useRef<string | null>(null);
  const [noteText, setNoteText] = useState('');
  const [status, setStatus] = useState('');
  const [baseStatus, setBaseStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [retry, setRetry] = useState(() => 0);

  const [selectedToolId, setSelectedToolId] = useState<string>('pen-blue');
  const [userPickedTool, setUserPickedTool] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [undoStack, setUndoStack] = useState<NativeStroke[][]>([]);
  const [redoStack, setRedoStack] = useState<NativeStroke[][]>([]);

  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(() =>
    targetId && typeof document !== 'undefined' ? document.getElementById(targetId) : null,
  );
  useLayoutEffect(() => {
    if (typeof document === 'undefined' || !targetId) {
      setPortalTarget(null);
      return;
    }
    setPortalTarget(document.getElementById(targetId));
  }, [targetId]);

  const localKey = draftScope && !readOnly
    ? 'ownclass:question-ink:v1:' + JSON.stringify([draftScope, runId, nodeId])
    : undefined;
  const [pending, setPendingState] = useState<AnnotationChange | null>(null);
  const [localSaved, setLocalSaved] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const request = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const pendingRef = useRef<AnnotationChange | null>(null);
  const pendingScopeRef = useRef<string | null>(null);
  const lastNativeRef = useRef<{ key: string; draft: NativeDraft } | null>(null);
  const localCopy = useRef<{ key: string; raw: string | null } | null>(null);
  const discardNext = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const prevActiveRef = useRef(active);

  useEffect(() => {
    const becameActive = active && !prevActiveRef.current;
    prevActiveRef.current = active;
    if (!active) {
      setConfirmingClear(false);
      return;
    }
    const change = pendingRef.current;
    if (becameActive && localKey && !locked.current && change?.draft.kind === 'native' && !change.note) {
      setRetry((value) => value + 1);
    }
  }, [active, localKey]);

  const setPending = useCallback((change: AnnotationChange | null) => {
    pendingRef.current = change;
    pendingScopeRef.current = change ? (localKey ?? null) : null;
    setPendingState(change);
  }, [localKey]);

  const remember = useCallback((confirmed: NativeDraft, unconfirmed?: PendingInk) => {
    const copy = localCopy.current;
    if (!copy || copy.key !== localKey) return false;
    try {
      if (window.localStorage.getItem(copy.key) !== copy.raw) return false;
      const raw = JSON.stringify({ confirmed, pending: unconfirmed });
      if (raw !== copy.raw) window.localStorage.setItem(copy.key, raw);
      copy.raw = raw;
      return true;
    } catch {
      return false;
    }
  }, [localKey]);

  const save = useCallback(async (change: AnnotationChange, confirmed?: NativeDraft) => {
    if (readOnly || locked.current) return;
    const ac = request.current;
    if (!ac || ac.signal.aborted) return;
    locked.current = true;
    const work = (async () => {
      setPending(change);
      const localInk = Boolean(localKey && confirmed && change.draft.kind === 'native' && !change.note);
      if (localKey && confirmed && change.draft.kind === 'native' && !change.note) {
        setLocalSaved(remember(confirmed, { draft: change.draft, mutationId: change.mutationId }));
      }
      setSaving(true);
      setStatus('正在保存…');
      const send = (next: AnnotationChange) => client.saveNodeAnnotation({
        runId, nodeId, mutationId: next.mutationId,
        expectedRevision: next.draft.revision, draft: next.payload,
      }, AbortSignal.any([ac.signal, AbortSignal.timeout(8_000)]));
      try {
        let result = await send(change);
        if (ac.signal.aborted) return;
        if (result.ok && result.value.status === 'revision_conflict' && change.draft.kind === 'native' && !change.note) {
          const latest = await client.getNodeAnnotation(runId, nodeId, AbortSignal.any([ac.signal, AbortSignal.timeout(8_000)]));
          if (ac.signal.aborted) return;
          const remote = latest.ok ? readDraft(latest.value, nodeId) : undefined;
          if (remote?.kind === 'native') {
            change = inkChange({
              draft: { ...remote, strokes: mergeStrokes(confirmed, change.draft, remote) },
              mutationId: crypto.randomUUID(),
            });
            if (localKey) lastNativeRef.current = { key: localKey, draft: remote };
            setState(remote);
            setPending(change);
            if (change.draft.kind === 'native') setLocalSaved(remember(remote, { draft: change.draft, mutationId: change.mutationId }));
            result = await send(change);
          }
        }
        if (ac.signal.aborted) return;
        if (result.ok && result.value.status === 'saved') {
          const saved = change.draft.kind === 'native' && confirmed && change.note
            ? { ...change.draft, strokes: confirmed.strokes, revision: result.value.newRevision }
            : { ...change.draft, revision: result.value.newRevision };
          if (localKey && saved.kind === 'native') lastNativeRef.current = { key: localKey, draft: saved };
          setState(saved);
          if (saved.kind === 'native') remember(saved);
          setPending(null);
          setLocalSaved(undefined);
          if (change.note) setNoteText('');
          setStatus(change.note ? '题干批注已保存' : '题干圈画已保存');
        } else if (result.ok && result.value.status === 'revision_conflict') {
          setStatus(localInk ? '云端圈画已在其他窗口更新，本机待同步笔迹仍保留。' : '圈画已在其他窗口更新。重新读取后可继续。');
        } else {
          setStatus('题干圈画保存失败。');
        }
      } catch {
        if (!ac.signal.aborted) setStatus('题干圈画保存失败。');
      } finally {
        if (!ac.signal.aborted) {
          locked.current = false;
          setSaving(false);
        }
      }
    })();
    inFlightRef.current = work;
    try { await work; } finally { if (inFlightRef.current === work) inFlightRef.current = null; }
  }, [client, localKey, nodeId, readOnly, remember, runId, setPending]);

  usePwaUpdateGuard(
    async () => {
      if (readOnly) return;
      if (inFlightRef.current) await inFlightRef.current;
      if (noteText.trim()) throw new Error('题干批注尚未保存，请先保存或清空后再更新');
      const unconfirmed = pendingRef.current;
      if (!unconfirmed) return;
      if (localKey && state.kind === 'native' && unconfirmed.draft.kind === 'native' && !unconfirmed.note) {
        if (!remember(state, { draft: unconfirmed.draft, mutationId: unconfirmed.mutationId })) {
          throw new Error('题干圈画本机保存未完成，请保持页面打开并重试');
        }
        return;
      }
      throw new Error('题干圈画尚未保存完成，请先重试保存后再更新');
    },
    localKey ?? `annotation:${runId}:${nodeId}`,
  );

  useEffect(() => {
    const ac = new AbortController();
    request.current = ac;
    const startedWhileInactive = !activeRef.current;
    const unavailable = { kind: 'unavailable', message: '题干圈画暂时无法读取。' } as const;
    const discard = discardNext.current;
    discardNext.current = false;
    if (discard && localKey && lastNativeRef.current?.key === localKey) {
      lastNativeRef.current = null;
    }
    const oldPending =
      !discard && Boolean(localKey) && pendingScopeRef.current === localKey
        ? pendingRef.current
        : null;
    localCopy.current = null;
    let cached: z.infer<typeof storedInkSchema> | undefined;
    if (localKey) {
      try {
        const raw = window.localStorage.getItem(localKey);
        if (raw !== null) cached = storedInkSchema.parse(JSON.parse(raw));
        localCopy.current = { key: localKey, raw };
      } catch {
        // A corrupt or inaccessible local record must not be overwritten.
      }
    }
    const restored = discard ? null : oldPending?.draft.kind === 'native' && !oldPending.note
      ? oldPending
      : cached?.pending ? inkChange(cached.pending) : null;
    if (discard && cached) {
      remember(cached.confirmed);
      cached = { confirmed: cached.confirmed };
    }
    setState({ kind: 'loading', message: '正在读取题干圈画…' });
    setPending(null);
    setLocalSaved(undefined);
    setSaving(false);
    setStatus('');
    setBaseStatus('loading');
    setUndoStack([]);
    setRedoStack([]);
    locked.current = false;

    function maybeRetryAfterActivation() {
      if (
        startedWhileInactive &&
        activeRef.current &&
        localKey &&
        !locked.current &&
        restored?.draft.kind === 'native' &&
        !restored.note
      ) {
        setRetry((value) => value + 1);
      }
    }

    function showLocal() {
      if (ac.signal.aborted) return;
      if (!cached) {
        if (localKey && lastNativeRef.current?.key === localKey) {
          setState(lastNativeRef.current.draft);
          setPending(restored);
          if (restored) {
            setLocalSaved(false);
            setStatus('题干圈画保存失败。');
            maybeRetryAfterActivation();
          }
          return;
        }
        setState(unavailable);
        return;
      }
      if (localKey) {
        lastNativeRef.current = { key: localKey, draft: cached.confirmed };
      }
      setState(cached.confirmed);
      setPending(restored);
      if (restored) {
        setLocalSaved(restored.mutationId === cached.pending?.mutationId);
        setStatus('题干圈画保存失败。');
        maybeRetryAfterActivation();
      }
    }

    void client.getNodeAnnotation(runId, nodeId, ac.signal).then((result) => {
      if (ac.signal.aborted) return;
      if (!result.ok) {
        if (result.error.retryable) showLocal();
        else setState(unavailable);
        return;
      }
      const remote = readDraft(result.value, nodeId);
      if (localKey && remote.kind === 'native') {
        lastNativeRef.current = { key: localKey, draft: remote };
      }
      setState(remote);
      if (remote.kind !== 'native') return;
      if (restored) {
        void save(restored, cached?.confirmed ?? remote);
      } else {
        remember(remote);
      }
    }).catch(showLocal);
    const onOnline = () => {
      const change = pendingRef.current;
      if (localKey && !locked.current && change?.draft.kind === 'native' && !change.note) {
        setRetry(value => value + 1);
      }
    };
    window.addEventListener('online', onOnline, { signal: ac.signal });
    return () => ac.abort();
  }, [client, localKey, nodeId, remember, retry, runId, save, setPending]);

  useEffect(() => {
    probedCorrectionKeyRef.current = null;
    setPhase('scratch');
    setCorrectionState(null);
  }, [client, nodeId, readOnly, runId]);

  useEffect(() => {
    if (!readOnly || !active) return;
    const probeKey = `${runId}:${nodeId}`;
    if (probedCorrectionKeyRef.current === probeKey) return;
    probedCorrectionKeyRef.current = probeKey;
    const ac = new AbortController();
    let settled = false;
    void client.getNodeAnnotation(runId, nodeId, ac.signal, { phase: 'correction' }).then((result) => {
      if (ac.signal.aborted) return;
      settled = true;
      if (!result.ok) {
        probedCorrectionKeyRef.current = null;
        return;
      }
      const parsed = responseSchema.safeParse(result.value);
      if (!parsed.success) return;
      if (parsed.data.historical !== undefined || parsed.data.historicalIssue !== undefined) {
        setCorrectionState(readDraft(result.value, nodeId));
      }
    }).catch(() => {
      if (!ac.signal.aborted) probedCorrectionKeyRef.current = null;
    });
    return () => {
      if (!settled) probedCorrectionKeyRef.current = null;
      ac.abort();
    };
  }, [active, client, nodeId, readOnly, runId]);

  const shown = readOnly && phase === 'correction' && correctionState ? correctionState : (pending?.draft ?? state);
  const editable = active && !readOnly && !pending;
  const target = portalTarget ?? (targetId && typeof document !== 'undefined' ? document.getElementById(targetId) : null);
  const placements = useQuestionInkPlacements(shown.kind === 'native' ? target : null);
  const marks = shown.kind === 'native' ? shown.marks : [];
  const historicalEditable = shown.kind === 'historical' && shown.source.access === 'editable'
    && !shown.source.sealedAt && shown.source.layout !== null && !readOnly;

  const activePreset = ANNOTATION_TOOL_PRESETS.find((p) => p.id === selectedToolId);
  const isEraserMode = selectedToolId === 'eraser';
  const canvasColor = userPickedTool && activePreset
    ? activePreset.color
    : inkPrefs.evidenceCanvas.color;
  const canvasWeight = userPickedTool && activePreset
    ? activePreset.weight
    : inkPrefs.evidenceCanvas.weight;
  const canvasTool: 'pen' | 'highlighter' = activePreset?.kind === 'highlighter' ? 'highlighter' : 'pen';

  function selectPhase(next: 'scratch' | 'correction') {
    if (next === phase) return;
    setPhase(next);
    setBaseStatus('loading');
  }

  function commitUserStrokeChange(nextStrokes: NativeStroke[]) {
    if (state.kind !== 'native' || !editable) return;
    setUndoStack((prev) => [...prev.slice(-39), state.strokes]);
    setRedoStack([]);
    saveInk(nextStrokes);
  }

  function handleUndo() {
    if (state.kind !== 'native' || !editable || undoStack.length === 0) return;
    const previous = undoStack[undoStack.length - 1];
    if (!previous) return;
    setUndoStack((prev) => prev.slice(0, -1));
    setRedoStack((prev) => [...prev, state.strokes]);
    saveInk(previous);
  }

  function handleRedo() {
    if (state.kind !== 'native' || !editable || redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    if (!next) return;
    setRedoStack((prev) => prev.slice(0, -1));
    setUndoStack((prev) => [...prev, state.strokes]);
    saveInk(next);
  }

  function handleNativeCanvasGesture(stroke: EvidenceStroke) {
    if (state.kind !== 'native' || !editable) return;
    if (isEraserMode) {
      const destinations = new Map(placements.anchors.map((placement) => [placement.key, placement]));
      let erasedAny = false;
      const updated = state.strokes.map((existing) => {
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
      strokeId: crypto.randomUUID(), tool: stroke.tool, color: stroke.color, width: stroke.weight,
      points: stroke.points.map(({ x, y, p, t }) => ({ x, y, pressure: p, timestampMs: t })),
      coordinateHeight: placements.height,
      ...(placement ? { placement } : {}),
    };
    commitUserStrokeChange([...state.strokes, next]);
  }

  function saveInk(strokes: NativeStroke[]) {
    if (state.kind !== 'native' || !editable) return;
    void save(inkChange({ draft: { ...state, strokes }, mutationId: crypto.randomUUID() }), state);
  }

  function addHistoricalStroke(stroke: EvidenceStroke) {
    if (state.kind !== 'historical' || !historicalEditable || baseStatus !== 'ready') return;
    const doc = { ...state.document, strokes: [...state.document.strokes, { ...stroke, id: crypto.randomUUID() }] };
    const parsed = annotationDocSchema.safeParse(doc);
    if (!parsed.success) {
      setStatus('旧稿笔迹已达保存上限。');
      return;
    }
    void save({ draft: { ...state, document: parsed.data }, note: false, mutationId: crypto.randomUUID(), payload: parsed.data });
  }

  const attached: EvidenceStroke[] = [];
  const unplaced: EvidenceStroke[] = [];
  if (shown.kind === 'native') {
    const destinations = new Map(placements.anchors.map((placement) => [placement.key, placement]));
    for (const stroke of shown.strokes) {
      if (stroke.deleted) continue;
      const destination = stroke.placement && destinations.get(stroke.placement.key);
      if (destination) attached.push(replayStroke(stroke, placements.height, destination));
      else unplaced.push(replayStroke(stroke, QUESTION_INK_SIZE));
    }
  }

  const hasActiveStrokes = shown.kind === 'native' && shown.strokes.some((s) => !s.deleted);
  const nativeCanvas = shown.kind === 'native' && target && (editable || attached.length > 0) ? (
    <KernelEvidenceCanvas
      width={QUESTION_INK_SIZE}
      height={placements.height}
      label="题干圈画画布"
      adaptToTheme
      tool={canvasTool}
      color={canvasColor}
      weight={canvasWeight}
      allowTouchDraw={inkPrefs.allowTouchDraw}
      className="absolute inset-0 z-10 h-full w-full"
      strokes={attached}
      onStroke={editable ? handleNativeCanvasGesture : undefined}
    />
  ) : null;

  return (
    <>
      {target && nativeCanvas ? createPortal(nativeCanvas, target) : null}
      {active ? (
        <section aria-label="题干圈画记录" className="mt-2 space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-card p-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold">题干批注记录{marks.length > 0 ? '（' + marks.length + '）' : ''}</span>
            <button
              type="button"
              onClick={onClose}
              className={ANNOTATION_ACTION_BTN}
            >
              收起
            </button>
          </div>

          {!readOnly && shown.kind === 'native' ? (
            <div
              role="toolbar"
              aria-label="题干圈画工具栏"
              className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/70 p-1.5"
            >
              <div className="flex flex-wrap items-center gap-1">
                {ANNOTATION_TOOL_PRESETS.map((preset) => {
                  const isSelected = selectedToolId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-pressed={isSelected}
                      disabled={!editable}
                      onClick={() => {
                        setUserPickedTool(true);
                        setSelectedToolId(preset.id);
                      }}
                      className={isSelected ? ANNOTATION_ACTIVE_BTN : ANNOTATION_ACTION_BTN}
                    >
                      <span
                        aria-hidden="true"
                        className="size-3 rounded-full border border-black/15"
                        style={{ backgroundColor: preset.swatchBg }}
                      />
                      <span>{preset.label}</span>
                    </button>
                  );
                })}
                <button
                  type="button"
                  aria-pressed={isEraserMode}
                  disabled={!editable}
                  onClick={() => {
                    setUserPickedTool(true);
                    setSelectedToolId('eraser');
                  }}
                  className={isEraserMode ? ANNOTATION_ACTIVE_BTN : ANNOTATION_ACTION_BTN}
                >
                  橡皮擦
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  disabled={!editable || undoStack.length === 0}
                  onClick={handleUndo}
                  className={ANNOTATION_ACTION_BTN}
                >
                  撤销
                </button>
                <button
                  type="button"
                  disabled={!editable || redoStack.length === 0}
                  onClick={handleRedo}
                  className={ANNOTATION_ACTION_BTN}
                >
                  重做
                </button>
                {confirmingClear ? (
                  <>
                    <button
                      type="button"
                      disabled={!editable}
                      onClick={() => {
                        setConfirmingClear(false);
                        commitUserStrokeChange([]);
                      }}
                      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-destructive bg-destructive px-2.5 py-1 text-xs font-medium text-destructive-foreground"
                    >
                      确认清空？
                    </button>
                    <button
                      type="button"
                      disabled={!editable}
                      onClick={() => setConfirmingClear(false)}
                      className={ANNOTATION_ACTION_BTN}
                    >
                      取消
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={!editable || !hasActiveStrokes}
                    onClick={() => setConfirmingClear(true)}
                    className={`${ANNOTATION_ACTION_BTN} text-destructive`}
                  >
                    清空
                  </button>
                )}
              </div>
            </div>
          ) : null}

          {readOnly && correctionState !== null ? (
            <div role="group" aria-label="历史圈画阶段" className="flex flex-wrap gap-2">
              {([
                ['scratch', '作答期圈画'],
                ['correction', '订正期圈画'],
              ] as const).map(([value, text]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={phase === value}
                  onClick={() => selectPhase(value)}
                  className={
                    phase === value
                      ? 'min-h-11 min-w-11 pointer-coarse:min-h-11 rounded-lg border border-primary bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground shadow-2xs transition-colors'
                      : `${ANNOTATION_ACTION_BTN} pointer-coarse:min-h-11`
                  }
                >
                  {text}
                </button>
              ))}
            </div>
          ) : null}
          {shown.kind === 'loading' || shown.kind === 'unavailable' ? <p role="status">{shown.message}</p> : null}
          {unplaced.length > 0 ? (
            <div className="space-y-2">
              <p>部分笔迹无法和当前题面定位，下面保留其原始画布坐标。</p>
              <KernelEvidenceCanvas
                width={QUESTION_INK_SIZE} height={QUESTION_INK_SIZE} label="未定位的原始圈画" adaptToTheme
                className="block aspect-square w-full rounded border"
                strokes={unplaced}
              />
            </div>
          ) : null}
          {shown.kind === 'historical' ? (
            <div className="space-y-2">
              <p>{baseStatus === 'error' ? '旧稿原底图无法显示。'
                : historicalEditable && baseStatus === 'ready' ? '旧稿原底图 · 可续写' : '旧稿原底图 · 只读回看'}</p>
              <div className="relative w-full" style={{ aspectRatio: shown.source.base.width + '/' + shown.source.base.height }}>
                <img
                  className="absolute inset-0 h-full w-full"
                  src={'data:image/png;base64,' + shown.source.base.pngBase64}
                  alt="旧稿题干原底图"
                  onLoad={(e) => setBaseStatus(e.currentTarget.naturalWidth === shown.source.base.width &&
                    e.currentTarget.naturalHeight === shown.source.base.height ? 'ready' : 'error')}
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
          {marks.length > 0 ? (
            <ul className="space-y-1.5">
              {marks.map((mark) => <li key={mark.id}>[{MARK_KIND_LABELS[mark.kind]}] {mark.note ?? ''}</li>)}
            </ul>
          ) : shown.kind === 'native' && readOnly && shown.strokes.length === 0 ? <p>本题没有保存题干圈画。</p> : null}
          {shown.kind === 'native' && !readOnly ? (
            <form className="flex gap-2" onSubmit={(event) => {
              event.preventDefault();
              const note = noteText.trim();
              if (!editable || !note) return;
              const nextMarks: AnnotationMark[] = [...shown.marks, {
                id: crypto.randomUUID(), kind: 'callout', range: [0, note.length], note,
              }];
              void save({ draft: { ...shown, marks: nextMarks }, note: true, mutationId: crypto.randomUUID(),
                payload: { anchorTargetId: shown.anchor, marks: nextMarks } });
            }}>
              <input
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
                placeholder="记下题干关键条件或审题提醒…"
                className="min-h-11 min-w-0 flex-1 rounded-lg border border-[var(--border-control)] bg-card px-3 py-1.5"
              />
              <button
                type="submit"
                disabled={!editable || !noteText.trim()}
                className="min-h-11 rounded-lg bg-primary px-3 text-primary-foreground disabled:opacity-50"
              >
                保存批注
              </button>
            </form>
          ) : null}
          {status ? <p role="status">{status}</p> : null}
          {localSaved !== undefined && pending ? (
            <p role="status">{localSaved ? '本机已存 · 待云端确认' : '本机未能保存 · 待云端确认'}</p>
          ) : null}
          {pending && !saving && !readOnly ? (
            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => void save(pending, state.kind === 'native' ? state : undefined)}
                className={ANNOTATION_ACTION_BTN}
              >
                重试保存圈画
              </button>
              <button
                type="button"
                onClick={() => {
                  discardNext.current = true;
                  setRetry(value => value + 1);
                }}
                className={ANNOTATION_ACTION_BTN}
              >
                放弃本机改动并重新读取云端圈画
              </button>
            </div>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
