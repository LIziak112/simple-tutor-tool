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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { localInputToUtcIso } from "@/lib/time";

/**
 * /s/records 我的记录筛选条的 URL 状态与 UI（T3.5，D10）：
 * - 筛选条件全部同步进 URL query（sourceType/courseId/assignmentId/status/
 *   from/to/offset），刷新、返回、从结果视图回列表都不丢；
 * - from/to 在 URL 里存 datetime-local 本地串（用户输入原样可回显），发请求前
 *   才经 localInputToUtcIso 转 UTC ISO（契约要求带 Z）；
 * - 课程/作业下拉选项由页面从学生现有接口（我的课程 / 我的作业）传入；
 *   选项加载失败不阻塞列表（只显示「全部」占位）；
 * - 任一筛选变化由页面统一重置 offset（本组件只回调补丁，不直接改 URL）。
 */

/** 来源类型筛选（all = 不筛） */
export type RecordsSourceFilter = "all" | AttemptSource;
/** 状态筛选（all = 不筛） */
export type RecordsStatusFilter = "all" | AttemptStatus;

/** 我的记录页 URL 状态（筛选 + 分页偏移；单一事实来源是 URL query） */
export interface StudentRecordsUrlState {
  sourceType: RecordsSourceFilter;
  courseId: string | null;
  assignmentId: string | null;
  status: RecordsStatusFilter;
  /** datetime-local 本地串；空串 = 未选 */
  from: string;
  to: string;
  sort: StudentRecordsSort;
  offset: number;
}

/** 默认状态（无筛选、第一页） */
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

/** URLSearchParams → 页面状态（非法/未知值一律回默认；offset 非法回 0） */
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

/** 页面状态 → URLSearchParams（只写非默认项，保持地址干净） */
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

/** 状态里是否任一筛选生效（offset 不算「筛选」） */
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

/** 状态 → 列表接口查询参数（from/to 本地串转 UTC ISO；offset 越界由后端兜底） */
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

/**
 * 筛选条（课程/作业下拉选项由页面传入）。patch 回调由页面合并进 URL 状态
 * 并重置 offset。
 */
export function StudentRecordsFilters({
  state,
  courses,
  assignments,
  onPatch,
  onReset,
}: {
  state: StudentRecordsUrlState;
  /** 课程下拉选项（我的课程；加载失败时页面传空数组） */
  courses: { id: string; name: string }[];
  /** 作业下拉选项（我的作业；加载失败时页面传空数组） */
  assignments: { id: string; title: string }[];
  onPatch: (patch: Partial<StudentRecordsUrlState>) => void;
  onReset: () => void;
}) {
  const [timeOpen, setTimeOpen] = useState(
    () => state.from !== "" || state.to !== "",
  );
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-3.5 shadow-[var(--card-shadow)]">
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
            <SelectTrigger id="records-sort" aria-label="排序" className="min-w-34">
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
              className="min-w-34"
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
              className="min-w-32"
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
          variant="ghost"
          className="min-h-11 text-muted-foreground"
          aria-expanded={timeOpen}
          aria-controls="records-time-filters"
          onClick={() => setTimeOpen((open) => !open)}
        >
          <CalendarRange aria-hidden />
          更多筛选
          <ChevronDown
            aria-hidden
            className={
              timeOpen
                ? "rotate-180 transition-transform"
                : "transition-transform"
            }
          />
        </Button>
        {hasActiveRecordsFilters(state) ? (
          <Button variant="outline" className="min-h-11" onClick={onReset}>
            <RotateCcw aria-hidden />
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
              variant="ghost"
              className="min-h-11 h-auto max-w-full whitespace-normal text-left"
              aria-label="清除课程筛选"
              onClick={() => onPatch({ courseId: null })}
            >
              课程：
              {courses.find((course) => course.id === state.courseId)?.name ??
                "所选课程"}
              <X aria-hidden className="size-4 shrink-0" />
            </Button>
          ) : null}
          {state.assignmentId ? (
            <Button
              variant="ghost"
              className="min-h-11 h-auto max-w-full whitespace-normal text-left"
              aria-label="清除作业筛选"
              onClick={() => onPatch({ assignmentId: null })}
            >
              作业：
              {assignments.find(
                (assignment) => assignment.id === state.assignmentId,
              )?.title ?? "所选作业"}
              <X aria-hidden className="size-4 shrink-0" />
            </Button>
          ) : null}
          {state.from ? (
            <Button
              variant="ghost"
              className="min-h-11"
              aria-label="清除开始日期筛选"
              onClick={() => onPatch({ from: "" })}
            >
              从 {state.from.replace("T", " ")}
              <X aria-hidden className="size-4" />
            </Button>
          ) : null}
          {state.to ? (
            <Button
              variant="ghost"
              className="min-h-11"
              aria-label="清除结束日期筛选"
              onClick={() => onPatch({ to: "" })}
            >
              到 {state.to.replace("T", " ")}
              <X aria-hidden className="size-4" />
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
                className="min-w-40 max-w-full"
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
                className="min-w-44 max-w-56"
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
              className="min-h-11 w-auto"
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
              className="min-h-11 w-auto"
              value={state.to}
              onChange={(e) => onPatch({ to: e.target.value })}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
