import { ArrowDown, ArrowUp, ClipboardCheck, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { distributionText } from "@/features/assignments/assignment-compose-text";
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
 * 第②步已选单元可拖拽排序卡（Wave 3 Slice 3A 行为不变抽离，供主区/分栏共用）。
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
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-muted/30 p-3"
    >
      <p className="text-sm font-medium">已选列表（按作答顺序）</p>
      {selectedUnits.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border bg-card px-3 py-8 text-center text-sm text-muted-foreground">
          在左侧勾选练习单元；勾选顺序即作答顺序。
        </p>
      ) : (
        <SortableZone
          ids={selectedUnitIds}
          ariaLabel="已选单元列表，可拖拽排序"
          onReorder={onReorderUnits}
        >
          <ul className="flex flex-col gap-1">
            {selectedUnits.map((unit, index) => (
              <SortableItem key={unit.unitId} id={unit.unitId}>
                {({ rowProps, handleListeners }) => (
                  <li
                    {...rowProps}
                    className="flex items-center gap-1 rounded-lg border border-border bg-card p-1.5"
                  >
                    <DragHandle
                      label={`拖拽调整 ${unit.title} 的顺序`}
                      listeners={handleListeners}
                    />
                    <span className="min-w-0 flex-1 truncate text-sm">
                      {unit.title}
                      <span className="ml-1.5 text-xs text-muted-foreground">
                        {unit.questionCount} 题
                      </span>
                    </span>
                    <Button
                      variant="ghost"
                      className="size-11 shrink-0"
                      aria-label={`上移 ${unit.title}`}
                      disabled={index === 0}
                      onClick={() => onMoveUnit(index, -1)}
                    >
                      <ArrowUp aria-hidden className="size-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      className="size-11 shrink-0"
                      aria-label={`下移 ${unit.title}`}
                      disabled={index === selectedUnits.length - 1}
                      onClick={() => onMoveUnit(index, 1)}
                    >
                      <ArrowDown aria-hidden className="size-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      className="size-11 shrink-0 text-destructive hover:text-destructive"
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
      <p aria-live="polite" className="text-sm">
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
 * SplitWorkbench 右侧 340px 实时布置摘要卡（供 Slice 3C 分栏工作台挂载）。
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
  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-4 text-xs leading-relaxed">
      <p className="flex items-center gap-1.5 font-semibold text-foreground">
        <ClipboardCheck aria-hidden className="size-4 shrink-0 text-primary" />
        <span>当前布置实时摘要</span>
      </p>
      <dl className="space-y-2 border-t border-border pt-2.5">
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
          <dt className="text-muted-foreground">已选单元</dt>
          <dd className="font-medium tabular-nums">
            {selectedUnits.length} 个 · {totalQuestions} 题
          </dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">组合方式</dt>
          <dd className="font-medium">
            {unitGrouping === "separate" ? "每单元独立一份" : "合并为一份"}
          </dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">公布时机</dt>
          <dd className="font-medium">
            {FEEDBACK_CHOICE_LABELS[feedbackChoice]}
          </dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">重做策略</dt>
          <dd className="font-medium">{allowRedo ? "允许重做" : "只读回看"}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">截止时间</dt>
          <dd className="truncate font-medium tabular-nums">
            {dueLocal ? dueLocal.replace("T", " ") : "不设截止"}
          </dd>
        </div>
      </dl>
      {mergedTypeEntries.length > 0 ? (
        <p className="border-t border-border pt-2 text-[11px] text-muted-foreground">
          题型构成：{distributionText(Object.fromEntries(mergedTypeEntries))}
        </p>
      ) : null}
    </div>
  );
}
