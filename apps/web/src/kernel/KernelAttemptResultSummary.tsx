/**
 * 已交卷/复盘态统一结果汇总面板与补充复盘数据静默拉取 hook：
 * - 总分/正确数、正确率环、待批题数、待自评题数、作答用时及各题型模块得分明细；
 * - 未公布（after_due / 手动公布）态倒计时与回执横幅 + 「立即刷新」同步；
 * - 结果筛选切换条（全部 / 错题 / 待批 / 未作答 / 不会 / 已订正；公布前仅展示全部 / 未作答安全子集）与一键「练习本卷错题（N 题）」。
 */
import type { ProjectedView } from '@learning-kernel/core';
import { type PublicRunSpec, parseQuestionSlotMeta, type RunBootstrapData } from '@ownclass/web-sdk';
import {
  isGradeableDelivery,
  type RubricReview,
  rubricReviewSchema,
  rubricSchema,
  selectEffectiveNodeDelivery,
  type StudentAttemptContext,
  studentAssignmentListDataSchema,
  studentAttemptContextSchema,
  type StudentQuestionReviewFact,
  studentQuestionReviewFactsSchema,
} from '@tutor/contract';
import { BookX, RotateCcw } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useInRouterContext, useLocation, useNavigate } from 'react-router';
import { z } from 'zod';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { workflowStartOptions } from '@/features/practice-prefs/practice-preference-store';
import { attemptTimeLabel } from '@/features/question-display/attempt-time-label';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import { resolveWrongPracticeHref, type WrongPracticeLaunchResult } from '@/features/student/use-wrong-practice-launcher';
import { classifySettledNodeOutcome, KERNEL_QUESTION_TYPE_LABELS } from './kernel-attempt-formatters.js';
import { projectedViewPayloadSchema } from './kernel-view-schema.js';
import { KernelPendingReleaseBanner } from './KernelPendingReleaseBanner.js';

export type AttemptResultFilterKey = 'all' | 'wrong' | 'pending' | 'unsure' | 'corrected';
export type AttemptResultSummaryFilterKey = AttemptResultFilterKey | 'unanswered';
export type AttemptResultFilterChangeHandler =
  | ((next: AttemptResultSummaryFilterKey) => void)
  | ((next: AttemptResultFilterKey) => void);

const STUDENT_HEADERS = { 'x-portal': 'student' } as const;
const wrongLaunchResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({ id: z.string().optional(), attemptId: z.string().optional(), runId: z.string().optional() }),
});
const assignmentSessionViewSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    attempt: z
      .object({
        view: projectedViewPayloadSchema.optional(),
      })
      .nullable()
      .optional(),
  }),
});

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isPromiseLike(val: unknown): val is PromiseLike<unknown> {
  return (
    (typeof val === 'object' || typeof val === 'function') &&
    val !== null &&
    typeof Reflect.get(val, 'then') === 'function'
  );
}

function invokeFilterChange(
  handler: AttemptResultFilterChangeHandler,
  next: AttemptResultSummaryFilterKey,
): void {
  if (next === 'unanswered') {
    Reflect.apply(handler, undefined, [next]);
    return;
  }
  handler(next);
}

export interface AttemptReviewSupplementalState {
  readonly contextMeta: StudentAttemptContext | null;
  readonly reviewFactByNodeId: ReadonlyMap<string, StudentQuestionReviewFact>;
  readonly questionKeyByNodeId: ReadonlyMap<string, string>;
  readonly rubricByNodeId: ReadonlyMap<string, RubricReview>;
  readonly correctedNodeIds: ReadonlySet<string>;
  readonly unsureFromFacts: ReadonlySet<string>;
  readonly resolveQuestionKeys: () => Promise<ReadonlyMap<string, string>>;
  readonly updateCorrectionNote: (
    nodeId: string,
    correction: { readonly text: string; readonly revision: number; readonly updatedAt: string } | null,
  ) => void;
  readonly updateRubricReview: (nodeId: string, review: RubricReview) => void;
  readonly dueAt?: string | null | undefined;
  readonly refreshedView?: ProjectedView | null | undefined;
  readonly refreshingRelease?: boolean | undefined;
  readonly refreshRelease?: (() => Promise<void>) | undefined;
}

export function useAttemptReviewSupplementalData({
  attemptId, publicItems, baseUrl = '', enabled,
}: {
  readonly attemptId: string | undefined;
  readonly publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>;
  readonly baseUrl?: string | undefined;
  readonly enabled: boolean;
}): AttemptReviewSupplementalState {
  const [contextMeta, setContextMeta] = useState<StudentAttemptContext | null>(null);
  const [dueAt, setDueAt] = useState<string | null>(null);
  const [refreshedView, setRefreshedView] = useState<ProjectedView | null>(null);
  const [refreshingRelease, setRefreshingRelease] = useState(false);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [reviewFactByNodeId, setReviewFactByNodeId] = useState<ReadonlyMap<string, StudentQuestionReviewFact>>(() => new Map());
  const [rubricByNodeId, setRubricByNodeId] = useState<ReadonlyMap<string, RubricReview>>(() => new Map());
  const contextMetaRef = useRef<StudentAttemptContext | null>(null);
  contextMetaRef.current = contextMeta;
  const refreshInFlightRef = useRef(false);
  const questionKeysStateRef = useRef<{
    scope: string | null;
    settledMap: ReadonlyMap<string, string>;
    inFlight: Promise<ReadonlyMap<string, string>> | null;
  }>({ scope: null, settledMap: new Map(), inFlight: null });

  const hasAnyRubricItem = useMemo(() => {
    for (const item of publicItems.values()) {
      const payload = isPlainRecord(item.publicPayload) ? item.publicPayload : null;
      if (payload && rubricSchema.safeParse(payload['rubric']).success) return true;
    }
    return false;
  }, [publicItems]);

  useEffect(() => {
    setContextMeta(null);
    setDueAt(null);
    setRefreshedView(null);
    setReviewFactByNodeId(new Map());
    setRubricByNodeId(new Map());
  }, [attemptId, baseUrl, enabled]);

  useEffect(() => {
    if (!enabled || !attemptId) {
      questionKeysStateRef.current = { scope: null, settledMap: new Map(), inFlight: null };
      return;
    }
    const scope = `${baseUrl}::${attemptId}`;
    const ac = new AbortController();
    const encodedId = encodeURIComponent(attemptId);

    const contextKeysPromise = (async (): Promise<ReadonlyMap<string, string>> => {
      const keys = new Map<string, string>();
      try {
        const res = await fetch(`${baseUrl}/api/student/attempts/${encodedId}/context`, { credentials: 'include', headers: STUDENT_HEADERS, signal: ac.signal });
        if (!ac.signal.aborted && res.ok) {
          const parsed = z.object({ ok: z.literal(true), data: studentAttemptContextSchema }).safeParse(await res.json());
          if (!ac.signal.aborted && parsed.success) {
            const ctx = parsed.data.data;
            for (const qf of ctx.questionFacts ?? []) { if (qf.questionKey) keys.set(qf.nodeId, qf.questionKey); }
            setContextMeta(ctx);
            if (ctx.sourceType === 'assignment' && ctx.assignmentId && !ctx.answersReleased) {
              try {
                const listRes = await fetch(`${baseUrl}/api/student/assignments`, {
                  credentials: 'include',
                  headers: STUDENT_HEADERS,
                  signal: ac.signal,
                });
                if (!ac.signal.aborted && listRes.ok) {
                  const listParsed = z.object({ ok: z.literal(true), data: studentAssignmentListDataSchema }).safeParse(await listRes.json());
                  if (!ac.signal.aborted && listParsed.success) {
                    const matched = listParsed.data.data.assignments.find((a) => a.id === ctx.assignmentId);
                    setDueAt(matched?.dueAt ?? null);
                  }
                }
              } catch { /* 静默降级 */ }
            }
            if (keys.size > 0) {
              setReviewFactByNodeId((prev) => {
                let changed = false;
                const next = new Map(prev);
                (ctx.questionFacts ?? []).forEach((qf, idx) => {
                  if (!qf.questionKey) return;
                  const existing = next.get(qf.nodeId);
                  if (!existing) {
                    changed = true;
                    next.set(qf.nodeId, {
                      nodeId: qf.nodeId,
                      questionKey: qf.questionKey,
                      questionNo: idx + 1,
                      stemMd: '',
                      studentFlag: qf.studentFlag,
                      canFlag: false,
                      canCorrect: false,
                      correction: null,
                    });
                  } else if (!existing.questionKey) {
                    changed = true;
                    next.set(qf.nodeId, { ...existing, questionKey: qf.questionKey });
                  }
                });
                return changed ? next : prev;
              });
            }
          }
        }
      } catch { /* 静默降级 */ }
      return keys;
    })();

    const reviewFactsKeysPromise = (async (): Promise<ReadonlyMap<string, string>> => {
      const keys = new Map<string, string>();
      try {
        const res = await fetch(`${baseUrl}/api/student/attempts/${encodedId}/review-facts`, { credentials: 'include', headers: STUDENT_HEADERS, signal: ac.signal });
        if (!ac.signal.aborted && res.ok) {
          const parsed = z.object({ ok: z.literal(true), data: studentQuestionReviewFactsSchema }).safeParse(await res.json());
          if (!ac.signal.aborted && parsed.success) {
            for (const q of parsed.data.data.questions) { if (q.questionKey) keys.set(q.nodeId, q.questionKey); }
            setReviewFactByNodeId((prev) => {
              const next = new Map<string, StudentQuestionReviewFact>();
              for (const q of parsed.data.data.questions) {
                const resolvedKey = q.questionKey ?? prev.get(q.nodeId)?.questionKey;
                next.set(q.nodeId, resolvedKey ? { ...q, questionKey: resolvedKey } : q);
              }
              return next;
            });
          }
        }
      } catch { /* 静默降级 */ }
      return keys;
    })();

    const combinedPromise = Promise.all([reviewFactsKeysPromise, contextKeysPromise]).then(
      ([factKeys, ctxKeys]): ReadonlyMap<string, string> => {
        const merged = new Map<string, string>(ctxKeys);
        for (const [nid, qk] of factKeys) merged.set(nid, qk);
        if (!ac.signal.aborted && questionKeysStateRef.current.scope === scope) {
          questionKeysStateRef.current = { scope, settledMap: merged, inFlight: null };
        }
        return merged;
      },
    );
    questionKeysStateRef.current = { scope, settledMap: new Map(), inFlight: combinedPromise };

    if (hasAnyRubricItem) {
      void (async () => {
        try {
          const res = await fetch(`${baseUrl}/api/student/attempts/${encodedId}/rubric`, { credentials: 'include', headers: STUDENT_HEADERS, signal: ac.signal });
          if (!ac.signal.aborted && res.ok) {
            const parsed = z.object({ ok: z.literal(true), data: z.record(z.string(), rubricReviewSchema) }).safeParse(await res.json());
            if (!ac.signal.aborted && parsed.success) setRubricByNodeId(new Map(Object.entries(parsed.data.data)));
          }
        } catch { /* 静默降级 */ }
      })();
    }
    return () => ac.abort();
  }, [attemptId, baseUrl, enabled, hasAnyRubricItem, refreshSeq]);

  const refreshRelease = useCallback(async (): Promise<void> => {
    if (!enabled || !attemptId || refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    setRefreshingRelease(true);
    try {
      const assignmentId = contextMetaRef.current?.assignmentId;
      if (contextMetaRef.current?.sourceType === 'assignment' && assignmentId) {
        const sessionRes = await fetch(
          `${baseUrl}/api/student/assignments/${encodeURIComponent(assignmentId)}/session`,
          { credentials: 'include', headers: STUDENT_HEADERS },
        );
        if (sessionRes.ok) {
          const parsed = assignmentSessionViewSchema.safeParse(await sessionRes.json());
          if (parsed.success && parsed.data.data.attempt?.view) {
            setRefreshedView(parsed.data.data.attempt.view);
          }
        }
      }
      setRefreshSeq((prev) => prev + 1);
    } catch {
      // 刷新异常时保持当前只读等待态，允许学生稍后手动重试
    } finally {
      refreshInFlightRef.current = false;
      setRefreshingRelease(false);
    }
  }, [attemptId, baseUrl, enabled]);

  const resolveQuestionKeys = useCallback(async (): Promise<ReadonlyMap<string, string>> => {
    const expectedScope = enabled && attemptId ? `${baseUrl}::${attemptId}` : null;
    if (!expectedScope) return new Map();
    if (questionKeysStateRef.current.scope !== expectedScope) await Promise.resolve();
    const cur = questionKeysStateRef.current;
    if (cur.scope !== expectedScope) return new Map();
    return cur.inFlight ?? cur.settledMap;
  }, [attemptId, baseUrl, enabled]);

  const updateCorrectionNote = useCallback(
    (nodeId: string, correction: { readonly text: string; readonly revision: number; readonly updatedAt: string } | null) => {
      setReviewFactByNodeId((prev) => {
        const next = new Map(prev);
        const existing = next.get(nodeId);
        next.set(nodeId, existing ? { ...existing, correction } : { nodeId, questionNo: 1, stemMd: '', studentFlag: null, canFlag: false, canCorrect: true, correction });
        return next;
      });
    },
    [],
  );

  const updateRubricReview = useCallback((nodeId: string, review: RubricReview) => {
    setRubricByNodeId((prev) => { const next = new Map(prev); next.set(nodeId, review); return next; });
  }, []);

  const questionKeyByNodeId = useMemo(() => {
    const map = new Map<string, string>();
    for (const qf of contextMeta?.questionFacts ?? []) { if (qf.questionKey) map.set(qf.nodeId, qf.questionKey); }
    for (const [nid, fact] of reviewFactByNodeId) { if (fact.questionKey) map.set(nid, fact.questionKey); }
    return map;
  }, [contextMeta, reviewFactByNodeId]);

  const correctedNodeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [nid, fact] of reviewFactByNodeId) { if (fact.correction?.text && fact.correction.text.trim().length > 0) ids.add(nid); }
    return ids;
  }, [reviewFactByNodeId]);

  const unsureFromFacts = useMemo(() => {
    const ids = new Set<string>();
    for (const [nid, fact] of reviewFactByNodeId) { if (fact.studentFlag === 'unsure') ids.add(nid); }
    return ids;
  }, [reviewFactByNodeId]);

  return {
    contextMeta, reviewFactByNodeId, questionKeyByNodeId, rubricByNodeId,
    correctedNodeIds, unsureFromFacts, resolveQuestionKeys, updateCorrectionNote, updateRubricReview,
    dueAt, refreshedView, refreshingRelease, refreshRelease,
  };
}

export interface KernelAttemptResultSummaryProps {
  readonly spec: PublicRunSpec;
  readonly publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>;
  readonly view: ProjectedView;
  readonly supplemental: AttemptReviewSupplementalState;
  readonly activeFilter: AttemptResultSummaryFilterKey;
  readonly onFilterChange: AttemptResultFilterChangeHandler;
  readonly headerTitle?: string | undefined;
  readonly startedAt?: string | undefined;
  readonly dueAt?: string | null | undefined;
  readonly submittedAt?: string | null | undefined;
  readonly onRefreshRelease?: (() => void | Promise<void>) | undefined;
  readonly baseUrl?: string | undefined;
  readonly onRedoAttempt?: (() => void) | undefined;
  readonly redoLabel?: string | undefined;
}

function resolveFallbackPortalHref(pathname: string, result: WrongPracticeLaunchResult): string {
  const prefix = pathname.startsWith('/p/') ? '/p/learn' : '/s';
  return resolveWrongPracticeHref({ learning: (sub: string) => (sub === '' ? prefix : `${prefix}/${sub.replace(/^\//, '')}`) }, result);
}

function RouterNavigationBridge({ children }: { readonly children: (nav: { readonly pathname: string; readonly go: (to: string) => void }) => ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  return <>{children({ pathname: location.pathname, go: (to) => void navigate(to) })}</>;
}

export function KernelAttemptResultSummary(props: KernelAttemptResultSummaryProps) {
  const inRouter = useInRouterContext();
  if (inRouter) return <RouterNavigationBridge>{(nav) => <ResultSummaryBody {...props} pathname={nav.pathname} onNavigate={nav.go} />}</RouterNavigationBridge>;
  return (
    <ResultSummaryBody
      {...props}
      pathname={typeof window !== 'undefined' ? window.location.pathname : '/s'}
      onNavigate={(to) => { if (typeof window !== 'undefined') window.location.assign(to); }}
    />
  );
}

function ResultSummaryBody({
  spec, publicItems, view: propView, supplemental, activeFilter, onFilterChange,
  headerTitle, dueAt, submittedAt, onRefreshRelease, baseUrl = '', onRedoAttempt, redoLabel = '再做一次', pathname, onNavigate,
}: KernelAttemptResultSummaryProps & { readonly pathname: string; readonly onNavigate: (to: string) => void }) {
  const view = supplemental.refreshedView ?? propView;
  const runtime = useOptionalPortalRuntime();
  const [practiceBusy, setPracticeBusy] = useState(false);
  const [practiceError, setPracticeError] = useState<string | null>(null);
  const [localRefreshing, setLocalRefreshing] = useState(false);
  const refreshBusyRef = useRef(false);
  const latestSupplementalRef = useRef(supplemental);
  latestSupplementalRef.current = supplemental;

  const handleRefreshRelease = useCallback((): void | Promise<void> => {
    if (refreshBusyRef.current) return;
    const suppRefresh = latestSupplementalRef.current.refreshRelease;
    const tasks: PromiseLike<unknown>[] = [];
    if (onRefreshRelease) {
      const maybe = onRefreshRelease();
      if (isPromiseLike(maybe)) tasks.push(maybe);
    }
    if (suppRefresh) {
      tasks.push(suppRefresh());
    }
    if (tasks.length === 0) return;

    refreshBusyRef.current = true;
    setLocalRefreshing(true);
    return Promise.all(tasks)
      .then(() => undefined)
      .finally(() => {
        refreshBusyRef.current = false;
        setLocalRefreshing(false);
      });
  }, [onRefreshRelease]);

  const contextQuestionKeyByNodeId = useMemo(() => {
    const map = new Map<string, string>();
    for (const qf of supplemental.contextMeta?.questionFacts ?? []) { if (qf.questionKey) map.set(qf.nodeId, qf.questionKey); }
    return map;
  }, [supplemental.contextMeta]);

  const stats = useMemo(() => {
    const totalCount = spec.nodes.length;
    const hasDisclosableNodeFeedback = spec.nodes.some((n) => view.nodes?.[n.nodeId]?.feedback !== undefined);
    const breakdownReleased =
      supplemental.contextMeta !== null
        ? supplemental.contextMeta.answersReleased
        : hasDisclosableNodeFeedback;
    const summaryReleased =
      breakdownReleased ||
      view.summary !== undefined ||
      supplemental.contextMeta?.resultCounts != null;

    let correctCount = 0;
    let wrongCount = 0;
    let unansweredCount = 0;
    let pendingCount = 0;
    let pendingSelfCount = 0;
    let pendingRubricCount = 0;
    const wrongQuestionIds: string[] = [];
    const wrongNodes: { readonly nodeId: string; readonly fallbackId: string }[] = [];
    const seenWrongIds = new Set<string>();
    const byType = new Map<string, { total: number; correct: number; wrong: number; pending: number }>();

    for (const nodeSpec of spec.nodes) {
      const nv = view.nodes?.[nodeSpec.nodeId];
      const primaryRef = nodeSpec.slots[0]?.itemRef;
      const item = primaryRef ? publicItems.get(`${primaryRef.itemId}@${primaryRef.version}`) : undefined;
      const meta = parseQuestionSlotMeta(item);
      const payload = isPlainRecord(item?.publicPayload) ? item.publicPayload : null;
      const gradingPolicy = typeof payload?.['gradingPolicy'] === 'string' ? payload['gradingPolicy'] : undefined;
      const fallbackId = typeof payload?.['id'] === 'string' && payload['id'].trim() ? payload['id'] : nodeSpec.nodeId;
      const qid = supplemental.reviewFactByNodeId.get(nodeSpec.nodeId)?.questionKey ?? contextQuestionKeyByNodeId.get(nodeSpec.nodeId) ?? fallbackId;
      const typeLabel = KERNEL_QUESTION_TYPE_LABELS[meta.questionType] || meta.questionType || '题目';

      if (!byType.has(typeLabel)) byType.set(typeLabel, { total: 0, correct: 0, wrong: 0, pending: 0 });
      const bucket = byType.get(typeLabel)!;
      bucket.total += 1;

      const hasGradeableAnswer = isGradeableDelivery(selectEffectiveNodeDelivery(nv));
      const isBlindNode = summaryReleased && !breakdownReleased && nv?.feedback === undefined;
      const settledKind = classifySettledNodeOutcome({
        nodeView: nv,
        readOnly: true,
        answersReleased: breakdownReleased,
        isBlindNode,
        gradingPolicy,
      });

      if (settledKind === 'correct') {
        correctCount += 1;
        bucket.correct += 1;
      } else if (settledKind === 'wrong') {
        wrongCount += 1;
        bucket.wrong += 1;
        wrongNodes.push({ nodeId: nodeSpec.nodeId, fallbackId });
        if (!seenWrongIds.has(qid)) { seenWrongIds.add(qid); wrongQuestionIds.push(qid); }
      } else if (settledKind === 'pending_teacher') {
        pendingCount += 1;
        bucket.pending += 1;
      } else if (settledKind === 'pending_self_review') {
        pendingSelfCount += 1;
      } else if (settledKind === 'unanswered' || (!breakdownReleased && !hasGradeableAnswer)) {
        unansweredCount += 1;
      }

      if (payload && rubricSchema.safeParse(payload['rubric']).success) {
        const rubricReview = supplemental.rubricByNodeId.get(nodeSpec.nodeId);
        if (!rubricReview?.self && !rubricReview?.final) pendingRubricCount += 1;
      }
    }

    if (supplemental.contextMeta?.resultCounts) {
      correctCount = supplemental.contextMeta.resultCounts.correctCount;
      if (breakdownReleased && supplemental.contextMeta.resultCounts.wrongCount !== undefined) {
        wrongCount = supplemental.contextMeta.resultCounts.wrongCount;
      }
      if (supplemental.contextMeta.resultCounts.unansweredCount !== undefined) {
        unansweredCount = supplemental.contextMeta.resultCounts.unansweredCount;
      }
    } else if (view.summary && correctCount === 0 && view.summary.numerator > 0) {
      correctCount = view.summary.numerator;
    }

    const serverScore = supplemental.contextMeta?.score ?? null;
    const accuracyPct = !summaryReleased || totalCount === 0
      ? null
      : serverScore !== null
        ? serverScore
        : Math.round((correctCount / totalCount) * 100);
    const pendingSelfReviewCount = Math.max(
      supplemental.contextMeta?.pendingSelfReviewCount ?? pendingSelfCount,
      pendingRubricCount,
    );
    const breakdownRows = Array.from(byType.entries()).map(([label, b]) => ({ label, ...b }));

    return {
      summaryReleased,
      breakdownReleased,
      totalCount,
      correctCount,
      wrongCount,
      unansweredCount,
      pendingCount: supplemental.contextMeta?.pendingCount ?? pendingCount,
      pendingSelfReviewCount,
      accuracyPct,
      wrongQuestionIds,
      wrongNodes,
      breakdownRows,
    };
  }, [contextQuestionKeyByNodeId, publicItems, spec.nodes, supplemental.contextMeta, supplemental.reviewFactByNodeId, supplemental.rubricByNodeId, view]);

  const timeDisplay = useMemo(() => {
    if (!supplemental.contextMeta) return '—';
    return attemptTimeLabel(supplemental.contextMeta.time);
  }, [supplemental.contextMeta]);

  async function launchWrongQuestionsPractice() {
    if (stats.wrongNodes.length === 0 || practiceBusy) return;
    setPracticeBusy(true);
    setPracticeError(null);
    try {
      const resolvedKeyMap = await supplemental.resolveQuestionKeys();
      const latestSupp = latestSupplementalRef.current;
      const questionIds: string[] = [];
      const seen = new Set<string>();
      for (const entry of stats.wrongNodes) {
        const resolved = resolvedKeyMap.get(entry.nodeId) ?? latestSupp.questionKeyByNodeId.get(entry.nodeId) ?? latestSupp.reviewFactByNodeId.get(entry.nodeId)?.questionKey ?? entry.fallbackId;
        if (!seen.has(resolved)) { seen.add(resolved); questionIds.push(resolved); }
      }
      const meta = latestSupp.contextMeta ?? supplemental.contextMeta;
      const sourceTitle = (meta?.unitTitle ?? meta?.assignmentTitle ?? headerTitle ?? '本卷错题专项').slice(0, 200);
      const res = await fetch(`${baseUrl}/api/student/wrong-practice`, {
        method: 'POST', credentials: 'include',
        headers: { ...STUDENT_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ questionIds, scope: { kind: 'result', sourceTitle }, ...workflowStartOptions() }),
      });
      const body: unknown = await res.json();
      if (!res.ok) {
        const msg = isPlainRecord(body) && typeof body['message'] === 'string' ? body['message'] : `创建错题专项练习失败（${res.status}）`;
        throw new Error(msg);
      }
      const parsed = wrongLaunchResponseSchema.parse(body);
      onNavigate(runtime ? resolveWrongPracticeHref(runtime.routes, parsed.data) : resolveFallbackPortalHref(pathname, parsed.data));
    } catch (err) {
      setPracticeError(err instanceof Error ? err.message : '创建错题练习失败，请稍后重试。');
    } finally {
      setPracticeBusy(false);
    }
  }

  // B-D9：公布前严禁暴露「错题」「待批」等判分标签，仅开放零泄露的「全部 / 未作答」安全子集
  const filterTabs: readonly { readonly key: AttemptResultSummaryFilterKey; readonly label: string; readonly count: number }[] =
    stats.breakdownReleased
      ? [
          { key: 'all', label: '全部', count: stats.totalCount },
          { key: 'wrong', label: '错题', count: stats.wrongCount },
          { key: 'pending', label: '待批', count: stats.pendingCount },
          { key: 'unanswered', label: '未作答', count: stats.unansweredCount },
          { key: 'unsure', label: '不会', count: supplemental.unsureFromFacts.size },
          { key: 'corrected', label: '已订正', count: supplemental.correctedNodeIds.size },
        ]
      : [
          { key: 'all', label: '全部', count: stats.totalCount },
          { key: 'unanswered', label: '未作答', count: stats.unansweredCount },
        ];

  const resolvedDueAt = dueAt !== undefined ? dueAt : supplemental.dueAt;
  const resolvedSubmittedAt =
    submittedAt !== undefined ? submittedAt : supplemental.contextMeta?.submittedAt;
  const isRefreshingRelease = localRefreshing || Boolean(supplemental.refreshingRelease);

  const ringRadius = 28;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = stats.accuracyPct !== null ? ringCircumference * (1 - Math.max(0, Math.min(100, stats.accuracyPct)) / 100) : ringCircumference;

  return (
    <section aria-label="交卷结果汇总" data-slot="kernel-attempt-result-summary" className="space-y-4 rounded-xl border border-[var(--border-hairline)] bg-card p-5 text-card-foreground shadow-[var(--card-shadow)] sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="relative flex size-18 shrink-0 items-center justify-center" aria-hidden="true">
            <svg viewBox="0 0 68 68" className="size-18">
              <circle cx="34" cy="34" r={ringRadius} fill="none" stroke="currentColor" strokeWidth="6" className="text-muted" />
              {stats.accuracyPct !== null ? (
                <circle cx="34" cy="34" r={ringRadius} fill="none" stroke="currentColor" strokeWidth="6" strokeLinecap="round"
                  strokeDasharray={ringCircumference} strokeDashoffset={ringOffset} transform="rotate(-90 34 34)" className="text-primary" />
              ) : null}
            </svg>
            <span className="absolute text-sm font-bold text-foreground tabular-nums">
              {stats.accuracyPct !== null ? `${stats.accuracyPct}%` : '待公布'}
            </span>
          </div>
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">
                {stats.summaryReleased ? `答对 ${stats.correctCount} / ${stats.totalCount} 题` : '已交卷，成绩与解析待公布'}
              </h2>
              {stats.pendingCount > 0 ? <Badge variant="warning">待批 {stats.pendingCount} 题</Badge> : null}
              {stats.pendingSelfReviewCount > 0 ? <Badge variant="info">待自评 {stats.pendingSelfReviewCount} 题</Badge> : null}
            </div>
            <p className="text-xs text-muted-foreground tabular-nums">
              作答用时：{timeDisplay}
              {stats.breakdownReleased && stats.wrongCount > 0 ? ` · 本卷错题 ${stats.wrongCount} 题` : ''}
              {stats.unansweredCount > 0 ? ` · 未作答 ${stats.unansweredCount} 题` : ''}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {stats.breakdownReleased && stats.wrongQuestionIds.length > 0 ? (
            <Button type="button" disabled={practiceBusy} onClick={() => void launchWrongQuestionsPractice()} className="min-h-11 gap-1.5 px-4 text-sm font-semibold">
              <BookX aria-hidden className="size-4" />
              <span>{practiceBusy ? '正在组卷…' : `练习本卷错题（${stats.wrongQuestionIds.length} 题）`}</span>
            </Button>
          ) : null}
          {onRedoAttempt ? (
            <Button type="button" variant="outline" onClick={onRedoAttempt} className="min-h-11 gap-1.5 px-3.5 text-sm">
              <RotateCcw aria-hidden className="size-4" /><span>{redoLabel}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {!stats.summaryReleased ? (
        <KernelPendingReleaseBanner
          dueAt={resolvedDueAt}
          submittedAt={resolvedSubmittedAt}
          attemptNo={supplemental.contextMeta?.attemptNo}
          attemptId={supplemental.contextMeta?.attemptId}
          refreshing={isRefreshingRelease}
          onRefresh={handleRefreshRelease}
        />
      ) : null}

      {practiceError ? <p role="alert" className="text-xs text-destructive">{practiceError}</p> : null}
      {stats.breakdownReleased && stats.breakdownRows.length > 0 ? (
        <div className="overflow-x-auto rounded-lg border border-[var(--border-hairline)]">
          <table className="w-full text-left text-xs tabular-nums" aria-label="各题型模块得分明细">
            <thead className="border-b border-[var(--border-hairline)] bg-[var(--surface-subtle)]/65 text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">题型模块</th>
                <th className="px-3 py-2 font-medium">题量</th>
                <th className="px-3 py-2 font-medium">答对</th>
                <th className="px-3 py-2 font-medium">错题</th>
                <th className="px-3 py-2 font-medium">待批</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-hairline)]">
              {stats.breakdownRows.map((row) => (
                <tr key={row.label}>
                  <td className="px-3 py-2 font-medium text-foreground">{row.label}</td>
                  <td className="px-3 py-2 text-muted-foreground">{row.total}</td>
                  <td className="px-3 py-2 text-[var(--status-success-fg)]">{row.correct}</td>
                  <td className="px-3 py-2 text-[var(--status-danger-fg)]">{row.wrong}</td>
                  <td className="px-3 py-2 text-muted-foreground">{row.pending}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {stats.totalCount > 0 ? (
        <div role="group" aria-label="交卷结果筛选" className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-hairline)] pt-3">
          {filterTabs.map((tab) => {
            const selected = activeFilter === tab.key;
            return (
              <button key={tab.key} type="button" aria-pressed={selected} onClick={() => invokeFilterChange(onFilterChange, tab.key)}
                className={`inline-flex min-h-11 items-center gap-1 rounded-lg border px-3 py-1.5 text-xs font-medium tabular-nums transition-colors ${selected ? 'border-primary bg-[var(--surface-selected)] font-semibold text-foreground' : 'border-[var(--border-hairline)] bg-[var(--surface-subtle)]/55 text-muted-foreground hover:bg-card hover:text-foreground'}`}>
                <span>{tab.label}</span><span className="text-[11px] opacity-80">({tab.count})</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
