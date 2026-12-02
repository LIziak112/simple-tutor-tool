import { ChevronLeft } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ErrorState } from "@/components/patterns/ErrorState";
import { LoadingSkeleton } from "@/components/patterns/LoadingSkeleton";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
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
import { CourseAttachmentsTab } from "@/features/attachments/CourseAttachmentsTab";
import { CourseCatalogTab } from "@/features/courses/CourseCatalogTab";
import { CourseHeader } from "@/features/courses/CourseHeader";
import { CourseMembersTab } from "@/features/courses/CourseMembersTab";
import { CourseProgressTab } from "@/features/courses/CourseProgressTab";
import { CourseReviewSettings } from "@/features/courses/CourseReviewSettings";
import {
  useCourseDetail,
  useUpdateCourse,
} from "@/features/courses/course-queries";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";

type Tab = "catalog" | "attachments" | "members" | "progress";

const TABS: { key: Tab; label: string }[] = [
  { key: "catalog", label: "目录" },
  { key: "attachments", label: "资料" },
  { key: "members", label: "成员" },
  { key: "progress", label: "进度" },
];

export function CourseEditPage() {
  const routes = usePortalRoutes();
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const detailQuery = useCourseDetail(id);
  const [tab, setTab] = useState<Tab>("catalog");
  const [editOpen, setEditOpen] = useState(false);

  if (detailQuery.isPending) {
    return (
      <PageShellContainer width="wide">
        <LoadingSkeleton label="正在加载课程" count={3} />
      </PageShellContainer>
    );
  }

  if (detailQuery.isError) {
    const err = detailQuery.error;
    return (
      <PageShellContainer as="section" width="reading" className="gap-4">
        <Link
          to={routes.management("courses")}
          className="flex min-h-11 w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ChevronLeft aria-hidden className="size-4" />
          返回课程列表
        </Link>
        <ErrorState
          title="课程加载失败"
          message={err instanceof Error ? err.message : "网络异常，请稍后重试"}
          onRetry={() => void detailQuery.refetch()}
        />
      </PageShellContainer>
    );
  }

  const detail = detailQuery.data;

  return (
    <PageShellContainer as="section" width="wide" className="gap-4">
      <CourseHeader
        courseId={detail.id}
        name={detail.name}
        description={detail.description}
        archived={detail.archived}
        onEdit={() => setEditOpen(true)}
        onAssign={() =>
          void navigate(
            routes.management(
              `assignments?courseId=${encodeURIComponent(detail.id)}&compose=1`,
            ),
          )
        }
        onDeleted={() => void navigate(routes.management("courses"))}
      />

      <CourseReviewSettings
        key={detail.id}
        courseId={detail.id}
        examType={detail.examType}
        reviewTemplateId={detail.reviewTemplateId}
      />

      <div
        role="tablist"
        aria-label="课程页签"
        className="inline-flex w-fit flex-wrap items-center gap-1 rounded-xl border border-[var(--border-hairline)] bg-muted/60 p-1"
      >
        {TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            onClick={() => setTab(item.key)}
            className={`flex min-h-9 items-center rounded-lg px-4 text-[13px] font-medium outline-none transition-all focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 tabular-nums ${
              tab === item.key
                ? "bg-card font-semibold text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {item.label}
            {item.key === "members" && `（${detail.members.length}）`}
          </button>
        ))}
      </div>

      {tab === "catalog" && (
        <CourseCatalogTab courseId={detail.id} detail={detail} />
      )}
      {tab === "attachments" && <CourseAttachmentsTab courseId={detail.id} />}
      {tab === "members" && (
        <CourseMembersTab courseId={detail.id} detail={detail} />
      )}
      {tab === "progress" && <CourseProgressTab courseId={detail.id} />}

      {editOpen && (
        <EditCourseDialog
          courseId={detail.id}
          name={detail.name}
          description={detail.description}
          onClose={() => setEditOpen(false)}
        />
      )}
    </PageShellContainer>
  );
}

function EditCourseDialog({
  courseId,
  name,
  description,
  onClose,
}: {
  courseId: string;
  name: string;
  description: string | null;
  onClose: () => void;
}) {
  const [nextName, setNextName] = useState(name);
  const [nextDescription, setNextDescription] = useState(description ?? "");
  const updateMutation = useUpdateCourse(courseId);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>编辑课程信息</DialogTitle>
          <DialogDescription>课程名与简介会展示给学生。</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            updateMutation.mutate(
              {
                name: nextName.trim(),
                ...(nextDescription.trim().length > 0
                  ? { description: nextDescription.trim() }
                  : { description: null }),
              },
              { onSuccess: onClose },
            );
          }}
        >
          <div className="flex flex-col gap-1.5">
            <label htmlFor="edit-course-name" className="text-sm">
              课程名
            </label>
            <Input
              id="edit-course-name"
              value={nextName}
              onChange={(e) => setNextName(e.target.value)}
              required
              maxLength={100}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="edit-course-description" className="text-sm">
              简介（可选，清空则删除）
            </label>
            <Input
              id="edit-course-description"
              value={nextDescription}
              onChange={(e) => setNextDescription(e.target.value)}
              maxLength={500}
            />
          </div>
          {updateMutation.isError && (
            <p role="alert" className="text-sm text-destructive">
              {updateMutation.error instanceof Error
                ? updateMutation.error.message
                : "保存失败，请稍后重试"}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={onClose}
              disabled={updateMutation.isPending}
            >
              取消
            </Button>
            <Button
              busy={updateMutation.isPending}
              type="submit"
              className="min-h-11 px-4"
              disabled={
                updateMutation.isPending || nextName.trim().length === 0
              }
            >
              保存
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default CourseEditPage;
