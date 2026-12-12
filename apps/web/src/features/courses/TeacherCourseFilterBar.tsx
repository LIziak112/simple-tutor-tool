import type { CourseSummary } from "@tutor/contract";
import { CourseSubjectFilterBar } from "@/features/courses/CourseSubjectFilterBar";
import type { SubjectColorKey } from "@/features/theme/subject-palette";

export function TeacherCourseFilterBar({
  courses,
  query,
  onQueryChange,
  subjectFilter,
  onSubjectFilterChange,
}: {
  readonly courses: readonly CourseSummary[];
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly subjectFilter: SubjectColorKey | "all";
  readonly onSubjectFilterChange: (next: SubjectColorKey | "all") => void;
}) {
  return (
    <CourseSubjectFilterBar
      courses={courses}
      query={query}
      onQueryChange={onQueryChange}
      subjectFilter={subjectFilter}
      onSubjectFilterChange={onSubjectFilterChange}
      searchPlaceholder="搜索班级课程名称或简介…"
      searchAriaLabel="搜索班级课程"
    />
  );
}
