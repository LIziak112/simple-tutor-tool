import type { CourseSummary, StudentSummary } from "@tutor/contract";
import {
  Archive,
  ArchiveRestore,
  BotMessageSquare,
  CircleCheck,
  Copy,
  GraduationCap,
  KeyRound,
  RotateCcw,
  TriangleAlert,
  UserRound,
  UserRoundPlus,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import {
  OneTimeValueDialog,
  type OneTimeValue,
} from "@/components/patterns/OneTimeValueDialog";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useTeacherCourses } from "@/features/courses/course-queries";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import {
  useResetStudentLink,
  useResetStudentPassword,
  useStudents,
  useUpdateStudent,
} from "@/features/students/student-queries";
import { copyText, UI_COPY } from "@/lib/copy";
import { formatRelativeTime } from "@/lib/time";
import {
  CreateStudentDialog,
  ManageCoursesDialog,
  StudentAiPolicyDialog,
} from "./StudentManagementDialogs";

export function studentLinkUrl(linkToken: string): string {
  return `${window.location.origin}/s/${encodeURIComponent(linkToken)}`;
}

export function StudentsPage() {
  const [includeArchived, setIncludeArchived] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [oneTime, setOneTime] = useState<OneTimeValue | null>(null);
  const [manageCoursesOf, setManageCoursesOf] = useState<StudentSummary | null>(null);
  const [manageAiPolicyOf, setManageAiPolicyOf] = useState<StudentSummary | null>(null);
  const studentsQuery = useStudents(includeArchived);
  const activeCoursesQuery = useTeacherCourses(false);
  const archivedCoursesQuery = useTeacherCourses(true);

  const coursesByStudent = useMemo(() => {
    const map = new Map<string, CourseSummary[]>();
    const all = [
      ...(activeCoursesQuery.data?.courses ?? []),
      ...(archivedCoursesQuery.data?.courses ?? []),
    ];
    for (const course of all) {
      for (const studentId of course.memberIds) {
        const list = map.get(studentId) ?? [];
        list.push(course);
        map.set(studentId, list);
      }
    }
    return map;
  }, [activeCoursesQuery.data, archivedCoursesQuery.data]);

  return (
    <PageShellContainer as="section" width="wide" className="gap-4">
      <PageHeader
        icon={GraduationCap}
        title="学生"
        description="新增学生后将专属免密链接或账号与初始密码发送给学生即可直接进入学习空间。"
        primaryAction={
          <Button
            className="min-h-10 px-4 pointer-coarse:min-h-11"
            onClick={() => setCreateOpen(true)}
          >
            <UserRoundPlus aria-hidden />
            新增学生
          </Button>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p aria-live="polite" className="text-sm text-muted-foreground tabular-nums">
          {studentsQuery.data
            ? `共 ${studentsQuery.data.students.length} 名学生 · 按最近作答倒序`
            : "…"}
        </p>
        <Button
          variant="outline"
          className="min-h-9 px-3.5 text-xs pointer-coarse:min-h-11"
          aria-pressed={includeArchived}
          onClick={() => setIncludeArchived((v) => !v)}
        >
          {includeArchived ? "只看未归档" : "显示已归档"}
        </Button>
      </div>

      {studentsQuery.isPending && <StudentsSkeleton />}

      {studentsQuery.isError && (
        <div
          role="alert"
          className="flex flex-col items-start gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-5"
        >
          <p className="flex items-center gap-2 text-sm font-medium text-destructive">
            <TriangleAlert aria-hidden className="size-4 shrink-0" />
            学生加载失败
          </p>
          <p className="text-sm text-muted-foreground">
            {studentsQuery.error instanceof Error
              ? studentsQuery.error.message
              : "网络异常，请稍后重试"}
          </p>
          <Button
            variant="outline"
            className="min-h-10 pointer-coarse:min-h-11"
            onClick={() => void studentsQuery.refetch()}
          >
            重试
          </Button>
        </div>
      )}

      {studentsQuery.data &&
        (studentsQuery.data.students.length === 0 ? (
          <StudentsEmpty onCreate={() => setCreateOpen(true)} />
        ) : (
          <ul className="space-y-2.5">
            {studentsQuery.data.students.map((student) => (
              <StudentCard
                key={student.id}
                student={student}
                courses={coursesByStudent.get(student.id) ?? []}
                onManageCourses={() => setManageCoursesOf(student)}
                onManageAiPolicy={() => setManageAiPolicyOf(student)}
                onOneTime={setOneTime}
              />
            ))}
          </ul>
        ))}

      {createOpen && (
        <CreateStudentDialog
          activeCourses={activeCoursesQuery.data?.courses ?? []}
          onClose={() => setCreateOpen(false)}
          onOneTime={setOneTime}
        />
      )}
      {oneTime && (
        <OneTimeValueDialog value={oneTime} onClose={() => setOneTime(null)} />
      )}
      {manageCoursesOf !== null && (
        <ManageCoursesDialog
          student={manageCoursesOf}
          activeCourses={activeCoursesQuery.data?.courses ?? []}
          onClose={() => setManageCoursesOf(null)}
        />
      )}
      {manageAiPolicyOf !== null && (
        <StudentAiPolicyDialog
          student={manageAiPolicyOf}
          onClose={() => setManageAiPolicyOf(null)}
        />
      )}
    </PageShellContainer>
  );
}

function StudentsSkeleton() {
  return (
    <div role="status" aria-label="正在加载学生" className="flex flex-col gap-2.5">
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className="h-32 animate-pulse rounded-xl border border-[var(--border-hairline)] bg-muted/50"
        />
      ))}
      <p className="text-sm text-muted-foreground">正在加载学生…</p>
    </div>
  );
}

function StudentsEmpty({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-6 py-14 text-center shadow-[var(--card-shadow)]">
      <UserRound aria-hidden className="size-10 text-muted-foreground" />
      <p className="text-sm font-medium">还没有学生</p>
      <p className="max-w-sm text-sm text-muted-foreground">
        新增第一位学生后，系统会生成一条专属链接，微信发给学生即可打开使用。
      </p>
      <Button variant="outline" className="min-h-11 px-4" onClick={onCreate}>
        <UserRoundPlus aria-hidden />
        新增学生
      </Button>
    </div>
  );
}

function StudentCard({
  student,
  courses,
  onManageCourses,
  onManageAiPolicy,
  onOneTime,
}: {
  student: StudentSummary;
  courses: CourseSummary[];
  onManageCourses: () => void;
  onManageAiPolicy: () => void;
  onOneTime: (value: OneTimeValue) => void;
}) {
  const routes = usePortalRoutes();
  const updateMutation = useUpdateStudent();
  const resetPasswordMutation = useResetStudentPassword();
  const resetLinkMutation = useResetStudentLink();
  const [copied, setCopied] = useState<"ok" | "fail" | null>(null);
  const [confirmResetLinkOpen, setConfirmResetLinkOpen] = useState(false);

  const busy =
    updateMutation.isPending ||
    resetPasswordMutation.isPending ||
    resetLinkMutation.isPending;

  async function handleCopyLink() {
    if (!student.linkToken) return;
    const ok = await copyText(studentLinkUrl(student.linkToken));
    setCopied(ok ? "ok" : "fail");
    window.setTimeout(() => setCopied(null), 2000);
  }

  function handleConfirmResetLink() {
    resetLinkMutation.mutate(student.id, {
      onSuccess: (data) => {
        setConfirmResetLinkOpen(false);
        onOneTime({
          title: `${student.displayName} 的新专属链接`,
          description: UI_COPY.studentLinkGuards.resetSuccessDescription,
          value: studentLinkUrl(data.linkToken),
          copyLabel: "复制新链接",
        });
      },
      onError: () => {
        setConfirmResetLinkOpen(false);
      },
    });
  }

  const updateError =
    updateMutation.error ??
    resetPasswordMutation.error ??
    resetLinkMutation.error;

  const confirmResetTitle = `${UI_COPY.studentLinkGuards.confirmResetTitlePrefix}${student.displayName}${UI_COPY.studentLinkGuards.confirmResetTitleSuffix}`;

  return (
    <li className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-3.5 text-card-foreground shadow-[var(--card-shadow)] transition-shadow hover:shadow-[var(--card-hover-shadow)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to={routes.management(`students/${student.id}`)}
            className="inline-flex min-h-9 items-center gap-2 rounded text-[15px] font-semibold text-foreground outline-offset-2 hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-primary pointer-coarse:min-h-11"
          >
            <span
              aria-hidden
              className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary"
            >
              {student.displayName.slice(0, 1)}
            </span>
            {student.displayName}
          </Link>
          <p className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            登录名：{student.loginName}
          </p>
          {student.archived && (
            <p className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
              已归档
            </p>
          )}
        </div>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
          <span>
            最近作答：
            {student.lastActivityAt
              ? formatRelativeTime(student.lastActivityAt)
              : "暂无"}
          </span>
          <span>待批 {student.pendingCount ?? 0}</span>
          <span>进行中讲练 {student.inProgressLessonCount ?? 0}</span>
          <span className="text-[11px]">{formatRelativeTime(student.createdAt)}创建</span>
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <GraduationCap aria-hidden className="size-3.5" />
          所在课程：
        </span>
        {courses.length === 0 ? (
          <span className="text-xs text-muted-foreground">未加入任何课程</span>
        ) : (
          courses.map((course) => (
            <span
              key={course.id}
              className={`rounded-md px-2 py-0.5 text-xs ${
                course.archived
                  ? "bg-muted text-muted-foreground"
                  : "bg-primary/10 font-medium text-primary"
              }`}
            >
              {course.name}
              {course.archived ? "（已归档）" : ""}
            </span>
          ))
        )}
      </div>

      {student.note && (
        <p className="rounded-lg border border-[var(--border-hairline)] bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          备注：{student.note}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <LoginMethodToggle
            label="专属链接"
            enabled={student.linkEnabled}
            disabled={busy}
            onToggle={() =>
              updateMutation.mutate({
                id: student.id,
                request: { linkEnabled: !student.linkEnabled },
              })
            }
          />
          <LoginMethodToggle
            label="密码登录"
            enabled={student.passwordEnabled}
            disabled={busy || !student.hasPassword}
            onToggle={() =>
              updateMutation.mutate({
                id: student.id,
                request: { passwordEnabled: !student.passwordEnabled },
              })
            }
          />
          {!student.hasPassword && (
            <span className="self-center text-xs text-muted-foreground">
              尚未设置密码，可先重置密码
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div
            role="group"
            aria-label={UI_COPY.studentLinkGuards.dailyActionsGroupLabel}
            className="flex flex-wrap items-center gap-1.5"
          >
            <Button
              variant="outline"
              className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
              disabled={busy || student.linkToken === null}
              title={
                student.linkToken === null
                  ? "旧链接未保存明文，请点「重置链接」生成新链接"
                  : undefined
              }
              onClick={() => void handleCopyLink()}
            >
              <Copy aria-hidden className="size-3.5" />
              {student.linkToken === null ? "需重置后复制" : "复制专属链接"}
            </Button>
            <Button
              variant="outline"
              className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
              onClick={onManageCourses}
            >
              <GraduationCap aria-hidden className="size-3.5" />
              管理课程
            </Button>
            <Button
              variant="outline"
              className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
              onClick={onManageAiPolicy}
            >
              <BotMessageSquare aria-hidden className="size-3.5" />
              AI 伴学策略
            </Button>
            <Button
              variant="ghost"
              className="min-h-9 px-2.5 text-xs pointer-coarse:min-h-11"
              disabled={busy}
              onClick={() =>
                updateMutation.mutate({
                  id: student.id,
                  request: { archived: !student.archived },
                })
              }
            >
              {student.archived ? (
                <>
                  <ArchiveRestore aria-hidden className="size-3.5" />
                  取消归档
                </>
              ) : (
                <>
                  <Archive aria-hidden className="size-3.5" />
                  归档
                </>
              )}
            </Button>
          </div>

          <div
            role="group"
            aria-label={UI_COPY.studentLinkGuards.highRiskGroupLabel}
            className="flex flex-wrap items-center gap-1.5 border-l border-[var(--border-hairline)] pl-3"
          >
            <Button
              variant="outline"
              className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
              disabled={busy}
              onClick={() =>
                resetPasswordMutation.mutate(student.id, {
                  onSuccess: (data) => {
                    onOneTime({
                      title: `${student.displayName} 的新密码`,
                      description: "新密码只显示这一次，请复制后发给学生。旧密码已立即失效。",
                      value: data.password,
                      copyLabel: "复制新密码",
                    });
                  },
                })
              }
            >
              <KeyRound aria-hidden className="size-3.5" />
              重置密码
            </Button>
            <Button
              variant="outline"
              className="min-h-9 border-destructive/35 px-3 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive pointer-coarse:min-h-11"
              disabled={busy}
              onClick={() => setConfirmResetLinkOpen(true)}
            >
              <RotateCcw aria-hidden className="size-3.5" />
              {UI_COPY.studentLinkGuards.resetLinkButton}
            </Button>
          </div>
        </div>
      </div>

      <Dialog
        open={confirmResetLinkOpen}
        onOpenChange={(nextOpen) => {
          if (!resetLinkMutation.isPending) {
            setConfirmResetLinkOpen(nextOpen);
          }
        }}
      >
        <DialogContent closeDisabled={resetLinkMutation.isPending}>
          <DialogHeader>
            <DialogTitle>{confirmResetTitle}</DialogTitle>
            <DialogDescription>
              {UI_COPY.studentLinkGuards.confirmResetWarning}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={resetLinkMutation.isPending}
              onClick={() => setConfirmResetLinkOpen(false)}
            >
              {UI_COPY.studentLinkGuards.cancelResetAction}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={resetLinkMutation.isPending}
              onClick={handleConfirmResetLink}
            >
              {UI_COPY.studentLinkGuards.confirmResetAction}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {copied && (
        <p
          aria-live="polite"
          className={`flex items-center gap-1.5 text-xs ${
            copied === "ok" ? "text-primary" : "text-destructive"
          }`}
        >
          {copied === "ok" ? (
            <>
              <CircleCheck aria-hidden className="size-3.5" />
              已复制专属链接
            </>
          ) : (
            "复制失败，请长按链接手动复制"
          )}
        </p>
      )}
      {updateError && (
        <p role="alert" className="text-xs text-destructive">
          {updateError instanceof Error
            ? updateError.message
            : "操作失败，请稍后重试"}
        </p>
      )}
    </li>
  );
}

function LoginMethodToggle({
  label,
  enabled,
  disabled,
  onToggle,
}: {
  label: string;
  enabled: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <Button
      variant={enabled ? "secondary" : "outline"}
      className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
      aria-pressed={enabled}
      disabled={disabled}
      onClick={onToggle}
    >
      {enabled ? `${label}：已开启` : `${label}：已关闭`}
    </Button>
  );
}

export default StudentsPage;
