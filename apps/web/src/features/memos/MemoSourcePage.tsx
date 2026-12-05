import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { ItemIdSchema } from "@ownclass/workspace-shell/core";
import { dispatchBehavior, emptyPublicStructure, matchingPublicStructureOf, orderingPublicStructureOf, type MemoSourceQuestion } from "@tutor/contract";
import { createReactBlockRegistry } from "@/kernel/react-registries";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { usePortalRuntime } from "@/features/runtime/portal-runtime";

const blocks = createReactBlockRegistry();

function SourceQuestion({ source }: { source: Extract<MemoSourceQuestion, { kind: "question" }> }) {
  const { question, answer } = source;
  const slots = question.matchingSlots ?? [];
  const options = question.matchingOptions?.options ?? question.orderingItems ?? [];
  const display = answer && dispatchBehavior(answer, "display", {
    ...emptyPublicStructure,
    matching: question.matchingOptions
      ? matchingPublicStructureOf(question.matchingOptions, slots.map(slot => slot.id), Object.fromEntries(slots.map(slot => [slot.id, slot.ordinal])))
      : emptyPublicStructure.matching,
    ordering: orderingPublicStructureOf(question.orderingItems ?? []),
  });
  return <>
    {blocks.render({ mode: "readonly", item: {
      itemId: ItemIdSchema.safeParse(question.id).data ?? ItemIdSchema.parse("memo-source-" + source.questionNo),
      kind: "ownclass.question." + question.type, publicPayload: question,
    } })}
    {options.length > 0 && <ul className="space-y-1">{options.map(option =>
      <li key={option.id}><RichMarkdown source={option.text} /></li>)}</ul>}
    <p className="text-sm">我的作答</p>
    <RichMarkdown source={display || "未作答"} />
  </>;
}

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
  const openAttemptHref =
    data?.kind === "question"
      ? routes.learning(
          `attempts/${encodeURIComponent(data.attemptId ?? data.attemptPath.split("/").at(-1) ?? "")}`,
        )
      : null;

  return (
    <PageShellContainer width="reading" className="flex flex-col gap-4">
      <nav aria-label="随笔来源" className="flex flex-wrap gap-2">
        <Button asChild variant="outline"><Link to={routes.learning("memos")}>返回随笔</Link></Button>
        {!source.isFetching && !source.isError && openAttemptHref && (
          <Button asChild variant="outline"><Link to={openAttemptHref}>打开整卷</Link></Button>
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
            <SourceQuestion source={data} />
          </section>
        </>
      )}
    </PageShellContainer>
  );
}
