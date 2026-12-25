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
import { ApiError } from "@/lib/api-error";
import { gradingTarget, gradingRevision } from "@/features/teacher-grading/teacher-verdict";
import {
  type PendingMarkListParams,
  resolvePendingMark,
  usePendingMarkCommand,
  usePendingMarks,
} from "@/features/teacher-grading/mark-queries";
import { PendingMarkCardPanel } from "@/features/teacher-grading/PendingMarkCardPanel";

interface UndoSnapshot {
  readonly card: PendingMarkCard;
  readonly index: number;
  readonly draftComment: string;
  readonly factId: string;
  readonly casRevision: number;
}

interface RestoredCardEntry {
  readonly card: PendingMarkCard;
  readonly index: number;
}

function readTarget(card: PendingMarkCard) {
  return gradingTarget.safeParse({
    scope: "slot",
    nodeId: card.nodeId,
    deliveryId: card.deliveryId,
    slotId: card.slotId,
    unitId: card.targetUnitId,
  });
}

function cardKeyOf(card: PendingMarkCard): string {
  return card.id ?? `${card.deliveryId}:${card.slotId}`;
}

function deriveVisibleQueue(
  serverMarks: readonly PendingMarkCard[] | undefined,
  hiddenKeys: ReadonlySet<string>,
  restoredCards: readonly RestoredCardEntry[],
): PendingMarkCard[] {
  if (!serverMarks) return [];
  const base = serverMarks.filter((card) => !hiddenKeys.has(cardKeyOf(card)));
  if (restoredCards.length === 0) return base;
  const presentKeys = new Set(base.map(cardKeyOf));
  const next = [...base];
  for (const entry of restoredCards) {
    const key = cardKeyOf(entry.card);
    if (hiddenKeys.has(key) || presentKeys.has(key)) continue;
    const insertAt = Math.min(Math.max(0, entry.index), next.length);
    next.splice(insertAt, 0, entry.card);
    presentKeys.add(key);
  }
  return next;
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
  const paramsKey = `${courseId ?? ""}\u0000${assignmentId ?? ""}\u0000${studentId ?? ""}`;

  const marksQuery = usePendingMarks(params);
  const coursesQuery = useTeacherCourses(false);
  const assignmentsQuery = useTeacherAssignments(undefined, false, {
    enabled: caps.assignments,
  });
  const studentsQuery = useStudents(true, { enabled: caps.members });
  const assertMutation = usePendingMarkCommand();
  const revokeMutation = usePendingMarkCommand();
  const queryClient = useQueryClient();

  const [optimisticHiddenKeys, setOptimisticHiddenKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [optimisticRestoredCards, setOptimisticRestoredCards] = useState<
    readonly RestoredCardEntry[]
  >([]);
  const [sessionGradedKeys, setSessionGradedKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [activeCardKey, setActiveCardKey] = useState<string | null>(null);
  const [undoState, setUndoState] = useState<UndoSnapshot | null>(null);
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>(
    {},
  );
  const [conflict, setConflict] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [inkZoomed, setInkZoomed] = useState(false);
  const pendingOpIdsRef = useRef<Map<string, string>>(new Map());

  const [activeParamsKey, setActiveParamsKey] = useState(paramsKey);
  if (activeParamsKey !== paramsKey) {
    setActiveParamsKey(paramsKey);
    setConflict(false);
    setSessionGradedKeys(new Set());
    setOptimisticRestoredCards([]);
    setActiveCardKey(null);
    setUndoState(null);
    setActionError(null);
  }

  const data = marksQuery.data;
  const [settledParamsKey, setSettledParamsKey] = useState<string | null>(null);
  const isSwitchingFilter =
    settledParamsKey !== paramsKey && marksQuery.isFetching;
  if (
    data !== undefined &&
    !marksQuery.isFetching &&
    settledParamsKey !== paramsKey
  ) {
    setSettledParamsKey(paramsKey);
  }

  useEffect(() => {
    if (!data || marksQuery.isFetching) return;
    const serverKeys = new Set(data.marks.map(cardKeyOf));
    if (!assertMutation.isPending) {
      setOptimisticHiddenKeys((prev) => {
        if (prev.size === 0) return prev;
        let changed = false;
        const next = new Set<string>();
        for (const k of prev) {
          if (serverKeys.has(k)) next.add(k);
          else changed = true;
        }
        return changed ? next : prev;
      });
    }
    if (!revokeMutation.isPending) {
      setOptimisticRestoredCards((prev) => {
        if (prev.length === 0) return prev;
        const next = prev.filter(
          (entry) => !serverKeys.has(cardKeyOf(entry.card)),
        );
        return next.length === prev.length ? prev : next;
      });
    }
  }, [
    data,
    marksQuery.isFetching,
    assertMutation.isPending,
    revokeMutation.isPending,
  ]);

  const visibleQueue = useMemo(
    () =>
      deriveVisibleQueue(
        data?.marks,
        optimisticHiddenKeys,
        optimisticRestoredCards,
      ),
    [data?.marks, optimisticHiddenKeys, optimisticRestoredCards],
  );

  const activeIndex = useMemo(() => {
    if (visibleQueue.length === 0) return -1;
    if (activeCardKey !== null) {
      const found = visibleQueue.findIndex(
        (item) => cardKeyOf(item) === activeCardKey,
      );
      if (found >= 0) return found;
    }
    return 0;
  }, [visibleQueue, activeCardKey]);

  const current =
    activeIndex >= 0 ? (visibleQueue[activeIndex] ?? null) : null;
  const done = sessionGradedKeys.size;
  const total = visibleQueue.length + done;
  const commentOf = (key: string): string => commentDrafts[key] ?? "";
  const canUndo =
    undoState !== null &&
    !assertMutation.isPending &&
    !revokeMutation.isPending;

  const missingTarget = current && (!readTarget(current).success ||
    !gradingRevision.safeParse(current.latestCasRevision).success);
  function checkConflict(err: Error, opKey: string): boolean {
    if (!(err instanceof ApiError) || err.status !== 409) return false;
    pendingOpIdsRef.current.delete(opKey);
    setConflict(true);
    setUndoState(null);
    setActionError(err.message);
    setOptimisticHiddenKeys(new Set());
    setOptimisticRestoredCards([]);
    setSessionGradedKeys(new Set());
    return true;
  }

  async function refreshQueue() {
    const result = await marksQuery.refetch();
    if (result.isSuccess) {
      setConflict(false);
      setActionError(null);
    }
  }

  function gradeCurrent(mark: "correct" | "wrong"): void {
    const card = current;
    if (card === null || assertMutation.isPending || revokeMutation.isPending) {
      return;
    }
    const key = cardKeyOf(card);
    const removeIndex = Math.max(0, activeIndex);
    const submittedDraft = commentOf(key);
    const nextNeighbor =
      visibleQueue[removeIndex + 1] ?? visibleQueue[removeIndex - 1] ?? null;
    const fallbackKey = nextNeighbor ? cardKeyOf(nextNeighbor) : null;
    const previousRestoredEntry = optimisticRestoredCards.find(
      (entry) => cardKeyOf(entry.card) === key,
    );

    const target = readTarget(card);
    const version = gradingRevision.safeParse(card.latestCasRevision);
    if (!target.success || !version.success || conflict || marksQuery.isError) return;
    const rationale = submittedDraft.trim();
    const { key: opKey, variables } = resolvePendingMark(pendingOpIdsRef.current, card.runId, {
      action: "assert",
      target: target.data,
      expectedRevision: version.data,
      outcome: mark === "correct" ? "correct" : "incorrect",
      score: mark === "correct" ? 1 : 0,
      ...(rationale ? { rationale } : {}),
    });

    setUndoState(null);
    setOptimisticHiddenKeys((prev) => new Set(prev).add(key));
    setOptimisticRestoredCards((prev) =>
      prev.filter((entry) => cardKeyOf(entry.card) !== key),
    );
    setSessionGradedKeys((prev) => new Set(prev).add(key));
    setActiveCardKey(fallbackKey);

    assertMutation.mutate(
      variables,
      {
        onSuccess: (receipt) => {
          pendingOpIdsRef.current.delete(opKey);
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
          if (checkConflict(err, opKey)) return;
          setActionError(
            `「${card.studentName}」这道题批改未保存：${
              err instanceof Error ? err.message : "网络异常，请重试"
            }`,
          );
          setOptimisticHiddenKeys((prev) => {
            const next = new Set(prev);
            next.delete(key);
            return next;
          });
          setSessionGradedKeys((prev) => {
            const next = new Set(prev);
            next.delete(key);
            return next;
          });
          if (previousRestoredEntry) {
            setOptimisticRestoredCards((prev) => [
              ...prev.filter((entry) => cardKeyOf(entry.card) !== key),
              previousRestoredEntry,
            ]);
          }
          setActiveCardKey(key);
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
    const target = readTarget(snapshot.card);
    if (!target.success || conflict) return;
    const { key: opKey, variables } = resolvePendingMark(pendingOpIdsRef.current, snapshot.card.runId, {
      action: "revoke", target: target.data, expectedRevision: snapshot.casRevision,
      revokedFactId: snapshot.factId,
    });

    setUndoState(null);
    setOptimisticHiddenKeys((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setSessionGradedKeys((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setOptimisticRestoredCards((prev) => [
      ...prev.filter((entry) => cardKeyOf(entry.card) !== key),
      { card: snapshot.card, index: snapshot.index },
    ]);
    setActiveCardKey(key);
    setCommentDrafts((prev) => ({ ...prev, [key]: snapshot.draftComment }));

    revokeMutation.mutate(
      variables,
      {
        onSuccess: (receipt) => {
          setOptimisticRestoredCards(prev => prev.map(entry => cardKeyOf(entry.card) === key
            ? { ...entry, card: { ...entry.card, latestCasRevision: receipt.casRevision } } : entry));
          pendingOpIdsRef.current.delete(opKey);
          setActionError(null);
        },
        onError: (err: Error) => {
          if (checkConflict(err, opKey)) return;
          setActionError(
            `撤销未成功：${err instanceof Error ? err.message : "网络异常，请重试"}`,
          );
          setOptimisticRestoredCards((prev) =>
            prev.filter((entry) => cardKeyOf(entry.card) !== key),
          );
          setOptimisticHiddenKeys((prev) => new Set(prev).add(key));
          setSessionGradedKeys((prev) => new Set(prev).add(key));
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
      case "j": {
        if (visibleQueue.length > 0) {
          const nextIdx = Math.min(activeIndex + 1, visibleQueue.length - 1);
          const nextCard = visibleQueue[nextIdx];
          if (nextCard) setActiveCardKey(cardKeyOf(nextCard));
        }
        break;
      }
      case "k": {
        if (visibleQueue.length > 0) {
          const prevIdx = Math.max(activeIndex - 1, 0);
          const prevCard = visibleQueue[prevIdx];
          if (prevCard) setActiveCardKey(cardKeyOf(prevCard));
        }
        break;
      }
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
                  剩余 {visibleQueue.length} 题
                </span>
              </div>
              <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Clock3 aria-hidden className="size-3.5 shrink-0" />
                按交卷时间升序排列，先交先批
              </p>
              {visibleQueue.length > 1 && (
                <div className="mt-3 flex flex-col gap-1 border-t border-[var(--border-hairline)] pt-2.5">
                  <p className="text-[11px] font-medium text-muted-foreground">
                    待批快速跳题
                  </p>
                  <div className="flex max-h-48 flex-col gap-1 overflow-y-auto">
                    {visibleQueue.map((item, idx) => {
                      const itemKey = cardKeyOf(item);
                      return (
                        <button
                          key={itemKey}
                          type="button"
                          onClick={() => setActiveCardKey(itemKey)}
                          className={cn(
                            "flex min-h-8 max-md:min-h-11 pointer-coarse:min-h-11 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                            idx === activeIndex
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
                      );
                    })}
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

          {(missingTarget || conflict) && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              {missingTarget && <span role="status">缺少完整的批改目标或版本，请刷新待批队列。</span>}
              <Button type="button" variant="outline" disabled={marksQuery.isFetching} onClick={() => void refreshQueue()}>
                刷新待批队列
              </Button>
            </div>
          )}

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
              <fieldset className="min-w-0" disabled={Boolean(missingTarget || conflict || assertMutation.isPending || revokeMutation.isPending)}>
              <PendingMarkCardPanel
                key={cardKeyOf(current)}
                card={current}
                position={{ index: activeIndex + 1, total: visibleQueue.length }}
                commentValue={commentOf(cardKeyOf(current))}
                markPending={
                  assertMutation.isPending &&
                  assertMutation.variables?.intent.target.deliveryId === current.deliveryId &&
                  assertMutation.variables?.intent.target.slotId === current.slotId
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
              </fieldset>
            )
          ) : null}
        </div>
      </SplitWorkbench>
    </PageShellContainer>
  );
}

export default PendingMarkQueuePage;
