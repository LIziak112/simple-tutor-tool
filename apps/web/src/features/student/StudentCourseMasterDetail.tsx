import type { StudentCourseItem, StudentCourseSummary } from "@tutor/contract";
import {
  ArrowRight,
  BookOpen,
  CircleCheck,
  LoaderCircle,
  Search,
  Star,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatResultCounts } from "@/features/question-display/attempt-time-label";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { useDesktopViewport } from "@/lib/use-desktop-viewport";
import { usePinnedIds } from "@/features/student/course-pin-store";
import { StudentCourseCatalog } from "@/features/student/StudentCourseCatalog";
import { useStudentCourse } from "@/features/student/student-queries";
import {
  StudentEmptyState,
  StudentErrorPanel,
  StudentListSkeleton,
} from "@/features/student/student-ui";
import {
  getSubjectPalette,
  resolveCourseSubjectKey,
  resolveCourseSubjectPalette,
  type SubjectColorKey,
} from "@/features/theme/subject-palette";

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
      <span className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
        未做
      </span>
    );
  }
  if (attempt.pendingCount > 0) {
    return (
      <span className="rounded-md bg-[var(--status-warning-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-warning-fg)]">
        有待批
      </span>
    );
  }
  if (attempt.hasDraft) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md bg-[var(--status-info-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-info-fg)]">
        <LoaderCircle aria-hidden className="size-3" />
        进行中
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-md bg-[var(--status-success-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-success-fg)]">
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
    <div className="flex min-w-0 flex-col gap-4 rounded-2xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-hairline)] pb-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex items-center gap-2">
            <span
              className="inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-semibold"
              style={{
                color: palette.fgVar,
                backgroundColor: palette.bgVar,
                borderColor: palette.borderVar,
              }}
            >
              <span
                aria-hidden
                className="size-1.5 rounded-full"
                style={{ backgroundColor: palette.dotVar }}
              />
              {palette.label}
            </span>
            <span className="text-xs tabular-nums text-muted-foreground">
              {course.visibleLectureCount} 篇讲义 · {course.visibleUnitCount}{" "}
              个练习
            </span>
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

      {course.visibleUnitCount > 0 ? (
        <div className="flex items-center gap-3">
          <div className="h-2 flex-1 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
            <div
              className="h-full rounded-full transition-[width]"
              style={{ width: `${percent}%`, backgroundColor: palette.dotVar }}
            />
          </div>
          <span className="text-xs font-semibold tabular-nums text-foreground">
            {percent}%（{course.completedUnitCount}/{course.visibleUnitCount}）
          </span>
        </div>
      ) : null}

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

export function StudentCourseMasterDetail({
  courses,
  pinScope,
}: {
  readonly courses: readonly StudentCourseSummary[];
  readonly pinScope: string;
}) {
  const routes = usePortalRoutes();
  const isDesktop = useDesktopViewport();
  const { isPinned, togglePin } = usePinnedIds(pinScope);
  const [statusFilter, setStatusFilter] = useState<CourseStatusFilter>("all");
  const [subjectFilter, setSubjectFilter] = useState<SubjectColorKey | "all">(
    "all",
  );
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>(courses[0]?.id ?? "");

  const availableSubjects = useMemo(() => {
    const keys = new Set<SubjectColorKey>();
    for (const c of courses) {
      keys.add(
        resolveCourseSubjectKey({ name: c.name, description: c.description }),
      );
    }
    return Array.from(keys).map((k) => getSubjectPalette(k));
  }, [courses]);

  const filteredCourses = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return courses
      .filter((course) => {
        if (statusFilter === "done" && !isCourseCompleted(course)) return false;
        if (statusFilter === "active" && isCourseCompleted(course))
          return false;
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
      })
      .sort((a, b) => Number(isPinned(b.id)) - Number(isPinned(a.id)));
  }, [courses, statusFilter, subjectFilter, query, isPinned]);

  useEffect(() => {
    if (filteredCourses.length === 0) {
      setSelectedId("");
      return;
    }
    if (!filteredCourses.some((c) => c.id === selectedId)) {
      setSelectedId(filteredCourses[0]?.id ?? "");
    }
  }, [filteredCourses, selectedId]);

  const selectedCourse =
    filteredCourses.find((c) => c.id === selectedId) ?? null;
  const hasActiveFilters =
    statusFilter !== "all" || subjectFilter !== "all" || query.trim() !== "";

  function resetFilters() {
    setStatusFilter("all");
    setSubjectFilter("all");
    setQuery("");
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-hairline)] bg-card p-3 shadow-[var(--card-shadow)]">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索课程名称或简介…"
              aria-label="搜索课程"
              className="h-9 pointer-coarse:min-h-11 pr-8 pl-8 text-xs"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="清空搜索"
                className="absolute top-1/2 right-1.5 flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                <X aria-hidden className="size-3.5" />
              </button>
            ) : null}
          </div>

          <div
            role="group"
            aria-label="课程状态筛选"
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
                className={`min-h-7 pointer-coarse:min-h-10 rounded-md px-2.5 text-xs font-medium transition-colors ${
                  statusFilter === key
                    ? "bg-card text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {availableSubjects.length > 1 ? (
          <div
            role="group"
            aria-label="学科筛选"
            className="flex flex-wrap items-center gap-1.5"
          >
            <button
              type="button"
              aria-pressed={subjectFilter === "all"}
              onClick={() => setSubjectFilter("all")}
              className={`min-h-7 pointer-coarse:min-h-10 rounded-full border px-2.5 text-xs font-medium transition-colors ${
                subjectFilter === "all"
                  ? "border-[var(--accent-brand-border)] bg-[var(--accent-brand-soft)] text-[var(--accent-brand)]"
                  : "border-[var(--border-hairline)] bg-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              全部学科 ({courses.length})
            </button>
            {availableSubjects.map((spec) => {
              const active = subjectFilter === spec.key;
              return (
                <button
                  key={spec.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    setSubjectFilter(active ? "all" : spec.key)
                  }
                  className="inline-flex min-h-7 pointer-coarse:min-h-10 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors"
                  style={
                    active
                      ? {
                          color: spec.fgVar,
                          backgroundColor: spec.bgVar,
                          borderColor: spec.borderVar,
                        }
                      : {
                          borderColor: "var(--border-hairline)",
                          color: "var(--secondary-text)",
                        }
                  }
                >
                  <span
                    aria-hidden
                    className="size-1.5 rounded-full"
                    style={{ backgroundColor: spec.dotVar }}
                  />
                  {spec.label}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {filteredCourses.length === 0 ? (
        <StudentEmptyState
          icon={<Search />}
          title="没有匹配的课程"
          description="试试更换关键词或重置当前筛选条件。"
          action={
            hasActiveFilters ? (
              <Button variant="outline" size="sm" onClick={resetFilters}>
                重置筛选
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[268px_minmax(0,1fr)] xl:grid-cols-[300px_minmax(0,1fr)] lg:items-start">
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
              const active = course.id === selectedId;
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
                    active
                      ? "border-[var(--accent-brand-border)] bg-[var(--accent-brand-soft)]/35 shadow-[var(--card-shadow)]"
                      : "border-[var(--border-hairline)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  <span
                    aria-hidden
                    className="absolute inset-y-0 left-0 w-[3px]"
                    style={{ backgroundColor: palette.dotVar }}
                  />
                  <div className="flex items-start gap-2 p-3.5 pl-4">
                    <Link
                      to={routes.learning(`courses/${course.id}`)}
                      aria-label={`打开课程 ${course.name}`}
                      onMouseEnter={() => setSelectedId(course.id)}
                      onFocus={() => setSelectedId(course.id)}
                      className="min-w-0 flex-1 space-y-1 outline-none"
                    >
                      <div className="flex items-center gap-1.5">
                        <span
                          className="inline-flex shrink-0 whitespace-nowrap items-center rounded px-1.5 py-0.5 text-[10px] font-semibold"
                          style={{
                            color: palette.fgVar,
                            backgroundColor: palette.bgVar,
                          }}
                        >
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
                        <span>
                          {course.visibleLectureCount} 篇讲义 ·{" "}
                          {course.visibleUnitCount} 个练习
                        </span>
                        {course.visibleUnitCount > 0 ? (
                          <span className="font-medium tabular-nums text-foreground">
                            {course.completedUnitCount}/
                            {course.visibleUnitCount}
                          </span>
                        ) : (
                          <span>练习即将开放</span>
                        )}
                      </div>
                      {course.visibleUnitCount > 0 ? (
                        <div
                          role="progressbar"
                          aria-label={`${course.name} 的练习进度`}
                          aria-valuenow={percent}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          className="h-1 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]"
                        >
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${percent}%`,
                              backgroundColor: palette.dotVar,
                            }}
                          />
                        </div>
                      ) : null}
                    </Link>

                    <button
                      type="button"
                      onClick={() => togglePin(course.id)}
                      aria-label={
                        pinned
                          ? `取消置顶 ${course.name}`
                          : `置顶 ${course.name} 到首页`
                      }
                      aria-pressed={pinned}
                      className={`flex size-8 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-[var(--surface-hover)] ${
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
