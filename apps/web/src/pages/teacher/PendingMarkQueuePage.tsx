import { useQueryClient } from "@tanstack/react-query";
import type { PendingMarkCard } from "@tutor/contract";
import { cn } from "cn";
import {
  Check,
  Clock3,
  PenLine,
  RotateCcw,
  TriangleAlert,
  Undo2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { EmptyState } from "@/components/patterns/EmptyState";
import { ErrorState } from "@/components/patterns/ErrorState";
import { LoadingSkeleton } from "@/components/patterns/LoadingSkeleton";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { SplitWorkbench } from "@/components/shell/SplitWorkbench";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useTeacherAssignments } from "@/features/assignments/assignment-queries";
import { useTeacherCourses } from "@/features/courses/course-queries";
import { QUESTION_TYPE_LABELS } from "@/features/question-display/answer-format";
import { usePortalRuntime } from "@/features/runtime/portal-runtime";
import { useStudents } from "@/features/students/student-queries";
import {
  type PendingMarkListParams,
  useAssertPendingMark,
  usePendingMarks,
  useRevokePendingMark,
} from "@/features/teacher-grading/mark-queries";
import { PendingMarkCardPanel } from "@/features/teacher-grading/PendingMarkCardPanel";

interface UndoSnapshot {
  readonly card: PendingMarkCard;
  readonly index: number;
  readonly draftComment: string;
  readonly factId: string;
  readonly casRevision: number;
}

function cardKeyOf(card: PendingMarkCard): string {
  return card.id ?? `${card.deliveryId}:${card.slotId}`;
}

function ShortcutHints() {
  const entries = [
    { keys: ["J"], label: "下一题" },
    { keys: ["K"], label: "上一题" },
    { keys: ["1"], label: "标对" },
    { keys: ["2"], label: "标错" },
    { keys: ["U"], label: "撤销上一题" },
  ] as const;
  return (
    <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
      {entries.map(({ keys, label }) => (
        <span key={label} className="flex items-center gap-1.5">
          {keys.map((key) => (
            <kbd
              key={key}
              className="inline-flex min-w-5 items-center justify-center rounded border border-[var(--border-control)] bg-[var(--surface-sunken)] px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground"
            >
              {key}
            </kbd>
          ))}
          <span>{label}</span>
        </span>
      ))}
      <p className="col-span-2 pt-1 text-[11px] text-muted-foreground/80">
        输入框聚焦或放大笔迹时不触发快捷键
      </p>
    </div>
  );
}

function QueueFilters({
  courseId,
  assignmentId,
  studentId,
  courses,
  assignments,
  students,
  showAssignments,
  showStudents,
  listsPending,
  onPatch,
  onReset,
}: {
  readonly courseId: string | null;
  readonly assignmentId: string | null;
  readonly studentId: string | null;
  readonly courses: { id: string; title: string }[];
  readonly assignments: { id: string; title: string }[];
  readonly students: { id: string; displayName: string }[];
  readonly showAssignments: boolean;
  readonly showStudents: boolean;
  readonly listsPending: boolean;
  readonly onPatch: (patch: {
    courseId?: string | null;
    assignmentId?: string | null;
    studentId?: string | null;
  }) => void;
  readonly onReset: () => void;
}) {
  const hasFilter =
    courseId !== null || assignmentId !== null || studentId !== null;
  const controlHeight = "h-9 max-md:min-h-11 pointer-coarse:min-h-11";
  return (
    <div className="flex flex-wrap items-end gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-3.5 shadow-[var(--card-shadow)]">
      <div className="flex min-w-0 flex-col gap-1.5">
        <label
          htmlFor="pending-course-filter"
          className="text-xs font-medium text-muted-foreground"
        >
          课程
        </label>
        <Select
          value={courseId ?? ""}
          onValueChange={(val) =>
            onPatch({ courseId: val === "" ? null : val })
          }
        >
          <SelectTrigger
            id="pending-course-filter"
            aria-label="课程"
            className={`${controlHeight} min-w-40`}
          >
            <SelectValue placeholder="全部课程" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="">全部课程</SelectItem>
            {courses.map((course) => (
              <SelectItem key={course.id} value={course.id}>
                {course.title}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {showAssignments ? (
      <div className="flex min-w-0 flex-col gap-1.5">
        <label
          htmlFor="pending-assignment-filter"
          className="text-xs font-medium text-muted-foreground"
        >
          作业
        </label>
        <Select
          value={assignmentId ?? ""}
          onValueChange={(val) =>
            onPatch({ assignmentId: val === "" ? null : val })
          }
        >
          <SelectTrigger
            id="pending-assignment-filter"
            aria-label="作业"
            className={`${controlHeight} min-w-40`}
          >
            <SelectValue placeholder="全部作业" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="">全部作业</SelectItem>
            {assignments.map((assignment) => (
              <SelectItem key={assignment.id} value={assignment.id}>
                {assignment.title}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      ) : null}

      {showStudents ? (
      <div className="flex min-w-0 flex-col gap-1.5">
        <label
          htmlFor="pending-student-filter"
          className="text-xs font-medium text-muted-foreground"
        >
          学生
        </label>
        <Select
          value={studentId ?? ""}
          onValueChange={(val) =>
            onPatch({ studentId: val === "" ? null : val })
          }
        >
          <SelectTrigger
            id="pending-student-filter"
            aria-label="学生"
            className={`${controlHeight} min-w-36`}
          >
            <SelectValue placeholder="全部学生" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="">全部学生</SelectItem>
            {students.map((student) => (
              <SelectItem key={student.id} value={student.id}>
                {student.displayName}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      ) : null}

      {listsPending && (
        <p className="text-xs text-muted-foreground">筛选选项加载中…</p>
      )}
      {hasFilter && (
        <Button variant="outline" className={controlHeight} onClick={onReset}>
          <RotateCcw aria-hidden />
          清除筛选
        </Button>
      )}
    </div>
  );
}

export function PendingMarkQueuePage() {
  const { portal, accountKind, capabilitiesFor, routes } = usePortalRuntime();
  const effectiveKind =
    accountKind ?? (portal === "personal" ? "personal" : "class");
  const caps = capabilitiesFor("teacher", effectiveKind);
  const [searchParams, setSearchParams] = useSearchParams();
  const courseId = searchParams.get("courseId");
  const assignmentId = searchParams.get("assignmentId");
  const studentId = searchParams.get("studentId");

  const params = useMemo<PendingMarkListParams>(
    () => ({
      ...(courseId !== null ? { courseId } : {}),
      ...(assignmentId !== null ? { assignmentId } : {}),
      ...(studentId !== null ? { studentId } : {}),
    }),
    [courseId, assignmentId, studentId],
  );

  const marksQuery = usePendingMarks(params);
  const coursesQuery = useTeacherCourses(false);
  const assignmentsQuery = useTeacherAssignments(undefined, false, {
    enabled: caps.assignments,
  });
  const studentsQuery = useStudents(true, { enabled: caps.members });
  const assertMutation = useAssertPendingMark();
  const revokeMutation = useRevokePendingMark();
  const queryClient = useQueryClient();

  const [queue, setQueue] = useState<PendingMarkCard[]>([]);
  const [total, setTotal] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [undoState, setUndoState] = useState<UndoSnapshot | null>(null);
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>(
    {},
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [inkZoomed, setInkZoomed] = useState(false);

  const data = marksQuery.data;
  const [syncedParams, setSyncedParams] =
    useState<PendingMarkListParams | null>(null);
  const isSwitchingFilter = params !== syncedParams && marksQuery.isFetching;
  if (data !== undefined && !marksQuery.isFetching && params !== syncedParams) {
    setSyncedParams(params);
    setQueue(data.marks);
    setTotal(data.marks.length);
    setCursor(0);
    setUndoState(null);
  }

  const current = queue[cursor] ?? null;
  const done = total - queue.length;
  const commentOf = (key: string): string => commentDrafts[key] ?? "";
  const canUndo =
    undoState !== null && !assertMutation.isPending && !revokeMutation.isPending;

  function gradeCurrent(mark: "correct" | "wrong"): void {
    const card = current;
    if (card === null || assertMutation.isPending || revokeMutation.isPending) {
      return;
    }
    const key = cardKeyOf(card);
    const removeIndex = cursor;
    const submittedDraft = commentOf(key);

    setUndoState(null);
    setQueue((prev) => prev.filter((item) => cardKeyOf(item) !== key));
    setCursor((prev) => Math.min(prev, Math.max(0, queue.length - 2)));

    assertMutation.mutate(
      {
        runId: card.runId,
        deliveryId: card.deliveryId,
        slotId: card.slotId,
        targetUnitId: card.targetUnitId,
        mark,
        comment: submittedDraft,
      },
      {
        onSuccess: (receipt) => {
          setActionError(null);
          setUndoState({
            card,
            index: removeIndex,
            draftComment: submittedDraft,
            factId: receipt.factId,
            casRevision: receipt.casRevision,
          });
        },
        onError: (err: Error) => {
          setActionError(
            `「${card.studentName}」这道题批改未保存：${
              err instanceof Error ? err.message : "网络异常，请重试"
            }`,
          );
          setQueue((prev) => {
            const index = Math.min(removeIndex, prev.length);
            const next = [...prev];
            next.splice(index, 0, card);
            return next;
          });
          setCursor(Math.min(removeIndex, Math.max(0, queue.length - 1)));
          setUndoState(null);
        },
      },
    );
  }

  function undoLast(): void {
    if (
      undoState === null ||
      assertMutation.isPending ||
      revokeMutation.isPending
    ) {
      return;
    }
    const snapshot = undoState;
    const key = cardKeyOf(snapshot.card);
    setUndoState(null);
    setQueue((prev) => {
      const at = Math.min(snapshot.index, prev.length);
      const next = [...prev];
      next.splice(at, 0, snapshot.card);
      return next;
    });
    setCursor(Math.min(snapshot.index, queue.length));
    setCommentDrafts((prev) => ({ ...prev, [key]: snapshot.draftComment }));

    revokeMutation.mutate(
      {
        runId: snapshot.card.runId,
        revokedFactId: snapshot.factId,
        expectedRevision: snapshot.casRevision,
      },
      {
        onSuccess: () => {
          setActionError(null);
        },
        onError: (err: Error) => {
          setActionError(
            `撤销未成功：${err instanceof Error ? err.message : "网络异常，请重试"}`,
          );
          setQueue((prev) => prev.filter((item) => cardKeyOf(item) !== key));
          setUndoState(snapshot);
        },
      },
    );
  }

  const onKey = (event: KeyboardEvent): void => {
    if (
      event.defaultPrevented ||
      document.querySelector('[role="dialog"][data-state="open"]') !== null
    ) {
      return;
    }
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable ||
        target.getAttribute("role") === "combobox" ||
        target.getAttribute("role") === "option" ||
        target.closest(
          '[role="listbox"], [data-slot="select-content"], [data-slot="select-trigger"]',
        ) !== null)
    ) {
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (inkZoomed) return;
    switch (event.key.toLowerCase()) {
      case "j":
        setCursor((prev) => Math.min(prev + 1, Math.max(0, queue.length - 1)));
        break;
      case "k":
        setCursor((prev) => Math.max(prev - 1, 0));
        break;
      case "1":
        gradeCurrent("correct");
        break;
      case "2":
        gradeCurrent("wrong");
        break;
      case "u":
        undoLast();
        break;
      default:
        break;
    }
  };
  const onKeyRef = useRef(onKey);
  onKeyRef.current = onKey;
  useEffect(() => {
    const listener = (event: KeyboardEvent): void => onKeyRef.current(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  function applyPatch(patch: {
    courseId?: string | null;
    assignmentId?: string | null;
    studentId?: string | null;
  }): void {
    const next = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === undefined) next.delete(key);
      else next.set(key, value);
    }
    if (next.toString() === searchParams.toString()) return;
    queryClient.removeQueries({ queryKey: ["teacher", "pending-marks"] });
    void setSearchParams(next);
  }

  return (
    <PageShellContainer as="section" width="wide" className="gap-5">
      <PageHeader
        icon={PenLine}
        title="待批队列"
        description="按交卷时间先后逐题批改（手写题与无标准答案题）；进度与撤销只统计本次进入后的操作。"
        secondaryActions={
          <Button
            variant="outline"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
            asChild
          >
            <Link to={routes.management("data")}>返回数据页</Link>
          </Button>
        }
        primaryAction={
          <Button
            variant="outline"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
            disabled={!canUndo}
            onClick={undoLast}
          >
            <Undo2 aria-hidden />
            撤销上一题（U）
          </Button>
        }
      />

      <SplitWorkbench
        asideAriaLabel="批改进度与快捷键概览"
        aside={
          <div className="space-y-3">
            <div className="rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
              <div className="flex items-baseline justify-between gap-2">
                <p
                  aria-live="polite"
                  className="text-xs font-semibold text-foreground"
                >
                  批改进度{" "}
                  <span
                    data-testid="mark-progress"
                    className="ml-1 text-base font-semibold tabular-nums text-primary"
                  >
                    {done}/{total}
                  </span>
                </p>
                <span className="text-xs text-muted-foreground tabular-nums">
                  剩余 {queue.length} 题
                </span>
              </div>
              <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Clock3 aria-hidden className="size-3.5 shrink-0" />
                按交卷时间升序排列，先交先批
              </p>
              {queue.length > 1 && (
                <div className="mt-3 flex flex-col gap-1 border-t border-[var(--border-hairline)] pt-2.5">
                  <p className="text-[11px] font-medium text-muted-foreground">
                    待批快速跳题
                  </p>
                  <div className="flex max-h-48 flex-col gap-1 overflow-y-auto">
                    {queue.map((item, idx) => (
                      <button
                        key={cardKeyOf(item)}
                        type="button"
                        onClick={() => setCursor(idx)}
                        className={cn(
                          "flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                          idx === cursor
                            ? "bg-accent font-medium text-accent-foreground"
                            : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                        )}
                      >
                        <span className="truncate">
                          {idx + 1}. {item.studentName}
                        </span>
                        <span className="shrink-0 text-[11px]">
                          {QUESTION_TYPE_LABELS[item.type]}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div className="rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
              <p className="mb-2.5 text-xs font-semibold text-foreground">
                键盘流批阅热键
              </p>
              <ShortcutHints />
            </div>
          </div>
        }
      >
        <div className="flex min-w-0 flex-col gap-4">
          <QueueFilters
            courseId={courseId}
            assignmentId={assignmentId}
            studentId={studentId}
            courses={
              coursesQuery.data !== undefined
                ? coursesQuery.data.courses.map((course) => ({
                    id: course.id,
                    title: course.name,
                  }))
                : []
            }
            assignments={assignmentsQuery.data?.assignments ?? []}
            students={studentsQuery.data?.students ?? []}
            showAssignments={caps.assignments}
            showStudents={caps.members}
            listsPending={
              coursesQuery.isPending ||
              (caps.assignments && assignmentsQuery.isPending) ||
              (caps.members && studentsQuery.isPending)
            }
            onPatch={applyPatch}
            onReset={() =>
              applyPatch({ courseId: null, assignmentId: null, studentId: null })
            }
          />

          {actionError !== null ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive"
            >
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>{actionError}</span>
            </div>
          ) : null}

          {marksQuery.isPending || isSwitchingFilter ? (
            <LoadingSkeleton label="正在加载待批队列" count={2} />
          ) : null}

          {marksQuery.isError ? (
            <ErrorState
              title="待批队列加载失败"
              message={
                marksQuery.error instanceof Error
                  ? marksQuery.error.message
                  : "网络异常，请稍后重试"
              }
              onRetry={() => void marksQuery.refetch()}
            />
          ) : null}

          {!isSwitchingFilter && !marksQuery.isError && data !== undefined ? (
            current === null ? (
              total === 0 ? (
                <EmptyState
                  icon={PenLine}
                  title="没有待批题"
                  description="学生交卷后，手写题与无标准答案的题会出现在这里等待批改。"
                />
              ) : (
                <EmptyState
                  icon={Check}
                  title="本组待批题已全部批完"
                  description={`共 ${total} 题，批改进度 ${done}/${total}${
                    canUndo ? "；如需改回，可按 U 撤销上一题。" : ""
                  }`}
                  action={
                    <Button variant="outline" className="min-h-11" asChild>
                      <Link to={routes.management("data")}>去数据页核对</Link>
                    </Button>
                  }
                />
              )
            ) : (
              <PendingMarkCardPanel
                key={cardKeyOf(current)}
                card={current}
                position={{ index: cursor + 1, total: queue.length }}
                commentValue={commentOf(cardKeyOf(current))}
                markPending={
                  assertMutation.isPending &&
                  assertMutation.variables?.deliveryId === current.deliveryId &&
                  assertMutation.variables?.slotId === current.slotId
                }
                onCommentChange={(value) =>
                  setCommentDrafts((prev) => ({
                    ...prev,
                    [cardKeyOf(current)]: value,
                  }))
                }
                onMark={gradeCurrent}
                onZoomChange={setInkZoomed}
              />
            )
          ) : null}
        </div>
      </SplitWorkbench>
    </PageShellContainer>
  );
}

export default PendingMarkQueuePage;
