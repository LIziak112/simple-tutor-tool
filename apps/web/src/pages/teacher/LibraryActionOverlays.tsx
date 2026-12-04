import type { LibraryQuestionRef, LibraryUnitSummary } from "@tutor/contract";
import { RotateCcw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ContentEditLoader } from "@/features/content/ContentEditLoader";
import { DeleteConfirmDialog } from "@/features/content/DeleteConfirmDialog";
import {
  BatchCourseDialog,
  BatchMoveDialog,
  BatchPublishDialog,
} from "@/features/library/LibraryBatchDialogs";
import { useResourceUsage } from "@/features/library/library-queries";
import { ResourceDeleteDialog } from "@/features/library/ResourceDeleteDialog";
import {
  UnitDetailSheet,
  type UnitDetailOptions,
} from "@/features/library/UnitDetailSheet";
import type { useLibraryMutations } from "./use-library-mutations";

function queryErrorText(
  isError: boolean,
  error: unknown,
  fallback: string,
): string | null {
  if (!isError) return null;
  return error instanceof Error ? error.message : fallback;
}

export function LibraryStatusBanners({
  bannerVisible,
  importSuccess,
  onDismissImportBanner,
  actionHint,
  onDismissHint,
  actionError,
  onDismissError,
  undoMessage,
  onUndo,
}: {
  readonly bannerVisible: boolean;
  readonly importSuccess: string | undefined;
  readonly onDismissImportBanner: () => void;
  readonly actionHint: string | null;
  readonly onDismissHint: () => void;
  readonly actionError: string | null;
  readonly onDismissError: () => void;
  readonly undoMessage: string | null;
  readonly onUndo: () => void;
}) {
  return (
    <>
      {bannerVisible && importSuccess !== undefined ? (
        <p
          role="status"
          className="flex items-start gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-sm text-emerald-700 dark:text-emerald-300"
        >
          <span className="min-w-0 flex-1 break-all">{importSuccess}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={onDismissImportBanner}
            className="-m-1 flex size-8 shrink-0 items-center justify-center rounded-md outline-none transition-colors hover:bg-emerald-500/10 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X aria-hidden className="size-4" />
          </button>
        </p>
      ) : null}

      {actionHint !== null ? (
        <p
          role="status"
          className="flex items-start justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-sm text-emerald-700 dark:text-emerald-300"
        >
          <span className="min-w-0 flex-1 break-all">{actionHint}</span>
          <button
            type="button"
            aria-label="关闭成功提示"
            onClick={onDismissHint}
            className="-m-1 flex size-8 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-emerald-500/10"
          >
            <X aria-hidden className="size-4" />
          </button>
        </p>
      ) : null}

      {actionError !== null ? (
        <p
          role="alert"
          className="flex items-start justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-sm text-destructive"
        >
          <span className="min-w-0 flex-1 break-all">{actionError}</span>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={onDismissError}
            className="-m-1 flex size-8 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-destructive/10"
          >
            <X aria-hidden className="size-4" />
          </button>
        </p>
      ) : null}

      {undoMessage !== null ? (
        <p
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-sm text-emerald-700 dark:text-emerald-300"
        >
          <span className="min-w-0 flex-1 break-all">{undoMessage}</span>
          <Button
            type="button"
            variant="outline"
            className="min-h-9 px-3"
            onClick={onUndo}
          >
            <RotateCcw aria-hidden />
            撤销
          </Button>
        </p>
      ) : null}
    </>
  );
}

export function LibraryActionOverlays({
  editingQuestion,
  onCloseQuestion,
  editingLectureId,
  onCloseLecture,
  detailUnit,
  onCloseDetailUnit,
  folderOptions,
  mutations,
}: {
  readonly editingQuestion: LibraryQuestionRef | null;
  readonly onCloseQuestion: () => void;
  readonly editingLectureId: string | null;
  readonly onCloseLecture: () => void;
  readonly detailUnit: LibraryUnitSummary | null;
  readonly onCloseDetailUnit: () => void;
  readonly folderOptions: UnitDetailOptions;
  readonly mutations: ReturnType<typeof useLibraryMutations>;
}) {
  const detailUsage = useResourceUsage("unit", detailUnit?.id ?? null);
  const deleteUsage = useResourceUsage(
    mutations.deleting?.kind ?? "unit",
    mutations.deleting?.id ?? null,
  );
  const purgeUsage = useResourceUsage(
    mutations.purging?.kind ?? "unit",
    mutations.purging?.id ?? null,
  );

  return (
    <>
      {editingQuestion !== null ? (
        <ContentEditLoader
          kind="question"
          id={editingQuestion.id}
          unitId={editingQuestion.unitId}
          onClose={onCloseQuestion}
        />
      ) : null}
      {editingLectureId !== null ? (
        <ContentEditLoader
          kind="lecture"
          id={editingLectureId}
          onClose={onCloseLecture}
        />
      ) : null}
      {detailUnit !== null ? (
        <UnitDetailSheet
          unit={detailUnit}
          options={folderOptions}
          usage={detailUsage.data}
          usagePending={detailUsage.isPending}
          usageError={queryErrorText(
            detailUsage.isError,
            detailUsage.error,
            "使用情况加载失败",
          )}
          onDelete={(unit) => {
            onCloseDetailUnit();
            mutations.setDeleting({
              kind: "unit",
              id: unit.id,
              name: unit.title,
            });
          }}
          onClose={onCloseDetailUnit}
        />
      ) : null}
      {mutations.deleting !== null ? (
        <ResourceDeleteDialog
          target={mutations.deleting}
          mode="soft"
          usage={deleteUsage.data}
          usagePending={deleteUsage.isPending}
          usageError={queryErrorText(
            deleteUsage.isError,
            deleteUsage.error,
            "使用情况加载失败",
          )}
          pending={mutations.softDeleteMutation.isPending}
          error={queryErrorText(
            mutations.softDeleteMutation.isError,
            mutations.softDeleteMutation.error,
            "删除失败，请稍后重试",
          )}
          onConfirm={() =>
            mutations.deleting &&
            mutations.softDeleteMutation.mutate(mutations.deleting)
          }
          onCancel={() => mutations.setDeleting(null)}
        />
      ) : null}
      {mutations.purging !== null ? (
        <ResourceDeleteDialog
          target={mutations.purging}
          mode="purge"
          usage={purgeUsage.data}
          usagePending={purgeUsage.isPending}
          usageError={queryErrorText(
            purgeUsage.isError,
            purgeUsage.error,
            "使用情况加载失败",
          )}
          pending={mutations.purgeMutation.isPending}
          error={queryErrorText(
            mutations.purgeMutation.isError,
            mutations.purgeMutation.error,
            "彻底删除失败，请稍后重试",
          )}
          onConfirm={() =>
            mutations.purging &&
            mutations.purgeMutation.mutate(mutations.purging)
          }
          onCancel={() => mutations.setPurging(null)}
        />
      ) : null}
      {mutations.deletingQuestion !== null ? (
        <DeleteConfirmDialog
          title="删除题目"
          targetName={mutations.deletingQuestion.id}
          description="删除后该题不再出现在单元中。题目为软删除：历史作答与统计保留，重新导入包含该题的文档即可恢复。"
          pending={mutations.questionDeleteMutation.isPending}
          onConfirm={() =>
            mutations.deletingQuestion &&
            mutations.questionDeleteMutation.mutate(mutations.deletingQuestion)
          }
          onCancel={() => mutations.setDeletingQuestion(null)}
        />
      ) : null}
      {mutations.batchMove !== null ? (
        <BatchMoveDialog
          folders={folderOptions.folders}
          pending={mutations.batchMutation.isPending}
          onCancel={() => mutations.setBatchMove(null)}
          onConfirm={(folderId) =>
            mutations.batchMove &&
            mutations.batchMutation.mutate({
              action: "move",
              kind: mutations.batchMove.kind,
              ids: mutations.batchMove.ids,
              folderId,
            })
          }
        />
      ) : null}
      {mutations.batchCourse !== null ? (
        <BatchCourseDialog
          kind={mutations.batchCourse.kind}
          ids={mutations.batchCourse.ids}
          pending={mutations.batchMutation.isPending}
          onCancel={() => mutations.setBatchCourse(null)}
          onConfirm={(courseId, visible, parentId) =>
            mutations.batchCourse &&
            mutations.batchMutation.mutate({
              action: "addToCourse",
              parentId,
              kind: mutations.batchCourse.kind,
              ids: mutations.batchCourse.ids,
              courseId,
              visible,
            })
          }
        />
      ) : null}
      {mutations.batchPublish !== null ? (
        <BatchPublishDialog
          kind={mutations.batchPublish.kind}
          ids={mutations.batchPublish.ids}
          pending={mutations.batchMutation.isPending}
          onCancel={() => mutations.setBatchPublish(null)}
          onConfirm={() =>
            mutations.batchPublish &&
            mutations.batchMutation.mutate({
              action: "publish",
              kind: mutations.batchPublish.kind,
              ids: mutations.batchPublish.ids,
            })
          }
        />
      ) : null}
    </>
  );
}
