import { useMutation, useQueryClient } from "@tanstack/react-query";
import type {
  ImportCommitRequest,
  ImportPreviewData,
  ImportPreviewRequest,
  LintIssue,
} from "@tutor/contract";
import {
  ArrowLeft,
  ArrowLeftRight,
  CircleAlert,
  Images,
  Loader2,
  RefreshCw,
} from "lucide-react";
import type { ReactNode } from "react";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router";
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
import { ActionsPanel } from "@/features/content/ActionsPanel";
import { parseApiIssues } from "@/features/content/api-issues";
import { contentTreeKey } from "@/features/content/content-queries";
import { ErrorPanel } from "@/features/content/ErrorPanel";
import { StatsBar } from "@/features/content/ImportStatsBar";
import { lintIssuesToDiagnostics } from "@/features/content/lint-diagnostics";
import { MarkdownEditor } from "@/features/content/MarkdownEditor";
import {
  libraryInvalidations,
  useLibraryFolders,
  useLibraryLectures,
} from "@/features/library/library-queries";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import {
  usePortalClients,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
import { ApiError } from "@/lib/api-response";
import { formatRelativeTime } from "@/lib/time";
import type { ImportMediaSummary, ImportOptions } from "./import-file-intake";

const REPREVIEW_DEBOUNCE_MS = 400;

export interface SingleImportPreviewProps {
  readonly input: {
    readonly markdown: string;
    readonly filename: string;
    readonly path: string;
  };
  readonly options: ImportOptions;
  readonly mediaSummary?: ImportMediaSummary | null;
  readonly onBack: () => void;
}

export function SingleImportPreview({
  input,
  options,
  mediaSummary = null,
  onBack,
}: SingleImportPreviewProps) {
  const { previewImport, commitImport } = usePortalClients();
  const routes = usePortalRoutes();

  const [text, setText] = useState(input.markdown);
  const previewText = useDeferredValue(text);
  const [preview, setPreview] = useState<ImportPreviewData | null>(null);
  const [previewPending, setPreviewPending] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [commitIssues, setCommitIssues] = useState<LintIssue[] | null>(null);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [filename, setFilename] = useState(input.filename);
  const [replaceLectureId, setReplaceLectureId] = useState<string | null>(null);
  const [replaceConfirmOpen, setReplaceConfirmOpen] = useState(false);

  const editorScrollRef = useRef<HTMLDivElement>(null);
  const seqRef = useRef(0);
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const buildSharedBody = useCallback(
    (md: string, name: string): ImportPreviewRequest => ({
      markdown: md,
      filename: name,
      ...(options.folderId !== null ? { folderId: options.folderId } : {}),
      ...(input.path.length > 0 ? { sourcePath: input.path } : {}),
      ...(replaceLectureId !== null ? { replaceLectureId } : {}),
    }),
    [input.path, options.folderId, replaceLectureId],
  );

  const runPreview = useCallback(
    async (md: string, name: string) => {
      if (md.trim().length === 0) {
        setPreview(null);
        setPreviewError(null);
        return;
      }
      seqRef.current += 1;
      const seq = seqRef.current;
      setPreviewPending(true);
      try {
        const data = await previewImport(buildSharedBody(md, name));
        if (seq !== seqRef.current) return;
        setPreview(data);
        setPreviewError(null);
        setCommitIssues(null);
      } catch (err) {
        if (seq !== seqRef.current) return;
        setPreview(null);
        setPreviewError(
          err instanceof Error ? err.message : "预览失败，请稍后重试",
        );
      } finally {
        if (seq === seqRef.current) setPreviewPending(false);
      }
    },
    [buildSharedBody, previewImport],
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void runPreview(text, filename);
    }, REPREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text, filename, runPreview]);

  const commitMutation = useMutation({
    mutationFn: commitImport,
    onSuccess: (report) => {
      void queryClient.invalidateQueries({ queryKey: contentTreeKey });
      void queryClient.invalidateQueries({
        queryKey: libraryInvalidations.listsPrefix,
      });
      navigate(routes.management("library"), {
        state: {
          importSuccess:
            report.kind === "lesson"
              ? `导入完成：讲练页 ${report.lectures.length} 篇（新增 ${report.lectures.filter((l) => l.inserted).length} / 更新 ${report.lectures.filter((l) => l.updated).length}），随堂练习题新增 ${report.questions.inserted} / 更新 ${report.questions.updated}。`
              : `导入完成：单元 ${report.units.length} 个（新增 ${report.units.filter((u) => u.inserted).length} / 更新 ${report.units.filter((u) => u.updated).length}），讲义 ${report.lectures.length} 篇，题目新增 ${report.questions.inserted} / 更新 ${report.questions.updated}。`,
        },
      });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === "LINT_ERROR") {
        setCommitIssues(parseApiIssues(err.extra));
        setCommitError(err.message);
        return;
      }
      setCommitError(
        err instanceof Error ? err.message : "导入失败，请稍后重试",
      );
    },
  });

  const issues = preview?.issues ?? [];
  const hasError = issues.some((i) => i.level === "error");
  const displayedIssues = commitIssues ?? issues;
  const diagnostics = useMemo(
    () => lintIssuesToDiagnostics(displayedIssues, text),
    [displayedIssues, text],
  );

  const canCommit =
    preview !== null &&
    !hasError &&
    !previewPending &&
    previewError === null &&
    !commitMutation.isPending &&
    text.trim().length > 0 &&
    filename.trim().length > 0;

  const createsLecture =
    preview !== null &&
    (preview.summary.kind ?? "practice") === "lesson" &&
    preview.actions.some((action) => action.kind === "createLecture");
  const showReplaceSelector = createsLecture || replaceLectureId !== null;

  function buildCommitRequest(): ImportCommitRequest {
    return {
      ...buildSharedBody(text, filename),
      ...(options.addToCourse !== undefined
        ? { addToCourse: options.addToCourse }
        : {}),
    };
  }

  function jumpToLine(line: number): void {
    const container = editorScrollRef.current;
    if (!container) return;
    const cmLines = container.querySelectorAll(".cm-line");
    const target = cmLines[Math.max(0, line - 1)];
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    const textarea = container.querySelector("textarea");
    if (textarea instanceof HTMLTextAreaElement) {
      textarea.focus();
    }
  }

  return (
    <div className="mt-2">
      <StatsBar
        preview={preview}
        pending={previewPending}
        error={previewError}
        onRetry={() => void runPreview(text, filename)}
      />

      <ImportMediaSummaryCard summary={mediaSummary} />

      {previewError !== null && (
        <p
          role="alert"
          className="mt-3 flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-sm text-destructive"
        >
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          {previewError}
        </p>
      )}

      <div className="mt-3 grid grid-cols-1 gap-3.5 lg:grid-cols-2">
        <div className="flex h-[65vh] flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]">
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-[var(--border-hairline)] bg-muted/35 px-3.5 py-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">
              原文编辑（实时语法标注，修改后自动重校验）
            </span>
            {input.path.length > 0 ? (
              <span
                className="min-w-0 max-w-64 truncate font-mono"
                title={input.path}
              >{` · ${input.path}`}</span>
            ) : null}
            <span className="flex items-center gap-1.5">
              <Input
                aria-label="导入文件名"
                value={filename}
                onChange={(e) => setFilename(e.target.value)}
                placeholder="文件名.md"
                className="h-8 w-44 bg-card text-xs"
              />
              文件名可改
            </span>
            <span
              title="文件名用于导入留档显示；单元 / 讲义的实际存储标题以文档开头元数据为准，可在下方编辑器修改"
              className="ml-auto cursor-help underline decoration-dotted underline-offset-2"
            >
              存储标题取自文档头部元数据
            </span>
          </div>
          <div ref={editorScrollRef} className="min-h-0 flex-1 overflow-y-auto">
            <MarkdownEditor
              value={text}
              onChange={setText}
              diagnostics={diagnostics}
            />
          </div>
        </div>
        <div className="flex h-[65vh] flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]">
          <p className="shrink-0 border-b border-[var(--border-hairline)] bg-muted/35 px-3.5 py-2 text-xs font-medium text-foreground">
            学生侧渲染预览
          </p>
          <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
            <div className="mx-auto max-w-3xl" aria-busy={previewText !== text}>
              <RichMarkdown source={previewText} />
            </div>
          </div>
        </div>
      </div>

      {preview !== null ? <ActionsPanel preview={preview} /> : null}

      {showReplaceSelector ? (
        <ReplaceLectureSelector
          selectedId={replaceLectureId}
          onSelect={setReplaceLectureId}
        />
      ) : null}

      {displayedIssues.length > 0 ? (
        <ErrorPanel
          path={input.path}
          markdown={text}
          issues={displayedIssues}
          onJumpToLine={jumpToLine}
        />
      ) : null}

      <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-[var(--border-hairline)] pt-3 pb-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-10 px-4 pointer-coarse:min-h-11"
          onClick={() => {
            onBack();
            setCommitIssues(null);
            setCommitError(null);
          }}
        >
          <ArrowLeft aria-hidden />
          返回重新选择
        </Button>
        <Button
          type="button"
          className="min-h-10 px-6 pointer-coarse:min-h-11"
          disabled={!canCommit}
          onClick={() => {
            setCommitError(null);
            if (replaceLectureId !== null) {
              setReplaceConfirmOpen(true);
              return;
            }
            commitMutation.mutate(buildCommitRequest());
          }}
        >
          {commitMutation.isPending ? (
            <>
              <Loader2 aria-hidden className="animate-spin" />
              正在导入…
            </>
          ) : (
            "确认导入"
          )}
        </Button>
        {hasError ? (
          <p className="text-sm text-destructive" role="alert">
            文档存在错误级问题，请先修正（或复制错误给 AI 帮忙修）。
          </p>
        ) : null}
        {commitError !== null && !hasError ? (
          <p className="text-sm text-destructive" role="alert">
            {commitError}
          </p>
        ) : null}
      </div>

      <Dialog open={replaceConfirmOpen} onOpenChange={setReplaceConfirmOpen}>
        <DialogContent className="max-w-md gap-0 p-4">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              <ArrowLeftRight
                aria-hidden
                className="size-4 text-muted-foreground"
              />
              确认替换讲练页
            </DialogTitle>
          </DialogHeader>
          <DialogDescription className="mt-2 leading-relaxed">
            将替换所选讲练页：旧随堂练习进回收站、已交卷与进行中作答不受影响、课程目录引用保留。
          </DialogDescription>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            替换后该页标题与正文以本文档为准（对应上方「更新讲练页」动作）。
          </p>
          <DialogFooter className="mt-3">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 px-4"
              onClick={() => setReplaceConfirmOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              className="min-h-11 px-4"
              onClick={() => {
                setReplaceConfirmOpen(false);
                commitMutation.mutate(buildCommitRequest());
              }}
            >
              确认替换
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export { StatsBar } from "@/features/content/ImportStatsBar";

export function ImportMediaSummaryCard({
  summary,
}: {
  readonly summary: ImportMediaSummary | null;
}) {
  if (
    summary === null ||
    (summary.imageCount === 0 &&
      summary.failed.length === 0 &&
      summary.unresolvedCount === 0)
  ) {
    return null;
  }
  return (
    <section
      aria-label="随行图片汇总"
      className="mt-3 rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-3 text-sm shadow-[var(--card-shadow)]"
    >
      <p className="flex items-center gap-1.5 font-medium tabular-nums">
        <Images aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        本批将导入 Markdown {summary.mdCount} 份，识别并自动上传关联图片{" "}
        {summary.imageCount} 张（成功 {summary.uploadedCount} / 失败{" "}
        {summary.failed.length}）。
      </p>
      {summary.failed.length > 0 ? (
        <ul className="mt-1.5 list-disc space-y-0.5 pl-8 text-xs text-destructive">
          {summary.failed.map((item) => (
            <li key={`${item.name}-${item.reason}`}>
              {item.name}：{item.reason}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
        {summary.unresolvedCount > 0
          ? `未配对或上传失败的引用 ${summary.unresolvedCount} 处将保持原样；预览时服务端会逐条核对引用的图片，缺失的将以警告提示（不影响导入其余内容）。`
          : "全部引用已替换为服务器路径。"}
      </p>
    </section>
  );
}

function ReplaceLectureSelector({
  selectedId,
  onSelect,
}: {
  readonly selectedId: string | null;
  readonly onSelect: (id: string | null) => void;
}) {
  const lecturesQuery = useLibraryLectures({});
  const foldersQuery = useLibraryFolders();
  const folderNameById = useMemo(
    () =>
      new Map(
        (foldersQuery.data?.folders ?? []).map((folder) => [
          folder.id,
          folder.name,
        ]),
      ),
    [foldersQuery.data],
  );
  const lessons = useMemo(
    () =>
      (lecturesQuery.data?.lectures ?? []).filter(
        (row) => row.kind === "lesson",
      ),
    [lecturesQuery.data],
  );
  const loadError = lecturesQuery.isError
    ? lecturesQuery.error
    : foldersQuery.error;

  let content: ReactNode;
  if (lecturesQuery.isPending || foldersQuery.isPending) {
    content = (
      <span className="flex items-center gap-2 text-muted-foreground">
        <Loader2 aria-hidden className="size-4 animate-spin" />
        正在加载讲练页列表…
      </span>
    );
  } else if (lecturesQuery.isError || foldersQuery.isError) {
    content = (
      <>
        <p role="alert" className="text-destructive">
          讲练页列表加载失败：
          {loadError instanceof Error ? loadError.message : "请稍后重试"}
        </p>
        <Button
          type="button"
          variant="outline"
          className="mt-2 min-h-10 w-fit px-3 text-xs pointer-coarse:min-h-11"
          onClick={() => {
            void lecturesQuery.refetch();
            void foldersQuery.refetch();
          }}
        >
          <RefreshCw aria-hidden />
          重试
        </Button>
      </>
    );
  } else if (lessons.length === 0) {
    content = (
      <p className="text-muted-foreground">
        库中还没有讲练页，本次将新建讲练页。
      </p>
    );
  } else {
    content = (
      <>
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <ArrowLeftRight
            aria-hidden
            className="size-4 shrink-0 text-primary"
          />
          替换既有讲练页
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          本文档将新建讲练页。若它是某页讲练页改名或调整后的重导，可指认要替换的既有讲练页：预览将变为「更新讲练页」并提示接管影响，提交时绑定该页更新（标题与正文以本文档为准）。
        </p>
        <label
          htmlFor="replace-lecture-select"
          className="mt-2 block text-sm font-medium"
        >
          替换目标
        </label>
        <Select
          value={selectedId ?? ""}
          onValueChange={(val) => onSelect(val === "" ? null : val)}
        >
          <SelectTrigger
            id="replace-lecture-select"
            aria-label="替换目标"
            className="min-h-11 w-full max-w-md"
          >
            <SelectValue placeholder="不替换（新建讲练页）" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="">不替换（新建讲练页）</SelectItem>
            {lessons.map((row) => (
              <SelectItem key={row.id} value={row.id}>
                {`${row.title} · ${row.folderId === null ? "未归类" : (folderNameById.get(row.folderId) ?? "未归类")} · ${formatRelativeTime(row.updatedAt)}`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </>
    );
  }
  return (
    <section
      aria-label="替换既有讲练页"
      className="mt-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-sm shadow-[var(--card-shadow)]"
    >
      {content}
    </section>
  );
}
