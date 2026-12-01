import {
  type AttemptSource,
  type AttemptStatus,
  type StudentRecordsQuery,
  type StudentRecordsSort,
  studentRecordsQuerySchema,
  studentRecordsSortSchema,
} from "@tutor/contract";
import { CalendarRange, ChevronDown, RotateCcw, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { localInputToUtcIso } from "@/lib/time";

export type RecordsSourceFilter = "all" | AttemptSource;
export type RecordsStatusFilter = "all" | AttemptStatus;

export interface StudentRecordsUrlState {
  sourceType: RecordsSourceFilter;
  courseId: string | null;
  assignmentId: string | null;
  status: RecordsStatusFilter;
  from: string;
  to: string;
  sort: StudentRecordsSort;
  offset: number;
}

export const DEFAULT_STUDENT_RECORDS_URL_STATE: StudentRecordsUrlState = {
  sourceType: "all",
  courseId: null,
  assignmentId: null,
  status: "all",
  from: "",
  to: "",
  sort: "activity_desc",
  offset: 0,
};

function pickEnum<T extends string>(
  raw: string | null,
  allowed: readonly T[],
  fallback: T,
): T {
  return allowed.includes(raw as T) ? (raw as T) : fallback;
}

export function parseStudentRecordsUrl(
  search: URLSearchParams,
): StudentRecordsUrlState {
  const offset = Number.parseInt(search.get("offset") ?? "", 10);
  const courseId = search.get("courseId");
  const assignmentId = search.get("assignmentId");
  const state: StudentRecordsUrlState = {
    sort: studentRecordsSortSchema
      .catch("activity_desc")
      .parse(search.get("sort") ?? "activity_desc"),
    sourceType: pickEnum(
      search.get("sourceType"),
      ["all", "assignment", "course", "wrong", "lesson"],
      "all",
    ),
    courseId: courseId !== null && courseId !== "" ? courseId : null,
    assignmentId:
      assignmentId !== null && assignmentId !== "" ? assignmentId : null,
    status: pickEnum(
      search.get("status"),
      ["all", "draft", "submitted", "graded"],
      "all",
    ),
    from: search.get("from") ?? "",
    to: search.get("to") ?? "",
    offset: Number.isSafeInteger(offset) && offset > 0 ? offset : 0,
  };
  for (const field of ["courseId", "assignmentId"] as const) {
    if (
      !studentRecordsQuerySchema.shape[field].safeParse(
        state[field] ?? undefined,
      ).success
    )
      state[field] = null;
  }
  for (const field of ["from", "to"] as const) {
    if (!state[field]) continue;
    try {
      if (
        !studentRecordsQuerySchema.shape[field].safeParse(
          localInputToUtcIso(state[field]),
        ).success
      )
        state[field] = "";
    } catch {
      state[field] = "";
    }
  }
  return state;
}

export function studentRecordsUrlQuery(
  state: StudentRecordsUrlState,
): URLSearchParams {
  const params = new URLSearchParams();
  if (state.sort !== "activity_desc") params.set("sort", state.sort);
  if (state.sourceType !== "all") params.set("sourceType", state.sourceType);
  if (state.courseId !== null) params.set("courseId", state.courseId);
  if (state.assignmentId !== null) {
    params.set("assignmentId", state.assignmentId);
  }
  if (state.status !== "all") params.set("status", state.status);
  if (state.from !== "") params.set("from", state.from);
  if (state.to !== "") params.set("to", state.to);
  if (state.offset > 0) params.set("offset", String(state.offset));
  return params;
}

export function hasActiveRecordsFilters(
  state: StudentRecordsUrlState,
): boolean {
  return (
    state.sourceType !== "all" ||
    state.courseId !== null ||
    state.assignmentId !== null ||
    state.status !== "all" ||
    state.from !== "" ||
    state.to !== ""
  );
}

export function studentRecordsApiParams(
  state: StudentRecordsUrlState,
  limit: number,
): StudentRecordsQuery {
  return {
    ...(state.sourceType !== "all" ? { sourceType: state.sourceType } : {}),
    ...(state.courseId !== null ? { courseId: state.courseId } : {}),
    ...(state.assignmentId !== null
      ? { assignmentId: state.assignmentId }
      : {}),
    ...(state.status !== "all" ? { status: state.status } : {}),
    ...(state.from !== "" ? { from: localInputToUtcIso(state.from) } : {}),
    ...(state.to !== "" ? { to: localInputToUtcIso(state.to) } : {}),
    sort: state.sort,
    limit,
    offset: state.offset,
  };
}

export function StudentRecordsFilters({
  state,
  courses,
  assignments,
  onPatch,
  onReset,
}: {
  state: StudentRecordsUrlState;
  courses: { id: string; name: string }[];
  assignments: { id: string; title: string }[];
  onPatch: (patch: Partial<StudentRecordsUrlState>) => void;
  onReset: () => void;
}) {
  const [timeOpen, setTimeOpen] = useState(
    () => state.from !== "" || state.to !== "",
  );
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 p-3.5">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          <label
            htmlFor="records-sort"
            className="text-xs font-medium text-muted-foreground"
          >
            排序
          </label>
          <Select
            value={state.sort}
            onValueChange={(val) =>
              onPatch({ sort: studentRecordsSortSchema.parse(val) })
            }
          >
            <SelectTrigger
              id="records-sort"
              aria-label="排序"
              className="min-w-34 bg-card"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="activity_desc">最近作答</SelectItem>
              <SelectItem value="started_desc">最近开始</SelectItem>
              <SelectItem value="started_asc">最早开始</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <label
            htmlFor="records-source-filter"
            className="text-xs font-medium text-muted-foreground"
          >
            来源类型
          </label>
          <Select
            value={state.sourceType}
            onValueChange={(val) =>
              onPatch({ sourceType: val as RecordsSourceFilter })
            }
          >
            <SelectTrigger
              id="records-source-filter"
              aria-label="来源类型"
              className="min-w-34 bg-card"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部来源</SelectItem>
              <SelectItem value="assignment">作业</SelectItem>
              <SelectItem value="course">课程练习</SelectItem>
              <SelectItem value="wrong">错题重练</SelectItem>
              <SelectItem value="lesson">讲练</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <label
            htmlFor="records-status-filter"
            className="text-xs font-medium text-muted-foreground"
          >
            状态
          </label>
          <Select
            value={state.status}
            onValueChange={(val) =>
              onPatch({ status: val as RecordsStatusFilter })
            }
          >
            <SelectTrigger
              id="records-status-filter"
              aria-label="状态"
              className="min-w-32 bg-card"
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

        <Button
          variant="outline"
          className="min-h-9 max-md:min-h-11 pointer-coarse:min-h-11 bg-card text-xs text-muted-foreground hover:text-foreground"
          aria-expanded={timeOpen}
          aria-controls="records-time-filters"
          onClick={() => setTimeOpen((open) => !open)}
        >
          <CalendarRange aria-hidden className="size-3.5" />
          更多筛选
          <ChevronDown
            aria-hidden
            className={
              timeOpen
                ? "size-3.5 rotate-180 transition-transform"
                : "size-3.5 transition-transform"
            }
          />
        </Button>

        {hasActiveRecordsFilters(state) ? (
          <Button variant="ghost" className="min-h-9 max-md:min-h-11 pointer-coarse:min-h-11 text-xs" onClick={onReset}>
            <RotateCcw aria-hidden className="size-3.5" />
            清除筛选
          </Button>
        ) : null}
      </div>

      {state.courseId || state.assignmentId || state.from || state.to ? (
        <fieldset
          aria-label="已选筛选条件"
          className="flex min-w-0 flex-wrap gap-2"
        >
          {state.courseId ? (
            <Button
              variant="outline"
              size="sm"
              className="min-h-8 h-auto max-w-full whitespace-normal bg-card text-left text-xs"
              aria-label="清除课程筛选"
              onClick={() => onPatch({ courseId: null })}
            >
              课程：
              {courses.find((course) => course.id === state.courseId)?.name ??
                "所选课程"}
              <X aria-hidden className="size-3.5 shrink-0" />
            </Button>
          ) : null}
          {state.assignmentId ? (
            <Button
              variant="outline"
              size="sm"
              className="min-h-8 h-auto max-w-full whitespace-normal bg-card text-left text-xs"
              aria-label="清除作业筛选"
              onClick={() => onPatch({ assignmentId: null })}
            >
              作业：
              {assignments.find(
                (assignment) => assignment.id === state.assignmentId,
              )?.title ?? "所选作业"}
              <X aria-hidden className="size-3.5 shrink-0" />
            </Button>
          ) : null}
          {state.from ? (
            <Button
              variant="outline"
              size="sm"
              className="min-h-8 bg-card text-xs"
              aria-label="清除开始日期筛选"
              onClick={() => onPatch({ from: "" })}
            >
              从 {state.from.replace("T", " ")}
              <X aria-hidden className="size-3.5" />
            </Button>
          ) : null}
          {state.to ? (
            <Button
              variant="outline"
              size="sm"
              className="min-h-8 bg-card text-xs"
              aria-label="清除结束日期筛选"
              onClick={() => onPatch({ to: "" })}
            >
              到 {state.to.replace("T", " ")}
              <X aria-hidden className="size-3.5" />
            </Button>
          ) : null}
        </fieldset>
      ) : null}

      {timeOpen ? (
        <div
          id="records-time-filters"
          className="flex flex-wrap items-end gap-3 border-t border-[var(--border-hairline)] pt-3"
        >
          <div className="flex min-w-0 flex-col gap-1.5">
            <label
              htmlFor="records-course-filter"
              className="text-xs font-medium text-muted-foreground"
            >
              课程
            </label>
            <Select
              value={state.courseId ?? ""}
              onValueChange={(val) => onPatch({ courseId: val || null })}
            >
              <SelectTrigger
                id="records-course-filter"
                aria-label="课程"
                className="min-w-40 max-w-full bg-card"
              >
                <SelectValue placeholder="全部课程" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="">全部课程</SelectItem>
                {courses.map((course) => (
                  <SelectItem key={course.id} value={course.id}>
                    {course.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <label
              htmlFor="records-assignment-filter"
              className="text-xs font-medium text-muted-foreground"
            >
              作业
            </label>
            <Select
              value={state.assignmentId ?? ""}
              onValueChange={(val) => onPatch({ assignmentId: val || null })}
            >
              <SelectTrigger
                id="records-assignment-filter"
                aria-label="作业"
                className="min-w-44 max-w-56 bg-card"
              >
                <SelectValue placeholder="全部作业" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="">全部作业</SelectItem>
                {assignments.map((assignment) => (
                  <SelectItem key={assignment.id} value={assignment.id}>
                    {assignment.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <label
              htmlFor="records-from-filter"
              className="text-xs font-medium text-muted-foreground"
            >
              作答活动时间（从）
            </label>
            <Input
              id="records-from-filter"
              type="datetime-local"
              className="min-h-10 w-auto bg-card"
              value={state.from}
              onChange={(e) => onPatch({ from: e.target.value })}
            />
          </div>

          <div className="flex min-w-0 flex-col gap-1.5">
            <label
              htmlFor="records-to-filter"
              className="text-xs font-medium text-muted-foreground"
            >
              作答活动时间（到）
            </label>
            <Input
              id="records-to-filter"
              type="datetime-local"
              className="min-h-10 w-auto bg-card"
              value={state.to}
              onChange={(e) => onPatch({ to: e.target.value })}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
