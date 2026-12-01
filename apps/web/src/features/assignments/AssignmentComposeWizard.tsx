import type {
  AssignmentCheckHint,
  CourseDetailItem,
  LibraryUnitSummary,
} from "@tutor/contract";
import { defaultAssignmentTitle } from "@tutor/contract";
import {
  Dumbbell,
  Library,
  Loader2,
  Plus,
  Search,
  TriangleAlert,
} from "lucide-react";
import { SplitWorkbench } from "@/components/shell/SplitWorkbench";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  checkHintLine,
  distributionText,
  dueRelativeHint,
} from "@/features/assignments/assignment-compose-text";
import { courseItemStatusLabel } from "@/features/courses/CourseCatalogTab";
import {
  AssignmentComposeSelectedListCard,
  AssignmentComposeSummaryCard,
} from "./AssignmentComposeSummaryCard";
import { AssignmentRecipientsStep } from "./AssignmentRecipientsStep";
import { DiscardConfirmDialog } from "./DiscardConfirmDialog";
import {
  useAssignmentComposeWizard,
  type WizardFeedbackChoice,
  type WizardUnit,
} from "./use-assignment-compose-wizard";

const STEP_LABELS = ["① 对象", "② 内容", "③ 确认"] as const;

export function AssignmentComposeWizard({
  initialCourseId,
  onClose,
}: {
  initialCourseId: string | null;
  onClose: () => void;
}) {
  const wizard = useAssignmentComposeWizard({ initialCourseId, onClose });

  return (
    <Dialog
      open
      onOpenChange={(open) => (open ? undefined : wizard.requestClose())}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl xl:max-w-[1140px]">
        <DialogHeader className="border-b border-[var(--border-hairline)] pb-3">
          <div className="flex flex-wrap items-center justify-between gap-3 pr-8">
            <div>
              <DialogTitle>布置作业</DialogTitle>
              <DialogDescription>
                三步完成：选择对象 → 选择练习单元 → 确认布置。
              </DialogDescription>
            </div>
            <ol className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-muted/50 px-2.5 py-1 text-xs">
              {STEP_LABELS.map((label, index) => (
                <li
                  key={label}
                  aria-current={wizard.step === index + 1 ? "step" : undefined}
                  className={
                    wizard.step === index + 1
                      ? "rounded-md bg-card px-2 py-0.5 font-semibold text-primary shadow-2xs"
                      : "px-1.5 py-0.5 text-muted-foreground"
                  }
                >
                  {label}
                  {index < STEP_LABELS.length - 1 && (
                    <span aria-hidden className="ml-1.5 text-muted-foreground">
                      →
                    </span>
                  )}
                </li>
              ))}
            </ol>
          </div>
        </DialogHeader>

        <SplitWorkbench
          asideAriaLabel="当前布置实时摘要"
          aside={
            <AssignmentComposeSummaryCard
              courseName={wizard.courseName}
              studentCount={wizard.studentIds.size}
              selectedUnits={wizard.selectedUnits}
              totalQuestions={wizard.totalQuestions}
              mergedTypeEntries={wizard.mergedTypeEntries}
              unitGrouping={wizard.unitGrouping}
              feedbackChoice={wizard.feedbackChoice}
              allowRedo={wizard.allowRedo}
              dueLocal={wizard.dueLocal}
            />
          }
        >
          {wizard.step === 1 && (
            <AssignmentRecipientsStep
              coursesQuery={wizard.coursesQuery}
              studentsQuery={wizard.studentsQuery}
              detailQuery={wizard.detailQuery}
              courseId={wizard.courseId}
              studentIds={wizard.studentIds}
              loadingBase={wizard.loadingBase}
              refreshingRoster={
                wizard.detailQuery.isFetching && wizard.rosterConflict !== null
              }
              rosterNotice={
                wizard.rosterConflict ??
                (wizard.rosterChanged
                  ? "课程名单已变更，请重新确认指派学生"
                  : null)
              }
              onCourseChange={wizard.handleCourseChange}
              onToggleStudent={wizard.toggleStudent}
            />
          )}

          {wizard.step === 2 && (
            <StepContent
              courseId={wizard.courseId}
              courseUnitItems={wizard.courseUnitItems}
              detailPending={wizard.detailQuery.isPending}
              detailError={
                wizard.detailQuery.isError
                  ? wizard.detailQuery.error instanceof Error
                    ? wizard.detailQuery.error.message
                    : "课程目录加载失败，请稍后重试"
                  : null
              }
              detailRefetch={() => void wizard.detailQuery.refetch()}
              libraryUnits={wizard.libraryUnits}
              libraryPending={wizard.libraryUnitsQuery.isPending}
              libraryError={
                wizard.libraryUnitsQuery.isError
                  ? wizard.libraryUnitsQuery.error instanceof Error
                    ? wizard.libraryUnitsQuery.error.message
                    : "加载失败"
                  : null
              }
              folders={wizard.foldersQuery.data?.folders ?? []}
              selectedUnitIds={wizard.selectedUnitIds}
              selectedUnits={wizard.selectedUnits}
              totalQuestions={wizard.totalQuestions}
              mergedTypeEntries={wizard.mergedTypeEntries}
              activeTab={wizard.activeTab}
              folderId={wizard.folderId}
              search={wizard.search}
              onTabChange={wizard.setTab}
              onFolderChange={wizard.setFolderId}
              onSearchChange={wizard.setSearch}
              onToggleUnit={wizard.toggleUnit}
              onMoveUnit={wizard.moveUnit}
              onReorderUnits={wizard.setSelectedUnitIds}
            />
          )}

          {wizard.step === 3 && (
            <StepConfirm
              courseName={wizard.courseName}
              studentCount={wizard.studentIds.size}
              selectedUnits={wizard.selectedUnits}
              totalQuestions={wizard.totalQuestions}
              title={wizard.title}
              dueLocal={wizard.dueLocal}
              unitGrouping={wizard.unitGrouping}
              feedbackChoice={wizard.feedbackChoice}
              allowRedo={wizard.allowRedo}
              onAllowRedoChange={wizard.setAllowRedo}
              checkPending={wizard.checkMutation.isPending}
              checkError={
                wizard.checkMutation.isError
                  ? wizard.checkMutation.error instanceof Error
                    ? wizard.checkMutation.error.message
                    : "网络异常"
                  : null
              }
              checkHints={wizard.checkMutation.data?.hints ?? []}
              mutationError={wizard.mutationError}
              pending={wizard.createMutation.isPending}
              onTitleChange={wizard.setTitle}
              onDueChange={wizard.setDueLocal}
              onUnitGroupingChange={wizard.setUnitGrouping}
              onFeedbackChoiceChange={wizard.setFeedbackChoice}
              onSubmit={wizard.handleSubmit}
            />
          )}
        </SplitWorkbench>

        <DialogFooter className="border-t border-[var(--border-hairline)] pt-3">
          <Button
            type="button"
            variant="outline"
            className="min-h-10 pointer-coarse:min-h-11"
            onClick={wizard.requestClose}
            disabled={wizard.createMutation.isPending}
          >
            取消
          </Button>
          {wizard.step > 1 && (
            <Button
              type="button"
              variant="outline"
              className="min-h-10 pointer-coarse:min-h-11"
              onClick={() => wizard.setStep(wizard.step === 3 ? 2 : 1)}
              disabled={wizard.createMutation.isPending}
            >
              上一步
            </Button>
          )}
          {wizard.step === 1 && (
            <Button
              type="button"
              className="min-h-10 px-5 pointer-coarse:min-h-11"
              disabled={
                wizard.loadingBase ||
                wizard.rosterUnavailable ||
                wizard.studentIds.size === 0
              }
              onClick={wizard.goToStep2}
            >
              下一步
            </Button>
          )}
          {wizard.step === 2 && (
            <Button
              type="button"
              className="min-h-10 px-5 pointer-coarse:min-h-11"
              disabled={wizard.selectedUnitIds.length === 0}
              onClick={wizard.goToStep3}
            >
              下一步
            </Button>
          )}
        </DialogFooter>

        {wizard.confirmDiscard && (
          <DiscardConfirmDialog
            description="关闭后本次已选择的名单、单元与填写内容都会丢失。"
            onCancel={() => wizard.setConfirmDiscard(false)}
            onDiscard={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

// ---------- 第②步：内容 ----------

function StepContent({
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

// ---------- 第③步：确认 ----------

function StepConfirm({
  courseName,
  studentCount,
  selectedUnits,
  totalQuestions,
  title,
  dueLocal,
  unitGrouping,
  feedbackChoice,
  allowRedo,
  onAllowRedoChange,
  checkPending,
  checkError,
  checkHints,
  mutationError,
  pending,
  onTitleChange,
  onDueChange,
  onUnitGroupingChange,
  onFeedbackChoiceChange,
  onSubmit,
}: {
  courseName: string | null;
  studentCount: number;
  selectedUnits: WizardUnit[];
  totalQuestions: number;
  title: string;
  dueLocal: string;
  unitGrouping: "separate" | "merged";
  feedbackChoice: WizardFeedbackChoice;
  allowRedo: boolean;
  onAllowRedoChange: (allowRedo: boolean) => void;
  checkPending: boolean;
  checkError: string | null;
  checkHints: AssignmentCheckHint[];
  mutationError: string | null;
  pending: boolean;
  onTitleChange: (title: string) => void;
  onDueChange: (dueLocal: string) => void;
  onUnitGroupingChange: (grouping: "separate" | "merged") => void;
  onFeedbackChoiceChange: (choice: WizardFeedbackChoice) => void;
  onSubmit: (event: React.FormEvent) => void;
}) {
  const dueHint = dueRelativeHint(dueLocal);
  const defaultTitle = defaultAssignmentTitle(
    selectedUnits.map((unit) => unit.title),
  );
  const releaseBlocked =
    feedbackChoice === "after_due" && dueLocal.length === 0;
  const optionClass = (selected: boolean): string =>
    `flex min-h-11 flex-1 cursor-pointer items-start gap-3 rounded-xl border px-3 py-2.5 text-sm outline-none select-none transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
      selected
        ? "border-primary/50 bg-primary/5"
        : "border-[var(--border-hairline)] bg-card hover:bg-muted/50"
    }`;

  return (
    <section aria-label="第③步 确认布置" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-3.5">
        <p className="text-sm tabular-nums">
          对象：
          {courseName !== null
            ? `课程「${courseName}」成员（已选 ${studentCount} 人）`
            : `不按课程（已选 ${studentCount} 人）`}
        </p>
        <p className="text-sm font-medium tabular-nums">
          作业内容（按作答顺序，共 {totalQuestions} 题）
        </p>
        <ol className="flex flex-col gap-0.5 tabular-nums">
          {selectedUnits.map((unit, index) => (
            <li key={unit.unitId} className="text-xs text-muted-foreground">
              {index + 1}. {unit.title}（{unit.questionCount} 题）
            </li>
          ))}
        </ol>
      </div>

      <form className="flex flex-col gap-4" onSubmit={onSubmit}>
        <fieldset className="flex flex-col gap-1.5">
          <legend className="text-sm font-medium">作业组合方式</legend>
          <div className="flex flex-col gap-2 sm:flex-row">
            <label className={optionClass(unitGrouping === "separate")}>
              <input
                type="radio"
                name="wizard-unit-grouping"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={unitGrouping === "separate"}
                onChange={() => onUnitGroupingChange("separate")}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">每个单元一份作业（推荐）</span>
                <span className="text-xs text-muted-foreground">
                  学生端分别看到 {selectedUnits.length} 份作业，各自作答与交卷
                </span>
              </span>
            </label>
            <label className={optionClass(unitGrouping === "merged")}>
              <input
                type="radio"
                name="wizard-unit-grouping"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={unitGrouping === "merged"}
                onChange={() => onUnitGroupingChange("merged")}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">合并为一份作业</span>
                <span className="text-xs text-muted-foreground">
                  所有单元合成一份试卷，一次作答一次交卷
                </span>
              </span>
            </label>
          </div>
        </fieldset>

        <fieldset className="flex flex-col gap-1.5">
          <legend className="text-sm font-medium">学生重做</legend>
          <div className="flex flex-col gap-2 sm:flex-row">
            <label className={optionClass(allowRedo)}>
              <input
                type="radio"
                name="wizard-allow-redo"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={allowRedo}
                onChange={() => onAllowRedoChange(true)}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">允许重做（默认）</span>
                <span className="text-xs text-muted-foreground">
                  学生做完后可以重新开始一次新的作答，历次成绩都保留
                </span>
              </span>
            </label>
            <label className={optionClass(!allowRedo)}>
              <input
                type="radio"
                name="wizard-allow-redo"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={!allowRedo}
                onChange={() => onAllowRedoChange(false)}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">不允许重做</span>
                <span className="text-xs text-muted-foreground">
                  学生只能回看已交的作答，不能重新开始
                </span>
              </span>
            </label>
          </div>
        </fieldset>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            {unitGrouping === "separate" ? (
              <>
                <label htmlFor="wizard-title" className="text-sm font-medium">
                  作业标题（留空时每份使用各自单元的标题）
                </label>
                <Input
                  id="wizard-title"
                  value={title}
                  onChange={(e) => onTitleChange(e.target.value)}
                  placeholder="填写后每份标题为「标题·单元名」，留空则用各单元自己的标题"
                  maxLength={100}
                />
              </>
            ) : (
              <>
                <label htmlFor="wizard-title" className="text-sm font-medium">
                  作业标题（留空使用默认标题）
                </label>
                <Input
                  id="wizard-title"
                  value={title}
                  onChange={(e) => onTitleChange(e.target.value)}
                  placeholder={`默认：${defaultTitle}`}
                  maxLength={100}
                />
              </>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="wizard-due" className="text-sm font-medium">
              截止时间（可选，北京时间）
            </label>
            <Input
              id="wizard-due"
              type="datetime-local"
              value={dueLocal}
              onChange={(e) => onDueChange(e.target.value)}
            />
            {dueHint && (
              <p aria-live="polite" className="text-xs text-muted-foreground">
                {dueHint}
              </p>
            )}
          </div>
        </div>

        <fieldset className="flex flex-col gap-1.5">
          <legend className="text-sm font-medium">答案公布时机</legend>
          <div className="flex flex-col gap-2 sm:flex-row">
            <label className={optionClass(feedbackChoice === "student_choice")}>
              <input
                type="radio"
                name="wizard-answer-release"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={feedbackChoice === "student_choice"}
                onChange={() => onFeedbackChoiceChange("student_choice")}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">由学生选择（默认）</span>
                <span className="text-xs text-muted-foreground">
                  学生可自选「每题提交后查看」或「交卷后统一查看」
                </span>
              </span>
            </label>
            <label className={optionClass(feedbackChoice === "after_submit")}>
              <input
                type="radio"
                name="wizard-answer-release"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={feedbackChoice === "after_submit"}
                onChange={() => onFeedbackChoiceChange("after_submit")}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">交卷后公布</span>
                <span className="text-xs text-muted-foreground">
                  学生交卷后立刻看到对错、参考答案与详解
                </span>
              </span>
            </label>
            <label className={optionClass(feedbackChoice === "after_due")}>
              <input
                type="radio"
                name="wizard-answer-release"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={feedbackChoice === "after_due"}
                onChange={() => onFeedbackChoiceChange("after_due")}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">截止后公布</span>
                <span className="text-xs text-muted-foreground">
                  截止时间前学生只见本人答案，截止后统一公布
                </span>
              </span>
            </label>
          </div>
          {releaseBlocked && (
            <p role="alert" className="text-xs text-destructive">
              选择「截止后公布」时必须先填写截止时间。
            </p>
          )}
        </fieldset>

        {checkPending && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 aria-hidden className="size-4 animate-spin" />
            正在检查名单学生在课程练习中的已做过记录…
          </p>
        )}
        {checkError !== null && (
          <p className="text-sm text-muted-foreground">
            已做过检查失败（{checkError}），不影响布置。
          </p>
        )}
        {checkHints.length > 0 && (
          <div className="flex flex-col gap-1.5 rounded-xl border border-amber-300/60 bg-amber-50 p-3 text-sm dark:border-amber-500/30 dark:bg-amber-500/10">
            <p className="flex items-center gap-1.5 font-medium text-amber-800 dark:text-amber-300">
              <TriangleAlert aria-hidden className="size-4 shrink-0" />
              以下学生已在课程练习中做过所选单元（已看过答案）。仅提示，不影响布置：
            </p>
            <ul className="flex flex-col gap-1 text-amber-800 dark:text-amber-300">
              {checkHints.map((hint) => (
                <li
                  key={`${hint.studentId}:${hint.courseId ?? "-"}:${hint.unitId}`}
                >
                  {checkHintLine(hint)}
                </li>
              ))}
            </ul>
          </div>
        )}

        {mutationError && (
          <p role="alert" className="text-sm text-destructive">
            {mutationError}
          </p>
        )}

        <Button
          type="submit"
          className="min-h-11 px-5"
          disabled={pending || releaseBlocked}
        >
          {pending ? (
            <>
              <Loader2 aria-hidden className="animate-spin" />
              正在布置…
            </>
          ) : unitGrouping === "separate" ? (
            <>
              <Plus aria-hidden />
              布置作业（{selectedUnits.length} 份 · 共 {totalQuestions} 题）
            </>
          ) : (
            <>
              <Plus aria-hidden />
              布置作业（{selectedUnits.length} 个单元 · {totalQuestions} 题）
            </>
          )}
        </Button>
      </form>
    </section>
  );
}
