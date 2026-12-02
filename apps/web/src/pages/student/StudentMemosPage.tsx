import type { MemoKind } from "@tutor/contract";
import { MEMO_KIND_LABEL, memoKindSchema } from "@tutor/contract";
import { NotebookPen } from "lucide-react";
import { useSearchParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { SectionCard } from "@/components/patterns/SectionCard";
import { Button } from "@/components/ui/button";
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
    <PageShellContainer width="reading" className="flex flex-col gap-6 pb-6">
      <StudentPageHeader
        icon={<NotebookPen />}
        title="随笔"
        description="想法、疑问、易错点随手记；离线也可暂存本机，联网后自动同步。默认仅本人可见，可逐条分享给任课老师。"
      />

      <SectionCard aria-label="记一条">
        <MemoComposer />
      </SectionCard>

      <section aria-label="随笔列表" className="flex flex-col gap-3.5">
        <Tabs
          value={kind ?? "all"}
          onValueChange={(val) =>
            setKind(val === "all" ? undefined : (val as MemoKind))
          }
        >
          <TabsList
            variant="segmented"
            aria-label="按形态筛选"
            className="flex w-full flex-wrap sm:inline-flex sm:w-auto"
          >
            <TabsTrigger value="all" className="flex-1 sm:flex-none sm:px-4">
              全部
            </TabsTrigger>
            {memoKindSchema.options.map((option) => (
              <TabsTrigger key={option} value={option} className="flex-1 sm:flex-none sm:px-4">
                {MEMO_KIND_LABEL[option]}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        {tag !== undefined ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/60 px-3 py-2 text-xs text-muted-foreground">
            <span>只看标签 #{tag}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-7 px-2 text-xs"
              onClick={() => {
                const copy = new URLSearchParams(params);
                copy.delete("tag");
                setParams(copy, { replace: true });
              }}
            >
              清除
            </Button>
          </div>
        ) : null}

        {parentMemoSeq !== undefined ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/60 px-3 py-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">
              随笔 #{parentMemoSeq} 的关联条目
            </span>
            <span className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-8 text-xs"
                onClick={() => {
                  const copy = new URLSearchParams();
                  copy.set("seq", String(parentMemoSeq));
                  setParams(copy);
                }}
              >
                查看原随笔
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-8 text-xs"
                onClick={() => setParams({})}
              >
                显示全部
              </Button>
            </span>
          </div>
        ) : null}

        {seq !== undefined && parentMemoSeq === undefined ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/60 px-3 py-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">
              只看随笔 #{seq}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-8 text-xs"
              onClick={() => {
                const copy = new URLSearchParams(params);
                copy.delete("seq");
                setParams(copy);
              }}
            >
              显示全部
            </Button>
          </div>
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
