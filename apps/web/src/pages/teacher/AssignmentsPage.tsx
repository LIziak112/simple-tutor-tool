import type { TeacherAssignment } from "@tutor/contract";
import {
  CalendarClock,
  ClipboardList,
  ClipboardPen,
  Lock,
  Pencil,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { AssignmentComposeWizard } from "@/features/assignments/AssignmentComposeWizard";
import { AssignmentEditDialog } from "@/features/assignments/AssignmentEditDialog";
import { AssignmentSealAction } from "@/features/assignments/AssignmentSealAction";
import {
  useDeleteAssignment,
  useTeacherAssignments,
} from "@/features/assignments/assignment-queries";
import { DeleteConfirmDialog } from "@/features/content/DeleteConfirmDialog";
import { useTeacherCourses } from "@/features/courses/course-queries";
import { formatDueTime, formatRelativeTime } from "@/lib/time";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type CourseFilter = "all" | "none" | string;

export function AssignmentsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [courseFilter, setCourseFilter] = useState<CourseFilter>("all");
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeCourseId, setComposeCourseId] = useState<string | null>(null);
  const [editing, setEditing] = useState<TeacherAssignment | null>(null);
  const [deleting, setDeleting] = useState<TeacherAssignment | null>(null);

  const coursesQuery = useTeacherCourses(false);
  const assignmentsQuery = useTeacherAssignments(
    courseFilter === "all" ? undefined : courseFilter,
    includeDeleted,
  );

  const entryConsumed = useRef(false);
  useEffect(() => {
    if (entryConsumed.current) return;
    entryConsumed.current = true;
    if (searchParams.toString().length === 0) return;
    const courseId = searchParams.get("courseId") ?? "";
    if (searchParams.get("compose") === "1" && UUID_PATTERN.test(courseId)) {
      setComposeCourseId(courseId);
      setComposeOpen(true);
    }
    void setSearchParams({}, { replace: true });
  }, [searchParams, setSearchParams]);

  function openCompose(courseId: string | null): void {
    setComposeCourseId(courseId);
    setComposeOpen(true);
  }

  return (
    <PageShellContainer as="section" width="wide" className="gap-4">
      <PageHeader
        icon={ClipboardList}
        title="作业"
        description="按练习单元布置给班级或指定学生，实时跟踪提交与批改进度并管理指派名单。"
        primaryAction={
          <Button
            className="min-h-10 px-4 pointer-coarse:min-h-11"
            onClick={() => openCompose(null)}
          >
            <ClipboardPen aria-hidden />
            布置作业
          </Button>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-card px-3.5 py-2.5 shadow-[var(--card-shadow)]">
        <div className="flex flex-wrap items-center gap-2.5">
          <label
            htmlFor="assignment-course-filter"
            className="text-xs font-medium text-muted-foreground"
          >
            课程筛选
          </label>
          <Select value={courseFilter} onValueChange={setCourseFilter}>
            <SelectTrigger
              id="assignment-course-filter"
              aria-label="课程筛选"
              className="min-h-9 min-w-44 text-xs pointer-coarse:min-h-11"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部课程</SelectItem>
              <SelectItem value="none">无课程</SelectItem>
              {coursesQuery.data?.courses.map((course) => (
                <SelectItem key={course.id} value={course.id}>
                  {course.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p
            aria-live="polite"
            className="text-xs text-muted-foreground tabular-nums"
          >
            {assignmentsQuery.data
              ? `共 ${assignmentsQuery.data.assignments.length} 份作业`
              : "…"}
          </p>
        </div>

        <Button
          variant="outline"
          className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
          aria-pressed={includeDeleted}
          onClick={() => setIncludeDeleted((v) => !v)}
        >
          {includeDeleted ? "只看未删除" : "显示已删除"}
        </Button>
      </div>

      {assignmentsQuery.isPending && <AssignmentsSkeleton />}

      {assignmentsQuery.isError && (
        <div
          role="alert"
          className="flex flex-col items-start gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-5"
        >
          <p className="flex items-center gap-2 text-sm font-medium text-destructive">
            <TriangleAlert aria-hidden className="size-4 shrink-0" />
            作业加载失败
          </p>
          <p className="text-sm text-muted-foreground">
            {assignmentsQuery.error instanceof Error
              ? assignmentsQuery.error.message
              : "网络异常，请稍后重试"}
          </p>
          <Button
            variant="outline"
            className="min-h-10 pointer-coarse:min-h-11"
            onClick={() => void assignmentsQuery.refetch()}
          >
            重试
          </Button>
        </div>
      )}

      {assignmentsQuery.data &&
        (assignmentsQuery.data.assignments.length === 0 ? (
          <AssignmentsEmpty
            filtered={courseFilter !== "all"}
            onCreate={() => openCompose(null)}
          />
        ) : (
          <ul className="space-y-2.5">
            {assignmentsQuery.data.assignments.map((assignment) => (
              <AssignmentCard
                key={assignment.id}
                assignment={assignment}
                onEdit={() => setEditing(assignment)}
                onDelete={() => setDeleting(assignment)}
              />
            ))}
          </ul>
        ))}

      {composeOpen && (
        <AssignmentComposeWizard
          initialCourseId={composeCourseId}
          onClose={() => {
            setComposeOpen(false);
            setComposeCourseId(null);
          }}
        />
      )}
      {editing && (
        <AssignmentEditDialog
          assignment={editing}
          onClose={() => setEditing(null)}
        />
      )}
      {deleting && (
        <DeleteAssignmentDialog
          assignment={deleting}
          onClose={() => setDeleting(null)}
        />
      )}
    </PageShellContainer>
  );
}

export default AssignmentsPage;

function AssignmentsSkeleton() {
  return (
    <div
      role="status"
      aria-label="正在加载作业"
      className="flex flex-col gap-2.5"
    >
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className="h-28 animate-pulse rounded-xl border border-[var(--border-hairline)] bg-muted/50"
        />
      ))}
      <p className="text-sm text-muted-foreground">正在加载作业…</p>
    </div>
  );
}

function AssignmentsEmpty({
  filtered,
  onCreate,
}: {
  filtered: boolean;
  onCreate: () => void;
}) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-6 py-14 text-center shadow-[var(--card-shadow)]">
      <ClipboardList aria-hidden className="size-10 text-muted-foreground" />
      {filtered ? (
        <>
          <p className="text-sm font-medium">当前筛选下没有作业</p>
          <p className="max-w-sm text-sm text-muted-foreground">
            换一个课程筛选（或选「全部课程」）再看看。
          </p>
        </>
      ) : (
        <>
          <p className="text-sm font-medium">还没有作业</p>
          <p className="max-w-sm text-sm text-muted-foreground">
            布置第一份作业前，请确认已在「资源库」导入带题目的练习、在「学生」页添加学生；作业可包含多个练习单元。
          </p>
        </>
      )}
      <Button variant="outline" className="min-h-11 px-4" onClick={onCreate}>
        <ClipboardPen aria-hidden />
        布置作业
      </Button>
    </div>
  );
}

function AssignmentCard({
  assignment,
  onEdit,
  onDelete,
}: {
  assignment: TeacherAssignment;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const deleted = assignment.deleted;
  return (
    <li className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-3.5 text-card-foreground shadow-[var(--card-shadow)] transition-shadow hover:shadow-[var(--card-hover-shadow)]">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-[15px] font-semibold text-foreground">
              {assignment.title}
            </p>
            {assignment.courseName !== null && (
              <span className="rounded-md bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                课程：{assignment.courseName}
              </span>
            )}
            {assignment.deleted && (
              <span className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                已删除
              </span>
            )}
            {assignment.locked && (
              <span className="flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                <Lock aria-hidden className="size-3" />
                内容已锁定
              </span>
            )}
            {assignment.containsDeletedUnit && (
              <span className="rounded-md bg-amber-100 px-2 py-0.5 text-xs text-amber-700 dark:bg-amber-500/20 dark:text-amber-300">
                含已删除单元
              </span>
            )}
          </div>

          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span className="font-medium text-foreground">
              共 {assignment.totalQuestionCount} 题
            </span>
            <span aria-hidden>·</span>
            {assignment.units.length > 0 ? (
              assignment.units.map((unit) => (
                <span
                  key={unit.unitId}
                  className={`rounded bg-muted/70 px-1.5 py-0.5 ${unit.deleted ? "line-through opacity-70" : ""}`}
                >
                  {unit.title}（{unit.questionCount} 题）
                </span>
              ))
            ) : (
              <span>（无单元）</span>
            )}
          </p>
        </div>

        {!deleted && (
          <div className="flex flex-wrap items-center gap-1.5">
            <AssignmentSealAction assignment={assignment} />
            <Button
              variant="outline"
              className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
              onClick={onEdit}
            >
              <Pencil aria-hidden className="size-3.5" />
              编辑
            </Button>
            <Button
              variant="ghost"
              className="min-h-9 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive pointer-coarse:min-h-11"
              onClick={onDelete}
            >
              <Trash2 aria-hidden className="size-3.5" />
              删除
            </Button>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-t border-[var(--border-hairline)] pt-2 text-xs text-muted-foreground tabular-nums">
        <span>
          名单 {assignment.studentCount} 人：未开始{" "}
          {assignment.rosterStats.notStarted} · 进行中{" "}
          {assignment.rosterStats.inProgress} · 已交{" "}
          {assignment.rosterStats.submitted} · 已批{" "}
          {assignment.rosterStats.graded}
        </span>

        <span className="flex items-center gap-3">
          <span className="flex items-center gap-1">
            <CalendarClock aria-hidden className="size-3.5 shrink-0" />
            {assignment.dueAt
              ? `截止：${formatDueTime(assignment.dueAt)}`
              : "不限截止时间"}
          </span>
          <span className="text-[11px]">
            {formatRelativeTime(assignment.createdAt)}布置
          </span>
        </span>
      </div>
    </li>
  );
}

function DeleteAssignmentDialog({
  assignment,
  onClose,
}: {
  assignment: TeacherAssignment;
  onClose: () => void;
}) {
  const deleteMutation = useDeleteAssignment();
  return (
    <DeleteConfirmDialog
      title="删除作业"
      targetName={assignment.title}
      description="删除后学生端立即不可见，作答记录会保留（不影响历史统计）。此操作不可恢复。"
      pending={deleteMutation.isPending}
      onConfirm={() =>
        deleteMutation.mutate(assignment.id, { onSuccess: onClose })
      }
      onCancel={onClose}
    />
  );
}
