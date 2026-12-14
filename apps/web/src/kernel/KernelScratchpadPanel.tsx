import type { RunId } from '@learning-kernel/core';
import {
  type NoteDoc, noteDocSchema, type ScratchEvidence,
  scratchEvidenceSchema, submittedInkStateSchema,
} from '@tutor/contract';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { KernelEvidenceCanvas } from '@/features/ink/components/ink-evidence-canvas';
import { useScratchpadLayoutPreference } from '@/features/practice-prefs/scratchpad-layout-store';
import { usePwaUpdateGuard } from '@/lib/pwa-update-safety';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';
import type { ScratchpadLayoutMode } from './KernelNoteScratchpad.js';
import { KernelScratchpadSurface } from './KernelScratchpadSurface.js';
import {
  flushStoredScratchpadWithCircuitBreaker,
  kernelEvidenceSyncLedger,
} from './kernel-evidence-sync-ledger.js';
import {
  BLANK_SCRATCHPAD_DOC, classifyScratchpadHttpFailure, parseStoredScratchpadVersion,
  repairNoteDoc, type ScratchpadDeniedKind, scratchDraftKey,
  type StoredScratchVersion, trimOversizedNoteDoc,
} from './scratchpad-doc-repair.js';

export { scratchDraftKey };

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
  data: z.object({ runId: z.string(), questionFacts: z.array(submittedQuestionEvidence) }),
});

export function useStudentSubmittedEvidence(runId: RunId, deliveryKey: string | null) {
  const [evidence, setEvidence] =
    useState<ReadonlyMap<string, z.infer<typeof submittedQuestionEvidence>>>();
  const [error, setError] = useState(false);
  useEffect(() => {
    if (deliveryKey === null) return;
    const ac = new AbortController();
    setError(false);
    void fetch('/api/student/attempts/' + encodeURIComponent(runId) + '/context', {
      headers: { 'x-portal': 'student' }, credentials: 'include', signal: ac.signal,
    })
      .then(async (response) => {
        if (response.status === 404) return;
        if (!response.ok) throw new Error('Attempt evidence unavailable');
        const { data } = studentEvidenceProjection.parse(await response.json());
        if (data.runId !== runId) throw new Error('Attempt evidence belongs to another run');
        if (ac.signal.aborted) return;
        setEvidence(new Map(data.questionFacts.map((question) => [question.nodeId, question])));
      })
      .catch(() => {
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
    backgroundImage:
      document.background === 'white'
        ? 'none'
        : document.background === 'line'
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
  value: z.object({ revision: z.number().int().nonnegative(), document: z.unknown().nullable() }),
});
const cloudWrite = z.object({
  ok: z.literal(true),
  value: z.object({ status: z.literal('saved'), newRevision: z.number().int().positive() }),
});

type LocalVersion = StoredScratchVersion;
type ScratchpadSyncStatus = 'idle' | 'syncing' | 'offline' | 'failed' | 'conflict' | ScratchpadDeniedKind;

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function readStoredScratchStrokeCount(scope: string | undefined, nodeId: string): number {
  if (!scope) return 0;
  try {
    const raw = inkDraftVault.readSync(scratchDraftKey(scope, nodeId));
    if (!raw) return 0;
    const parsed = parseStoredScratchpadVersion(raw);
    return parsed ? parsed.version.document.ink.strokes.length : 0;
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
  const repairedDoc = value.document !== null ? repairNoteDoc(value.document).doc : BLANK_SCRATCHPAD_DOC;
  return { revision: value.revision, document: repairedDoc };
}

type WriteCloudResult =
  | { readonly kind: 'saved'; readonly revision: number; readonly document: NoteDoc }
  | { readonly kind: 'conflict'; readonly remote: LocalVersion }
  | { readonly kind: 'denied'; readonly deniedKind: ScratchpadDeniedKind; readonly status: number };

async function writeCloud(
  url: string,
  version: LocalVersion,
  signal: AbortSignal,
): Promise<WriteCloudResult> {
  const cleanDoc = repairNoteDoc(version.document).doc;
  const response = await fetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-portal': 'student' },
    credentials: 'include',
    signal,
    body: JSON.stringify({
      expectedRevision: version.revision,
      mutationId: version.mutationId,
      document: cleanDoc,
    }),
  });
  if (!response.ok) {
    let errorCode: string | undefined;
    try {
      const errBody: unknown = await response.json();
      if (isPlainRecord(errBody) && typeof errBody['error'] === 'string') errorCode = errBody['error'];
    } catch {
      // Ignore non-JSON failure responses
    }
    const failureKind = classifyScratchpadHttpFailure(response.status, errorCode);
    if (failureKind === 'denied_access' || failureKind === 'denied_content') {
      return { kind: 'denied', deniedKind: failureKind, status: response.status };
    }
    if (failureKind === 'conflict') {
      return { kind: 'conflict', remote: await readCloud(url, signal) };
    }
    throw new Error(`Scratch draft save failed (${response.status})`);
  }
  const { value } = cloudWrite.parse(await response.json());
  return { kind: 'saved', revision: value.newRevision, document: cleanDoc };
}

async function commitUnmountedDeniedFlush(
  flushKey: string | undefined,
  sentVersion: LocalVersion,
  latchedVersion: LocalVersion,
): Promise<void> {
  if (!flushKey) return;
  const rawNow = inkDraftVault.readSync(flushKey) ?? null;
  const parsedNow = rawNow !== null ? parseStoredScratchpadVersion(rawNow) : null;
  if (!parsedNow || parsedNow.version.mutationId === sentVersion.mutationId) {
    await inkDraftVault.write(flushKey, JSON.stringify(latchedVersion));
  }
}

async function commitUnmountedConfirmedFlush(params: {
  readonly flushKey: string | undefined;
  readonly sentVersion: LocalVersion;
  readonly newRevision: number;
  readonly runId: RunId;
  readonly nodeId: string;
  readonly scope: string | undefined;
}): Promise<boolean> {
  const { flushKey, sentVersion, newRevision, runId, nodeId, scope } = params;
  if (!flushKey) return true;
  const rawNow = inkDraftVault.readSync(flushKey) ?? null;
  const parsedNow = rawNow !== null ? parseStoredScratchpadVersion(rawNow) : null;
  if (!parsedNow || parsedNow.version.mutationId === sentVersion.mutationId) {
    const confirmed: LocalVersion = {
      revision: newRevision,
      document: repairNoteDoc(sentVersion.document).doc,
    };
    await inkDraftVault.write(flushKey, JSON.stringify(confirmed));
    return true;
  }
  if (parsedNow.version.mutationId) {
    const advanced: LocalVersion = {
      ...parsedNow.version,
      revision: Math.max(parsedNow.version.revision, newRevision),
    };
    await inkDraftVault.write(flushKey, JSON.stringify(advanced));
    kernelEvidenceSyncLedger.bump();
    if (scope && !advanced.deniedReason) {
      const chained = await flushStoredScratchpadWithCircuitBreaker(runId, nodeId, scope);
      return chained.ok;
    }
    return false;
  }
  return true;
}

export async function flushStoredScratchpad(runId: RunId, nodeId: string, scope: string): Promise<boolean> {
  const res = await flushStoredScratchpadWithCircuitBreaker(runId, nodeId, scope);
  return res.ok;
}

export function KernelScratchpadPanel({
  runId, nodeId, scope, inputEnabled, onSettling,
  layout: controlledLayout, onLayoutChange, onStrokeCountChange, stemPreview,
}: {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly scope: string | undefined;
  readonly inputEnabled: boolean;
  readonly onSettling?: ((flush: (() => Promise<boolean>) | undefined) => void) | undefined;
  readonly layout?: ScratchpadLayoutMode | undefined;
  readonly onLayoutChange?: ((mode: ScratchpadLayoutMode) => void) | undefined;
  readonly onStrokeCountChange?: ((count: number) => void) | undefined;
  readonly stemPreview?: ReactNode | undefined;
}) {
  const url = scratchDraftUrl(runId, nodeId);
  const key = scope ? scratchDraftKey(scope, nodeId) : undefined;
  const [preferredLayout, setPreferredLayout] = useScratchpadLayoutPreference(scope);
  const [current, setCurrent] = useState<LocalVersion>();
  const [localSaved, setLocalSaved] = useState<boolean>();
  const [syncStatus, setSyncStatus] = useState<ScratchpadSyncStatus>('idle');
  const [limitError, setLimitError] = useState(false);
  const [uncontrolledLayout, setUncontrolledLayout] = useState<ScratchpadLayoutMode>('bottom');
  const effectiveLayout = controlledLayout ?? uncontrolledLayout;

  const isMountedRef = useRef(true);
  const loadAbortRef = useRef<AbortController | null>(null);
  const draftReadDoneRef = useRef(false);
  const live = useRef<LocalVersion>(undefined);
  const draftRead = useRef<Promise<void>>(undefined);
  const inFlight = useRef<Promise<boolean>>(undefined);
  const conflict = useRef<LocalVersion>(undefined);
  const deniedLatchRef = useRef<{ readonly kind: ScratchpadDeniedKind; readonly mutationId: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const localReadError = useRef(false);
  const localSnapshot = useRef<string | null>(null);
  const onStrokeCountChangeRef = useRef(onStrokeCountChange);
  onStrokeCountChangeRef.current = onStrokeCountChange;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  function update(version: LocalVersion | undefined) {
    live.current = version;
    if (!isMountedRef.current) return;
    setCurrent(version);
    if (version) onStrokeCountChangeRef.current?.(version.document.ink.strokes.length);
  }

  async function persistLocal(version: LocalVersion): Promise<boolean> {
    if (!key || localReadError.current) return false;
    const currentStored = inkDraftVault.readSync(key) ?? null;
    if (currentStored !== localSnapshot.current) return false;
    const serialized = JSON.stringify(version);
    localSnapshot.current = serialized;
    return await inkDraftVault.write(key, serialized);
  }

  useEffect(() => {
    if (!current) {
      return () => {
        kernelEvidenceSyncLedger.setScratchpadLiveStatus(runId, nodeId, null);
      };
    }
    kernelEvidenceSyncLedger.setScratchpadLiveStatus(runId, nodeId, {
      syncStatus,
      localSaved: Boolean(localSaved !== false),
      hasPendingMutation: Boolean(current.mutationId),
      strokeCount: current.document.ink.strokes.length,
      revision: current.revision,
    });
    return () => {
      kernelEvidenceSyncLedger.setScratchpadLiveStatus(runId, nodeId, null);
    };
  }, [current, localSaved, nodeId, runId, syncStatus]);

  useEffect(() => {
    const loadAc = new AbortController();
    loadAbortRef.current = loadAc;
    draftReadDoneRef.current = false;
    inFlight.current = undefined;
    conflict.current = undefined;
    deniedLatchRef.current = null;
    localReadError.current = false;
    localSnapshot.current = null;
    update(undefined);
    setLocalSaved(undefined);
    setSyncStatus('idle');
    setLimitError(false);

    const unsubscribeExternal = inkDraftVault.subscribeExternalChanges((changedKey, newValue) => {
      if (key && (changedKey === key || changedKey === null) && newValue !== localSnapshot.current) {
        if (isMountedRef.current && !loadAc.signal.aborted) setLocalSaved(false);
      }
    });

    function localIsCurrent() {
      return Boolean(key && (inkDraftVault.readSync(key) ?? null) === localSnapshot.current);
    }

    draftRead.current = (async () => {
      let local: LocalVersion | undefined;
      let repairedDuringLoad = false;
      try {
        await inkDraftVault.ensureHydrated();
        if (loadAc.signal.aborted) return;
        const raw = key ? (inkDraftVault.readSync(key) ?? null) : null;
        localSnapshot.current = raw;
        if (raw !== null) {
          const parsed = parseStoredScratchpadVersion(raw);
          if (!parsed) {
            localReadError.current = true;
            if (isMountedRef.current) setLocalSaved(false);
          } else {
            local = parsed.version;
            repairedDuringLoad = parsed.repaired;
            if (local.mutationId && local.deniedReason) {
              deniedLatchRef.current = { kind: local.deniedReason, mutationId: local.mutationId };
            }
          }
        }
      } catch {
        localReadError.current = true;
        if (isMountedRef.current && !loadAc.signal.aborted) setLocalSaved(false);
      }
      if (loadAc.signal.aborted) return;
      try {
        const value = await readCloud(url, AbortSignal.any([loadAc.signal, AbortSignal.timeout(8_000)]));
        if (loadAc.signal.aborted) return;
        const sameDoc =
          value.document && local && JSON.stringify(value.document) === JSON.stringify(local.document);
        if (local?.mutationId && !sameDoc) {
          if (repairedDuringLoad && !localReadError.current) {
            const ok = await persistLocal(local);
            if (!loadAc.signal.aborted && isMountedRef.current) setLocalSaved(ok);
          } else if (isMountedRef.current) {
            setLocalSaved(localIsCurrent());
          }
          update(local);
          if (local.deniedReason) {
            if (isMountedRef.current) setSyncStatus(local.deniedReason);
          } else if (value.revision !== local.revision) {
            conflict.current = value;
            if (isMountedRef.current) setSyncStatus('conflict');
          } else {
            timer.current = setTimeout(() => {
              void flush();
            }, 300);
          }
          return;
        }
        deniedLatchRef.current = null;
        const confirmed = value;
        if (!localReadError.current && (value.document || local)) {
          const ok = await persistLocal(confirmed);
          if (!loadAc.signal.aborted && isMountedRef.current) setLocalSaved(ok);
        }
        if (!loadAc.signal.aborted) update(confirmed);
      } catch {
        if (loadAc.signal.aborted) return;
        if (local && repairedDuringLoad && !localReadError.current) {
          const ok = await persistLocal(local);
          if (!loadAc.signal.aborted && isMountedRef.current) setLocalSaved(ok);
        } else if (local && isMountedRef.current) {
          setLocalSaved(localIsCurrent());
        }
        update(local ?? { revision: 0, document: BLANK_SCRATCHPAD_DOC });
        if (isMountedRef.current) {
          setSyncStatus(local?.deniedReason ? local.deniedReason : navigator.onLine ? 'failed' : 'offline');
        }
      } finally {
        draftReadDoneRef.current = true;
      }
    })();

    const isDeniedLatched = () =>
      Boolean(live.current?.mutationId && deniedLatchRef.current?.mutationId === live.current.mutationId);

    const retry = () => {
      if (live.current?.mutationId && !isDeniedLatched()) void flush();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (key) inkDraftVault.flushSyncOnTeardown(key);
        retry();
      }
    };
    window.addEventListener('online', retry, { signal: loadAc.signal });
    window.addEventListener('focus', retry, { signal: loadAc.signal });
    document.addEventListener('visibilitychange', onVisibility, { signal: loadAc.signal });
    return () => {
      const hadPendingTimer = timer.current !== undefined;
      const hadInFlight = inFlight.current !== undefined;
      const pendingVersion = live.current;
      const blocked = Boolean(conflict.current || isDeniedLatched() || pendingVersion?.deniedReason);
      clearTimeout(timer.current);
      timer.current = undefined;
      if (key) inkDraftVault.flushSyncOnTeardown(key);
      unsubscribeExternal();
      // 仅中止初始云端读取 GET 与全局事件监听，绝不中止已在途的云端保存 PUT（R3-F3 / R4-F1）！
      loadAc.abort();
      if (hadPendingTimer && !hadInFlight && !blocked) {
        if (scope && key && inkDraftVault.readSync(key) !== undefined) {
          void flushStoredScratchpadWithCircuitBreaker(runId, nodeId, scope).then(() => {
            kernelEvidenceSyncLedger.bump();
          });
        } else if (pendingVersion?.mutationId) {
          void writeCloud(url, pendingVersion, AbortSignal.timeout(8_000)).catch(() => {});
        }
      }
    };
  }, [key, nodeId, runId, scope, url]);

  async function flush(options?: { readonly forceManualRetry?: boolean }): Promise<boolean> {
    clearTimeout(timer.current);
    timer.current = undefined;
    const epochAc = loadAbortRef.current;
    const flushKey = key;
    const flushUrl = url;
    if (!epochAc || epochAc.signal.aborted) return false;
    if (!draftReadDoneRef.current) await draftRead.current;
    if (epochAc.signal.aborted || conflict.current) return false;
    if (inFlight.current) return inFlight.current;
    if (!live.current?.mutationId) return true;
    if (
      !options?.forceManualRetry &&
      deniedLatchRef.current &&
      deniedLatchRef.current.mutationId === live.current.mutationId
    ) {
      return false;
    }

    if (isMountedRef.current && !epochAc.signal.aborted) setSyncStatus('syncing');
    const pending = (async () => {
      try {
        while (live.current?.mutationId) {
          const version = live.current;
          const result = await writeCloud(flushUrl, version, AbortSignal.timeout(8_000));
          const epochEnded = !isMountedRef.current || epochAc.signal.aborted;
          if (result.kind === 'denied') {
            const mutId = version.mutationId!;
            const latchedVersion: LocalVersion = { ...version, deniedReason: result.deniedKind };
            if (epochEnded) {
              await commitUnmountedDeniedFlush(flushKey, version, latchedVersion);
              kernelEvidenceSyncLedger.bump();
              return false;
            }
            deniedLatchRef.current = { kind: result.deniedKind, mutationId: mutId };
            update(latchedVersion);
            const ok = await persistLocal(latchedVersion);
            if (isMountedRef.current && !epochAc.signal.aborted) {
              setLocalSaved(ok);
              setSyncStatus(result.deniedKind);
            }
            return false;
          }
          let revision: number;
          if (result.kind === 'conflict') {
            if (JSON.stringify(result.remote.document) !== JSON.stringify(version.document)) {
              if (!epochEnded) {
                conflict.current = result.remote;
                setSyncStatus('conflict');
              } else {
                kernelEvidenceSyncLedger.bump();
              }
              return false;
            }
            revision = result.remote.revision;
          } else {
            revision = result.revision;
          }
          if (epochEnded) {
            const ok = await commitUnmountedConfirmedFlush({
              flushKey,
              sentVersion: version,
              newRevision: revision,
              runId,
              nodeId,
              scope,
            });
            kernelEvidenceSyncLedger.bump();
            return ok;
          }
          deniedLatchRef.current = null;
          const next: LocalVersion =
            live.current !== version && live.current
              ? {
                  revision,
                  document: live.current.document,
                  ...(live.current.mutationId ? { mutationId: live.current.mutationId } : {}),
                }
              : { revision, document: repairNoteDoc(version.document).doc };
          update(next);
          const ok = await persistLocal(next);
          if (isMountedRef.current && !epochAc.signal.aborted) setLocalSaved(ok);
        }
        if (isMountedRef.current && !epochAc.signal.aborted) setSyncStatus('idle');
        return true;
      } catch {
        if (isMountedRef.current && !epochAc.signal.aborted) {
          setSyncStatus(navigator.onLine ? 'failed' : 'offline');
        } else {
          kernelEvidenceSyncLedger.bump();
        }
        return false;
      } finally {
        if (!epochAc.signal.aborted) inFlight.current = undefined;
      }
    })();
    inFlight.current = pending;
    return pending;
  }

  useEffect(() => {
    onSettling?.(() => flush());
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
      if (
        (timer.current || inFlight.current || live.current?.mutationId) &&
        !(live.current?.mutationId && deniedLatchRef.current?.mutationId === live.current.mutationId)
      ) {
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
    deniedLatchRef.current = null;
    const version: LocalVersion = useLocal
      ? { revision: remote.revision, document: repairNoteDoc(live.current.document).doc, mutationId: crypto.randomUUID() }
      : remote;
    update(version);
    void persistLocal(version).then((ok) => {
      if (isMountedRef.current && !loadAbortRef.current?.signal.aborted) setLocalSaved(ok);
    });
    if (isMountedRef.current) setSyncStatus('idle');
    if (useLocal) void flush({ forceManualRetry: true });
  }

  async function recoverFromCloudVersion() {
    const loadAc = loadAbortRef.current;
    if (!loadAc || loadAc.signal.aborted) return;
    if (isMountedRef.current) setSyncStatus('syncing');
    try {
      const remote = await readCloud(url, AbortSignal.any([loadAc.signal, AbortSignal.timeout(8_000)]));
      if (loadAc.signal.aborted) return;
      deniedLatchRef.current = null;
      conflict.current = undefined;
      update(remote);
      const ok = await persistLocal(remote);
      if (isMountedRef.current && !loadAc.signal.aborted) {
        setLocalSaved(ok);
        setSyncStatus('idle');
      }
    } catch {
      if (isMountedRef.current && !loadAc.signal.aborted && live.current) {
        const cleaned: LocalVersion = { revision: live.current.revision, document: live.current.document };
        deniedLatchRef.current = null;
        update(cleaned);
        const ok = await persistLocal(cleaned);
        if (isMountedRef.current && !loadAc.signal.aborted) {
          setLocalSaved(ok);
          setSyncStatus('idle');
        }
      }
    }
  }

  function trimOversizedAndRetry() {
    const latest = live.current;
    if (!latest || !inputEnabled) return;
    const trimmed = trimOversizedNoteDoc(latest.document);
    deniedLatchRef.current = null;
    setLimitError(false);
    const version: LocalVersion = { revision: latest.revision, document: trimmed, mutationId: crypto.randomUUID() };
    update(version);
    void persistLocal(version).then((ok) => {
      if (isMountedRef.current && !loadAbortRef.current?.signal.aborted) setLocalSaved(ok);
    });
    void flush({ forceManualRetry: true });
  }

  function applyDocEdit(updater: (currentDoc: NoteDoc) => NoteDoc) {
    const latest = live.current;
    if (!latest || !inputEnabled) return;
    const repairedCandidate = repairNoteDoc(updater(latest.document));
    const parsed = noteDocSchema.safeParse(repairedCandidate.doc);
    if (!parsed.success) {
      setLimitError(true);
      return;
    }
    setLimitError(false);
    deniedLatchRef.current = null;
    const version: LocalVersion = { revision: latest.revision, document: parsed.data, mutationId: crypto.randomUUID() };
    update(version);
    void persistLocal(version).then((ok) => {
      if (isMountedRef.current && !loadAbortRef.current?.signal.aborted) setLocalSaved(ok);
    });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      void flush();
    }, 300);
  }

  if (!current) {
    return (
      <p
        role="status"
        data-active-ink-editor={inputEnabled ? 'true' : 'false'}
        data-scratchpad-keepalive="true"
        data-capture-active="true"
        className="text-xs"
      >
        正在读取本题演算纸…
      </p>
    );
  }

  const writable = inputEnabled;
  const cloudReceipt =
    syncStatus === 'syncing'
      ? '正在同步云端…'
      : syncStatus === 'conflict'
        ? '云端版本已更新 · 本稿待确认'
        : syncStatus === 'denied_access'
          ? '同步受拒：权限已变更或答卷已封存'
          : syncStatus === 'denied_content'
            ? '同步受拒：演草纸体积超限或格式受拒'
            : current.mutationId
              ? syncStatus === 'offline'
                ? '离线待云端确认'
                : syncStatus === 'failed'
                  ? '云端同步失败 · 待重试'
                  : '待云端确认'
              : current.revision > 0 && syncStatus === 'idle'
                ? '云端已确认 v' + current.revision
                : syncStatus === 'offline' || syncStatus === 'failed'
                  ? '当前无法核对云端'
                  : '尚无云端稿';
  const localReceipt =
    localSaved === false ? '本机保存未确认' : localSaved ? '本机已存' : '本机尚无草稿';

  const handleLayoutChange = (next: ScratchpadLayoutMode) => {
    if (controlledLayout === undefined) setUncontrolledLayout(next);
    onLayoutChange?.(next);
  };

  const actionSlot =
    syncStatus === 'conflict' ? (
      <div className="flex flex-wrap gap-2 text-xs">
        <button type="button" disabled={!writable} onClick={() => resolve(false)} className={SCRATCH_ACTION_BTN}>
          采用云端演算纸
        </button>
        <button type="button" disabled={!writable} onClick={() => resolve(true)} className={SCRATCH_ACTION_BTN}>
          用本机演算纸覆盖云端
        </button>
      </div>
    ) : syncStatus === 'denied_content' ? (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium text-destructive">演草纸内容超出上限或格式受拒，已暂停自动重试。</span>
        <button type="button" disabled={!writable} onClick={trimOversizedAndRetry} className={SCRATCH_ACTION_BTN}>
          修剪超大笔迹重试
        </button>
        <button type="button" onClick={() => void recoverFromCloudVersion()} className={SCRATCH_ACTION_BTN}>
          采用云端版本恢复
        </button>
      </div>
    ) : syncStatus === 'denied_access' ? (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium text-destructive">权限已变更或答卷已封存，已停止自动上传。</span>
        <button type="button" onClick={() => void recoverFromCloudVersion()} className={SCRATCH_ACTION_BTN}>
          采用云端版本恢复
        </button>
      </div>
    ) : current.mutationId ? (
      <div className="flex flex-wrap gap-2 text-xs">
        <button
          type="button"
          disabled={!writable || syncStatus === 'syncing'}
          onClick={() => void flush({ forceManualRetry: true })}
          className={SCRATCH_ACTION_BTN}
        >
          重试同步演算纸
        </button>
      </div>
    ) : null;

  return (
    <KernelScratchpadSurface
      document={current.document}
      inputEnabled={writable}
      layout={effectiveLayout}
      preferredLayout={preferredLayout}
      onPreferredLayoutChange={setPreferredLayout}
      onLayoutChange={handleLayoutChange}
      onDocumentChange={applyDocEdit}
      stemPreview={stemPreview}
      statusNode={<p role="status" className="text-muted-foreground">{localReceipt} · {cloudReceipt}</p>}
      actionSlot={actionSlot}
      limitError={limitError}
      hasPendingMutation={Boolean(current.mutationId)}
      keepMounted
    />
  );
}
