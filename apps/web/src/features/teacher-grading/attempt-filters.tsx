import type { AttemptSource, AttemptStatus } from "@tutor/contract";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { localInputToUtcIso } from "@/lib/time";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export type AttemptViewMode = "course" | "assignment" | "student";

const VIEW_MODES: readonly AttemptViewMode[] = [
  "course",
  "assignment",
  "student",
];

export type SourceFilter = "all" | AttemptSource;
export type StatusFilter = "all" | AttemptStatus;

export interface AttemptListUrlState {
  view: AttemptViewMode;
  sourceType: SourceFilter;
  status: StatusFilter;
  studentId: string | null;
  from: string;
  to: string;
  offset: number;
}

function pickEnum<T extends string>(
  raw: string | null,
  allowed: readonly T[],
  fallback: T,
): T {
  return allowed.includes(raw as T) ? (raw as T) : fallback;
}

export function parseAttemptListUrl(
  search: URLSearchParams,
): AttemptListUrlState {
  const offset = Number.parseInt(search.get("offset") ?? "", 10);
  return {
    view: pickEnum(search.get("view"), VIEW_MODES, "course"),
    sourceType: pickEnum(
      search.get("sourceType"),
      ["all", "assignment", "course", "wrong"],
      "all",
    ),
    status: pickEnum(
      search.get("status"),
      ["all", "draft", "submitted", "graded"],
      "all",
    ),
    studentId: search.get("studentId") ?? null,
    from: search.get("from") ?? "",
    to: search.get("to") ?? "",
    offset: Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0,
  };
}

export function attemptListUrlQuery(
  state: AttemptListUrlState,
): URLSearchParams {
  const params = new URLSearchParams();
  if (state.view !== "course") params.set("view", state.view);
  if (state.sourceType !== "all") params.set("sourceType", state.sourceType);
  if (state.status !== "all") params.set("status", state.status);
  if (state.studentId !== null) params.set("studentId", state.studentId);
  if (state.from !== "") params.set("from", state.from);
  if (state.to !== "") params.set("to", state.to);
  if (state.offset > 0) params.set("offset", String(state.offset));
  return params;
}

export function hasActiveFilters(state: AttemptListUrlState): boolean {
  return (
    state.sourceType !== "all" ||
    state.status !== "all" ||
    state.studentId !== null ||
    state.from !== "" ||
    state.to !== ""
  );
}

export function attemptListApiParams(
  state: AttemptListUrlState,
  limit: number,
): {
  studentId?: string | undefined;
  sourceType?: AttemptSource | undefined;
  status?: AttemptStatus | undefined;
  from?: string | undefined;
  to?: string | undefined;
  limit: number;
  offset: number;
} {
  return {
    ...(state.studentId !== null ? { studentId: state.studentId } : {}),
    ...(state.sourceType !== "all" ? { sourceType: state.sourceType } : {}),
    ...(state.status !== "all" ? { status: state.status } : {}),
    ...(state.from !== "" ? { from: localInputToUtcIso(state.from) } : {}),
    ...(state.to !== "" ? { to: localInputToUtcIso(state.to) } : {}),
    limit,
    offset: state.offset,
  };
}

export function exportCsvParamsOf(state: AttemptListUrlState): {
  studentId?: string | undefined;
  sourceType?: AttemptSource | undefined;
  from?: string | undefined;
  to?: string | undefined;
} {
  return {
    ...(state.studentId !== null ? { studentId: state.studentId } : {}),
    ...(state.sourceType !== "all" ? { sourceType: state.sourceType } : {}),
    ...(state.from !== "" ? { from: localInputToUtcIso(state.from) } : {}),
    ...(state.to !== "" ? { to: localInputToUtcIso(state.to) } : {}),
  };
}

export const VIEW_MODE_LABELS: Record<AttemptViewMode, string> = {
  course: "按课程",
  assignment: "按作业",
  student: "按学生",
};

export function AttemptListFilters({
  state,
  students,
  showAssignments = true,
  showStudents = true,
  onPatch,
  onReset,
}: {
  state: AttemptListUrlState;
  students: { id: string; displayName: string }[];
  showAssignments?: boolean | undefined;
  showStudents?: boolean | undefined;
  onPatch: (patch: Partial<AttemptListUrlState>) => void;
  onReset: () => void;
}) {
  const controlHeight = "h-9 max-md:min-h-11 pointer-coarse:min-h-11";
  return (
    <div className="flex flex-wrap items-end gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-3.5 shadow-[var(--card-shadow)]">
      <div className="flex min-w-0 flex-col gap-1.5">
        <label
          htmlFor="attempt-source-filter"
          className="text-xs font-medium text-muted-foreground"
        >
          来源类型
        </label>
        <Select
          value={state.sourceType}
          onValueChange={(val) =>
            onPatch({ sourceType: val as SourceFilter })
          }
        >
          <SelectTrigger
            id="attempt-source-filter"
            aria-label="来源类型"
            className={`${controlHeight} min-w-36`}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部来源</SelectItem>
            {showAssignments ? (
              <SelectItem value="assignment">作业</SelectItem>
            ) : null}
            <SelectItem value="course">课程练习</SelectItem>
            <SelectItem value="wrong">错题重练</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div className="flex min-w-0 flex-col gap-1.5">
        <label
          htmlFor="attempt-status-filter"
          className="text-xs font-medium text-muted-foreground"
        >
          状态
        </label>
        <Select
          value={state.status}
          onValueChange={(val) => onPatch({ status: val as StatusFilter })}
        >
          <SelectTrigger
            id="attempt-status-filter"
            aria-label="状态"
            className={`${controlHeight} min-w-32`}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部状态</SelectItem>
            <SelectItem value="draft">进行中</SelectItem>
            <SelectItem value="submitted">已交卷</SelectItem>
            <SelectItem value="graded">已批改</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {showStudents ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <label
            htmlFor="attempt-student-filter"
            className="text-xs font-medium text-muted-foreground"
          >
            学生
          </label>
          <Select
            value={state.studentId ?? ""}
            onValueChange={(val) =>
              onPatch({ studentId: val === "" ? null : val })
            }
          >
            <SelectTrigger
              id="attempt-student-filter"
              aria-label="学生"
              className={`${controlHeight} min-w-36`}
            >
              <SelectValue placeholder="全部学生" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="">全部学生</SelectItem>
              {students.map((student) => (
                <SelectItem key={student.id} value={student.id}>
                  {student.displayName}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-col gap-1.5">
        <label
          htmlFor="attempt-from-filter"
          className="text-xs font-medium text-muted-foreground"
        >
          开始日期（从）
        </label>
        <input
          id="attempt-from-filter"
          type="datetime-local"
          className={`${controlHeight} min-w-[205px] rounded-lg border border-[var(--border-control)] bg-background px-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 sm:w-[212px]`}
          value={state.from}
          onChange={(e) => onPatch({ from: e.target.value })}
        />
      </div>

      <div className="flex min-w-0 flex-col gap-1.5">
        <label
          htmlFor="attempt-to-filter"
          className="text-xs font-medium text-muted-foreground"
        >
          结束日期（到）
        </label>
        <input
          id="attempt-to-filter"
          type="datetime-local"
          className={`${controlHeight} min-w-[205px] rounded-lg border border-[var(--border-control)] bg-background px-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 sm:w-[212px]`}
          value={state.to}
          onChange={(e) => onPatch({ to: e.target.value })}
        />
      </div>

      {hasActiveFilters(state) && (
        <Button variant="outline" className={controlHeight} onClick={onReset}>
          <RotateCcw aria-hidden />
          清除筛选
        </Button>
      )}
    </div>
  );
}
