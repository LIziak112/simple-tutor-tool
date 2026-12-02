import { useQuery } from "@tanstack/react-query";
import {
  ATTACHMENT_FORMAT_LABEL,
  attachmentFileUrl,
  formatAttachmentBytes,
} from "@tutor/contract";
import { Download, Paperclip } from "lucide-react";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import { formatCnTime } from "@/lib/time";

export const studentCourseAttachmentsKey = (courseId: string) =>
  ["student", "course-attachments", courseId] as const;

export function StudentCourseAttachments({ courseId }: { courseId: string }) {
  const { listStudentCourseAttachmentsApi } = usePortalClients();

  const query = useQuery({
    queryKey: studentCourseAttachmentsKey(courseId),
    queryFn: () => listStudentCourseAttachmentsApi(courseId),
    enabled: courseId.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  if (query.isError) {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        课程资料暂时加载不出来，
        <button
          type="button"
          className="underline underline-offset-4 hover:text-foreground"
          onClick={() => void query.refetch()}
        >
          重试
        </button>
      </p>
    );
  }
  if (query.data === undefined || query.data.attachments.length === 0) {
    return null;
  }

  return (
    <section
      aria-label="课程资料"
      data-testid="student-course-attachments"
      className="flex flex-col gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]"
    >
      <h2 className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground">
        <Paperclip aria-hidden className="size-3.5" />
        <span>资料（{query.data.attachments.length}）</span>
      </h2>
      <ul className="divide-y divide-[var(--border-hairline)]">
        {query.data.attachments.map((item) => (
          <li key={item.id}>
            <a
              href={attachmentFileUrl("student", item.id)}
              download={item.fileName}
              className="flex min-h-11 items-center gap-3 rounded-lg px-2 py-1.5 text-sm outline-none transition-colors hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="shrink-0 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
                {ATTACHMENT_FORMAT_LABEL[item.format]}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-foreground">
                  {item.fileName}
                </span>
                <span className="block text-xs tabular-nums text-muted-foreground">
                  {formatAttachmentBytes(item.bytes)}
                  {item.pageCount !== null && ` · ${item.pageCount} 页`}
                  {` · ${formatCnTime(item.createdAt)}`}
                </span>
              </span>
              <Download
                aria-hidden
                className="size-4 shrink-0 text-muted-foreground"
              />
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
