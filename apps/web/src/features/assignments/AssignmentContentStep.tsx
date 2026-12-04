/**
 * 布置作业向导第②步：从本课程练习或资源库挑选练习单元并维护作答顺序。
 */
import type { CourseDetailItem, LibraryUnitSummary } from "@tutor/contract";
import { Dumbbell, Library, Loader2, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { courseItemStatusLabel } from "@/features/courses/CourseCatalogTab";
import {
  AssignmentComposeSelectedListCard,
  distributionText,
} from "./AssignmentComposeSummaryCard";
import type { WizardUnit } from "./use-assignment-compose-wizard";

export function AssignmentContentStep({
  courseId,
  courseUnitItems,
  detailPending,
  detailError,
  detailRefetch,
  libraryUnits,
  libraryPending,
  libraryError,
  folders,
  selectedUnitIds,
  selectedUnits,
  totalQuestions,
  mergedTypeEntries,
  activeTab,
  folderId,
  search,
  onTabChange,
  onFolderChange,
  onSearchChange,
  onToggleUnit,
  onMoveUnit,
  onReorderUnits,
}: {
  courseId: string;
  courseUnitItems: CourseDetailItem[];
  detailPending: boolean;
  detailError: string | null;
  detailRefetch: () => void;
  libraryUnits: LibraryUnitSummary[];
  libraryPending: boolean;
  libraryError: string | null;
  folders: { id: string; name: string }[];
  selectedUnitIds: string[];
  selectedUnits: WizardUnit[];
  totalQuestions: number;
  mergedTypeEntries: [string, number][];
  activeTab: "course" | "library";
  folderId: string;
  search: string;
  onTabChange: (tab: "course" | "library") => void;
  onFolderChange: (folderId: string) => void;
  onSearchChange: (search: string) => void;
  onToggleUnit: (unitId: string, checked: boolean) => void;
  onMoveUnit: (index: number, offset: -1 | 1) => void;
  onReorderUnits: (orderedIds: string[]) => void;
}) {
  const q = search.trim().toLowerCase();
  const filteredLibraryUnits = libraryUnits
    .filter(
      (unit) =>
        folderId === "all" ||
        (folderId === "none"
          ? unit.folderId === null
          : unit.folderId === folderId),
    )
    .filter(
      (unit) =>
        q.length === 0 ||
        unit.title.toLowerCase().includes(q) ||
        unit.id.toLowerCase().includes(q) ||
        (unit.topic?.toLowerCase().includes(q) ?? false) ||
        unit.knowledge.some((point) => point.toLowerCase().includes(q)),
    );

  return (
    <section
      aria-label="第②步 选择内容"
      className="grid items-start gap-3 lg:grid-cols-2"
    >
      <div className="flex min-w-0 flex-col gap-2">
        <div
          role="tablist"
          aria-label="内容来源"
          className="flex flex-wrap items-center gap-2"
        >
          <Button
            role="tab"
            aria-selected={activeTab === "course"}
            variant={activeTab === "course" ? "secondary" : "outline"}
            className="min-h-10 pointer-coarse:min-h-11"
            disabled={courseId === ""}
            onClick={() => onTabChange("course")}
          >
            <Dumbbell aria-hidden />
            本课程练习
          </Button>
          <Button
            role="tab"
            aria-selected={activeTab === "library"}
            variant={activeTab === "library" ? "secondary" : "outline"}
            className="min-h-10 pointer-coarse:min-h-11"
            onClick={() => onTabChange("library")}
          >
            <Library aria-hidden />
            资源库
          </Button>
          {courseId === "" && (
            <span className="self-center text-xs text-muted-foreground">
              「本课程练习」先在第①步选择课程后可用
            </span>
          )}
        </div>

        {activeTab === "course" ? (
          detailPending ? (
            <p className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
              <Loader2 aria-hidden className="size-4 animate-spin" />
              正在加载课程目录…
            </p>
          ) : detailError !== null ? (
            <div role="alert" className="flex flex-col items-start gap-2">
              <p className="text-sm text-destructive">{detailError}</p>
              <Button
                variant="outline"
                className="min-h-11"
                onClick={detailRefetch}
              >
                重试
              </Button>
            </div>
          ) : courseUnitItems.length === 0 ? (
            <p className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-8 text-center text-sm text-muted-foreground">
              该课程目录还没有可布置的练习单元（已删除与无题目的条目不列出）。
            </p>
          ) : (
            <ul
              aria-label="本课程练习单元列表"
              className="flex max-h-72 flex-col gap-1 overflow-y-auto rounded-xl border border-[var(--border-hairline)] bg-card p-1.5"
            >
              {courseUnitItems.map((item) => {
                const unitId = item.refId ?? item.title;
                const selected = selectedUnitIds.includes(unitId);
                return (
                  <li key={unitId}>
                    <label className="flex min-h-10 cursor-pointer items-center gap-3 rounded-lg px-2.5 py-1.5 text-sm outline-none select-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11">
                      <input
                        type="checkbox"
                        className="size-4 accent-primary"
                        checked={selected}
                        onChange={(e) => onToggleUnit(unitId, e.target.checked)}
                      />
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {item.title}
                      </span>
                      <span className="shrink-0 rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                        {courseItemStatusLabel(item)}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                        {item.questionCount ?? 0} 题
                      </span>
                      {selected && (
                        <span className="shrink-0 rounded-md bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                          已选
                        </span>
                      )}
                    </label>
                  </li>
                );
              })}
            </ul>
          )
        ) : libraryPending ? (
          <p className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
            <Loader2 aria-hidden className="size-4 animate-spin" />
            正在加载资源库…
          </p>
        ) : libraryError !== null ? (
          <div role="alert" className="flex flex-col items-start gap-2">
            <p className="text-sm text-destructive">{libraryError}</p>
            <p className="text-xs text-muted-foreground">
              资源库加载失败不影响从「本课程练习」选择。
            </p>
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-2 sm:flex-row">
              <label className="sr-only" htmlFor="wizard-folder">
                文件夹筛选
              </label>
              <Select value={folderId} onValueChange={onFolderChange}>
                <SelectTrigger
                  id="wizard-folder"
                  aria-label="文件夹筛选"
                  className="min-h-10 min-w-36 pointer-coarse:min-h-11 sm:w-40"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部文件夹</SelectItem>
                  <SelectItem value="none">未归类</SelectItem>
                  {folders.map((folder) => (
                    <SelectItem key={folder.id} value={folder.id}>
                      {folder.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="relative flex-1">
                <Search
                  aria-hidden
                  className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
                />
                <label className="sr-only" htmlFor="wizard-search">
                  搜索单元
                </label>
                <Input
                  id="wizard-search"
                  className="min-h-10 pl-9 pointer-coarse:min-h-11"
                  value={search}
                  onChange={(e) => onSearchChange(e.target.value)}
                  placeholder="搜索单元标题 / 标识 / 主题 / 考点"
                />
              </div>
            </div>
            {filteredLibraryUnits.length === 0 ? (
              <p className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-8 text-center text-sm text-muted-foreground">
                资源库没有符合筛选的单元。可先到「导入」添加练习。
              </p>
            ) : (
              <ul
                aria-label="资源库单元列表"
                className="flex max-h-72 flex-col gap-1 overflow-y-auto rounded-xl border border-[var(--border-hairline)] bg-card p-1.5"
              >
                {filteredLibraryUnits.map((unit) => {
                  const selected = selectedUnitIds.includes(unit.id);
                  const empty = unit.questionCount === 0;
                  const distribution = distributionText(unit.typeDistribution);
                  return (
                    <li key={unit.id}>
                      <label
                        className={`flex min-h-10 items-center gap-3 rounded-lg px-2.5 py-1.5 text-sm pointer-coarse:min-h-11 ${
                          empty
                            ? "cursor-not-allowed text-muted-foreground"
                            : "cursor-pointer outline-none select-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="size-4 accent-primary"
                          disabled={empty}
                          checked={selected}
                          onChange={(e) =>
                            onToggleUnit(unit.id, e.target.checked)
                          }
                        />
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 items-baseline gap-2">
                            <span className="min-w-0 flex-1 truncate font-medium">
                              {unit.title}
                            </span>
                            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                              {unit.questionCount} 题
                            </span>
                          </span>
                          {distribution.length > 0 && (
                            <span className="text-xs leading-snug text-muted-foreground">
                              {distribution}
                            </span>
                          )}
                        </span>
                        {empty && (
                          <span className="shrink-0 rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                            无题目
                          </span>
                        )}
                        {selected && (
                          <span className="shrink-0 rounded-md bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                            已选
                          </span>
                        )}
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>

      <AssignmentComposeSelectedListCard
        selectedUnitIds={selectedUnitIds}
        selectedUnits={selectedUnits}
        totalQuestions={totalQuestions}
        mergedTypeEntries={mergedTypeEntries}
        onMoveUnit={onMoveUnit}
        onReorderUnits={onReorderUnits}
        onToggleUnit={onToggleUnit}
      />
    </section>
  );
}
