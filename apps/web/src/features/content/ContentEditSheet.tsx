import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { LintIssue } from "@tutor/contract";
import {
  LECTURE_PREFIX_LINES, lintDocument, SINGLE_QUESTION_PREFIX_LINES,
  shiftLintIssuesToFragment, wrapLectureMd, wrapSingleQuestionMd,
} from "@tutor/md-dsl";
import { CircleAlert, Loader2, PencilLine, Save } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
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

function warn(line: number, message: string): LintIssue {
  return { level: "warning", line, column: 1, code: "EDIT_CHECK", message };
}

interface EditCheckResult {
  readonly issues: LintIssue[];
  readonly hasError: boolean;
  readonly wrapped: string;
}

function useDebouncedEditSession<TResult>(options: {
  initialText: string | undefined;
  submitFn: (text: string) => Promise<TResult>;
  formatSavedHint: (result: TResult) => string;
  invalidateKeys: readonly (readonly unknown[])[];
}) {
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const [textTouched, setTextTouched] = useState(false);
  const [debouncedText, setDebouncedText] = useState<string | null>(null);
  const [serverIssues, setServerIssues] = useState<LintIssue[] | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [savedHint, setSavedHint] = useState<string | null>(null);

  useEffect(() => {
    if (options.initialText !== undefined && !textTouched) {
      setText(options.initialText);
      setDebouncedText(options.initialText);
    }
  }, [options.initialText, textTouched]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedText(text), LINT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  const saveMutation = useMutation({
    mutationFn: () => options.submitFn(text),
    onSuccess: (result) => {
      setServerIssues(null);
      setServerError(null);
      for (const queryKey of options.invalidateKeys) {
        void queryClient.invalidateQueries({ queryKey });
      }
      setSavedHint(options.formatSavedHint(result));
    },
    onError: (err) => {
      setSavedHint(null);
      if (err instanceof ApiError && err.code === "LINT_ERROR") {
        setServerIssues(parseApiIssues(err.extra));
        setServerError(err.message);
        return;
      }
      setServerIssues(null);
      setServerError(err instanceof Error ? err.message : "保存失败，请稍后重试");
    },
  });

  return {
    text,
    debouncedText,
    serverIssues,
    serverError,
    savedHint,
    saving: saveMutation.isPending,
    handleEditorChange(next: string): void {
      setText(next);
      setTextTouched(true);
      setSavedHint(null);
      setServerIssues(null);
      setServerError(null);
    },
    triggerSave(): void {
      setServerError(null);
      setServerIssues(null);
      saveMutation.mutate();
    },
  };
}

function ContentSplitEditShell({
  title,
  description,
  descriptionClassName,
  query,
  editorCaption,
  previewCaption,
  fallbackPreview,
  questionPlaceholder,
  errorFilePath,
  validationErrorMessage,
  check,
  session,
  onClose,
  extraFooterActions,
}: {
  title: string;
  description: string;
  descriptionClassName: string;
  query: { data: unknown; isPending: boolean; isError: boolean; error: unknown; refetch: () => unknown };
  editorCaption: string;
  previewCaption: string;
  fallbackPreview: string;
  questionPlaceholder?: boolean | undefined;
  errorFilePath: string;
  validationErrorMessage: string;
  check: EditCheckResult | null;
  session: ReturnType<typeof useDebouncedEditSession>;
  onClose: () => void;
  extraFooterActions?: ReactNode;
}) {
  const issues = session.serverIssues ?? check?.issues ?? [];
  const diagnostics = useMemo(() => lintIssuesToDiagnostics(issues, session.text), [issues, session.text]);
  const canSave = check !== null && !check.hasError && !session.saving;

  return (
    <Sheet open onOpenChange={(open) => (open ? undefined : onClose())}>
      <SheetContent className="flex w-full flex-col gap-0 sm:max-w-4xl">
        <SheetHeader className="border-b border-[var(--border-hairline)] pb-3">
          <SheetTitle className="flex items-center gap-2 text-base">
            <PencilLine aria-hidden className="size-4 text-primary" />
            {title}
          </SheetTitle>
          <SheetDescription className={descriptionClassName}>{description}</SheetDescription>
        </SheetHeader>

        {query.isPending && (
          <div aria-live="polite" className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-muted-foreground">
            <Loader2 aria-hidden className="size-6 animate-spin" />
            <p className="text-sm">正在加载原文…</p>
          </div>
        )}

        {query.isError && (
          <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
            <CircleAlert aria-hidden className="size-8 text-destructive" />
            <p className="text-sm font-medium text-destructive">原文加载失败</p>
            <p className="max-w-sm text-xs break-all text-muted-foreground">
              {query.error instanceof Error ? query.error.message : "加载失败"}
            </p>
            <Button variant="outline" className="min-h-11 px-6" onClick={() => void query.refetch()}>
              重试
            </Button>
          </div>
        )}

        {query.data !== undefined && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-0 lg:grid-cols-2">
              <div className="flex min-h-0 flex-col overflow-hidden border-r-0 border-[var(--border-hairline)] lg:border-r">
                <p className="shrink-0 border-b border-[var(--border-hairline)] bg-muted/35 px-3.5 py-2 text-xs font-medium text-muted-foreground">
                  {editorCaption}
                </p>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <MarkdownEditor value={session.text} onChange={session.handleEditorChange} diagnostics={diagnostics} />
                </div>
              </div>
              <div className="flex min-h-0 flex-col overflow-hidden">
                <p className="shrink-0 border-b border-[var(--border-hairline)] bg-muted/35 px-3.5 py-2 text-xs font-medium text-muted-foreground">
                  {previewCaption}
                </p>
                <div className="min-h-0 flex-1 overflow-y-auto p-4">
                  <div className="mx-auto max-w-2xl">
                    <RichMarkdown source={check?.wrapped ?? fallbackPreview} questionPlaceholder={questionPlaceholder} />
                  </div>
                </div>
              </div>
            </div>

            {session.serverError !== null && (
              <p role="alert" className="flex items-start gap-2 border-t border-[var(--border-hairline)] bg-destructive/5 px-4 py-2.5 text-sm text-destructive">
                <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
                {session.serverError}
              </p>
            )}
            {issues.length > 0 && (
              <div className="max-h-56 shrink-0 overflow-y-auto border-t border-[var(--border-hairline)] px-4 pb-3">
                <ErrorPanel path={errorFilePath} markdown={session.text} issues={issues} />
              </div>
            )}

            <div className="flex shrink-0 flex-wrap items-center gap-3 border-t border-[var(--border-hairline)] bg-muted/20 px-4 py-3">
              <Button busy={session.saving} type="button" className="min-h-11 px-5" disabled={!canSave} onClick={session.triggerSave}>
                <Save aria-hidden />
                保存
              </Button>
              <Button type="button" variant="outline" className="min-h-11 px-4" onClick={onClose} disabled={session.saving}>
                关闭
              </Button>
              {extraFooterActions}
              {session.savedHint !== null && (
                <p role="status" className="text-sm text-emerald-600 dark:text-emerald-400">{session.savedHint}</p>
              )}
              {check?.hasError && (
                <p className="text-sm text-destructive" role="alert">{validationErrorMessage}</p>
              )}
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

export function QuestionEditSheet({
  questionId, unitId, onClose,
}: {
  questionId: string;
  unitId?: string;
  onClose: () => void;
}) {
  const { fetchQuestionDetail, updateQuestion } = usePortalClients();
  const questionKey = ["teacher", "question", questionId, unitId ?? null] as const;

  const detailQuery = useQuery({
    queryKey: questionKey,
    queryFn: () => (unitId === undefined ? fetchQuestionDetail(questionId) : fetchQuestionDetail(questionId, unitId)),
    retry: false,
  });

  const session = useDebouncedEditSession({
    initialText: detailQuery.data?.sourceMd,
    submitFn: (sourceMd) => updateQuestion(questionId, { sourceMd }, unitId),
    formatSavedHint: (result) => `已保存为 v${result.version}（题目 id 不变）`,
    invalidateKeys: [contentTreeKey, ["teacher", "library"], questionKey],
  });

  const check = useMemo(() => {
    const data = detailQuery.data;
    if (data === undefined || session.debouncedText === null) return null;
    const wrapped = wrapSingleQuestionMd(data.unitId, session.debouncedText);
    const { parsed, issues } = lintDocument(wrapped, { unitId: data.unitId, questionStartNumber: data.order + 1 });
    const local = shiftLintIssuesToFragment(issues, SINGLE_QUESTION_PREFIX_LINES);
    const questions = parsed.units.flatMap((unit) => unit.questions);
    const extra: LintIssue[] = [];
    if (questions.length === 0 && !local.some((issue) => issue.code === "PRACTICE_NO_QUESTIONS")) {
      extra.push(warn(1, "未解析出任何题目：请保留完整的 ::::question 容器（含题干与结束围栏 ::::）"));
    } else if (questions.length > 1) {
      extra.push(warn(1, `一次只能编辑一道题（当前解析出 ${questions.length} 道）；如需新增题目请走导入`));
    } else if (questions[0]?.id !== data.id) {
      extra.push(warn(1, `题目 id 不可变（原 id「${data.id}」，当前解析出「${questions[0]?.id}」）；如需新增题目请走导入`));
    }
    return {
      issues: [...local, ...extra],
      hasError: issues.some((issue) => issue.level === "error") || questions.length !== 1 || questions[0]?.id !== data.id,
      wrapped,
    };
  }, [detailQuery.data, session.debouncedText]);

  return (
    <ContentSplitEditShell
      title="编辑题目"
      description={questionId}
      descriptionClassName="font-mono text-xs break-all"
      query={detailQuery}
      editorCaption="题目源码（编辑后自动校验）"
      previewCaption="实时渲染预览（题干 / 提示 / 详解）"
      fallbackPreview={detailQuery.data ? wrapSingleQuestionMd(detailQuery.data.unitId, session.text) : ""}
      errorFilePath={`题目-${questionId}.md`}
      validationErrorMessage="存在错误或题数/id 不符，修正后才能保存。"
      check={check}
      session={session}
      onClose={onClose}
    />
  );
}

export function LectureEditSheet({ lectureId, onClose }: { lectureId: string; onClose: () => void }) {
  const { fetchLectureDetail, updateLecture } = usePortalClients();
  const lectureKey = ["teacher", "lecture", lectureId] as const;

  const detailQuery = useQuery({
    queryKey: lectureKey,
    queryFn: () => fetchLectureDetail(lectureId),
    retry: false,
  });

  const session = useDebouncedEditSession({
    initialText: detailQuery.data?.markdown,
    submitFn: (markdown) => updateLecture(lectureId, { markdown }),
    formatSavedHint: (result) => `已保存：标题「${result.title}」`,
    invalidateKeys: [contentTreeKey, ["teacher", "library"], lectureKey],
  });

  const check = useMemo(() => {
    const data = detailQuery.data;
    if (data === undefined || session.debouncedText === null) return null;
    const wrapped = wrapLectureMd(session.debouncedText, data.kind);
    const { parsed, issues } = lintDocument(wrapped);
    const local = shiftLintIssuesToFragment(issues, LECTURE_PREFIX_LINES);
    const extra: LintIssue[] = [];
    if (parsed.lectures.length === 0) {
      extra.push(warn(1, "讲义必须以「# 标题」开头（标题从第一个一级标题自动提取）"));
    } else if (parsed.lectures.length > 1) {
      extra.push(warn(1, `讲义只能包含一个一级标题（当前解析出 ${parsed.lectures.length} 篇）；如需多篇讲义请走导入`));
    }
    return {
      title: parsed.lectures[0]?.title,
      issues: [...local, ...extra],
      hasError: issues.some((issue) => issue.level === "error") || parsed.lectures.length !== 1,
      wrapped,
    };
  }, [detailQuery.data, session.debouncedText]);

  const baseTitle = detailQuery.data?.title ?? lectureId;
  const description =
    check?.title !== undefined && check.title !== detailQuery.data?.title
      ? `${baseTitle} → 保存后标题变为「${check.title}」`
      : baseTitle;

  return (
    <ContentSplitEditShell
      title="编辑讲义"
      description={description}
      descriptionClassName="text-xs"
      query={detailQuery}
      editorCaption={`讲义原文（首个一级标题为讲义名${detailQuery.data?.kind === "lesson" ? "；题块按讲练语境校验，题目内容请在题库编辑" : ""}）`}
      previewCaption="实时渲染预览"
      fallbackPreview={detailQuery.data ? wrapLectureMd(session.text, detailQuery.data.kind) : ""}
      questionPlaceholder={detailQuery.data?.kind === "lesson" || undefined}
      errorFilePath={`讲义-${lectureId}.md`}
      validationErrorMessage="存在错误或 H1 数量不符，修正后才能保存。"
      check={check}
      session={session}
      onClose={onClose}
      extraFooterActions={
        detailQuery.data !== undefined ? (
          <PublishConfirmDialog kind="lecture" id={lectureId} title={detailQuery.data.title} />
        ) : null
      }
    />
  );
}
