import { useMutation, useQuery } from "@tanstack/react-query";
import {
  studentQuestionReviewFactsSchema,
  type StudentQuestionReviewFact,
  type StudentQuestionReviewFactWrite,
} from "@tutor/contract";
import { useState, type FormEvent } from "react";
import { useParams } from "react-router";
import { z } from "zod";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { Button } from "@/components/ui/button";
import { callApiData } from "@/lib/api-response";
import { KernelStudentAttemptPage } from "@/kernel/KernelStudentAttemptPage";

const studentHeaders = { "x-portal": "student" };

function QuestionReviewForm({
  question,
  busy,
  save,
}: {
  question: StudentQuestionReviewFact;
  busy: boolean;
  save: (write: StudentQuestionReviewFactWrite) => void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = new FormData(event.currentTarget).get("correction");
    if (typeof text !== "string") return;
    save({ kind: "correction", text, expectedRevision: question.correction?.revision ?? 0 });
  }

  return (
    <li className="space-y-2 rounded-lg border p-3">
      <p className="text-sm">第 {question.questionNo} 题</p>
      <RichMarkdown source={question.stemMd} />
      {question.canFlag ? (
        <Button type="button" variant="outline" disabled={busy} aria-pressed={question.studentFlag === "unsure"}
          onClick={() => save({ kind: "flag", flag: question.studentFlag ? null : "unsure" })}>
          {question.studentFlag ? "取消存疑标记" : "标记存疑"}
        </Button>
      ) : question.studentFlag ? <p className="text-sm">已标记存疑</p> : null}
      {question.canCorrect ? (
        <form className="space-y-2" onSubmit={submit}>
          <label className="block text-sm">
            第 {question.questionNo} 题订正笔记
            <textarea name="correction" maxLength={8000} defaultValue={question.correction?.text}
              className="mt-1 block min-h-20 w-full rounded-md border bg-background p-2" />
          </label>
          <Button type="submit" variant="outline" disabled={busy}>保存订正</Button>
        </form>
      ) : question.correction?.text ? <p className="whitespace-pre-wrap text-sm">{question.correction.text}</p> : null}
    </li>
  );
}

function AttemptReviewFacts({ attemptId }: { attemptId: string }) {
  const [expanded, setExpanded] = useState(false);
  const path = `/api/student/attempts/${encodeURIComponent(attemptId)}/review-facts`;
  const query = useQuery({
    queryKey: ["student", "attempt-review-facts", attemptId],
    enabled: expanded,
    queryFn: ({ signal }) => callApiData(studentQuestionReviewFactsSchema, () =>
      fetch(path, { credentials: "include", headers: studentHeaders, signal })),
  });
  const mutation = useMutation({
    mutationFn: ({ nodeId, write }: { nodeId: string; write: StudentQuestionReviewFactWrite }) =>
      callApiData(z.null(), () => fetch(`${path}/${encodeURIComponent(nodeId)}`, {
        credentials: "include",
        method: "PUT",
        headers: { ...studentHeaders, "content-type": "application/json" },
        body: JSON.stringify(write),
      })),
    onSuccess: () => query.refetch(),
  });

  return (
    <PageShellContainer width="reading">
      <details className="my-3 rounded-lg border p-3" onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary className="cursor-pointer text-sm font-medium">题目复盘</summary>
        {expanded && query.isPending && <p role="status">正在读取本轮题目…</p>}
        {query.isError && <p role="alert">{query.error.message}</p>}
        {mutation.isError && <p role="alert">{mutation.error.message}</p>}
        {mutation.isSuccess && <p role="status">已保存</p>}
        <ol className="mt-3 space-y-2">
          {query.data?.questions.map(question => (
            <QuestionReviewForm key={question.nodeId} question={question} busy={mutation.isPending}
              save={write => mutation.mutate({ nodeId: question.nodeId, write })} />
          ))}
        </ol>
      </details>
    </PageShellContainer>
  );
}

export default function StudentAttemptReviewPage() {
  const { attemptId } = useParams<{ attemptId: string }>();
  return (
    <>
      {attemptId && <AttemptReviewFacts key={attemptId} attemptId={attemptId} />}
      <KernelStudentAttemptPage />
    </>
  );
}
