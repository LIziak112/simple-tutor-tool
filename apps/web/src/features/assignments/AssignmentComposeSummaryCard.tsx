import { ArrowDown, ArrowUp, ClipboardCheck, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { QuestionType } from "@tutor/contract";
import { QUESTION_TYPE_LABELS } from "@/features/content/question-meta";

export function distributionText(distribution: Record<string, number>): string {
  return Object.entries(distribution)
    .map(([type, count]) => `${QUESTION_TYPE_LABELS[type as QuestionType] ?? type}×${count}`)
    .join(" ");
}
import {
  DragHandle,
  SortableItem,
  SortableZone,
} from "@/features/content/sortable";
import type {
  WizardFeedbackChoice,
  WizardUnit,
} from "./use-assignment-compose-wizard";

const FEEDBACK_CHOICE_LABELS: Record<WizardFeedbackChoice, string> = {
  student_choice: "由学生选择",
  after_submit: "交卷后公布",
  after_due: "截止后公布",
};

/**
 * 第②步已选单元可拖拽排序卡（供内容选择步骤排序管理）。
 */
export function AssignmentComposeSelectedListCard({
  selectedUnitIds,
  selectedUnits,
  totalQuestions,
  mergedTypeEntries,
  onMoveUnit,
  onReorderUnits,
  onToggleUnit,
}: {
  selectedUnitIds: string[];
  selectedUnits: WizardUnit[];
  totalQuestions: number;
  mergedTypeEntries: [string, number][];
  onMoveUnit: (index: number, offset: -1 | 1) => void;
  onReorderUnits: (orderedIds: string[]) => void;
  onToggleUnit: (unitId: string, checked: boolean) => void;
}) {
  return (
    <aside
      aria-label="已选单元"
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-3"
    >
      <p className="text-sm font-medium text-foreground">已选列表（按作答顺序）</p>
      {selectedUnits.length === 0 ? (
        <p className="rounded-lg border border-dashed border-[var(--border-hairline)] bg-card px-3 py-8 text-center text-sm text-muted-foreground">
          在左侧勾选练习单元；勾选顺序即作答顺序。
        </p>
      ) : (
        <SortableZone
          ids={selectedUnitIds}
          ariaLabel="已选单元列表，可拖拽排序"
          onReorder={onReorderUnits}
        >
          <ul className="flex flex-col gap-1.5">
            {selectedUnits.map((unit, index) => (
              <SortableItem key={unit.unitId} id={unit.unitId}>
                {({ rowProps, handleListeners }) => (
                  <li
                    {...rowProps}
                    className="flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-card px-1.5 py-1 shadow-2xs"
                  >
                    <DragHandle
                      label={`拖拽调整 ${unit.title} 的顺序`}
                      listeners={handleListeners}
                    />
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">
                      {unit.title}
                      <span className="ml-1.5 text-xs font-normal text-muted-foreground tabular-nums">
                        {unit.questionCount} 题
                      </span>
                    </span>
                    <Button
                      variant="ghost"
                      className="size-9 shrink-0 pointer-coarse:size-11"
                      aria-label={`上移 ${unit.title}`}
                      disabled={index === 0}
                      onClick={() => onMoveUnit(index, -1)}
                    >
                      <ArrowUp aria-hidden className="size-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      className="size-9 shrink-0 pointer-coarse:size-11"
                      aria-label={`下移 ${unit.title}`}
                      disabled={index === selectedUnits.length - 1}
                      onClick={() => onMoveUnit(index, 1)}
                    >
                      <ArrowDown aria-hidden className="size-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      className="size-9 shrink-0 text-destructive hover:text-destructive pointer-coarse:size-11"
                      aria-label={`移除 ${unit.title}`}
                      onClick={() => onToggleUnit(unit.unitId, false)}
                    >
                      <X aria-hidden className="size-4" />
                    </Button>
                  </li>
                )}
              </SortableItem>
            ))}
          </ul>
        </SortableZone>
      )}
      <p aria-live="polite" className="text-xs font-medium text-foreground tabular-nums">
        已选 {selectedUnits.length} 个单元 · 共 {totalQuestions} 题
      </p>
      {mergedTypeEntries.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {distributionText(Object.fromEntries(mergedTypeEntries))}
        </p>
      )}
    </aside>
  );
}

/**
 * SplitWorkbench 右侧 340px 实时布置摘要卡（>=1280px 展开右侧卡片，<1280px 折叠为底部摘要条）。
 */
export function AssignmentComposeSummaryCard({
  courseName,
  studentCount,
  selectedUnits,
  totalQuestions,
  mergedTypeEntries,
  unitGrouping,
  feedbackChoice,
  allowRedo,
  dueLocal,
}: {
  courseName: string | null;
  studentCount: number;
  selectedUnits: WizardUnit[];
  totalQuestions: number;
  mergedTypeEntries: [string, number][];
  unitGrouping: "separate" | "merged";
  feedbackChoice: WizardFeedbackChoice;
  allowRedo: boolean;
  dueLocal: string;
}) {
  const groupingLabel =
    unitGrouping === "separate" ? "每单元独立一份" : "合并为一份";
  const releaseLabel = FEEDBACK_CHOICE_LABELS[feedbackChoice];
  const dueText = dueLocal ? dueLocal.replace("T", " ") : "不设截止";

  return (
    <>
      {/* 宽屏 >=1280px：右侧 340px 常驻实时摘要卡 */}
      <div className="hidden space-y-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-xs leading-relaxed shadow-[var(--card-shadow)] xl:block">
        <p className="flex items-center gap-1.5 font-semibold text-foreground">
          <ClipboardCheck aria-hidden className="size-4 shrink-0 text-primary" />
          <span>布置实时摘要</span>
        </p>
        <dl className="space-y-2 border-t border-[var(--border-hairline)] pt-2.5">
          <div className="flex justify-between gap-2">
            <dt className="text-muted-foreground">所属课程</dt>
            <dd className="truncate font-medium">
              {courseName ?? "不按课程"}
            </dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-muted-foreground">指派人数</dt>
            <dd className="font-medium tabular-nums">{studentCount} 人</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-muted-foreground">练习规模</dt>
            <dd className="font-medium tabular-nums">
              {selectedUnits.length} 单元 · {totalQuestions} 题
            </dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-muted-foreground">组合方式</dt>
            <dd className="font-medium">{groupingLabel}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-muted-foreground">公布时机</dt>
            <dd className="font-medium">{releaseLabel}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-muted-foreground">重做策略</dt>
            <dd className="font-medium">{allowRedo ? "允许重做" : "只读回看"}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-muted-foreground">截止时间</dt>
            <dd className="truncate font-medium tabular-nums">{dueText}</dd>
          </div>
        </dl>
        {mergedTypeEntries.length > 0 ? (
          <p className="border-t border-[var(--border-hairline)] pt-2 text-[11px] text-muted-foreground">
            题型构成：{distributionText(Object.fromEntries(mergedTypeEntries))}
          </p>
        ) : null}
      </div>

      {/* 窄屏 <1280px：折叠为紧凑底部摘要条 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-[var(--border-hairline)] bg-muted/45 px-3.5 py-2 text-xs text-muted-foreground tabular-nums xl:hidden">
        <span className="flex items-center gap-1 font-medium text-foreground">
          <ClipboardCheck aria-hidden className="size-3.5 text-primary" />
          摘要
        </span>
        <span>{courseName ?? "不按课程"}</span>
        <span aria-hidden>·</span>
        <span>指派 {studentCount} 人</span>
        <span aria-hidden>·</span>
        <span>
          {selectedUnits.length} 单元 / {totalQuestions} 题
        </span>
        <span aria-hidden>·</span>
        <span>{groupingLabel}</span>
        <span aria-hidden>·</span>
        <span>{releaseLabel}</span>
      </div>
    </>
  );
}
