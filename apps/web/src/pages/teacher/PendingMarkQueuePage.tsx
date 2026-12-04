import { useQueryClient } from "@tanstack/react-query";
import type { PendingMarkCard } from "@tutor/contract";
import { TEACHER_COMMENT_MAX } from "@tutor/contract";
import { displayStemMd } from "@tutor/md-dsl";
import { cn } from "cn";
import {
  Check,
  Clock3,
  Lightbulb,
  PenLine,
  RotateCcw,
  TriangleAlert,
  Undo2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { EmptyState } from "@/components/patterns/EmptyState";
import { ErrorState } from "@/components/patterns/ErrorState";
import { LoadingSkeleton } from "@/components/patterns/LoadingSkeleton";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { SplitWorkbench } from "@/components/shell/SplitWorkbench";
import { SourceBadge } from "@/components/source-badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  attemptRoundLabel,
  formatReferenceAnswers,
  HANDWRITTEN_TYPES,
  letterOf,
  QUESTION_TYPE_BADGE_CLASS,
  QUESTION_TYPE_LABELS,
} from "@/features/question-display/answer-format";
import { useTeacherAssignments } from "@/features/assignments/assignment-queries";
import { responseTimeLabel } from "@/features/question-display/attempt-time-label";
import { useTeacherCourses } from "@/features/courses/course-queries";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { NoteOriginalView } from "@/features/notes/NoteOriginalView";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { useStudents } from "@/features/students/student-queries";
import { sourceContextOf } from "@/features/teacher-grading/attempt-views";
import { InkLightbox } from "@/features/teacher-grading/InkLightbox";
import {
  type PendingMarkListParams,
  useMarkResponse,
  usePendingMarks,
} from "@/features/teacher-grading/mark-queries";
import { formatCnTime } from "@/lib/time";

interface UndoSnapshot {
  card: PendingMarkCard;
  index: number;
  comment: string | null;
}

function normalizeComment(raw: string): string | null {
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

function ShortcutHints() {
  const entries = [
    { keys: ["J"], label: "下一题" },
    { keys: ["K"], label: "上一题" },
    { keys: ["1"], label: "标对" },
    { keys: ["2"], label: "标错" },
    { keys: ["0"], label: "清除判定" },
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
  listsPending,
  onPatch,
  onReset,
}: {
  courseId: string | null;
  assignmentId: string | null;
  studentId: string | null;
  courses: { id: string; title: string }[];
  assignments: { id: string; title: string }[];
  students: { id: string; displayName: string }[];
  listsPending: boolean;
  onPatch: (patch: {
    courseId?: string | null;
    assignmentId?: string | null;
    studentId?: string | null;
  }) => void;
  onReset: () => void;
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

function QueueInkThumbnail({
  card,
  onZoomChange,
}: {
  card: PendingMarkCard;
  onZoomChange: (zoomed: boolean) => void;
}) {
  const ink = card.ink;
  const zoomTriggerRef = useRef<HTMLButtonElement>(null);
  const [zoomed, setZoomed] = useState(false);
  const [unavailableUrl, setUnavailableUrl] = useState<string>();
  const [loaded, setLoaded] = useState<{ source: string; url: string }>();
  const protectedUrl = ink?.pngUrl.startsWith('/api/kernel/artifacts/ownclass.ink/') ? ink.pngUrl : undefined;
  useEffect(() => {
    if (!protectedUrl) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void fetch(protectedUrl, { credentials: 'include', headers: { 'x-portal': 'teacher' }, signal: controller.signal })
      .then(response => {
        if (!response.ok || response.headers.get('content-type') !== 'image/png') throw new Error('Handwriting image unavailable');
        return response.blob();
      })
      .then(blob => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setLoaded({ source: protectedUrl, url: objectUrl });
      })
      .catch(() => {
        if (!controller.signal.aborted) setUnavailableUrl(protectedUrl);
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [protectedUrl]);
  const pngUrl = protectedUrl === undefined ? ink?.pngUrl : loaded?.source === protectedUrl ? loaded.url : undefined;
  if (!ink || unavailableUrl === ink.pngUrl || !pngUrl) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <p className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <PenLine aria-hidden className="size-3.5" />
        手写笔迹
        {!ink.hasStrokes && (
          <span className="rounded bg-muted px-1.5 py-0.5 text-xs">
            有笔迹记录但无笔画
          </span>
        )}
      </p>
      <button
        ref={zoomTriggerRef}
        type="button"
        className="min-h-11 w-full rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`放大查看 ${card.studentName} 这道题的手写笔迹`}
        onClick={() => {
          setZoomed(true);
          onZoomChange(true);
        }}
      >
        <img
          src={pngUrl}
          alt={`${card.studentName} 这道题的手写笔迹`}
          loading="lazy"
          className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)]"
          onError={() => setUnavailableUrl(ink.pngUrl)}
        />
      </button>
      {zoomed && (
        <InkLightbox
          pngUrl={pngUrl}
          alt={`${card.studentName} 这道题的手写笔迹`}
          triggerRef={zoomTriggerRef}
          onClose={() => {
            setZoomed(false);
            onZoomChange(false);
          }}
        />
      )}
    </div>
  );
}

/** 单张待批卡片（v11 去眩光双栏对照批改布局） */
function PendingCard({
  card,
  position,
  commentValue,
  markPending,
  onCommentChange,
  onMark,
  onClear,
  onSaveComment,
  onZoomChange,
}: {
  card: PendingMarkCard;
  position: { index: number; total: number };
  commentValue: string;
  markPending: boolean;
  onCommentChange: (value: string) => void;
  onMark: (mark: "correct" | "wrong") => void;
  onClear: () => void;
  onSaveComment: () => void;
  onZoomChange: (zoomed: boolean) => void;
}) {
  return (
    <article
      className="flex flex-col gap-4 rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-card-foreground shadow-[var(--card-shadow)] sm:p-5"
      aria-label={`待批卡片：${card.studentName}`}
    >
      <header className="flex flex-col gap-1.5 border-b border-[var(--border-hairline)] pb-3">
        <p className="flex flex-wrap items-center gap-2">
          <span className="text-base font-semibold">{card.studentName}</span>
          <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">
            第 {position.index} / {position.total} 张
          </span>
          <span className="ml-auto text-xs text-muted-foreground tabular-nums">
            交卷：{formatCnTime(card.submittedAt)}
          </span>
        </p>
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <SourceBadge sourceType={card.sourceType} />
          <span className="min-w-0">{sourceContextOf(card)}</span>
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <span
          className={`rounded-md px-2 py-0.5 text-xs font-medium ${QUESTION_TYPE_BADGE_CLASS[card.type]}`}
        >
          {QUESTION_TYPE_LABELS[card.type]}
        </span>
        <span
          role="img"
          className="text-xs text-amber-500"
          aria-label={`难度 ${card.difficulty} 星`}
        >
          {"★".repeat(card.difficulty)}
          <span className="text-muted-foreground/50">
            {"★".repeat(5 - card.difficulty)}
          </span>
        </span>
        {card.knowledge.map((name) => (
          <span
            key={name}
            className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground"
          >
            {name}
          </span>
        ))}
      </div>

      <RichMarkdown source={displayStemMd(card)} className="text-base" />
      {card.options !== undefined && (
        <ol className="flex flex-col gap-1.5" aria-label="选项">
          {card.options.map((option, index) => (
            <li
              key={option}
              className="flex min-h-10 items-start gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/35 px-3 py-2 text-sm"
            >
              <span className="mt-0.5 w-5 shrink-0 font-semibold">
                {letterOf(index)}
              </span>
              <RichMarkdown
                source={option}
                className="min-w-0 flex-1 text-sm"
              />
            </li>
          ))}
        </ol>
      )}

      {/* v11 双栏对照：左栏学生笔迹与最终答案 vs 右栏标准答案与高速键盘批改 */}
      <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
        <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-3.5">
          <p className="text-xs font-semibold text-foreground">
            学生手写笔迹与作答
          </p>

          <QueueInkThumbnail card={card} onZoomChange={onZoomChange} />

          {!HANDWRITTEN_TYPES.has(card.type) && (
            <NoteOriginalView
              viewer="teacher"
              attemptId={card.attemptId}
              questionId={card.questionId}
              roundLabel={attemptRoundLabel(card.sourceType, card.attemptNo)}
            />
          )}

          <div className="flex flex-wrap gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-sm">
            <span className="shrink-0 text-muted-foreground">
              学生最终答案：
            </span>
            <span
              className={cn(
                "font-medium",
                card.answerText === null && "text-muted-foreground",
              )}
            >
              {card.answerText === null ? "未作答（仅笔迹）" : card.answerText}
            </span>
          </div>

          <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span>{responseTimeLabel(card.time)}</span>
            <span className="flex items-center gap-1">
              <Lightbulb aria-hidden className="size-3.5" />
              提示 {card.hintsUsed} 次
            </span>
            <span>改答 {card.changeCount} 次</span>
          </p>
        </div>

        <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-3.5">
          <p className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">
            标准参考答案与高速批改
          </p>

          <div className="flex min-w-0 flex-wrap gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-sm">
            <span className="shrink-0 text-muted-foreground">参考答案：</span>
            {card.answers === null ? (
              <span className="font-medium">无标准答案（由你裁定）</span>
            ) : (
              <RichMarkdown
                source={formatReferenceAnswers(card.answers)}
                className="min-w-0 font-medium [&_p]:my-0"
              />
            )}
          </div>

          <div className="flex flex-col gap-3 rounded-lg border border-[var(--border-hairline)] bg-card p-3.5">
            <div className="flex flex-wrap gap-2">
              <Button
                className="min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 bg-emerald-700 px-5 text-white hover:bg-emerald-800"
                disabled={markPending}
                onClick={() => onMark("correct")}
              >
                <Check aria-hidden />
                标对（1）
              </Button>
              <Button
                variant="destructive"
                className="min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 px-5"
                disabled={markPending}
                onClick={() => onMark("wrong")}
              >
                <X aria-hidden />
                标错（2）
              </Button>
              <Button
                variant="outline"
                className="min-h-10 max-md:min-h-11 pointer-coarse:min-h-11"
                disabled={markPending}
                onClick={onClear}
              >
                清除判定（0）
              </Button>
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="pending-comment-input"
                className="text-xs text-muted-foreground"
              >
                评语（标对 / 标错 / 清除判定时会带上当前内容一并提交）
              </label>
              <textarea
                id="pending-comment-input"
                className="min-h-20 rounded-lg border border-[var(--border-control)] bg-background px-3 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
                maxLength={TEACHER_COMMENT_MAX}
                rows={3}
                value={commentValue}
                placeholder="写给学生的批改评语（可不填）"
                onChange={(e) => onCommentChange(e.target.value)}
              />
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant="secondary"
                className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
                disabled={markPending}
                onClick={onSaveComment}
              >
                保存评语
              </Button>
              {markPending && (
                <span className="text-xs text-muted-foreground">提交中…</span>
              )}
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}

export function PendingMarkQueuePage() {
  const routes = usePortalRoutes();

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
  const assignmentsQuery = useTeacherAssignments(undefined, false);
  const studentsQuery = useStudents(true);
  const markMutation = useMarkResponse();

  const [queue, setQueue] = useState<PendingMarkCard[]>([]);
  const [total, setTotal] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [undoState, setUndoState] = useState<UndoSnapshot | null>(null);
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>(
    {},
  );
  const [savedComments, setSavedComments] = useState<
    Record<string, string | null>
  >({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [inkZoomed, setInkZoomed] = useState(false);

  const queryClient = useQueryClient();

  const data = marksQuery.data;
  const [syncedParams, setSyncedParams] =
    useState<PendingMarkListParams | null>(null);
  if (data !== undefined && params !== syncedParams) {
    setSyncedParams(params);
    setQueue(data.marks);
    setTotal(data.marks.length);
    setCursor(0);
    setUndoState(null);
  }

  const current = queue[cursor] ?? null;
  const done = total - queue.length;
  const commentOf = (responseId: string): string =>
    commentDrafts[responseId] ?? "";

  function runMark(
    card: PendingMarkCard,
    request: { mark: "correct" | "wrong" | null; comment: string },
    options: { removal: boolean; removeIndex: number; undo?: UndoSnapshot },
  ): void {
    if (options.removal) {
      setQueue((prev) =>
        prev.filter((item) => item.responseId !== card.responseId),
      );
      setCursor((prev) => Math.min(prev, Math.max(0, queue.length - 2)));
      if (options.undo !== undefined) setUndoState(options.undo);
    }
    markMutation.mutate(
      {
        responseId: card.responseId,
        mark: request.mark,
        comment: request.comment,
      },
      {
        onSuccess: () => {
          setActionError(null);
          setSavedComments((prev) => ({
            ...prev,
            [card.responseId]: normalizeComment(request.comment),
          }));
        },
        onError: (err: Error) => {
          setActionError(
            `「${card.studentName}」这道题批改未保存：${
              err instanceof Error ? err.message : "网络异常，请重试"
            }`,
          );
          if (options.removal) {
            setQueue((prev) => {
              const index = Math.min(options.removeIndex, prev.length);
              const next = [...prev];
              next.splice(index, 0, card);
              return next;
            });
            setCursor(
              Math.min(options.removeIndex, Math.max(0, queue.length - 1)),
            );
            if (options.undo !== undefined) setUndoState(null);
          }
        },
      },
    );
  }

  function gradeCurrent(mark: "correct" | "wrong"): void {
    const card = current;
    if (card === null) return;
    const snapshot: UndoSnapshot = {
      card,
      index: cursor,
      comment: savedComments[card.responseId] ?? null,
    };
    runMark(
      card,
      { mark, comment: commentOf(card.responseId) },
      { removal: true, removeIndex: cursor, undo: snapshot },
    );
  }

  function clearCurrent(): void {
    const card = current;
    if (card === null) return;
    runMark(
      card,
      { mark: null, comment: commentOf(card.responseId) },
      { removal: false, removeIndex: cursor },
    );
  }

  function saveComment(): void {
    clearCurrent();
  }

  function undoLast(): void {
    if (undoState === null) return;
    const { card, index, comment } = undoState;
    setUndoState(null);
    setQueue((prev) => {
      const at = Math.min(index, prev.length);
      const next = [...prev];
      next.splice(at, 0, card);
      return next;
    });
    setCursor(Math.min(index, queue.length));
    markMutation.mutate(
      { responseId: card.responseId, mark: null, comment },
      {
        onSuccess: () => {
          setActionError(null);
          setSavedComments((prev) => ({ ...prev, [card.responseId]: comment }));
          setCommentDrafts((prev) => ({
            ...prev,
            [card.responseId]: comment ?? "",
          }));
        },
        onError: (err: Error) => {
          setActionError(
            `撤销未成功：${err instanceof Error ? err.message : "网络异常，请重试"}`,
          );
          setQueue((prev) =>
            prev.filter((item) => item.responseId !== card.responseId),
          );
          setUndoState({ card, index, comment });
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
      case "0":
        clearCurrent();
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
    void setSearchParams(next);
    void queryClient.invalidateQueries({
      queryKey: ["teacher", "pending-marks"],
    });
  }

  function resetFilters(): void {
    applyPatch({ courseId: null, assignmentId: null, studentId: null });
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
            disabled={undoState === null}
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
                <p aria-live="polite" className="text-xs font-semibold text-foreground">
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
                        key={item.responseId}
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
            listsPending={
              coursesQuery.isPending ||
              assignmentsQuery.isPending ||
              studentsQuery.isPending
            }
            onPatch={applyPatch}
            onReset={resetFilters}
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

          {marksQuery.isPending ? (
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

          {data !== undefined ? (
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
                    undoState !== null ? "；如需改回，可按 U 撤销上一题。" : ""
                  }`}
                  action={
                    <Button variant="outline" className="min-h-11" asChild>
                      <Link to={routes.management("data")}>去数据页核对</Link>
                    </Button>
                  }
                />
              )
            ) : (
              <PendingCard
                key={current.responseId}
                card={current}
                position={{ index: cursor + 1, total: queue.length }}
                commentValue={commentOf(current.responseId)}
                markPending={
                  markMutation.isPending &&
                  markMutation.variables?.responseId === current.responseId
                }
                onCommentChange={(value) =>
                  setCommentDrafts((prev) => ({
                    ...prev,
                    [current.responseId]: value,
                  }))
                }
                onMark={gradeCurrent}
                onClear={clearCurrent}
                onSaveComment={saveComment}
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
