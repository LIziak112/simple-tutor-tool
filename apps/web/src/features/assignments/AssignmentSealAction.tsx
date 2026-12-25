import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AssignmentSealPreview, TeacherAssignment } from "@tutor/contract";
import { CalendarCheck, Loader2 } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import type { AssignmentsPorts } from "@/features/runtime/ports/content-course-ports";
import { invalidateMarkCaches } from "@/features/teacher-grading/mark-queries";
import { ApiError } from "@/lib/api-error";
import { UI_COPY } from "@/lib/copy";
import { randomUuid } from "@/lib/uuid";

const copy = UI_COPY.assignmentSeal;
type SealPorts = Required<
  Pick<AssignmentsPorts, "fetchAssignmentSealPreviewApi" | "sealExpiredAssignmentApi">
>;

export function AssignmentSealAction({ assignment }: { assignment: TeacherAssignment }) {
  const { fetchAssignmentSealPreviewApi, sealExpiredAssignmentApi } = usePortalClients();
  const [open, setOpen] = useState(false);
  if (!fetchAssignmentSealPreviewApi || !sealExpiredAssignmentApi) return null;

  return (
    <>
      <Button
        type="button"
        variant="outline"
        className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
        onClick={() => setOpen(true)}
      >
        <CalendarCheck aria-hidden className="size-3.5" />
        {copy.open}
      </Button>
      {open && (
        <AssignmentSealDialog
          key={assignment.id}
          assignment={assignment}
          fetchAssignmentSealPreviewApi={fetchAssignmentSealPreviewApi}
          sealExpiredAssignmentApi={sealExpiredAssignmentApi}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function SealCounts({ preview }: { preview: AssignmentSealPreview }) {
  const rows = [
    ["过期可封存", preview.eligibleCount],
    ["其中未开始（按白卷交卷）", preview.unstartedCount],
    ["延期仍有效", preview.extendedCount],
    ["已交卷", preview.sealedCount],
    ["未到期", preview.openCount],
  ] as const;
  return (
    <dl className="space-y-2 rounded-lg bg-muted/60 p-3 text-sm tabular-nums">
      {rows.map(([label, count], i) => (
        <div
          key={label}
          className={`flex justify-between gap-3 ${i === 0 ? "font-semibold" : "text-muted-foreground"}`}
        >
          <dt>{label}</dt>
          <dd className="shrink-0">{count} 人</dd>
        </div>
      ))}
    </dl>
  );
}

function sealFailure(error: Error | null) {
  if (!error) return null;
  if (!(error instanceof ApiError) || error.status >= 500 || error.status === 408) {
    return { message: copy.unknown, retryOriginal: true };
  }
  switch (error.code) {
    case "ASSIGNMENT_SEAL_STALE":
      return { message: copy.stale, retryOriginal: false };
    case "WORKFLOW_MUTATION_CONFLICT":
      return { message: copy.conflict, retryOriginal: false };
    case "NO_EXPIRED_RUNS":
      return { message: copy.empty, retryOriginal: false };
    default:
      return { message: error.message, retryOriginal: false };
  }
}

function AssignmentSealDialog({
  assignment,
  fetchAssignmentSealPreviewApi,
  sealExpiredAssignmentApi,
  onClose,
}: SealPorts & { assignment: TeacherAssignment; onClose: () => void }) {
  const { id } = assignment;
  const queryClient = useQueryClient();
  const dialogId = useId();
  const sending = useRef(false);
  // 每次打开单独取数，确认前禁止在后台替换教师看到的版本。
  const preview = useQuery({
    queryKey: ["teacher", "assignment-seal-preview", id, dialogId],
    queryFn: ({ signal }) => fetchAssignmentSealPreviewApi(id, signal),
    retry: false,
    gcTime: 0,
    staleTime: "static",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    networkMode: "always",
  });
  const seal = useMutation({
    mutationFn: sealExpiredAssignmentApi,
    networkMode: "always",
    retry: false,
    onSuccess: () => invalidateMarkCaches(queryClient),
    onError: () => {
      sending.current = false;
    },
  });
  const failure = sealFailure(seal.error);
  const loading = preview.isPending || preview.isFetching;
  const needsPreview = preview.isError || (failure && !failure.retryOriginal);
  const data = loading || needsPreview || seal.isSuccess ? undefined : preview.data;

  function confirm() {
    if (sending.current || !data?.eligibleCount) return;
    sending.current = true;
    seal.mutate(
      seal.variables ?? { id, version: data.version, clientMutationId: randomUuid() },
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !seal.isPending) onClose();
      }}
    >
      <DialogContent closeDisabled={seal.isPending} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{copy.open}</DialogTitle>
          <DialogDescription className="break-words">{assignment.title}</DialogDescription>
        </DialogHeader>
        {loading && <p role="status" className="text-sm">正在核对交卷和延期人数…</p>}
        {preview.isError && !loading && (
          <p role="alert" className="text-sm text-destructive">预览加载失败，请重新预览。</p>
        )}
        {data && (
          <>
            <SealCounts preview={data} />
            <p className="text-sm leading-6">{data.eligibleCount ? copy.caution : copy.empty}</p>
            <p className="text-sm text-muted-foreground">{copy.unaffected}</p>
          </>
        )}
        {!loading && failure && (
          <p role="alert" className="text-sm text-destructive">{failure.message}</p>
        )}
        {seal.isSuccess && (
          <p role="status" className="text-sm">已封存 {seal.data.sealedCount} 人的作答。</p>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 px-5"
            disabled={seal.isPending}
            onClick={onClose}
          >
            {seal.isSuccess ? "完成" : "取消"}
          </Button>
          {!loading && needsPreview && (
            <Button
              type="button"
              className="min-h-11 px-5"
              onClick={() => void preview.refetch().then(() => seal.reset())}
            >
              {copy.refresh}
            </Button>
          )}
          {data && data.eligibleCount > 0 && (
            <Button
              type="button"
              variant="destructive"
              className="min-h-11 px-5"
              disabled={seal.isPending}
              onClick={confirm}
            >
              {seal.isPending ? (
                <><Loader2 aria-hidden className="animate-spin" />封存中…</>
              ) : failure ? copy.retry : copy.confirm}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
