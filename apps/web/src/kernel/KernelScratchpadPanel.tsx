import type { RunId } from '@learning-kernel/core';
import {
  noteDocSchema,
  scratchEvidenceSchema,
  submittedInkStateSchema,
  writeKernelScratchDraftSchema,
  type NoteDoc,
  type ScratchEvidence,
} from '@tutor/contract';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { KernelEvidenceCanvas } from '@/features/ink/components/ink-evidence-canvas';
import { usePwaUpdateGuard } from '@/lib/pwa-update-safety';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';
import { KernelNoteScratchpad, type ScratchpadLayoutMode } from './KernelNoteScratchpad.js';

const SCRATCH_ACTION_BTN =
  'min-h-11 rounded-lg border border-[var(--border-control)] bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50';

const submittedQuestionEvidence = z.object({
  nodeId: z.string(),
  scratchEvidence: scratchEvidenceSchema.optional(),
  inkState: submittedInkStateSchema.optional(),
  ink: z.object({ documentUrl: z.string() }).nullish(),
});

const studentEvidenceProjection = z.object({
  ok: z.literal(true),
  data: z.object({
    runId: z.string(),
    questionFacts: z.array(submittedQuestionEvidence),
  }),
});

export function useStudentSubmittedEvidence(runId: RunId, deliveryKey: string | null) {
  const [evidence, setEvidence] = useState<ReadonlyMap<string, z.infer<typeof submittedQuestionEvidence>>>();
  const [error, setError] = useState(false);
  useEffect(() => {
    if (deliveryKey === null) return;
    const ac = new AbortController();
    setError(false);
    void fetch('/api/student/attempts/' + encodeURIComponent(runId) + '/context', {
      headers: { 'x-portal': 'student' }, credentials: 'include', signal: ac.signal,
    }).then(async (response) => {
      if (response.status === 404) return;
      if (!response.ok) throw new Error('Attempt evidence unavailable');
      const { data } = studentEvidenceProjection.parse(await response.json());
      if (data.runId !== runId) throw new Error('Attempt evidence belongs to another run');
      if (ac.signal.aborted) return;
      setEvidence(new Map(data.questionFacts.map(question => [question.nodeId, question])));
    }).catch(() => {
      if (!ac.signal.aborted) setError(true);
    });
    return () => ac.abort();
  }, [runId, deliveryKey]);
  return useMemo(() => ({ evidence, error }), [evidence, error]);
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

export function scratchDraftKey(scope: string, nodeId: string) {
  return 'ownclass:scratchpad:v1:' + JSON.stringify([scope, nodeId]);
}

export function readStoredScratchStrokeCount(scope: string | undefined, nodeId: string): number {
  if (!scope) return 0;
  try {
    const raw = inkDraftVault.readSync(scratchDraftKey(scope, nodeId));
    if (!raw) return 0;
    const parsed = localVersion.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.document.ink.strokes.length : 0;
  } catch {
    return 0;
  }
}

function scratchDraftUrl(runId: RunId, nodeId: string) {
  return '/api/v3/scratch-drafts/' + encodeURIComponent(runId) + '/' + encodeURIComponent(nodeId);
}

async function readCloud(url: string, signal: AbortSignal): Promise<LocalVersion> {
  const response = await fetch(url, {
    headers: { 'x-portal': 'student' }, credentials: 'include', signal,
  });
  if (!response.ok) throw new Error('Scratch draft unavailable');
  const { value } = cloudRead.parse(await response.json());
  return { revision: value.revision, document: value.document ?? blankPaper };
}

async function writeCloud(url: string, version: LocalVersion, signal: AbortSignal) {
  const response = await fetch(url, {
    method: 'PUT', headers: { 'content-type': 'application/json', 'x-portal': 'student' },
    credentials: 'include', signal,
    body: JSON.stringify({ expectedRevision: version.revision, mutationId: version.mutationId, document: version.document }),
  });
  if (response.status === 409) return { conflict: await readCloud(url, signal) };
  if (!response.ok) throw new Error('Scratch draft save failed');
  const { value } = cloudWrite.parse(await response.json());
  return { revision: value.newRevision };
}

export async function flushStoredScratchpad(runId: RunId, nodeId: string, scope: string): Promise<boolean> {
  try {
    await inkDraftVault.ensureHydrated();
    const key = scratchDraftKey(scope, nodeId);
    const raw = inkDraftVault.readSync(key);
    if (raw === undefined) return true;
    const version = localVersion.parse(JSON.parse(raw));
    if (!version.mutationId) return true;
    const result = await writeCloud(scratchDraftUrl(runId, nodeId), version, AbortSignal.timeout(8_000));
    const revision = result.revision ?? (JSON.stringify(result.conflict?.document) === JSON.stringify(version.document)
      ? result.conflict?.revision : undefined);
    if (revision === undefined || inkDraftVault.readSync(key) !== raw) return false;
    return await inkDraftVault.write(key, JSON.stringify({ revision, document: version.document }));
  } catch {
    return false;
  }
}

export function KernelScratchpadPanel({
  runId,
  nodeId,
  scope,
  inputEnabled,
  onSettling,
  layout: controlledLayout,
  onLayoutChange,
  onStrokeCountChange,
  stemPreview,
}: {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly scope: string | undefined;
  readonly inputEnabled: boolean;
  readonly onSettling: ((flush: (() => Promise<boolean>) | undefined) => void) | undefined;
  readonly layout?: ScratchpadLayoutMode | undefined;
  readonly onLayoutChange?: ((mode: ScratchpadLayoutMode) => void) | undefined;
  readonly onStrokeCountChange?: ((count: number) => void) | undefined;
  readonly stemPreview?: ReactNode | undefined;
}) {
  const url = scratchDraftUrl(runId, nodeId);
  const key = scope ? scratchDraftKey(scope, nodeId) : undefined;
  const [current, setCurrent] = useState<LocalVersion>();
  const [localSaved, setLocalSaved] = useState<boolean>();
  const [syncStatus, setSyncStatus] = useState<'idle' | 'syncing' | 'offline' | 'failed' | 'conflict'>('idle');
  const [limitError, setLimitError] = useState(false);
  const [uncontrolledLayout, setUncontrolledLayout] = useState<ScratchpadLayoutMode>('bottom');
  const effectiveLayout = controlledLayout ?? uncontrolledLayout;

  const controller = useRef<AbortController | null>(null);
  const live = useRef<LocalVersion>(undefined);
  const draftRead = useRef<Promise<void>>(undefined);
  const inFlight = useRef<Promise<boolean>>(undefined);
  const conflict = useRef<LocalVersion>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const localReadError = useRef(false);
  const localSnapshot = useRef<string | null>(null);
  const onStrokeCountChangeRef = useRef(onStrokeCountChange);
  onStrokeCountChangeRef.current = onStrokeCountChange;

  function update(version: LocalVersion | undefined) {
    live.current = version;
    setCurrent(version);
    if (version) {
      onStrokeCountChangeRef.current?.(version.document.ink.strokes.length);
    }
  }

  async function persistLocal(version: LocalVersion): Promise<boolean> {
    if (!key || localReadError.current) return false;
    const currentStored = inkDraftVault.readSync(key) ?? null;
    if (currentStored !== localSnapshot.current) return false;
    const serialized = JSON.stringify(version);
    localSnapshot.current = serialized;
    const ok = await inkDraftVault.write(key, serialized);
    return ok;
  }

  useEffect(() => {
    const ac = new AbortController();
    controller.current = ac;
    inFlight.current = undefined;
    conflict.current = undefined;
    localReadError.current = false;
    localSnapshot.current = null;
    update(undefined);
    setLocalSaved(undefined);
    setSyncStatus('idle');
    setLimitError(false);

    const unsubscribeExternal = inkDraftVault.subscribeExternalChanges((changedKey, newValue) => {
      if (key && (changedKey === key || changedKey === null) && newValue !== localSnapshot.current) {
        setLocalSaved(false);
      }
    });

    function localIsCurrent() {
      return Boolean(key && (inkDraftVault.readSync(key) ?? null) === localSnapshot.current);
    }

    draftRead.current = (async () => {
      let local: LocalVersion | undefined;
      try {
        await inkDraftVault.ensureHydrated();
        if (ac.signal.aborted) return;
        const raw = key ? (inkDraftVault.readSync(key) ?? null) : null;
        localSnapshot.current = raw;
        if (raw !== null) local = localVersion.parse(JSON.parse(raw));
      } catch {
        localReadError.current = true;
        setLocalSaved(false);
      }
      if (ac.signal.aborted) return;
      try {
        const value = await readCloud(url, AbortSignal.any([ac.signal, AbortSignal.timeout(8_000)]));
        if (ac.signal.aborted) return;
        const sameDoc = value.document && local && JSON.stringify(value.document) === JSON.stringify(local.document);
        if (local?.mutationId && !sameDoc) {
          setLocalSaved(localIsCurrent());
          update(local);
          if (value.revision !== local.revision) {
            conflict.current = value;
            setSyncStatus('conflict');
          } else {
            timer.current = setTimeout(() => { void flush(); }, 300);
          }
          return;
        }
        const confirmed = value;
        if (!localReadError.current && (value.document || local)) {
          const ok = await persistLocal(confirmed);
          if (!ac.signal.aborted) setLocalSaved(ok);
        }
        if (!ac.signal.aborted) update(confirmed);
      } catch {
        if (ac.signal.aborted) return;
        update(local ?? { revision: 0, document: blankPaper });
        if (local) setLocalSaved(localIsCurrent());
        setSyncStatus(navigator.onLine ? 'failed' : 'offline');
      }
    })();

    const retry = () => { if (live.current?.mutationId) void flush(); };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (key) inkDraftVault.flushSyncOnTeardown(key);
        retry();
      }
    };
    window.addEventListener('online', retry, { signal: ac.signal });
    document.addEventListener('visibilitychange', onVisibility, { signal: ac.signal });
    return () => {
      if (key) inkDraftVault.flushSyncOnTeardown(key);
      unsubscribeExternal();
      ac.abort();
      clearTimeout(timer.current);
    };
  }, [key, url]);

  async function flush(): Promise<boolean> {
    clearTimeout(timer.current);
    timer.current = undefined;
    const ac = controller.current;
    if (!ac || ac.signal.aborted) return false;
    await draftRead.current;
    if (ac.signal.aborted || conflict.current) return false;
    if (inFlight.current) return inFlight.current;
    if (!live.current?.mutationId) return true;
    setSyncStatus('syncing');
    const pending = (async () => {
      try {
        while (live.current?.mutationId) {
          const version = live.current;
          const result = await writeCloud(url, version, AbortSignal.any([ac.signal, AbortSignal.timeout(8_000)]));
          if (ac.signal.aborted) return false;
          let revision = result.revision;
          if (result.conflict) {
            if (JSON.stringify(result.conflict.document) !== JSON.stringify(version.document)) {
              conflict.current = result.conflict;
              setSyncStatus('conflict');
              return false;
            }
            revision = result.conflict.revision;
          }
          if (revision === undefined) return false;
          const next = live.current !== version && live.current
            ? { ...live.current, revision }
            : { revision, document: version.document };
          update(next);
          const ok = await persistLocal(next);
          if (!ac.signal.aborted) setLocalSaved(ok);
        }
        setSyncStatus('idle');
        return true;
      } catch {
        if (!ac.signal.aborted) setSyncStatus(navigator.onLine ? 'failed' : 'offline');
        return false;
      } finally {
        if (!ac.signal.aborted) inFlight.current = undefined;
      }
    })();
    inFlight.current = pending;
    return pending;
  }

  useEffect(() => {
    onSettling?.(flush);
    return () => onSettling?.(undefined);
  }, [onSettling, url, key]);

  usePwaUpdateGuard(
    async () => {
      if (!inputEnabled || !key) return;
      await draftRead.current;
      if (localReadError.current) throw new Error('演算纸本机草稿读取失败，请保持页面打开并重试');
      if (conflict.current) throw new Error('演算纸存在云端版本冲突，请先选择保留版本再更新');
      if (live.current && !(await persistLocal(live.current))) {
        throw new Error('演算纸本机保存未完成，请保持页面打开并重试');
      }
      if (timer.current || inFlight.current || live.current?.mutationId) {
        await flush();
        if (conflict.current) throw new Error('演算纸存在云端版本冲突，请先选择保留版本再更新');
      }
    },
    key ?? `${runId}:${nodeId}`,
  );

  function resolve(useLocal: boolean) {
    const remote = conflict.current;
    if (!remote || !live.current) return;
    conflict.current = undefined;
    const version = useLocal ? { ...live.current, revision: remote.revision, mutationId: crypto.randomUUID() } : remote;
    update(version);
    void persistLocal(version).then((ok) => {
      if (!controller.current?.signal.aborted) setLocalSaved(ok);
    });
    setSyncStatus('idle');
    if (useLocal) void flush();
  }

  function applyDocEdit(updater: (currentDoc: NoteDoc) => NoteDoc) {
    const latest = live.current;
    if (!latest || !inputEnabled) return;
    const parsed = noteDocSchema.safeParse(updater(latest.document));
    if (!parsed.success) {
      setLimitError(true);
      return;
    }
    setLimitError(false);
    const version = { revision: latest.revision, document: parsed.data, mutationId: crypto.randomUUID() };
    update(version);
    void persistLocal(version).then((ok) => {
      if (!controller.current?.signal.aborted) setLocalSaved(ok);
    });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { void flush(); }, 300);
  }

  if (!current) return <p role="status" className="text-xs">正在读取本题演算纸…</p>;

  const writable = inputEnabled;
  const cloudReceipt = syncStatus === 'syncing' ? '正在同步云端…'
    : syncStatus === 'conflict' ? '云端版本已更新 · 本稿待确认'
    : current.mutationId ? (syncStatus === 'offline' ? '离线待云端确认' : '待云端确认')
    : current.revision > 0 && syncStatus === 'idle' ? '云端已确认 v' + current.revision
    : syncStatus === 'offline' || syncStatus === 'failed' ? '当前无法核对云端' : '尚无云端稿';
  const localReceipt = localSaved === false ? '本机保存未确认'
    : localSaved ? '本机已存' : '本机尚无草稿';

  const handleLayoutChange = (next: ScratchpadLayoutMode) => {
    if (controlledLayout === undefined) setUncontrolledLayout(next);
    onLayoutChange?.(next);
  };

  const actionSlot = syncStatus === 'conflict' ? (
    <div className="flex flex-wrap gap-2 text-xs">
      <button type="button" disabled={!writable} onClick={() => resolve(false)} className={SCRATCH_ACTION_BTN}>采用云端演算纸</button>
      <button type="button" disabled={!writable} onClick={() => resolve(true)} className={SCRATCH_ACTION_BTN}>用本机演算纸覆盖云端</button>
    </div>
  ) : current.mutationId ? (
    <div className="flex flex-wrap gap-2 text-xs">
      <button type="button" disabled={!writable || syncStatus === 'syncing'} onClick={() => void flush()} className={SCRATCH_ACTION_BTN}>重试同步演算纸</button>
    </div>
  ) : null;

  return (
    <KernelNoteScratchpad
      document={current.document}
      inputEnabled={writable}
      layout={effectiveLayout}
      onLayoutChange={handleLayoutChange}
      onDocumentChange={applyDocEdit}
      stemPreview={stemPreview}
      statusNode={<p role="status" className="text-muted-foreground">{localReceipt} · {cloudReceipt}</p>}
      actionSlot={actionSlot}
      limitError={limitError}
      hasPendingMutation={Boolean(current.mutationId)}
    />
  );
}
