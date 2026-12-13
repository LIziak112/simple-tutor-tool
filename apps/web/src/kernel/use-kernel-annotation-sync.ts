import type { RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { usePwaUpdateGuard } from '@/lib/pwa-update-safety';
import {
  ANNOTATION_RETRY_BASE_MS,
  ANNOTATION_RETRY_MAX_MS,
  ANNOTATION_SYNC_DEBOUNCE_MS,
  ANNOTATION_SYNC_MAX_WAIT_MS,
  clearAnnotationSyncEntry,
  computeAnnotationRetryDelayMs,
  isTerminalAnnotationDeniedError,
  setAnnotationSyncStatus,
  setNodeActiveAnnotationFlag,
  useAnnotationImmediateFlushListeners,
} from './annotation-sync-registry.js';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';
import {
  type AnnotationChange,
  type AnnotationState,
  type AnnotationSyncStatus,
  annotationResponseSchema,
  compactConfirmedNativeStrokes,
  inkChange,
  mergeStrokes,
  type NativeDraft,
  type PendingInk,
  readAnnotationDraft,
  storedInkSchema,
} from './kernel-annotation-model.js';

export { ANNOTATION_RETRY_BASE_MS, ANNOTATION_RETRY_MAX_MS, ANNOTATION_SYNC_DEBOUNCE_MS, ANNOTATION_SYNC_MAX_WAIT_MS };

function hasActiveReadableAnnotation(draft: AnnotationState | null): boolean {
  if (!draft) return false;
  if (draft.kind === 'historical') return true;
  if (draft.kind !== 'native') return false;
  return draft.strokes.some((s) => !s.deleted) || Boolean(draft.marks && draft.marks.length > 0);
}

export function useKernelAnnotationSync({
  runId,
  nodeId,
  client,
  readOnly,
  active,
  draftScope,
}: {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly client: OwnClassKernelClient;
  readonly readOnly: boolean;
  readonly active: boolean;
  readonly draftScope?: string | undefined;
}) {
  const [state, setState] = useState<AnnotationState>({ kind: 'loading', message: '正在读取题干圈画…' });
  const stateRef = useRef<AnnotationState>(state);
  stateRef.current = state;

  const [phase, setPhase] = useState<'scratch' | 'correction'>('scratch');
  const [correctionState, setCorrectionState] = useState<AnnotationState | null>(null);
  const probedCorrectionKeyRef = useRef<string | null>(null);
  const [status, setStatus] = useState('');
  const [syncStatus, setSyncStatusState] = useState<AnnotationSyncStatus>('synced');
  const syncStatusRef = useRef<AnnotationSyncStatus>('synced');
  const [retry, setRetry] = useState(() => 0);

  const localKey =
    draftScope && !readOnly
      ? 'ownclass:question-ink:v1:' + JSON.stringify([draftScope, runId, nodeId])
      : undefined;
  const [pending, setPendingState] = useState<AnnotationChange | null>(null);
  const [localSaved, setLocalSaved] = useState<boolean>();
  const [saving, setSaving] = useState(false);

  const request = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const queuedSaveRef = useRef<{ change: AnnotationChange; confirmed?: NativeDraft | undefined } | null>(null);
  const debouncedSaveRef = useRef<{ change: AnnotationChange; confirmed?: NativeDraft | undefined } | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const maxWaitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const retryAttemptRef = useRef(0);
  const flushRef = useRef<() => Promise<void>>(async () => {});

  const pendingRef = useRef<AnnotationChange | null>(null);
  const pendingScopeRef = useRef<string | null>(null);
  const lastNativeRef = useRef<{ key: string; draft: NativeDraft } | null>(null);
  const localCopy = useRef<{ key: string; raw: string | null } | null>(null);
  const discardNext = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const prevActiveRef = useRef(active);

  const clearDebounceTimers = useCallback(() => {
    if (debounceTimerRef.current !== undefined) { clearTimeout(debounceTimerRef.current); debounceTimerRef.current = undefined; }
    if (maxWaitTimerRef.current !== undefined) { clearTimeout(maxWaitTimerRef.current); maxWaitTimerRef.current = undefined; }
  }, []);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== undefined) { clearTimeout(retryTimerRef.current); retryTimerRef.current = undefined; }
  }, []);

  const localSavedRef = useRef<boolean | undefined>(undefined);
  localSavedRef.current = localSaved;

  const updateSyncStatus = useCallback(
    (next: AnnotationSyncStatus, localFailedOverride?: boolean) => {
      syncStatusRef.current = next;
      setSyncStatusState(next);
      if (!readOnly) {
        setAnnotationSyncStatus(runId, nodeId, next, () => flushRef.current(), {
          localSaveFailed: localFailedOverride ?? (localSavedRef.current === false),
          localScope: draftScope,
        });
      }
    },
    [draftScope, nodeId, readOnly, runId],
  );

  useEffect(() => {
    if (!readOnly && localSaved !== undefined) {
      setAnnotationSyncStatus(runId, nodeId, syncStatusRef.current, () => flushRef.current(), {
        localSaveFailed: localSaved === false,
        localScope: draftScope,
      });
    }
  }, [draftScope, localSaved, nodeId, readOnly, runId]);

  useEffect(() => {
    if (state.kind === 'loading') return;
    const hasActive =
      hasActiveReadableAnnotation(pending?.draft ?? state) ||
      hasActiveReadableAnnotation(correctionState);
    setNodeActiveAnnotationFlag(runId, nodeId, hasActive, draftScope);
  }, [correctionState, draftScope, nodeId, pending, runId, state]);

  useEffect(() => {
    if (readOnly) {
      clearAnnotationSyncEntry(runId, nodeId, draftScope);
      return;
    }
    setAnnotationSyncStatus(runId, nodeId, syncStatusRef.current, () => flushRef.current(), {
      localScope: draftScope,
    });
    return () => {
      if (syncStatusRef.current === 'synced') {
        clearAnnotationSyncEntry(runId, nodeId, draftScope);
      } else {
        setAnnotationSyncStatus(runId, nodeId, syncStatusRef.current, undefined, {
          localScope: draftScope,
        });
      }
    };
  }, [draftScope, nodeId, readOnly, runId]);

  const setPending = useCallback(
    (change: AnnotationChange | null) => {
      pendingRef.current = change;
      pendingScopeRef.current = change ? (localKey ?? null) : null;
      setPendingState(change);
    },
    [localKey],
  );

  const remember = useCallback(
    async (
      confirmed: NativeDraft,
      unconfirmed?: PendingInk,
      persistedStatus: AnnotationSyncStatus = unconfirmed ? 'pending' : 'synced',
    ): Promise<boolean> => {
      const copy = localCopy.current;
      if (!copy || copy.key !== localKey) return false;
      try {
        if ((inkDraftVault.readSync(copy.key) ?? null) !== copy.raw) return false;
        const raw = JSON.stringify({
          confirmed,
          ...(unconfirmed ? { pending: unconfirmed } : {}),
          syncStatus: persistedStatus,
        });
        copy.raw = raw;
        return await inkDraftVault.write(copy.key, raw);
      } catch {
        return false;
      }
    },
    [localKey],
  );

  const save = useCallback(
    async (initialChange: AnnotationChange, initialConfirmed?: NativeDraft) => {
      if (readOnly) return;
      const ac = request.current;
      if (!ac || ac.signal.aborted) return;

      clearDebounceTimers();
      clearRetryTimer();
      debouncedSaveRef.current = null;

      if (locked.current) {
        queuedSaveRef.current = { change: initialChange, confirmed: initialConfirmed };
        setPending(initialChange);
        updateSyncStatus('pending');
        if (localKey && initialConfirmed && initialChange.draft.kind === 'native') {
          void remember(
            initialConfirmed,
            { draft: initialChange.draft, mutationId: initialChange.mutationId },
            'pending',
          ).then((ok) => {
            if (!ac.signal.aborted) setLocalSaved(ok);
          });
        }
        if (inFlightRef.current) await inFlightRef.current;
        return;
      }

      locked.current = true;
      queuedSaveRef.current = null;
      const scheduleBackoffRetry = (fallbackConfirmed?: NativeDraft) => {
        const delayMs = computeAnnotationRetryDelayMs(retryAttemptRef.current);
        retryAttemptRef.current += 1;
        clearRetryTimer();
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = undefined;
          const latestPending = pendingRef.current;
          if (!ac.signal.aborted && !locked.current && latestPending) {
            const curState = stateRef.current;
            void save(latestPending, curState.kind === 'native' ? curState : fallbackConfirmed);
          }
        }, delayMs);
      };

      const work = (async () => {
        let change = initialChange;
        let confirmed = initialConfirmed;
        setSaving(true);
        updateSyncStatus('pending');
        setStatus('正在保存…');

        const send = (next: AnnotationChange) =>
          client.saveNodeAnnotation(
            { runId, nodeId, mutationId: next.mutationId, expectedRevision: next.draft.revision, draft: next.payload },
            AbortSignal.any([ac.signal, AbortSignal.timeout(8_000)]),
          );

        try {
          for (;;) {
            setPending(change);
            const localInk = Boolean(localKey && confirmed && change.draft.kind === 'native');
            if (localKey && confirmed && change.draft.kind === 'native') {
              const savedOk = await remember(
                confirmed,
                { draft: change.draft, mutationId: change.mutationId },
                'pending',
              );
              if (!ac.signal.aborted) setLocalSaved(savedOk);
            }
            let result = await send(change);
            if (ac.signal.aborted) return;
            if (
              result.ok &&
              result.value.status === 'revision_conflict' &&
              change.draft.kind === 'native'
            ) {
              const latest = await client.getNodeAnnotation(
                runId,
                nodeId,
                AbortSignal.any([ac.signal, AbortSignal.timeout(8_000)]),
              );
              if (ac.signal.aborted) return;
              const remote = latest.ok ? readAnnotationDraft(latest.value, nodeId) : undefined;
              if (remote?.kind === 'native') {
                const latestDesired =
                  debouncedSaveRef.current?.change ?? queuedSaveRef.current?.change ?? change;
                if (debouncedSaveRef.current) {
                  clearDebounceTimers();
                  debouncedSaveRef.current = null;
                }
                queuedSaveRef.current = null;
                change = inkChange({
                  draft: {
                    ...remote,
                    strokes: mergeStrokes(
                      confirmed,
                      latestDesired.draft.kind === 'native' ? latestDesired.draft : change.draft,
                      remote,
                    ),
                  },
                  mutationId: crypto.randomUUID(),
                });
                confirmed = remote;
                if (localKey) lastNativeRef.current = { key: localKey, draft: remote };
                setState(remote);
                setPending(change);
                if (change.draft.kind === 'native') {
                  const savedOk = await remember(
                    remote,
                    { draft: change.draft, mutationId: change.mutationId },
                    'pending',
                  );
                  if (!ac.signal.aborted) setLocalSaved(savedOk);
                }
                result = await send(change);
              }
            }
            if (ac.signal.aborted) return;
            if (result.ok && result.value.status === 'saved') {
              retryAttemptRef.current = 0;
              clearRetryTimer();
              const rawSaved = { ...change.draft, revision: result.value.newRevision };
              const saved =
                rawSaved.kind === 'native'
                  ? { ...rawSaved, strokes: compactConfirmedNativeStrokes(rawSaved.strokes) }
                  : rawSaved;
              if (localKey && saved.kind === 'native') {
                lastNativeRef.current = { key: localKey, draft: saved };
              }
              setState(saved);

              const queued = queuedSaveRef.current ?? debouncedSaveRef.current;
              queuedSaveRef.current = null;
              if (debouncedSaveRef.current) {
                clearDebounceTimers();
                debouncedSaveRef.current = null;
              }
              if (queued && saved.kind === 'native' && queued.change.draft.kind === 'native') {
                confirmed = saved;
                change = inkChange({
                  draft: { ...queued.change.draft, revision: saved.revision },
                  mutationId: queued.change.mutationId,
                });
                continue;
              }

              if (saved.kind === 'native') await remember(saved, undefined, 'synced');
              if (ac.signal.aborted) return;
              setPending(null);
              setLocalSaved(undefined);
              updateSyncStatus('synced');
              setStatus('题干圈画已保存');
              break;
            }

            const queuedOnFailure = queuedSaveRef.current ?? debouncedSaveRef.current;
            queuedSaveRef.current = null;
            if (debouncedSaveRef.current) {
              clearDebounceTimers();
              debouncedSaveRef.current = null;
            }
            const failedChange = queuedOnFailure?.change ?? change;
            setPending(failedChange);

            const terminalDenied = !result.ok && isTerminalAnnotationDeniedError(result.error);
            const nextSyncStatus: AnnotationSyncStatus = terminalDenied ? 'denied' : 'failed';
            updateSyncStatus(nextSyncStatus);
            if (localKey && confirmed && failedChange.draft.kind === 'native') {
              const savedOk = await remember(
                confirmed,
                { draft: failedChange.draft, mutationId: failedChange.mutationId },
                nextSyncStatus,
              );
              if (!ac.signal.aborted) setLocalSaved(savedOk);
            }

            if (result.ok && result.value.status === 'revision_conflict') {
              setStatus(
                localInk
                  ? '云端圈画已在其他窗口更新，本机待同步笔迹仍保留。'
                  : '圈画已在其他窗口更新。重新读取后可继续。',
              );
            } else {
              setStatus('题干圈画保存失败。');
            }

            if (!terminalDenied && !(result.ok && result.value.status === 'revision_conflict')) {
              scheduleBackoffRetry(confirmed);
            }
            break;
          }
        } catch {
          if (!ac.signal.aborted) {
            const queuedOnError = queuedSaveRef.current ?? debouncedSaveRef.current;
            queuedSaveRef.current = null;
            if (debouncedSaveRef.current) {
              clearDebounceTimers();
              debouncedSaveRef.current = null;
            }
            setPending(queuedOnError?.change ?? change);
            updateSyncStatus('failed');
            setStatus('题干圈画保存失败。');
            scheduleBackoffRetry(confirmed);
          }
        } finally {
          if (!ac.signal.aborted) {
            locked.current = false;
            setSaving(false);
          }
        }
      })();
      inFlightRef.current = work;
      try {
        await work;
      } finally {
        if (inFlightRef.current === work) inFlightRef.current = null;
      }
    },
    [clearDebounceTimers, clearRetryTimer, client, localKey, nodeId, readOnly, remember, runId, setPending, updateSyncStatus],
  );

  const flush = useCallback(async () => {
    if (readOnly) return;
    if (localKey) inkDraftVault.flushSyncOnTeardown(localKey);
    const scheduled = debouncedSaveRef.current;
    if (scheduled) {
      clearDebounceTimers();
      debouncedSaveRef.current = null;
      await save(scheduled.change, scheduled.confirmed);
      return;
    }
    if (inFlightRef.current) {
      await inFlightRef.current;
      return;
    }
    const unconfirmed = pendingRef.current;
    if (!locked.current && unconfirmed && syncStatusRef.current !== 'denied') {
      clearRetryTimer();
      retryAttemptRef.current = 0;
      const curState = stateRef.current;
      const cachedNative = lastNativeRef.current;
      const baseConfirmed =
        curState.kind === 'native'
          ? curState
          : cachedNative && localKey && cachedNative.key === localKey
            ? cachedNative.draft
            : undefined;
      await save(unconfirmed, baseConfirmed);
    }
  }, [clearDebounceTimers, clearRetryTimer, localKey, readOnly, save]);

  flushRef.current = flush;

  const scheduleSave = useCallback(
    (change: AnnotationChange, confirmed?: NativeDraft) => {
      if (readOnly) return;
      const ac = request.current;
      if (!ac || ac.signal.aborted) return;

      clearRetryTimer();
      retryAttemptRef.current = 0;

      if (locked.current) {
        queuedSaveRef.current = { change, confirmed };
        setPending(change);
        updateSyncStatus('pending');
        if (localKey && confirmed && change.draft.kind === 'native') {
          void remember(confirmed, { draft: change.draft, mutationId: change.mutationId }, 'pending').then(
            (ok) => {
              if (!ac.signal.aborted) setLocalSaved(ok);
            },
          );
        }
        return;
      }

      debouncedSaveRef.current = { change, confirmed };
      setPending(change);
      updateSyncStatus('pending');
      setStatus('');

      if (localKey && confirmed && change.draft.kind === 'native') {
        void remember(confirmed, { draft: change.draft, mutationId: change.mutationId }, 'pending').then(
          (ok) => {
            if (!ac.signal.aborted) setLocalSaved(ok);
          },
        );
      }

      if (debounceTimerRef.current !== undefined) clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = undefined;
        void flushRef.current();
      }, ANNOTATION_SYNC_DEBOUNCE_MS);

      if (maxWaitTimerRef.current === undefined) {
        maxWaitTimerRef.current = setTimeout(() => {
          maxWaitTimerRef.current = undefined;
          void flushRef.current();
        }, ANNOTATION_SYNC_MAX_WAIT_MS);
      }
    },
    [clearRetryTimer, localKey, readOnly, remember, setPending, updateSyncStatus],
  );

  useEffect(() => {
    const wasActive = prevActiveRef.current;
    const becameActive = active && !wasActive;
    const becameInactive = !active && wasActive;
    prevActiveRef.current = active;

    if (becameInactive && !readOnly) {
      void flushRef.current();
      return;
    }
    if (!active) return;
    const change = pendingRef.current;
    if (
      becameActive &&
      localKey &&
      !locked.current &&
      !debouncedSaveRef.current &&
      syncStatusRef.current === 'failed' &&
      change?.draft.kind === 'native'
    ) {
      clearRetryTimer();
      setRetry((value) => value + 1);
    }
  }, [active, clearRetryTimer, localKey, readOnly]);

  const triggerFlush = useCallback(() => flushRef.current(), []);
  useAnnotationImmediateFlushListeners({ runId, nodeId, readOnly, onFlush: triggerFlush });

  usePwaUpdateGuard(
    async () => {
      if (readOnly) return;
      await flushRef.current();
      await inkDraftVault.drainVaultWrites();
      const unconfirmed = pendingRef.current;
      if (!unconfirmed) return;
      if (localKey && state.kind === 'native' && unconfirmed.draft.kind === 'native') {
        if (
          !(await remember(
            state,
            { draft: unconfirmed.draft, mutationId: unconfirmed.mutationId },
            syncStatusRef.current === 'denied' ? 'denied' : 'failed',
          ))
        ) {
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
    queuedSaveRef.current = null;
    debouncedSaveRef.current = null;
    clearDebounceTimers();
    clearRetryTimer();
    retryAttemptRef.current = 0;

    setState({ kind: 'loading', message: '正在读取题干圈画…' });
    setPending(null);
    setLocalSaved(undefined);
    setSaving(false);
    setStatus('');
    updateSyncStatus('synced');
    locked.current = false;

    void (async () => {
      if (localKey && !inkDraftVault.isHydrated()) {
        await inkDraftVault.ensureHydrated().catch(() => {});
        if (ac.signal.aborted) return;
      }

      let cached: z.infer<typeof storedInkSchema> | undefined;
      if (localKey) {
        try {
          const raw = inkDraftVault.readSync(localKey) ?? null;
          if (raw !== null) cached = storedInkSchema.parse(JSON.parse(raw));
          localCopy.current = { key: localKey, raw };
        } catch {
          // Corrupt local record must not be overwritten
        }
      }
      const restored = discard
        ? null
        : oldPending?.draft.kind === 'native'
          ? oldPending
          : cached?.pending
            ? inkChange(cached.pending)
            : null;
      if (discard && cached) {
        await remember(cached.confirmed, undefined, 'synced');
        if (ac.signal.aborted) return;
        cached = { confirmed: cached.confirmed };
      }

      const maybeRetryAfterActivation = () => {
        if (
          startedWhileInactive &&
          activeRef.current &&
          localKey &&
          !locked.current &&
          restored?.draft.kind === 'native'
        ) {
          setRetry((value) => value + 1);
        }
      };

      const showLocal = () => {
        if (ac.signal.aborted) return;
        if (!cached) {
          if (localKey && lastNativeRef.current?.key === localKey) {
            setState(lastNativeRef.current.draft);
            setPending(restored);
            if (restored) {
              setLocalSaved(false);
              updateSyncStatus('failed');
              setStatus('题干圈画保存失败。');
              maybeRetryAfterActivation();
            }
            return;
          }
          setState(unavailable);
          return;
        }
        if (localKey) lastNativeRef.current = { key: localKey, draft: cached.confirmed };
        setState(cached.confirmed);
        setPending(restored);
        if (restored) {
          setLocalSaved(restored.mutationId === cached.pending?.mutationId);
          updateSyncStatus(cached.syncStatus === 'denied' ? 'denied' : 'failed');
          setStatus('题干圈画保存失败。');
          maybeRetryAfterActivation();
        }
      };

      try {
        const result = await client.getNodeAnnotation(runId, nodeId, ac.signal);
        if (ac.signal.aborted) return;
        if (!result.ok) {
          if (result.error.retryable) showLocal();
          else setState(unavailable);
          return;
        }
        const remote = readAnnotationDraft(result.value, nodeId);
        if (localKey && remote.kind === 'native') {
          lastNativeRef.current = { key: localKey, draft: remote };
        }
        setState(remote);
        if (remote.kind !== 'native') return;
        if (restored) void save(restored, cached?.confirmed ?? remote);
        else void remember(remote, undefined, 'synced');
      } catch {
        showLocal();
      }
    })();

    const onOnline = () => {
      const change = pendingRef.current;
      if (localKey && !locked.current && change?.draft.kind === 'native') {
        clearDebounceTimers();
        clearRetryTimer();
        debouncedSaveRef.current = null;
        retryAttemptRef.current = 0;
        setRetry((value) => value + 1);
      }
    };
    window.addEventListener('online', onOnline, { signal: ac.signal });
    return () => {
      const trailing = debouncedSaveRef.current;
      clearDebounceTimers();
      clearRetryTimer();
      debouncedSaveRef.current = null;
      if (localKey) inkDraftVault.flushSyncOnTeardown(localKey);
      if (trailing && !readOnly) {
        void client
          .saveNodeAnnotation(
            { runId, nodeId, mutationId: trailing.change.mutationId, expectedRevision: trailing.change.draft.revision, draft: trailing.change.payload },
            AbortSignal.timeout(5_000),
          )
          .then(async (res) => {
            if (res.ok && res.value.status === 'saved' && trailing.change.draft.kind === 'native') {
              if (localKey) {
                const curRaw = inkDraftVault.readSync(localKey);
                if (curRaw && curRaw.includes(trailing.change.mutationId)) {
                  const nextConfirmed = {
                    ...trailing.change.draft,
                    revision: res.value.newRevision,
                    strokes: compactConfirmedNativeStrokes(trailing.change.draft.strokes),
                  };
                  await inkDraftVault.write(
                    localKey,
                    JSON.stringify({ confirmed: nextConfirmed, syncStatus: 'synced' }),
                  );
                }
              }
              clearAnnotationSyncEntry(runId, nodeId, draftScope);
            } else {
              const denied = !res.ok && isTerminalAnnotationDeniedError(res.error);
              setAnnotationSyncStatus(runId, nodeId, denied ? 'denied' : 'failed', undefined, { localScope: draftScope });
            }
          })
          .catch(() => {
            setAnnotationSyncStatus(runId, nodeId, 'failed', undefined, { localScope: draftScope });
          });
      }
      ac.abort();
    };
  }, [clearDebounceTimers, clearRetryTimer, client, draftScope, localKey, nodeId, readOnly, remember, retry, runId, save, setPending, updateSyncStatus]);

  useEffect(() => {
    probedCorrectionKeyRef.current = null;
    setPhase('scratch');
    setCorrectionState(null);
  }, [client, nodeId, readOnly, runId]);

  useEffect(() => {
    if (!readOnly) return;
    const probeKey = `${runId}:${nodeId}`;
    if (probedCorrectionKeyRef.current === probeKey) return;
    probedCorrectionKeyRef.current = probeKey;
    const ac = new AbortController();
    let settled = false;
    void client
      .getNodeAnnotation(runId, nodeId, ac.signal, { phase: 'correction' })
      .then((result) => {
        if (ac.signal.aborted) return;
        settled = true;
        if (!result.ok) {
          probedCorrectionKeyRef.current = null;
          return;
        }
        const parsed = annotationResponseSchema.safeParse(result.value);
        if (!parsed.success) return;
        const candidate = readAnnotationDraft(result.value, nodeId);
        const hasHistorical =
          parsed.data.historical !== undefined || parsed.data.historicalIssue !== undefined;
        const hasNativeStrokes =
          candidate.kind === 'native' && candidate.strokes.some((s) => !s.deleted);
        if (hasHistorical || hasNativeStrokes) {
          setCorrectionState(candidate);
        }
      })
      .catch(() => {
        if (!ac.signal.aborted) probedCorrectionKeyRef.current = null;
      });
    return () => {
      if (!settled) probedCorrectionKeyRef.current = null;
      ac.abort();
    };
  }, [client, nodeId, readOnly, runId]);

  const shown =
    readOnly && phase === 'correction' && correctionState
      ? correctionState
      : (pending?.draft ?? state);

  const discardLocalAndReload = useCallback(() => {
    clearDebounceTimers();
    clearRetryTimer();
    debouncedSaveRef.current = null;
    discardNext.current = true;
    setRetry((value) => value + 1);
  }, [clearDebounceTimers, clearRetryTimer]);

  return {
    state, shown, retrySeq: retry, pending, localSaved, saving, syncStatus,
    status, setStatus, phase, setPhase, correctionState,
    save, scheduleSave, flush, discardLocalAndReload,
  };
}
