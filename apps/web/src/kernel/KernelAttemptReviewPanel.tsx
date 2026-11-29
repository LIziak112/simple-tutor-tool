import { useEffect, useId, useRef, useState } from 'react';
import {
  aiAttemptReviewCreateDataSchema, aiAttemptReviewDetailDataSchema,
  aiAttemptReviewListDataSchema, aiAttemptReviewPreviewDataSchema,
  aiAttemptReviewTaskPublicSchema,
  type AiAttemptReviewAction, type AiAttemptReviewCreateRequest,
  type AiAttemptReviewDetailData, type AiAttemptReviewPreviewData,
  type AiAttemptReviewTaskPublic,
} from '@tutor/contract';
import type { ZodType } from 'zod';
import { Button } from '@/components/ui/button';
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
  created: '等待领取', claimed: '正在分析', replied: '已收到报告', failed: '处理失败', paused: '已暂停', cancelled: '已取消',
};
const ACTION: Record<AiAttemptReviewAction, string> = {
  open: '查看报告', cancel: '取消任务', archive: '归档任务', retry: '重试任务',
};

/** Host UI consumes only the formal contract; no retired attempt/answering plugins or local grading. */
export function KernelAttemptReviewPanel(props: KernelAttemptReviewPanelProps) {
  return <ReviewSession key={`${props.ownerKey}:${props.attemptId}:${props.baseUrl ?? ''}:${props.released}`} {...props} />;
}
function ReviewSession({ attemptId, released, baseUrl = '' }: KernelAttemptReviewPanelProps) {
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
  const purposeId = useId();
  const base = `${baseUrl}/api/student/ai/attempt-reviews`;

  function request<T>(schema: ZodType<T>, suffix: string, signal: AbortSignal, input?: unknown): Promise<T> {
    return callApiData(schema, () => fetch(`${base}${suffix}`, {
      credentials: 'include', cache: 'no-store', signal,
      headers: { 'x-portal': 'student', ...(input === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(input === undefined ? {} : { method: 'POST', body: JSON.stringify(input) }),
    }));
  }
  async function refresh(signal: AbortSignal, showArchived = archived) {
    const version = ++listVersion.current;
    try {
      const data = await request(aiAttemptReviewListDataSchema,
        `?attemptId=${encodeURIComponent(attemptId)}&archived=${showArchived ? 'only' : 'exclude'}&limit=50`, signal);
      if (!signal.aborted && version === listVersion.current) {
        setTasks(data.tasks); setHasMore(data.nextCursor !== null);
        setDetail(previous => previous && data.tasks.some(task => task.id === previous.task.id) ? previous : null);
      }
    } catch (err) {
      if (!signal.aborted && version === listVersion.current) throw err;
    }
  }
  useEffect(() => {
    const ac = new AbortController(); controller.current = ac;
    if (released) void refresh(ac.signal, archived).catch((err: unknown) => {
      if (!ac.signal.aborted) setError(requestErrorMessage(err, '读取复盘记录失败。'));
    });
    return () => ac.abort();
    // This session is keyed by authenticated owner, attempt and eligibility.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, attemptId, released, archived]);

  async function perform(operation: (signal: AbortSignal) => Promise<void>) {
    const ac = controller.current;
    if (!released || inFlight.current || !ac || ac.signal.aborted) return;
    inFlight.current = true; setBusy(true); setError(null);
    try { await operation(ac.signal); }
    catch (err) {
      if (!ac.signal.aborted) {
        if (err instanceof ApiError && err.status === 409) { pending.current = null; setPreview(null); }
        setError(requestErrorMessage(err, '操作失败，请刷新后重试。'));
      }
    } finally {
      inFlight.current = false;
      if (!ac.signal.aborted) setBusy(false);
    }
  }
  async function loadPreview(signal: AbortSignal) {
    const value = await request(aiAttemptReviewPreviewDataSchema, `/preview?attemptId=${encodeURIComponent(attemptId)}`, signal);
    if (!signal.aborted) { pending.current = null; setPreview(value); }
  }
  async function create(signal: AbortSignal) {
    if (!preview || !purpose.trim()) return;
    const input = pending.current ?? {
      attemptId, mutationId: crypto.randomUUID(), expectedPreviewVersion: preview.opaquePreviewVersion,
      purpose: purpose.trim(), channel: 'mcp',
    } satisfies AiAttemptReviewCreateRequest;
    pending.current = input;
    listVersion.current += 1;
    const data = await request(aiAttemptReviewCreateDataSchema, '', signal, input);
    if (!signal.aborted) {
      pending.current = null; setPreview(null); setArchived(false);
      setTasks(previous => [data.task, ...previous.filter(task => task.id !== data.task.id)]);
    }
  }
  async function action(signal: AbortSignal, task: AiAttemptReviewTaskPublic, name: AiAttemptReviewAction) {
    listVersion.current += 1;
    // Only server-issued allowedActions create these buttons; the service checks again.
    if (name === 'open') {
      const value = await request(aiAttemptReviewDetailDataSchema, `/${task.id}`, signal);
      const opened = await request(aiAttemptReviewTaskPublicSchema, `/${task.id}/actions`, signal, { action: name });
      if (!signal.aborted) { setDetail({ ...value, task: opened }); setTasks(rows => rows.map(row => row.id === opened.id ? opened : row)); }
      return;
    }
    const updated = await request(aiAttemptReviewTaskPublicSchema, `/${task.id}/actions`, signal, { action: name });
    if (!signal.aborted) {
      setTasks(rows => name === 'archive' ? rows.filter(row => row.id !== task.id) : rows.map(row => row.id === task.id ? updated : row));
      if (name === 'archive') setDetail(previous => previous?.task.id === task.id ? null : previous);
    }
  }

  return <section className="m-4 space-y-4 rounded-xl border bg-card p-4 text-card-foreground sm:p-5" aria-label="整卷 AI 复盘">
    <header className="space-y-1">
      <h2 className="text-base font-semibold">整卷 AI 复盘</h2>
      <p className="max-w-prose text-sm text-muted-foreground">查看完整范围后再确认发送。AI 只提供分析建议，不改变平台判分。</p>
    </header>
    {!released && <p className="text-sm">交卷并公布成绩后可发起复盘。</p>}
    {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" disabled={!released || busy} onClick={() => { void perform(loadPreview); }}>预览整卷复盘</Button>
      {released && <Button variant="ghost" disabled={busy} onClick={() => { void perform(signal => refresh(signal)); }}>刷新进度</Button>}
      {released && <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={archived} disabled={busy} onChange={event => { setDetail(null); setArchived(event.target.checked); }} />已归档</label>}
    </div>
    {preview && <div className="space-y-3 border-l-2 border-primary pl-4">
      <h3 className="font-medium">确认本次发送范围</h3>
      <p className="text-sm">共 {preview.questionCount} 题；正确 {preview.counts.correctCount}，判错 {preview.counts.incorrectCount}，未作答 {preview.counts.unansweredCount}，待批 {preview.counts.pendingCount}。</p>
      <ul className="list-disc space-y-1 pl-5 text-sm">{[...preview.fieldNotes, ...preview.notes].map((note, i) => <li key={i}>{note}</li>)}</ul>
      <label htmlFor={purposeId} className="block text-sm font-medium">希望重点复盘什么？</label>
      <textarea id={purposeId} value={purpose} maxLength={1000} rows={2} disabled={busy || pending.current !== null}
        onChange={event => setPurpose(event.target.value)} className="w-full rounded-md border bg-background p-2 text-sm" />
      <Button disabled={busy || purpose.trim() === ''} onClick={() => { void perform(create); }}>确认发送给 MCP</Button>
      <p className="text-xs text-muted-foreground">需先在 AI 连接设置中配置 MCP。网页不会自动调用外部模型。</p>
    </div>}
    {released && tasks.length === 0 && <p className="text-sm text-muted-foreground">{archived ? '暂无归档复盘。' : '暂无复盘任务。先预览本次练习的发送范围。'}</p>}
    <ul className="divide-y">{tasks.map(task => <li key={task.id} className="space-y-2 py-3 first:pt-0">
      <div className="flex flex-wrap items-baseline justify-between gap-2"><p className="break-words font-medium">{task.purpose}</p><span role="status" className="text-sm">{STATUS[task.status]}</span></div>
      <p className="text-xs text-muted-foreground">{task.questionCount} 题{task.hasResult && task.openedAt === null ? ' · 有未读报告' : ''}</p>
      {task.status === 'created' && <label className="block text-xs text-muted-foreground">把任务 ID 交给已连接的 AI，调用 claim_attempt_review<input readOnly value={task.id} aria-label="复盘任务 ID" className="mt-1 block w-full max-w-md rounded border bg-background p-2 text-sm text-foreground" /></label>}
      {task.errorText && <p className="text-sm text-destructive">{task.errorText}</p>}
      <div className="flex flex-wrap gap-2">{task.allowedActions.map(name => <Button key={name} variant={name === 'open' ? 'default' : 'outline'} size="sm" disabled={busy}
        onClick={() => { void perform(signal => action(signal, task, name)); }}>{ACTION[name]}</Button>)}</div>
    </li>)}</ul>
    {hasMore && <p className="text-sm text-muted-foreground">仅显示最新 50 条复盘，请归档已完成任务后刷新。</p>}
    {detail?.result && <article className="max-w-prose space-y-4 border-t pt-4" aria-label="复盘报告">
      <div className="flex items-center justify-between gap-2"><h3 className="font-semibold">复盘报告</h3><Button variant="ghost" size="sm" onClick={() => setDetail(null)}>关闭报告</Button></div>
      <p className="text-xs text-muted-foreground">以下为 AI 建议，不是新的评分。报告内容按纯文本安全呈现。</p>
      <p className="whitespace-pre-wrap break-words text-sm">{detail.result.overview}</p>
      {([
        { title: '知识点', findings: detail.result.knowledgeFindings },
        { title: '错因分析', findings: detail.result.errorPatterns },
        { title: '表现说明', findings: detail.result.performanceNotes },
      ]).map(section => <section key={section.title} className="space-y-2"><h4 className="text-sm font-medium">{section.title}</h4>
        {section.findings.length === 0 ? <p className="text-sm text-muted-foreground">未提供该维度分析。</p> : section.findings.map((finding, i) => <div key={i} className="space-y-1 text-sm"><p className="whitespace-pre-wrap break-words">{finding.statement}</p><p className="text-xs text-muted-foreground">{finding.basis === 'platform_fact' ? '平台事实' : 'AI 假设'}；置信度 {finding.confidence}；证据题号：{finding.evidenceQuestionNos.join('、') || '无'}</p></div>)}
      </section>)}
      <section className="space-y-2"><h4 className="text-sm font-medium">练习建议</h4><ul className="space-y-2">{detail.result.trainingPlan.map((item, i) => <li key={i} className="text-sm"><p className="whitespace-pre-wrap break-words">{item.action}</p><p className="text-xs text-muted-foreground">相关题号：{item.relatedQuestionNos.join('、') || '无'}；优先级 {item.priority}{item.caveat ? `；${item.caveat}` : ''}</p></li>)}</ul></section>
      <section><h4 className="text-sm font-medium">适用边界</h4><ul className="list-disc space-y-1 pl-5 text-sm">{detail.result.limitations.map((item, i) => <li key={i} className="whitespace-pre-wrap break-words">{item}</li>)}</ul></section>
    </article>}
  </section>;
}
