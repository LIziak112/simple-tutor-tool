import { Loader2, Search } from "lucide-react";
import { useState } from "react";
import { ErrorRetry } from "@/components/ErrorRetry";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { useTeacherAssignments } from "@/features/assignments/assignment-queries";
import type { useTeacherCourses } from "@/features/courses/course-queries";
import type { useStudents } from "@/features/students/student-queries";
import { errorMessageOf, filterWizardStudents } from "./export-wizard-model";
import { DAYS_OPTIONS, type DaysValue } from "./use-learning-pack-builder";

type StudentRosterItem = NonNullable<
  ReturnType<typeof useStudents>["data"]
>["students"][number];

export interface ExportWizardScopeStepProps {
  studentsQuery: ReturnType<typeof useStudents>;
  coursesQuery: ReturnType<typeof useTeacherCourses>;
  assignmentsQuery: ReturnType<typeof useTeacherAssignments>;
  studentIds: readonly string[];
  courseId: string;
  assignmentId: string;
  days: DaysValue;
  onToggleStudent: (id: string, checked: boolean) => void;
  onCourseChange: (courseId: string) => void;
  onAssignmentChange: (assignmentId: string) => void;
  onDaysChange: (days: DaysValue) => void;
}

export function ExportWizardScopeStep(props: ExportWizardScopeStepProps) {
  return (
    <section aria-label="第①步 选择范围" className="flex flex-col gap-4">
      <StudentRosterFieldset
        studentsQuery={props.studentsQuery}
        studentIds={props.studentIds}
        onToggleStudent={props.onToggleStudent}
      />

      <CourseAssignmentFilters
        coursesQuery={props.coursesQuery}
        assignmentsQuery={props.assignmentsQuery}
        courseId={props.courseId}
        assignmentId={props.assignmentId}
        onCourseChange={props.onCourseChange}
        onAssignmentChange={props.onAssignmentChange}
      />
      <p className="text-xs text-muted-foreground">
        课程 / 作业与学生多选是叠加的交叉筛选：勾选后只导出范围内的作答与
        痕迹数据；讲义与题目内容取当前资源库快照，不受筛选影响。
      </p>

      <DaysRangeFieldset days={props.days} onDaysChange={props.onDaysChange} />
    </section>
  );
}

function StudentRosterFieldset({
  studentsQuery,
  studentIds,
  onToggleStudent,
}: {
  studentsQuery: ReturnType<typeof useStudents>;
  studentIds: readonly string[];
  onToggleStudent: (id: string, checked: boolean) => void;
}) {
  const [studentSearch, setStudentSearch] = useState("");
  const students = studentsQuery.data?.students ?? [];
  const filtered = filterWizardStudents(students, studentSearch);

  return (
    <fieldset className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
      <legend className="px-1 text-xs font-semibold text-foreground">
        学生（多选，至少一名；勾选顺序即导出包里的化名编号顺序）
      </legend>
      {studentsQuery.isPending ? (
        <p className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
          <Loader2 aria-hidden className="size-4 animate-spin" />
          正在加载学生名单…
        </p>
      ) : studentsQuery.isError ? (
        <ErrorRetry
          message={errorMessageOf(
            studentsQuery.error,
            "学生名单加载失败，请稍后重试",
          )}
          onRetry={() => void studentsQuery.refetch()}
        />
      ) : (
        <>
          <div className="relative">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <label className="sr-only" htmlFor="export-student-search">
              搜索学生
            </label>
            <Input
              id="export-student-search"
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 pl-9"
              value={studentSearch}
              onChange={(e) => setStudentSearch(e.target.value)}
              placeholder="搜索姓名 / 登录名"
            />
          </div>
          {students.length === 0 ? (
            <p className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-6 text-center text-sm text-muted-foreground">
              还没有学生：请先到「学生」页添加。
            </p>
          ) : (
            <StudentChecklist
              students={filtered}
              studentIds={studentIds}
              onToggleStudent={onToggleStudent}
            />
          )}
          <p aria-live="polite" className="text-xs text-muted-foreground">
            已选 {studentIds.length} 人
            {studentIds.length > 0 && `（导出时依次编为学生A、学生B…）`}
            {studentIds.length === 0 && "（下一步需要至少一名学生）"}
          </p>
        </>
      )}
    </fieldset>
  );
}

function StudentChecklist({
  students,
  studentIds,
  onToggleStudent,
}: {
  students: readonly StudentRosterItem[];
  studentIds: readonly string[];
  onToggleStudent: (id: string, checked: boolean) => void;
}) {
  return (
    <ul
      aria-label="学生名单"
      className="flex max-h-64 flex-col divide-y divide-[var(--border-hairline)] overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/30"
    >
      {students.map((student) => {
        const order = studentIds.indexOf(student.id);
        return (
          <li key={student.id}>
            <label className="flex min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 cursor-pointer items-center gap-3 px-3 py-2 text-sm outline-none select-none hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
              <input
                type="checkbox"
                className="size-4 accent-primary"
                checked={order >= 0}
                onChange={(e) => onToggleStudent(student.id, e.target.checked)}
              />
              <span className="min-w-0 flex-1 truncate font-medium">
                {student.displayName}
              </span>
              {student.archived && (
                <span className="shrink-0 text-xs text-muted-foreground">
                  已归档
                </span>
              )}
              {order >= 0 && (
                <span className="shrink-0 rounded-md bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary tabular-nums">
                  第 {order + 1} 个
                </span>
              )}
            </label>
          </li>
        );
      })}
      {students.length === 0 && (
        <li className="px-3 py-4 text-center text-sm text-muted-foreground">
          没有符合搜索的学生。
        </li>
      )}
    </ul>
  );
}

function CourseAssignmentFilters({
  coursesQuery,
  assignmentsQuery,
  courseId,
  assignmentId,
  onCourseChange,
  onAssignmentChange,
}: {
  coursesQuery: ReturnType<typeof useTeacherCourses>;
  assignmentsQuery: ReturnType<typeof useTeacherAssignments>;
  courseId: string;
  assignmentId: string;
  onCourseChange: (courseId: string) => void;
  onAssignmentChange: (assignmentId: string) => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)] sm:flex-row sm:items-start">
      <div className="flex-1">
        <label
          htmlFor="export-course"
          className="text-xs font-medium text-muted-foreground"
        >
          按课程筛选（可选）
        </label>
        <div className="mt-1.5">
          <Select value={courseId} onValueChange={onCourseChange}>
            <SelectTrigger id="export-course" aria-label="按课程筛选（可选）">
              <SelectValue placeholder="不限课程" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="">不限课程</SelectItem>
              {coursesQuery.data?.courses.map((course) => (
                <SelectItem key={course.id} value={course.id}>
                  {course.name}（{course.memberCount} 名成员）
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <div className="flex-1">
        <label
          htmlFor="export-assignment"
          className="text-xs font-medium text-muted-foreground"
        >
          按作业筛选（可选，含已删除作业的历史作答）
        </label>
        <div className="mt-1.5">
          <Select value={assignmentId} onValueChange={onAssignmentChange}>
            <SelectTrigger
              id="export-assignment"
              aria-label="按作业筛选（可选，含已删除作业的历史作答）"
            >
              <SelectValue placeholder="不限作业" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="">不限作业</SelectItem>
              {assignmentsQuery.data?.assignments.map((assignment) => (
                <SelectItem key={assignment.id} value={assignment.id}>
                  {assignment.title}
                  {assignment.deleted ? "（已删除）" : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
    </div>
  );
}

function DaysRangeFieldset({
  days,
  onDaysChange,
}: {
  days: DaysValue;
  onDaysChange: (days: DaysValue) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
      <legend className="px-1 text-xs font-semibold text-foreground">
        时间范围（按提交时间，默认最近 30 天）
      </legend>
      <div className="flex flex-wrap gap-2">
        {DAYS_OPTIONS.map((option) => (
          <label
            key={option.value}
            className={`flex h-9 max-md:min-h-11 pointer-coarse:min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 text-xs font-medium outline-none select-none transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
              days === option.value
                ? "border-primary bg-accent text-accent-foreground"
                : "border-[var(--border-control)] bg-background hover:bg-muted/50"
            }`}
          >
            <input
              type="radio"
              name="export-days"
              className="size-3.5 accent-[var(--color-primary)]"
              checked={days === option.value}
              onChange={() => onDaysChange(option.value)}
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
