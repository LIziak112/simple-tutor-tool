import type {
  LibraryLectureSummary,
  LibraryQuestionRef,
  LibraryUnitSummary,
} from "@tutor/contract";
import {
  ChevronRight,
  ClipboardList,
  Download,
  FolderInput,
  Package,
  PencilLine,
  Settings2,
  Share2,
  Trash2,
} from "lucide-react";
import { LessonBadge } from "@/components/source-badge";
import { Button } from "@/components/ui/button";
import { BatchBar } from "@/features/library/LibraryBatchDialogs";
import {
  LibraryEmpty,
  ListError,
  ListSkeleton,
} from "@/features/library/LibraryListStates";
import { UnitQuestionTable } from "@/features/library/UnitQuestionTable";
import { formatCnTime, formatRelativeTime } from "@/lib/time";

function BatchActionButtons({
  disabled,
  onBatchMove,
  onBatchCourse,
  onBatchPublish,
  onBatchDelete,
}: {
  readonly disabled: boolean;
  readonly onBatchMove: () => void;
  readonly onBatchCourse: () => void;
  readonly onBatchPublish: () => void;
  readonly onBatchDelete: () => void;
}) {
  return (
    <>
      <Button
        type="button"
        variant="outline"
        className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
        disabled={disabled}
        onClick={onBatchMove}
      >
        <FolderInput aria-hidden />
        移动到文件夹…
      </Button>
      <Button
        type="button"
        variant="outline"
        className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
        disabled={disabled}
        onClick={onBatchCourse}
      >
        <ClipboardList aria-hidden />
        加入课程…
      </Button>
      <Button
        type="button"
        variant="outline"
        className="min-h-9 px-3 text-xs pointer-coarse:min-h-11"
        disabled={disabled}
        onClick={onBatchPublish}
      >
        <Share2 aria-hidden />
        发布到共享…
      </Button>
      <Button
        type="button"
        variant="outline"
        className="min-h-9 px-3 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive pointer-coarse:min-h-11"
        disabled={disabled}
        onClick={onBatchDelete}
      >
        <Trash2 aria-hidden />
        删除
      </Button>
    </>
  );
}

export interface LectureListViewProps {
  readonly pending: boolean;
  readonly error: string | null;
  readonly lectures: LibraryLectureSummary[];
  readonly selected: Set<string>;
  readonly onSelectAll: () => void;
  readonly onToggle: (id: string) => void;
  readonly onRetry: () => void;
  readonly onEdit: (id: string) => void;
  readonly onExport: (id: string) => void;
  readonly onExportPack: (id: string) => void;
  readonly onDelete: (lecture: LibraryLectureSummary) => void;
  readonly onBatchMove: () => void;
  readonly onBatchDelete: () => void;
  readonly onBatchCourse: () => void;
  readonly onBatchPublish: () => void;
}

export function LectureListView({
  pending,
  error,
  lectures,
  selected,
  onSelectAll,
  onToggle,
  onRetry,
  onEdit,
  onExport,
  onExportPack,
  onDelete,
  onBatchMove,
  onBatchDelete,
  onBatchCourse,
  onBatchPublish,
}: LectureListViewProps) {
  if (pending) return <ListSkeleton label="正在加载讲义…" />;
  if (error !== null) return <ListError message={error} onRetry={onRetry} />;
  if (lectures.length === 0) return <LibraryEmpty />;
  const allSelected = selected.size === lectures.length;
  return (
    <div className="space-y-2">
      <BatchBar
        count={selected.size}
        actions={
          <BatchActionButtons
            disabled={selected.size === 0}
            onBatchMove={onBatchMove}
            onBatchCourse={onBatchCourse}
            onBatchPublish={onBatchPublish}
            onBatchDelete={onBatchDelete}
          />
        }
      >
        <label className="flex min-h-9 cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground select-none hover:text-foreground pointer-coarse:min-h-11">
          <input
            type="checkbox"
            checked={allSelected}
            onChange={onSelectAll}
            aria-label="全选当前筛选结果"
            className="size-4 accent-primary"
          />
          <span className="tabular-nums">全选（{lectures.length}）</span>
        </label>
      </BatchBar>
      <ul className="space-y-1.5">
        {lectures.map((lecture) => (
          <li
            key={lecture.id}
            className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-[var(--border-hairline)] bg-card px-3.5 py-2.5 shadow-[var(--card-shadow)] transition-shadow hover:shadow-[var(--card-hover-shadow)]"
          >
            <label className="flex size-9 shrink-0 cursor-pointer items-center justify-center pointer-coarse:size-11">
              <input
                type="checkbox"
                checked={selected.has(lecture.id)}
                onChange={() => onToggle(lecture.id)}
                aria-label={`选择讲义 ${lecture.title}`}
                className="size-4 shrink-0 accent-primary"
              />
            </label>
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-center gap-2 text-sm">
                {lecture.kind === "lesson" ? <LessonBadge /> : null}
                <span className="min-w-0 font-semibold break-words">
                  {lecture.title}
                </span>
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                被 {lecture.courseCount} 个课程引用 ·{" "}
                <time
                  dateTime={lecture.updatedAt}
                  title={formatCnTime(lecture.updatedAt)}
                >
                  {formatRelativeTime(lecture.updatedAt)}
                </time>
              </p>
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                className="size-9 shrink-0 pointer-coarse:size-11"
                aria-label={`编辑讲义 ${lecture.title}`}
                onClick={() => onEdit(lecture.id)}
              >
                <PencilLine aria-hidden className="size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="size-9 shrink-0 pointer-coarse:size-11"
                aria-label={`导出讲义 ${lecture.title}`}
                onClick={() => onExport(lecture.id)}
              >
                <Download aria-hidden className="size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="size-9 shrink-0 pointer-coarse:size-11"
                aria-label={`导出教学包 ${lecture.title}`}
                onClick={() => onExportPack(lecture.id)}
              >
                <Package aria-hidden className="size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="size-9 shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive pointer-coarse:size-11"
                aria-label={`删除讲义 ${lecture.title}`}
                onClick={() => onDelete(lecture)}
              >
                <Trash2 aria-hidden className="size-4" />
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface UnitListViewProps {
  readonly pending: boolean;
  readonly error: string | null;
  readonly units: LibraryUnitSummary[];
  readonly selected: Set<string>;
  readonly onSelectAll: () => void;
  readonly onToggle: (id: string) => void;
  readonly onRetry: () => void;
  readonly onOpenDetail: (id: string) => void;
  readonly onExport: (id: string) => void;
  readonly onExportPack: (id: string) => void;
  readonly onDelete: (unit: LibraryUnitSummary) => void;
  readonly onEditQuestion: (ref: LibraryQuestionRef) => void;
  readonly onDeleteQuestion: (ref: LibraryQuestionRef) => void;
  readonly onBatchMove: () => void;
  readonly onBatchDelete: () => void;
  readonly onBatchCourse: () => void;
  readonly onBatchPublish: () => void;
}

export function UnitListView({
  pending,
  error,
  units,
  selected,
  onSelectAll,
  onToggle,
  onRetry,
  onOpenDetail,
  onExport,
  onExportPack,
  onDelete,
  onEditQuestion,
  onDeleteQuestion,
  onBatchMove,
  onBatchDelete,
  onBatchCourse,
  onBatchPublish,
}: UnitListViewProps) {
  if (pending) return <ListSkeleton label="正在加载练习单元…" />;
  if (error !== null) return <ListError message={error} onRetry={onRetry} />;
  if (units.length === 0) return <LibraryEmpty />;
  const allSelected = selected.size === units.length;
  return (
    <div className="space-y-2">
      <BatchBar
        count={selected.size}
        actions={
          <BatchActionButtons
            disabled={selected.size === 0}
            onBatchMove={onBatchMove}
            onBatchCourse={onBatchCourse}
            onBatchPublish={onBatchPublish}
            onBatchDelete={onBatchDelete}
          />
        }
      >
        <label className="flex min-h-9 cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground select-none hover:text-foreground pointer-coarse:min-h-11">
          <input
            type="checkbox"
            checked={allSelected}
            onChange={onSelectAll}
            aria-label="全选当前筛选结果"
            className="size-4 accent-primary"
          />
          <span className="tabular-nums">全选（{units.length}）</span>
        </label>
      </BatchBar>
      <ul className="space-y-2">
        {units.map((unit) => (
          <li
            key={unit.id}
            className="rounded-xl border border-[var(--border-hairline)] bg-card px-3.5 py-2.5 shadow-[var(--card-shadow)] transition-shadow hover:shadow-[var(--card-hover-shadow)]"
          >
            <div className="grid grid-cols-[2.25rem_minmax(0,1fr)_auto] items-start gap-x-2 gap-y-2">
              <label className="mt-0.5 flex size-9 shrink-0 cursor-pointer items-center justify-center pointer-coarse:size-11">
                <input
                  type="checkbox"
                  checked={selected.has(unit.id)}
                  onChange={() => onToggle(unit.id)}
                  aria-label={`选择单元 ${unit.title}`}
                  className="size-4 shrink-0 accent-primary"
                />
              </label>

              <details className="group col-start-2 row-start-1 col-end-4 min-w-0 sm:col-end-3">
                <summary className="grid min-h-9 cursor-pointer list-none grid-cols-[1rem_minmax(0,1fr)] items-start gap-x-2 gap-y-0.5 rounded-lg py-1 outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                  <ChevronRight
                    aria-hidden
                    className="mt-1 size-4 shrink-0 text-muted-foreground motion-safe:transition-transform group-open:rotate-90"
                  />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        data-testid="unit-title"
                        className="min-w-0 text-sm font-semibold break-words text-foreground"
                      >
                        {unit.title}
                      </span>
                      {unit.topic !== null ? (
                        <span className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                          {unit.topic}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground tabular-nums">
                      {unit.questionCount} 题 · 被 {unit.courseCount} 个课程引用 ·{" "}
                      {unit.assignmentCount} 个作业使用
                    </p>
                  </div>
                </summary>

                <div className="mt-2.5 space-y-2 border-t border-[var(--border-hairline)] pt-2.5">
                  {unit.knowledge.length > 0 ? (
                    <p className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="text-muted-foreground">本单元考点：</span>
                      {unit.knowledge.map((name) => (
                        <span
                          key={name}
                          className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
                        >
                          {name}
                        </span>
                      ))}
                    </p>
                  ) : null}
                  <UnitQuestionTable
                    unit={unit}
                    actions={{ onEditQuestion, onDeleteQuestion }}
                  />
                </div>
              </details>

              <div className="col-start-2 row-start-2 flex shrink-0 items-center justify-end gap-0.5 sm:col-start-3 sm:row-start-1">
                <Button
                  type="button"
                  variant="ghost"
                  className="size-9 shrink-0 pointer-coarse:size-11"
                  aria-label={`单元信息 ${unit.title}`}
                  onClick={() => onOpenDetail(unit.id)}
                >
                  <Settings2 aria-hidden className="size-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="size-9 shrink-0 pointer-coarse:size-11"
                  aria-label={`导出单元 ${unit.title}`}
                  onClick={() => onExport(unit.id)}
                >
                  <Download aria-hidden className="size-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="size-9 shrink-0 pointer-coarse:size-11"
                  aria-label={`导出教学包 ${unit.title}`}
                  onClick={() => onExportPack(unit.id)}
                >
                  <Package aria-hidden className="size-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="size-9 shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive pointer-coarse:size-11"
                  aria-label={`删除单元 ${unit.title}`}
                  onClick={() => onDelete(unit)}
                >
                  <Trash2 aria-hidden className="size-4" />
                </Button>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
