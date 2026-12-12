import type { CourseSummary } from "@tutor/contract";
import {
  BarChart3,
  CheckCircle2,
  ChevronRight,
  ClipboardCheck,
  ClipboardList,
  GraduationCap,
  Library,
  FileDown,
  Sparkles,
  Users,
} from "lucide-react";
import { useMemo } from "react";
import { Link } from "react-router";
import { EmptyState } from "@/components/patterns/EmptyState";
import { ErrorState } from "@/components/patterns/ErrorState";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useTeacherMe } from "@/features/auth/teacher-auth";
import { useTeacherCourses } from "@/features/courses/course-queries";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import {
  MAX_HOME_PINNED_CARDS,
  selectPinnedShelf,
  usePinnedIds,
} from "@/features/student/course-pin-store";
import { usePendingMarks } from "@/features/teacher-grading/mark-queries";
import { resolveCourseSubjectPalette } from "@/features/theme/subject-palette";

function PinnedClassCard({
  course,
  pinned,
  href,
}: {
  readonly course: CourseSummary;
  readonly pinned: boolean;
  readonly href: string;
}) {
  const palette = resolveCourseSubjectPalette({
    name: course.name,
    description: course.description,
    examType: course.examType,
  });

  return (
    <li className="h-full">
      <Link
        to={href}
        aria-label={`进入班级课程 ${course.name}`}
        className="group relative flex h-full min-h-32 flex-col justify-between gap-3 overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card p-4 pt-4.5 shadow-[var(--card-shadow)] outline-none transition-[border-color,background-color,box-shadow] hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:shadow-[var(--card-hover-shadow)] focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          aria-hidden
          className="absolute inset-x-0 top-0 h-[3px]"
          style={{ backgroundColor: palette.dotVar }}
        />
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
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
            {pinned ? (
              <span className="text-[11px] font-medium text-muted-foreground">
                常带置顶
              </span>
            ) : null}
          </div>
          <div className="flex items-start justify-between gap-2">
            <p className="min-w-0 truncate text-[15px] font-semibold text-foreground">
              {course.name}
            </p>
            <ChevronRight
              aria-hidden
              className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
            />
          </div>
          {course.description ? (
            <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
              {course.description}
            </p>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2.5 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1 tabular-nums">
            <Users aria-hidden className="size-3.5" />
            {course.memberCount} 名学生
          </span>
          <span className="tabular-nums">
            已开放 {course.visibleItemCount}/{course.itemCount} 项
          </span>
        </div>
      </Link>
    </li>
  );
}

export function TeacherHomePage() {
  const routes = usePortalRoutes();
  const meQuery = useTeacherMe();
  const coursesQuery = useTeacherCourses(false);
  const pendingQuery = usePendingMarks({});

  const pinScope = `teacher:${meQuery.data?.id ?? "guest"}`;
  const { pinnedIds, isPinned } = usePinnedIds(pinScope);
  const classShelf = useMemo(
    () =>
      selectPinnedShelf(
        coursesQuery.data?.courses ?? [],
        pinnedIds,
        MAX_HOME_PINNED_CARDS,
      ),
    [coursesQuery.data?.courses, pinnedIds],
  );

  const pendingMarks = pendingQuery.data?.marks ?? [];
  const pendingCount = pendingMarks.length;
  const firstPendingAttemptId = pendingMarks[0]?.attemptId;

  return (
    <PageShellContainer
      as="section"
      width="wide"
      aria-label="今日教学台"
      className="flex flex-col gap-6 pb-8"
    >
      <header className="flex flex-wrap items-end justify-between gap-3 border-b border-[var(--border-hairline)] pb-4">
        <div className="min-w-0">
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-foreground sm:text-2xl">
            今日教学台
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {pendingCount > 0
              ? `当前有 ${pendingCount} 题待批主观作答，建议优先完成红笔批改。`
              : "待批主观题已清空，可以按班级查看学情或准备下一讲材料。"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            asChild
            variant="outline"
            size="sm"
            className="min-h-9 pointer-coarse:min-h-11"
          >
            <Link to={routes.management("assignments")}>
              <ClipboardList aria-hidden className="size-3.5" />
              布置作业
            </Link>
          </Button>
          <Button
            asChild
            variant="outline"
            size="sm"
            className="min-h-9 pointer-coarse:min-h-11"
          >
            <Link to={routes.management("insights")}>
              <BarChart3 aria-hidden className="size-3.5" />
              学情总览
            </Link>
          </Button>
        </div>
      </header>

      {/* 待批红笔 Hero 卡 */}
      <section aria-label="待批主观题主任务">
        {pendingQuery.isPending ? (
          <Skeleton
            role="status"
            aria-label="正在加载待批队列"
            className="h-32 w-full rounded-2xl border border-[var(--border-hairline)]"
          />
        ) : pendingQuery.isError ? (
          <ErrorState
            title="待批队列加载失败"
            message={
              pendingQuery.error instanceof Error
                ? pendingQuery.error.message
                : "网络异常，请稍后重试"
            }
            onRetry={() => void pendingQuery.refetch()}
          />
        ) : (
          <div
            className="flex flex-col justify-between gap-4 rounded-2xl border p-5 shadow-[var(--card-shadow)] sm:flex-row sm:items-center"
            style={
              pendingCount > 0
                ? {
                    borderColor: "var(--grade-red-border)",
                    backgroundColor: "var(--grade-red-soft)",
                  }
                : {
                    borderColor: "var(--border-hairline)",
                    backgroundColor: "var(--card)",
                  }
            }
          >
            <div className="min-w-0 space-y-1.5">
              <div className="flex items-center gap-2">
                {pendingCount > 0 ? (
                  <span
                    className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums"
                    style={{
                      color: "var(--grade-red)",
                      backgroundColor: "var(--card)",
                      border: "1px solid var(--grade-red-border)",
                    }}
                  >
                    <ClipboardCheck aria-hidden className="size-3.5" />
                    待批 {pendingCount} 题
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--status-success-bg)] px-2.5 py-0.5 text-xs font-semibold text-[var(--status-success-fg)]">
                    <CheckCircle2 aria-hidden className="size-3.5" />
                    已全部批完
                  </span>
                )}
                <span className="text-xs text-muted-foreground">
                  红笔批改工作台
                </span>
              </div>
              <h2 className="text-lg font-semibold tracking-tight text-foreground">
                {pendingCount > 0
                  ? `继续批改剩余 ${pendingCount} 题主观作答`
                  : "今日待批主观题已全部处理"}
              </h2>
              <p className="text-xs leading-relaxed text-muted-foreground">
                支持手写批注、快捷得分与自动切换下一份，批改结果实时同步至学生端。
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {pendingCount > 0 ? (
                <>
                  <Button
                    asChild
                    className="min-h-10 pointer-coarse:min-h-11"
                  >
                    <Link
                      to={
                        firstPendingAttemptId
                          ? routes.management(
                              `data/attempts/${firstPendingAttemptId}`,
                            )
                          : routes.management("data/pending")
                      }
                    >
                      立即进入红笔批改
                    </Link>
                  </Button>
                  <Button
                    asChild
                    variant="outline"
                    className="min-h-10 pointer-coarse:min-h-11 bg-card"
                  >
                    <Link to={routes.management("data/pending")}>
                      查看待批队列
                    </Link>
                  </Button>
                </>
              ) : (
                <Button
                  asChild
                  variant="outline"
                  className="min-h-10 pointer-coarse:min-h-11"
                >
                  <Link to={routes.management("data")}>浏览全部作答记录</Link>
                </Button>
              )}
            </div>
          </div>
        )}
      </section>

      {/* 常带班级架（严格上限 3 卡） */}
      <section aria-labelledby="teacher-home-classes" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <GraduationCap
              aria-hidden
              className="size-4 text-muted-foreground"
            />
            <h2
              id="teacher-home-classes"
              className="text-sm font-semibold text-foreground"
            >
              {classShelf.hasOverflow ? "常带班级" : "我的班级课程"}
            </h2>
            {classShelf.totalCount > 0 ? (
              <span className="rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">
                {classShelf.totalCount}
              </span>
            ) : null}
          </div>
          {classShelf.hasOverflow ? (
            <Link
              to={routes.management("courses")}
              className="inline-flex min-h-9 pointer-coarse:min-h-11 items-center gap-1 rounded-lg px-2 text-xs font-medium text-[var(--accent-brand,var(--foreground))] hover:bg-[var(--surface-hover)]"
            >
              查看全部 {classShelf.totalCount} 个班级
              <ChevronRight aria-hidden className="size-3.5" />
            </Link>
          ) : null}
        </div>

        {coursesQuery.isPending ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {[0, 1, 2].map((i) => (
              <Skeleton
                key={i}
                className="h-32 rounded-xl border border-[var(--border-hairline)]"
              />
            ))}
          </div>
        ) : coursesQuery.isError ? (
          <ErrorState
            title="班级课程加载失败"
            message={
              coursesQuery.error instanceof Error
                ? coursesQuery.error.message
                : "网络异常，请稍后重试"
            }
            onRetry={() => void coursesQuery.refetch()}
          />
        ) : classShelf.shelfItems.length === 0 ? (
          <EmptyState
            icon={GraduationCap}
            title="还没有创建班级课程"
            description="前往课程页新建班级并绑定学生，常用班级会自动固定在这里。"
            action={
              <Button asChild size="sm">
                <Link to={routes.management("courses")}>前往课程管理</Link>
              </Button>
            }
          />
        ) : (
          <ul
            data-testid="teacher-home-class-shelf"
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"
          >
            {classShelf.shelfItems.map((course) => (
              <PinnedClassCard
                key={course.id}
                course={course}
                pinned={isPinned(course.id)}
                href={routes.management(`courses/${course.id}`)}
              />
            ))}
          </ul>
        )}
      </section>

      {/* 快捷教研入口与答疑预留位 */}
      <section
        aria-label="教学快捷工具"
        className="grid grid-cols-1 gap-3 md:grid-cols-3"
      >
        <Link
          to={routes.management("library")}
          className="flex items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]"
        >
          <Library aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 space-y-0.5">
            <p className="text-sm font-semibold text-foreground">资源库与导入</p>
            <p className="text-xs text-muted-foreground">
              管理讲义、题库与批量 Markdown 导入
            </p>
          </div>
        </Link>

        <Link
          to={routes.management("insights/questions")}
          className="flex items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]"
        >
          <Sparkles aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 space-y-0.5">
            <p className="text-sm font-semibold text-foreground">高频错题排查</p>
            <p className="text-xs text-muted-foreground">
              查看班级共性薄弱题并前往布置巩固练
            </p>
          </div>
        </Link>

        <Link
          to={routes.management("export")}
          className="flex items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]"
        >
          <FileDown
            aria-hidden
            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
          />
          <div className="min-w-0 space-y-0.5">
            <p className="text-sm font-semibold text-foreground">导出与学习包</p>
            <p className="text-xs text-muted-foreground">
              导出讲义、习题与班级作答记录便于离线归档
            </p>
          </div>
        </Link>
      </section>
    </PageShellContainer>
  );
}

export default TeacherHomePage;
