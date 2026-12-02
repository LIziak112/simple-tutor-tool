import {
  ANALYTICS_DAYS_DEFAULT,
  ANALYTICS_FOCUS_DAYS_DEFAULT,
} from "@tutor/contract";
import { cn } from "cn";
import { RotateCcw, SlidersHorizontal } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import type { AnalyticsFetchParams } from "@/features/runtime/client-types";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";

export type AnalyticsDaysValue = number | "all";

export const ANALYTICS_DAYS_QUICK: readonly AnalyticsDaysValue[] = [
  7,
  30,
  90,
  "all",
];

export const ANALYTICS_DAYS_LABEL: Record<AnalyticsDaysValue, string> = {
  7: "最近 7 天",
  30: "最近 30 天",
  90: "最近 90 天",
  all: "全部",
};

export const ANALYTICS_FOCUS_DAYS_OPTIONS: readonly number[] = [7, 14, 30, 90];

export interface AnalyticsUrlState {
  days: AnalyticsDaysValue;
  courseId: string | null;
  focusDays: number;
}

export function defaultAnalyticsUrlState(): AnalyticsUrlState {
  return {
    days: ANALYTICS_DAYS_DEFAULT,
    courseId: null,
    focusDays: ANALYTICS_FOCUS_DAYS_DEFAULT,
  };
}

export function parseAnalyticsUrl(search: URLSearchParams): AnalyticsUrlState {
  const rawDays = search.get("days");
  let days: AnalyticsDaysValue = ANALYTICS_DAYS_DEFAULT;
  if (rawDays === "all") {
    days = "all";
  } else if (rawDays !== null && rawDays !== "") {
    const parsed = Number.parseInt(rawDays, 10);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 3650) {
      days = parsed;
    }
  }
  const rawFocus = search.get("focusDays");
  let focusDays = ANALYTICS_FOCUS_DAYS_DEFAULT;
  if (rawFocus !== null && rawFocus !== "") {
    const parsed = Number.parseInt(rawFocus, 10);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 365) {
      focusDays = parsed;
    }
  }
  return {
    days,
    courseId: search.get("courseId"),
    focusDays,
  };
}

export function analyticsUrlQuery(state: AnalyticsUrlState): URLSearchParams {
  const params = new URLSearchParams();
  if (state.days !== ANALYTICS_DAYS_DEFAULT) {
    params.set("days", String(state.days));
  }
  if (state.courseId !== null) params.set("courseId", state.courseId);
  if (state.focusDays !== ANALYTICS_FOCUS_DAYS_DEFAULT) {
    params.set("focusDays", String(state.focusDays));
  }
  return params;
}

export function hasActiveAnalyticsFilters(state: AnalyticsUrlState): boolean {
  return (
    state.days !== ANALYTICS_DAYS_DEFAULT ||
    state.courseId !== null ||
    state.focusDays !== ANALYTICS_FOCUS_DAYS_DEFAULT
  );
}

export function analyticsApiParams(
  state: AnalyticsUrlState,
  includeFocusDays: boolean,
): AnalyticsFetchParams {
  const params: AnalyticsFetchParams = {};
  if (state.courseId !== null) params.courseId = state.courseId;
  if (state.days !== ANALYTICS_DAYS_DEFAULT) params.days = state.days;
  if (includeFocusDays && state.focusDays !== ANALYTICS_FOCUS_DAYS_DEFAULT) {
    params.focusDays = state.focusDays;
  }
  return params;
}

export type InsightsViewMode = "overview" | "questions";

export const INSIGHTS_VIEW_LABELS: Record<InsightsViewMode, string> = {
  overview: "总览",
  questions: "题目视角",
};

/**
 * 视图切换（总览 ↔ 题目视角）：v11 分段胶囊，保留 Link 与 aria-pressed 契约。
 */
export function InsightsViewSwitcher({
  view,
  query,
}: {
  view: InsightsViewMode;
  query: string;
}) {
  const routes = usePortalRoutes();

  return (
    <fieldset className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)] p-0.5">
      <legend className="sr-only">学情视图</legend>
      {(Object.keys(INSIGHTS_VIEW_LABELS) as InsightsViewMode[]).map((mode) => {
        const active = mode === view;
        return (
          <Button
            key={mode}
            variant={active ? "secondary" : "ghost"}
            className={cn(
              "h-8 max-md:min-h-11 pointer-coarse:min-h-11 rounded-md px-3 text-xs font-medium",
              active
                ? "bg-card text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            aria-pressed={active}
            asChild
          >
            <Link
              to={{
                pathname:
                  mode === "overview"
                    ? routes.management("insights")
                    : routes.management("insights/questions"),
                search: query,
              }}
            >
              {INSIGHTS_VIEW_LABELS[mode]}
            </Link>
          </Button>
        );
      })}
    </fieldset>
  );
}

const MOBILE_FILTER_QUERY = "(max-width: 639px)";

function subscribeMobileFilters(onChange: () => void): () => void {
  if (typeof window.matchMedia !== "function") return () => {};
  const media = window.matchMedia(MOBILE_FILTER_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function mobileFilterSnapshot(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia(MOBILE_FILTER_QUERY).matches
  );
}

export function AnalyticsFilterBar({
  state,
  courses,
  showFocusDays,
  onPatch,
  onReset,
}: {
  state: AnalyticsUrlState;
  courses: { id: string; name: string }[];
  showFocusDays: boolean;
  onPatch: (patch: Partial<AnalyticsUrlState>) => void;
  onReset: () => void;
}) {
  const mobile = useSyncExternalStore(
    subscribeMobileFilters,
    mobileFilterSnapshot,
    () => false,
  );
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!mobile) setOpen(false);
  }, [mobile]);

  const controlHeight = "h-9 max-md:min-h-11 pointer-coarse:min-h-11";
  const controls = (
    <div className="flex flex-wrap items-end gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-3.5 shadow-[var(--card-shadow)]">
      <fieldset className="flex min-w-0 flex-col gap-1.5">
        <legend className="text-xs font-medium text-muted-foreground">
          时间范围
        </legend>
        <div className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)] p-0.5">
          {ANALYTICS_DAYS_QUICK.map((value) => {
            const active = state.days === value;
            return (
              <Button
                key={String(value)}
                variant={active ? "secondary" : "ghost"}
                className={cn(
                  "h-8 max-md:min-h-11 pointer-coarse:min-h-11 rounded-md px-2.5 text-xs font-medium",
                  active
                    ? "bg-card text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                aria-pressed={active}
                onClick={() => onPatch({ days: value })}
              >
                {ANALYTICS_DAYS_LABEL[value]}
              </Button>
            );
          })}
        </div>
      </fieldset>

      <div className="flex min-w-0 flex-col gap-1.5">
        <label
          htmlFor="analytics-course-filter"
          className="text-xs font-medium text-muted-foreground"
        >
          课程
        </label>
        <Select
          value={state.courseId ?? ""}
          onValueChange={(val) =>
            onPatch({ courseId: val === "" ? null : val })
          }
        >
          <SelectTrigger
            id="analytics-course-filter"
            aria-label="课程"
            className={`${controlHeight} min-w-40`}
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

      {showFocusDays && (
        <div className="flex min-w-0 flex-col gap-1.5">
          <label
            htmlFor="analytics-focus-days"
            className="text-xs font-medium text-muted-foreground"
          >
            下节课重点周期
          </label>
          <Select
            value={String(state.focusDays)}
            onValueChange={(val) =>
              onPatch({ focusDays: Number.parseInt(val, 10) })
            }
          >
            <SelectTrigger
              id="analytics-focus-days"
              aria-label="下节课重点周期"
              className={`${controlHeight} min-w-36`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ANALYTICS_FOCUS_DAYS_OPTIONS.map((value) => (
                <SelectItem key={value} value={String(value)}>
                  最近 {value} 天
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {hasActiveAnalyticsFilters(state) && (
        <Button variant="outline" className={controlHeight} onClick={onReset}>
          <RotateCcw aria-hidden />
          清除筛选
        </Button>
      )}
    </div>
  );
  if (!mobile) return controls;
  const courseName =
    state.courseId === null
      ? "全部课程"
      : (courses.find((course) => course.id === state.courseId)?.name ??
        "所选课程");
  const summary = [
    state.days === "all" ? "全部时间" : `最近 ${state.days} 天`,
    courseName,
    ...(showFocusDays ? [`重点 ${state.focusDays} 天`] : []),
  ].join(" · ");
  return (
    <div className="flex min-w-0 items-center gap-3 rounded-xl border border-[var(--border-hairline)] bg-card px-3.5 py-2.5 shadow-[var(--card-shadow)]">
      <p className="min-w-0 flex-1 text-xs break-words text-muted-foreground">
        {summary}
      </p>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <Button variant="outline" className="min-h-11 min-w-11">
            <SlidersHorizontal aria-hidden />
            筛选
          </Button>
        </SheetTrigger>
        <SheetContent className="max-w-full">
          <SheetHeader>
            <SheetTitle>筛选学情</SheetTitle>
            <SheetDescription>
              选择后立即生效，关闭后保留当前筛选。
            </SheetDescription>
          </SheetHeader>
          <div className="min-h-0 flex-1 overflow-y-auto p-4">{controls}</div>
          <div className="border-t border-[var(--border-hairline)] p-4">
            <Button className="min-h-11 w-full" onClick={() => setOpen(false)}>
              完成
            </Button>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
