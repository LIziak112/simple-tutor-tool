import type { CourseSummary, StudentSummary } from "@tutor/contract";
import { Loader2, Plus } from "lucide-react";
import { type FormEvent, useState } from "react";
import type { OneTimeValue } from "@/components/patterns/OneTimeValueDialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  useAddStudentToCourses,
  useSyncStudentCourses,
} from "@/features/courses/course-queries";
import { AiPolicyOverrideField } from "@/features/student-ai/AiPolicyOverrideField";
import { useCreateStudent } from "@/features/students/student-queries";
import { ApiError } from "@/lib/api-response";

export interface CreateStudentDialogProps {
  readonly activeCourses: CourseSummary[];
  readonly onClose: () => void;
  readonly onOneTime: (value: OneTimeValue) => void;
}

export function CreateStudentDialog({
  activeCourses,
  onClose,
  onOneTime,
}: CreateStudentDialogProps) {
  const [displayName, setDisplayName] = useState("");
  const [loginName, setLoginName] = useState("");
  const [loginNameTouched, setLoginNameTouched] = useState(false);
  const [password, setPassword] = useState("");
  const [note, setNote] = useState("");
  const [courseIds, setCourseIds] = useState<Set<string>>(new Set());
  const createMutation = useCreateStudent();
  const addToCoursesMutation = useAddStudentToCourses();

  const effectiveLoginName = loginNameTouched ? loginName : displayName;

  function toggleCourse(id: string) {
    setCourseIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    createMutation.mutate(
      {
        displayName: displayName.trim(),
        loginName: effectiveLoginName.trim(),
        ...(password.length > 0 ? { password } : {}),
        ...(note.trim().length > 0 ? { note: note.trim() } : {}),
      },
      {
        onSuccess: (data) => {
          if (data.initialPassword) {
            onOneTime({
              title: `${data.student.displayName} 的初始密码`,
              description:
                "初始密码只显示这一次，请复制后发给学生（也可让学生用专属链接直接登录）。",
              value: data.initialPassword,
              copyLabel: "复制初始密码",
            });
          }
          if (courseIds.size > 0) {
            addToCoursesMutation.mutate({
              studentId: data.student.id,
              courseIds: [...courseIds],
            });
          }
          onClose();
        },
      },
    );
  }

  const errorMessage = createMutation.isError
    ? createMutation.error instanceof ApiError &&
      createMutation.error.code === "LOGIN_NAME_TAKEN"
      ? "登录名已被使用，请换一个（如「张三2」）"
      : createMutation.error instanceof Error
        ? createMutation.error.message
        : "创建失败，请稍后重试"
    : null;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>新增学生</DialogTitle>
          <DialogDescription>
            创建后自动生成专属链接；密码可留空，系统会生成随机初始密码。
          </DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-3" onSubmit={handleSubmit}>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="student-display-name" className="text-sm">
              姓名
            </label>
            <Input
              id="student-display-name"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="如：张三"
              required
              maxLength={32}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="student-login-name" className="text-sm">
              登录名（默认同姓名，需全局唯一）
            </label>
            <Input
              id="student-login-name"
              value={effectiveLoginName}
              onChange={(e) => {
                setLoginNameTouched(true);
                setLoginName(e.target.value);
              }}
              placeholder="如：张三 或 张三2"
              required
              maxLength={32}
              aria-invalid={errorMessage != null}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="student-password" className="text-sm">
              初始密码（可选）
            </label>
            <Input
              id="student-password"
              type="text"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="留空自动生成（8 位，创建后显示一次）"
              autoComplete="off"
              minLength={password.length > 0 ? 6 : undefined}
              maxLength={128}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="student-note" className="text-sm">
              备注（可选）
            </label>
            <Input
              id="student-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="如：初二，周三晚课"
              maxLength={200}
            />
          </div>
          {activeCourses.length > 0 && (
            <fieldset className="flex flex-col gap-1.5">
              <legend className="text-sm">加入课程（可选，多选）</legend>
              <div className="flex flex-wrap gap-2">
                {activeCourses.map((course) => (
                  <label
                    key={course.id}
                    className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm transition-colors ${
                      courseIds.has(course.id)
                        ? "border-primary/50 bg-primary/5"
                        : "border-border hover:bg-muted/50"
                    }`}
                  >
                    <input
                      type="checkbox"
                      className="size-5 accent-[var(--color-primary)]"
                      checked={courseIds.has(course.id)}
                      onChange={() => toggleCourse(course.id)}
                    />
                    {course.name}
                    <span className="text-xs text-muted-foreground">
                      {course.memberCount} 人
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {addToCoursesMutation.isError && (
            <p role="alert" className="text-sm text-destructive">
              学生已创建，但加入课程失败：
              {addToCoursesMutation.error instanceof Error
                ? addToCoursesMutation.error.message
                : "请稍后在「管理课程」中重试"}
            </p>
          )}
          {errorMessage && (
            <p role="alert" className="text-sm text-destructive">
              {errorMessage}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={onClose}
              disabled={createMutation.isPending}
            >
              取消
            </Button>
            <Button
              type="submit"
              className="min-h-11 px-4"
              disabled={createMutation.isPending}
            >
              {createMutation.isPending ? (
                <>
                  <Loader2 aria-hidden className="animate-spin" />
                  正在创建…
                </>
              ) : (
                <>
                  <Plus aria-hidden />
                  创建
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface ManageCoursesDialogProps {
  readonly student: StudentSummary;
  readonly activeCourses: CourseSummary[];
  readonly onClose: () => void;
}

export function ManageCoursesDialog({
  student,
  activeCourses,
  onClose,
}: ManageCoursesDialogProps) {
  const [checked, setChecked] = useState<Set<string>>(
    new Set(
      activeCourses
        .filter((course) => course.memberIds.includes(student.id))
        .map((course) => course.id),
    ),
  );
  const syncMutation = useSyncStudentCourses();

  function toggle(id: string) {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleSave() {
    const addCourseIds: string[] = [];
    const removeCourseIds: string[] = [];
    for (const course of activeCourses) {
      const isMember = course.memberIds.includes(student.id);
      const shouldBe = checked.has(course.id);
      if (!isMember && shouldBe) addCourseIds.push(course.id);
      if (isMember && !shouldBe) removeCourseIds.push(course.id);
    }
    if (addCourseIds.length === 0 && removeCourseIds.length === 0) {
      onClose();
      return;
    }
    syncMutation.mutate(
      { studentId: student.id, addCourseIds, removeCourseIds },
      { onSuccess: onClose },
    );
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>管理「{student.displayName}」的课程</DialogTitle>
          <DialogDescription>
            勾选 = 加入课程（学生立即看到课程内可见内容）；取消勾选 = 移出（立即看不到，已交卷记录保留、数据不删）。已归档课程不在此列。
          </DialogDescription>
        </DialogHeader>

        {activeCourses.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-8 text-center text-sm text-muted-foreground">
            还没有未归档的课程。先到「课程」页新建。
          </p>
        ) : (
          <ul className="flex max-h-72 flex-col gap-2 overflow-y-auto">
            {activeCourses.map((course) => (
              <li key={course.id}>
                <label
                  className={`flex min-h-14 cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-sm transition-colors ${
                    checked.has(course.id)
                      ? "border-primary/50 bg-primary/5"
                      : "border-border hover:bg-muted/50"
                  }`}
                >
                  <input
                    type="checkbox"
                    className="size-5 shrink-0 accent-[var(--color-primary)]"
                    checked={checked.has(course.id)}
                    onChange={() => toggle(course.id)}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">
                      {course.name}
                    </span>
                    <span className="block text-xs text-muted-foreground tabular-nums">
                      {course.memberCount} 名成员 · 目录 {course.itemCount} 条
                    </span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}

        {syncMutation.isError && (
          <p role="alert" className="text-sm text-destructive">
            {syncMutation.error instanceof Error
              ? syncMutation.error.message
              : "保存失败，请稍后重试"}
          </p>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={onClose}
            disabled={syncMutation.isPending}
          >
            取消
          </Button>
          <Button
            busy={syncMutation.isPending}
            type="button"
            className="min-h-11 px-4"
            disabled={syncMutation.isPending}
            onClick={handleSave}
          >
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function StudentAiPolicyDialog({
  student,
  onClose,
}: {
  readonly student: StudentSummary;
  readonly onClose: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>「{student.displayName}」的 AI 伴学策略</DialogTitle>
          <DialogDescription>
            可继承教师默认，或为该学生单独指定模式；保存后立即生效。
          </DialogDescription>
        </DialogHeader>
        <AiPolicyOverrideField subject={{ type: "student", id: student.id }} />
        <DialogFooter>
          <Button variant="outline" className="min-h-11" onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
