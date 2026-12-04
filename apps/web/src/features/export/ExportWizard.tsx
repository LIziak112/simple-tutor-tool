import { FileDown } from "lucide-react";
import { PageHeader } from "@/components/patterns/PageHeader";
import { SplitWorkbench } from "@/components/shell/SplitWorkbench";
import { Button } from "@/components/ui/button";
import { DiscardConfirmDialog } from "@/features/assignments/DiscardConfirmDialog";
import { ExportLiveSummaryCard } from "./ExportLiveSummaryCard";
import {
  ExportWizardGoalStep,
  ExportWizardPrivacyStep,
} from "./ExportWizardGoalPrivacySteps";
import { ExportWizardModulesStep } from "./ExportWizardModulesStep";
import { ExportWizardPreviewStep } from "./ExportWizardPreviewStep";
import { ExportWizardScopeStep } from "./ExportWizardScopeStep";
import { STEP_LABELS } from "./export-wizard-model";
import { useLearningPackBuilder } from "./use-learning-pack-builder";

export function ExportWizard({
  initialStudentId,
}: {
  initialStudentId: string | null;
}) {
  const pack = useLearningPackBuilder(initialStudentId);

  return (
    <section className="flex w-full flex-col gap-5">
      <div className="flex flex-col gap-3">
        <PageHeader
          icon={FileDown}
          title="导出给 AI"
          description="按五个步骤勾选范围与内容，生成一份可直接交给 AI 的脱敏学情数据包（ZIP：结构化数据 + 提示词 + 映射说明）。"
        />
        <WizardStepIndicator step={pack.step} />
      </div>

      <SplitWorkbench
        asideAriaLabel="当前导出勾选摘要"
        aside={
          <ExportLiveSummaryCard
            studentCount={pack.studentIds.length}
            courseName={pack.courseName}
            assignmentTitle={pack.assignmentTitle}
            days={pack.days}
            goal={pack.goal}
            anonymize={pack.anonymize}
            moduleSummary={pack.currentModuleSummary}
          />
        }
      >
        <WizardActiveStep pack={pack} />
      </SplitWorkbench>

      <WizardFooter
        step={pack.step}
        downloading={pack.downloading}
        nextDisabled={pack.nextDisabled}
        onCancel={pack.requestExit}
        onPrev={() => pack.setStep((pack.step - 1) as 1 | 2 | 3 | 4)}
        onNext={pack.handleNext}
      />

      {pack.confirmExit && (
        <DiscardConfirmDialog
          description="离开后本次向导的范围、模块勾选与填写内容都会丢失。"
          onCancel={() => pack.setConfirmExit(false)}
          onDiscard={() => pack.navigate(pack.routes.management("insights"))}
        />
      )}
    </section>
  );
}

function WizardStepIndicator({ step }: { step: 1 | 2 | 3 | 4 | 5 }) {
  return (
    <ol className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/60 p-1.5 text-xs">
      {STEP_LABELS.map((label, index) => {
        const active = step === index + 1;
        const done = step > index + 1;
        return (
          <li
            key={label}
            aria-current={active ? "step" : undefined}
            className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 transition-colors ${
              active
                ? "bg-card font-semibold text-foreground shadow-2xs"
                : done
                  ? "font-medium text-foreground/80"
                  : "text-muted-foreground"
            }`}
          >
            <span>{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

function WizardActiveStep({
  pack,
}: {
  pack: ReturnType<typeof useLearningPackBuilder>;
}) {
  if (pack.step === 1) {
    return (
      <ExportWizardScopeStep
        studentsQuery={pack.studentsQuery}
        coursesQuery={pack.coursesQuery}
        assignmentsQuery={pack.assignmentsQuery}
        studentIds={pack.studentIds}
        courseId={pack.courseId}
        assignmentId={pack.assignmentId}
        days={pack.days}
        onToggleStudent={pack.toggleStudent}
        onCourseChange={pack.setCourseId}
        onAssignmentChange={pack.setAssignmentId}
        onDaysChange={pack.setDays}
      />
    );
  }
  if (pack.step === 2) {
    return (
      <ExportWizardModulesStep
        lecturesQuery={pack.lecturesQuery}
        lecturePicks={pack.lecturePicks}
        questionLevel={pack.questionLevel}
        responses={pack.responses}
        summaries={pack.summaries}
        ink={pack.ink}
        traces={pack.traces}
        evidenceEnabled={pack.evidenceEnabled}
        evidencePhases={pack.evidencePhases}
        evidenceBlockedMessage={pack.evidenceBlockedMessage}
        onToggleLecture={pack.toggleLecture}
        onToggleSection={pack.toggleSection}
        onSetAllSections={pack.setAllSections}
        onQuestionLevelChange={pack.setQuestionLevel}
        onResponsesChange={pack.setResponses}
        onSummariesChange={pack.setSummaries}
        onInkChange={pack.setInk}
        onTracesChange={pack.setTraces}
        onEvidenceToggle={pack.handleEvidenceToggle}
        onTogglePhase={pack.handleTogglePhase}
      />
    );
  }
  if (pack.step === 3) {
    return (
      <ExportWizardGoalStep
        goal={pack.goal}
        customPrompt={pack.customPrompt}
        goalAutoMessage={pack.goalAutoMessage}
        onGoalChange={pack.handleGoalChange}
        onCustomPromptChange={pack.setCustomPrompt}
      />
    );
  }
  if (pack.step === 4) {
    return (
      <ExportWizardPrivacyStep
        anonymize={pack.anonymize}
        onAnonymizeChange={pack.setAnonymize}
      />
    );
  }
  return (
    <ExportWizardPreviewStep
      previewMutation={pack.previewMutation}
      previewBuildError={pack.previewBuildError}
      studentCount={pack.studentIds.length}
      courseName={pack.courseName}
      assignmentTitle={pack.assignmentTitle}
      moduleSummary={pack.currentModuleSummary}
      downloading={pack.downloading}
      downloadedFile={pack.downloadedFile}
      downloadError={pack.downloadError}
      onRetryPreview={pack.goToPreview}
      onDownload={() => void pack.handleDownload()}
      onFinish={() => pack.navigate(pack.routes.management("insights"))}
    />
  );
}

function WizardFooter({
  step,
  downloading,
  nextDisabled,
  onCancel,
  onPrev,
  onNext,
}: {
  step: 1 | 2 | 3 | 4 | 5;
  downloading: boolean;
  nextDisabled: boolean;
  onCancel: () => void;
  onPrev: () => void;
  onNext: () => void;
}) {
  return (
    <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-hairline)] pt-4">
      <Button
        type="button"
        variant="outline"
        className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
        onClick={onCancel}
        disabled={downloading}
      >
        取消
      </Button>
      {step > 1 && (
        <Button
          type="button"
          variant="outline"
          className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
          onClick={onPrev}
          disabled={downloading}
        >
          上一步
        </Button>
      )}
      {step < 5 && (
        <Button
          type="button"
          className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 px-4"
          disabled={nextDisabled}
          onClick={onNext}
        >
          下一步
        </Button>
      )}
    </footer>
  );
}
