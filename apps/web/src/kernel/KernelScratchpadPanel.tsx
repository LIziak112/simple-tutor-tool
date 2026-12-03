import type { RunId } from '@learning-kernel/core';
import { noteDocSchema, scratchEvidenceSchema, writeKernelScratchDraftSchema, type NoteDoc, type ScratchEvidence } from '@tutor/contract';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { KernelEvidenceCanvas, type EvidenceStroke } from './KernelAnnotationPanel.js';

const studentEvidenceProjection = z.object({
  ok: z.literal(true),
  data: z.object({
    runId: z.string(),
    questionFacts: z.array(z.object({ nodeId: z.string(), scratchEvidence: scratchEvidenceSchema.optional() })),
  }),
});

export function useStudentScratchEvidence(runId: RunId, deliveryKey: string | null) {
  const [evidence, setEvidence] = useState<ReadonlyMap<string, ScratchEvidence>>();
  const [error, setError] = useState(false);
  useEffect(() => {
    if (deliveryKey === null) return;
    const ac = new AbortController();
    setError(false);
    void fetch('/api/student/attempts/' + encodeURIComponent(runId) + '/context', {
      headers: { 'x-portal': 'student' }, credentials: 'include', signal: ac.signal,
    }).then(async (response) => {
      if (response.status === 404) return; // Standalone runs need not have a host attempt record.
      if (!response.ok) throw new Error('Attempt evidence unavailable');
      const { data } = studentEvidenceProjection.parse(await response.json());
      if (data.runId !== runId) throw new Error('Attempt evidence belongs to another run');
      if (ac.signal.aborted) return;
      const byNode = new Map<string, ScratchEvidence>();
      for (const question of data.questionFacts) {
        if (question.scratchEvidence) byNode.set(question.nodeId, question.scratchEvidence);
      }
      setEvidence(byNode);
    }).catch(() => {
      if (!ac.signal.aborted) setError(true);
    });
    return () => ac.abort();
  }, [runId, deliveryKey]);
  return { evidence, error };
}

function paperStyle(document: NoteDoc) {
  return {
    aspectRatio: '1000/' + document.paperHeightLogical,
    backgroundColor: 'var(--paper-surface, #f1efe9)',
    backgroundImage: document.background === 'white' ? 'none' : document.background === 'line'
      ? 'linear-gradient(to bottom, #0002 1px, transparent 1px)'
      : 'linear-gradient(to bottom, #0002 1px, transparent 1px), linear-gradient(to right, #0002 1px, transparent 1px)',
    backgroundSize: '2% ' + 2000 / document.paperHeightLogical + '%',
  };
}

export function KernelSealedScratchpad({ evidence }: { readonly evidence: ScratchEvidence }) {
  switch (evidence.state) {
    case 'none':
      return <p className="text-xs text-muted-foreground">随交演算纸 · 提交时未使用</p>;
    case 'missing':
      return <p className="text-xs text-destructive">随交演算纸 · 历史原稿缺失</p>;
    case 'legacy_unverified':
      return <p className="text-xs text-muted-foreground">随交演算纸 · 历史未核验</p>;
    case 'frozen':
      return (
        <details className="rounded-lg border border-[var(--border-hairline)] p-3 text-xs">
          <summary className="cursor-pointer font-medium">
            随交演算纸 · 已封存 v{evidence.revision} · 只读回看
          </summary>
          <div className="mt-2 w-full overflow-hidden rounded-md" style={paperStyle(evidence.document)}>
            <KernelEvidenceCanvas
              width={evidence.document.ink.width}
              height={evidence.document.paperHeightLogical}
              strokes={evidence.document.ink.strokes}
              label="已封存演算纸原稿"
              className="block h-full w-full"
            />
          </div>
        </details>
      );
  }
}

const cloudRead = z.object({
  ok: z.literal(true),
  value: z.object({ revision: z.number().int().nonnegative(), document: noteDocSchema.nullable() }),
});
const cloudWrite = z.object({
  ok: z.literal(true),
  value: z.object({ status: z.literal('saved'), newRevision: z.number().int().positive() }),
});
const localVersion = z.object({
  revision: z.number().int().nonnegative(),
  document: noteDocSchema,
  mutationId: writeKernelScratchDraftSchema.shape.mutationId.optional(),
});
type LocalVersion = z.infer<typeof localVersion>;

const blankPaper: NoteDoc = { version: 1, ink: { width: 1000, strokes: [] }, paperHeightLogical: 400, background: 'grid' };

export function KernelScratchpadPanel({
  runId, nodeId, scope, inputEnabled, onSettling,
}: {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly scope: string | undefined;
  readonly inputEnabled: boolean;
  readonly onSettling: ((pending: Promise<void>) => void) | undefined;
}) {
  const url = '/api/v3/scratch-drafts/' + encodeURIComponent(runId) + '/' + encodeURIComponent(nodeId);
  const key = scope ? 'ownclass:scratchpad:v1:' + JSON.stringify([scope, nodeId]) : undefined;
  const [current, setCurrent] = useState<LocalVersion>();
  const [localSaved, setLocalSaved] = useState<boolean>();
  const [syncStatus, setSyncStatus] = useState<'idle' | 'syncing' | 'offline' | 'failed' | 'conflict'>('idle');
  const [limitError, setLimitError] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const localReadError = useRef(false);
  const localSnapshot = useRef<string | null>(null);

  function persistLocal(version: LocalVersion): boolean {
    if (!key || localReadError.current) return false;
    try {
      if (window.localStorage.getItem(key) !== localSnapshot.current) return false;
      const serialized = JSON.stringify(version);
      window.localStorage.setItem(key, serialized);
      localSnapshot.current = serialized;
      return true;
    } catch {
      return false;
    }
  }

  useEffect(() => {
    const ac = new AbortController();
    controller.current = ac;
    inFlight.current = false;
    localReadError.current = false;
    localSnapshot.current = null;
    setCurrent(undefined);
    setLocalSaved(undefined);
    setSyncStatus('idle');
    setLimitError(false);
    let local: LocalVersion | undefined;
    try {
      const raw = key ? window.localStorage.getItem(key) : null;
      localSnapshot.current = raw;
      if (raw !== null) local = localVersion.parse(JSON.parse(raw));
    } catch {
      localReadError.current = true;
      setLocalSaved(false);
    }
    function localIsCurrent() {
      try {
        return Boolean(key && window.localStorage.getItem(key) === localSnapshot.current);
      } catch {
        return false;
      }
    }
    window.addEventListener('storage', (event) => {
      if (key && (event.key === key || event.key === null) && event.newValue !== localSnapshot.current) setLocalSaved(false);
    }, { signal: ac.signal });
    void (async () => {
      try {
        const response = await fetch(url, {
          headers: { 'x-portal': 'student' }, credentials: 'include',
          signal: AbortSignal.any([ac.signal, AbortSignal.timeout(8000)]),
        });
        if (!response.ok) throw new Error('Scratch draft unavailable');
        const { value } = cloudRead.parse(await response.json());
        if (ac.signal.aborted) return;
        const sameDoc = value.document && local && JSON.stringify(value.document) === JSON.stringify(local.document);
        if (local?.mutationId && !sameDoc) {
          setLocalSaved(localIsCurrent());
          setCurrent(local);
          if (value.revision !== local.revision) setSyncStatus('conflict');
          return;
        }
        const confirmed = { revision: value.revision, document: value.document ?? blankPaper };
        if (!localReadError.current && (value.document || local)) setLocalSaved(persistLocal(confirmed));
        setCurrent(confirmed);
      } catch {
        if (ac.signal.aborted) return;
        setCurrent(local ?? { revision: 0, document: blankPaper });
        if (local) setLocalSaved(localIsCurrent());
        setSyncStatus(navigator.onLine ? 'failed' : 'offline');
      }
    })();
    return () => ac.abort();
  }, [key, url]);

  function sync(version: LocalVersion) {
    const ac = controller.current;
    if (!ac || ac.signal.aborted || inFlight.current || !version.mutationId || !inputEnabled) return;
    inFlight.current = true;
    setSyncStatus('syncing');
    const pending = (async () => {
      try {
        const response = await fetch(url, {
          method: 'PUT', headers: { 'content-type': 'application/json', 'x-portal': 'student' },
          credentials: 'include', signal: AbortSignal.any([ac.signal, AbortSignal.timeout(8000)]),
          body: JSON.stringify({ expectedRevision: version.revision, mutationId: version.mutationId, document: version.document }),
        });
        if (ac.signal.aborted) return;
        if (response.status === 409) {
          setSyncStatus('conflict');
          return;
        }
        if (!response.ok) throw new Error('Scratch draft save failed');
        const { value } = cloudWrite.parse(await response.json());
        if (ac.signal.aborted) return;
        const confirmed = { revision: value.newRevision, document: version.document };
        setLocalSaved(persistLocal(confirmed));
        setCurrent(confirmed);
        setSyncStatus('idle');
      } catch {
        if (!ac.signal.aborted) setSyncStatus(navigator.onLine ? 'failed' : 'offline');
      } finally {
        if (!ac.signal.aborted) inFlight.current = false;
      }
    })();
    onSettling?.(pending);
  }

  function change(strokes: NoteDoc['ink']['strokes']) {
    if (!current || inFlight.current || !inputEnabled) return;
    const parsed = noteDocSchema.safeParse({ ...current.document, ink: { ...current.document.ink, strokes } });
    if (!parsed.success) {
      setLimitError(true);
      return;
    }
    setLimitError(false);
    const version = { revision: current.revision, document: parsed.data, mutationId: crypto.randomUUID() };
    setCurrent(version);
    setLocalSaved(persistLocal(version));
    sync(version);
  }

  if (!current) return <p role="status" className="text-xs">正在读取本题演算纸…</p>;

  const doc = current.document;
  const writable = inputEnabled && syncStatus !== 'syncing';
  const cloudReceipt = syncStatus === 'syncing' ? '正在同步云端…'
    : syncStatus === 'conflict' ? '云端版本已更新 · 本稿待确认'
    : current.mutationId ? (syncStatus === 'offline' ? '离线待云端确认' : '待云端确认')
    : current.revision > 0 && syncStatus === 'idle' ? '云端已确认 v' + current.revision
    : syncStatus === 'offline' || syncStatus === 'failed' ? '当前无法核对云端' : '尚无云端稿';
  const localReceipt = localSaved === false ? '本机保存未确认'
    : localSaved ? '本机已存' : '本机尚无草稿';

  return (
    <section aria-label="本题独立演算纸" className="space-y-2 rounded-xl border border-[var(--border-hairline)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-medium">本题独立演算纸</span>
        <p role="status">{localReceipt} · {cloudReceipt}</p>
      </div>
      {current.mutationId ? <p className="text-xs text-muted-foreground">提交时仅封存云端已确认的版本。</p> : null}
      {limitError ? <p role="alert" className="text-xs">本题演算纸已达笔迹上限。</p> : null}
      <div className="flex flex-wrap gap-3 text-xs">
        <button type="button" disabled={!writable || doc.ink.strokes.length === 0} onClick={() => change(doc.ink.strokes.slice(0, -1))}>
          撤销演算纸末笔
        </button>
        {current.mutationId && syncStatus !== 'conflict' ? (
          <button type="button" disabled={!writable} onClick={() => sync(current)}>重试同步演算纸</button>
        ) : null}
      </div>
      <div className="w-full overflow-hidden rounded-md border" style={paperStyle(doc)}>
        <KernelEvidenceCanvas
          width={doc.ink.width} height={doc.paperHeightLogical}
          strokes={doc.ink.strokes} label="独立演算纸画布" className="block h-full w-full"
          onStroke={writable ? (stroke: EvidenceStroke) => change([
            ...doc.ink.strokes, { ...stroke, points: [...stroke.points], id: crypto.randomUUID() },
          ]) : undefined}
        />
      </div>
    </section>
  );
}
