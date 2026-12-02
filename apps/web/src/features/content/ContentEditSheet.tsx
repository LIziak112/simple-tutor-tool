import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { LintIssue } from "@tutor/contract";
import {
  LECTURE_PREFIX_LINES,
  lintDocument,
  SINGLE_QUESTION_PREFIX_LINES,
  shiftLintIssuesToFragment,
  wrapLectureMd,
  wrapSingleQuestionMd,
} from "@tutor/md-dsl";
import { CircleAlert, Loader2, PencilLine, Save } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { parseApiIssues } from "@/features/content/api-issues";
import { contentTreeKey } from "@/features/content/content-queries";
import { ErrorPanel } from "@/features/content/ErrorPanel";
import { lintIssuesToDiagnostics } from "@/features/content/lint-diagnostics";
import { MarkdownEditor } from "@/features/content/MarkdownEditor";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import { PublishConfirmDialog } from "@/features/shared/PublishConfirmDialog";
import { ApiError } from "@/lib/api-response";

const LINT_DEBOUNCE_MS = 400;

const filenameOf = (kind: "题目" | "讲义", id: string): string =>
  `${kind}-${id}.md`;

function warn(line: number, message: string): LintIssue {
  return { level: "warning", line, column: 1, code: "EDIT_CHECK", message };
}

export interface QuestionEditSheetProps {
  questionId: string;
  unitId?: string;
  onClose: () => void;
}

export function QuestionEditSheet({
  questionId,
  unitId,
  onClose,
}: QuestionEditSheetProps) {
  const { fetchQuestionDetail, updateQuestion } = usePortalClients();

  const queryClient = useQueryClient();
  const questionKey = ["teacher", "question", questionId, unitId ?? null] as const;
  const detailQuery = useQuery({
    queryKey: questionKey,
    queryFn: () => unitId === undefined
      ? fetchQuestionDetail(questionId)
      : fetchQuestionDetail(questionId, unitId),
    retry: false,
  });

  const [text, setText] = useState("");
  const [textTouched, setTextTouched] = useState(false);
  const [debouncedText, setDebouncedText] = useState<string | null>(null);
  const [serverIssues, setServerIssues] = useState<LintIssue[] | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [savedHint, setSavedHint] = useState<string | null>(null);

  useEffect(() => {
    if (detailQuery.data !== undefined && !textTouched) {
      setText(detailQuery.data.sourceMd);
      setDebouncedText(detailQuery.data.sourceMd);
    }
  }, [detailQuery.data, textTouched]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedText(text), LINT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  const check = useMemo(() => {
    const data = detailQuery.data;
    if (data === undefined || debouncedText === null) return null;
    const wrapped = wrapSingleQuestionMd(data.unitId, debouncedText);
    const { parsed, issues } = lintDocument(wrapped, {
      unitId: data.unitId,
      questionStartNumber: data.order + 1,
    });
    const local = shiftLintIssuesToFragment(
      issues,
      SINGLE_QUESTION_PREFIX_LINES,
    );
    const questions = parsed.units.flatMap((unit) => unit.questions);
    const extra: LintIssue[] = [];
    if (
      questions.length === 0 &&
      !local.some((issue) => issue.code === "PRACTICE_NO_QUESTIONS")
    ) {
      extra.push(
        warn(
          1,
          "未解析出任何题目：请保留完整的 ::::question 容器（含题干与结束围栏 ::::）",
        ),
      );
    } else if (questions.length > 1) {
      extra.push(
        warn(
          1,
          `一次只能编辑一道题（当前解析出 ${questions.length} 道）；如需新增题目请走导入`,
        ),
      );
    } else if (questions[0]?.id !== data.id) {
      extra.push(
        warn(
          1,
          `题目 id 不可变（原 id「${data.id}」，当前解析出「${questions[0]?.id}」）；如需新增题目请走导入`,
        ),
      );
    }
    const all = [...local, ...extra];
    return {
      questions,
      issues: all,
      hasError:
        issues.some((issue) => issue.level === "error") ||
        questions.length !== 1 ||
        questions[0]?.id !== data.id,
      wrapped,
    };
  }, [detailQuery.data, debouncedText]);

  const saveMutation = useMutation({
    mutationFn: () => updateQuestion(questionId, { sourceMd: text }, unitId),
    onSuccess: (result) => {
      setServerIssues(null);
      setServerError(null);
      void queryClient.invalidateQueries({ queryKey: contentTreeKey });
      void queryClient.invalidateQueries({ queryKey: ["teacher", "library"] });
      void queryClient.invalidateQueries({
        queryKey: questionKey,
      });
      setSavedHint(`已保存为 v${result.version}（题目 id 不变）`);
    },
    onError: (err) => {
      setSavedHint(null);
      if (err instanceof ApiError && err.code === "LINT_ERROR") {
        setServerIssues(parseApiIssues(err.extra));
        setServerError(err.message);
        return;
      }
      setServerIssues(null);
      setServerError(
        err instanceof Error ? err.message : "保存失败，请稍后重试",
      );
    },
  });

  const displayedIssues = serverIssues ?? check?.issues ?? [];
  const diagnostics = useMemo(
    () => lintIssuesToDiagnostics(displayedIssues, text),
    [displayedIssues, text],
  );

  const canSave = check !== null && !check.hasError && !saveMutation.isPending;

  return (
    <Sheet open onOpenChange={(open) => (open ? undefined : onClose())}>
      <SheetContent className="flex w-full flex-col gap-0 sm:max-w-4xl">
        <SheetHeader className="border-b border-[var(--border-hairline)] pb-3">
          <SheetTitle className="flex items-center gap-2 text-base">
            <PencilLine aria-hidden className="size-4 text-primary" />
            编辑题目
          </SheetTitle>
          <SheetDescription className="font-mono text-xs break-all">
            {questionId}
          </SheetDescription>
        </SheetHeader>

        {detailQuery.isPending ? <SheetLoading /> : null}
        {detailQuery.isError ? (
          <SheetError
            message={
              detailQuery.error instanceof Error
                ? detailQuery.error.message
                : "加载失败"
            }
            onRetry={() => void detailQuery.refetch()}
          />
        ) : null}

        {detailQuery.data !== undefined ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-0 lg:grid-cols-2">
              <div className="flex min-h-0 flex-col overflow-hidden border-r-0 border-[var(--border-hairline)] lg:border-r">
                <p className="shrink-0 border-b border-[var(--border-hairline)] bg-muted/35 px-3.5 py-2 text-xs font-medium text-muted-foreground">
                  题目源码（编辑后自动校验）
                </p>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <MarkdownEditor
                    value={text}
                    onChange={(value) => {
                      setText(value);
                      setTextTouched(true);
                      setSavedHint(null);
                      setServerIssues(null);
                      setServerError(null);
                    }}
                    diagnostics={diagnostics}
                  />
                </div>
              </div>
              <div className="flex min-h-0 flex-col overflow-hidden">
                <p className="shrink-0 border-b border-[var(--border-hairline)] bg-muted/35 px-3.5 py-2 text-xs font-medium text-muted-foreground">
                  实时渲染预览（题干 / 提示 / 详解）
                </p>
                <div className="min-h-0 flex-1 overflow-y-auto p-4">
                  <div className="mx-auto max-w-2xl">
                    <RichMarkdown
                      source={
                        check?.wrapped ??
                        wrapSingleQuestionMd(detailQuery.data.unitId, text)
                      }
                    />
                  </div>
                </div>
              </div>
            </div>

            {serverError !== null ? (
              <p
                role="alert"
                className="flex items-start gap-2 border-t border-[var(--border-hairline)] bg-destructive/5 px-4 py-2.5 text-sm text-destructive"
              >
                <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
                {serverError}
              </p>
            ) : null}
            {displayedIssues.length > 0 ? (
              <div className="max-h-56 shrink-0 overflow-y-auto border-t border-[var(--border-hairline)] px-4 pb-3">
                <ErrorPanel
                  path={filenameOf("题目", questionId)}
                  markdown={text}
                  issues={displayedIssues}
                />
              </div>
            ) : null}

            <div className="flex shrink-0 flex-wrap items-center gap-3 border-t border-[var(--border-hairline)] bg-muted/20 px-4 py-3">
              <Button
                busy={saveMutation.isPending}
                type="button"
                className="min-h-11 px-5"
                disabled={!canSave}
                onClick={() => {
                  setServerError(null);
                  setServerIssues(null);
                  saveMutation.mutate();
                }}
              >
                <Save aria-hidden />
                保存
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 px-4"
                onClick={onClose}
                disabled={saveMutation.isPending}
              >
                关闭
              </Button>
              {savedHint !== null ? (
                <p
                  role="status"
                  className="text-sm text-emerald-600 dark:text-emerald-400"
                >
                  {savedHint}
                </p>
              ) : null}
              {check?.hasError ? (
                <p className="text-sm text-destructive" role="alert">
                  存在错误或题数/id 不符，修正后才能保存。
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

export interface LectureEditSheetProps {
  lectureId: string;
  onClose: () => void;
}

export function LectureEditSheet({
  lectureId,
  onClose,
}: LectureEditSheetProps) {
  const { fetchLectureDetail, updateLecture } = usePortalClients();

  const queryClient = useQueryClient();
  const detailQuery = useQuery({
    queryKey: ["teacher", "lecture", lectureId] as const,
    queryFn: () => fetchLectureDetail(lectureId),
    retry: false,
  });

  const [text, setText] = useState("");
  const [textTouched, setTextTouched] = useState(false);
  const [debouncedText, setDebouncedText] = useState<string | null>(null);
  const [serverIssues, setServerIssues] = useState<LintIssue[] | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [savedHint, setSavedHint] = useState<string | null>(null);

  useEffect(() => {
    if (detailQuery.data !== undefined && !textTouched) {
      setText(detailQuery.data.markdown);
      setDebouncedText(detailQuery.data.markdown);
    }
  }, [detailQuery.data, textTouched]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedText(text), LINT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  const check = useMemo(() => {
    const data = detailQuery.data;
    if (data === undefined || debouncedText === null) return null;
    const wrapped = wrapLectureMd(debouncedText, data.kind);
    const { parsed, issues } = lintDocument(wrapped);
    const local = shiftLintIssuesToFragment(issues, LECTURE_PREFIX_LINES);
    const extra: LintIssue[] = [];
    if (parsed.lectures.length === 0) {
      extra.push(
        warn(1, "讲义必须以「# 标题」开头（标题从第一个一级标题自动提取）"),
      );
    } else if (parsed.lectures.length > 1) {
      extra.push(
        warn(
          1,
          `讲义只能包含一个一级标题（当前解析出 ${parsed.lectures.length} 篇）；如需多篇讲义请走导入`,
        ),
      );
    }
    return {
      title: parsed.lectures[0]?.title,
      issues: [...local, ...extra],
      hasError:
        issues.some((issue) => issue.level === "error") ||
        parsed.lectures.length !== 1,
      wrapped,
    };
  }, [detailQuery.data, debouncedText]);

  const saveMutation = useMutation({
    mutationFn: () => updateLecture(lectureId, { markdown: text }),
    onSuccess: (result) => {
      setServerIssues(null);
      setServerError(null);
      void queryClient.invalidateQueries({ queryKey: contentTreeKey });
      void queryClient.invalidateQueries({ queryKey: ["teacher", "library"] });
      void queryClient.invalidateQueries({
        queryKey: ["teacher", "lecture", lectureId],
      });
      setSavedHint(`已保存：标题「${result.title}」`);
    },
    onError: (err) => {
      setSavedHint(null);
      if (err instanceof ApiError && err.code === "LINT_ERROR") {
        setServerIssues(parseApiIssues(err.extra));
        setServerError(err.message);
        return;
      }
      setServerIssues(null);
      setServerError(
        err instanceof Error ? err.message : "保存失败，请稍后重试",
      );
    },
  });

  const displayedIssues = serverIssues ?? check?.issues ?? [];
  const diagnostics = useMemo(
    () => lintIssuesToDiagnostics(displayedIssues, text),
    [displayedIssues, text],
  );

  const canSave = check !== null && !check.hasError && !saveMutation.isPending;

  return (
    <Sheet open onOpenChange={(open) => (open ? undefined : onClose())}>
      <SheetContent className="flex w-full flex-col gap-0 sm:max-w-4xl">
        <SheetHeader className="border-b border-[var(--border-hairline)] pb-3">
          <SheetTitle className="flex items-center gap-2 text-base">
            <PencilLine aria-hidden className="size-4 text-primary" />
            编辑讲义
          </SheetTitle>
          <SheetDescription className="text-xs">
            {detailQuery.data?.title ?? lectureId}
            {check?.title !== undefined &&
            check.title !== detailQuery.data?.title
              ? ` → 保存后标题变为「${check.title}」`
              : ""}
          </SheetDescription>
        </SheetHeader>

        {detailQuery.isPending ? <SheetLoading /> : null}
        {detailQuery.isError ? (
          <SheetError
            message={
              detailQuery.error instanceof Error
                ? detailQuery.error.message
                : "加载失败"
            }
            onRetry={() => void detailQuery.refetch()}
          />
        ) : null}

        {detailQuery.data !== undefined ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-0 lg:grid-cols-2">
              <div className="flex min-h-0 flex-col overflow-hidden lg:border-r lg:border-[var(--border-hairline)]">
                <p className="shrink-0 border-b border-[var(--border-hairline)] bg-muted/35 px-3.5 py-2 text-xs font-medium text-muted-foreground">
                  讲义原文（首个一级标题为讲义名
                  {detailQuery.data.kind === "lesson"
                    ? "；题块按讲练语境校验，题目内容请在题库编辑"
                    : ""}
                  ）
                </p>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <MarkdownEditor
                    value={text}
                    onChange={(value) => {
                      setText(value);
                      setTextTouched(true);
                      setSavedHint(null);
                      setServerIssues(null);
                      setServerError(null);
                    }}
                    diagnostics={diagnostics}
                  />
                </div>
              </div>
              <div className="flex min-h-0 flex-col overflow-hidden">
                <p className="shrink-0 border-b border-[var(--border-hairline)] bg-muted/35 px-3.5 py-2 text-xs font-medium text-muted-foreground">
                  实时渲染预览
                </p>
                <div className="min-h-0 flex-1 overflow-y-auto p-4">
                  <div className="mx-auto max-w-2xl">
                    <RichMarkdown
                      source={
                        check?.wrapped ??
                        wrapLectureMd(text, detailQuery.data.kind)
                      }
                      questionPlaceholder={
                        detailQuery.data.kind === "lesson" || undefined
                      }
                    />
                  </div>
                </div>
              </div>
            </div>

            {serverError !== null ? (
              <p
                role="alert"
                className="flex items-start gap-2 border-t border-[var(--border-hairline)] bg-destructive/5 px-4 py-2.5 text-sm text-destructive"
              >
                <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
                {serverError}
              </p>
            ) : null}
            {displayedIssues.length > 0 ? (
              <div className="max-h-56 shrink-0 overflow-y-auto border-t border-[var(--border-hairline)] px-4 pb-3">
                <ErrorPanel
                  path={filenameOf("讲义", lectureId)}
                  markdown={text}
                  issues={displayedIssues}
                />
              </div>
            ) : null}

            <div className="flex shrink-0 flex-wrap items-center gap-3 border-t border-[var(--border-hairline)] bg-muted/20 px-4 py-3">
              <Button
                busy={saveMutation.isPending}
                type="button"
                className="min-h-11 px-5"
                disabled={!canSave}
                onClick={() => {
                  setServerError(null);
                  setServerIssues(null);
                  saveMutation.mutate();
                }}
              >
                <Save aria-hidden />
                保存
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 px-4"
                onClick={onClose}
                disabled={saveMutation.isPending}
              >
                关闭
              </Button>
              {detailQuery.data !== undefined ? (
                <PublishConfirmDialog
                  kind="lecture"
                  id={lectureId}
                  title={detailQuery.data.title}
                />
              ) : null}
              {savedHint !== null ? (
                <p
                  role="status"
                  className="text-sm text-emerald-600 dark:text-emerald-400"
                >
                  {savedHint}
                </p>
              ) : null}
              {check?.hasError ? (
                <p className="text-sm text-destructive" role="alert">
                  存在错误或 H1 数量不符，修正后才能保存。
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function SheetLoading() {
  return (
    <div
      aria-live="polite"
      className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-muted-foreground"
    >
      <Loader2 aria-hidden className="size-6 animate-spin" />
      <p className="text-sm">正在加载原文…</p>
    </div>
  );
}

function SheetError({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <CircleAlert aria-hidden className="size-8 text-destructive" />
      <p className="text-sm font-medium text-destructive">原文加载失败</p>
      <p className="max-w-sm text-xs break-all text-muted-foreground">
        {message}
      </p>
      <Button variant="outline" className="min-h-11 px-6" onClick={onRetry}>
        重试
      </Button>
    </div>
  );
}
