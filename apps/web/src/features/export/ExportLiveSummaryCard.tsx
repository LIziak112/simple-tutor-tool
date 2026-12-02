import {
  LEARNING_PACK_GOAL_LABELS,
  type LearningPackGoal,
} from "@tutor/contract";
import { FileArchive, ShieldCheck } from "lucide-react";
import type { DaysValue } from "./use-learning-pack-builder";

/**
 * SplitWorkbench 右侧 340px 实时导出清单摘要卡：
 * - >=1280px 渲染为右侧粘性摘要卡；
 * - <1280px 自动随 SplitWorkbench 折叠到底部，呈紧凑多列摘要条（单一 DOM 树，零重复文本污染）。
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
    <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-xs leading-relaxed shadow-[var(--card-shadow)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 font-semibold text-foreground">
          <FileArchive aria-hidden className="size-4 shrink-0 text-primary" />
          <span>当前勾选实时摘要</span>
        </p>
        <span
          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
            anonymize
              ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
              : "bg-amber-500/15 text-amber-800 dark:text-amber-300"
          }`}
        >
          <ShieldCheck aria-hidden className="size-3" />
          {anonymize ? "化名脱敏" : "真实姓名模式"}
        </span>
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 border-t border-[var(--border-hairline)] pt-2.5 sm:grid-cols-3 xl:block xl:space-y-2">
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">已选学生</dt>
          <dd className="font-semibold text-foreground tabular-nums">
            {studentCount} 人
          </dd>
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
          <dd className="font-medium tabular-nums">
            {days === "all" ? "全部时间" : `近 ${days} 天`}
          </dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">分析模板</dt>
          <dd className="truncate font-medium">
            {LEARNING_PACK_GOAL_LABELS[goal]}
          </dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">打包格式</dt>
          <dd className="font-mono text-[11px] text-muted-foreground">
            ZIP + prompt.md
          </dd>
        </div>
      </dl>

      <p className="border-t border-[var(--border-hairline)] pt-2 text-[11px] text-muted-foreground">
        已纳入模块：{moduleSummary}
      </p>
    </div>
  );
}
