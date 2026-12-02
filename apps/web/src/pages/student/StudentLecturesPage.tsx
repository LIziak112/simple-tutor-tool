import { ArrowLeft, BookOpen, ChevronRight, School } from "lucide-react";
import { Link } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { LessonBadge } from "@/components/source-badge";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { lessonHref } from "@/features/student/lesson-navigation";
import { useStudentLectures } from "@/features/student/student-queries";
import {
  StudentEmptyState,
  StudentErrorPanel,
  StudentListSkeleton,
} from "@/features/student/student-ui";
import { formatRelativeTime } from "@/lib/time";

export default function StudentLecturesPage() {
  const routes = usePortalRoutes();
  const lecturesQuery = useStudentLectures();

  return (
    <PageShellContainer
      as="section"
      width="standard"
      aria-label="讲义列表"
      className="flex flex-col gap-5 pb-6"
    >
      <header className="flex items-center gap-3 border-b border-[var(--border-hairline)] pb-4">
        <Link
          to={routes.learning("home")}
          aria-label="返回首页"
          className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-card text-muted-foreground outline-none transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft aria-hidden className="size-4" />
        </Link>
        <div className="min-w-0">
          <h1 className="text-lg font-semibold tracking-[-0.015em] text-foreground sm:text-xl">
            讲义
          </h1>
          <p className="text-xs text-muted-foreground">
            按所属课程分组浏览全部已开放讲义与边学边练材料。
          </p>
        </div>
      </header>

      {lecturesQuery.isPending && <StudentListSkeleton label="正在加载讲义" />}

      {lecturesQuery.isError && (
        <StudentErrorPanel
          title="讲义加载失败"
          message={
            lecturesQuery.error instanceof Error
              ? lecturesQuery.error.message
              : "网络异常，请稍后重试"
          }
          onRetry={() => void lecturesQuery.refetch()}
        />
      )}

      {lecturesQuery.data &&
        (lecturesQuery.data.courses.length === 0 ? (
          <StudentEmptyState
            icon={<BookOpen />}
            title="还没有可看的讲义"
            description="老师把你加入课程并发布讲义后，这里会按课程分组展示。"
          />
        ) : (
          <div className="flex flex-col gap-6">
            {lecturesQuery.data.courses.map((group) => (
              <section
                key={group.courseId}
                aria-label={`课程 ${group.courseName} 的讲义`}
                className="flex flex-col gap-2.5"
              >
                <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground">
                  <School aria-hidden className="size-3.5 shrink-0" />
                  <span>{group.courseName}</span>
                </h2>
                <ul className="flex flex-col gap-2">
                  {group.lectures.map((lecture) => (
                    <li key={lecture.id}>
                      <Link
                        to={
                          lecture.kind === "lesson"
                            ? lessonHref(routes, lecture.id, group.courseId)
                            : routes.learning(
                                `lectures/${lecture.id}?courseId=${group.courseId}`,
                              )
                        }
                        aria-label={`${lecture.kind === "lesson" ? "打开讲练" : "阅读讲义"} ${lecture.title}`}
                        className="group flex min-h-13 items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-3 shadow-[var(--card-shadow)] outline-none transition-[border-color,background-color,box-shadow] hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:shadow-[var(--card-hover-shadow)] focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                          {lecture.kind === "lesson" ? <LessonBadge /> : null}
                          <span className="min-w-0 truncate text-sm font-medium text-foreground">
                            {lecture.title}
                          </span>
                        </span>
                        <span className="flex shrink-0 flex-col items-end gap-0.5 text-xs text-muted-foreground sm:flex-row sm:items-center sm:gap-2">
                          {lecture.topic && <span>{lecture.topic}</span>}
                          <span className="tabular-nums">
                            {formatRelativeTime(lecture.updatedAt)}更新
                          </span>
                        </span>
                        <ChevronRight
                          aria-hidden
                          className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                        />
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        ))}
    </PageShellContainer>
  );
}
