import {
  Archive,
  ArchiveRestore,
  ChevronLeft,
  ClipboardPen,
  Pencil,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useTeacherMe } from "@/features/auth/teacher-auth";
import {
  usePortalRoutes,
  usePortalRuntime,
} from "@/features/runtime/portal-runtime";
import { ApiError } from "@/lib/api-response";

import {
  useCourseDetail,
  useDeleteCourse,
  useUpdateCourse,
} from "./course-queries";

// ---------- 头部：名称 / 简介 / 归档 / 删除 ----------

export function CourseHeader({
  courseId,
  name,
  description,
  archived,
  onEdit,
  onAssign,
  onDeleted,
}: {
  courseId: string;
  name: string;
  description: string | null;
  archived: boolean;
  onEdit: () => void;
  /** 布置作业：跳转作业页并预选本课程（T2A.7 课程页入口） */
  onAssign: () => void;
  onDeleted: () => void;
}) {
  const routes = usePortalRoutes();

  const me = useTeacherMe();
  const { capabilitiesFor } = usePortalRuntime();
  const capabilities = capabilitiesFor(
    "teacher",
    me.data?.accountKind ?? "personal",
  );
  const detailQuery = useCourseDetail(courseId);
  const hasAttempts = detailQuery.data?.hasAttempts ?? false;
  const updateMutation = useUpdateCourse(courseId);
  const deleteMutation = useDeleteCourse();
  const [actionError, setActionError] = useState<string | null>(null);
  const busy = updateMutation.isPending || deleteMutation.isPending;
  const btnHeight = "h-9 max-md:min-h-11 pointer-coarse:min-h-11 text-xs";

  return (
    <header className="grid grid-cols-1 items-center gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)] sm:px-5 lg:grid-cols-[minmax(0,1fr)_auto]">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Link
          to={routes.management("courses")}
          className="inline-flex h-8 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
        >
          <ChevronLeft aria-hidden className="size-4" />
          课程
        </Link>
        <span aria-hidden className="text-muted-foreground/50">
          /
        </span>
        <h1 className="min-w-0 break-words text-lg font-semibold tracking-tight text-foreground sm:text-xl">
          {name}
        </h1>
        {archived && (
          <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs text-muted-foreground">
            已归档（学生不可见）
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" className={btnHeight} onClick={onEdit}>
          <Pencil aria-hidden className="size-3.5" />
          编辑信息
        </Button>
        {capabilities.assignments && (
          <Button variant="outline" className={btnHeight} onClick={onAssign}>
            <ClipboardPen aria-hidden className="size-3.5" />
            布置作业
          </Button>
        )}
        <Button
          variant="outline"
          className={btnHeight}
          disabled={busy}
          onClick={() =>
            updateMutation.mutate(
              { archived: !archived },
              {
                onSuccess: () => setActionError(null),
                onError: (err) =>
                  setActionError(
                    err instanceof Error ? err.message : "操作失败",
                  ),
              },
            )
          }
        >
          {archived ? (
            <>
              <ArchiveRestore aria-hidden className="size-3.5" />
              恢复课程
            </>
          ) : (
            <>
              <Archive aria-hidden className="size-3.5" />
              归档
            </>
          )}
        </Button>
        <DeleteCourseButton
          courseId={courseId}
          name={name}
          busy={busy}
          hasAttempts={hasAttempts}
          className={btnHeight}
          onDeleted={onDeleted}
          onError={setActionError}
        />
      </div>

      {description && (
        <p className="break-words text-sm text-muted-foreground lg:col-span-2">
          {description}
        </p>
      )}
      {hasAttempts && (
        <p className="border-t border-[var(--border-hairline)] pt-2.5 text-xs text-muted-foreground lg:col-span-2">
          该课程已有作答记录或布置的作业，删除不可用——请改用「归档」。
        </p>
      )}
      {actionError && (
        <p role="alert" className="text-sm text-destructive lg:col-span-2">
          {actionError}
        </p>
      )}
    </header>
  );
}

/** 详情页的删除入口（hasAttempts 已知 → 按钮禁用并说明，D4） */
function DeleteCourseButton({
  courseId,
  name,
  busy,
  hasAttempts,
  className,
  onDeleted,
  onError,
}: {
  courseId: string;
  name: string;
  busy: boolean;
  hasAttempts: boolean;
  className?: string;
  onDeleted: () => void;
  onError: (message: string) => void;
}) {
  const deleteMutation = useDeleteCourse();
  const [confirmOpen, setConfirmOpen] = useState(false);

  return (
    <>
      <Button
        variant="outline"
        className={`${className ?? ""} border-destructive/25 text-destructive hover:bg-destructive/10 hover:text-destructive`}
        disabled={busy || hasAttempts}
        aria-disabled={hasAttempts || undefined}
        onClick={() => {
          if (hasAttempts) return;
          setConfirmOpen(true);
        }}
      >
        <Trash2 aria-hidden className="size-3.5" />
        删除课程
      </Button>
      {confirmOpen && (
        <Dialog open onOpenChange={(open) => !open && setConfirmOpen(false)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>删除课程「{name}」？</DialogTitle>
              <DialogDescription>
                删除后目录编排与成员关系会一并移除；资源库内容与已交卷的作答记录不受影响。
                此操作不可撤销。
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => setConfirmOpen(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                className="min-h-11 px-4"
                disabled={deleteMutation.isPending}
                onClick={() => {
                  deleteMutation.mutate(courseId, {
                    onSuccess: () => {
                      setConfirmOpen(false);
                      onDeleted();
                    },
                    onError: (err) => {
                      setConfirmOpen(false);
                      onError(
                        err instanceof ApiError &&
                          err.code === "COURSE_HAS_ATTEMPTS"
                          ? "该课程已有作答记录或布置的作业，不能删除；请改用归档"
                          : err instanceof Error
                            ? err.message
                            : "删除失败，请稍后重试",
                      );
                    },
                  });
                }}
              >
                确认删除
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
