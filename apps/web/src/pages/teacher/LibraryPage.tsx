import type { LibraryQuestionRef } from "@tutor/contract";
import { BookOpen, FileStack, Search, Trash2, Upload } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FolderSidebar } from "@/features/library/FolderSidebar";
import { LibraryRecycleView } from "@/features/library/LibraryBatchDialogs";
import type { LibraryTab } from "@/features/library/library-view-memory";
import { useLibraryViewState } from "@/features/library/use-library-view-state";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import {
  LibraryActionOverlays,
  LibraryStatusBanners,
} from "./LibraryActionOverlays";
import { LectureListView, UnitListView } from "./LibraryContentLists";
import { useLibraryMutations } from "./use-library-mutations";

const TABS: { key: LibraryTab; label: string; icon: typeof BookOpen }[] = [
  { key: "units", label: "题库", icon: FileStack },
  { key: "lectures", label: "讲义库", icon: BookOpen },
  { key: "recycle", label: "回收站", icon: Trash2 },
];

const BANNER_AUTO_DISMISS_MS = 6000;

interface LibraryLocationState {
  importSuccess?: string;
}

function queryErrorText(
  isError: boolean,
  error: unknown,
  fallback: string,
): string | null {
  if (!isError) return null;
  return error instanceof Error ? error.message : fallback;
}

export function LibraryPage() {
  const routes = usePortalRoutes();
  const location = useLocation();
  const navigate = useNavigate();

  const importSuccess = (location.state as LibraryLocationState | null)
    ?.importSuccess;
  const [bannerVisible, setBannerVisible] = useState(
    importSuccess !== undefined,
  );

  const view = useLibraryViewState();
  const mutations = useLibraryMutations();

  const [editingQuestion, setEditingQuestion] =
    useState<LibraryQuestionRef | null>(null);
  const [editingLectureId, setEditingLectureId] = useState<string | null>(null);
  const [detailUnitId, setDetailUnitId] = useState<string | null>(null);
  const detailUnit = view.units.find((u) => u.id === detailUnitId) ?? null;

  useEffect(() => {
    if (importSuccess === undefined) return;
    const timer = setTimeout(
      () => setBannerVisible(false),
      BANNER_AUTO_DISMISS_MS,
    );
    return () => clearTimeout(timer);
  }, [importSuccess]);

  return (
    <PageShellContainer as="section" width="wide" className="gap-4">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] pb-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
            资源库
          </h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            管理讲义与练习单元，按文件夹组织，供课程与作业使用。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div
            role="tablist"
            aria-label="资源库分区"
            className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-[var(--border-hairline)] bg-muted/60 p-1"
          >
            {TABS.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={view.tab === key}
                onClick={() => view.switchTab(key)}
                className={`flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 text-xs font-medium outline-none transition-all focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 sm:text-[13px] ${
                  view.tab === key
                    ? "bg-card font-semibold text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon aria-hidden className="size-3.5" />
                {label}
              </button>
            ))}
          </div>

          <Button asChild className="min-h-10 px-4 pointer-coarse:min-h-11">
            <Link to={routes.management("import")}>
              <Upload aria-hidden />
              导入内容
            </Link>
          </Button>
        </div>
      </header>

      <LibraryStatusBanners
        bannerVisible={bannerVisible}
        importSuccess={importSuccess}
        onDismissImportBanner={() => {
          setBannerVisible(false);
          navigate(
            { pathname: location.pathname, search: location.search },
            { replace: true, state: null },
          );
        }}
        actionHint={mutations.actionHint}
        onDismissHint={() => mutations.setActionHint(null)}
        actionError={mutations.actionError}
        onDismissError={() => mutations.setActionError(null)}
        undoMessage={mutations.undoable?.message ?? null}
        onUndo={mutations.handleUndo}
      />

      <div className="flex flex-col gap-5 md:flex-row md:items-start">
        {!view.isRecycle ? (
          <FolderSidebar
            folders={view.foldersQuery.data?.folders ?? []}
            pending={view.foldersQuery.isPending}
            error={queryErrorText(
              view.foldersQuery.isError,
              view.foldersQuery.error,
              "网络异常，请稍后重试",
            )}
            selected={view.folder}
            onSelect={view.setFolder}
            onRetry={() => void view.foldersQuery.refetch()}
            uncategorizedCount={view.uncategorized}
            totalCount={view.totalCount}
            onActionError={mutations.setActionError}
          />
        ) : null}

        <div className="min-w-0 flex-1 space-y-3">
          <div className="relative">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              value={view.search}
              onChange={(e) => view.setSearch(e.target.value)}
              placeholder="搜索标题 / 单元标识 / 主题 / 考点"
              aria-label="搜索资源库"
              className="min-h-10 bg-card pl-9 shadow-2xs pointer-coarse:min-h-11"
            />
          </div>

          {view.isRecycle ? (
            <LibraryRecycleView
              lecturesPending={view.lecturesQuery.isPending}
              unitsPending={view.unitsQuery.isPending}
              lecturesError={queryErrorText(
                view.lecturesQuery.isError,
                view.lecturesQuery.error,
                "网络异常",
              )}
              unitsError={queryErrorText(
                view.unitsQuery.isError,
                view.unitsQuery.error,
                "网络异常",
              )}
              lectures={view.lectures}
              units={view.units}
              onRetry={() => {
                void view.lecturesQuery.refetch();
                void view.unitsQuery.refetch();
              }}
              onRestore={(target) => mutations.restoreMutation.mutate(target)}
              onPurge={(target) => mutations.setPurging(target)}
            />
          ) : view.tab === "lectures" ? (
            <LectureListView
              pending={view.lecturesQuery.isPending}
              error={queryErrorText(
                view.lecturesQuery.isError,
                view.lecturesQuery.error,
                "网络异常",
              )}
              lectures={view.lectures}
              selected={view.selectedLectures}
              onSelectAll={view.selectAllLectures}
              onToggle={view.toggleLecture}
              onRetry={() => void view.lecturesQuery.refetch()}
              onEdit={setEditingLectureId}
              onExport={(id) => mutations.exportMarkdown("lecture", id)}
              onExportPack={(id) => mutations.exportPack("lecture", id)}
              onDelete={(lecture) =>
                mutations.setDeleting({
                  kind: "lecture",
                  id: lecture.id,
                  name: lecture.title,
                })
              }
              onBatchMove={() =>
                mutations.setBatchMove({
                  kind: "lecture",
                  ids: [...view.selectedLectures],
                })
              }
              onBatchDelete={() =>
                mutations.batchMutation.mutate({
                  action: "delete",
                  kind: "lecture",
                  ids: [...view.selectedLectures],
                })
              }
              onBatchCourse={() =>
                mutations.setBatchCourse({
                  kind: "lecture",
                  ids: [...view.selectedLectures],
                })
              }
              onBatchPublish={() =>
                mutations.setBatchPublish({
                  kind: "lecture",
                  ids: [...view.selectedLectures],
                })
              }
            />
          ) : (
            <UnitListView
              pending={view.unitsQuery.isPending}
              error={queryErrorText(
                view.unitsQuery.isError,
                view.unitsQuery.error,
                "网络异常",
              )}
              units={view.units}
              selected={view.selectedUnits}
              onSelectAll={view.selectAllUnits}
              onToggle={view.toggleUnit}
              onRetry={() => void view.unitsQuery.refetch()}
              onOpenDetail={setDetailUnitId}
              onExport={(id) => mutations.exportMarkdown("unit", id)}
              onExportPack={(id) => mutations.exportPack("unit", id)}
              onDelete={(unit) =>
                mutations.setDeleting({
                  kind: "unit",
                  id: unit.id,
                  name: unit.title,
                })
              }
              onEditQuestion={setEditingQuestion}
              onDeleteQuestion={mutations.setDeletingQuestion}
              onBatchMove={() =>
                mutations.setBatchMove({
                  kind: "unit",
                  ids: [...view.selectedUnits],
                })
              }
              onBatchDelete={() =>
                mutations.batchMutation.mutate({
                  action: "delete",
                  kind: "unit",
                  ids: [...view.selectedUnits],
                })
              }
              onBatchCourse={() =>
                mutations.setBatchCourse({
                  kind: "unit",
                  ids: [...view.selectedUnits],
                })
              }
              onBatchPublish={() =>
                mutations.setBatchPublish({
                  kind: "unit",
                  ids: [...view.selectedUnits],
                })
              }
            />
          )}
        </div>
      </div>

      <LibraryActionOverlays
        editingQuestion={editingQuestion}
        onCloseQuestion={() => setEditingQuestion(null)}
        editingLectureId={editingLectureId}
        onCloseLecture={() => setEditingLectureId(null)}
        detailUnit={detailUnit}
        onCloseDetailUnit={() => setDetailUnitId(null)}
        folderOptions={view.folderOptions}
        mutations={mutations}
      />
    </PageShellContainer>
  );
}

export default LibraryPage;
