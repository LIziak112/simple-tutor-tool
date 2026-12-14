import type { RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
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
import { KernelScratchpadSurface, type ScratchpadLayoutMode } from './KernelScratchpadSurface.js';
import {
  commitUnmountedConfirmedScratchpadFlush, commitUnmountedDeniedScratchpadFlush,
} from './kernel-evidence-flushers.js';
import {
  flushStoredScratchpadWithCircuitBreaker, kernelEvidenceSyncLedger,
} from './kernel-evidence-sync-ledger.js';
import { nodeEvidenceDigestStore } from './node-evidence-digest-store.js';
import {
  BLANK_SCRATCHPAD_DOC, parseStoredScratchpadVersion,
  type ScratchpadDeniedKind, scratchDraftKey,
  type StoredScratchVersion, trimOversizedNoteDoc,
} from './scratchpad-doc-repair.js';
import {
  hasScratchpadInflight, readScratchpadCloud, resolveScratchpadSyncKey,
  runScratchpadSingleFlight, type SameTabScratchpadVaultListener,
  subscribeSameTabScratchpadVault, waitForScratchpadInflight, writeScratchpadCloud,
  writeScratchpadVaultAndNotify,
} from './scratchpad-inflight-coordinator.js';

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

type LocalVersion = StoredScratchVersion;
type ScratchpadSyncStatus = 'idle' | 'syncing' | 'offline' | 'failed' | 'conflict' | ScratchpadDeniedKind;

export function readStoredScratchStrokeCount(scope: string | undefined, nodeId: string): number {
  if (!scope) return 0;
  try {
    const digest = nodeEvidenceDigestStore.getScratchpadDigest(scratchDraftKey(scope, nodeId));
    return digest?.valid ? digest.strokeCount : 0;
  } catch {
    return 0;
  }
}

export async function flushStoredScratchpad(
  runId: RunId,
  nodeId: string,
  scope: string,
  client?: OwnClassKernelClient | undefined,
): Promise<boolean> {
  const res = await flushStoredScratchpadWithCircuitBreaker(runId, nodeId, scope, client);
  return res.ok;
}

export function KernelScratchpadPanel({
  runId, nodeId, scope, client, inputEnabled, onSettling,
  layout: controlledLayout, onLayoutChange, onStrokeCountChange, stemPreview,
}: {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly scope: string | undefined;
  readonly client?: OwnClassKernelClient | undefined;
  readonly inputEnabled: boolean;
  readonly onSettling?: ((flush: (() => Promise<boolean>) | undefined) => void) | undefined;
  readonly layout?: ScratchpadLayoutMode | undefined;
  readonly onLayoutChange?: ((mode: ScratchpadLayoutMode) => void) | undefined;
  readonly onStrokeCountChange?: ((count: number) => void) | undefined;
  readonly stemPreview?: ReactNode | undefined;
}) {
  const key = scope ? scratchDraftKey(scope, nodeId) : undefined;
  const syncKey = resolveScratchpadSyncKey(runId, nodeId, scope);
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
  const selfVaultListenerRef = useRef<SameTabScratchpadVaultListener | undefined>(undefined);
  const clientRef = useRef(client);
  clientRef.current = client;
  const onStrokeCountChangeRef = useRef(onStrokeCountChange);
  onStrokeCountChangeRef.current = onStrokeCountChange;

  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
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
    localSnapshot.current = JSON.stringify(version);
    return await writeScratchpadVaultAndNotify(key, version, undefined, selfVaultListenerRef.current);
  }

  useEffect(() => {
    if (!current) {
      return () => { kernelEvidenceSyncLedger.setScratchpadLiveStatus(runId, nodeId, null); };
    }
    kernelEvidenceSyncLedger.setScratchpadLiveStatus(runId, nodeId, {
      syncStatus,
      localSaved: Boolean(localSaved !== false),
      hasPendingMutation: Boolean(current.mutationId),
      strokeCount: current.document.ink.strokes.length,
      revision: current.revision,
    });
    return () => { kernelEvidenceSyncLedger.setScratchpadLiveStatus(runId, nodeId, null); };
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

    const sameTabListener: SameTabScratchpadVaultListener = (event) => {
      if (!isMountedRef.current || loadAc.signal.aborted) return;
      localSnapshot.current = event.rawEnvelope;
      if (conflict.current && conflict.current.revision <= event.version.revision) {
        conflict.current = undefined;
        setSyncStatus((prev) => (prev === 'conflict' ? 'idle' : prev));
      }
      const curLive = live.current;
      if (!curLive) {
        if (event.version.deniedReason && event.version.mutationId) {
          deniedLatchRef.current = { kind: event.version.deniedReason, mutationId: event.version.mutationId };
        }
        update(event.version);
        setLocalSaved(true);
        setSyncStatus(event.version.deniedReason ?? 'idle');
        return;
      }
      if (event.version.deniedReason && curLive.mutationId === event.version.mutationId) {
        clearTimeout(timer.current);
        timer.current = undefined;
        deniedLatchRef.current = { kind: event.version.deniedReason, mutationId: event.version.mutationId! };
        update(event.version);
        setLocalSaved(true);
        setSyncStatus(event.version.deniedReason);
        return;
      }
      if (!event.version.mutationId && event.confirmedMutationId && curLive.mutationId === event.confirmedMutationId) {
        clearTimeout(timer.current);
        timer.current = undefined;
        deniedLatchRef.current = null;
        conflict.current = undefined;
        update({ revision: Math.max(curLive.revision, event.version.revision), document: curLive.document });
        setLocalSaved(true);
        setSyncStatus('idle');
        return;
      }
      if (event.version.revision > curLive.revision) {
        update(curLive.mutationId ? { ...curLive, revision: event.version.revision } : event.version);
        setLocalSaved(true);
      }
    };
    selfVaultListenerRef.current = sameTabListener;
    const unsubscribeSameTab = key ? subscribeSameTabScratchpadVault(key, sameTabListener) : () => {};

    const unsubscribeExternal = inkDraftVault.subscribeExternalChanges((changedKey, newValue) => {
      if (key && (changedKey === key || changedKey === null) && newValue !== localSnapshot.current) {
        if (isMountedRef.current && !loadAc.signal.aborted) setLocalSaved(false);
      }
    });

    function localIsCurrent() {
      return Boolean(key && (inkDraftVault.readSync(key) ?? null) === localSnapshot.current);
    }

    function refreshLocalFromVault() {
      if (!key) return { local: undefined as LocalVersion | undefined, repaired: false };
      const latestRaw = inkDraftVault.readSync(key) ?? null;
      localSnapshot.current = latestRaw;
      if (latestRaw === null) return { local: undefined as LocalVersion | undefined, repaired: false };
      const parsed = parseStoredScratchpadVersion(latestRaw);
      if (!parsed) {
        localReadError.current = true;
        if (isMountedRef.current && !loadAc.signal.aborted) setLocalSaved(false);
        return { local: undefined as LocalVersion | undefined, repaired: false };
      }
      if (parsed.version.mutationId && parsed.version.deniedReason) {
        deniedLatchRef.current = { kind: parsed.version.deniedReason, mutationId: parsed.version.mutationId };
      }
      return { local: parsed.version, repaired: parsed.repaired };
    }

    let repairedDuringLoad = false;
    let hydratedSync = false;
    try {
      hydratedSync = inkDraftVault.tryHydrateSynchronously();
      if (hydratedSync || (key && inkDraftVault.hasSync(key))) {
        const snap = refreshLocalFromVault();
        repairedDuringLoad = snap.repaired;
        if (snap.local) {
          update(snap.local);
          setLocalSaved(true);
          if (snap.local.deniedReason) setSyncStatus(snap.local.deniedReason);
        }
      }
    } catch {
      localReadError.current = true;
      setLocalSaved(false);
    }

    draftRead.current = (async () => {
      if (!hydratedSync && !localReadError.current) {
        try {
          await inkDraftVault.ensureHydrated();
          if (loadAc.signal.aborted) return;
          if (!live.current) {
            const snap = refreshLocalFromVault();
            repairedDuringLoad = repairedDuringLoad || snap.repaired;
            if (snap.local) {
              update(snap.local);
              if (isMountedRef.current) {
                setLocalSaved(true);
                if (snap.local.deniedReason) setSyncStatus(snap.local.deniedReason);
              }
            }
          }
        } catch {
          localReadError.current = true;
          if (isMountedRef.current && !loadAc.signal.aborted) setLocalSaved(false);
        }
      }
      await waitForScratchpadInflight(syncKey);
      if (loadAc.signal.aborted) return;
      try {
        const value = await readScratchpadCloud(
          runId,
          nodeId,
          AbortSignal.any([loadAc.signal, AbortSignal.timeout(8_000)]),
          clientRef.current,
        );
        if (loadAc.signal.aborted) return;
        const local = live.current;
        const sameDoc = Boolean(
          value.document &&
            local &&
            value.revision >= local.revision &&
            JSON.stringify(value.document) === JSON.stringify(local.document),
        );
        if (local?.mutationId && !sameDoc) {
          update(local);
          if (repairedDuringLoad && !localReadError.current) {
            const ok = await persistLocal(local);
            if (!loadAc.signal.aborted && isMountedRef.current && live.current === local) setLocalSaved(ok);
          } else if (isMountedRef.current) {
            setLocalSaved(localIsCurrent());
          }
          if (local.deniedReason) {
            if (isMountedRef.current) setSyncStatus(local.deniedReason);
          } else if (value.revision > local.revision) {
            conflict.current = value;
            if (isMountedRef.current) setSyncStatus('conflict');
          } else if (!timer.current && !inFlight.current) {
            timer.current = setTimeout(() => { void flush(); }, 300);
          }
          return;
        }
        deniedLatchRef.current = null;
        const confirmed = local && !local.mutationId && local.revision > value.revision ? local : value;
        update(confirmed);
        if (!localReadError.current && (confirmed.document || local)) {
          const ok = await persistLocal(confirmed);
          if (!loadAc.signal.aborted && isMountedRef.current && live.current === confirmed) setLocalSaved(ok);
        }
      } catch {
        if (loadAc.signal.aborted) return;
        const local = live.current;
        update(local ?? { revision: 0, document: BLANK_SCRATCHPAD_DOC });
        if (local && repairedDuringLoad && !localReadError.current) {
          const ok = await persistLocal(local);
          if (!loadAc.signal.aborted && isMountedRef.current && live.current === local) setLocalSaved(ok);
        } else if (local && isMountedRef.current) {
          setLocalSaved(localIsCurrent());
        }
        if (isMountedRef.current) {
          setSyncStatus(local?.deniedReason ? local.deniedReason : navigator.onLine ? 'failed' : 'offline');
        }
      } finally {
        draftReadDoneRef.current = true;
      }
    })();

    const isDeniedLatched = () =>
      Boolean(live.current?.mutationId && deniedLatchRef.current?.mutationId === live.current.mutationId);
    const retry = () => { if (live.current?.mutationId && !isDeniedLatched()) void flush(); };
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
      const pendingVersion = live.current;
      const activeClient = clientRef.current;
      const hadPendingTimer =
        timer.current !== undefined ||
        (!draftReadDoneRef.current && Boolean(pendingVersion?.mutationId) && !hasScratchpadInflight(syncKey));
      const hadInFlight = inFlight.current !== undefined;
      const blocked = Boolean(conflict.current || isDeniedLatched() || pendingVersion?.deniedReason);
      clearTimeout(timer.current);
      timer.current = undefined;
      if (key) inkDraftVault.flushSyncOnTeardown(key);
      unsubscribeSameTab();
      selfVaultListenerRef.current = undefined;
      unsubscribeExternal();
      loadAc.abort();
      if (hadPendingTimer && !hadInFlight && !blocked) {
        if (scope && key && inkDraftVault.readSync(key) !== undefined) {
          void flushStoredScratchpadWithCircuitBreaker(runId, nodeId, scope, activeClient).then(() => {
            kernelEvidenceSyncLedger.bump();
          });
        } else if (pendingVersion?.mutationId) {
          void runScratchpadSingleFlight(syncKey, () =>
            writeScratchpadCloud(runId, nodeId, pendingVersion, AbortSignal.timeout(8_000), activeClient),
          ).catch(() => {});
        }
      }
    };
  }, [key, nodeId, runId, scope, syncKey]);

  async function flush(options?: { readonly forceManualRetry?: boolean }): Promise<boolean> {
    clearTimeout(timer.current);
    timer.current = undefined;
    const epochAc = loadAbortRef.current;
    const flushKey = key;
    const activeClient = clientRef.current;
    if (!epochAc) return false;
    if (inFlight.current) return inFlight.current;
    if (hasScratchpadInflight(syncKey)) await waitForScratchpadInflight(syncKey);
    if (epochAc.signal.aborted) return false;
    if (!draftReadDoneRef.current) await draftRead.current;
    if (hasScratchpadInflight(syncKey)) await waitForScratchpadInflight(syncKey);
    if (epochAc.signal.aborted || conflict.current) return false;
    if (!live.current?.mutationId) return true;
    if (
      !options?.forceManualRetry &&
      deniedLatchRef.current &&
      deniedLatchRef.current.mutationId === live.current.mutationId
    ) {
      return false;
    }

    if (isMountedRef.current && !epochAc.signal.aborted) setSyncStatus('syncing');
    const pending = runScratchpadSingleFlight(syncKey, async () => {
      try {
        while (live.current?.mutationId) {
          if (conflict.current) return false;
          const version = live.current;
          if (
            !options?.forceManualRetry &&
            deniedLatchRef.current &&
            deniedLatchRef.current.mutationId === version.mutationId
          ) {
            return false;
          }
          const result = await writeScratchpadCloud(
            runId,
            nodeId,
            version,
            AbortSignal.timeout(8_000),
            activeClient,
          );
          const epochEnded = !isMountedRef.current || epochAc.signal.aborted;
          if (result.kind === 'denied') {
            const mutId = version.mutationId!;
            const latchedVersion: LocalVersion = { ...version, deniedReason: result.deniedKind };
            if (epochEnded) {
              await commitUnmountedDeniedScratchpadFlush(flushKey, version, latchedVersion);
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
            const ok = await commitUnmountedConfirmedScratchpadFlush({
              flushKey, sentVersion: version, newRevision: revision, runId, nodeId, scope,
              client: activeClient,
              onAdvanced: () => kernelEvidenceSyncLedger.bump(),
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
              : { revision, document: version.document };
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
    });
    inFlight.current = pending;
    return pending;
  }

  useEffect(() => {
    onSettling?.(() => flush());
    return () => onSettling?.(undefined);
  }, [onSettling, runId, nodeId, key, syncKey]);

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
      ? { revision: remote.revision, document: live.current.document, mutationId: crypto.randomUUID() }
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
      const remote = await readScratchpadCloud(
        runId,
        nodeId,
        AbortSignal.any([loadAc.signal, AbortSignal.timeout(8_000)]),
        clientRef.current,
      );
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
    const parsed = noteDocSchema.safeParse(updater(latest.document));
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
    timer.current = setTimeout(() => { void flush(); }, 300);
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
