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
import { AssignmentComposeSummaryCard } from "./AssignmentComposeSummaryCard";
import { AssignmentConfirmStep } from "./AssignmentConfirmStep";
import { AssignmentContentStep } from "./AssignmentContentStep";
import { AssignmentRecipientsStep } from "./AssignmentRecipientsStep";
import { DiscardConfirmDialog } from "./DiscardConfirmDialog";
import { useAssignmentComposeWizard } from "./use-assignment-compose-wizard";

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
            <AssignmentContentStep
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
            <AssignmentConfirmStep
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
