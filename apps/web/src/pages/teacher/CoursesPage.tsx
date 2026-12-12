import type { CourseSummary } from "@tutor/contract";
import {
  Archive,
  ArchiveRestore,
  BookOpen,
  GraduationCap,
  Loader2,
  Plus,
  Star,
  Users,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { ErrorState } from "@/components/patterns/ErrorState";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useTeacherMe } from "@/features/auth/teacher-auth";
import { CourseSubjectFilterBar } from "@/features/courses/CourseSubjectFilterBar";
import {
  buildPinScopeKey,
  sortByPinnedOrder,
  usePinnedIds,
} from "@/features/courses/course-pin-store";
import {
  useCreateCourse,
  useDeleteCourse,
  useTeacherCourses,
  useUpdateCourse,
} from "@/features/courses/course-queries";
import {
  useOptionalPortalRuntime,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
import {
  resolveCourseSubjectKey,
  resolveCourseSubjectPalette,
  type SubjectColorKey,
} from "@/features/theme/subject-palette";
import { ApiError } from "@/lib/api-response";
import { UI_COPY } from "@/lib/copy";
import { formatRelativeTime } from "@/lib/time";

export function CoursesPage() {
  const [archived, setArchived] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [subjectFilter, setSubjectFilter] = useState<SubjectColorKey | "all">(
    "all",
  );
  const runtime = useOptionalPortalRuntime();
  const meQuery = useTeacherMe();
  const coursesQuery = useTeacherCourses(archived);

  const teacherId =
    meQuery.data?.id ??
    (runtime?.subject?.type === "teacher" ? runtime.subject.id : undefined);
  const pinScope = buildPinScopeKey("teacher", teacherId);
  const { pinnedIds, canPin, isPinned, togglePin } = usePinnedIds(pinScope);
  const allCourses = coursesQuery.data?.courses ?? [];

  const visibleCourses = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    const matched = allCourses.filter((c) => {
      if (subjectFilter !== "all") {
        const key = resolveCourseSubjectKey({
          name: c.name,
          description: c.description,
          examType: c.examType,
        });
        if (key !== subjectFilter) return false;
      }
      if (needle) {
        const hay = `${c.name} ${c.description ?? ""}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
    return sortByPinnedOrder(matched, pinnedIds);
  }, [allCourses, searchQuery, subjectFilter, pinnedIds]);

  return (
    <PageShellContainer as="section" width="wide" className="gap-4">
      <PageHeader
        icon={GraduationCap}
        title="课程"
        description="按有序目录组织讲义与练习单元并绑定班级成员，学生仅查看已开放的可见条目。"
        primaryAction={
          <Button
            className="min-h-10 px-4 pointer-coarse:min-h-11"
            onClick={() => setCreateOpen(true)}
          >
            <Plus aria-hidden />
            新建课程
          </Button>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p
          aria-live="polite"
          className="text-sm text-muted-foreground tabular-nums"
        >
          {coursesQuery.data
            ? `共 ${allCourses.length} 门${archived ? "已归档" : ""}课程`
            : "…"}
        </p>
        <Button
          variant="outline"
          className="min-h-9 px-3.5 text-xs pointer-coarse:min-h-11"
          aria-pressed={archived}
          onClick={() => setArchived((v) => !v)}
        >
          {archived ? "只看未归档" : "查看已归档"}
        </Button>
      </div>

      {coursesQuery.isPending && <CoursesSkeleton />}

      {coursesQuery.isError ? (
        <ErrorState
          title="课程加载失败"
          message={
            coursesQuery.error instanceof Error
              ? coursesQuery.error.message
              : "网络异常，请稍后重试"
          }
          onRetry={() => void coursesQuery.refetch()}
        />
      ) : null}

      {coursesQuery.data && allCourses.length > 0 ? (
        <CourseSubjectFilterBar
          courses={allCourses}
          query={searchQuery}
          onQueryChange={setSearchQuery}
          subjectFilter={subjectFilter}
          onSubjectFilterChange={setSubjectFilter}
          searchPlaceholder="搜索班级课程名称或简介…"
          searchAriaLabel="搜索班级课程"
        />
      ) : null}

      {coursesQuery.data &&
        (allCourses.length === 0 ? (
          <CoursesEmpty
            archived={archived}
            onCreate={() => setCreateOpen(true)}
          />
        ) : visibleCourses.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-6 py-10 text-center">
            <p className="text-sm font-medium text-foreground">
              {UI_COPY.courseWorkbench.emptyFilteredTeacherTitle}
            </p>
            <p className="text-xs text-muted-foreground">
              {UI_COPY.courseWorkbench.emptyFilteredDescription}
            </p>
            <Button
              variant="outline"
              size="sm"
              className="mt-1 min-h-9 pointer-coarse:min-h-11"
              onClick={() => {
                setSearchQuery("");
                setSubjectFilter("all");
              }}
            >
              {UI_COPY.courseWorkbench.resetFiltersAction}
            </Button>
          </div>
        ) : (
          <ul className="grid gap-2.5 md:grid-cols-2">
            {visibleCourses.map((course) => (
              <CourseCard
                key={course.id}
                course={course}
                pinned={isPinned(course.id)}
                canPin={canPin}
                onTogglePin={() => togglePin(course.id)}
              />
            ))}
          </ul>
        ))}

      {createOpen && (
        <CreateCourseDialog onClose={() => setCreateOpen(false)} />
      )}
    </PageShellContainer>
  );
}

function CoursesSkeleton() {
  return (
    <div
      role="status"
      aria-label="正在加载课程"
      className="grid gap-2.5 md:grid-cols-2"
    >
      {[0, 1, 2, 3].map((i) => (
        <div
          key={i}
          className="h-28 animate-pulse rounded-xl border border-[var(--border-hairline)] bg-muted/50"
        />
      ))}
      <p className="sr-only">正在加载课程…</p>
    </div>
  );
}

function CoursesEmpty({
  archived,
  onCreate,
}: {
  archived: boolean;
  onCreate: () => void;
}) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-6 py-14 text-center shadow-[var(--card-shadow)]">
      <GraduationCap aria-hidden className="size-10 text-muted-foreground" />
      <p className="text-sm font-medium">
        {archived ? "还没有已归档的课程" : "还没有课程"}
      </p>
      <p className="max-w-sm text-sm text-muted-foreground">
        {archived
          ? "归档的课程会出现在这里，可随时恢复。"
          : "新建一门课程，再从资源库添加讲义与练习，学生就能按顺序学习。"}
      </p>
      {!archived && (
        <Button variant="outline" className="min-h-11 px-4" onClick={onCreate}>
          <Plus aria-hidden />
          新建课程
        </Button>
      )}
    </div>
  );
}

function CourseCard({
  course,
  pinned,
  canPin,
  onTogglePin,
}: {
  course: CourseSummary;
  pinned: boolean;
  canPin: boolean;
  onTogglePin: () => void;
}) {
  const palette = resolveCourseSubjectPalette({
    name: course.name,
    description: course.description,
    examType: course.examType,
  });
  const routes = usePortalRoutes();
  const navigate = useNavigate();
  const updateMutation = useUpdateCourse(course.id);
  const deleteMutation = useDeleteCourse();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const busy = updateMutation.isPending || deleteMutation.isPending;

  return (
    <li className="relative flex flex-col justify-between gap-2.5 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-card px-4 py-3.5 pl-5 text-card-foreground transition-colors hover:border-[var(--border-strong)]">
      <span
        aria-hidden
        className="absolute inset-y-0 left-0 w-[3px]"
        style={{ backgroundColor: palette.dotVar }}
      />
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span
            className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-semibold"
            style={{
              color: palette.fgVar,
              backgroundColor: palette.bgVar,
              borderColor: palette.borderVar,
            }}
          >
            <span
              aria-hidden
              className="size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: palette.dotVar }}
            />
            {palette.label}
          </span>
          {course.archived && (
            <span className="shrink-0 whitespace-nowrap rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
              已归档
            </span>
          )}
          {course.hasAttempts && (
            <span className="shrink-0 whitespace-nowrap rounded-md bg-[var(--brand-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--brand-text)]">
              有作答或作业
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!course.archived ? (
            <button
              type="button"
              disabled={!canPin}
              onClick={onTogglePin}
              aria-label={
                pinned
                  ? `取消置顶 ${course.name}`
                  : `置顶 ${course.name} 到今日教学台`
              }
              aria-pressed={pinned}
              className={`flex size-9 pointer-coarse:size-11 items-center justify-center rounded-lg transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-40 ${
                pinned
                  ? "text-[var(--status-warning-fg)]"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Star
                aria-hidden
                className="size-4"
                fill={pinned ? "currentColor" : "none"}
              />
            </button>
          ) : null}
          <Button
            variant="outline"
            className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
            disabled={busy}
            onClick={() =>
              updateMutation.mutate(
                { archived: !course.archived },
                {
                  onSuccess: () => setActionError(null),
                  onError: (err) =>
                    setActionError(
                      err instanceof Error ? err.message : "操作失败",
                    ),
                },
              )
            }
          >
            {course.archived ? (
              <>
                <ArchiveRestore aria-hidden className="size-3.5" />
                恢复
              </>
            ) : (
              <>
                <Archive aria-hidden className="size-3.5" />
                归档
              </>
            )}
          </Button>
          <Button
            variant="ghost"
            className="min-h-9 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive pointer-coarse:min-h-11"
            disabled={busy}
            onClick={() => setConfirmDelete(true)}
          >
            删除
          </Button>
        </div>
      </div>

      <button
        type="button"
        className="group flex min-h-9 w-full flex-col items-start gap-1 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
        onClick={() => void navigate(routes.management(`courses/${course.id}`))}
      >
        <span className="w-full break-words text-[15px] font-semibold leading-snug text-foreground transition-colors group-hover:text-[var(--brand-text)]">
          {course.name}
        </span>
        {course.description && (
          <span className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {course.description}
          </span>
        )}
      </button>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-[var(--border-hairline)] pt-2 text-xs text-muted-foreground tabular-nums">
        <span className="flex shrink-0 whitespace-nowrap items-center gap-1">
          <Users aria-hidden className="size-3.5" />
          成员 {course.memberCount}
        </span>
        <span className="flex shrink-0 whitespace-nowrap items-center gap-1">
          <BookOpen aria-hidden className="size-3.5" />
          条目 {course.itemCount}（可见 {course.visibleItemCount}）
        </span>
        <span className="ml-auto shrink-0 whitespace-nowrap text-[11px]">
          {formatRelativeTime(course.createdAt)}创建
        </span>
      </div>

      {actionError && (
        <p role="alert" className="text-xs text-destructive">
          {actionError}
        </p>
      )}

      {confirmDelete && (
        <DeleteCourseDialog
          course={course}
          busy={deleteMutation.isPending}
          onClose={() => setConfirmDelete(false)}
          onConfirm={() => {
            deleteMutation.mutate(course.id, {
              onSuccess: () => {
                setConfirmDelete(false);
                setActionError(null);
              },
              onError: (err) => {
                setConfirmDelete(false);
                setActionError(
                  err instanceof ApiError && err.code === "COURSE_HAS_ATTEMPTS"
                    ? "该课程已有作答记录或布置的作业，不能删除；请改用归档"
                    : err instanceof Error
                      ? err.message
                      : "删除失败，请稍后重试",
                );
              },
            });
          }}
        />
      )}
    </li>
  );
}

function DeleteCourseDialog({
  course,
  busy,
  onClose,
  onConfirm,
}: {
  course: CourseSummary;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>删除课程「{course.name}」？</DialogTitle>
          <DialogDescription>
            删除后该课程的目录编排（{course.itemCount} 个条目）与成员关系 （
            {course.memberCount} 名学生）会一并移除；资源库中的讲义与练习单元
            <strong>不受影响</strong>，已交卷的作答记录也会保留。
          </DialogDescription>
        </DialogHeader>
        {course.hasAttempts && (
          <p
            role="alert"
            className="rounded-lg bg-muted px-3 py-2 text-sm text-destructive"
          >
            该课程已有作答记录或布置的作业，删除会被拒绝——请改用「归档」（学生看不到，数据保留）。
          </p>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={onClose}
            disabled={busy}
          >
            取消
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="min-h-11 px-4"
            disabled={busy || course.hasAttempts}
            onClick={onConfirm}
          >
            {busy ? (
              <>
                <Loader2 aria-hidden className="animate-spin" />
                正在删除…
              </>
            ) : (
              "确认删除"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CreateCourseDialog({ onClose }: { onClose: () => void }) {
  const routes = usePortalRoutes();

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const createMutation = useCreateCourse();
  const navigate = useNavigate();

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    createMutation.mutate(
      {
        title: name.trim(),
        ...(description.trim().length > 0
          ? { description: description.trim() }
          : {}),
      },
      {
        onSuccess: (data) => {
          onClose();
          void navigate(routes.management(`courses/${data.id}`));
        },
      },
    );
  }

  const errorMessage = createMutation.isError
    ? createMutation.error instanceof Error
      ? createMutation.error.message
      : "创建失败，请稍后重试"
    : null;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>新建课程</DialogTitle>
          <DialogDescription>
            创建后可从资源库添加讲义与练习单元，再把学生加为成员。
          </DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-3" onSubmit={handleSubmit}>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="course-name" className="text-sm">
              课程名
            </label>
            <Input
              id="course-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="如：初一上·有理数"
              required
              maxLength={100}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="course-description" className="text-sm">
              简介（可选）
            </label>
            <Input
              id="course-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="给学生看的一句话说明"
              maxLength={500}
            />
          </div>
          {errorMessage && (
            <p role="alert" className="text-sm text-destructive">
              {errorMessage}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={onClose}
              disabled={createMutation.isPending}
            >
              取消
            </Button>
            <Button
              type="submit"
              className="min-h-11 px-4"
              disabled={createMutation.isPending}
            >
              {createMutation.isPending ? (
                <>
                  <Loader2 aria-hidden className="animate-spin" />
                  正在创建…
                </>
              ) : (
                <>
                  <Plus aria-hidden />
                  创建
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default CoursesPage;
