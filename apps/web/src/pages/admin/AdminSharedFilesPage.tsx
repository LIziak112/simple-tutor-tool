import { useAdaptiveDeferredValue } from "@/lib/use-adaptive-deferred-value";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SharedFileSummary } from "@tutor/contract";
import { CircleAlert, FolderOpen, Search, Trash2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { EmptyState } from "@/components/patterns/EmptyState";
import { ErrorState } from "@/components/patterns/ErrorState";
import { LoadingSkeleton } from "@/components/patterns/LoadingSkeleton";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import {
  SharedFileBadges,
  SharedFileDeleteDialog,
} from "@/features/shared/SharedFileDeleteDialog";
import { ApiError } from "@/lib/api-response";
import { formatCnTime, formatRelativeTime } from "@/lib/time";

const adminSharedKey = ["admin", "shared-files"] as const;

export function AdminSharedFilesPage() {
  const { fetchAdminSharedFiles, deleteAdminSharedFileApi } =
    usePortalClients();
  const queryClient = useQueryClient();
  const listQuery = useQuery({
    queryKey: adminSharedKey,
    queryFn: fetchAdminSharedFiles,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const deleteMutation = useMutation({
    mutationFn: (filename: string) => deleteAdminSharedFileApi(filename),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: adminSharedKey });
      void queryClient.invalidateQueries({ queryKey: ["admin", "overview"] });
    },
  });

  const [query, setQuery] = useState("");
  const effectiveQuery = useAdaptiveDeferredValue(
    query,
    listQuery.data?.files.length ?? 0,
  );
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

  return (
    <PageShellContainer width="wide" className="gap-5">
      <PageHeader
        icon={FolderOpen}
        title="共享文件"
        description="全站共享目录内的讲义与练习文件一览；管理员可清理任意在线发布或直接放入服务器的本地文件。"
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
              placeholder="搜索文件名 / 标题 / 发布者"
              aria-label="搜索共享文件"
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 w-full pl-9 text-sm sm:w-64"
            />
          </div>
        }
      />

      {actionHint !== null ? (
        <p
          role="status"
          className="rounded-lg border border-emerald-600/20 bg-emerald-500/10 px-3.5 py-2.5 text-sm text-emerald-700 dark:text-emerald-300"
        >
          {actionHint}
        </p>
      ) : null}
      {actionError !== null ? (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
        >
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          {actionError}
        </p>
      ) : null}

      {listQuery.data?.truncated ? (
        <p className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3.5 py-2.5 text-sm text-amber-700 dark:text-amber-300">
          目录文件较多，当前仅显示前 200 个。建议与老师们定期清理不再需要的文件。
        </p>
      ) : null}
      {listQuery.data !== undefined && listQuery.data.oversizeHidden > 0 ? (
        <p className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3.5 py-2.5 text-sm text-amber-700 dark:text-amber-300">
          另有 {listQuery.data.oversizeHidden} 个超过 1MB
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
          icon={FolderOpen}
          title="共享目录还是空的"
          description="老师在资源库发布单元或讲义，或将 Markdown 文件放入服务器共享目录后，会出现在这里。"
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={Search}
          title={`没有匹配「${query.trim()}」的文件`}
        />
      ) : (
        <ul
          className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]"
          aria-label="共享文件列表"
        >
          {filtered.map((file) => (
            <li
              key={file.filename}
              className="oc-cv-row flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 transition-colors hover:bg-muted/25 sm:px-5"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <SharedFileBadges file={file} />
                  <h2 className="min-w-0 flex-1 truncate text-[14px] font-semibold text-foreground">
                    {file.title}
                  </h2>
                </div>
                <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                  <span
                    className="max-w-xs truncate font-mono text-[11px] sm:max-w-md"
                    title={file.filename}
                  >
                    {file.filename}
                  </span>
                  <span aria-hidden>·</span>
                  <span>
                    {file.publisher === null ? (
                      "本地文件（服务器放入）"
                    ) : (
                      <>
                        发布者：
                        <strong className="font-medium text-foreground">
                          {file.publisher}
                        </strong>
                      </>
                    )}
                  </span>
                  {file.kind !== "lecture" ? (
                    <>
                      <span aria-hidden>·</span>
                      <span className="tabular-nums">{file.questionCount} 题</span>
                    </>
                  ) : null}
                  <span aria-hidden>·</span>
                  <span title={formatCnTime(file.publishedAt)}>
                    {formatRelativeTime(file.publishedAt)}
                  </span>
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                className="h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 shrink-0 px-3 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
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
            </li>
          ))}
        </ul>
      )}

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
            以管理员身份删除该文件（
            {deleting?.source === "published" ? "在线发布" : "本地文件"}
            ）。删除后老师们将不能继续导入；
            <strong>已导入进资源库的内容不受影响</strong>。此操作不可撤销。
          </>
        }
        onCancel={() => setDeleting(null)}
        onConfirm={(target) => {
          deleteMutation.mutate(target.filename, {
            onSuccess: () => {
              setActionHint(`已删除 ${target.filename}`);
              setDeleting(null);
            },
            onError: (err) => {
              if (
                err instanceof ApiError &&
                err.code === "SHARED_FILE_NOT_FOUND"
              ) {
                setDeleting(null);
                setActionError("该文件已被删除（可能刚被他人清理）");
                void queryClient.invalidateQueries({
                  queryKey: adminSharedKey,
                });
              }
            },
          });
        }}
      />
    </PageShellContainer>
  );
}

export default AdminSharedFilesPage;
