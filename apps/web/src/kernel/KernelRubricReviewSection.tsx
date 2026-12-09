/**
 * 开放题公开量表（1–4 档）逐维自评、一键 AI 量表参谋（purpose: 'rubric_opinion'）、
 * 分歧并排高亮与最终裁定（保留自评 / 采纳 AI / 自定义）面板。
 */
import {
  aiTaskPublicSchema, RUBRIC_LEVEL_MAX, type Rubric, type RubricReview,
  rubricDisagreementsOf, rubricEffectiveOf, rubricMaxOf, rubricRatingsEqual,
  rubricRatingsProblem, rubricReviewSchema, rubricTotalOf,
} from '@tutor/contract';
import { AlertTriangle, CheckCircle2, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { z } from 'zod';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { callApiData, requestErrorMessage } from '@/lib/api-response';
import { randomUuid } from '@/lib/uuid';

const LEVELS = [1, 2, 3, 4] as const;
const STUDENT_HEADERS = { 'x-portal': 'student' } as const;
const RUBRIC_POLL_INTERVAL_MS = 2500;
const rubricMapEnvelopeSchema = z.record(z.string(), rubricReviewSchema);

export interface KernelRubricReviewSectionProps {
  readonly attemptId: string;
  readonly nodeId: string;
  readonly questionId: string;
  readonly rubric: Rubric;
  readonly initialReview?: RubricReview | undefined;
  readonly baseUrl?: string | undefined;
  readonly onReviewUpdated?: ((review: RubricReview) => void) | undefined;
}

function buildInitialLevelMap(rubric: Rubric, review: RubricReview, source: 'self' | 'final'): Record<string, number> {
  const map: Record<string, number> = {};
  const seed = source === 'final' ? (review.final?.ratings ?? review.self?.ratings ?? review.agent?.ratings ?? []) : (review.self?.ratings ?? []);
  for (const r of seed) {
    if (r.level >= 1 && r.level <= RUBRIC_LEVEL_MAX) map[r.id] = r.level;
  }
  if (source === 'final') {
    for (const item of rubric.items) {
      if (map[item.id] === undefined) map[item.id] = 3;
    }
  }
  return map;
}

export function buildRubricOpinionQuestionPrompt(rubric: Rubric): string {
  const itemsLabel = rubric.items.map((item) => `${item.id}(${item.title})`).join('、');
  return [
    `请结合我的作答与本题公开量表（量表项：${itemsLabel}）逐项给出 1–4 档评定意见及原文依据。`,
    '请在回复末尾附独占一行的 ```rubric-opinion 围栏代码块（闭合 ``` 亦独占一行），严格按以下 JSON 结构输出：',
    '{"ratings":[{"id":"量表项id","level":3,"evidence":"对应原文依据"}],"note":"整体评语"}',
  ].join('\n');
}

export function KernelRubricReviewSection({
  attemptId, nodeId, questionId, rubric, initialReview, baseUrl = '', onReviewUpdated,
}: KernelRubricReviewSectionProps) {
  const targetQuestionId = nodeId || questionId;
  const [review, setReview] = useState<RubricReview>(
    () => initialReview ?? { rubric, self: null, agent: null, final: null, pendingAgentTaskId: null },
  );
  const [selfLevels, setSelfLevels] = useState<Record<string, number>>(() => buildInitialLevelMap(rubric, review, 'self'));
  const [selfNote, setSelfNote] = useState<string>(() => review.self?.note ?? '');
  const [customMode, setCustomMode] = useState(false);
  const [customLevels, setCustomLevels] = useState<Record<string, number>>(() => buildInitialLevelMap(rubric, review, 'final'));
  const [finalNote, setFinalNote] = useState<string>(() => review.final?.note ?? '');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!initialReview) return;
    setReview(initialReview);
    if (initialReview.self) {
      setSelfLevels(buildInitialLevelMap(rubric, initialReview, 'self'));
      setSelfNote(initialReview.self.note);
    }
    setCustomLevels(buildInitialLevelMap(rubric, initialReview, 'final'));
    if (initialReview.final) setFinalNote(initialReview.final.note);
  }, [initialReview, rubric]);

  useEffect(() => {
    if (initialReview !== undefined || !attemptId) return;
    const ac = new AbortController();
    void (async () => {
      try {
        const res = await fetch(`${baseUrl}/api/student/attempts/${encodeURIComponent(attemptId)}/rubric`, { credentials: 'include', headers: STUDENT_HEADERS, signal: ac.signal });
        if (ac.signal.aborted || !res.ok) return;
        const envelope = z.object({ ok: z.literal(true), data: rubricMapEnvelopeSchema }).safeParse(await res.json());
        const remote = envelope.success ? envelope.data.data[nodeId] : undefined;
        if (ac.signal.aborted || !remote) return;
        setReview(remote);
        if (remote.self) {
          setSelfLevels(buildInitialLevelMap(rubric, remote, 'self'));
          setSelfNote(remote.self.note);
        }
        setCustomLevels(buildInitialLevelMap(rubric, remote, 'final'));
        if (remote.final) setFinalNote(remote.final.note);
      } catch { /* 单测未桩化或离线时静默降级 */ }
    })();
    return () => ac.abort();
  }, [attemptId, baseUrl, initialReview, nodeId, rubric]);

  useEffect(() => {
    if (review.pendingAgentTaskId === null || !attemptId) return;
    const ac = new AbortController();
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const res = await fetch(
            `${baseUrl}/api/student/attempts/${encodeURIComponent(attemptId)}/rubric`,
            { credentials: 'include', headers: STUDENT_HEADERS, signal: ac.signal },
          );
          if (ac.signal.aborted || !res.ok) return;
          const envelope = z.object({ ok: z.literal(true), data: rubricMapEnvelopeSchema }).safeParse(await res.json());
          const latest = envelope.success ? envelope.data.data[nodeId] : undefined;
          if (ac.signal.aborted || !latest) return;
          if (
            latest.pendingAgentTaskId !== review.pendingAgentTaskId ||
            latest.agent?.taskId !== review.agent?.taskId ||
            latest.agent?.at !== review.agent?.at
          ) {
            setCustomLevels(buildInitialLevelMap(rubric, latest, 'final'));
            setReview(latest);
            if (latest.agent && latest.agent.taskId !== review.agent?.taskId) {
              setStatusMsg('已同步 AI 量表参谋意见');
              setErrorMsg(null);
            } else if (latest.pendingAgentTaskId === null) {
              setStatusMsg('量表参谋任务已结束，可重新发起或直接完成裁定');
            }
            onReviewUpdated?.(latest);
          }
        } catch {
          /* 轮询期间离线或组件卸载时静默兜底 */
        }
      })();
    }, RUBRIC_POLL_INTERVAL_MS);
    return () => {
      ac.abort();
      window.clearInterval(timer);
    };
  }, [attemptId, baseUrl, nodeId, onReviewUpdated, review.agent?.at, review.agent?.taskId, review.pendingAgentTaskId, rubric]);

  const disagreements = useMemo(
    () => (review.self && review.agent ? new Set(rubricDisagreementsOf(review.self.ratings, review.agent.ratings)) : new Set<string>()),
    [review.agent, review.self],
  );
  const effectiveRatings = useMemo(() => rubricEffectiveOf(review), [review]);
  const maxScore = rubricMaxOf(rubric);

  function acceptUpdated(next: RubricReview, msg: string) {
    setReview(next);
    setStatusMsg(msg);
    setErrorMsg(null);
    onReviewUpdated?.(next);
  }

  async function submitSelfAssessment() {
    const ratings = rubric.items.filter((item) => selfLevels[item.id] !== undefined).map((item) => ({ id: item.id, level: selfLevels[item.id]! }));
    const problem = rubricRatingsProblem(rubric, ratings);
    if (problem) { setErrorMsg(problem); return; }
    setBusy(true); setErrorMsg(null); setStatusMsg(null);
    try {
      const updated = await callApiData(rubricReviewSchema, () =>
        fetch(`${baseUrl}/api/student/attempts/${encodeURIComponent(attemptId)}/rubric/${encodeURIComponent(nodeId)}`, {
          method: 'PUT', credentials: 'include',
          headers: { ...STUDENT_HEADERS, 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'self', ratings, note: selfNote.trim() }),
        }),
      );
      setCustomLevels(buildInitialLevelMap(rubric, updated, 'final'));
      acceptUpdated(updated, '量表自评已保存');
    } catch (err) {
      setErrorMsg(requestErrorMessage(err, '保存量表自评失败，请稍后重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function requestAiRubricOpinion() {
    if (!targetQuestionId) return;
    setBusy(true); setErrorMsg(null); setStatusMsg(null);
    try {
      const task = await callApiData(aiTaskPublicSchema, () =>
        fetch(`${baseUrl}/api/student/ai/tasks`, {
          method: 'POST', credentials: 'include',
          headers: { ...STUDENT_HEADERS, 'content-type': 'application/json' },
          body: JSON.stringify({
            attemptId,
            questionId: targetQuestionId,
            question: buildRubricOpinionQuestionPrompt(rubric),
            channel: 'inapp',
            materials: { annotation: false, draft: false, formalInk: false },
            mutationId: randomUuid(),
            purpose: 'rubric_opinion',
          }),
        }),
      );
      acceptUpdated({ ...review, pendingAgentTaskId: task.id }, '已发起 AI 量表参谋，完成后将自动同步意见');
    } catch (err) {
      setErrorMsg(requestErrorMessage(err, '发起 AI 量表参谋失败。'));
    } finally {
      setBusy(false);
    }
  }

  async function refreshRubricFromServer() {
    setBusy(true); setErrorMsg(null);
    try {
      const data = await callApiData(rubricMapEnvelopeSchema, () =>
        fetch(`${baseUrl}/api/student/attempts/${encodeURIComponent(attemptId)}/rubric`, { credentials: 'include', headers: STUDENT_HEADERS }),
      );
      const latest = data[nodeId];
      if (latest) {
        setCustomLevels(buildInitialLevelMap(rubric, latest, 'final'));
        acceptUpdated(latest, latest.agent ? '已同步 AI 量表参谋意见' : '量表状态已刷新');
      }
    } catch (err) {
      setErrorMsg(requestErrorMessage(err, '刷新量表状态失败。'));
    } finally {
      setBusy(false);
    }
  }

  async function submitFinalDecision(decision: 'self' | 'agent' | 'custom') {
    const customRatings = decision === 'custom'
      ? rubric.items.filter((item) => customLevels[item.id] !== undefined).map((item) => ({ id: item.id, level: customLevels[item.id]! }))
      : undefined;
    if (decision === 'custom' && customRatings) {
      const problem = rubricRatingsProblem(rubric, customRatings);
      if (problem) { setErrorMsg(problem); return; }
    }
    setBusy(true); setErrorMsg(null); setStatusMsg(null);
    try {
      const updated = await callApiData(rubricReviewSchema, () =>
        fetch(`${baseUrl}/api/student/attempts/${encodeURIComponent(attemptId)}/rubric/${encodeURIComponent(nodeId)}`, {
          method: 'PUT', credentials: 'include',
          headers: { ...STUDENT_HEADERS, 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'final', decision, ...(customRatings ? { ratings: customRatings } : {}), note: finalNote.trim() }),
        }),
      );
      setCustomMode(false);
      acceptUpdated(updated, '最终量表裁定已保存');
    } catch (err) {
      setErrorMsg(requestErrorMessage(err, '保存最终裁定失败。'));
    } finally {
      setBusy(false);
    }
  }

  const agentLevelById = new Map(review.agent?.ratings.map((r) => [r.id, r]) ?? []);
  const selfLevelById = new Map(review.self?.ratings.map((r) => [r.id, r]) ?? []);
  const finalMatchesSelf = Boolean(review.final && review.self && review.final.decision === 'self' && rubricRatingsEqual(review.final.ratings, review.self.ratings));
  const finalMatchesAgent = Boolean(review.final && review.agent && review.final.decision === 'agent' && rubricRatingsEqual(review.final.ratings, review.agent.ratings));

  return (
    <section aria-label="开放题量表评定" className="space-y-3.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-foreground">量表自评与裁定</span>
          {effectiveRatings ? (
            <Badge variant="success">当前生效 {rubricTotalOf(effectiveRatings)} / {maxScore} 档{review.final ? '（已裁定）' : '（自评）'}</Badge>
          ) : (
            <Badge variant="warning">待完成自评</Badge>
          )}
          {disagreements.size > 0 ? <Badge variant="info"><AlertTriangle aria-hidden className="mr-1 inline size-3" />{disagreements.size} 项存在分歧</Badge> : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" variant="outline" size="sm" disabled={busy || Boolean(review.pendingAgentTaskId) || !targetQuestionId} onClick={() => void requestAiRubricOpinion()} className="min-h-11 gap-1.5 text-xs">
            <Sparkles aria-hidden className="size-3.5" /><span>{review.pendingAgentTaskId ? 'AI 参谋生成中…' : '请求 AI 量表参谋'}</span>
          </Button>
          {review.pendingAgentTaskId ? (
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void refreshRubricFromServer()} className="min-h-11 text-xs">刷新参谋意见</Button>
          ) : null}
        </div>
      </div>

      <div className="space-y-2.5">
        {rubric.items.map((item) => {
          const hasDisagreement = disagreements.has(item.id);
          const agentEntry = agentLevelById.get(item.id);
          const selfEntry = selfLevelById.get(item.id);
          return (
            <div key={item.id} data-rubric-item={item.id} data-rubric-disagreement={hasDisagreement ? 'true' : undefined}
              className={`space-y-2 rounded-lg border p-3 ${hasDisagreement ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)]/45' : 'border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40'}`}>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="font-semibold text-foreground">{item.title}</div>
                  {item.desc ? <p className="text-muted-foreground">{item.desc}</p> : null}
                </div>
                {hasDisagreement && selfEntry && agentEntry ? (
                  <span className="rounded-md border border-[var(--status-warning-border)] bg-card px-2 py-0.5 text-[11px] font-semibold text-[var(--status-warning-fg)]">
                    分歧：自评 {selfEntry.level} 档 vs AI {agentEntry.level} 档
                  </span>
                ) : agentEntry ? (
                  <span className="text-[11px] text-muted-foreground">AI 参谋：{agentEntry.level} 档</span>
                ) : null}
              </div>

              <div role="group" aria-label={`${item.title}自评档位`} className="flex flex-wrap gap-1.5">
                {LEVELS.map((lv) => {
                  const selected = selfLevels[item.id] === lv;
                  return (
                    <button key={lv} type="button" disabled={busy} aria-label={`${item.title} ${lv} 档`} aria-pressed={selected}
                      onClick={() => setSelfLevels((prev) => ({ ...prev, [item.id]: lv }))}
                      className={`inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border px-3 text-xs font-medium tabular-nums transition-colors ${selected ? 'border-primary bg-[var(--surface-selected)] font-semibold text-primary' : 'border-[var(--border-control)] bg-card text-foreground hover:bg-[var(--surface-hover)]'}`}>
                      {lv} 档
                    </button>
                  );
                })}
              </div>
              {agentEntry?.evidence ? <p className="rounded-md bg-card px-2.5 py-1.5 text-[11px] text-muted-foreground">AI 依据：{agentEntry.evidence}</p> : null}
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-[200px] flex-1 space-y-1">
          <span className="block text-[11px] font-medium text-muted-foreground">自评依据（选填）</span>
          <input type="text" value={selfNote} maxLength={300} disabled={busy} placeholder="一句话记录你的自评理由…"
            onChange={(e) => setSelfNote(e.target.value)} className="min-h-11 w-full rounded-lg border border-[var(--border-control)] bg-card px-3 text-xs text-foreground" />
        </label>
        <Button type="button" size="sm" disabled={busy} onClick={() => void submitSelfAssessment()} className="min-h-11 px-4 text-xs font-semibold">
          {review.self ? '更新量表自评' : '提交量表自评'}
        </Button>
      </div>

      {review.agent ? (
        <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 p-3">
          <div className="font-semibold text-foreground">AI 参谋总评（{rubricTotalOf(review.agent.ratings)} / {maxScore} 档）</div>
          {review.agent.note ? <p className="mt-1 text-muted-foreground">{review.agent.note}</p> : null}
        </div>
      ) : null}

      {review.self || review.agent ? (
        <div className="space-y-2.5 border-t border-[var(--border-hairline)] pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-foreground">最终量表裁定</span>
            {review.final ? (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--status-success-fg)]">
                <CheckCircle2 aria-hidden className="size-3.5" />已裁定（{rubricTotalOf(review.final.ratings)} / {maxScore} 档）
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {review.self ? <Button type="button" variant="outline" size="sm" disabled={busy || finalMatchesSelf} onClick={() => void submitFinalDecision('self')} className="min-h-11 text-xs">保留自评</Button> : null}
            {review.agent ? <Button type="button" variant="outline" size="sm" disabled={busy || finalMatchesAgent} onClick={() => void submitFinalDecision('agent')} className="min-h-11 text-xs">采纳 AI 意见</Button> : null}
            <Button type="button" variant={customMode ? 'secondary' : 'outline'} size="sm" disabled={busy} aria-expanded={customMode} onClick={() => setCustomMode((v) => !v)} className="min-h-11 text-xs">
              自定义最终裁定
            </Button>
          </div>

          {customMode ? (
            <div className="space-y-2.5 rounded-lg border border-[var(--border-control)] bg-[var(--surface-subtle)]/40 p-3">
              {rubric.items.map((item) => (
                <div key={item.id} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{item.title}</span>
                  <div role="group" aria-label={`${item.title}裁定档位`} className="flex gap-1">
                    {LEVELS.map((lv) => {
                      const active = customLevels[item.id] === lv;
                      return (
                        <button key={lv} type="button" aria-label={`裁定 ${item.title} ${lv} 档`} aria-pressed={active}
                          onClick={() => setCustomLevels((prev) => ({ ...prev, [item.id]: lv }))}
                          className={`inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border px-2.5 text-xs font-medium ${active ? 'border-primary bg-[var(--surface-selected)] font-semibold text-primary' : 'border-[var(--border-control)] bg-card text-foreground'}`}>
                          {lv} 档
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-2">
                <input type="text" value={finalNote} maxLength={300} placeholder="裁定说明（选填）" onChange={(e) => setFinalNote(e.target.value)}
                  className="min-h-11 min-w-[180px] flex-1 rounded-lg border border-[var(--border-control)] bg-card px-3 text-xs" />
                <Button type="button" size="sm" disabled={busy} onClick={() => void submitFinalDecision('custom')} className="min-h-11 text-xs font-semibold">
                  保存最终裁定
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {errorMsg ? <p role="alert" className="text-xs text-destructive">{errorMsg}</p> : null}
      {statusMsg ? <p role="status" className="text-xs text-[var(--status-success-fg)]">{statusMsg}</p> : null}
    </section>
  );
}
