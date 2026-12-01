import { useMutation, useQueryClient } from "@tanstack/react-query";
import type {
  LibraryLectureSummary,
  LibraryUnitSummary,
} from "@tutor/contract";
import {
  BookOpen,
  ChevronRight,
  ClipboardList,
  Download,
  FileStack,
  FolderInput,
  Package,
  PencilLine,
  RotateCcw,
  Search,
  Settings2,
  Share2,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { LessonBadge } from "@/components/source-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ContentEditLoader } from "@/features/content/ContentEditLoader";
import { contentTreeKey } from "@/features/content/content-queries";
import { DeleteConfirmDialog } from "@/features/content/DeleteConfirmDialog";
import { FolderSidebar } from "@/features/library/FolderSidebar";
import {
  BatchBar,
  BatchCourseDialog,
  BatchMoveDialog,
  BatchPublishDialog,
  type BatchTarget,
  LibraryRecycleView,
} from "@/features/library/LibraryBatchDialogs";
import {
  LibraryEmpty,
  ListError,
  ListSkeleton,
} from "@/features/library/LibraryListStates";
import { useResourceUsage } from "@/features/library/library-queries";
import type { LibraryTab } from "@/features/library/library-view-memory";
import {
  ResourceDeleteDialog,
  type ResourceDeleteTarget,
} from "@/features/library/ResourceDeleteDialog";
import { UnitDetailSheet } from "@/features/library/UnitDetailSheet";
import { UnitQuestionTable } from "@/features/library/UnitQuestionTable";
import { useLibraryViewState } from "@/features/library/use-library-view-state";
import {
  usePortalClients,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
import type { ApiServices } from "@/features/runtime/ports/api-services";
import { sharedListKey } from "@/features/shared/shared-queries";
import { formatRelativeTime } from "@/lib/time";

/**
 * /t/library 资源库页面（T2A.2；Wave 3 Slice 3A 完成前置解耦）：
 * 页签（讲义库 / 题库 / 回收站）+ 左侧文件夹栏 + 列表多选批量操作 + 搜索 + 单元展开题目摘要。
 */

const TABS: { key: LibraryTab; label: string; icon: typeof BookOpen }[] = [
  { key: "lectures", label: "讲义库", icon: BookOpen },
  { key: "units", label: "题库", icon: FileStack },
  { key: "recycle", label: "回收站", icon: Trash2 },
];

/** 撤销窗口（§4-6：删除类 toast 的「撤销」5 秒内可点） */
const UNDO_WINDOW_MS = 5000;

/** 导入成功提示条的自动收起延时 */
const BANNER_AUTO_DISMISS_MS = 6000;

/** location.state 的已知形态（导入成功跳转携带） */
interface LibraryLocationState {
  importSuccess?: string;
}

/** 待撤销的删除（toast 附带恢复动作） */
interface UndoableAction {
  message: string;
  undo: () => Promise<void>;
}

export function LibraryPage() {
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

  const routes = usePortalRoutes();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();

  const importSuccess = (location.state as LibraryLocationState | null)
    ?.importSuccess;
  const [bannerVisible, setBannerVisible] = useState(
    importSuccess !== undefined,
  );

  const {
    tab,
    isRecycle,
    switchTab,
    folder,
    setFolder,
    search,
    setSearch,
    foldersQuery,
    lecturesQuery,
    unitsQuery,
    lectures,
    units,
    uncategorized,
    totalCount,
    folderOptions,
    selectedLectures,
    selectedUnits,
    toggleLecture,
    toggleUnit,
    selectAllLectures,
    selectAllUnits,
  } = useLibraryViewState();

  const [editingQuestionId, setEditingQuestionId] = useState<string | null>(
    null,
  );
  const [editingLectureId, setEditingLectureId] = useState<string | null>(null);
  const [detailUnitId, setDetailUnitId] = useState<string | null>(null);
  const [deletingQuestion, setDeletingQuestion] = useState<{
    id: string;
  } | null>(null);
  const [deleting, setDeleting] = useState<ResourceDeleteTarget | null>(null);
  const [purging, setPurging] = useState<ResourceDeleteTarget | null>(null);
  const [batchMove, setBatchMove] = useState<BatchTarget | null>(null);
  const [batchCourse, setBatchCourse] = useState<BatchTarget | null>(null);
  const [batchPublish, setBatchPublish] = useState<BatchTarget | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionHint, setActionHint] = useState<string | null>(null);
  const [undoable, setUndoable] = useState<UndoableAction | null>(null);

  function exportPack(kind: "unit" | "lecture", id: string): void {
    downloadTeachingPack(kind, id).catch((err: unknown) =>
      setActionError(
        err instanceof Error ? err.message : "导出失败，请稍后重试",
      ),
    );
  }

  const detailUnit = units.find((u) => u.id === detailUnitId) ?? null;
  const detailUsage = useResourceUsage(
    "unit",
    detailUnitId !== null ? detailUnitId : null,
  );
  const deleteUsage = useResourceUsage(
    deleting?.kind ?? "unit",
    deleting !== null ? deleting.id : null,
  );
  const purgeUsage = useResourceUsage(
    purging?.kind ?? "unit",
    purging !== null ? purging.id : null,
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
    setUndoable({ message, undo: undoAction });
    setTimeout(() => {
      setUndoable((current) => (current?.undo === undoAction ? null : current));
    }, UNDO_WINDOW_MS);
  }

  const mutationOptions = {
    onError: (err: unknown) => {
      setActionError(
        err instanceof Error ? err.message : "操作失败，请稍后重试",
      );
    },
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
    ...mutationOptions,
  });

  const restoreMutation = useMutation({
    mutationFn: (target: ResourceDeleteTarget) =>
      target.kind === "unit"
        ? restoreUnitApi(target.id)
        : restoreLectureApi(target.id),
    onSuccess: async () => {
      await invalidateAll();
    },
    ...mutationOptions,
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
    mutationFn: (id: string) => deleteQuestionApi(id),
    onSuccess: async () => {
      setDeletingQuestion(null);
      await invalidateAll();
    },
    ...mutationOptions,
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
    ...mutationOptions,
  });

  useEffect(() => {
    if (importSuccess === undefined) return;
    const timer = setTimeout(
      () => setBannerVisible(false),
      BANNER_AUTO_DISMISS_MS,
    );
    return () => clearTimeout(timer);
  }, [importSuccess]);

  return (
    <section className="teacher-page">
      <header className="mb-2 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="teacher-page-title">资源库</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            管理讲义与练习单元，按文件夹组织，供课程与作业使用。
          </p>
        </div>
        <Button asChild className="min-h-11 px-4">
          <Link to={routes.management("import")}>
            <Upload aria-hidden />
            导入内容
          </Link>
        </Button>
      </header>

      {bannerVisible && importSuccess !== undefined ? (
        <p
          role="status"
          className="mt-4 flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-sm text-emerald-700 dark:text-emerald-300"
        >
          <span className="min-w-0 flex-1 break-all">{importSuccess}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => {
              setBannerVisible(false);
              navigate(
                { pathname: location.pathname, search: location.search },
                { replace: true, state: null },
              );
            }}
            className="-m-1 flex size-8 shrink-0 items-center justify-center rounded-md outline-none transition-colors hover:bg-emerald-500/10 focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <X aria-hidden className="size-4" />
          </button>
        </p>
      ) : null}

      <div
        role="tablist"
        aria-label="资源库分区"
        className="mt-6 flex flex-wrap gap-1 border-b border-border pb-3"
      >
        {TABS.map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => switchTab(key)}
            className={`flex min-h-11 items-center gap-1.5 rounded-lg px-4 text-sm font-medium outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 ${
              tab === key
                ? "bg-primary/10 text-primary"
                : "text-muted-foreground hover:bg-muted hover:text-foreground"
            }`}
          >
            <Icon aria-hidden className="size-4" />
            {label}
          </button>
        ))}
      </div>

      {actionHint !== null ? (
        <p
          role="status"
          className="mt-4 flex items-start justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-sm text-emerald-700 dark:text-emerald-300"
        >
          <span className="min-w-0 flex-1 break-all">{actionHint}</span>
          <button
            type="button"
            aria-label="关闭成功提示"
            onClick={() => setActionHint(null)}
            className="-m-1 flex size-8 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-emerald-500/10"
          >
            <X aria-hidden className="size-4" />
          </button>
        </p>
      ) : null}
      {actionError !== null ? (
        <p
          role="alert"
          className="mt-4 flex items-start justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm text-destructive"
        >
          <span className="min-w-0 flex-1 break-all">{actionError}</span>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={() => setActionError(null)}
            className="-m-1 flex size-8 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-destructive/10"
          >
            <X aria-hidden className="size-4" />
          </button>
        </p>
      ) : null}
      {undoable !== null ? (
        <p
          role="status"
          className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-sm text-emerald-700 dark:text-emerald-300"
        >
          <span className="min-w-0 flex-1 break-all">{undoable.message}</span>
          <Button
            type="button"
            variant="outline"
            className="min-h-9 px-3"
            onClick={() => {
              const action = undoable;
              setUndoable(null);
              void action
                .undo()
                .then(invalidateAll)
                .catch(() => {
                  setActionError("撤销失败，可在回收站中手动恢复");
                });
            }}
          >
            <RotateCcw aria-hidden />
            撤销
          </Button>
        </p>
      ) : null}

      <div className="mt-4 flex flex-col gap-5 md:flex-row">
        {!isRecycle ? (
          <FolderSidebar
            folders={foldersQuery.data?.folders ?? []}
            pending={foldersQuery.isPending}
            error={
              foldersQuery.isError
                ? foldersQuery.error instanceof Error
                  ? foldersQuery.error.message
                  : "网络异常，请稍后重试"
                : null
            }
            selected={folder}
            onSelect={setFolder}
            onRetry={() => void foldersQuery.refetch()}
            uncategorizedCount={uncategorized}
            totalCount={totalCount}
            onActionError={setActionError}
          />
        ) : null}

        <div className="min-w-0 flex-1">
          <div className="relative">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索标题 / 单元 id / 主题 / 考点"
              aria-label="搜索资源库"
              className="min-h-11 pl-9"
            />
          </div>

          {isRecycle ? (
            <LibraryRecycleView
              lecturesPending={lecturesQuery.isPending}
              unitsPending={unitsQuery.isPending}
              lecturesError={
                lecturesQuery.isError
                  ? lecturesQuery.error instanceof Error
                    ? lecturesQuery.error.message
                    : "网络异常"
                  : null
              }
              unitsError={
                unitsQuery.isError
                  ? unitsQuery.error instanceof Error
                    ? unitsQuery.error.message
                    : "网络异常"
                  : null
              }
              lectures={lectures}
              units={units}
              onRetry={() => {
                void lecturesQuery.refetch();
                void unitsQuery.refetch();
              }}
              onRestore={(target) => restoreMutation.mutate(target)}
              onPurge={(target) => setPurging(target)}
            />
          ) : tab === "lectures" ? (
            <LectureListView
              pending={lecturesQuery.isPending}
              error={
                lecturesQuery.isError
                  ? lecturesQuery.error instanceof Error
                    ? lecturesQuery.error.message
                    : "网络异常"
                  : null
              }
              lectures={lectures}
              selected={selectedLectures}
              onSelectAll={selectAllLectures}
              onToggle={toggleLecture}
              onRetry={() => void lecturesQuery.refetch()}
              onEdit={(id) => setEditingLectureId(id)}
              onExport={(id) =>
                downloadExportMd("lecture", id).catch((err: unknown) =>
                  setActionError(
                    err instanceof Error ? err.message : "导出失败，请稍后重试",
                  ),
                )
              }
              onExportPack={(id) => exportPack("lecture", id)}
              onDelete={(lecture) =>
                setDeleting({
                  kind: "lecture",
                  id: lecture.id,
                  name: lecture.title,
                })
              }
              onBatchMove={() =>
                setBatchMove({ kind: "lecture", ids: [...selectedLectures] })
              }
              onBatchDelete={() =>
                batchMutation.mutate({
                  action: "delete",
                  kind: "lecture",
                  ids: [...selectedLectures],
                })
              }
              onBatchCourse={() =>
                setBatchCourse({ kind: "lecture", ids: [...selectedLectures] })
              }
              onBatchPublish={() =>
                setBatchPublish({ kind: "lecture", ids: [...selectedLectures] })
              }
            />
          ) : (
            <UnitListView
              pending={unitsQuery.isPending}
              error={
                unitsQuery.isError
                  ? unitsQuery.error instanceof Error
                    ? unitsQuery.error.message
                    : "网络异常"
                  : null
              }
              units={units}
              selected={selectedUnits}
              onSelectAll={selectAllUnits}
              onToggle={toggleUnit}
              onRetry={() => void unitsQuery.refetch()}
              onOpenDetail={(id) => setDetailUnitId(id)}
              onExport={(id) =>
                downloadExportMd("unit", id).catch((err: unknown) =>
                  setActionError(
                    err instanceof Error ? err.message : "导出失败，请稍后重试",
                  ),
                )
              }
              onExportPack={(id) => exportPack("unit", id)}
              onDelete={(unit) =>
                setDeleting({ kind: "unit", id: unit.id, name: unit.title })
              }
              onEditQuestion={setEditingQuestionId}
              onDeleteQuestion={(id) => setDeletingQuestion({ id })}
              onBatchMove={() =>
                setBatchMove({ kind: "unit", ids: [...selectedUnits] })
              }
              onBatchDelete={() =>
                batchMutation.mutate({
                  action: "delete",
                  kind: "unit",
                  ids: [...selectedUnits],
                })
              }
              onBatchCourse={() =>
                setBatchCourse({ kind: "unit", ids: [...selectedUnits] })
              }
              onBatchPublish={() =>
                setBatchPublish({ kind: "unit", ids: [...selectedUnits] })
              }
            />
          )}
        </div>
      </div>

      {editingQuestionId !== null ? (
        <ContentEditLoader
          kind="question"
          id={editingQuestionId}
          onClose={() => setEditingQuestionId(null)}
        />
      ) : null}
      {editingLectureId !== null ? (
        <ContentEditLoader
          kind="lecture"
          id={editingLectureId}
          onClose={() => setEditingLectureId(null)}
        />
      ) : null}
      {detailUnit !== null ? (
        <UnitDetailSheet
          unit={detailUnit}
          options={folderOptions}
          usage={detailUsage.data}
          usagePending={detailUsage.isPending}
          usageError={
            detailUsage.isError
              ? detailUsage.error instanceof Error
                ? detailUsage.error.message
                : "使用情况加载失败"
              : null
          }
          onDelete={(unit) => {
            setDetailUnitId(null);
            setDeleting({ kind: "unit", id: unit.id, name: unit.title });
          }}
          onClose={() => setDetailUnitId(null)}
        />
      ) : null}
      {deleting !== null ? (
        <ResourceDeleteDialog
          target={deleting}
          mode="soft"
          usage={deleteUsage.data}
          usagePending={deleteUsage.isPending}
          usageError={
            deleteUsage.isError
              ? deleteUsage.error instanceof Error
                ? deleteUsage.error.message
                : "使用情况加载失败"
              : null
          }
          pending={softDeleteMutation.isPending}
          error={
            softDeleteMutation.isError
              ? softDeleteMutation.error instanceof Error
                ? softDeleteMutation.error.message
                : "删除失败，请稍后重试"
              : null
          }
          onConfirm={() => softDeleteMutation.mutate(deleting)}
          onCancel={() => setDeleting(null)}
        />
      ) : null}
      {purging !== null ? (
        <ResourceDeleteDialog
          target={purging}
          mode="purge"
          usage={purgeUsage.data}
          usagePending={purgeUsage.isPending}
          usageError={
            purgeUsage.isError
              ? purgeUsage.error instanceof Error
                ? purgeUsage.error.message
                : "使用情况加载失败"
              : null
          }
          pending={purgeMutation.isPending}
          error={
            purgeMutation.isError
              ? purgeMutation.error instanceof Error
                ? purgeMutation.error.message
                : "彻底删除失败，请稍后重试"
              : null
          }
          onConfirm={() => purgeMutation.mutate(purging)}
          onCancel={() => setPurging(null)}
        />
      ) : null}
      {deletingQuestion !== null ? (
        <DeleteConfirmDialog
          title="删除题目"
          targetName={deletingQuestion.id}
          description="删除后该题不再出现在单元中。题目为软删除：历史作答与统计保留，重新导入包含该题的文档即可恢复。"
          pending={questionDeleteMutation.isPending}
          onConfirm={() => questionDeleteMutation.mutate(deletingQuestion.id)}
          onCancel={() => setDeletingQuestion(null)}
        />
      ) : null}
      {batchMove !== null ? (
        <BatchMoveDialog
          folders={folderOptions.folders}
          pending={batchMutation.isPending}
          onCancel={() => setBatchMove(null)}
          onConfirm={(folderId) =>
            batchMutation.mutate({
              action: "move",
              kind: batchMove.kind,
              ids: batchMove.ids,
              folderId,
            })
          }
        />
      ) : null}
      {batchCourse !== null ? (
        <BatchCourseDialog
          kind={batchCourse.kind}
          ids={batchCourse.ids}
          pending={batchMutation.isPending}
          onCancel={() => setBatchCourse(null)}
          onConfirm={(courseId, visible, parentId) =>
            batchMutation.mutate({
              action: "addToCourse",
              parentId,
              kind: batchCourse.kind,
              ids: batchCourse.ids,
              courseId,
              visible,
            })
          }
        />
      ) : null}
      {batchPublish !== null ? (
        <BatchPublishDialog
          kind={batchPublish.kind}
          ids={batchPublish.ids}
          pending={batchMutation.isPending}
          onCancel={() => setBatchPublish(null)}
          onConfirm={() =>
            batchMutation.mutate({
              action: "publish",
              kind: batchPublish.kind,
              ids: batchPublish.ids,
            })
          }
        />
      ) : null}
    </section>
  );
}

// ---------- 讲义库列表 ----------

function LectureListView({
  pending,
  error,
  lectures,
  selected,
  onSelectAll,
  onToggle,
  onRetry,
  onEdit,
  onExport,
  onExportPack,
  onDelete,
  onBatchMove,
  onBatchDelete,
  onBatchCourse,
  onBatchPublish,
}: {
  pending: boolean;
  error: string | null;
  lectures: LibraryLectureSummary[];
  selected: Set<string>;
  onSelectAll: () => void;
  onToggle: (id: string) => void;
  onRetry: () => void;
  onEdit: (id: string) => void;
  onExport: (id: string) => void;
  onExportPack: (id: string) => void;
  onDelete: (lecture: LibraryLectureSummary) => void;
  onBatchMove: () => void;
  onBatchDelete: () => void;
  onBatchCourse: () => void;
  onBatchPublish: () => void;
}) {
  if (pending) return <ListSkeleton label="正在加载讲义…" />;
  if (error !== null) return <ListError message={error} onRetry={onRetry} />;
  if (lectures.length === 0) return <LibraryEmpty />;
  const allSelected = selected.size === lectures.length;
  return (
    <div className="mt-3">
      <BatchBar
        count={selected.size}
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 px-4"
              disabled={selected.size === 0}
              onClick={onBatchMove}
            >
              <FolderInput aria-hidden />
              移动到文件夹…
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 px-4"
              disabled={selected.size === 0}
              onClick={onBatchCourse}
            >
              <ClipboardList aria-hidden />
              加入课程…
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 px-4"
              disabled={selected.size === 0}
              onClick={onBatchPublish}
            >
              <Share2 aria-hidden />
              发布到共享…
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 px-4 text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={selected.size === 0}
              onClick={onBatchDelete}
            >
              <Trash2 aria-hidden />
              删除
            </Button>
          </>
        }
      >
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={allSelected}
            onChange={onSelectAll}
            aria-label="全选当前筛选结果"
            className="size-5 accent-primary"
          />
          全选（{lectures.length}）
        </label>
      </BatchBar>
      <ul className="space-y-1.5">
        {lectures.map((lecture) => (
          <li
            key={lecture.id}
            className="grid min-h-11 grid-cols-[2.75rem_minmax(0,1fr)] items-start gap-x-3 rounded-xl border border-border bg-card px-5 py-3"
          >
            <label className="flex size-11 shrink-0 cursor-pointer items-center justify-center">
              <input
                type="checkbox"
                checked={selected.has(lecture.id)}
                onChange={() => onToggle(lecture.id)}
                aria-label={`选择讲义 ${lecture.title}`}
                className="size-5 shrink-0 accent-primary"
              />
            </label>
            <p className="flex min-w-0 flex-1 flex-wrap items-center gap-2 px-1 text-sm">
              {lecture.kind === "lesson" ? <LessonBadge /> : null}
              <span className="min-w-0 flex-1 font-semibold break-words">
                {lecture.title}
              </span>
            </p>
            <span className="col-start-2 px-1 text-xs leading-relaxed text-muted-foreground">
              被 {lecture.courseCount} 个课程引用 ·{" "}
              {formatRelativeTime(lecture.updatedAt)}
            </span>
            <div className="col-start-2 mt-2 flex flex-wrap justify-end gap-1 border-t border-border pt-1">
              <Button
                type="button"
                variant="ghost"
                className="size-11 shrink-0"
                aria-label={`编辑讲义 ${lecture.title}`}
                onClick={() => onEdit(lecture.id)}
              >
                <PencilLine aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="size-11 shrink-0"
                aria-label={`导出讲义 ${lecture.title}`}
                onClick={() => onExport(lecture.id)}
              >
                <Download aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="size-11 shrink-0"
                aria-label={`导出教学包 ${lecture.title}`}
                onClick={() => onExportPack(lecture.id)}
              >
                <Package aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="size-11 shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
                aria-label={`删除讲义 ${lecture.title}`}
                onClick={() => onDelete(lecture)}
              >
                <Trash2 aria-hidden />
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------- 题库列表 ----------

function UnitListView({
  pending,
  error,
  units,
  selected,
  onSelectAll,
  onToggle,
  onRetry,
  onOpenDetail,
  onExport,
  onExportPack,
  onDelete,
  onEditQuestion,
  onDeleteQuestion,
  onBatchMove,
  onBatchDelete,
  onBatchCourse,
  onBatchPublish,
}: {
  pending: boolean;
  error: string | null;
  units: LibraryUnitSummary[];
  selected: Set<string>;
  onSelectAll: () => void;
  onToggle: (id: string) => void;
  onRetry: () => void;
  onOpenDetail: (id: string) => void;
  onExport: (id: string) => void;
  onExportPack: (id: string) => void;
  onDelete: (unit: LibraryUnitSummary) => void;
  onEditQuestion: (id: string) => void;
  onDeleteQuestion: (id: string) => void;
  onBatchMove: () => void;
  onBatchDelete: () => void;
  onBatchCourse: () => void;
  onBatchPublish: () => void;
}) {
  if (pending) return <ListSkeleton label="正在加载练习单元…" />;
  if (error !== null) return <ListError message={error} onRetry={onRetry} />;
  if (units.length === 0) return <LibraryEmpty />;
  const allSelected = selected.size === units.length;
  return (
    <div className="mt-3">
      <BatchBar
        count={selected.size}
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 px-4"
              disabled={selected.size === 0}
              onClick={onBatchMove}
            >
              <FolderInput aria-hidden />
              移动到文件夹…
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 px-4"
              disabled={selected.size === 0}
              onClick={onBatchCourse}
            >
              <ClipboardList aria-hidden />
              加入课程…
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 px-4"
              disabled={selected.size === 0}
              onClick={onBatchPublish}
            >
              <Share2 aria-hidden />
              发布到共享…
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 px-4 text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={selected.size === 0}
              onClick={onBatchDelete}
            >
              <Trash2 aria-hidden />
              删除
            </Button>
          </>
        }
      >
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={allSelected}
            onChange={onSelectAll}
            aria-label="全选当前筛选结果"
            className="size-5 accent-primary"
          />
          全选（{units.length}）
        </label>
      </BatchBar>
      <ul className="space-y-1.5">
        {units.map((unit) => (
          <li
            key={unit.id}
            className="rounded-lg border border-border bg-card px-2 py-1.5"
          >
            <div className="grid min-h-11 grid-cols-[2.75rem_minmax(0,1fr)] items-start gap-x-3 px-3 py-3">
              <label className="flex size-11 shrink-0 cursor-pointer items-center justify-center">
                <input
                  type="checkbox"
                  checked={selected.has(unit.id)}
                  onChange={() => onToggle(unit.id)}
                  aria-label={`选择单元 ${unit.title}`}
                  className="size-5 shrink-0 accent-primary"
                />
              </label>
              <details className="group min-w-0 flex-1">
                <summary className="grid min-h-11 cursor-pointer list-none grid-cols-[1rem_minmax(0,1fr)] items-start gap-x-2 gap-y-1 py-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
                  <ChevronRight
                    aria-hidden
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground motion-safe:transition-transform group-open:rotate-90"
                  />
                  <span
                    data-testid="unit-title"
                    className="min-w-0 text-sm font-semibold break-words"
                  >
                    {unit.title}
                  </span>
                  {unit.topic !== null ? (
                    <span className="col-start-2 min-w-0 text-[0.8125rem] leading-relaxed break-words text-muted-foreground">
                      {unit.topic}
                    </span>
                  ) : null}
                  <span className="col-start-2 text-xs leading-relaxed text-muted-foreground tabular-nums">
                    {unit.questionCount} 题 · 被 {unit.courseCount} 个课程引用 ·{" "}
                    {unit.assignmentCount} 个作业使用
                  </span>
                </summary>
                <div className="border-t border-border px-2 py-2">
                  {unit.knowledge.length > 0 ? (
                    <p className="mb-2 flex flex-wrap gap-1">
                      {unit.knowledge.map((name) => (
                        <span
                          key={name}
                          className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
                        >
                          {name}
                        </span>
                      ))}
                    </p>
                  ) : null}
                  <UnitQuestionTable
                    unit={unit}
                    actions={{
                      onEditQuestion,
                      onDeleteQuestion,
                    }}
                  />
                </div>
              </details>
              <div className="col-start-2 flex flex-wrap justify-end gap-1 border-t border-border pt-1">
                <Button
                  type="button"
                  variant="ghost"
                  className="size-11 shrink-0"
                  aria-label={`单元信息 ${unit.title}`}
                  onClick={() => onOpenDetail(unit.id)}
                >
                  <Settings2 aria-hidden />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="size-11 shrink-0"
                  aria-label={`导出单元 ${unit.title}`}
                  onClick={() => onExport(unit.id)}
                >
                  <Download aria-hidden />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="size-11 shrink-0"
                  aria-label={`导出教学包 ${unit.title}`}
                  onClick={() => onExportPack(unit.id)}
                >
                  <Package aria-hidden />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="size-11 shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
                  aria-label={`删除单元 ${unit.title}`}
                  onClick={() => onDelete(unit)}
                >
                  <Trash2 aria-hidden />
                </Button>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default LibraryPage;
