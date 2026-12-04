import type {
  AnalyticsAssignmentCell,
  AnalyticsCellStatus,
  AnalyticsMatrix,
  AnalyticsUnitCell,
} from "@tutor/contract";
import { Link } from "react-router";
import { learningStatusClass } from "@/components/learning-status";
import { formatResultCounts } from "@/features/question-display/attempt-time-label";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { CELL_STATUS_LABELS } from "./insights-format";

const CELL_BADGE_CLASS: Record<AnalyticsCellStatus, string> = {
  "not-assigned": "text-muted-foreground",
  "not-started": learningStatusClass.not_started,
  "in-progress": learningStatusClass.in_progress,
  submitted: learningStatusClass.submitted,
  graded: learningStatusClass.graded,
};

function CellStatusBadge({ status }: { status: AnalyticsCellStatus }) {
  if (status === "not-assigned") {
    return (
      <span
        title="该学生不在名单 / 不是课程成员"
        className="text-muted-foreground"
      >
        —
      </span>
    );
  }
  return (
    <span
      className={`rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ${CELL_BADGE_CLASS[status]}`}
    >
      {CELL_STATUS_LABELS[status]}
    </span>
  );
}

export interface InsightsMatrixProps {
  matrix: AnalyticsMatrix;
  studentQuery?: string;
}

export function InsightsMatrix({
  matrix,
  studentQuery = "",
}: InsightsMatrixProps) {
  const routes = usePortalRoutes();

  const assignmentCells = new Map<string, AnalyticsAssignmentCell>();
  const unitCells = new Map<string, AnalyticsUnitCell>();
  for (const cell of matrix.cells) {
    if (cell.kind === "assignment") {
      assignmentCells.set(`${cell.studentId}:${cell.assignmentId}`, cell);
    } else {
      unitCells.set(`${cell.studentId}:${cell.courseId}:${cell.unitId}`, cell);
    }
  }

  if (
    matrix.students.length === 0 &&
    matrix.assignmentColumns.length === 0 &&
    matrix.unitColumns.length === 0
  ) {
    return (
      <p className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-4 py-8 text-center text-sm text-muted-foreground">
        还没有学生、作业或课程单元可生成矩阵。
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-x-auto rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]">
        <table className="w-full border-collapse text-sm">
          <caption className="sr-only">
            学生完成矩阵：行为学生，列为布置的作业与可见课程单元
          </caption>
          <thead>
            <tr className="border-b border-[var(--border-hairline)] bg-[var(--surface-sunken)]/60 text-left text-[11px] font-semibold tracking-wide text-muted-foreground">
              <th
                scope="col"
                className="sticky left-0 z-10 min-w-28 border-r border-[var(--border-hairline)] bg-[var(--surface-sunken)] px-3.5 py-2 font-semibold whitespace-nowrap"
              >
                学生
              </th>
              {matrix.assignmentColumns.length > 0 && (
                <th
                  scope="colgroup"
                  colSpan={matrix.assignmentColumns.length}
                  className="px-3.5 py-2 font-semibold whitespace-nowrap"
                >
                  作业
                </th>
              )}
              {matrix.unitColumns.length > 0 && (
                <th
                  scope="colgroup"
                  colSpan={matrix.unitColumns.length}
                  className="border-l border-[var(--border-hairline)] px-3.5 py-2 font-semibold whitespace-nowrap"
                >
                  课程单元
                </th>
              )}
            </tr>
            <tr className="border-b border-[var(--border-hairline)] bg-card text-left">
              <th
                scope="col"
                className="sticky left-0 z-10 min-w-28 border-r border-[var(--border-hairline)] bg-card px-3.5 py-2 text-xs font-medium text-muted-foreground whitespace-nowrap"
              >
                <span className="sr-only">学生姓名</span>
              </th>
              {matrix.assignmentColumns.map((column) => (
                <th
                  key={column.assignmentId}
                  scope="col"
                  className="min-w-36 max-w-56 px-3.5 py-2.5 align-bottom"
                >
                  <p
                    title={column.title}
                    className="max-w-52 truncate text-xs font-semibold text-foreground"
                  >
                    {column.title}
                  </p>
                  <p className="mt-0.5 max-w-52 truncate text-[11px] font-normal text-muted-foreground">
                    {column.courseName ?? "未挂课程"}
                  </p>
                </th>
              ))}
              {matrix.unitColumns.map((column, idx) => (
                <th
                  key={`${column.courseId}:${column.unitId}`}
                  scope="col"
                  className={`min-w-36 max-w-56 px-3.5 py-2.5 align-bottom ${
                    idx === 0 ? "border-l border-[var(--border-hairline)]" : ""
                  }`}
                >
                  <p
                    title={column.unitTitle}
                    className="max-w-52 truncate text-xs font-semibold text-foreground"
                  >
                    {column.unitTitle}
                  </p>
                  <p className="mt-0.5 max-w-52 truncate text-[11px] font-normal text-muted-foreground">
                    {column.courseName}
                  </p>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-hairline)]">
            {matrix.students.map((student) => (
              <tr
                key={student.studentId}
                className="transition-colors hover:bg-muted/30"
              >
                <th
                  scope="row"
                  className="sticky left-0 z-10 min-w-28 border-r border-[var(--border-hairline)] bg-card px-3.5 py-2 text-left font-normal whitespace-nowrap"
                >
                  <Link
                    to={{
                      pathname: routes.management(
                        `students/${student.studentId}`,
                      ),
                      search: studentQuery,
                    }}
                    className="flex min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 items-center text-sm font-semibold whitespace-nowrap text-foreground underline-offset-4 outline-none hover:text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span>{student.displayName}</span>
                    {student.archived && (
                      <span className="ml-1.5 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-normal whitespace-nowrap text-muted-foreground">
                        已归档
                      </span>
                    )}
                  </Link>
                </th>
                {matrix.assignmentColumns.map((column) => {
                  const cell = assignmentCells.get(
                    `${student.studentId}:${column.assignmentId}`,
                  );
                  return (
                    <td
                      key={column.assignmentId}
                      className="px-3.5 py-1.5 tabular-nums"
                    >
                      {cell !== undefined && cell.attemptId !== null ? (
                        <Link
                          to={routes.management(
                            `data/attempts/${cell.attemptId}`,
                          )}
                          aria-label={`查看 ${student.displayName} 的「${column.title}」作答详情`}
                          className="inline-flex min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 min-w-20 items-center justify-start rounded-lg px-1 outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <CellStatusBadge status={cell.status} />
                        </Link>
                      ) : (
                        <span className="inline-flex min-h-10 min-w-20 items-center justify-start px-1">
                          <CellStatusBadge
                            status={cell?.status ?? "not-assigned"}
                          />
                        </span>
                      )}
                    </td>
                  );
                })}
                {matrix.unitColumns.map((column, idx) => {
                  const cell = unitCells.get(
                    `${student.studentId}:${column.courseId}:${column.unitId}`,
                  );
                  return (
                    <td
                      key={`${column.courseId}:${column.unitId}`}
                      className={`px-3.5 py-1.5 align-middle tabular-nums ${
                        idx === 0
                          ? "border-l border-[var(--border-hairline)]"
                          : ""
                      }`}
                    >
                      {cell === undefined ? (
                        <span className="inline-flex min-h-10 items-center text-muted-foreground">
                          —
                        </span>
                      ) : (
                        <div className="flex min-h-10 flex-col items-start justify-center gap-0.5 py-1">
                          <CellStatusBadge status={cell.status} />
                          <p className="text-xs text-muted-foreground whitespace-nowrap">
                            做过 {cell.attemptCount} 次 · 首次{" "}
                            {formatResultCounts(cell.firstResultCounts)}
                          </p>
                          {cell.practiceSubmittedCount !== undefined &&
                            cell.practiceQuestionCount !== undefined && (
                              <p className="text-xs whitespace-nowrap text-sky-700 dark:text-sky-300">
                                {`已提交 ${cell.practiceSubmittedCount}/${cell.practiceQuestionCount} 题`}
                              </p>
                            )}
                          {(cell.redoCount > 0 || cell.pendingCount > 0) && (
                            <p className="flex gap-1.5 text-xs whitespace-nowrap">
                              {cell.redoCount > 0 && (
                                <span className="text-violet-700 dark:text-violet-300">
                                  重做 {cell.redoCount}
                                </span>
                              )}
                              {cell.pendingCount > 0 && (
                                <span className="font-medium text-amber-700 dark:text-amber-300">
                                  待批 {cell.pendingCount}
                                </span>
                              )}
                            </p>
                          )}
                        </div>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        矩阵是当下状态一览（谁还没做），不受时间范围影响；「—」表示未指派该作业
        / 未加入该课程。点击已开卷的作业格可查看对应作答详情。
      </p>
    </div>
  );
}
