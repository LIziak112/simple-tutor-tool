import type { AnalyticsFocusCard } from "@tutor/contract";
import { ArrowRight, Target } from "lucide-react";
import { Link } from "react-router";
import { QUESTION_TYPE_LABELS } from "@/features/question-display/answer-format";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { formatDueTime, formatRelativeTime } from "@/lib/time";
import { formatPercent } from "./insights-format";

function formatRepresentativeAnswer(raw: string | null): string {
  if (raw === null) return "未作答";
  const str = raw.trim();
  if (!str) return "未作答";
  if (str.startsWith("{") && str.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(str);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec["finalAnswer"] === "string") return rec["finalAnswer"].trim() || "未作答";
        if (typeof rec["answer"] === "string") return rec["answer"].trim() || "未作答";
        if (typeof rec["text"] === "string") return rec["text"].trim() || "未作答";
        if (typeof rec["value"] === "boolean") return rec["value"] ? "对" : "错";
        if (typeof rec["index"] === "number") return String.fromCharCode(65 + rec["index"]);
        const arr = Array.isArray(rec["indices"])
          ? rec["indices"]
          : Array.isArray(rec["indexes"])
            ? rec["indexes"]
            : null;
        if (arr) {
          const letters = arr
            .filter((n): n is number => typeof n === "number")
            .map((n) => String.fromCharCode(65 + n));
          return letters.length > 0 ? letters.join("、") : "未作答";
        }
        if (Array.isArray(rec["values"])) {
          return rec["values"].map((v) => String(v ?? "") || "—").join("；");
        }
      }
    } catch {
      return str;
    }
  }
  if (str === "true") return "对";
  if (str === "false") return "错";
  return str;
}

/**
 * 「下节课重点」卡片（T4.2，D5）：focusDays 周期内错误最多 3 考点 + 代表错题。
 */
export function FocusCard({ focus }: { focus: AnalyticsFocusCard }) {
  const routes = usePortalRoutes();

  return (
    <section
      aria-label="下节课重点"
      className="flex min-w-0 flex-col gap-3.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)] sm:p-5"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-3">
        <div className="flex items-center gap-2">
          <Target aria-hidden className="size-4 text-primary" />
          <h2 className="text-sm font-semibold text-foreground">下节课重点</h2>
        </div>
        <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs text-muted-foreground tabular-nums">
          最近 {focus.focusDays} 天 · 起自 {formatDueTime(focus.from)}
        </span>
      </header>

      {focus.points.length === 0 ? (
        <p className="rounded-lg border border-dashed border-[var(--border-hairline)] bg-[var(--surface-sunken)]/35 px-4 py-6 text-center text-sm text-muted-foreground">
          周期内没有判错记录，继续保持。
        </p>
      ) : (
        <ul className="grid gap-3 lg:grid-cols-3">
          {focus.points.map((point) => (
            <li
              key={point.representative.questionId}
              className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-3.5 [overflow-wrap:anywhere]"
            >
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 max-w-full text-sm font-semibold text-foreground">
                    {point.knowledge}
                  </span>
                  <span className="rounded-full bg-red-500/10 px-2 py-0.5 text-xs font-medium text-red-700 tabular-nums dark:text-red-300">
                    正确率 {formatPercent(point.correctRate)}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground tabular-nums">
                  判错 {point.wrongCount} 题 · 已判定 {point.judgedCount} 题
                </p>

                <div className="rounded-lg border border-[var(--border-hairline)] bg-card p-3">
                  <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                    代表错题（{QUESTION_TYPE_LABELS[point.representative.type]}·
                    难度 {point.representative.difficulty}）
                  </p>
                  <RichMarkdown
                    source={point.representative.stemMd}
                    className="min-w-0 text-sm"
                  />
                  <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[var(--border-hairline)] pt-2 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {point.representative.studentName}
                    </span>
                    <span className="min-w-0">
                      学生答案：
                      {formatRepresentativeAnswer(point.representative.answerText)}
                    </span>
                    <span className="ml-auto tabular-nums">
                      {formatRelativeTime(point.representative.submittedAt)}
                    </span>
                  </p>
                </div>
              </div>

              <Link
                to={routes.management(
                  `data/attempts/${point.representative.attemptId}#grade-${encodeURIComponent(point.representative.questionId)}`,
                )}
                className="inline-flex h-9 max-md:min-h-11 pointer-coarse:min-h-11 w-fit items-center gap-1.5 rounded-lg border border-[var(--border-control)] bg-card px-3 text-xs font-medium text-foreground outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring"
              >
                查看作答详情
                <ArrowRight aria-hidden className="size-3.5 text-muted-foreground" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
