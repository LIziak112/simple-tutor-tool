import type {
  LibraryLectureSummary,
  LibraryUnitSummary,
} from "@tutor/contract";
import {
  ClipboardList,
  FolderInput,
  RotateCcw,
  Share2,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useContentTree } from "@/features/content/content-queries";
import { catalogTreeRows } from "@/features/courses/catalog-tree";
import { useCourseDetail } from "@/features/courses/course-queries";
import {
  ListError,
  ListSkeleton,
} from "@/features/library/LibraryListStates";
import type { ResourceDeleteTarget } from "@/features/library/ResourceDeleteDialog";
import { formatRelativeTime } from "@/lib/time";

/** 批量操作的目标（移动 / 加入课程 / 发布到共享共用：类型 + 选中 id 集） */
export interface BatchTarget {
  kind: "lecture" | "unit";
  ids: string[];
}

/** 列表工具栏：左侧全选，选中 > 0 时展开批量操作（§4-2） */
export function BatchBar({
  count,
  actions,
  children,
}: {
  count: number;
  actions: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-11 flex-wrap items-center gap-2 border-b border-border pb-2">
      {children}
      {count > 0 ? (
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">已选 {count} 项</span>
          {actions}
        </span>
      ) : null}
    </div>
  );
}

/** 回收站视图 */
export function LibraryRecycleView({
  lecturesPending,
  unitsPending,
  lecturesError,
  unitsError,
  lectures,
  units,
  onRetry,
  onRestore,
  onPurge,
}: {
  lecturesPending: boolean;
  unitsPending: boolean;
  lecturesError: string | null;
  unitsError: string | null;
  lectures: LibraryLectureSummary[];
  units: LibraryUnitSummary[];
  onRetry: () => void;
  onRestore: (target: ResourceDeleteTarget) => void;
  onPurge: (target: ResourceDeleteTarget) => void;
}) {
  if (lecturesPending || unitsPending)
    return <ListSkeleton label="正在加载回收站…" />;
  if (lecturesError !== null || unitsError !== null) {
    return (
      <ListError
        message={lecturesError ?? (unitsError as string)}
        onRetry={onRetry}
      />
    );
  }
  if (lectures.length === 0 && units.length === 0) {
    return (
      <div className="mt-3 flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-card/50 px-6 py-16 text-center">
        <Trash2 aria-hidden className="size-10 text-muted-foreground" />
        <p className="text-sm font-medium">回收站是空的</p>
        <p className="max-w-sm text-sm text-muted-foreground">
          删除的讲义与练习单元会进入回收站，可随时恢复或彻底删除。
        </p>
      </div>
    );
  }
  return (
    <div className="mt-3 space-y-5">
      {units.length > 0 ? (
        <section aria-label="已删除的练习单元">
          <h2 className="px-1 text-xs font-medium tracking-wide text-muted-foreground">
            练习单元（{units.length}）
          </h2>
          <ul className="mt-1.5 space-y-1.5">
            {units.map((unit) => (
              <RecycleRow
                key={unit.id}
                name={unit.title}
                meta={`${unit.questionCount} 题 · 删除于 ${formatRelativeTime(unit.deletedAt ?? "")}`}
                onRestore={() =>
                  onRestore({ kind: "unit", id: unit.id, name: unit.title })
                }
                onPurge={() =>
                  onPurge({ kind: "unit", id: unit.id, name: unit.title })
                }
              />
            ))}
          </ul>
        </section>
      ) : null}
      {lectures.length > 0 ? (
        <section aria-label="已删除的讲义">
          <h2 className="px-1 text-xs font-medium tracking-wide text-muted-foreground">
            讲义（{lectures.length}）
          </h2>
          <ul className="mt-1.5 space-y-1.5">
            {lectures.map((lecture) => (
              <RecycleRow
                key={lecture.id}
                name={lecture.title}
                meta={`删除于 ${formatRelativeTime(lecture.deletedAt ?? "")}`}
                onRestore={() =>
                  onRestore({
                    kind: "lecture",
                    id: lecture.id,
                    name: lecture.title,
                  })
                }
                onPurge={() =>
                  onPurge({
                    kind: "lecture",
                    id: lecture.id,
                    name: lecture.title,
                  })
                }
              />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function RecycleRow({
  name,
  meta,
  onRestore,
  onPurge,
}: {
  name: string;
  meta: string;
  onRestore: () => void;
  onPurge: () => void;
}) {
  return (
    <li className="flex min-h-11 items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 opacity-80">
      <p className="min-w-0 flex-1 truncate text-sm font-medium">{name}</p>
      <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
        {meta}
      </span>
      <Button
        type="button"
        variant="outline"
        className="min-h-11 shrink-0 px-3"
        onClick={onRestore}
      >
        <RotateCcw aria-hidden />
        恢复
      </Button>
      <Button
        type="button"
        variant="ghost"
        className="min-h-11 shrink-0 px-3 text-destructive hover:bg-destructive/10 hover:text-destructive"
        title="彻底删除（仅当没有作答记录与作业引用时可用）"
        onClick={onPurge}
      >
        <Trash2 aria-hidden />
        彻底删除…
      </Button>
    </li>
  );
}

/** 批量移动到文件夹弹层（null = 未归类） */
export function BatchMoveDialog({
  folders,
  pending,
  onCancel,
  onConfirm,
}: {
  folders: { id: string; name: string }[];
  pending: boolean;
  onCancel: () => void;
  onConfirm: (folderId: string | null) => void;
}) {
  const [folderId, setFolderId] = useState<string>("none");
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onCancel())}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FolderInput aria-hidden className="size-4 text-muted-foreground" />
            移动到文件夹
          </DialogTitle>
          <DialogDescription>
            选中的资源将移动到目标文件夹（移入「未归类」= 不属于任何文件夹）。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <label htmlFor="batch-move-folder" className="text-sm font-medium">
            目标文件夹
          </label>
          <Select value={folderId} onValueChange={setFolderId}>
            <SelectTrigger
              id="batch-move-folder"
              aria-label="目标文件夹"
              className="min-h-11 w-full"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">未归类</SelectItem>
              {folders.map((folder) => (
                <SelectItem key={folder.id} value={folder.id}>
                  {folder.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 px-5"
            onClick={onCancel}
            disabled={pending}
          >
            取消
          </Button>
          <Button
            type="button"
            className="min-h-11 px-5"
            disabled={pending}
            onClick={() => onConfirm(folderId === "none" ? null : folderId)}
          >
            {pending ? "移动中…" : "移动"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 批量加入课程弹层（courseId + 可见开关；重复跳过） */
export function BatchCourseDialog({
  kind,
  ids,
  pending,
  onCancel,
  onConfirm,
}: {
  kind: "lecture" | "unit";
  ids: string[];
  pending: boolean;
  onCancel: () => void;
  onConfirm: (
    courseId: string,
    visible: boolean,
    parentId: string | null,
  ) => void;
}) {
  const coursesQuery = useContentTree();
  const [courseId, setCourseId] = useState("");
  const [visible, setVisible] = useState(true);
  const [parentId, setParentId] = useState("");
  const courses = coursesQuery.data?.courses ?? [];
  const effectiveCourseId = courseId || courses[0]?.id || "";
  const detailQuery = useCourseDetail(effectiveCourseId);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onCancel())}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ClipboardList
              aria-hidden
              className="size-4 text-muted-foreground"
            />
            加入课程
          </DialogTitle>
          <DialogDescription>
            选中的{kind === "unit" ? "单元" : "讲义"}将追加到课程目录末尾；
            已在本课程中的会自动跳过。
          </DialogDescription>
        </DialogHeader>
        {coursesQuery.isPending ? (
          <p className="text-sm text-muted-foreground">正在加载课程…</p>
        ) : coursesQuery.isError ? (
          <p role="alert" className="text-sm text-destructive">
            课程加载失败，请关闭后重试
          </p>
        ) : courses.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            还没有课程。请先在课程页创建。
          </p>
        ) : (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="batch-course" className="text-sm font-medium">
                目标课程
              </label>
              <Select
                value={effectiveCourseId}
                onValueChange={(val) => {
                  setCourseId(val);
                  setParentId("");
                }}
              >
                <SelectTrigger
                  id="batch-course"
                  aria-label="目标课程"
                  className="min-h-11 w-full"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {courses.map((course) => (
                    <SelectItem key={course.id} value={course.id}>
                      {course.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5 text-sm">
              <label htmlFor="batch-course-parent">课程内位置</label>
              <Select
                value={parentId}
                disabled={detailQuery.isPending || detailQuery.isError}
                onValueChange={setParentId}
              >
                <SelectTrigger
                  id="batch-course-parent"
                  aria-label="课程内位置"
                  className="min-h-11 w-full"
                >
                  <SelectValue placeholder="根目录（未分组）" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="">根目录（未分组）</SelectItem>
                  {catalogTreeRows(detailQuery.data?.items ?? [])
                    .filter((row) => row.item.kind === "section")
                    .map((row) => (
                      <SelectItem key={row.item.id} value={row.item.id}>
                        {row.path}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            {detailQuery.isError && (
              <p role="alert" className="text-sm text-destructive">
                目录加载失败，
                <Button
                  variant="ghost"
                  onClick={() => void detailQuery.refetch()}
                >
                  重试
                </Button>
              </p>
            )}
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={visible}
                onChange={(e) => setVisible(e.target.checked)}
                className="size-5 accent-primary"
              />
              添加后对学生可见
            </label>
          </div>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 px-5"
            onClick={onCancel}
            disabled={pending}
          >
            取消
          </Button>
          <Button
            type="button"
            className="min-h-11 px-5"
            disabled={
              pending ||
              effectiveCourseId.length === 0 ||
              detailQuery.isPending ||
              detailQuery.isError
            }
            onClick={() =>
              onConfirm(effectiveCourseId, visible, parentId || null)
            }
          >
            {pending ? "添加中…" : `加入（${ids.length} 项）`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 批量发布到共享确认弹层（快照语义说明，与单项发布确认弹层同一口径，D16） */
export function BatchPublishDialog({
  kind,
  ids,
  pending,
  onCancel,
  onConfirm,
}: {
  kind: "lecture" | "unit";
  ids: string[];
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const kindLabel = kind === "unit" ? "单元" : "讲义";
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onCancel())}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Share2 aria-hidden className="size-4 text-muted-foreground" />
            发布 {ids.length} 个{kindLabel}到共享目录？
          </DialogTitle>
          <DialogDescription>
            每个选中的{kindLabel}都会生成一份独立的快照文件（与「导出
            Markdown」同一格式），其他老师可在「共享」页查看并导入。
          </DialogDescription>
        </DialogHeader>
        <p className="rounded-lg bg-muted/50 px-3 py-2.5 text-sm text-muted-foreground">
          发布的是当前<strong className="text-foreground">已保存内容</strong>的
          <strong className="text-foreground">快照副本</strong>
          ——发布后继续修改源{kindLabel}，已发布文件不受影响。
        </p>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 px-5"
            onClick={onCancel}
            disabled={pending}
          >
            取消
          </Button>
          <Button
            type="button"
            className="min-h-11 px-5"
            disabled={pending}
            onClick={onConfirm}
          >
            {pending ? (
              "发布中…"
            ) : (
              <>
                <Share2 aria-hidden />
                确认发布（{ids.length} 项）
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
