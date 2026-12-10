import type { RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { usePwaUpdateGuard } from '@/lib/pwa-update-safety';
import {
  type AnnotationChange,
  type AnnotationState,
  annotationResponseSchema,
  inkChange,
  mergeStrokes,
  type NativeDraft,
  type PendingInk,
  readAnnotationDraft,
  storedInkSchema,
} from './kernel-annotation-model.js';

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
  const [state, setState] = useState<AnnotationState>({
    kind: 'loading',
    message: '正在读取题干圈画…',
  });
  const [phase, setPhase] = useState<'scratch' | 'correction'>('scratch');
  const [correctionState, setCorrectionState] = useState<AnnotationState | null>(null);
  const probedCorrectionKeyRef = useRef<string | null>(null);
  const [status, setStatus] = useState('');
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
    if (!active) return;
    const change = pendingRef.current;
    if (becameActive && localKey && !locked.current && change?.draft.kind === 'native') {
      setRetry((value) => value + 1);
    }
  }, [active, localKey]);

  const setPending = useCallback(
    (change: AnnotationChange | null) => {
      pendingRef.current = change;
      pendingScopeRef.current = change ? (localKey ?? null) : null;
      setPendingState(change);
    },
    [localKey],
  );

  const remember = useCallback(
    (confirmed: NativeDraft, unconfirmed?: PendingInk) => {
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
    },
    [localKey],
  );

  const save = useCallback(
    async (change: AnnotationChange, confirmed?: NativeDraft) => {
      if (readOnly || locked.current) return;
      const ac = request.current;
      if (!ac || ac.signal.aborted) return;
      locked.current = true;
      const work = (async () => {
        setPending(change);
        const localInk = Boolean(localKey && confirmed && change.draft.kind === 'native');
        if (localKey && confirmed && change.draft.kind === 'native') {
          setLocalSaved(
            remember(confirmed, { draft: change.draft, mutationId: change.mutationId }),
          );
        }
        setSaving(true);
        setStatus('正在保存…');
        const send = (next: AnnotationChange) =>
          client.saveNodeAnnotation(
            {
              runId,
              nodeId,
              mutationId: next.mutationId,
              expectedRevision: next.draft.revision,
              draft: next.payload,
            },
            AbortSignal.any([ac.signal, AbortSignal.timeout(8_000)]),
          );
        try {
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
              change = inkChange({
                draft: { ...remote, strokes: mergeStrokes(confirmed, change.draft, remote) },
                mutationId: crypto.randomUUID(),
              });
              if (localKey) lastNativeRef.current = { key: localKey, draft: remote };
              setState(remote);
              setPending(change);
              if (change.draft.kind === 'native') {
                setLocalSaved(
                  remember(remote, { draft: change.draft, mutationId: change.mutationId }),
                );
              }
              result = await send(change);
            }
          }
          if (ac.signal.aborted) return;
          if (result.ok && result.value.status === 'saved') {
            const saved = { ...change.draft, revision: result.value.newRevision };
            if (localKey && saved.kind === 'native') {
              lastNativeRef.current = { key: localKey, draft: saved };
            }
            setState(saved);
            if (saved.kind === 'native') remember(saved);
            setPending(null);
            setLocalSaved(undefined);
            setStatus('题干圈画已保存');
          } else if (result.ok && result.value.status === 'revision_conflict') {
            setStatus(
              localInk
                ? '云端圈画已在其他窗口更新，本机待同步笔迹仍保留。'
                : '圈画已在其他窗口更新。重新读取后可继续。',
            );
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
      try {
        await work;
      } finally {
        if (inFlightRef.current === work) inFlightRef.current = null;
      }
    },
    [client, localKey, nodeId, readOnly, remember, runId, setPending],
  );

  usePwaUpdateGuard(
    async () => {
      if (readOnly) return;
      if (inFlightRef.current) await inFlightRef.current;
      const unconfirmed = pendingRef.current;
      if (!unconfirmed) return;
      if (localKey && state.kind === 'native' && unconfirmed.draft.kind === 'native') {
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
        // Corrupt or restricted local record must not be overwritten.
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
      remember(cached.confirmed);
      cached = { confirmed: cached.confirmed };
    }
    setState({ kind: 'loading', message: '正在读取题干圈画…' });
    setPending(null);
    setLocalSaved(undefined);
    setSaving(false);
    setStatus('');
    locked.current = false;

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
        setStatus('题干圈画保存失败。');
        maybeRetryAfterActivation();
      }
    };

    void client
      .getNodeAnnotation(runId, nodeId, ac.signal)
      .then((result) => {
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
        else remember(remote);
      })
      .catch(showLocal);

    const onOnline = () => {
      const change = pendingRef.current;
      if (localKey && !locked.current && change?.draft.kind === 'native') {
        setRetry((value) => value + 1);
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
        if (
          parsed.success &&
          (parsed.data.historical !== undefined || parsed.data.historicalIssue !== undefined)
        ) {
          setCorrectionState(readAnnotationDraft(result.value, nodeId));
        }
      })
      .catch(() => {
        if (!ac.signal.aborted) probedCorrectionKeyRef.current = null;
      });
    return () => {
      if (!settled) probedCorrectionKeyRef.current = null;
      ac.abort();
    };
  }, [active, client, nodeId, readOnly, runId]);

  const shown =
    readOnly && phase === 'correction' && correctionState
      ? correctionState
      : (pending?.draft ?? state);

  const discardLocalAndReload = useCallback(() => {
    discardNext.current = true;
    setRetry((value) => value + 1);
  }, []);

  return {
    state,
    shown,
    retrySeq: retry,
    pending,
    localSaved,
    saving,
    status,
    setStatus,
    phase,
    setPhase,
    correctionState,
    save,
    discardLocalAndReload,
  };
}
