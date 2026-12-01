import {
  LEARNING_PACK_GOAL_LABELS,
  type LearningPackGoal,
} from "@tutor/contract";
import { FileArchive } from "lucide-react";
import type { DaysValue } from "./use-learning-pack-builder";

/**
 * SplitWorkbench 右侧 340px 实时导出勾选摘要卡（Wave 3 Slice 3A 行为不变抽离）。
 */
export function ExportLiveSummaryCard({
  studentCount,
  courseName,
  assignmentTitle,
  days,
  goal,
  anonymize,
  moduleSummary,
}: {
  studentCount: number;
  courseName: string | null;
  assignmentTitle: string | null;
  days: DaysValue;
  goal: LearningPackGoal;
  anonymize: boolean;
  moduleSummary: string;
}) {
  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-4 text-xs leading-relaxed">
      <p className="flex items-center gap-1.5 font-semibold text-foreground">
        <FileArchive aria-hidden className="size-4 shrink-0 text-primary" />
        <span>当前勾选实时摘要</span>
      </p>
      <dl className="space-y-2 border-t border-border pt-2.5">
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">已选学生</dt>
          <dd className="font-medium tabular-nums">{studentCount} 人</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">限定课程</dt>
          <dd className="truncate font-medium">{courseName ?? "不限"}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">限定作业</dt>
          <dd className="truncate font-medium">{assignmentTitle ?? "不限"}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">时间窗口</dt>
          <dd className="font-medium">
            {days === "all" ? "全部时间" : `最近 ${days} 天`}
          </dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">任务模板</dt>
          <dd className="font-medium">{LEARNING_PACK_GOAL_LABELS[goal]}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">隐私保护</dt>
          <dd className="font-medium">
            {anonymize ? "学生化名脱敏" : "包含真实姓名"}
          </dd>
        </div>
      </dl>
      <p className="border-t border-border pt-2 text-[11px] text-muted-foreground">
        内容模块：{moduleSummary}
      </p>
    </div>
  );
}
