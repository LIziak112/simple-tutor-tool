import { evaluateProjectionAcceptance, type RunId } from '@ownclass/workspace-shell/core';
import {
  belongsToQuestion, hasSubmittedAnswer, latestSubmissions, makeTeacherOpId, postTeacherVerdict, readGradingView, teacherViewSchema,
  type GradeIntent, type TeacherView,
} from '@/features/teacher-grading/teacher-verdict';
import { ApiError } from '@/lib/api-error';
import type { KernelWorkspaceFrameContext } from './kernel-view-schema.js';
import type { KernelInkViewerProps } from './KernelInkViewer.js';
import type { TeacherAttemptDetailData } from '@tutor/contract';
import { ArrowLeft, ClipboardCheck, Download } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { PageShellContainer } from '@/components/patterns/PageShellContainer';
import { Button } from '@/components/ui/button';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import { formatCnTime } from '@/lib/time';
import { KernelTeacherQuestionCard } from './KernelTeacherQuestionCard.js';
import {
  readPersistedTeacherOpIds, resolveInitialSlotLedger, writePersistedTeacherOpIds,
} from './KernelTeacherSlotGradingPanel.js';

export interface KernelTeacherGradingWorkspaceProps {
  readonly runId: RunId;
  readonly namespaceId?: string | undefined;
  readonly principalId?: string | undefined;
  readonly spec: KernelWorkspaceFrameContext['spec'];
  readonly publicItems: KernelWorkspaceFrameContext['publicItems'];
  readonly client: KernelInkViewerProps['client'];
  readonly baseUrl?: string;
  readonly initialView?: unknown;
  readonly teacherReview?: unknown;
  readonly onCommandComplete?: (() => void) | undefined;
  readonly attemptMeta?: TeacherAttemptDetailData | null | undefined;
  readonly backHref?: string | undefined;
  readonly backLabel?: string | undefined;
  readonly pendingQueueHref?: string | undefined;
}

function buildMetaSubtitle(meta: TeacherAttemptDetailData): string {
  const parts: string[] = [];
  if (meta.assignmentTitle) parts.push(`作业：${meta.assignmentTitle}`);
  else if (meta.unitTitle) parts.push(`${meta.unitTitle} · 第 ${meta.attemptNo} 次`);
  if (meta.courseName) parts.push(meta.courseName);
  if (meta.submittedAt) parts.push(`交卷：${formatCnTime(meta.submittedAt)}`);
  else parts.push(`开始：${formatCnTime(meta.startedAt)}`);
  if (typeof meta.activeSec === 'number' && meta.activeSec > 0) {
    parts.push(`有效用时 ${Math.max(1, Math.round(meta.activeSec / 60))} 分钟`);
  }
  return parts.join(' · ');
}

function buildCsvExportHref(meta: TeacherAttemptDetailData): string {
  const qs = new URLSearchParams({ studentId: meta.studentId });
  if (meta.assignmentId) qs.set('assignmentId', meta.assignmentId);
  else if (meta.courseId) qs.set('courseId', meta.courseId);
  return `/api/teacher/export/csv?${qs.toString()}`;
}

export function KernelTeacherGradingWorkspace(props: KernelTeacherGradingWorkspaceProps) {
  const account = useOptionalPortalRuntime()?.subject;
  const principalId = props.principalId ?? (account ? `${account.type}:${account.id}` : undefined);
  return <GradingDesk key={JSON.stringify([props.runId, props.namespaceId, principalId, props.baseUrl])}
    {...props} principalId={principalId} />;
}

interface GradingProblem {
  readonly message: string;
  readonly retry?: GradeIntent;
}

function GradingDesk({
  runId, namespaceId, principalId, spec, publicItems, client, initialView, baseUrl = '',
  onCommandComplete, attemptMeta, backHref, backLabel, pendingQueueHref,
}: KernelTeacherGradingWorkspaceProps) {
  const scope = useMemo(() => ({ namespaceId, accountId: principalId }), [namespaceId, principalId]);
  const [pendingIds] = useState(() => readPersistedTeacherOpIds(runId, scope));
  const initial = useMemo(() => {
    const parsed = teacherViewSchema.safeParse(initialView);
    return parsed.success && parsed.data.runId === runId ? parsed.data : null;
  }, [initialView, runId]);
  const [view, setView] = useState(initial);
  const latest = useRef(view);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [problems, setProblems] = useState<ReadonlyMap<string, GradingProblem>>(() => new Map());
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const locks = useRef(new Set<string>());
  const controller = useRef<AbortController | null>(null);
  const reading = useRef(false);
  const refreshRequired = Array.from(problems.values()).some(p => !p.retry);

  const acceptProjection = useCallback((next: TeacherView) => {
    const previous = latest.current?.projectionVersion;
    if (next.runId !== runId || (previous && (!next.projectionVersion ||
      !evaluateProjectionAcceptance(previous, next.projectionVersion).accept))) return false;
    latest.current = next;
    setView(next);
    return true;
  }, [runId]);

  const refresh = useCallback(async () => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || reading.current || locks.current.size) return;
    reading.current = true;
    setRefreshing(true);
    setLoadError(null);
    try {
      const incoming = await readGradingView(runId, baseUrl, signal);
      if (signal.aborted) return;
      if (!acceptProjection(incoming)) {
        setLoadError('暂时没有取得最新的批改结果，请重试。');
        return;
      }
      setProblems(new Map());
      onCommandComplete?.();
    } catch (error) {
      if (!signal.aborted) setLoadError(error instanceof ApiError ? error.message : '加载批改结果失败，请重试。');
    } finally {
      if (!signal.aborted) {
        reading.current = false;
        setRefreshing(false);
      }
    }
  }, [acceptProjection, baseUrl, runId, onCommandComplete]);

  useEffect(() => {
    const active = new AbortController();
    controller.current = active;
    return () => { active.abort(); reading.current = false; };
  }, []);

  useEffect(() => {
    if (initial) acceptProjection(initial);
    else if (!latest.current) void refresh();
  }, [initial, acceptProjection, refresh]);

  const submit = async (intent: GradeIntent) => {
    const signal = controller.current?.signal;
    const { deliveryId, nodeId, slotId } = intent.target;
    const lock = `mark:${deliveryId}:${slotId}`;
    if (!signal || signal.aborted || reading.current || refreshRequired || locks.current.has(lock)) return;
    const node = latest.current?.nodes[nodeId];
    const visible = node && latestSubmissions(node).get(slotId);
    const ledger = node && resolveInitialSlotLedger(node, slotId, deliveryId);
    if (!node?.allowedCommands.includes('record_verdict') || !belongsToQuestion(node, runId, nodeId) ||
      visible?.deliveryId !== deliveryId || ledger?.target.unitId !== intent.target.unitId ||
      ledger.expectedRevision !== intent.expectedRevision ||
      (intent.action === 'revoke' && intent.revokedFactId !== ledger.winningFactId)) {
      setProblems(previous => new Map(previous).set(lock, { message: '批改记录已更新，请刷新后核对。' }));
      return;
    }
    locks.current.add(lock);
    setPendingKeys(new Set(locks.current));
    setProblems(previous => { const next = new Map(previous); next.delete(lock); return next; });
    const key = JSON.stringify([runId, intent]);
    const operationId = pendingIds.get(key) ?? makeTeacherOpId(intent.action);
    pendingIds.set(key, operationId);
    writePersistedTeacherOpIds(runId, pendingIds, scope);
    function finishOperation() {
      pendingIds.delete(key);
      writePersistedTeacherOpIds(runId, pendingIds, scope);
    }
    try {
      const result = await postTeacherVerdict(runId, intent, operationId, baseUrl, signal);
      if (signal.aborted) return;
      finishOperation();
      if (acceptProjection(result.view)) onCommandComplete?.();
    } catch (error) {
      if (signal.aborted) return;
      const blocked = error instanceof ApiError && [400, 401, 403, 404, 409, 422].includes(error.status);
      if (blocked) finishOperation();
      const message = error instanceof ApiError ? error.message : '未能确认批改结果，请重试。';
      setProblems(previous => new Map(previous).set(lock, { message, ...(blocked ? {} : { retry: intent }) }));
    } finally {
      locks.current.delete(lock);
      if (!signal.aborted) setPendingKeys(new Set(locks.current));
    }
  };

  if (!view) {
    return (
      <PageShellContainer width="wide">
        <div className="mx-auto flex min-h-[50vh] max-w-3xl items-center justify-center gap-3 p-8 text-sm text-muted-foreground">
          {loadError
            ? <><p role="alert">{loadError}</p><Button type="button" onClick={() => void refresh()}>重试</Button></>
            : <p role="status">正在加载教师批改工作区…</p>}
        </div>
      </PageShellContainer>
    );
  }

  const WRONG_OUTCOMES = new Set(['incorrect', 'incomplete', 'uncertain', 'unscorable']);
  let correctCount = 0, wrongCount = 0, partialCount = 0, pendingCount = 0, unansweredCount = 0;
  for (const n of spec.nodes) {
    const entry = view.nodes[n.nodeId];
    const nv = entry && belongsToQuestion(entry, runId, n.nodeId) ? entry : undefined;
    const outcome = nv?.feedback?.verdictFields?.outcome;
    const hasSub = hasSubmittedAnswer(nv);
    if (outcome === 'correct') correctCount += 1;
    else if (!hasSub) unansweredCount += 1;
    else if (outcome === 'partial') partialCount += 1;
    else if (typeof outcome === 'string' && WRONG_OUTCOMES.has(outcome)) wrongCount += 1;
    else pendingCount += 1;
  }
  const gradedCount = correctCount + wrongCount + partialCount;
  const answeredCount = spec.nodes.length - unansweredCount;
  const isSubmittedAttempt =
    Boolean(attemptMeta?.submittedAt) ||
    view.runCompleted === true ||
    spec.nodes.some((n) => (view.nodes?.[n.nodeId]?.attempts?.at(-1)?.deliveries?.length ?? 0) > 0);
  const headingTitle = attemptMeta
    ? `${attemptMeta.studentName} · ${attemptMeta.assignmentTitle ?? attemptMeta.unitTitle ?? attemptMeta.courseName ?? '单卷批改详情'}`
    : '教师批改工作区';

  return (
    <PageShellContainer as="section" width="wide" className="gap-5">
      <header className="flex flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)] sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link
            to={backHref ?? '/t/data'}
            className="inline-flex h-8 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg border border-[var(--border-control)] bg-background px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            <ArrowLeft aria-hidden className="size-3.5" />{backLabel ?? '返回数据页'}
          </Link>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" disabled={refreshing || pendingKeys.size > 0} onClick={() => void refresh()}>刷新批改结果</Button>
            {attemptMeta ? (
              <Button variant="outline" className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 text-xs" asChild>
                <a href={buildCsvExportHref(attemptMeta)} download><Download aria-hidden className="size-3.5" />导出 CSV</a>
              </Button>
            ) : null}
            <Button variant="outline" className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 text-xs" asChild>
              <Link to={pendingQueueHref ?? '/t/data/pending'}><ClipboardCheck aria-hidden className="size-3.5" />进入跨卷待批队列</Link>
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold tracking-tight text-foreground">{headingTitle}</h1>
              {!attemptMeta ? <span className="rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">{view.runId}</span> : null}
            </div>
            {attemptMeta ? <p className="text-xs text-muted-foreground tabular-nums">{buildMetaSubtitle(attemptMeta)}</p> : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span>答对 <b className="text-emerald-600">{correctCount}</b> 题</span>
            <span>答错 <b className="text-rose-600">{wrongCount}</b> 题</span>
            {partialCount > 0 && <span>部分得分 <b className="text-sky-600">{partialCount}</b> 题</span>}
            <span>待批 <b className="text-amber-600">{pendingCount}</b> 题</span>
            <span>未做 <b className="text-foreground">{unansweredCount}</b> 题</span>
            {view.summary ? <span className="font-semibold text-foreground">· 达标题数 {view.summary.numerator} / {view.summary.denominator}</span> : null}
          </div>
        </div>
      </header>

      <div className="lg:grid lg:grid-cols-[224px_minmax(0,1fr)] lg:items-start lg:gap-5">
        <aside className="mb-5 lg:sticky lg:top-16 lg:mb-0">
          <nav aria-label="批改目录" className="rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
            <div className="mb-3 flex items-center justify-between">
              <span className="text-xs font-semibold text-foreground">批改目录</span>
              <span className="text-xs text-muted-foreground tabular-nums">{gradedCount}/{spec.nodes.length}</span>
            </div>
            <div className="grid grid-cols-6 gap-1.5 sm:grid-cols-8 lg:grid-cols-4">
              {spec.nodes.map((nodeSpec, idx) => {
                const entry = view.nodes[nodeSpec.nodeId];
                const nv = entry && belongsToQuestion(entry, runId, nodeSpec.nodeId) ? entry : undefined;
                const outcome = nv?.feedback?.verdictFields?.outcome;
                const hasSub = hasSubmittedAnswer(nv);
                const isWrong = hasSub && typeof outcome === 'string' && WRONG_OUTCOMES.has(outcome);
                const isPartial = hasSub && outcome === 'partial';
                const statusText = outcome === 'correct'
                  ? '已判对'
                  : !hasSub
                    ? '未提交'
                    : isPartial
                      ? '部分得分'
                      : isWrong
                        ? '已判错'
                        : '待批改';
                const tone = outcome === 'correct' ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : !hasSub ? 'border-[var(--border-hairline)] bg-background text-muted-foreground hover:text-foreground'
                    : isPartial ? 'border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300'
                      : isWrong ? 'border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                        : 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300';
                return (
                  <a
                    key={nodeSpec.nodeId} href={`#grade-${nodeSpec.nodeId}`} aria-label={`第 ${idx + 1} 题（${statusText}）`}
                    className={`flex h-9 max-md:min-h-11 pointer-coarse:min-h-11 items-center justify-center rounded-lg border text-xs font-semibold tabular-nums transition-colors ${tone}`}
                  >
                    {String(idx + 1).padStart(2, '0')}
                  </a>
                );
              })}
            </div>
            <div className="mt-3.5 flex flex-wrap gap-x-3 gap-y-1.5 border-t border-[var(--border-hairline)] pt-3 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="size-2 rounded-full bg-emerald-500" />已判对</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="size-2 rounded-full bg-rose-500" />已判错</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="size-2 rounded-full bg-sky-500" />部分得分</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="size-2 rounded-full bg-amber-500" />待批改</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="size-2 rounded-full bg-border" />未交</span>
            </div>
          </nav>
        </aside>

        <div className="min-w-0 space-y-5">
          {refreshing && <p role="status">正在刷新批改结果…</p>}
          {loadError && <div role="alert">{loadError} <Button type="button" onClick={() => void refresh()}>重试</Button></div>}
          {Array.from(problems, ([key, problem]) => (
            <div key={key} role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
              {problem.message}
              {problem.retry && !refreshRequired && (
                <Button type="button" variant="outline" disabled={refreshing || pendingKeys.has(key)}
                  onClick={() => { if (problem.retry) void submit(problem.retry); }}>重试</Button>
              )}
            </div>
          ))}
          {spec.nodes.length === 0 || Object.keys(view.nodes).length === 0
            ? <p role="status">这份答卷还没有可查看的题目。</p>
            : answeredCount === 0 ? (
            isSubmittedAttempt ? (
              <div className="flex flex-col gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)] p-4 text-xs text-muted-foreground">
                <p className="font-semibold text-foreground">已交卷：全卷未作答</p>
                <p>本卷共 {spec.nodes.length} 题均为交卷留空（未作答，0 分），不计入本卷错题，也不会加入学生错题本。</p>
              </div>
            ) : (
              <div className="flex flex-col gap-1 rounded-xl border border-[var(--status-info-border)] bg-[var(--status-info-bg)] p-4 text-xs text-[var(--status-info-fg)]">
                <p className="font-semibold">进行中：学生尚未提交作答</p>
                <p>已答 {answeredCount} / 共 {spec.nodes.length} 题；学生逐题提交后刷新页面即可在此批改与回放手写笔迹。</p>
              </div>
            )
          ) : null}
          {spec.nodes.map((nodeSpec, idx) => {
            const nodeView = view.nodes?.[nodeSpec.nodeId];
            if (!nodeView) return null;
            return (
              <KernelTeacherQuestionCard
                key={nodeSpec.nodeId} runId={runId} idx={idx} nodeSpec={nodeSpec} nodeView={nodeView}
                publicItems={publicItems} client={client} attemptMeta={attemptMeta}
                pendingKeys={pendingKeys} disabled={refreshing || refreshRequired}
                onManualGrade={submit} onRevokeManualGrade={submit}
              />
            );
          })}
        </div>
      </div>
    </PageShellContainer>
  );
}
