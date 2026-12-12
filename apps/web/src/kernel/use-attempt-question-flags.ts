import { studentQuestionReviewFactsSchema } from '@tutor/contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { runIdToUuid } from '@/lib/uuid';

/**
 * 单卷双标记状态管理：
 * 1. 本机「待检查」（flagged）：按 [location.origin, accountId, runId] 持久化于 localStorage；
 * 2. 服务端同步「不会」（unsure）：读取 GET /api/student/attempts/:attemptId/review-facts，
 *    切换时乐观更新并调用 PUT /api/student/attempts/:attemptId/review-facts/:nodeId。
 */

const flaggedListSchema = z.array(z.string().min(1));
const reviewFactsEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: studentQuestionReviewFactsSchema,
});

function buildFlaggedStorageKey(accountId: string, runId: string): string {
  const origin = typeof location !== 'undefined' ? location.origin : '';
  return `ownclass:attempt-flagged:${JSON.stringify([origin, accountId, runId])}`;
}

function readStoredFlaggedSet(storageKey: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return new Set();
    const parsed = flaggedListSchema.safeParse(JSON.parse(raw));
    return parsed.success ? new Set(parsed.data) : new Set();
  } catch {
    return new Set();
  }
}

function writeStoredFlaggedSet(storageKey: string, next: ReadonlySet<string>): void {
  try {
    if (next.size === 0) {
      window.localStorage.removeItem(storageKey);
    } else {
      window.localStorage.setItem(storageKey, JSON.stringify([...next]));
    }
  } catch {
    /* 隐私模式或空间已满时保留当前会话内存态，不阻断作答 */
  }
}

export interface UseAttemptQuestionFlagsParams {
  readonly runId: string;
  readonly accountId?: string | null | undefined;
  readonly reviewAttemptId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly enabled?: boolean | undefined;
}

export interface AttemptQuestionFlagsController {
  readonly flagged: ReadonlySet<string>;
  readonly unsure: ReadonlySet<string>;
  readonly toggleFlagged: (nodeId: string) => void;
  readonly toggleUnsure: (nodeId: string) => void;
}

export function useAttemptQuestionFlags({
  runId,
  accountId,
  reviewAttemptId,
  baseUrl = '',
  enabled = true,
}: UseAttemptQuestionFlagsParams): AttemptQuestionFlagsController {
  const normalizedAccount = accountId && accountId.length > 0 ? accountId : 'guest';
  const flaggedKey = useMemo(
    () => buildFlaggedStorageKey(normalizedAccount, runId),
    [normalizedAccount, runId],
  );
  const resolvedAttemptId = useMemo(
    () => (reviewAttemptId && reviewAttemptId.length > 0 ? reviewAttemptId : runIdToUuid(runId)),
    [reviewAttemptId, runId],
  );

  const [flagged, setFlagged] = useState<ReadonlySet<string>>(() => readStoredFlaggedSet(flaggedKey));
  const [unsure, setUnsure] = useState<ReadonlySet<string>>(() => new Set());
  const unsureRef = useRef<ReadonlySet<string>>(unsure);
  unsureRef.current = unsure;
  const latestParamsRef = useRef({ flaggedKey, baseUrl, enabled, resolvedAttemptId });
  latestParamsRef.current = { flaggedKey, baseUrl, enabled, resolvedAttemptId };
  const touchedUnsureNodesRef = useRef<Set<string>>(new Set());
  const mutationSeqRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setFlagged(readStoredFlaggedSet(flaggedKey));
  }, [flaggedKey]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage) return;
      if (event.key === flaggedKey || event.key === null) {
        setFlagged(readStoredFlaggedSet(flaggedKey));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [flaggedKey]);

  useEffect(() => {
    touchedUnsureNodesRef.current.clear();
    mutationSeqRef.current.clear();
    setUnsure(new Set());
    if (!enabled || !resolvedAttemptId) return;

    const ac = new AbortController();
    const url = `${baseUrl}/api/student/attempts/${encodeURIComponent(resolvedAttemptId)}/review-facts`;
    void (async () => {
      try {
        const res = await fetch(url, {
          credentials: 'include',
          headers: { 'x-portal': 'student' },
          signal: ac.signal,
        });
        if (ac.signal.aborted || !res.ok) return;
        const body: unknown = await res.json();
        if (ac.signal.aborted) return;
        const parsed = reviewFactsEnvelopeSchema.safeParse(body);
        if (!parsed.success) return;
        setUnsure((prev) => {
          const next = new Set<string>();
          for (const q of parsed.data.data.questions) {
            if (touchedUnsureNodesRef.current.has(q.nodeId)) {
              if (prev.has(q.nodeId)) next.add(q.nodeId);
            } else if (q.studentFlag === 'unsure') {
              next.add(q.nodeId);
            }
          }
          for (const touched of touchedUnsureNodesRef.current) {
            if (prev.has(touched)) next.add(touched);
          }
          return next;
        });
      } catch {
        /* 独立内核运行态无宿主 attempt 记录或离线时静默降级为会话内状态 */
      }
    })();

    return () => ac.abort();
  }, [baseUrl, enabled, resolvedAttemptId]);

  const toggleFlagged = useCallback((nodeId: string) => {
    if (!nodeId) return;
    const currentFlaggedKey = latestParamsRef.current.flaggedKey;
    setFlagged((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      writeStoredFlaggedSet(currentFlaggedKey, next);
      return next;
    });
  }, []);

  const toggleUnsure = useCallback((nodeId: string) => {
    const { baseUrl: curBaseUrl, enabled: curEnabled, resolvedAttemptId: curAttemptId } =
      latestParamsRef.current;
    if (!nodeId || !curEnabled) return;
    const wasUnsure = unsureRef.current.has(nodeId);
    const nextIsUnsure = !wasUnsure;
    touchedUnsureNodesRef.current.add(nodeId);
    const seq = (mutationSeqRef.current.get(nodeId) ?? 0) + 1;
    mutationSeqRef.current.set(nodeId, seq);

    setUnsure((prev) => {
      const next = new Set(prev);
      if (nextIsUnsure) next.add(nodeId);
      else next.delete(nodeId);
      return next;
    });

    const url = `${curBaseUrl}/api/student/attempts/${encodeURIComponent(curAttemptId)}/review-facts/${encodeURIComponent(nodeId)}`;
    void (async () => {
      try {
        const res = await fetch(url, {
          method: 'PUT',
          credentials: 'include',
          headers: {
            'x-portal': 'student',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            kind: 'flag',
            flag: nextIsUnsure ? 'unsure' : null,
          }),
        });
        if (!mountedRef.current || mutationSeqRef.current.get(nodeId) !== seq) return;
        if (res.status === 401 || res.status === 403 || res.status === 409) {
          setUnsure((prev) => {
            const reverted = new Set(prev);
            if (wasUnsure) reverted.add(nodeId);
            else reverted.delete(nodeId);
            return reverted;
          });
        }
      } catch {
        /* 离线或纯内核沙箱下保留本轮乐观标记 */
      }
    })();
  }, []);

  return { flagged, unsure, toggleFlagged, toggleUnsure };
}
