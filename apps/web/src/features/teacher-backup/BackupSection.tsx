import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BACKUP_OPERATOR_REQUIRED,
  type BackupRestoreResult,
  type TeacherInfo,
} from "@tutor/contract";
import {
  Download,
  History,
  Loader2,
  LogIn,
  RotateCcw,
  ShieldAlert,
  TriangleAlert,
} from "lucide-react";
import { useRef, useState } from "react";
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
import { teacherMeKey } from "@/features/auth/teacher-auth";
import {
  usePortalClients,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
import { ApiError } from "@/lib/api-response";
import { formatCnTime } from "@/lib/time";

const backupSnapshotsKey = ["teacher", "backup", "snapshots"] as const;

function useUpdateBackupAccessOnDenial() {
  const queryClient = useQueryClient();
  return async <T,>(run: () => Promise<T>): Promise<T> => {
    const teacherId = queryClient.getQueryData<TeacherInfo>(teacherMeKey)?.id;
    try {
      return await run();
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.code === BACKUP_OPERATOR_REQUIRED
      ) {
        queryClient.setQueryData<TeacherInfo>(teacherMeKey, (teacher) =>
          teacher && teacher.id === teacherId
            ? { ...teacher, canManageInstanceBackup: false }
            : teacher,
        );
      }
      throw error;
    }
  };
}

function useBackupSnapshots() {
  const { fetchBackupSnapshots } = usePortalClients();
  const updateAccessOnDenial = useUpdateBackupAccessOnDenial();
  return useQuery({
    queryKey: backupSnapshotsKey,
    queryFn: () => updateAccessOnDenial(fetchBackupSnapshots),
    refetchOnWindowFocus: false,
  });
}

function useDownloadBackup() {
  const { downloadBackupApi } = usePortalClients();
  const updateAccessOnDenial = useUpdateBackupAccessOnDenial();
  return useMutation({
    mutationFn: () => updateAccessOnDenial(downloadBackupApi),
  });
}

function useRestoreBackup() {
  const { restoreBackupApi } = usePortalClients();
  const queryClient = useQueryClient();
  const updateAccessOnDenial = useUpdateBackupAccessOnDenial();
  return useMutation({
    mutationFn: (input: { zip: File; password: string }) =>
      updateAccessOnDenial(() => restoreBackupApi(input.zip, input.password)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: backupSnapshotsKey });
    },
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function BackupSection() {
  const routes = usePortalRoutes();
  const navigate = useNavigate();
  const snapshotsQuery = useBackupSnapshots();
  const downloadMutation = useDownloadBackup();
  const restoreMutation = useRestoreBackup();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [pendingZip, setPendingZip] = useState<File | null>(null);
  const [password, setPassword] = useState("");
  const [snapshotsExpanded, setSnapshotsExpanded] = useState(false);
  const [restoreDone, setRestoreDone] = useState<BackupRestoreResult | null>(
    null,
  );

  function handleFileChosen(file: File | undefined) {
    if (!file) return;
    setPendingZip(file);
    setPassword("");
    setRestoreDone(null);
  }

  function handleRestoreConfirm() {
    if (!pendingZip || password.length === 0) return;
    restoreMutation.mutate(
      { zip: pendingZip, password },
      {
        onSuccess: (result) => {
          setPendingZip(null);
          setPassword("");
          setRestoreDone(result);
        },
      },
    );
  }

  const restoreError =
    restoreMutation.isError && restoreMutation.error instanceof Error
      ? restoreMutation.error.message
      : restoreMutation.isError
        ? "恢复失败，请稍后重试"
        : null;

  return (
    <div className="teacher-config-section space-y-5">
      <div className="space-y-1">
        <h2 className="text-base font-semibold text-foreground">备份与恢复</h2>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          系统启动时及每天自动保存一份完整备份（保留最近 14 份）。完整备份包含：
          数据库快照、会话密钥，以及当前存在的手写笔迹与共享发布目录。
          仅实例管理员可以操作；请妥善保管包含密钥和全部用户数据的压缩包。
        </p>
      </div>

      {/* 下载完整备份卡片 */}
      <div className="flex flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <h3 className="text-[15px] font-semibold text-foreground">
              数据备份
            </h3>
            <p className="text-[13px] text-muted-foreground">
              下载前会先拍摄当前时刻的数据库快照，备份内容始终为下载时的最新数据。
            </p>
          </div>
          <Button
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 shrink-0 px-4"
            disabled={downloadMutation.isPending}
            onClick={() => downloadMutation.mutate(undefined)}
          >
            {downloadMutation.isPending ? (
              <>
                <Loader2 aria-hidden className="motion-safe:animate-spin" />
                正在打包…
              </>
            ) : (
              <>
                <Download aria-hidden className="size-4" />
                下载完整备份
              </>
            )}
          </Button>
        </div>

        {downloadMutation.isSuccess && (
          <p
            className="rounded-lg border border-emerald-600/20 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-700 dark:text-emerald-300"
            role="status"
          >
            已下载 {downloadMutation.data}
          </p>
        )}
        {downloadMutation.isError && (
          <p
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            {downloadMutation.error instanceof Error
              ? downloadMutation.error.message
              : "下载失败，请稍后重试"}
          </p>
        )}
      </div>

      {/* 最近快照列表 */}
      <div className="flex flex-col gap-2.5">
        <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
          <History aria-hidden className="size-3.5 text-muted-foreground" />
          最近快照
        </h3>
        {restoreDone ? (
          <p className="rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-3 text-sm text-muted-foreground">
            已恢复，请重新登录后查看快照列表
          </p>
        ) : (
          <>
            {snapshotsQuery.isPending && (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2
                  aria-hidden
                  className="size-4 motion-safe:animate-spin"
                />
                正在加载…
              </p>
            )}
            {snapshotsQuery.isError && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/25 bg-destructive/5 px-4 py-3">
                <p role="alert" className="text-sm text-destructive">
                  快照列表加载失败：
                  {snapshotsQuery.error instanceof Error
                    ? snapshotsQuery.error.message
                    : "请稍后重试"}
                </p>
                <Button
                  variant="outline"
                  className="h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 text-xs"
                  onClick={() => void snapshotsQuery.refetch()}
                >
                  重新加载快照
                </Button>
              </div>
            )}
            {snapshotsQuery.isSuccess &&
              snapshotsQuery.data.snapshots.length === 0 && (
                <p className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-4 py-5 text-center text-sm text-muted-foreground">
                  暂无快照（下载完整备份时会自动先拍一份）
                </p>
              )}
            {snapshotsQuery.isSuccess &&
              snapshotsQuery.data.snapshots.length > 0 && (
                <ul
                  id="backup-snapshots"
                  className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]"
                >
                  {snapshotsQuery.data.snapshots
                    .slice(0, snapshotsExpanded ? undefined : 3)
                    .map((snapshot) => (
                      <li
                        key={snapshot.filename}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[13px] tabular-nums sm:px-5"
                      >
                        <span className="font-medium text-foreground">
                          {formatCnTime(snapshot.createdAt)}
                        </span>
                        <span className="flex min-w-0 flex-wrap items-center gap-3 text-muted-foreground">
                          <span className="font-mono text-xs break-all">
                            {snapshot.filename}
                          </span>
                          <span className="rounded-md bg-muted px-2 py-0.5 text-xs">
                            {formatBytes(snapshot.sizeBytes)}
                          </span>
                        </span>
                      </li>
                    ))}
                </ul>
              )}
            {snapshotsQuery.isSuccess &&
              snapshotsQuery.data.snapshots.length > 3 && (
                <Button
                  variant="ghost"
                  className="h-8.5 max-md:min-h-11 pointer-coarse:min-h-11 self-start px-2.5 text-xs text-muted-foreground hover:text-foreground"
                  aria-expanded={snapshotsExpanded}
                  aria-controls="backup-snapshots"
                  onClick={() => setSnapshotsExpanded((expanded) => !expanded)}
                >
                  {snapshotsExpanded
                    ? "收起快照"
                    : `查看全部 ${snapshotsQuery.data.snapshots.length} 条快照`}
                </Button>
              )}
          </>
        )}
      </div>

      {/* 恢复上传危险区 */}
      <div className="flex flex-col gap-3 rounded-xl border border-destructive/25 bg-destructive/5 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <h3 className="flex items-center gap-1.5 text-[15px] font-semibold text-destructive">
              <ShieldAlert aria-hidden className="size-4 shrink-0" />
              恢复备份
            </h3>
            <p className="text-[13px] leading-relaxed text-muted-foreground">
              仅接受本实例、同一运行密钥生成的备份压缩包，整体恢复教学数据库与手写笔迹附件。已永久删除的记录不会因恢复而重新出现；完成后可能需要重新登录。
            </p>
          </div>
          <Button
            variant="outline"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 shrink-0 border-destructive/40 bg-card px-4 text-destructive hover:bg-destructive/10 hover:text-destructive"
            onClick={() => fileInputRef.current?.click()}
          >
            <RotateCcw aria-hidden className="size-3.5" />
            从备份恢复…
          </Button>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept=".zip"
          className="hidden"
          aria-label="选择备份压缩包"
          onChange={(event) => {
            handleFileChosen(event.target.files?.[0]);
            event.target.value = "";
          }}
        />

        {pendingZip && (
          <p className="font-mono text-xs text-muted-foreground">
            {pendingZip.name}
          </p>
        )}
        {restoreError && (
          <p
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            {restoreError}
          </p>
        )}
        {restoreDone && (
          <div
            role="status"
            className="flex flex-col gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-900 dark:text-amber-300"
          >
            <p className="flex items-start gap-2 leading-relaxed">
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              恢复完成：已写入 {restoreDone.restoredFiles} 个文件，
              数据回到快照时点。当前登录状态以恢复后的数据为准，
              可能已失效——请重新登录。
            </p>
            <div>
              <Button
                className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
                onClick={() =>
                  navigate(routes.management("login"), { replace: true })
                }
              >
                <LogIn aria-hidden className="size-4" />
                前往登录
              </Button>
            </div>
          </div>
        )}
      </div>

      <Dialog
        open={pendingZip !== null}
        onOpenChange={(open) => {
          if (!open && !restoreMutation.isPending) {
            setPendingZip(null);
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <TriangleAlert aria-hidden className="size-4" />
              确认恢复备份？
            </DialogTitle>
            <DialogDescription>
              将使用「{pendingZip?.name ?? ""}」整体替换当前全部数据
              （含全部教师与学生），数据回到该备份的时点，此后产生的变化会丢失。
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2 rounded-lg border border-[var(--border-hairline)] bg-muted/40 p-3.5 text-[13px] text-muted-foreground">
            <span className="font-medium text-foreground">请知悉：</span>
            <ul className="list-inside list-disc space-y-1 pl-0.5">
              <li>恢复前系统会自动再保存一份当前数据的快照，可用于回滚；</li>
              <li>恢复后当前登录可能失效，需要重新登录；</li>
              <li>已永久删除的记录仍然保持删除，恢复不会撤销删除；</li>
              <li>仅支持当前版本备份包，不可直接恢复旧版数据库压缩包；</li>
              <li>恢复需输入你的登录密码确认。</li>
            </ul>
          </div>
          <form
            className="flex flex-col gap-3.5"
            onSubmit={(event) => {
              event.preventDefault();
              handleRestoreConfirm();
            }}
          >
            <Input
              type="password"
              autoComplete="current-password"
              placeholder="输入当前管理员登录密码"
              aria-label="登录密码"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={restoreMutation.isPending}
              className="h-10 max-md:min-h-11 pointer-coarse:min-h-11"
            />
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
                onClick={() => setPendingZip(null)}
                disabled={restoreMutation.isPending}
              >
                取消
              </Button>
              <Button
                type="submit"
                variant="destructive"
                className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
                disabled={restoreMutation.isPending || password.length === 0}
              >
                {restoreMutation.isPending ? (
                  <>
                    <Loader2 aria-hidden className="motion-safe:animate-spin" />
                    正在恢复…
                  </>
                ) : (
                  "输入密码并恢复"
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
