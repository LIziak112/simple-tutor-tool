import { useQueryClient } from "@tanstack/react-query";
import type {
  ImportBatchFilePreview,
  ImportCommitData,
  ImportPreviewBatchData,
} from "@tutor/contract";
import {
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Copy,
  Loader2,
  RefreshCw,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ActionsPanel,
  describeImportNames,
  formatImportAction,
} from "@/features/content/ActionsPanel";
import { contentTreeKey } from "@/features/content/content-queries";
import { ErrorPanel } from "@/features/content/ErrorPanel";
import { buildFixPrompt } from "@/features/content/error-prompt";
import { lintIssuesToDiagnostics } from "@/features/content/lint-diagnostics";
import { MarkdownEditor } from "@/features/content/MarkdownEditor";
import { useClipboardCopy } from "@/features/content/use-clipboard";
import { libraryInvalidations } from "@/features/library/library-queries";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import { randomUuid } from "@/lib/uuid";
import type {
  ImportMediaSummary,
  ImportOptions,
  PickedFile,
} from "./import-file-intake";
import { ImportMediaSummaryCard, StatsBar } from "./SingleImportPreview";

interface FileCommitState {
  readonly status: "pending" | "running" | "success" | "skipped" | "failed";
  readonly message?: string;
  readonly report?: ImportCommitData;
}

interface BatchReport {
  readonly success: number;
  readonly skipped: number;
  readonly failed: number;
}

export interface BatchImportPreviewProps {
  readonly files: readonly PickedFile[];
  readonly options: ImportOptions;
  readonly autoSubdir: boolean;
  readonly mediaSummary?: ImportMediaSummary | null;
  readonly onBack: () => void;
}

export function BatchImportPreview({
  files,
  options,
  autoSubdir,
  mediaSummary = null,
  onBack,
}: BatchImportPreviewProps) {
  const { previewImportBatch, commitImport } = usePortalClients();

  const [batchId] = useState(() => randomUuid());
  const [data, setData] = useState<ImportPreviewBatchData | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedPath, setExpandedPath] = useState<string | null>(null);
  const [commitStates, setCommitStates] = useState<
    Record<string, FileCommitState>
  >({});
  const [committing, setCommitting] = useState(false);
  const [report, setReport] = useState<BatchReport | null>(null);
  const markdownByPath = useMemo(
    () => new Map(files.map((file) => [file.path, file.markdown] as const)),
    [files],
  );
  const queryClient = useQueryClient();

  const runPreview = useCallback(async () => {
    setPending(true);
    setError(null);
    try {
      const result = await previewImportBatch({
        ...(options.folderId !== null ? { folderId: options.folderId } : {}),
        autoFolderBySubdir: autoSubdir,
        files: files.map((file) => ({
          path: file.path,
          markdown: file.markdown,
        })),
      });
      setData(result);
    } catch (err) {
      setData(null);
      setError(err instanceof Error ? err.message : "批量预览失败，请稍后重试");
    } finally {
      setPending(false);
    }
  }, [autoSubdir, files, options.folderId, previewImportBatch]);

  useEffect(() => {
    void runPreview();
  }, [runPreview]);

  function setFileState(path: string, state: FileCommitState): void {
    setCommitStates((prev) => ({ ...prev, [path]: state }));
  }

  async function handleCommitAll(): Promise<void> {
    if (data === null || committing) return;
    setCommitting(true);
    let success = 0;
    let skipped = 0;
    let failed = 0;
    for (const file of data.files) {
      if (file.hasError) {
        setFileState(file.path, {
          status: "skipped",
          message:
            file.conflicts.length > 0
              ? `跨文件冲突：${file.conflicts[0]?.message ?? ""}`
              : "文件存在 error 级问题，自动跳过",
        });
        skipped += 1;
        continue;
      }
      setFileState(file.path, { status: "running" });
      try {
        const result = await commitImport({
          markdown: markdownByPath.get(file.path) ?? "",
          filename: basenameOf(file.path),
          ...(file.folderToCreate && file.folderName !== null
            ? { folderName: file.folderName }
            : file.folderId !== null
              ? { folderId: file.folderId }
              : {}),
          sourcePath: file.path,
          batchId,
          ...(options.addToCourse !== undefined
            ? {
                addToCourse: {
                  ...options.addToCourse,
                  ...(options.courseAutoSubdir
                    ? {
                        folderPath: file.path
                          .replaceAll("\\", "/")
                          .split("/")
                          .slice(0, -1),
                      }
                    : {}),
                },
              }
            : {}),
        });
        setFileState(file.path, {
          status: "success",
          message: `单元 ${result.units.length} / 讲义 ${result.lectures.length}，题目新增 ${result.questions.inserted} / 更新 ${result.questions.updated}`,
          report: result,
        });
        success += 1;
      } catch (err) {
        setFileState(file.path, {
          status: "failed",
          message: err instanceof Error ? err.message : "导入失败，请稍后重试",
        });
        failed += 1;
      }
    }
    setReport({ success, skipped, failed });
    setCommitting(false);
    void queryClient.invalidateQueries({ queryKey: contentTreeKey });
    void queryClient.invalidateQueries({
      queryKey: libraryInvalidations.listsPrefix,
    });
  }

  function handleRepreview(): void {
    setCommitStates({});
    setReport(null);
    setExpandedPath(null);
    void runPreview();
  }

  const errorFiles = (data?.files ?? []).filter((file) => file.hasError);
  const clipboard = useClipboardCopy();
  const allPrompt =
    errorFiles.length > 0
      ? buildFixPrompt(
          errorFiles.map((file) => ({
            path: file.path,
            markdown: markdownByPath.get(file.path) ?? "",
            issues: file.preview.issues,
            conflicts: file.conflicts,
          })),
        )
      : "";
  const fallbackTextareaRef = useRef<HTMLTextAreaElement>(null);

  function handleSelectAll(): void {
    fallbackTextareaRef.current?.focus();
    fallbackTextareaRef.current?.select();
  }

  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-3 shadow-[var(--card-shadow)]">
        <div className="flex min-w-0 flex-col">
          <h2 className="text-sm font-semibold text-foreground tabular-nums">
            批量导入（{files.length} 个文件）
          </h2>
          <p className="truncate text-xs text-muted-foreground">
            批次 {batchId.slice(0, 8)}… ·
            {autoSubdir ? " 按子目录建文件夹 ·" : ""}
            {options.folderId !== null ? " 目标文件夹已选 ·" : " 目标未归类 ·"}
            {options.addToCourse !== undefined
              ? ` 同时加入课程${options.courseAutoSubdir ? "（保留来源目录层级）" : ""}`
              : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {errorFiles.length > 0 ? (
            <Button
              ref={clipboard.buttonRef}
              type="button"
              variant="outline"
              className="min-h-10 px-3.5 text-xs pointer-coarse:min-h-11"
              onClick={() => void clipboard.copy(allPrompt)}
            >
              <Copy aria-hidden />
              复制全部错误给 AI（{errorFiles.length} 个文件）
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            className="min-h-10 px-3.5 text-xs pointer-coarse:min-h-11"
            onClick={handleRepreview}
            disabled={pending || committing}
          >
            <RefreshCw aria-hidden />
            重新预览
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-10 px-3.5 text-xs pointer-coarse:min-h-11"
            onClick={onBack}
            disabled={committing}
          >
            <ArrowLeft aria-hidden />
            返回重新选择
          </Button>
          <Button
            type="button"
            className="min-h-10 px-5 pointer-coarse:min-h-11"
            disabled={data === null || pending || committing}
            onClick={() => void handleCommitAll()}
          >
            {committing ? (
              <>
                <Loader2 aria-hidden className="animate-spin" />
                正在导入…
              </>
            ) : (
              <>
                <Upload aria-hidden />
                导入全部
                {errorFiles.length > 0
                  ? `（跳过 ${errorFiles.length} 个有错误的）`
                  : ""}
              </>
            )}
          </Button>
        </div>
      </div>

      {clipboard.copied ? (
        <p
          role="status"
          className="mt-2 rounded-lg bg-emerald-500/10 px-3 py-1.5 text-sm text-emerald-700 dark:text-emerald-300"
        >
          已复制提示词（仅含有错误的文件：路径 + 错误 + 片段），粘贴给任意 AI
          助手即可。
        </p>
      ) : null}

      <ImportMediaSummaryCard summary={mediaSummary} />

      {pending && data === null ? (
        <p className="mt-4 flex items-center gap-2 text-sm text-muted-foreground tabular-nums">
          <Loader2 aria-hidden className="size-4 animate-spin" />
          正在批量分析 {files.length} 个文件…
        </p>
      ) : null}

      {error !== null ? (
        <div
          role="alert"
          className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3"
        >
          <p className="text-sm text-destructive">批量预览失败：{error}</p>
          <Button
            variant="outline"
            className="min-h-10 px-4 pointer-coarse:min-h-11"
            onClick={() => void runPreview()}
          >
            重试
          </Button>
        </div>
      ) : null}

      {report !== null ? (
        <div
          role="status"
          className="mt-3 rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-3 text-sm shadow-[var(--card-shadow)]"
        >
          <p className="font-semibold tabular-nums">
            导入完成：成功 {report.success} / 跳过 {report.skipped} / 失败{" "}
            {report.failed}
          </p>
          {report.skipped + report.failed > 0 ? (
            <p className="mt-1 text-xs text-muted-foreground">
              跳过与失败的文件保留在下方列表；修正文件内容后点「重新预览」可再次提交（仍属同一批次，可回看服务端记录）。
            </p>
          ) : null}
        </div>
      ) : null}

      {data !== null ? (
        <div className="mt-3 overflow-x-auto rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]">
          <table className="w-full min-w-[720px] border-collapse text-sm">
            <thead>
              <tr className="border-b border-[var(--border-hairline)] bg-muted/45 text-left text-xs text-muted-foreground">
                <th scope="col" className="w-10 px-2 py-2.5" />
                <th scope="col" className="px-2.5 py-2.5 font-medium">
                  文件
                </th>
                <th scope="col" className="px-2.5 py-2.5 font-medium">
                  识别存储内容
                </th>
                <th scope="col" className="px-2.5 py-2.5 font-medium">
                  错误
                </th>
                <th scope="col" className="px-2.5 py-2.5 font-medium">
                  警告
                </th>
                <th scope="col" className="px-2.5 py-2.5 font-medium">
                  将执行动作
                </th>
                <th scope="col" className="px-2.5 py-2.5 font-medium">
                  目标文件夹
                </th>
                <th scope="col" className="px-2.5 py-2.5 font-medium">
                  状态
                </th>
              </tr>
            </thead>
            <tbody>
              {data.files.map((file) => (
                <BatchFileRow
                  key={file.path}
                  file={file}
                  coursePath={
                    options.addToCourse
                      ? options.courseAutoSubdir
                        ? file.path
                            .replaceAll("\\", "/")
                            .split("/")
                            .slice(0, -1)
                            .join(" / ") || "所选目录"
                        : "所选目录"
                      : null
                  }
                  markdown={markdownByPath.get(file.path) ?? ""}
                  state={commitStates[file.path] ?? { status: "pending" }}
                  expanded={expandedPath === file.path}
                  onToggle={() =>
                    setExpandedPath(
                      expandedPath === file.path ? null : file.path,
                    )
                  }
                />
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <Dialog
        open={clipboard.fallbackText !== null}
        onOpenChange={(open) => {
          if (!open) clipboard.closeFallback();
        }}
      >
        <DialogContent
          className="w-[calc(100%-2rem)] max-w-2xl gap-3 p-4"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            handleSelectAll();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            clipboard.buttonRef.current?.focus({ preventScroll: true });
          }}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <DialogTitle className="min-h-8 content-center pr-12 text-sm leading-snug">
            剪贴板不可用，请手动复制
          </DialogTitle>
          <DialogDescription className="text-xs">
            全选下方提示词后按 Ctrl+C 复制，粘贴给 AI 即可。
          </DialogDescription>
          <textarea
            ref={fallbackTextareaRef}
            readOnly
            value={clipboard.fallbackText ?? ""}
            aria-label="提示词全文"
            className="min-h-48 w-full resize-none rounded-lg border border-border bg-background p-3 font-mono text-xs leading-5 focus-visible:ring-2 focus-visible:ring-ring"
          />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 px-4"
              onClick={handleSelectAll}
            >
              全选
            </Button>
            <DialogClose asChild>
              <Button type="button" className="min-h-11 px-4">
                关闭
              </Button>
            </DialogClose>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function BatchFileRow({
  file,
  markdown,
  coursePath,
  state,
  expanded,
  onToggle,
}: {
  file: ImportBatchFilePreview;
  markdown: string;
  coursePath: string | null;
  state: FileCommitState;
  expanded: boolean;
  onToggle: () => void;
}) {
  const lintErrors = file.preview.issues.filter(
    (issue) => issue.level === "error",
  ).length;
  const errorCount = lintErrors + file.conflicts.length;
  const warningCount =
    file.preview.issues.length - lintErrors + file.preview.warnings.length;
  const actionSummary =
    file.preview.actions.length === 0
      ? "（无内容）"
      : `${formatImportAction(file.preview.actions[0] as never)}${
          file.preview.actions.length > 1
            ? ` 等 ${file.preview.actions.length} 项`
            : ""
        }`;
  const diagnostics = useMemo(
    () => lintIssuesToDiagnostics(file.preview.issues, markdown),
    [file.preview.issues, markdown],
  );

  return (
    <>
      <tr
        className={`border-b border-[var(--border-hairline)] transition-colors ${
          errorCount > 0 ? "bg-destructive/5" : "hover:bg-muted/35"
        }`}
      >
        <td className="px-2 py-2 align-middle">
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={expanded}
            aria-label={expanded ? `收起 ${file.path}` : `展开 ${file.path}`}
            className="flex size-9 items-center justify-center rounded-md outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-11"
          >
            {expanded ? (
              <ChevronDown aria-hidden className="size-4" />
            ) : (
              <ChevronRight aria-hidden className="size-4" />
            )}
          </button>
        </td>
        <td className="max-w-56 px-2.5 py-2 align-middle">
          <span
            className={`block truncate font-mono text-xs ${errorCount > 0 ? "font-semibold text-destructive" : ""}`}
            title={file.path}
          >
            {file.path}
          </span>
        </td>
        <td className="px-2.5 py-2 align-middle text-xs font-medium">
          {describeSummary(file)}
        </td>
        <td className="px-2.5 py-2 align-middle tabular-nums">
          {errorCount > 0 ? (
            <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-xs font-semibold text-destructive">
              {errorCount}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">0</span>
          )}
        </td>
        <td className="px-2.5 py-2 align-middle tabular-nums">
          {warningCount > 0 ? (
            <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-400">
              {warningCount}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">0</span>
          )}
        </td>
        <td className="max-w-64 px-2.5 py-2 align-middle text-xs">
          <span
            className="line-clamp-2 text-muted-foreground"
            title={actionSummary}
          >
            {actionSummary}
          </span>
        </td>
        <td className="px-2.5 py-2 align-middle text-xs">
          {file.folderName === null
            ? "未归类"
            : `${file.folderName}${file.folderToCreate ? "（将新建）" : ""}`}
          {coursePath !== null && (
            <p className="mt-0.5 break-words text-muted-foreground">
              课程：{coursePath}
            </p>
          )}
        </td>
        <td className="px-2.5 py-2 align-middle text-xs">
          <CommitStateBadge state={state} />
        </td>
      </tr>
      {expanded ? (
        <tr className="border-b border-[var(--border-hairline)]">
          <td colSpan={8} className="bg-[var(--surface-sunken)]/45 px-4 py-3.5">
            {file.conflicts.length > 0 ? (
              <div
                role="alert"
                className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                {file.conflicts.map((conflict) => (
                  <p key={`${conflict.code}-${conflict.otherPath}`}>
                    与「{conflict.otherPath}」冲突：{conflict.message}
                  </p>
                ))}
              </div>
            ) : null}

            <StatsBar
              preview={file.preview}
              pending={false}
              error={null}
              onRetry={() => undefined}
            />

            <div className="mt-3 grid grid-cols-1 gap-3.5 lg:grid-cols-2">
              <div className="flex h-[50vh] flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card">
                <p className="shrink-0 border-b border-[var(--border-hairline)] bg-muted/35 px-3 py-2 text-xs font-medium text-muted-foreground">
                  原文（只读，请修正源文件后重新预览）
                </p>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <MarkdownEditor
                    value={markdown}
                    onChange={() => undefined}
                    diagnostics={diagnostics}
                  />
                </div>
              </div>
              <div className="flex h-[50vh] flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card">
                <p className="shrink-0 border-b border-[var(--border-hairline)] bg-muted/35 px-3 py-2 text-xs font-medium text-muted-foreground">
                  渲染预览
                </p>
                <div className="min-h-0 flex-1 overflow-y-auto p-4">
                  <div className="mx-auto max-w-3xl">
                    <RichMarkdown source={markdown} />
                  </div>
                </div>
              </div>
            </div>

            <ActionsPanel preview={file.preview} />

            {file.preview.issues.length > 0 ? (
              <ErrorPanel
                path={file.path}
                markdown={markdown}
                issues={file.preview.issues}
              />
            ) : null}
          </td>
        </tr>
      ) : null}
    </>
  );
}

function CommitStateBadge({ state }: { state: FileCommitState }) {
  switch (state.status) {
    case "success":
      return (
        <span
          className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-300"
          title={state.message}
        >
          <CheckCircle2 aria-hidden className="size-3.5" />
          成功
        </span>
      );
    case "skipped":
      return (
        <span
          className="inline-flex items-center gap-1 font-medium text-amber-600 dark:text-amber-400"
          title={state.message}
        >
          <CircleAlert aria-hidden className="size-3.5" />
          跳过
        </span>
      );
    case "failed":
      return (
        <span
          className="inline-flex items-center gap-1 font-medium text-destructive"
          title={state.message}
        >
          <CircleAlert aria-hidden className="size-3.5" />
          失败
        </span>
      );
    case "running":
      return (
        <span className="inline-flex items-center gap-1 text-muted-foreground">
          <Loader2 aria-hidden className="size-3.5 animate-spin" />
          导入中…
        </span>
      );
    default:
      return <span className="text-muted-foreground">待导入</span>;
  }
}

function describeSummary(file: ImportBatchFilePreview): string {
  const names = describeImportNames(
    file.preview.actions,
    file.preview.summary.kind ?? "practice",
  );
  const parts: string[] = [];
  if (names.lecture !== null) parts.push(names.lecture);
  if (names.unit !== null) {
    parts.push(`${names.unit}· ${file.preview.summary.questionCount} 题`);
  }
  return parts.length > 0 ? parts.join(" / ") : "（空文档）";
}

function basenameOf(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  const index = normalized.lastIndexOf("/");
  return index === -1
    ? normalized
    : (normalized.slice(index + 1) ?? normalized);
}
