import type { SharedFileSummary } from "@tutor/contract";
import { BookOpen, FileText, Loader2 } from "lucide-react";
import { type ReactNode, type RefObject, useRef } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";

export const SHARED_KIND_LABELS: Record<SharedFileSummary["kind"], string> = {
  lecture: "讲义",
  practice: "练习",
  lesson: "讲练",
};

/** 共享目录卡片统一的类型徽章与来源标签（教师端 /t/shared 与管理端 /a/shared-files 共用） */
export function SharedFileBadges({
  file,
}: {
  readonly file: SharedFileSummary;
}) {
  return (
    <>
      <Badge variant="neutral" className="gap-1">
        {file.kind === "practice" ? (
          <FileText aria-hidden className="size-3" />
        ) : (
          <BookOpen aria-hidden className="size-3" />
        )}
        {SHARED_KIND_LABELS[file.kind]}
      </Badge>
      <span
        data-testid="shared-source"
        className={`rounded-full px-2 py-0.5 text-xs font-medium ${
          file.source === "published"
            ? "bg-sky-500/10 text-sky-700 dark:text-sky-300"
            : "bg-muted text-muted-foreground"
        }`}
      >
        {file.source === "published" ? "在线发布" : "本地文件"}
      </span>
    </>
  );
}

/** 共享文件删除二次确认弹窗（保留 alertdialog、焦点默认落取消按钮与回焦触发器无障碍契约） */
export function SharedFileDeleteDialog({
  file,
  busy,
  error,
  description,
  triggerRef,
  onCancel,
  onConfirm,
}: {
  readonly file: SharedFileSummary | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly description: ReactNode;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly onCancel: () => void;
  readonly onConfirm: (target: SharedFileSummary) => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  return (
    <Dialog
      open={file !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
    >
      {file !== null ? (
        <DialogContent
          role="alertdialog"
          className="w-[calc(100%-2rem)] max-w-md p-5"
          closeDisabled={busy}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            triggerRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (busy) event.preventDefault();
          }}
        >
          <DialogTitle>删除共享文件？</DialogTitle>
          <p className="mt-2 truncate font-mono text-xs text-muted-foreground">
            {file.filename}
          </p>
          <DialogDescription className="mt-2">{description}</DialogDescription>
          {error !== null ? (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter className="mt-4">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 px-4"
              ref={cancelRef}
              onClick={onCancel}
              disabled={busy}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11 px-4"
              disabled={busy}
              onClick={() => onConfirm(file)}
            >
              {busy ? (
                <>
                  <Loader2 aria-hidden className="animate-spin" />
                  删除中…
                </>
              ) : (
                "确认删除"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
