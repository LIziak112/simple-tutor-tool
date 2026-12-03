import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { QuestionSurface } from "@/features/answering/QuestionSurface";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { usePortalRuntime } from "@/features/runtime/portal-runtime";

export default function MemoSourcePage() {
  const { memoId = "" } = useParams<{ memoId: string }>();
  const { clients, routes, subject } = usePortalRuntime();
  const source = useQuery({
    queryKey: ["student", "memo-source-question", subject?.id, memoId],
    queryFn: () => clients.memoSourceQuestionApi(memoId),
    retry: false,
    refetchOnMount: "always",
  });
  const data = source.data;

  return (
    <PageShellContainer width="reading" className="flex flex-col gap-4">
      <nav aria-label="随笔来源" className="flex flex-wrap gap-2">
        <Button asChild variant="outline"><Link to={routes.learning("memos")}>返回随笔</Link></Button>
        {!source.isFetching && !source.isError && data?.kind === "question" && (
          <Button asChild variant="outline"><Link to={data.attemptPath}>打开整卷</Link></Button>
        )}
      </nav>
      {source.isFetching ? (
        <p role="status">正在核对原题来源…</p>
      ) : source.isError || data?.kind !== "question" ? (
        <p role="status">来源当前不可用。</p>
      ) : (
        <>
          <h1 className="text-xl font-semibold">{data.paperTitle}</h1>
          <section aria-labelledby="memo-source-position" className="space-y-4">
            <h2 id="memo-source-position" className="text-base font-semibold">
              第 {data.questionNo} 题 / 共 {data.questionCount} 题
            </h2>
            {data.materials.map((material) => (
              <div key={material.id}>
                {material.title && <h3 className="font-medium">{material.title}</h3>}
                <RichMarkdown source={material.contentMd} />
              </div>
            ))}
            <QuestionSurface question={data.question} answer={data.answer ?? undefined} readOnly />
          </section>
        </>
      )}
    </PageShellContainer>
  );
}
