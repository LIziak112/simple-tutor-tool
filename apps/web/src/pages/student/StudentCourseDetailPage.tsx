import type { StudentCourseItem } from "@tutor/contract";
import { ArrowLeft, BookOpen, CircleCheck, LoaderCircle } from "lucide-react";
import { Link, useParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { formatResultCounts } from "@/features/question-display/attempt-time-label";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { StudentCourseAttachments } from "@/features/student/StudentCourseAttachments";
import { StudentCourseCatalog } from "@/features/student/StudentCourseCatalog";
import { PracticeAccessDeniedCard } from "@/features/student/StudentPracticeLandingShell";
import { useStudentCourse } from "@/features/student/student-queries";
import {
  StudentEmptyState,
  StudentErrorPanel,
  StudentListSkeleton,
  StudentSectionLink,
} from "@/features/student/student-ui";
import { ApiError } from "@/lib/api-response";

function UnitStatusBadge({ item }: { item: StudentCourseItem }) {
  const attempt = item.attempt;
  if (attempt === null || attempt.count === 0) {
    return (
      <span className="w-fit max-w-full rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2 py-0.5 text-xs font-medium text-muted-foreground">
        未做
      </span>
    );
  }
  if (attempt.pendingCount > 0) {
    return (
      <span className="w-fit max-w-full rounded-md bg-[var(--status-warning-bg)] px-2 py-0.5 text-xs font-medium text-[var(--status-warning-fg)]">
        有待批
      </span>
    );
  }
  if (attempt.hasDraft) {
    return (
      <span className="inline-flex w-fit max-w-full items-center gap-1 rounded-md bg-[var(--status-info-bg)] px-2 py-0.5 text-xs font-medium text-[var(--status-info-fg)]">
        <LoaderCircle aria-hidden className="size-3.5" />
        进行中
      </span>
    );
  }
  return (
    <span className="inline-flex w-fit max-w-full items-center gap-1 rounded-md bg-[var(--status-success-bg)] px-2 py-0.5 text-xs font-medium text-[var(--status-success-fg)]">
      <CircleCheck aria-hidden className="size-3.5" />
      已完成（最近 {formatResultCounts(attempt.latestResultCounts)} · 共{" "}
      {attempt.count} 次）
    </span>
  );
}

export default function StudentCourseDetailPage() {
  const routes = usePortalRoutes();
  const { id = "" } = useParams<{ id: string }>();
  const courseQuery = useStudentCourse(id);

  const accessDenied =
    courseQuery.error instanceof ApiError &&
    courseQuery.error.code === "COURSE_ACCESS_DENIED";

  return (
    <PageShellContainer
      as="section"
      width="standard"
      aria-label="课程目录"
      className="flex flex-col gap-5 pb-6"
    >
      <header className="flex items-start gap-3 border-b border-[var(--border-hairline)] pb-4">
        <Link
          to={routes.learning("courses")}
          aria-label="返回我的课程"
          className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-card text-muted-foreground outline-none transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft aria-hidden className="size-4" />
        </Link>
        <div className="min-w-0">
          <h1 className="break-words text-lg font-semibold tracking-[-0.015em] text-foreground sm:text-xl">
            {courseQuery.data?.name ?? "课程"}
          </h1>
          {courseQuery.data?.description ? (
            <p className="mt-1 break-words text-xs leading-relaxed text-muted-foreground sm:text-sm">
              {courseQuery.data.description}
            </p>
          ) : null}
        </div>
      </header>

      {courseQuery.isPending && (
        <StudentListSkeleton label="正在加载课程目录" />
      )}

      {courseQuery.isError &&
        (accessDenied ? (
          <PracticeAccessDeniedCard
            title="暂时看不到这门课"
            description="你可能已被移出这门课，或课程已结束归档。有疑问请联系老师。"
            backTo={routes.learning("courses")}
            backLabel="返回我的课程"
          />
        ) : (
          <StudentErrorPanel
            title="课程目录加载失败"
            message={
              courseQuery.error instanceof Error
                ? courseQuery.error.message
                : "网络异常，请稍后重试"
            }
            onRetry={() => void courseQuery.refetch()}
          />
        ))}

      {courseQuery.data && (
        <StudentCourseAttachments courseId={courseQuery.data.id} />
      )}

      {courseQuery.data &&
        (courseQuery.data.items.length === 0 ? (
          <StudentEmptyState
            icon={<BookOpen />}
            title="老师还没有发布内容"
            description="课程内容发布后会自动出现在这里。"
            action={
              <StudentSectionLink to={routes.learning("courses")}>
                返回我的课程
              </StudentSectionLink>
            }
          />
        ) : (
          <StudentCourseCatalog
            key={courseQuery.data.id}
            course={courseQuery.data}
            renderStatus={(item) => <UnitStatusBadge item={item} />}
          />
        ))}
    </PageShellContainer>
  );
}
