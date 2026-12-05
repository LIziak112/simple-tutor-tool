import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { LibraryQuestionRef } from "@tutor/contract";
import { useEffect, useRef, useState } from "react";
import { contentTreeKey } from "@/features/content/content-queries";
import type { BatchTarget } from "@/features/library/LibraryBatchDialogs";
import type { ResourceDeleteTarget } from "@/features/library/ResourceDeleteDialog";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import type { ApiServices } from "@/features/runtime/ports/api-services";
import { sharedListKey } from "@/features/shared/shared-queries";

const UNDO_WINDOW_MS = 5000;

export interface UndoableAction {
  readonly message: string;
  readonly undo: () => Promise<void>;
}

/**
 * 资源库变更编排 hook：统一管理 5 秒软删撤销栈、回收站还原/彻底删除、
 * 单题软删、批量移动/入课/发布共享及关联查询缓存失效。
 */
export function useLibraryMutations() {
  const {
    downloadTeachingPack,
    deleteUnitApi,
    deleteLectureApi,
    restoreUnitApi,
    restoreLectureApi,
    purgeUnitApi,
    purgeLectureApi,
    deleteQuestionApi,
    batchLibraryApi,
    downloadExportMd,
  } = usePortalClients();
  const queryClient = useQueryClient();

  const [deletingQuestion, setDeletingQuestion] =
    useState<LibraryQuestionRef | null>(null);
  const [deleting, setDeleting] = useState<ResourceDeleteTarget | null>(null);
  const [purging, setPurging] = useState<ResourceDeleteTarget | null>(null);
  const [batchMove, setBatchMove] = useState<BatchTarget | null>(null);
  const [batchCourse, setBatchCourse] = useState<BatchTarget | null>(null);
  const [batchPublish, setBatchPublish] = useState<BatchTarget | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionHint, setActionHint] = useState<string | null>(null);
  const [undoable, setUndoable] = useState<UndoableAction | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (undoTimerRef.current !== null) {
        clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
      }
    },
    [],
  );

  const invalidateAll = async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["teacher", "library"] }),
      queryClient.invalidateQueries({ queryKey: contentTreeKey }),
    ]);
  };

  function showUndoable(message: string, undo: () => Promise<unknown>): void {
    const undoAction = async (): Promise<void> => {
      await undo();
    };
    if (undoTimerRef.current !== null) {
      clearTimeout(undoTimerRef.current);
    }
    setUndoable({ message, undo: undoAction });
    undoTimerRef.current = setTimeout(() => {
      undoTimerRef.current = null;
      setUndoable((current) =>
        current?.undo === undoAction ? null : current,
      );
    }, UNDO_WINDOW_MS);
  }

  function handleUndo(): void {
    if (undoable === null) return;
    if (undoTimerRef.current !== null) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    const action = undoable;
    setUndoable(null);
    void action
      .undo()
      .then(invalidateAll)
      .catch(() => {
        setActionError("撤销失败，可在回收站中手动恢复");
      });
  }

  function exportMarkdown(kind: "unit" | "lecture", id: string): void {
    downloadExportMd(kind, id).catch((err: unknown) =>
      setActionError(
        err instanceof Error ? err.message : "导出失败，请稍后重试",
      ),
    );
  }

  function exportPack(kind: "unit" | "lecture", id: string): void {
    downloadTeachingPack(kind, id).catch((err: unknown) =>
      setActionError(
        err instanceof Error ? err.message : "导出失败，请稍后重试",
      ),
    );
  }

  const onError = (err: unknown) => {
    setActionError(err instanceof Error ? err.message : "操作失败，请稍后重试");
  };

  const softDeleteMutation = useMutation({
    mutationFn: (target: ResourceDeleteTarget) =>
      target.kind === "unit"
        ? deleteUnitApi(target.id)
        : deleteLectureApi(target.id),
    onSuccess: async (_data, target) => {
      setDeleting(null);
      await invalidateAll();
      showUndoable(
        `已删除${target.kind === "unit" ? "单元" : "讲义"}「${target.name}」（可在回收站恢复）`,
        () =>
          target.kind === "unit"
            ? restoreUnitApi(target.id)
            : restoreLectureApi(target.id),
      );
    },
    onError,
  });

  const restoreMutation = useMutation({
    mutationFn: (target: ResourceDeleteTarget) =>
      target.kind === "unit"
        ? restoreUnitApi(target.id)
        : restoreLectureApi(target.id),
    onSuccess: async () => {
      await invalidateAll();
    },
    onError,
  });

  const purgeMutation = useMutation({
    mutationFn: (target: ResourceDeleteTarget) =>
      target.kind === "unit"
        ? purgeUnitApi(target.id)
        : purgeLectureApi(target.id),
    onSuccess: async () => {
      setPurging(null);
      await invalidateAll();
    },
    onError: (err) => {
      setPurging(null);
      setActionError(
        err instanceof Error ? err.message : "彻底删除失败，请稍后重试",
      );
    },
  });

  const questionDeleteMutation = useMutation({
    mutationFn: ({ id, unitId }: LibraryQuestionRef) =>
      deleteQuestionApi(id, unitId),
    onSuccess: async () => {
      setDeletingQuestion(null);
      await invalidateAll();
    },
    onError,
  });

  const batchMutation = useMutation({
    mutationFn: (request: Parameters<ApiServices["batchLibraryApi"]>[0]) =>
      batchLibraryApi(request),
    onSuccess: async (data, request) => {
      setBatchMove(null);
      setBatchCourse(null);
      setBatchPublish(null);
      const failed = data.results.filter((r) => !r.ok);
      if (failed.length > 0) {
        setActionError(
          `${failed.length} 项操作失败：${failed[0]?.message ?? "请稍后重试"}`,
        );
      }
      if (request.action === "publish") {
        const okCount = data.results.filter((r) => r.ok).length;
        if (okCount > 0) {
          setActionHint(
            `已发布 ${okCount} 项到共享目录，其他老师可在「共享」页查看并导入。`,
          );
        }
        await queryClient.invalidateQueries({ queryKey: sharedListKey });
      }
      await invalidateAll();
    },
    onError,
  });

  return {
    deleting,
    setDeleting,
    purging,
    setPurging,
    deletingQuestion,
    setDeletingQuestion,
    batchMove,
    setBatchMove,
    batchCourse,
    setBatchCourse,
    batchPublish,
    setBatchPublish,
    actionError,
    setActionError,
    actionHint,
    setActionHint,
    undoable,
    handleUndo,
    exportMarkdown,
    exportPack,
    softDeleteMutation,
    restoreMutation,
    purgeMutation,
    questionDeleteMutation,
    batchMutation,
  };
}
