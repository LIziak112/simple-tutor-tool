import { BookOpen, ChevronRight, School } from "lucide-react";
import { Link } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { useStudentCourses } from "@/features/student/student-queries";
import {
  StudentCourseCard,
  StudentEmptyState,
  StudentErrorPanel,
  StudentListSkeleton,
  StudentPageHeader,
} from "@/features/student/student-ui";

export default function StudentCoursesPage() {
  const routes = usePortalRoutes();
  const coursesQuery = useStudentCourses();

  return (
    <PageShellContainer
      as="section"
      width="standard"
      aria-label="我的课程"
      className="mx-auto flex max-w-[840px] flex-col gap-6 pb-8"
    >
      <StudentPageHeader
        compact
        icon={<School />}
        title="我的课程"
        description="点进课程查看章节讲义与配套练习。"
        actions={
          <Button asChild variant="outline" size="sm" className="min-h-9">
            <Link to={routes.learning("lectures")}>
              <BookOpen aria-hidden className="size-3.5 shrink-0" />
              按讲义浏览
              <ChevronRight aria-hidden className="size-3.5 shrink-0" />
            </Link>
          </Button>
        }
      />

      {coursesQuery.isPending && <StudentListSkeleton label="正在加载课程" />}

      {coursesQuery.isError && (
        <StudentErrorPanel
          title="课程加载失败"
          message={
            coursesQuery.error instanceof Error
              ? coursesQuery.error.message
              : "网络异常，请稍后重试"
          }
          onRetry={() => void coursesQuery.refetch()}
        />
      )}

      {coursesQuery.data &&
        (coursesQuery.data.courses.length === 0 ? (
          <StudentEmptyState
            icon={<School />}
            title="还没有加入课程"
            description="请联系老师把你加入课程，课程里的讲义和练习会出现在这里。"
          />
        ) : (
          <ul className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            {coursesQuery.data.courses.map((course) => (
              <StudentCourseCard key={course.id} course={course} />
            ))}
          </ul>
        ))}
    </PageShellContainer>
  );
}
