import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { LibraryQuestionRef, LibraryUnitSummary } from "@tutor/contract";
import { cn } from "cn";
import { ArrowDown, ArrowUp, PencilLine, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  difficultyStars,
  QUESTION_TYPE_BADGE_CLASS,
  QUESTION_TYPE_LABELS,
} from "@/features/content/question-meta";
import {
  DragHandle,
  SortableItem,
  SortableZone,
} from "@/features/content/sortable";
import { usePortalClients } from "@/features/runtime/portal-runtime";

/** 题目操作回调 */
export interface QuestionRowActions {
  onEditQuestion: (ref: LibraryQuestionRef) => void;
  onDeleteQuestion: (ref: LibraryQuestionRef) => void;
}

function SortableQuestionRow({
  question,
  unitId,
  index,
  total,
  actions,
  onMove,
}: {
  question: LibraryUnitSummary["questions"][number];
  unitId: string;
  index: number;
  total: number;
  actions: QuestionRowActions;
  onMove: (index: number, delta: -1 | 1) => void;
}) {
  const ref = { id: question.id, unitId };
  return (
    <SortableItem id={question.id}>
      {({ rowProps, handleListeners }) => (
        <tr
          {...rowProps}
          className="border-t border-[var(--border-hairline)] align-middle transition-colors hover:bg-muted/40"
        >
          <td className="py-1.5 pl-1">
            <DragHandle
              label={`拖拽调整题目 ${question.id} 的顺序`}
              listeners={handleListeners}
            />
          </td>
          <th scope="row" className="py-2 pr-3 text-left font-normal">
            <span className="inline-flex min-w-5 items-center justify-center rounded bg-muted px-1.5 py-0.5 text-xs font-semibold tabular-nums">
              {index + 1}
            </span>
            <span className="ml-2 text-xs break-all text-muted-foreground">
              {question.id}
            </span>
          </th>
          <td className="py-2 pr-3">
            <span
              className={cn(
                "inline-block rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap",
                QUESTION_TYPE_BADGE_CLASS[question.type],
              )}
            >
              {QUESTION_TYPE_LABELS[question.type]}
            </span>
          </td>
          <td
            className="py-2 pr-3 text-xs tracking-tight text-amber-500"
            aria-label={`难度 ${question.difficulty}/5`}
          >
            <span aria-hidden>{difficultyStars(question.difficulty)}</span>
          </td>
          <td className="py-2 pr-3">
            {question.knowledge.length === 0 ? (
              <span className="text-xs text-muted-foreground">—</span>
            ) : (
              <span className="flex flex-wrap gap-1">
                {question.knowledge.map((name) => (
                  <span
                    key={name}
                    className="rounded-md border border-[var(--border-hairline)] bg-card px-1.5 py-0.5 text-[11px] text-muted-foreground"
                  >
                    {name}
                  </span>
                ))}
              </span>
            )}
          </td>
          <td className="py-2 pr-3 text-xs text-muted-foreground tabular-nums">
            v{question.version}
          </td>
          <td className="py-1 pr-1 text-right whitespace-nowrap">
            <div className="inline-flex items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                className="size-9 pointer-coarse:size-11"
                aria-label={`上移题目 ${question.id}`}
                disabled={index === 0}
                onClick={() => onMove(index, -1)}
              >
                <ArrowUp aria-hidden className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="size-9 pointer-coarse:size-11"
                aria-label={`下移题目 ${question.id}`}
                disabled={index === total - 1}
                onClick={() => onMove(index, 1)}
              >
                <ArrowDown aria-hidden className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="size-9 pointer-coarse:size-11"
                aria-label={`编辑题目 ${question.id}`}
                onClick={() => actions.onEditQuestion(ref)}
              >
                <PencilLine aria-hidden className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="size-9 text-destructive hover:bg-destructive/10 hover:text-destructive pointer-coarse:size-11"
                aria-label={`删除题目 ${question.id}`}
                onClick={() => actions.onDeleteQuestion(ref)}
              >
                <Trash2 aria-hidden className="size-3.5" />
              </Button>
            </div>
          </td>
        </tr>
      )}
    </SortableItem>
  );
}

export function UnitQuestionTable({
  unit,
  actions,
}: {
  unit: LibraryUnitSummary;
  actions: QuestionRowActions;
}) {
  const { reorderContentApi } = usePortalClients();

  const queryClient = useQueryClient();
  const reorderMutation = useMutation({
    mutationFn: (ids: string[]) =>
      reorderContentApi({ kind: "question", unitId: unit.id, ids }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["teacher", "library"] });
      await queryClient.invalidateQueries({ queryKey: ["teacher", "content"] });
    },
  });

  function moveQuestion(index: number, delta: -1 | 1): void {
    const ids = unit.questions.map((q) => q.id);
    const target = index + delta;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target] as string, ids[index] as string];
    reorderMutation.mutate(ids);
  }

  if (unit.questions.length === 0) {
    return (
      <p className="py-2 text-sm text-muted-foreground">
        本单元暂无题目（题目可能已被删除）。
      </p>
    );
  }
  return (
    <div className="overflow-x-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45">
      <SortableZone
        ids={unit.questions.map((q) => q.id)}
        ariaLabel={`单元「${unit.title}」的题目列表`}
        onReorder={(ids) => reorderMutation.mutate(ids)}
      >
        <table className="w-full border-collapse text-sm">
          <caption className="sr-only">
            单元内题目摘要（题号、题型、难度、考点、版本、操作）
          </caption>
          <thead>
            <tr className="bg-muted/35 text-left text-[11px] text-muted-foreground">
              <th scope="col" className="w-9 py-1.5 pl-1 font-medium">
                <span className="sr-only">排序</span>
              </th>
              <th scope="col" className="py-1.5 pr-3 font-medium">
                题号 / 标识
              </th>
              <th scope="col" className="py-1.5 pr-3 font-medium">
                题型
              </th>
              <th scope="col" className="py-1.5 pr-3 font-medium">
                难度
              </th>
              <th scope="col" className="py-1.5 pr-3 font-medium">
                考点标签
              </th>
              <th scope="col" className="py-1.5 pr-3 font-medium">
                版本
              </th>
              <th scope="col" className="py-1.5 pr-2 text-right font-medium">
                操作
              </th>
            </tr>
          </thead>
          <tbody>
            {unit.questions.map((question, index) => (
              <SortableQuestionRow
                key={question.id}
                question={question}
                unitId={unit.id}
                index={index}
                total={unit.questions.length}
                actions={actions}
                onMove={moveQuestion}
              />
            ))}
          </tbody>
        </table>
      </SortableZone>
      {reorderMutation.isError ? (
        <p role="alert" className="px-3 py-1.5 text-xs text-destructive">
          排序保存失败，请稍后重试。
        </p>
      ) : null}
    </div>
  );
}
