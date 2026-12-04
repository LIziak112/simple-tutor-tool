import type { NotePhase } from "@tutor/contract";
import { FileArchive, TriangleAlert } from "lucide-react";
import type { useLibraryLectures } from "@/features/library/library-queries";
import type { OutlineItem } from "@/features/markdown/outline";
import { ExportWizardTeachingSection } from "./ExportWizardTeachingSection";
import {
  EVIDENCE_PHASE_ITEMS,
  hasContentModuleOf,
  type QuestionLevelValue,
} from "./export-wizard-model";

export interface ExportWizardModulesStepProps {
  lecturesQuery: ReturnType<typeof useLibraryLectures>;
  lecturePicks: ReadonlyMap<string, Set<number>>;
  questionLevel: QuestionLevelValue;
  responses: boolean;
  summaries: boolean;
  ink: boolean;
  traces: boolean;
  evidenceEnabled: boolean;
  evidencePhases: readonly NotePhase[];
  evidenceBlockedMessage: string | null;
  onToggleLecture: (lectureId: string, picked: boolean) => void;
  onToggleSection: (lectureId: string, index: number, checked: boolean) => void;
  onSetAllSections: (
    lectureId: string,
    outline: readonly OutlineItem[],
    checked: boolean,
  ) => void;
  onQuestionLevelChange: (level: QuestionLevelValue) => void;
  onResponsesChange: (checked: boolean) => void;
  onSummariesChange: (checked: boolean) => void;
  onInkChange: (checked: boolean) => void;
  onTracesChange: (checked: boolean) => void;
  onEvidenceToggle: (checked: boolean) => void;
  onTogglePhase: (phase: NotePhase, checked: boolean) => void;
}

export function ExportWizardModulesStep(props: ExportWizardModulesStepProps) {
  const hasContent = hasContentModuleOf({
    lectures: props.lecturePicks.size,
    questionLevel: props.questionLevel,
    responses: props.responses,
    summaries: props.summaries,
    traces: props.traces,
  });

  return (
    <section aria-label="第②步 选择内容模块" className="flex flex-col gap-4">
      <ExportWizardTeachingSection
        lecturesQuery={props.lecturesQuery}
        lecturePicks={props.lecturePicks}
        questionLevel={props.questionLevel}
        onToggleLecture={props.onToggleLecture}
        onToggleSection={props.onToggleSection}
        onSetAllSections={props.onSetAllSections}
        onQuestionLevelChange={props.onQuestionLevelChange}
      />

      <StudentResponsesFieldset
        responses={props.responses}
        summaries={props.summaries}
        ink={props.ink}
        onResponsesChange={props.onResponsesChange}
        onSummariesChange={props.onSummariesChange}
        onInkChange={props.onInkChange}
      />

      <fieldset className="flex flex-col gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
        <legend className="px-1 text-xs font-semibold text-foreground">
          学习痕迹
        </legend>
        <ModuleOptionCheckbox
          checked={props.traces}
          onCheckedChange={props.onTracesChange}
          title="每题派生指标与讲义阅读地图"
          description="有效用时、提示数、改答次数、离线作答占比等过程指标 + 讲义阅读地图（均为聚合派生结果，不含原始事件记录）"
        />
      </fieldset>

      <HandwritingEvidenceFieldset
        evidenceEnabled={props.evidenceEnabled}
        evidencePhases={props.evidencePhases}
        evidenceBlockedMessage={props.evidenceBlockedMessage}
        responses={props.responses}
        onEvidenceToggle={props.onEvidenceToggle}
        onTogglePhase={props.onTogglePhase}
      />

      <div className="flex items-start gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/50 px-3.5 py-2.5 text-xs text-muted-foreground">
        <FileArchive aria-hidden className="mt-0.5 size-4 shrink-0" />
        <p>
          历次口径（固定）：数据包收录所选范围内<b>全部历次已交卷作答</b>
          （带第几次作答与「首次」标记，可看重做进步）；未交卷的草稿不收录。
        </p>
      </div>

      <p aria-live="polite" className="text-xs text-muted-foreground">
        {hasContent
          ? "已勾选内容模块。"
          : "下一步需要至少勾选一个内容模块（讲义 / 题目 / 逐题作答 / 作答汇总 / 学习痕迹；手写 PNG 只是附件开关）。"}
      </p>
    </section>
  );
}

function ModuleOptionCheckbox({
  checked,
  onCheckedChange,
  title,
  description,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  title: string;
  description: string;
}) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 text-sm outline-none select-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
      <input
        type="checkbox"
        className="size-4 accent-primary"
        checked={checked}
        onChange={(e) => onCheckedChange(e.target.checked)}
      />
      <span className="flex flex-col">
        <span className="font-medium">{title}</span>
        <span className="text-xs text-muted-foreground">{description}</span>
      </span>
    </label>
  );
}

function StudentResponsesFieldset({
  responses,
  summaries,
  ink,
  onResponsesChange,
  onSummariesChange,
  onInkChange,
}: {
  responses: boolean;
  summaries: boolean;
  ink: boolean;
  onResponsesChange: (checked: boolean) => void;
  onSummariesChange: (checked: boolean) => void;
  onInkChange: (checked: boolean) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
      <legend className="px-1 text-xs font-semibold text-foreground">
        学生作答
      </legend>
      <ModuleOptionCheckbox
        checked={responses}
        onCheckedChange={onResponsesChange}
        title="逐题答案与对错判定、教师评语"
        description="每题的学生答案、判定结果与你的批注评语（原文）"
      />
      <ModuleOptionCheckbox
        checked={summaries}
        onCheckedChange={onSummariesChange}
        title="作答汇总（题数、状态、历次）"
        description="每次作答的答对数量与总题数一览，可看历次进步"
      />
      <ModuleOptionCheckbox
        checked={ink}
        onCheckedChange={onInkChange}
        title="手写过程 PNG（默认不勾选）"
        description="手写题的过程图片，供多模态模型分析书写与步骤"
      />
      {ink && (
        <p
          role="note"
          className="flex items-start gap-1.5 rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300"
        >
          <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          手写图片体积大，会显著增大数据包（上限 50 MB）；建议只导出少数
          学生时勾选，超限可在第⑤步预览看到提示。
        </p>
      )}
    </fieldset>
  );
}

function HandwritingEvidenceFieldset({
  evidenceEnabled,
  evidencePhases,
  evidenceBlockedMessage,
  responses,
  onEvidenceToggle,
  onTogglePhase,
}: {
  evidenceEnabled: boolean;
  evidencePhases: readonly NotePhase[];
  evidenceBlockedMessage: string | null;
  responses: boolean;
  onEvidenceToggle: (checked: boolean) => void;
  onTogglePhase: (phase: NotePhase, checked: boolean) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
      <legend className="px-1 text-xs font-semibold text-foreground">
        手写证据（v2 数据包）
      </legend>
      <ModuleOptionCheckbox
        checked={evidenceEnabled}
        onCheckedChange={onEvidenceToggle}
        title="手写原稿与订正图片（v2 数据包）"
        description="按题收录学生手写原稿、封存订正与补充稿的真实切片图片附件（面向多模态 AI 模型）"
      />

      {evidenceBlockedMessage && (
        <p
          role="alert"
          className="flex items-center gap-1.5 text-xs text-destructive"
        >
          <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
          {evidenceBlockedMessage}
        </p>
      )}

      {evidenceEnabled && (
        <div className="ml-7 flex flex-col gap-2 pt-1">
          <p className="text-xs font-medium text-foreground">
            选择收录阶段（至少勾选一门）：
          </p>
          <div className="flex flex-col gap-1.5">
            {EVIDENCE_PHASE_ITEMS.map((item) => (
              <label
                key={item.phase}
                className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2.5 py-1.5 text-sm outline-none select-none hover:bg-muted/50"
              >
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={evidencePhases.includes(item.phase)}
                  onChange={(e) => onTogglePhase(item.phase, e.target.checked)}
                />
                <span className="flex flex-col">
                  <span>{item.title}</span>
                  <span className="text-xs text-muted-foreground">
                    {item.description}
                  </span>
                </span>
              </label>
            ))}
          </div>

          <p
            role="note"
            className="flex items-start gap-1.5 rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300"
          >
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            证据图片体积较大（上限 50MB）；化名只作用于文字称呼，
            <b>手写图片可能包含真实姓名</b>，导出前请在第⑤步预览确认。
          </p>

          {!responses && (
            <p
              role="note"
              className="flex items-start gap-1.5 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
            >
              <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              证据附件挂在逐题作答行上，需同时勾选「逐题答案与对错判定、教师评语」。
            </p>
          )}
        </div>
      )}
    </fieldset>
  );
}
