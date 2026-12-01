import type {
  AssignmentDetailData,
  AssignmentStatus,
  TeacherAssignment,
} from "@tutor/contract";
import {
  Dumbbell,
  Loader2,
  Lock,
  LogOut,
  Pencil,
  UserRoundPlus,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { learningStatusClass } from "@/components/learning-status";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { AiPolicyOverrideField } from "@/features/student-ai/AiPolicyOverrideField";
import { useStudents } from "@/features/students/student-queries";
import { ApiError } from "@/lib/api-response";
import { localInputToUtcIso, utcIsoToLocalInput } from "@/lib/time";
import { useAssignmentDetail, useUpdateAssignment } from "./assignment-queries";
import { DiscardConfirmDialog } from "./DiscardConfirmDialog";

const ROSTER_STATUS_LABELS: Record<AssignmentStatus, string> = {
  not_started: "未开始",
  in_progress: "进行中",
  submitted: "已交卷",
  graded: "已批改",
};

const ROSTER_STATUS_BADGE_CLASS = learningStatusClass;

interface ConfirmStudent {
  studentId: string;
  displayName: string;
}

export function AssignmentEditDialog({
  assignment,
  onClose,
}: {
  assignment: TeacherAssignment;
  onClose: () => void;
}) {
  const routes = usePortalRoutes();
  const detailQuery = useAssignmentDetail(assignment.id);
  const studentsQuery = useStudents(false);
  const updateMutation = useUpdateAssignment();

  const [title, setTitle] = useState(assignment.title);
  const [dueLocal, setDueLocal] = useState(
    assignment.dueAt !== null ? utcIsoToLocalInput(assignment.dueAt) : "",
  );
  const initialChoice =
    assignment.answerRelease === "after_due"
      ? "after_due"
      : (assignment.allowPerQuestionFeedback ?? false)
        ? "student_choice"
        : "after_submit";
  const [feedbackChoice, setFeedbackChoice] = useState<
    "student_choice" | "after_submit" | "after_due"
  >(initialChoice);
  const initialAllowRedo = assignment.allowRedo ?? true;
  const [allowRedo, setAllowRedo] = useState(initialAllowRedo);
  const [selectedRemove, setSelectedRemove] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [pendingRemoveIds, setPendingRemoveIds] = useState<string[] | null>(
    null,
  );
  const [confirmStudents, setConfirmStudents] = useState<
    ConfirmStudent[] | null
  >(null);
  const [addMode, setAddMode] = useState<"course" | "any" | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [aiPolicyDirty, setAiPolicyDirty] = useState(false);

  const detail = detailQuery.data;

  const metaDirty =
    title !== assignment.title ||
    dueLocal !==
      (assignment.dueAt !== null ? utcIsoToLocalInput(assignment.dueAt) : "") ||
    feedbackChoice !== initialChoice ||
    allowRedo !== initialAllowRedo;

  const releaseBlocked =
    feedbackChoice === "after_due" && dueLocal.length === 0;

  function requestClose(): void {
    if (updateMutation.isPending) return;
    if (metaDirty || aiPolicyDirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }

  function buildMetaRequest() {
    const trimmed = title.trim();
    const nextDue =
      dueLocal.length > 0
        ? localInputToUtcIso(dueLocal)
        : assignment.dueAt !== null
          ? null
          : undefined;
    return {
      ...(trimmed.length > 0 && trimmed !== assignment.title
        ? { title: trimmed }
        : {}),
      ...(nextDue !== undefined && nextDue !== assignment.dueAt
        ? { dueAt: nextDue }
        : {}),
      ...(feedbackChoice !== initialChoice
        ? {
            answerRelease:
              feedbackChoice === "after_due"
                ? ("after_due" as const)
                : ("on_submit" as const),
            allowPerQuestionFeedback: feedbackChoice === "student_choice",
          }
        : {}),
      ...(allowRedo !== initialAllowRedo ? { allowRedo } : {}),
    };
  }

  function handleMetaSubmit(event: React.FormEvent): void {
    event.preventDefault();
    if (releaseBlocked) return;
    updateMutation.mutate(
      { id: assignment.id, request: buildMetaRequest() },
      { onSuccess: onClose },
    );
  }

  function removeStudents(studentIds: string[]): void {
    if (studentIds.length === 0) return;
    setPendingRemoveIds(studentIds);
    updateMutation.mutate(
      { id: assignment.id, request: { removeStudentIds: studentIds } },
      {
        onSuccess: () => {
          setPendingRemoveIds(null);
          setSelectedRemove(new Set());
        },
        onError: (error) => {
          if (
            error instanceof ApiError &&
            error.code === "CONFIRM_REQUIRED" &&
            Array.isArray(error.extra?._students)
          ) {
            setConfirmStudents(error.extra._students as ConfirmStudent[]);
          } else {
            setPendingRemoveIds(null);
          }
        },
      },
    );
  }

  function confirmRemoveStarted(): void {
    const ids = pendingRemoveIds ?? [];
    setConfirmStudents(null);
    updateMutation.mutate(
      {
        id: assignment.id,
        request: { removeStudentIds: ids, confirmStarted: true },
      },
      {
        onSuccess: () => {
          setPendingRemoveIds(null);
          setSelectedRemove(new Set());
        },
      },
    );
  }

  function addStudents(studentIds: string[]): void {
    if (studentIds.length === 0) return;
    updateMutation.mutate({
      id: assignment.id,
      request: { addStudentIds: studentIds },
    });
  }

  function toggleRemoveSelect(id: string, checked: boolean): void {
    setSelectedRemove((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }

  const mutationError =
    updateMutation.isError && updateMutation.error instanceof ApiError
      ? updateMutation.error.message
      : updateMutation.isError
        ? "操作失败，请稍后重试"
        : null;

  const busy = updateMutation.isPending;

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : requestClose())}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader className="border-b border-[var(--border-hairline)] pb-3">
          <DialogTitle>编辑作业</DialogTitle>
          <DialogDescription>
            可修改标题、截止时间与指派名单（增删学生即时生效）
            {assignment.courseName !== null
              ? `；所属课程：${assignment.courseName}`
              : ""}
            。
          </DialogDescription>
        </DialogHeader>

        {detailQuery.isPending || detail === undefined ? (
          <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Loader2 aria-hidden className="size-4 animate-spin" />
            正在加载作业详情…
          </p>
        ) : detailQuery.isError ? (
          <div role="alert" className="flex flex-col gap-2 py-4">
            <p className="text-sm font-medium text-destructive">详情加载失败</p>
            <p className="text-sm text-muted-foreground">
              {detailQuery.error instanceof Error
                ? detailQuery.error.message
                : "网络异常，请稍后重试"}
            </p>
            <Button
              variant="outline"
              className="min-h-11 w-fit"
              onClick={() => void detailQuery.refetch()}
            >
              重试
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <section className="flex flex-col gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-3.5">
              <p className="flex items-center gap-2 text-sm font-medium tabular-nums">
                <Dumbbell aria-hidden className="size-4 text-primary" />
                作业内容（{detail.units.length} 个单元 · 共{" "}
                {detail.totalQuestionCount} 题）
              </p>
              {detail.locked && (
                <p className="flex items-center gap-1.5 rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground tabular-nums">
                  <Lock aria-hidden className="size-3.5 shrink-0" />
                  已有 {detail.startedCount} 名学生开始作答，内容已锁定；标题、截止时间与名单仍可修改。
                </p>
              )}
              <ol className="flex flex-col gap-0.5 tabular-nums">
                {detail.units.map((unit, index) => (
                  <li
                    key={unit.unitId}
                    className={`text-xs text-muted-foreground ${
                      unit.deleted ? "line-through opacity-70" : ""
                    }`}
                  >
                    {index + 1}. {unit.title}（{unit.questionCount} 题）
                    {unit.deleted && "（已删除）"}
                  </li>
                ))}
              </ol>
              {!detail.locked && (
                <p className="text-xs text-muted-foreground">
                  单元内容在布置时确定；如需调整内容，请另布置一份作业。
                </p>
              )}
            </section>

            <form className="flex flex-col gap-3" onSubmit={handleMetaSubmit}>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="edit-title" className="text-sm font-medium">
                    作业标题
                  </label>
                  <Input
                    id="edit-title"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    maxLength={100}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="edit-due" className="text-sm font-medium">
                    截止时间（清空并保存 = 取消截止）
                  </label>
                  <Input
                    id="edit-due"
                    type="datetime-local"
                    value={dueLocal}
                    onChange={(e) => setDueLocal(e.target.value)}
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="edit-release" className="text-sm font-medium">
                    答案公布时机
                  </label>
                  <Select
                    value={feedbackChoice}
                    onValueChange={(val) =>
                      setFeedbackChoice(
                        val as "student_choice" | "after_submit" | "after_due",
                      )
                    }
                  >
                    <SelectTrigger
                      id="edit-release"
                      aria-label="答案公布时机"
                      className="min-h-10 w-full pointer-coarse:min-h-11"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="student_choice">由学生选择</SelectItem>
                      <SelectItem value="after_submit">交卷后公布</SelectItem>
                      <SelectItem value="after_due">
                        截止后公布（须保留截止时间）
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  {releaseBlocked && (
                    <p role="alert" className="text-xs text-destructive">
                      「截止后公布」需要截止时间：请先填写截止时间，或改回其他公布方式。
                    </p>
                  )}
                </div>

                <div className="flex flex-col gap-1.5">
                  <label htmlFor="edit-redo" className="text-sm font-medium">
                    学生重做
                  </label>
                  <Select
                    value={allowRedo ? "allowed" : "denied"}
                    onValueChange={(val) => setAllowRedo(val === "allowed")}
                  >
                    <SelectTrigger
                      id="edit-redo"
                      aria-label="学生重做"
                      className="min-h-10 w-full pointer-coarse:min-h-11"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="allowed">
                        允许重做（做完可重新开始）
                      </SelectItem>
                      <SelectItem value="denied">
                        不允许重做（只能回看）
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <AiPolicyOverrideField
                subject={{ type: "assignment", id: assignment.id }}
                onDirtyChange={setAiPolicyDirty}
              />
              <Button
                type="submit"
                variant="outline"
                className="min-h-10 self-start px-4 pointer-coarse:min-h-11"
                disabled={busy || !metaDirty || releaseBlocked}
              >
                {busy ? (
                  <Loader2 aria-hidden className="animate-spin" />
                ) : (
                  <Pencil aria-hidden />
                )}
                保存标题与截止
              </Button>
            </form>

            <fieldset className="flex flex-col gap-2 border-t border-[var(--border-hairline)] pt-3">
              <legend className="text-sm font-medium tabular-nums">
                指派名单（{detail.roster.length} 人）
              </legend>
              <div className="flex flex-wrap gap-2">
                {detail.courseId !== null &&
                  detail.courseNewMembers.length > 0 && (
                    <Button
                      variant="outline"
                      className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
                      disabled={busy}
                      onClick={() => setAddMode("course")}
                    >
                      <UserRoundPlus aria-hidden />
                      补充课程新成员（{detail.courseNewMembers.length} 人）
                    </Button>
                  )}
                <Button
                  variant="outline"
                  className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
                  disabled={busy}
                  onClick={() => setAddMode("any")}
                >
                  <UserRoundPlus aria-hidden />
                  添加学生
                </Button>
                <Button
                  variant="outline"
                  className="min-h-9 px-3 text-xs text-destructive hover:text-destructive pointer-coarse:min-h-11"
                  disabled={selectedRemove.size === 0 || busy}
                  onClick={() => removeStudents([...selectedRemove])}
                >
                  <LogOut aria-hidden />
                  移出所选
                  {selectedRemove.size > 0
                    ? `（${selectedRemove.size} 人）`
                    : ""}
                </Button>
              </div>

              {detail.roster.length === 0 ? (
                <p className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-6 text-center text-sm text-muted-foreground">
                  名单为空：学生看不到这份作业，可通过上方按钮添加。
                </p>
              ) : (
                <ul className="flex max-h-60 flex-col gap-1 overflow-y-auto rounded-xl border border-[var(--border-hairline)] bg-card p-1.5">
                  {detail.roster.map((entry) => (
                    <li
                      key={entry.studentId}
                      className="flex items-center gap-2 rounded-lg px-2 py-1"
                    >
                      <label className="flex min-h-9 flex-1 cursor-pointer items-center gap-3 rounded-md px-1 text-sm outline-none select-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11">
                        <input
                          type="checkbox"
                          className="size-4 accent-primary"
                          aria-label={`选择 ${entry.displayName}`}
                          checked={selectedRemove.has(entry.studentId)}
                          onChange={(e) =>
                            toggleRemoveSelect(
                              entry.studentId,
                              e.target.checked,
                            )
                          }
                        />
                        <span className="min-w-0 flex-1 truncate font-medium">
                          {entry.displayName}
                        </span>
                        {entry.attemptId !== null ? (
                          <Link
                            to={routes.management(
                              `data/attempts/${entry.runId ?? entry.attemptId}`,
                            )}
                            aria-label={`查看 ${entry.displayName} 的作答详情`}
                            className={`inline-flex min-h-8 shrink-0 items-center rounded-md px-2 text-xs underline-offset-2 outline-none transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 ${ROSTER_STATUS_BADGE_CLASS[entry.status]}`}
                          >
                            {ROSTER_STATUS_LABELS[entry.status]}
                          </Link>
                        ) : (
                          <span
                            className={`shrink-0 rounded-md px-2 py-0.5 text-xs ${ROSTER_STATUS_BADGE_CLASS[entry.status]}`}
                          >
                            {ROSTER_STATUS_LABELS[entry.status]}
                          </span>
                        )}
                      </label>
                      <Button
                        variant="ghost"
                        className="min-h-9 shrink-0 px-2.5 text-xs text-destructive hover:text-destructive pointer-coarse:min-h-11"
                        aria-label={`移出 ${entry.displayName}`}
                        disabled={busy}
                        onClick={() => removeStudents([entry.studentId])}
                      >
                        <LogOut aria-hidden className="size-3.5" />
                        移出
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </fieldset>

            {mutationError && (
              <p role="alert" className="text-sm text-destructive">
                {mutationError}
              </p>
            )}

            <DialogFooter className="border-t border-[var(--border-hairline)] pt-3">
              <Button
                type="button"
                variant="outline"
                className="min-h-10 pointer-coarse:min-h-11"
                onClick={requestClose}
                disabled={busy}
              >
                取消
              </Button>
            </DialogFooter>
          </div>
        )}

        {confirmStudents !== null && (
          <Dialog
            open
            onOpenChange={(open) =>
              open ? undefined : setConfirmStudents(null)
            }
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>确认移出已开始作答的学生</DialogTitle>
                <DialogDescription asChild>
                  <div className="flex flex-col gap-2">
                    <p>
                      以下学生已开始作答这份作业：
                      {confirmStudents
                        .map((student) => student.displayName)
                        .join("、")}
                      。
                    </p>
                    <p>
                      移出后：该作业从其待办中消失；已交卷的结果保留在其记录中；教师侧数据保留。
                    </p>
                  </div>
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button
                  variant="outline"
                  className="min-h-11"
                  onClick={() => setConfirmStudents(null)}
                  disabled={busy}
                >
                  取消
                </Button>
                <Button
                  className="min-h-11 px-4"
                  onClick={confirmRemoveStarted}
                  disabled={busy}
                >
                  确认移出
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}

        {addMode !== null && detail !== undefined && (
          <AddStudentsDialog
            mode={addMode}
            courseNewMembers={detail.courseNewMembers}
            students={studentsQuery.data?.students ?? []}
            rosterIds={new Set(detail.roster.map((entry) => entry.studentId))}
            busy={busy}
            onClose={() => setAddMode(null)}
            onSubmit={addStudents}
          />
        )}

        {confirmDiscard && (
          <DiscardConfirmDialog
            description="关闭后已修改但未保存的标题/截止时间/公布时机或 AI 伴学策略会丢失（名单操作即时生效，不受影响）。"
            onCancel={() => setConfirmDiscard(false)}
            onDiscard={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function AddStudentsDialog({
  mode,
  courseNewMembers,
  students,
  rosterIds,
  busy,
  onClose,
  onSubmit,
}: {
  mode: "course" | "any";
  courseNewMembers: AssignmentDetailData["courseNewMembers"];
  students: { id: string; displayName: string }[];
  rosterIds: ReadonlySet<string>;
  busy: boolean;
  onClose: () => void;
  onSubmit: (studentIds: string[]) => void;
}) {
  const candidates =
    mode === "course"
      ? courseNewMembers.map((member) => ({
          studentId: member.studentId,
          displayName: member.displayName,
        }))
      : students
          .filter((student) => !rosterIds.has(student.id))
          .map((student) => ({
            studentId: student.id,
            displayName: student.displayName,
          }));
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());

  function toggle(id: string, checked: boolean): void {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {mode === "course" ? "补充课程新成员" : "添加学生"}
          </DialogTitle>
          <DialogDescription>
            {mode === "course"
              ? "这些学生是课程成员但不在本作业名单中，勾选后加入（新加入立即可见作业）。"
              : "从学生名单中多选加入本作业；已在名单中的学生不再列出。"}
          </DialogDescription>
        </DialogHeader>

        {candidates.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-8 text-center text-sm text-muted-foreground">
            {mode === "course"
              ? "课程成员都已在名单中。"
              : "没有可添加的学生（未归档学生都已在名单中）。"}
          </p>
        ) : (
          <ul className="flex max-h-72 flex-col gap-2 overflow-y-auto">
            {candidates.map((candidate) => (
              <li key={candidate.studentId}>
                <label
                  className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-sm transition-colors ${
                    selected.has(candidate.studentId)
                      ? "border-primary/50 bg-primary/5"
                      : "border-border hover:bg-muted/50"
                  }`}
                >
                  <input
                    type="checkbox"
                    className="size-5 shrink-0 accent-[var(--color-primary)]"
                    checked={selected.has(candidate.studentId)}
                    onChange={(e) =>
                      toggle(candidate.studentId, e.target.checked)
                    }
                  />
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {candidate.displayName}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={onClose}
            disabled={busy}
          >
            取消
          </Button>
          <Button
            type="button"
            className="min-h-11 px-4"
            disabled={busy || selected.size === 0}
            onClick={() => {
              onSubmit([...selected]);
              onClose();
            }}
          >
            {busy ? (
              <Loader2 aria-hidden className="animate-spin" />
            ) : (
              <UserRoundPlus aria-hidden />
            )}
            加入名单{selected.size > 0 ? `（${selected.size} 人）` : ""}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
