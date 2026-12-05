import { QueryClientContext } from '@tanstack/react-query';
import {
  type AiAttemptReviewAction,
  type AiAttemptReviewCreateRequest,
  type AiAttemptReviewDetailData,
  type AiAttemptReviewPreviewData,
  type AiAttemptReviewTaskPublic,
  aiAttemptReviewCreateDataSchema,
  aiAttemptReviewDetailDataSchema,
  aiAttemptReviewListDataSchema,
  aiAttemptReviewPreviewDataSchema,
  aiAttemptReviewTaskPublicSchema,
} from '@tutor/contract';
import { Sparkles } from 'lucide-react';
import { useContext, useEffect, useId, useRef, useState } from 'react';
import { useInRouterContext, useLocation } from 'react-router';
import { type ZodType, z } from 'zod';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { studentAiQueueSummaryKey } from '@/features/student-ai/ai-queue-queries';
import {
  ATTEMPT_REVIEW_PANEL_TARGET,
  ATTEMPT_REVIEW_PARAM,
  attemptReviewQueueKey,
} from '@/features/student-ai/attempt-review-entry';
import { ApiError, callApiData, requestErrorMessage } from '@/lib/api-response';

export interface KernelAttemptReviewPanelProps {
  readonly attemptId: string;
  /** Authenticated namespace/principal identity, never a display name. Remounts private UI on account changes. */
  readonly ownerKey: string;
  /** Eligibility from the server projection; HTTP rechecks submission and release independently. */
  readonly released: boolean;
  readonly baseUrl?: string;
}

const STATUS: Record<AiAttemptReviewTaskPublic['status'], string> = {
  created: '等待领取',
  claimed: '正在分析',
  replied: '已收到报告',
  failed: '处理失败',
  paused: '已暂停',
  cancelled: '已取消',
};

const STATUS_BADGE: Record<
  AiAttemptReviewTaskPublic['status'],
  'neutral' | 'info' | 'success' | 'danger' | 'warning'
> = {
  created: 'neutral',
  claimed: 'info',
  replied: 'success',
  failed: 'danger',
  paused: 'warning',
  cancelled: 'neutral',
};

const ACTION: Record<AiAttemptReviewAction, string> = {
  open: '查看报告',
  cancel: '取消任务',
  archive: '归档任务',
  retry: '重试任务',
};

function RouterAwareReviewSession(props: KernelAttemptReviewPanelProps) {
  const location = useLocation();
  return <ReviewSession {...props} locationSearch={location.search} />;
}

/** Host UI consumes only the formal contract; no retired attempt/answering plugins or local grading. */
export function KernelAttemptReviewPanel(props: KernelAttemptReviewPanelProps) {
  const inRouter = useInRouterContext();
  const sessionKey = `${props.ownerKey}:${props.attemptId}:${props.baseUrl ?? ''}:${props.released}`;
  if (inRouter) {
    return <RouterAwareReviewSession key={sessionKey} {...props} />;
  }
  return (
    <ReviewSession
      key={sessionKey}
      {...props}
      locationSearch={typeof window !== 'undefined' ? window.location.search : ''}
    />
  );
}

function ReviewSession({
  attemptId,
  released,
  baseUrl = '',
  locationSearch,
}: KernelAttemptReviewPanelProps & { readonly locationSearch: string }) {
  const queryClient = useContext(QueryClientContext);
  const [tasks, setTasks] = useState<AiAttemptReviewTaskPublic[]>([]);
  const [preview, setPreview] = useState<AiAttemptReviewPreviewData | null>(null);
  const [detail, setDetail] = useState<AiAttemptReviewDetailData | null>(null);
  const [purpose, setPurpose] = useState('分析本次练习中的问题与改进方法');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [archived, setArchived] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const pending = useRef<AiAttemptReviewCreateRequest | null>(null);
  const inFlight = useRef(false);
  const listVersion = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const handledTargetRef = useRef<string | null>(null);
  const autoOpenedIdRef = useRef<string | null>(null);
  const purposeId = useId();
  const base = `${baseUrl}/api/student/ai/attempt-reviews`;

  function invalidateReviewQueueCaches() {
    if (!queryClient) return;
    void queryClient.invalidateQueries({ queryKey: studentAiQueueSummaryKey });
    void queryClient.invalidateQueries({ queryKey: attemptReviewQueueKey });
  }

  function request<T>(
    schema: ZodType<T>,
    suffix: string,
    signal: AbortSignal,
    input?: unknown
  ): Promise<T> {
    return callApiData(schema, () =>
      fetch(`${base}${suffix}`, {
        credentials: 'include',
        cache: 'no-store',
        signal,
        headers: {
          'x-portal': 'student',
          ...(input === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(input === undefined ? {} : { method: 'POST', body: JSON.stringify(input) }),
      })
    );
  }

  async function refresh(signal: AbortSignal, showArchived = archived) {
    const version = ++listVersion.current;
    try {
      const data = await request(
        aiAttemptReviewListDataSchema,
        `?attemptId=${encodeURIComponent(attemptId)}&archived=${showArchived ? 'only' : 'exclude'}&limit=50`,
        signal
      );
      if (!signal.aborted && version === listVersion.current) {
        setTasks(data.tasks);
        setHasMore(data.nextCursor !== null);
        setDetail((previous) =>
          previous &&
          (data.tasks.some((task) => task.id === previous.task.id) ||
            autoOpenedIdRef.current === previous.task.id)
            ? previous
            : null
        );
      }
    } catch (err) {
      if (!signal.aborted && version === listVersion.current) throw err;
    }
  }

  useEffect(() => {
    const ac = new AbortController();
    controller.current = ac;
    if (released) {
      void refresh(ac.signal, archived).catch((err: unknown) => {
        if (!ac.signal.aborted) {
          setError(requestErrorMessage(err, '读取复盘记录失败。'));
        }
      });
    }
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, attemptId, released, archived]);

  const aiReviewTarget = new URLSearchParams(locationSearch).get(ATTEMPT_REVIEW_PARAM);

  useEffect(() => {
    if (!aiReviewTarget) return;
    const targetKey = `${attemptId}:${released}:${aiReviewTarget}`;
    if (handledTargetRef.current === targetKey) return;

    if (aiReviewTarget === ATTEMPT_REVIEW_PANEL_TARGET) {
      handledTargetRef.current = targetKey;
      sectionRef.current?.scrollIntoView?.({ block: 'start' });
      return;
    }
    if (!released || !z.uuid().safeParse(aiReviewTarget).success) return;

    handledTargetRef.current = targetKey;
    autoOpenedIdRef.current = aiReviewTarget;
    listVersion.current += 1;
    const ac = new AbortController();

    void (async () => {
      try {
        const value = await request(
          aiAttemptReviewDetailDataSchema,
          `/${encodeURIComponent(aiReviewTarget)}`,
          ac.signal
        );
        if (ac.signal.aborted || value.task.attemptId !== attemptId) return;
        let finalTask = value.task;
        if (finalTask.openedAt === null && finalTask.allowedActions.includes('open')) {
          finalTask = await request(
            aiAttemptReviewTaskPublicSchema,
            `/${encodeURIComponent(aiReviewTarget)}/actions`,
            ac.signal,
            { action: 'open' }
          );
          invalidateReviewQueueCaches();
        }
        if (ac.signal.aborted) return;
        setDetail({ ...value, task: finalTask });
        if (finalTask.archivedAt !== null) {
          setArchived(true);
        }
        setTasks((rows) =>
          rows.some((row) => row.id === finalTask.id)
            ? rows.map((row) => (row.id === finalTask.id ? finalTask : row))
            : rows
        );
        sectionRef.current?.scrollIntoView?.({ block: 'start' });
      } catch (err) {
        if (!ac.signal.aborted) {
          autoOpenedIdRef.current = null;
          setError(requestErrorMessage(err, '打开复盘报告失败。'));
        }
      }
    })();

    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiReviewTarget, attemptId, base, released]);

  async function perform(operation: (signal: AbortSignal) => Promise<void>) {
    const ac = controller.current;
    if (!released || inFlight.current || !ac || ac.signal.aborted) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await operation(ac.signal);
    } catch (err) {
      if (!ac.signal.aborted) {
        if (err instanceof ApiError && err.status === 409) {
          pending.current = null;
          setPreview(null);
        }
        setError(requestErrorMessage(err, '操作失败，请刷新后重试。'));
      }
    } finally {
      inFlight.current = false;
      if (!ac.signal.aborted) setBusy(false);
    }
  }

  async function loadPreview(signal: AbortSignal) {
    const value = await request(
      aiAttemptReviewPreviewDataSchema,
      `/preview?attemptId=${encodeURIComponent(attemptId)}`,
      signal
    );
    if (!signal.aborted) {
      pending.current = null;
      setPreview(value);
    }
  }

  async function create(signal: AbortSignal) {
    if (!preview || !purpose.trim()) return;
    const input =
      pending.current ??
      ({
        attemptId,
        mutationId: crypto.randomUUID(),
        expectedPreviewVersion: preview.opaquePreviewVersion,
        purpose: purpose.trim(),
        channel: 'mcp',
      } satisfies AiAttemptReviewCreateRequest);
    pending.current = input;
    listVersion.current += 1;
    const data = await request(aiAttemptReviewCreateDataSchema, '', signal, input);
    if (!signal.aborted) {
      pending.current = null;
      setPreview(null);
      setArchived(false);
      setTasks((previous) => [
        data.task,
        ...previous.filter((task) => task.id !== data.task.id),
      ]);
      invalidateReviewQueueCaches();
    }
  }

  async function action(
    signal: AbortSignal,
    task: AiAttemptReviewTaskPublic,
    name: AiAttemptReviewAction
  ) {
    listVersion.current += 1;
    if (name === 'open') {
      const value = await request(aiAttemptReviewDetailDataSchema, `/${task.id}`, signal);
      const opened = await request(aiAttemptReviewTaskPublicSchema, `/${task.id}/actions`, signal, {
        action: name,
      });
      if (!signal.aborted) {
        autoOpenedIdRef.current = opened.id;
        setDetail({ ...value, task: opened });
        setTasks((rows) => rows.map((row) => (row.id === opened.id ? opened : row)));
        invalidateReviewQueueCaches();
      }
      return;
    }
    const updated = await request(aiAttemptReviewTaskPublicSchema, `/${task.id}/actions`, signal, {
      action: name,
    });
    if (!signal.aborted) {
      setTasks((rows) =>
        name === 'archive'
          ? rows.filter((row) => row.id !== task.id)
          : rows.map((row) => (row.id === task.id ? updated : row))
      );
      if (name === 'archive') {
        if (autoOpenedIdRef.current === task.id) autoOpenedIdRef.current = null;
        setDetail((previous) => (previous?.task.id === task.id ? null : previous));
      }
      invalidateReviewQueueCaches();
    }
  }

  return (
    <section
      ref={sectionRef}
      className="space-y-4 rounded-xl border border-[var(--border-hairline)] bg-card p-5 text-card-foreground shadow-[var(--card-shadow)] sm:p-6"
      aria-label="整卷 AI 复盘"
    >
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-hairline)] pb-3.5">
        <div className="space-y-1">
          <h2 className="flex items-center gap-2 text-base font-semibold text-foreground">
            <Sparkles aria-hidden className="size-4 text-muted-foreground" />
            <span>整卷 AI 复盘</span>
          </h2>
          <p className="max-w-prose text-xs text-muted-foreground sm:text-sm">
            查看完整范围后再确认发送。AI 助教仅提供思路分析与改进建议，不改变平台判分。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={!released || busy}
            onClick={() => {
              void perform(loadPreview);
            }}
          >
            预览整卷复盘
          </Button>
          {released ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                void perform((signal) => refresh(signal));
              }}
            >
              刷新进度
            </Button>
          ) : null}
          {released ? (
            <label className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs text-muted-foreground hover:text-foreground">
              <input
                type="checkbox"
                checked={archived}
                disabled={busy}
                onChange={(event) => {
                  autoOpenedIdRef.current = null;
                  setDetail(null);
                  setArchived(event.target.checked);
                }}
                className="accent-primary"
              />
              <span>已归档</span>
            </label>
          ) : null}
        </div>
      </header>

      {!released ? (
        <p className="rounded-lg bg-[var(--surface-subtle)] px-3.5 py-2.5 text-xs text-muted-foreground sm:text-sm">
          交卷并公布成绩后可发起复盘。
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="break-words text-sm text-destructive">
          {error}
        </p>
      ) : null}

      {preview ? (
        <div className="space-y-3 rounded-xl border border-[var(--border-control)] bg-[var(--surface-subtle)]/65 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">确认本次发送范围</h3>
            <span className="text-xs text-muted-foreground tabular-nums">
              共 {preview.questionCount} 题 · 正确 {preview.counts.correctCount} · 判错{' '}
              {preview.counts.incorrectCount} · 未作答 {preview.counts.unansweredCount} · 待批{' '}
              {preview.counts.pendingCount}
            </span>
          </div>

          <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground sm:text-sm">
            {[...preview.fieldNotes, ...preview.notes].map((note, i) => (
              <li key={i}>{note}</li>
            ))}
          </ul>

          <div className="space-y-1.5">
            <label htmlFor={purposeId} className="block text-xs font-semibold text-foreground">
              希望重点复盘什么？
            </label>
            <Textarea
              id={purposeId}
              value={purpose}
              maxLength={1000}
              rows={2}
              disabled={busy || pending.current !== null}
              onChange={(event) => setPurpose(event.target.value)}
              className="bg-card text-sm"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              需先在「连接 AI」中配置桌面软件连接（MCP），网页不会自动调用外部模型。
            </p>
            <Button
              size="sm"
              disabled={busy || purpose.trim() === ''}
              onClick={() => {
                void perform(create);
              }}
            >
              确认发送给 MCP
            </Button>
          </div>
        </div>
      ) : null}

      {released && tasks.length === 0 ? (
        <p className="text-xs text-muted-foreground sm:text-sm">
          {archived ? '暂无归档复盘。' : '暂无复盘任务。先预览本次练习的发送范围。'}
        </p>
      ) : null}

      {tasks.length > 0 ? (
        <ul className="divide-y divide-[var(--border-hairline)] rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/35">
          {tasks.map((task) => (
            <li key={task.id} className="space-y-2.5 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="break-words text-sm font-medium text-foreground">{task.purpose}</p>
                <Badge variant={STATUS_BADGE[task.status]} role="status">
                  {STATUS[task.status]}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground tabular-nums">
                {task.questionCount} 题
                {task.hasResult && task.openedAt === null ? ' · 有未读报告' : ''}
              </p>
              {task.status === 'created' ? (
                <label className="block text-xs text-muted-foreground">
                  把任务标识交给已连接的 AI 客户端读取复盘内容
                  <input
                    readOnly
                    value={task.id}
                    aria-label="复盘任务 ID"
                    className="mt-1 block w-full max-w-md rounded-lg border border-[var(--border-control)] bg-card px-3 py-1.5 font-mono text-xs text-foreground"
                  />
                </label>
              ) : null}
              {task.errorText ? (
                <p className="text-xs text-destructive">{task.errorText}</p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {task.allowedActions.map((name) => (
                  <Button
                    key={name}
                    variant={name === 'open' ? 'default' : 'outline'}
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      void perform((signal) => action(signal, task, name));
                    }}
                  >
                    {ACTION[name]}
                  </Button>
                ))}
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      {hasMore ? (
        <p className="text-xs text-muted-foreground">
          仅显示最新 50 条复盘，请归档已完成任务后刷新。
        </p>
      ) : null}

      {detail?.result ? (
        <article
          className="space-y-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40 p-4 sm:p-5"
          aria-label="复盘报告"
        >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-3">
            <div>
              <h3 className="text-sm font-semibold text-foreground">复盘报告</h3>
              <p className="text-xs text-muted-foreground">
                以下为 AI 建议，不是新的评分。报告内容按纯文本安全呈现。
              </p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                autoOpenedIdRef.current = null;
                setDetail(null);
              }}
            >
              关闭报告
            </Button>
          </div>

          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
            {detail.result.overview}
          </p>

          {(
            [
              { title: '知识点', findings: detail.result.knowledgeFindings },
              { title: '错因分析', findings: detail.result.errorPatterns },
              { title: '表现说明', findings: detail.result.performanceNotes },
            ] as const
          ).map((section) => (
            <section key={section.title} className="space-y-2">
              <h4 className="text-xs font-semibold tracking-wide text-muted-foreground">
                {section.title}
              </h4>
              {section.findings.length === 0 ? (
                <p className="text-xs text-muted-foreground">未提供该维度分析。</p>
              ) : (
                section.findings.map((finding, i) => (
                  <div
                    key={i}
                    className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-card p-3 text-sm"
                  >
                    <p className="whitespace-pre-wrap break-words text-foreground">
                      {finding.statement}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {finding.basis === 'platform_fact' ? '平台事实' : 'AI 假设'}；置信度{' '}
                      {finding.confidence}；证据题号：
                      {finding.evidenceQuestionNos.join('、') || '无'}
                    </p>
                  </div>
                ))
              )}
            </section>
          ))}

          <section className="space-y-2">
            <h4 className="text-xs font-semibold tracking-wide text-muted-foreground">
              练习建议
            </h4>
            <ul className="space-y-2">
              {detail.result.trainingPlan.map((item, i) => (
                <li
                  key={i}
                  className="rounded-lg border border-[var(--border-hairline)] bg-card p-3 text-sm"
                >
                  <p className="whitespace-pre-wrap break-words text-foreground">{item.action}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    相关题号：{item.relatedQuestionNos.join('、') || '无'}；优先级 {item.priority}
                    {item.caveat ? `；${item.caveat}` : ''}
                  </p>
                </li>
              ))}
            </ul>
          </section>

          <section className="space-y-1.5">
            <h4 className="text-xs font-semibold tracking-wide text-muted-foreground">
              适用边界
            </h4>
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground sm:text-sm">
              {detail.result.limitations.map((item, i) => (
                <li key={i} className="whitespace-pre-wrap break-words">
                  {item}
                </li>
              ))}
            </ul>
          </section>
        </article>
      ) : null}
    </section>
  );
}
