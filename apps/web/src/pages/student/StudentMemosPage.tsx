import type { MemoKind } from "@tutor/contract";
import { MEMO_KIND_LABEL, memoKindSchema } from "@tutor/contract";
import { NotebookPen } from "lucide-react";
import { useSearchParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { SectionCard } from "@/components/patterns/SectionCard";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { MemoComposer } from "@/features/memos/MemoComposer";
import { MemoList } from "@/features/memos/MemoList";
import { StudentPageHeader } from "@/features/student/student-ui";

export function StudentMemosPage() {
  const [params, setParams] = useSearchParams();
  const kindParsed = memoKindSchema.safeParse(params.get("kind"));
  const kind: MemoKind | undefined = kindParsed.success
    ? kindParsed.data
    : undefined;
  const rawSeq = Number(params.get("seq"));
  const seq = Number.isSafeInteger(rawSeq) && rawSeq > 0 ? rawSeq : undefined;
  const rawParent = Number(params.get("parentMemoSeq"));
  const parentMemoSeq =
    Number.isSafeInteger(rawParent) && rawParent > 0 ? rawParent : undefined;
  const tag = params.get("tag") ?? undefined;

  function setKind(next: MemoKind | undefined): void {
    const copy = new URLSearchParams(params);
    if (next === undefined) copy.delete("kind");
    else copy.set("kind", next);
    setParams(copy, { replace: true });
  }

  return (
    <PageShellContainer width="reading" className="flex flex-col gap-6">
      <StudentPageHeader
        icon={<NotebookPen />}
        title="随笔"
        description="想法、疑问、易错点随手记；任何设备、离线也行。默认仅本人和授权的 Agent 可见；你可以逐条分享给自己的教师。"
      />
      <SectionCard aria-label="记一条">
        <MemoComposer />
      </SectionCard>
      <section aria-label="随笔列表" className="flex flex-col gap-3">
        <Tabs
          value={kind ?? "all"}
          onValueChange={(val) =>
            setKind(val === "all" ? undefined : (val as MemoKind))
          }
        >
          <TabsList
            variant="segmented"
            aria-label="按形态筛选"
            className="flex w-full flex-wrap"
          >
            <TabsTrigger value="all" className="flex-1">
              全部
            </TabsTrigger>
            {memoKindSchema.options.map((option) => (
              <TabsTrigger
                key={option}
                value={option}
                className="flex-1"
              >
                {MEMO_KIND_LABEL[option]}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        {tag !== undefined ? (
          <p className="text-sm text-muted-foreground">
            只看标签 #{tag}{" "}
            <button
              type="button"
              className="text-primary underline-offset-2 hover:underline"
              onClick={() => {
                const copy = new URLSearchParams(params);
                copy.delete("tag");
                setParams(copy, { replace: true });
              }}
            >
              清除
            </button>
          </p>
        ) : null}
        {parentMemoSeq !== undefined ? (
          <p>
            随笔 #{parentMemoSeq} 的关联条目{" "}
            <button
              type="button"
              className="min-h-11 text-primary underline"
              onClick={() => {
                const copy = new URLSearchParams();
                copy.set("seq", String(parentMemoSeq));
                setParams(copy);
              }}
            >
              查看原随笔
            </button>{" "}
            <button
              type="button"
              className="min-h-11"
              onClick={() => setParams({})}
            >
              显示全部
            </button>
          </p>
        ) : null}
        {seq !== undefined && parentMemoSeq === undefined ? (
          <p>
            只看随笔 #{seq}{" "}
            <button
              type="button"
              onClick={() => {
                const copy = new URLSearchParams(params);
                copy.delete("seq");
                setParams(copy);
              }}
            >
              显示全部
            </button>
          </p>
        ) : null}
        <MemoList
          filter={{
            ...(parentMemoSeq === undefined
              ? seq === undefined
                ? {}
                : { seq }
              : { parentMemoSeq }),
            ...(kind === undefined ? {} : { kind }),
            ...(tag === undefined ? {} : { tag }),
          }}
        />
      </section>
    </PageShellContainer>
  );
}

export default StudentMemosPage;
