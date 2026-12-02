import type { SharedFileSummary } from "@tutor/contract";
import {
  CircleAlert,
  Eye,
  FolderInput,
  Search,
  Share2,
  Trash2,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { EmptyState } from "@/components/patterns/EmptyState";
import { ErrorState } from "@/components/patterns/ErrorState";
import { LoadingSkeleton } from "@/components/patterns/LoadingSkeleton";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useLibraryFolders } from "@/features/library/library-queries";
import {
  SharedFileBadges,
  SharedFileDeleteDialog,
} from "@/features/shared/SharedFileDeleteDialog";
import { SharedImportSheet } from "@/features/shared/SharedImportSheet";
import { SharedPreviewSheet } from "@/features/shared/SharedPreviewSheet";
import {
  useDeleteSharedFile,
  useSharedFiles,
} from "@/features/shared/shared-queries";
import { ApiError } from "@/lib/api-response";
import { formatCnTime, formatRelativeTime } from "@/lib/time";
import { useAdaptiveDeferredValue } from "@/lib/use-adaptive-deferred-value";

export function SharedPage() {
  const listQuery = useSharedFiles();
  const foldersQuery = useLibraryFolders();
  const deleteMutation = useDeleteSharedFile();
  const [query, setQuery] = useState("");
  const effectiveQuery = useAdaptiveDeferredValue(
    query,
    listQuery.data?.files.length ?? 0,
  );
  const [previewing, setPreviewing] = useState<SharedFileSummary | null>(null);
  const [importing, setImporting] = useState<SharedFileSummary | null>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement>(null);
  const [deleting, setDeleting] = useState<SharedFileSummary | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionHint, setActionHint] = useState<string | null>(null);

  const files = listQuery.data?.files ?? [];
  const filtered = useMemo(() => {
    const q = effectiveQuery.trim().toLowerCase();
    if (q.length === 0) return files;
    return files.filter(
      (file) =>
        file.title.toLowerCase().includes(q) ||
        file.filename.toLowerCase().includes(q) ||
        (file.publisher?.toLowerCase().includes(q) ?? false),
    );
  }, [files, effectiveQuery]);

  const folders = (foldersQuery.data?.folders ?? []).map((folder) => ({
    id: folder.id,
    name: folder.name,
  }));

  return (
    <PageShellContainer width="wide" className="gap-4">
      <PageHeader
        icon={Share2}
        title="共享资源"
        description="教师发布的快照副本与服务器共享目录文件；点「导入到我的资源库」即可归入本人教学空间。"
        actions={
          <div className="relative w-full sm:w-auto">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索标题 / 文件名 / 发布者"
              aria-label="搜索共享文件"
              className="min-h-10 w-full min-w-0 bg-card pl-9 shadow-2xs pointer-coarse:min-h-11 sm:w-64"
            />
          </div>
        }
      />

      {actionHint !== null ? (
        <p
          role="status"
          className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-sm text-emerald-700 dark:text-emerald-300"
        >
          {actionHint}
        </p>
      ) : null}
      {actionError !== null ? (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-sm text-destructive"
        >
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          {actionError}
        </p>
      ) : null}

      {listQuery.data?.truncated ? (
        <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-sm text-amber-700 dark:text-amber-300">
          目录文件过多，仅显示前 200
          个。建议清理共享目录（发布者删除自己发布的，本地文件联系管理员）。
        </p>
      ) : null}
      {listQuery.data !== undefined && listQuery.data.oversizeHidden > 0 ? (
        <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-sm text-amber-700 dark:text-amber-300">
          有 {listQuery.data.oversizeHidden} 个超过 1MB
          的文件未列出（超出单文件上限）。
        </p>
      ) : null}

      {listQuery.isPending ? (
        <LoadingSkeleton label="正在加载共享目录" count={3} />
      ) : listQuery.isError ? (
        <ErrorState
          title="共享目录加载失败"
          message={
            listQuery.error instanceof Error
              ? listQuery.error.message
              : "加载失败"
          }
          onRetry={() => void listQuery.refetch()}
        />
      ) : files.length === 0 ? (
        <EmptyState
          icon={Share2}
          title="共享目录还是空的"
          description="在资源库的单元 / 讲义详情里点「发布到共享」，或把文档放进服务器共享目录，其他老师就能在这里看到并导入。"
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={Search}
          title={`没有匹配「${query.trim()}」的文件`}
        />
      ) : (
        <ul className="space-y-2.5" aria-label="共享文件列表">
          {filtered.map((file) => (
            <li
              key={file.filename}
              className="rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-3 shadow-[var(--card-shadow)] transition-shadow hover:shadow-[var(--card-hover-shadow)]"
            >
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <SharedFileBadges file={file} />
                    <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
                      {file.title}
                    </h2>
                  </div>
                  <p
                    className="mt-1 truncate font-mono text-xs text-muted-foreground"
                    title={file.filename}
                  >
                    {file.filename}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                    {file.publisher === null ? (
                      "本地文件"
                    ) : (
                      <>
                        发布者：<strong className="font-medium text-foreground">{file.publisher}</strong>
                      </>
                    )}
                    {" · "}
                    {file.kind !== "lecture"
                      ? `${file.questionCount} 题 · `
                      : ""}
                    <span title={formatCnTime(file.publishedAt)}>
                      {formatRelativeTime(file.publishedAt)}
                    </span>
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
                    aria-label={`预览共享文件 ${file.title}`}
                    onClick={() => {
                      setActionError(null);
                      setActionHint(null);
                      setPreviewing(file);
                    }}
                  >
                    <Eye aria-hidden className="size-3.5" />
                    预览
                  </Button>
                  <Button
                    type="button"
                    className="min-h-9 px-3.5 text-xs pointer-coarse:min-h-11"
                    onClick={() => {
                      setActionError(null);
                      setActionHint(null);
                      setImporting(file);
                    }}
                  >
                    <FolderInput aria-hidden className="size-3.5" />
                    导入到我的资源库
                  </Button>
                  {file.canDelete ? (
                    <Button
                      type="button"
                      variant="ghost"
                      className="min-h-9 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive pointer-coarse:min-h-11"
                      aria-label={`删除共享文件 ${file.filename}`}
                      onClick={(event) => {
                        deleteTriggerRef.current = event.currentTarget;
                        setActionError(null);
                        setActionHint(null);
                        setDeleting(file);
                      }}
                    >
                      <Trash2 aria-hidden className="size-3.5" />
                      删除
                    </Button>
                  ) : null}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {previewing !== null ? (
        <SharedPreviewSheet
          file={previewing}
          onClose={() => setPreviewing(null)}
          onImport={() => {
            setPreviewing(null);
            setImporting(previewing);
          }}
        />
      ) : null}

      {importing !== null ? (
        <SharedImportSheet
          file={importing}
          folders={folders}
          onClose={() => setImporting(null)}
        />
      ) : null}

      <SharedFileDeleteDialog
        file={deleting}
        busy={deleteMutation.isPending}
        triggerRef={deleteTriggerRef}
        error={
          deleteMutation.isError
            ? deleteMutation.error instanceof Error
              ? deleteMutation.error.message
              : "删除失败，请稍后重试"
            : null
        }
        description={
          <>
            删除后其他老师将不能继续导入该文件；
            <strong>已导入进资源库的内容不受影响</strong>。此操作不可撤销。
          </>
        }
        onCancel={() => setDeleting(null)}
        onConfirm={(target) => {
          deleteMutation.mutate(target, {
            onSuccess: () => {
              setActionHint("已删除共享文件");
              setDeleting(null);
            },
            onError: (err) => {
              if (
                err instanceof ApiError &&
                err.code === "FORBIDDEN_SHARED_FILE"
              ) {
                setDeleting(null);
                setActionError(
                  "只能删除自己发布的共享文件；本地放入的文件需要管理员在管理端删除",
                );
              }
            },
          });
        }}
      />
    </PageShellContainer>
  );
}

export default SharedPage;
