/**
 * 顶部折叠题目复盘摘要条：
 * - 与题卡内建订正工作台共用 React Query `["student", "attempt-review-facts", attemptId]` 缓存实时联动；
 * - 受控同步修订号避免过期 defaultValue 冲突，并提供一键定位到对应题卡订正台入口。
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CORRECTION_TEXT_MAX_LENGTH,
  type StudentQuestionReviewFact,
  type StudentQuestionReviewFactWrite,
  studentQuestionReviewFactsSchema,
} from "@tutor/contract";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { z } from "zod";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { callApiData } from "@/lib/api-response";

const studentHeaders = { "x-portal": "student" };
export const OPEN_NODE_CORRECTION_EVENT = "ownclass:open-node-correction";

function jumpToNodeCorrectionCard(nodeId: string): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<{ readonly nodeId: string }>(OPEN_NODE_CORRECTION_EVENT, {
      detail: { nodeId },
    }),
  );
  requestAnimationFrame(() => {
    document.getElementById(`node-${nodeId}`)?.scrollIntoView?.({
      behavior: "smooth",
      block: "start",
    });
  });
}

function QuestionReviewForm({
  question,
  busy,
  save,
}: {
  readonly question: StudentQuestionReviewFact;
  readonly busy: boolean;
  readonly save: (write: StudentQuestionReviewFactWrite) => void;
}) {
  const [draftText, setDraftText] = useState<string>(
    () => question.correction?.text ?? "",
  );

  useEffect(() => {
    setDraftText(question.correction?.text ?? "");
  }, [question.correction?.revision, question.correction?.text]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    save({
      kind: "correction",
      text: draftText,
      expectedRevision: question.correction?.revision ?? 0,
    });
  }

  const hasSavedNote = Boolean(
    question.correction?.text && question.correction.text.trim().length > 0,
  );

  return (
    <li className="space-y-2 rounded-lg border border-[var(--border-hairline)] bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm font-medium text-foreground">
            第 {question.questionNo} 题
          </p>
          {hasSavedNote ? <Badge variant="success">已订正</Badge> : null}
          {question.studentFlag === "unsure" ? (
            <Badge variant="info">自标存疑</Badge>
          ) : null}
        </div>
        {question.canCorrect ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-9 max-md:min-h-11 pointer-coarse:min-h-11 text-xs"
            onClick={() => jumpToNodeCorrectionCard(question.nodeId)}
          >
            定位到题卡订正台
          </Button>
        ) : null}
      </div>

      <RichMarkdown source={question.stemMd} />

      {question.canFlag ? (
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          aria-pressed={question.studentFlag === "unsure"}
          onClick={() =>
            save({
              kind: "flag",
              flag: question.studentFlag ? null : "unsure",
            })
          }
        >
          {question.studentFlag ? "取消存疑标记" : "标记存疑"}
        </Button>
      ) : question.studentFlag ? (
        <p className="text-sm text-muted-foreground">已标记存疑</p>
      ) : null}

      {question.canCorrect ? (
        <form className="space-y-2" onSubmit={submit}>
          <label className="block text-sm">
            第 {question.questionNo} 题订正笔记
            <textarea
              name="correction"
              maxLength={CORRECTION_TEXT_MAX_LENGTH}
              value={draftText}
              onChange={(event) => setDraftText(event.target.value)}
              className="mt-1 block min-h-20 w-full rounded-md border border-[var(--border-control)] bg-background p-2 text-sm"
            />
          </label>
          <Button type="submit" variant="outline" disabled={busy}>
            保存订正
          </Button>
        </form>
      ) : question.correction?.text.trim() ? (
        <p className="whitespace-pre-wrap text-sm">{question.correction.text}</p>
      ) : null}
    </li>
  );
}

export function AttemptReviewFacts({ attemptId }: { attemptId: string }) {
  const [expanded, setExpanded] = useState(false);
  const queryClient = useQueryClient();
  const path = `/api/student/attempts/${encodeURIComponent(attemptId)}/review-facts`;
  const queryKey = ["student", "attempt-review-facts", attemptId] as const;

  const query = useQuery({
    queryKey,
    enabled: expanded,
    queryFn: ({ signal }) =>
      callApiData(studentQuestionReviewFactsSchema, () =>
        fetch(path, { credentials: "include", headers: studentHeaders, signal }),
      ),
  });

  const mutation = useMutation({
    mutationFn: ({
      nodeId,
      write,
    }: {
      nodeId: string;
      write: StudentQuestionReviewFactWrite;
    }) =>
      callApiData(z.null(), () =>
        fetch(`${path}/${encodeURIComponent(nodeId)}`, {
          credentials: "include",
          method: "PUT",
          headers: { ...studentHeaders, "content-type": "application/json" },
          body: JSON.stringify(write),
        }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey });
    },
  });

  const statusText = useMemo(() => {
    const list = query.data?.questions;
    if (!list || list.length === 0) return null;
    const corrected = list.filter(
      (q) => q.correction?.text && q.correction.text.trim().length > 0,
    ).length;
    const flagged = list.filter((q) => q.studentFlag === "unsure").length;
    const parts: string[] = [];
    if (corrected > 0) parts.push(`已订正 ${corrected} 题`);
    if (flagged > 0) parts.push(`存疑 ${flagged} 题`);
    return parts.length > 0 ? parts.join(" · ") : null;
  }, [query.data?.questions]);

  return (
    <PageShellContainer width="reading">
      <details
        className="my-3 rounded-lg border border-[var(--border-hairline)] bg-card p-3"
        onToggle={(event) => setExpanded(event.currentTarget.open)}
      >
        <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 text-sm font-medium">
          <span>题目复盘</span>
          {statusText ? (
            <span className="text-xs font-normal text-muted-foreground tabular-nums">
              {statusText}
            </span>
          ) : null}
        </summary>
        {expanded && query.isPending && (
          <p role="status" className="mt-2 text-xs text-muted-foreground">
            正在读取本轮题目…
          </p>
        )}
        {query.isError && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {query.error.message}
          </p>
        )}
        {mutation.isError && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {mutation.error.message}
          </p>
        )}
        {mutation.isSuccess && (
          <p role="status" className="mt-2 text-xs text-[var(--status-success-fg)]">
            已保存
          </p>
        )}
        <ol className="mt-3 space-y-2">
          {query.data?.questions.map((question) => (
            <QuestionReviewForm
              key={question.nodeId}
              question={question}
              busy={mutation.isPending}
              save={(write) =>
                mutation.mutate({ nodeId: question.nodeId, write })
              }
            />
          ))}
        </ol>
      </details>
    </PageShellContainer>
  );
}
