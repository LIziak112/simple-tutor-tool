import type { CourseDetailItem } from "@tutor/contract";
import {
  CheckCircle2,
  CircleAlert,
  FolderUp,
  Images,
  Loader2,
  RefreshCw,
} from "lucide-react";
import type { RefObject } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { catalogTreeRows } from "@/features/courses/catalog-tree";
import type { useCompanionImages } from "@/pages/teacher/use-companion-images";

/** 随行图片上传进度与同名冲突卡片（Wave 3 Slice 3A 行为不变抽离） */
export function ImportCompanionMediaCard({
  companion,
  uploadDone,
  uploadTotal,
}: {
  companion: ReturnType<typeof useCompanionImages>;
  uploadDone: number;
  uploadTotal: number;
}) {
  if (companion.images.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-sm font-medium">
          <Images aria-hidden className="size-4 shrink-0" />
          关联图片
        </span>
        <span className="text-xs text-muted-foreground">
          {companion.uploadingCount > 0
            ? `自动上传中…（已完成 ${uploadDone} / 共 ${uploadTotal} 张）`
            : `将上传 ${uploadTotal} 张 · 成功 ${companion.uploadedCount} · 失败 ${companion.failedCount}`}
        </span>
      </div>
      <ul
        aria-label="关联图片上传结果"
        className="flex flex-col divide-y divide-border"
      >
        {companion.images
          .filter((image) => companion.pairedPaths.has(image.path))
          .map((image) => {
            const state = companion.uploads[image.path];
            return (
              <li
                key={image.path}
                className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5 text-xs"
              >
                <span
                  className="min-w-0 max-w-72 truncate font-mono"
                  title={image.path}
                >
                  {image.path}
                </span>
                {state === undefined || state.phase === "uploading" ? (
                  <span className="flex items-center gap-1 text-muted-foreground">
                    <Loader2 aria-hidden className="size-3.5 animate-spin" />
                    上传中…
                  </span>
                ) : state.phase === "uploaded" ? (
                  <span className="flex min-w-0 items-center gap-1 text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 aria-hidden className="size-3.5 shrink-0" />
                    <span
                      className="truncate font-mono"
                      title={state.serverSrc ?? ""}
                    >{`→ ${state.serverSrc ?? ""}`}</span>
                  </span>
                ) : (
                  <span className="flex min-w-0 items-center gap-1 font-medium text-destructive">
                    <CircleAlert aria-hidden className="size-3.5 shrink-0" />
                    {state.error}
                  </span>
                )}
              </li>
            );
          })}
      </ul>
      {companion.pairing.conflicts.length > 0 ? (
        <div className="rounded-md bg-amber-500/10 px-3 py-2 text-xs leading-relaxed text-amber-700 dark:text-amber-400">
          {companion.pairing.conflicts.map((conflict) => (
            <p key={conflict.src}>
              同名冲突：所选文件里有多个「{conflict.name}
              」，无法确定「{conflict.src}
              」对应哪一张，该引用未改写、未上传（不冒传错图的险）。请只保留一份同名文件后重新选择。
            </p>
          ))}
        </div>
      ) : null}
      {companion.failedCount > 0 && companion.uploadingCount === 0 ? (
        <Button
          type="button"
          variant="outline"
          className="min-h-11 w-fit px-3 text-xs"
          onClick={companion.retryFailed}
        >
          <RefreshCw aria-hidden />
          重试失败图片（{companion.failedCount} 张）
        </Button>
      ) : null}
      {companion.unreferencedCount > 0 ? (
        <p className="text-xs leading-relaxed text-muted-foreground">
          另有 {companion.unreferencedCount}{" "}
          个所选图片未被任何文档引用，不会上传。
        </p>
      ) : null}
    </div>
  );
}

/** 导入目标文件夹与课程快捷配置网格（Wave 3 Slice 3A 行为不变抽离） */
export function ImportTargetOptionsSection({
  pickedCount,
  folderSelection,
  onFolderSelectionChange,
  folders,
  createTriggerRef,
  onOpenCreateFolder,
  autoSubdir,
  onAutoSubdirChange,
  addToCourseOn,
  onAddToCourseOnChange,
  coursesPending,
  coursesError,
  onRetryCourses,
  courseOptions,
  courseSelection,
  onCourseSelectionChange,
  courseParentId,
  onCourseParentIdChange,
  targetCoursePending,
  targetCourseError,
  targetCourseItems,
  onRetryTargetCourse,
  courseAutoSubdir,
  onCourseAutoSubdirChange,
  courseVisible,
  onCourseVisibleChange,
}: {
  pickedCount: number;
  folderSelection: string;
  onFolderSelectionChange: (value: string) => void;
  folders: readonly { id: string; name: string }[];
  createTriggerRef: RefObject<HTMLButtonElement | null>;
  onOpenCreateFolder: () => void;
  autoSubdir: boolean;
  onAutoSubdirChange: (checked: boolean) => void;
  addToCourseOn: boolean;
  onAddToCourseOnChange: (checked: boolean) => void;
  coursesPending: boolean;
  coursesError: boolean;
  onRetryCourses: () => void;
  courseOptions: readonly { id: string; title: string }[];
  courseSelection: string;
  onCourseSelectionChange: (courseId: string) => void;
  courseParentId: string;
  onCourseParentIdChange: (parentId: string) => void;
  targetCoursePending: boolean;
  targetCourseError: boolean;
  targetCourseItems: readonly CourseDetailItem[];
  onRetryTargetCourse: () => void;
  courseAutoSubdir: boolean;
  onCourseAutoSubdirChange: (checked: boolean) => void;
  courseVisible: boolean;
  onCourseVisibleChange: (checked: boolean) => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-3 border-t border-border pt-4 sm:grid-cols-2">
      <div className="flex flex-col gap-1.5">
        <label htmlFor="import-folder" className="text-sm font-medium">
          目标文件夹
        </label>
        <Select value={folderSelection} onValueChange={onFolderSelectionChange}>
          <SelectTrigger
            id="import-folder"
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
        <Button
          type="button"
          variant="ghost"
          className="min-h-11 w-fit px-2 text-sm text-muted-foreground"
          ref={createTriggerRef}
          onClick={onOpenCreateFolder}
        >
          + 就地新建文件夹
        </Button>
      </div>

      <div className="flex flex-col gap-1.5">
        {pickedCount >= 2 ? (
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={autoSubdir}
              onChange={(e) => onAutoSubdirChange(e.target.checked)}
              className="size-5 accent-primary"
            />
            按子目录自动建文件夹
          </label>
        ) : (
          <p className="min-h-11 text-xs leading-relaxed text-muted-foreground">
            清单达到 2 条批量导入时，可按文件所在子目录自动建文件夹。
          </p>
        )}
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={addToCourseOn}
            onChange={(e) => onAddToCourseOnChange(e.target.checked)}
            className="size-5 accent-primary"
          />
          同时加入课程
        </label>
        {addToCourseOn ? (
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="import-course" className="sr-only">
              选择课程
            </label>
            <Select
              disabled={coursesPending || coursesError}
              value={courseSelection}
              onValueChange={onCourseSelectionChange}
            >
              <SelectTrigger
                id="import-course"
                aria-label="选择课程"
                className="min-h-11 flex-1"
              >
                <SelectValue
                  placeholder={coursesPending ? "正在加载课程…" : "选择课程…"}
                />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="">
                  {coursesPending ? "正在加载课程…" : "选择课程…"}
                </SelectItem>
                {courseOptions.map((course) => (
                  <SelectItem key={course.id} value={course.id}>
                    {course.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="flex w-full flex-col gap-1 text-sm">
              <label htmlFor="import-course-parent">课程内位置</label>
              <Select
                value={courseParentId}
                onValueChange={onCourseParentIdChange}
                disabled={targetCoursePending || targetCourseError}
              >
                <SelectTrigger
                  id="import-course-parent"
                  aria-label="课程内位置"
                  className="min-h-11 w-full"
                >
                  <SelectValue placeholder="根目录（未分组）" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="">根目录（未分组）</SelectItem>
                  {catalogTreeRows([...targetCourseItems])
                    .filter((row) => row.item.kind === "section")
                    .map((row) => (
                      <SelectItem key={row.item.id} value={row.item.id}>
                        {row.path}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={courseAutoSubdir}
                onChange={(e) => onCourseAutoSubdirChange(e.target.checked)}
              />
              在目标位置按来源子目录创建嵌套文件夹
            </label>
            {targetCourseError && (
              <p role="alert" className="text-sm text-destructive">
                课程目录读取失败，
                <Button
                  type="button"
                  variant="ghost"
                  onClick={onRetryTargetCourse}
                >
                  重试
                </Button>
              </p>
            )}
            {coursesError && (
              <p role="alert" className="text-sm text-destructive">
                课程加载失败
                <Button
                  type="button"
                  variant="outline"
                  onClick={onRetryCourses}
                >
                  重试课程加载
                </Button>
              </p>
            )}
            <label className="flex min-h-11 items-center gap-1.5 text-sm">
              <input
                type="checkbox"
                checked={courseVisible}
                onChange={(e) => onCourseVisibleChange(e.target.checked)}
                className="size-5 accent-primary"
              />
              对学生可见
            </label>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** 就地新建文件夹模态框（Wave 3 Slice 3A 行为不变抽离） */
export function ImportCreateFolderDialog({
  open,
  creatingFolder,
  newFolderName,
  createFolderError,
  folderNameRef,
  createTriggerRef,
  onOpenChange,
  onNameChange,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  creatingFolder: boolean;
  newFolderName: string;
  createFolderError: string | null;
  folderNameRef: RefObject<HTMLInputElement | null>;
  createTriggerRef: RefObject<HTMLButtonElement | null>;
  onOpenChange: (open: boolean) => void;
  onNameChange: (name: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!creatingFolder) onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        className="w-[calc(100%-2rem)] max-w-md p-4"
        closeDisabled={creatingFolder}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          folderNameRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          createTriggerRef.current?.focus();
        }}
        onEscapeKeyDown={(event) => {
          if (creatingFolder) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (creatingFolder) event.preventDefault();
        }}
      >
        <DialogTitle className="flex items-center gap-2 pr-10 text-sm">
          <FolderUp aria-hidden className="size-4 text-muted-foreground" />
          新建文件夹
        </DialogTitle>
        <DialogDescription className="text-xs">
          新建后自动选为目标文件夹；同名文件夹已存在时会提示。
        </DialogDescription>
        <Input
          ref={folderNameRef}
          aria-label="文件夹名"
          value={newFolderName}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder="如：第一章 有理数"
          className="mt-3 min-h-11"
        />
        {createFolderError !== null ? (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {createFolderError}
          </p>
        ) : null}
        <DialogFooter className="mt-3">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 px-4"
            onClick={onCancel}
            disabled={creatingFolder}
          >
            取消
          </Button>
          <Button
            type="button"
            className="min-h-11 px-4"
            disabled={creatingFolder || newFolderName.trim().length === 0}
            onClick={onConfirm}
          >
            {creatingFolder ? (
              <>
                <Loader2 aria-hidden className="animate-spin" />
                创建中…
              </>
            ) : (
              "创建"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
