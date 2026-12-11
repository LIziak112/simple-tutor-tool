import { BookOpen, ChevronRight, School } from "lucide-react";
import { Link } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { useStudentMe } from "@/features/auth/student-auth";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { StudentCourseMasterDetail } from "@/features/student/StudentCourseMasterDetail";
import { useStudentCourses } from "@/features/student/student-queries";
import {
  StudentEmptyState,
  StudentErrorPanel,
  StudentListSkeleton,
  StudentPageHeader,
} from "@/features/student/student-ui";

export default function StudentCoursesPage() {
  const routes = usePortalRoutes();
  const me = useStudentMe();
  const coursesQuery = useStudentCourses();
  const pinScope = `student:${me.data?.id ?? "guest"}`;

  return (
    <PageShellContainer
      as="section"
      width="wide"
      aria-label="我的课程"
      className="flex flex-col gap-5 pb-6"
    >
      <StudentPageHeader
        icon={<School />}
        title="我的课程"
        description="按学科或关键词快速定位课程，星标置顶的课程将优先显示在首页常学架。"
        actions={
          <Button
            asChild
            variant="outline"
            size="sm"
            className="min-h-10 pointer-coarse:min-h-11"
          >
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
          <StudentCourseMasterDetail
            courses={coursesQuery.data.courses}
            pinScope={pinScope}
          />
        ))}
    </PageShellContainer>
  );
}
