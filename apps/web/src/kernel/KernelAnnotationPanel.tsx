import { computeJcsDigest, type RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import {
  annotationDocSchema,
  historicalAnnotationSchema,
  type AnnotationDoc,
  type HistoricalAnnotation,
} from '@tutor/contract';
import { type PointerEvent, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { z } from 'zod';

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
type NativeStroke = z.infer<typeof nativeStrokeSchema> & { placement?: InkPlacement | undefined };

const textDraftSchema = z.strictObject({ anchorTargetId: z.string().min(1), marks: z.array(markSchema) });
const extensionDraftSchema = z.strictObject({
  anchorTargetId: z.string().min(1), marks: z.array(nativeStrokeSchema).min(1),
});
const inkDraftSchema = z.strictObject({
  anchorTargetId: z.string().min(1),
  logicalWidth: z.literal(1000).optional(),
  marks: z.array(markSchema).optional(),
  strokes: z.array(nativeStrokeSchema.extend({ placement: placementSchema.optional() })),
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

export type EvidencePoint = { x: number; y: number; p: number; t: number };
export interface EvidenceStroke {
  readonly tool: 'pen' | 'highlighter';
  readonly color: string;
  readonly weight: number;
  readonly points: readonly EvidencePoint[];
}

/** Canvas uses the document's coordinate domain, including an archived PNG's pixel dimensions. */
export function KernelEvidenceCanvas({
  width, height, strokes, label, className, onStroke, weight = 6,
}: {
  readonly width: number;
  readonly height: number;
  readonly strokes: readonly EvidenceStroke[];
  readonly label: string;
  readonly className: string;
  readonly onStroke?: ((stroke: EvidenceStroke) => void) | undefined;
  readonly weight?: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const gesture = useRef<{ pointer: number; startedAt: number; points: EvidencePoint[] } | null>(null);

  function paint(live?: EvidenceStroke) {
    const ctx = ref.current?.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const stroke of live ? [...strokes, live] : strokes) {
      const [first, ...rest] = stroke.points;
      if (!first) continue;
      ctx.strokeStyle = ctx.fillStyle = stroke.color;
      ctx.globalAlpha = stroke.tool === 'highlighter' ? 0.35 : 1;
      ctx.lineWidth = stroke.weight;
      ctx.beginPath();
      if (rest.length === 0) {
        ctx.arc(first.x, first.y, stroke.weight / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.moveTo(first.x, first.y);
        for (const point of rest) ctx.lineTo(point.x, point.y);
        ctx.stroke();
      }
    }
  }

  useEffect(() => {
    if (!onStroke) gesture.current = null;
    paint();
  });

  function point(e: PointerEvent<HTMLCanvasElement>, startedAt: number): EvidencePoint {
    const box = e.currentTarget.getBoundingClientRect();
    const clamp = (n: number) => Math.max(0, Math.min(1, n));
    return {
      x: width * clamp((e.clientX - box.left) / box.width),
      y: height * clamp((e.clientY - box.top) / box.height),
      p: e.pressure > 0 ? e.pressure : 0.5,
      t: Math.max(0, Math.round(e.timeStamp - startedAt)),
    };
  }

  const ink = (points: EvidencePoint[]): EvidenceStroke => ({ tool: 'pen', color: '#1d4ed8', weight, points });

  return (
    <canvas
      ref={ref}
      role="img"
      aria-label={label}
      className={className}
      width={width}
      height={height}
      data-stroke-count={strokes.filter((stroke) => stroke.points.length > 0).length}
      style={{ pointerEvents: onStroke ? 'auto' : 'none', touchAction: onStroke ? 'none' : undefined }}
      onPointerDown={onStroke ? (e) => {
        if (!e.isPrimary || e.button !== 0 || gesture.current) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const points = [point(e, e.timeStamp)];
        gesture.current = { pointer: e.pointerId, startedAt: e.timeStamp, points };
        paint(ink(points));
      } : undefined}
      onPointerMove={onStroke ? (e) => {
        const live = gesture.current;
        if (!live || live.pointer !== e.pointerId || live.points.length >= 1999) return;
        live.points.push(point(e, live.startedAt));
        paint(ink(live.points));
      } : undefined}
      onPointerUp={onStroke ? (e) => {
        const live = gesture.current;
        if (!live || live.pointer !== e.pointerId) return;
        gesture.current = null;
        if (live.points.length > 1) live.points.push(point(e, live.startedAt));
        onStroke(ink(live.points));
      } : undefined}
      onLostPointerCapture={(e) => {
        if (gesture.current?.pointer !== e.pointerId) return;
        gesture.current = null;
        paint();
      }}
    />
  );
}

const QUESTION_INK_SIZE = 1000;

export function questionInkAnchor(
  item: { readonly itemId: string },
  kind: 'stem' | 'option',
  content: string,
  duplicate = 0,
): string {
  return computeJcsDigest([item.itemId, kind, content, duplicate]);
}

export function optionInkAnchor(
  item: Parameters<typeof questionInkAnchor>[0],
  options: readonly string[],
  index: number,
): string | undefined {
  const text = options[index];
  if (text === undefined) return undefined;
  const duplicate = options.slice(0, index).filter((option) => option === text).length;
  return questionInkAnchor(item, 'option', text, duplicate);
}

function measureAnchors(target: HTMLElement): InkPlacement[] {
  const box = target.getBoundingClientRect();
  if (!(box.width > 0 && box.height > 0)) return [];
  const scaleX = QUESTION_INK_SIZE / box.width;
  const scaleY = QUESTION_INK_SIZE / box.height;
  const elements = Array.from(target.querySelectorAll<HTMLElement>('[data-question-ink-anchor]'));
  const counts = new Map<string, number>();
  for (const element of elements) {
    const key = element.dataset['questionInkAnchor'];
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return elements.flatMap((element) => {
    const key = element.dataset['questionInkAnchor'];
    const rect = element.getBoundingClientRect();
    if (!key || counts.get(key) !== 1 || rect.width <= 0 || rect.height <= 0) return [];
    return [{
      key, x: (rect.left - box.left) * scaleX, y: (rect.top - box.top) * scaleY,
      width: rect.width * scaleX, height: rect.height * scaleY,
    }];
  });
}

function useQuestionInkPlacements(target: HTMLElement | null) {
  const [placements, setPlacements] = useState<readonly InkPlacement[]>([]);
  useEffect(() => {
    if (!target) return;
    const measure = () => setPlacements(measureAnchors(target));
    const resize = new ResizeObserver(measure);
    resize.observe(target);
    for (const anchor of target.querySelectorAll('[data-question-ink-anchor]')) resize.observe(anchor);
    window.addEventListener('resize', measure);
    measure();
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [target]);
  return placements;
}

/** Anchor each complete stroke to the content enclosing the centre of its bounds. */
function choosePlacement(target: HTMLElement, stroke: EvidenceStroke): InkPlacement | undefined {
  const xs = stroke.points.map((point) => point.x);
  const ys = stroke.points.map((point) => point.y);
  const centreX = (Math.min(...xs) + Math.max(...xs)) / 2;
  const centreY = (Math.min(...ys) + Math.max(...ys)) / 2;
  return measureAnchors(target).find(({ x, y, width, height }) =>
    x <= centreX && centreX <= x + width && y <= centreY && centreY <= y + height);
}

function replayStroke(stroke: NativeStroke, destination?: InkPlacement): EvidenceStroke {
  const source = stroke.placement;
  return {
    weight: stroke.width, tool: stroke.tool, color: stroke.color,
    points: stroke.points.map(({ x, y, pressure, timestampMs }) => ({
      x: source && destination ? destination.x + (x - source.x) / source.width * destination.width : x,
      y: source && destination ? destination.y + (y - source.y) / source.height * destination.height : y,
      p: pressure, t: timestampMs,
    })),
  };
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
  const [state, setState] = useState<AnnotationState>({ kind: 'loading', message: '正在读取题干圈画…' });
  const [noteText, setNoteText] = useState('');
  const [status, setStatus] = useState('');
  const [baseStatus, setBaseStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [retry, setRetry] = useState(() => 0);
  const localKey = draftScope && !readOnly
    ? 'ownclass:question-ink:v1:' + JSON.stringify([draftScope, runId, nodeId])
    : undefined;
  const [pending, setPendingState] = useState<AnnotationChange | null>(null);
  const [localSaved, setLocalSaved] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const request = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const pendingRef = useRef<AnnotationChange | null>(null);
  const localCopy = useRef<{ key: string; raw: string | null } | null>(null);

  const setPending = useCallback((change: AnnotationChange | null) => {
    pendingRef.current = change;
    setPendingState(change);
  }, []);

  const remember = useCallback((confirmed: NativeDraft, unconfirmed?: PendingInk) => {
    const copy = localCopy.current;
    if (!copy || copy.key !== localKey) return false;
    try {
      // Leave newer edits from another tab alone, including after a slow cloud receipt.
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
    setPending(change);
    const localInk = Boolean(localKey && confirmed && change.draft.kind === 'native' && !change.note);
    if (localKey && confirmed && change.draft.kind === 'native' && !change.note) {
      setLocalSaved(remember(confirmed, { draft: change.draft, mutationId: change.mutationId }));
    }
    setSaving(true);
    setStatus('正在保存…');
    try {
      const result = await client.saveNodeAnnotation({
        runId, nodeId, mutationId: change.mutationId,
        expectedRevision: change.draft.revision, draft: change.payload,
      }, ac.signal);
      if (ac.signal.aborted) return;
      if (result.ok && result.value.status === 'saved') {
        const saved = { ...change.draft, revision: result.value.newRevision };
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
  }, [client, localKey, nodeId, readOnly, remember, runId, setPending]);

  useEffect(() => {
    const ac = new AbortController();
    request.current = ac;
    const unavailable = { kind: 'unavailable', message: '题干圈画暂时无法读取。' } as const;
    const oldPending = localKey && localCopy.current?.key === localKey ? pendingRef.current : null;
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
    const restored = oldPending?.draft.kind === 'native' && !oldPending.note
      ? oldPending
      : cached?.pending ? inkChange(cached.pending) : null;
    setState({ kind: 'loading', message: '正在读取题干圈画…' });
    setPending(null);
    setLocalSaved(undefined);
    setSaving(false);
    setStatus('');
    setBaseStatus('loading');
    locked.current = false;

    function showLocal() {
      if (ac.signal.aborted) return;
      if (!cached) {
        setState(unavailable);
        return;
      }
      setState(cached.confirmed);
      setPending(restored);
      if (restored) {
        setLocalSaved(restored.mutationId === cached.pending?.mutationId);
        setStatus('题干圈画保存失败。');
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
      setState(remote);
      if (remote.kind !== 'native') return;
      if (restored) {
        // The queued write retains its original revision, snapshot and mutation ID.
        // An older GET is only the confirmed view; it cannot replace the queued ink.
        void save(restored, remote);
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

  const shown = pending?.draft ?? state;
  const editable = active && !readOnly && !pending;
  const target = targetId ? document.getElementById(targetId) : null;
  const placements = useQuestionInkPlacements(shown.kind === 'native' ? target : null);
  const marks = shown.kind === 'native' ? shown.marks : [];
  const historicalEditable = shown.kind === 'historical' && shown.source.access === 'editable'
    && !shown.source.sealedAt && shown.source.layout !== null && !readOnly;

  function addNativeStroke(stroke: EvidenceStroke) {
    if (state.kind !== 'native') return;
    const placement = target ? choosePlacement(target, stroke) : undefined;
    const next: NativeStroke = {
      strokeId: crypto.randomUUID(), tool: stroke.tool, color: stroke.color, width: stroke.weight,
      points: stroke.points.map(({ x, y, p, t }) => ({ x, y, pressure: p, timestampMs: t })),
      ...(placement ? { placement } : {}),
    };
    void saveInk([...state.strokes, next]);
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
    const destinations = new Map(placements.map((placement) => [placement.key, placement]));
    for (const stroke of shown.strokes) {
      if (stroke.deleted) continue;
      const destination = stroke.placement && destinations.get(stroke.placement.key);
      if (destination) attached.push(replayStroke(stroke, destination));
      else unplaced.push(replayStroke(stroke));
    }
  }
  const nativeCanvas = shown.kind === 'native' && target && (editable || attached.length > 0) ? (
    <KernelEvidenceCanvas
      width={QUESTION_INK_SIZE} height={QUESTION_INK_SIZE} label="题干圈画画布"
      className="absolute inset-0 z-10 h-full w-full"
      strokes={attached} onStroke={editable ? addNativeStroke : undefined}
    />
  ) : null;

  return (
    <>
      {target && nativeCanvas ? createPortal(nativeCanvas, target) : null}
      {active ? (
        <section aria-label="题干圈画记录" className="mt-2 space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-card p-3.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">题干批注记录{marks.length > 0 ? '（' + marks.length + '）' : ''}</span>
            <button type="button" onClick={onClose} className="min-h-8 rounded-md px-2 text-muted-foreground">收起</button>
          </div>
          {shown.kind === 'loading' || shown.kind === 'unavailable' ? <p role="status">{shown.message}</p> : null}
          {unplaced.length > 0 ? (
            <div className="space-y-2">
              <p>部分笔迹无法和当前题面定位，下面保留其原始画布坐标。</p>
              <KernelEvidenceCanvas
                width={QUESTION_INK_SIZE} height={QUESTION_INK_SIZE} label="未定位的原始圈画"
                className="block aspect-video w-full rounded border"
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
                    width={shown.document.baseWidth} height={shown.document.baseHeight}
                    strokes={shown.document.strokes} label="旧稿圈画笔迹"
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
                className="min-h-9 min-w-0 flex-1 rounded-lg border border-[var(--border-control)] bg-card px-3 py-1.5"
              />
              <button type="submit" disabled={!editable || !noteText.trim()} className="min-h-9 rounded-lg bg-primary px-3 text-primary-foreground disabled:opacity-50">
                保存批注
              </button>
            </form>
          ) : null}
          {localKey && shown.kind === 'native' && shown.strokes.some(stroke => !stroke.deleted) ? (
            <button type="button" disabled={!editable} onClick={() => saveInk([])}>
              清除题干笔迹
            </button>
          ) : null}
          {status ? <p role="status">{status}</p> : null}
          {localSaved !== undefined && pending ? (
            <p role="status">{localSaved ? '本机已存 · 待云端确认' : '本机未能保存 · 待云端确认'}</p>
          ) : null}
          {pending && !saving && !readOnly ? (
            <div className="flex gap-3">
              <button type="button" onClick={() => void save(pending, state.kind === 'native' ? state : undefined)}>重试保存圈画</button>
              <button type="button" onClick={() => setRetry((value) => value + 1)}>重新读取圈画</button>
            </div>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
