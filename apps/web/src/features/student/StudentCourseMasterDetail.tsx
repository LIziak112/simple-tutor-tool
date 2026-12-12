import type { StudentCourseItem, StudentCourseSummary } from "@tutor/contract";
import {
  ArrowRight,
  BookOpen,
  CircleCheck,
  LoaderCircle,
  Search,
  Star,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { CourseSubjectFilterBar } from "@/features/courses/CourseSubjectFilterBar";
import {
  sortByPinnedOrder,
  usePinnedIds,
} from "@/features/courses/course-pin-store";
import { formatResultCounts } from "@/features/question-display/attempt-time-label";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { StudentCourseCatalog } from "@/features/student/StudentCourseCatalog";
import { useStudentCourse } from "@/features/student/student-queries";
import {
  StudentEmptyState,
  StudentErrorPanel,
  StudentListSkeleton,
  StudentProgressRing,
} from "@/features/student/student-ui";
import {
  resolveCourseSubjectKey,
  resolveCourseSubjectPalette,
  type SubjectColorKey,
} from "@/features/theme/subject-palette";
import { UI_COPY } from "@/lib/copy";
import { useDesktopViewport } from "@/lib/use-desktop-viewport";

type CourseStatusFilter = "all" | "active" | "done";

function isCourseCompleted(course: StudentCourseSummary): boolean {
  return (
    course.visibleUnitCount > 0 &&
    course.completedUnitCount >= course.visibleUnitCount
  );
}

function PreviewUnitBadge({ item }: { readonly item: StudentCourseItem }) {
  const attempt = item.attempt;
  if (attempt === null || attempt.count === 0) {
    return (
      <span className="shrink-0 whitespace-nowrap rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
        未做
      </span>
    );
  }
  if (attempt.pendingCount > 0) {
    return (
      <span className="shrink-0 whitespace-nowrap rounded-md bg-[var(--status-warning-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-warning-fg)]">
        有待批
      </span>
    );
  }
  if (attempt.hasDraft) {
    return (
      <span className="inline-flex shrink-0 whitespace-nowrap items-center gap-1 rounded-md bg-[var(--status-info-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-info-fg)]">
        <LoaderCircle aria-hidden className="size-3" />
        进行中
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 whitespace-nowrap items-center gap-1 rounded-md bg-[var(--status-success-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-success-fg)]">
      <CircleCheck aria-hidden className="size-3" />
      已完成（{formatResultCounts(attempt.latestResultCounts)}）
    </span>
  );
}

function SelectedCoursePreview({
  course,
}: {
  readonly course: StudentCourseSummary;
}) {
  const routes = usePortalRoutes();
  const detailQuery = useStudentCourse(course.id);
  const palette = resolveCourseSubjectPalette({
    name: course.name,
    description: course.description,
  });
  const percent =
    course.visibleUnitCount > 0
      ? Math.round((course.completedUnitCount / course.visibleUnitCount) * 100)
      : 0;

  return (
    <div
      data-testid="student-course-preview-pane"
      className="flex min-w-0 flex-col gap-4 rounded-2xl border border-[var(--border-subtle)] bg-card p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-hairline)] pb-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-semibold"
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
            <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
              {course.visibleLectureCount} 篇讲义 · {course.visibleUnitCount}{" "}
              个练习
            </span>
            {course.visibleUnitCount > 0 ? (
              <span className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 text-xs font-semibold tabular-nums text-foreground">
                <StudentProgressRing
                  percent={percent}
                  ariaLabel={`${course.name} 的总进度`}
                  strokeColor={palette.dotVar}
                />
                <span>
                  {percent}%（{course.completedUnitCount}/
                  {course.visibleUnitCount}）
                </span>
              </span>
            ) : null}
          </div>
          <h2 className="break-words text-lg font-semibold tracking-tight text-foreground">
            {course.name}
          </h2>
          {course.description ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {course.description}
            </p>
          ) : null}
        </div>
        <Button
          asChild
          size="sm"
          className="min-h-9 pointer-coarse:min-h-11 shrink-0"
        >
          <Link to={routes.learning(`courses/${course.id}`)}>
            完整目录
            <ArrowRight aria-hidden className="size-3.5" />
          </Link>
        </Button>
      </div>

      {detailQuery.isPending && (
        <StudentListSkeleton label="正在加载课程章节" rows={2} />
      )}
      {detailQuery.isError && (
        <StudentErrorPanel
          title="章节加载失败"
          message={
            detailQuery.error instanceof Error
              ? detailQuery.error.message
              : "网络异常，请稍后重试"
          }
          onRetry={() => void detailQuery.refetch()}
        />
      )}
      {detailQuery.data &&
        (detailQuery.data.items.length === 0 ? (
          <StudentEmptyState
            compact
            icon={<BookOpen />}
            title="老师还没有发布内容"
            description="课程内容发布后会自动出现在这里。"
          />
        ) : (
          <StudentCourseCatalog
            key={detailQuery.data.id}
            course={detailQuery.data}
            renderStatus={(item) => <PreviewUnitBadge item={item} />}
          />
        ))}
    </div>
  );
}

function CourseMasterCardBody({
  course,
  palette,
  percent,
}: {
  readonly course: StudentCourseSummary;
  readonly palette: ReturnType<typeof resolveCourseSubjectPalette>;
  readonly percent: number;
}) {
  return (
    <>
      <div className="flex items-center gap-1.5">
        <span
          className="inline-flex shrink-0 whitespace-nowrap items-center gap-1 rounded border px-1.5 py-0.5 text-[10.5px] font-semibold"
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
        <p className="min-w-0 truncate text-sm font-semibold text-foreground">
          {course.name}
        </p>
      </div>
      {course.description ? (
        <p className="line-clamp-1 text-xs text-muted-foreground">
          {course.description}
        </p>
      ) : null}
      <div className="flex items-center justify-between gap-2 pt-1 text-[11px] text-muted-foreground">
        <span className="whitespace-nowrap">
          {course.visibleLectureCount} 篇讲义 · {course.visibleUnitCount} 个练习
        </span>
        {course.visibleUnitCount > 0 ? (
          <span className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 font-medium tabular-nums text-foreground">
            <StudentProgressRing
              percent={percent}
              ariaLabel={`${course.name} 的练习进度`}
              strokeColor={palette.dotVar}
            />
            <span>
              {course.completedUnitCount}/{course.visibleUnitCount}
            </span>
          </span>
        ) : (
          <span className="shrink-0 whitespace-nowrap">练习即将开放</span>
        )}
      </div>
    </>
  );
}

export function StudentCourseMasterDetail({
  courses,
  pinScope,
}: {
  readonly courses: readonly StudentCourseSummary[];
  readonly pinScope: string | null;
}) {
  const routes = usePortalRoutes();
  const isDesktop = useDesktopViewport();
  const { pinnedIds, canPin, isPinned, togglePin } = usePinnedIds(pinScope);
  const [statusFilter, setStatusFilter] = useState<CourseStatusFilter>("all");
  const [subjectFilter, setSubjectFilter] = useState<SubjectColorKey | "all">(
    "all",
  );
  const [query, setQuery] = useState("");
  const [preferredId, setPreferredId] = useState<string>("");

  const filteredCourses = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matched = courses.filter((course) => {
      if (statusFilter === "done" && !isCourseCompleted(course)) return false;
      if (statusFilter === "active" && isCourseCompleted(course)) return false;
      if (subjectFilter !== "all") {
        const key = resolveCourseSubjectKey({
          name: course.name,
          description: course.description,
        });
        if (key !== subjectFilter) return false;
      }
      if (needle) {
        const hay = `${course.name} ${course.description ?? ""}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
    return sortByPinnedOrder(matched, pinnedIds);
  }, [courses, statusFilter, subjectFilter, query, pinnedIds]);

  // 渲染期同步派生有效选中课程：过滤剔除当前选中项时零延迟回落首项，彻底消除 useEffect 空帧闪白
  const selectedCourse =
    filteredCourses.find((c) => c.id === preferredId) ??
    filteredCourses[0] ??
    null;
  const activeId = selectedCourse?.id ?? "";

  const hasActiveFilters =
    statusFilter !== "all" || subjectFilter !== "all" || query.trim() !== "";

  function resetFilters() {
    setStatusFilter("all");
    setSubjectFilter("all");
    setQuery("");
  }

  return (
    <div className="flex flex-col gap-4">
      <CourseSubjectFilterBar
        courses={courses}
        query={query}
        onQueryChange={setQuery}
        subjectFilter={subjectFilter}
        onSubjectFilterChange={setSubjectFilter}
        searchPlaceholder="搜索课程名称或简介…"
        searchAriaLabel="搜索课程"
        rightSlot={
          <div
            role="group"
            aria-label={UI_COPY.courseWorkbench.statusFilterGroupLabel}
            className="flex items-center gap-1 rounded-lg bg-[var(--surface-subtle)] p-1"
          >
            {(
              [
                ["all", "全部"],
                ["active", "进行中"],
                ["done", "已完成"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={statusFilter === key}
                onClick={() => setStatusFilter(key)}
                className={`min-h-7 pointer-coarse:min-h-11 shrink-0 whitespace-nowrap rounded-md px-2.5 text-xs font-medium transition-colors ${
                  statusFilter === key
                    ? "bg-card text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        }
      />

      {filteredCourses.length === 0 ? (
        <StudentEmptyState
          icon={<Search />}
          title={UI_COPY.courseWorkbench.emptyFilteredStudentTitle}
          description={UI_COPY.courseWorkbench.emptyFilteredDescription}
          action={
            hasActiveFilters ? (
              <Button variant="outline" size="sm" onClick={resetFilters}>
                {UI_COPY.courseWorkbench.resetFiltersAction}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[268px_minmax(0,1fr)] xl:grid-cols-[304px_minmax(0,1fr)] lg:items-start">
          <ul
            aria-label="课程列表"
            className="flex flex-col gap-2.5 lg:max-h-[calc(100dvh-230px)] lg:overflow-y-auto lg:pr-1"
          >
            {filteredCourses.map((course) => {
              const palette = resolveCourseSubjectPalette({
                name: course.name,
                description: course.description,
              });
              const pinned = isPinned(course.id);
              const active = course.id === activeId;
              const percent =
                course.visibleUnitCount > 0
                  ? Math.round(
                      (course.completedUnitCount / course.visibleUnitCount) *
                        100,
                    )
                  : 0;
              return (
                <li
                  key={course.id}
                  className={`relative shrink-0 overflow-hidden rounded-xl border bg-card transition-colors ${
                    active && isDesktop
                      ? "border-[var(--brand-border)] bg-[var(--focal-surface)]"
                      : "border-[var(--border-subtle)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  <span
                    aria-hidden
                    className="absolute inset-y-0 left-0 w-[3px]"
                    style={{ backgroundColor: palette.dotVar }}
                  />
                  <div className="flex items-start gap-2 p-3.5 pl-4">
                    {isDesktop ? (
                      <button
                        type="button"
                        onClick={() => setPreferredId(course.id)}
                        aria-current={active ? "true" : undefined}
                        aria-label={`预览课程 ${course.name}`}
                        className="min-w-0 flex-1 space-y-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <CourseMasterCardBody
                          course={course}
                          palette={palette}
                          percent={percent}
                        />
                      </button>
                    ) : (
                      <Link
                        to={routes.learning(`courses/${course.id}`)}
                        aria-label={`打开课程 ${course.name}`}
                        className="min-w-0 flex-1 space-y-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <CourseMasterCardBody
                          course={course}
                          palette={palette}
                          percent={percent}
                        />
                      </Link>
                    )}

                    <button
                      type="button"
                      disabled={!canPin}
                      onClick={() => togglePin(course.id)}
                      aria-label={
                        pinned
                          ? `取消置顶 ${course.name}`
                          : `置顶 ${course.name} 到首页`
                      }
                      aria-pressed={pinned}
                      className={`flex size-8 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-40 ${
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
                  </div>
                </li>
              );
            })}
          </ul>

          {isDesktop && selectedCourse ? (
            <div className="min-w-0">
              <SelectedCoursePreview course={selectedCourse} />
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
