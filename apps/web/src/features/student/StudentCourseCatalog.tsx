import { useQueryClient } from "@tanstack/react-query";
import type {
  StudentCourseDetailData,
  StudentCourseItem,
} from "@tutor/contract";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Dumbbell,
  Folder,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { LessonBadge } from "@/components/source-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { catalogTreeRows } from "@/features/courses/catalog-tree";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { lessonHref } from "./lesson-navigation";

type View = {
  q: string;
  type: string;
  status: string;
  collapsed: string[];
  anchor: string | null;
};

export function StudentCourseCatalog({
  course,
  renderStatus,
}: {
  course: StudentCourseDetailData;
  renderStatus: (item: StudentCourseItem) => ReactNode;
}) {
  const routes = usePortalRoutes();
  const cache = useQueryClient();
  const key = useMemo(
    () => ["student", "course-catalog-view", course.id],
    [course.id],
  );
  const [params, setParams] = useSearchParams();
  const lastParams = useRef(params.toString());
  const saved = useRef(cache.getQueryData<View>(key));
  const [view, setView] = useState<View>(() => ({
    q: params.get("q") ?? saved.current?.q ?? "",
    type: params.get("type") ?? saved.current?.type ?? "all",
    status: params.get("status") ?? saved.current?.status ?? "all",
    collapsed: saved.current?.collapsed ?? [],
    anchor: saved.current?.anchor ?? null,
  }));
  const [composing, setComposing] = useState(false);

  const type =
    view.type === "lecture" || view.type === "unit" ? view.type : "all";
  const status =
    type === "unit" && ["new", "draft", "submitted"].includes(view.status)
      ? view.status
      : "all";
  const q = view.q.trim().toLocaleLowerCase();
  const rows = catalogTreeRows(course.items);
  const matched = rows.filter(({ item, path }) => {
    if (
      item.kind === "section" ||
      (type !== "all" && item.kind !== type) ||
      (q && !path.toLocaleLowerCase().includes(q))
    )
      return false;
    if (status === "all") return true;
    const state = item.attempt?.hasDraft
      ? "draft"
      : (item.attempt?.submittedCount ?? 0) > 0
        ? "submitted"
        : "new";
    return state === status;
  });
  const matchingIds = new Set(
    matched.flatMap((row) => [row.item.id, ...row.ancestors]),
  );
  const filtering = !!q || type !== "all" || status !== "all";

  useEffect(() => {
    if (params.toString() !== lastParams.current) {
      lastParams.current = params.toString();
      setView((prev) => ({
        ...prev,
        q: params.get("q") ?? "",
        type: params.get("type") ?? "all",
        status: params.get("status") ?? "all",
      }));
      return;
    }
    cache.setQueryData(key, view);
    if (composing) return;
    const next = new URLSearchParams();
    if (view.q) next.set("q", view.q);
    if (type !== "all") next.set("type", type);
    if (status !== "all") next.set("status", status);
    if (params.toString() !== next.toString()) {
      lastParams.current = next.toString();
      setParams(next, { replace: true });
    }
  }, [cache, view, composing, type, status, params, setParams, key]);

  useEffect(() => {
    const anchor = saved.current?.anchor;
    if (anchor)
      document
        .getElementById(`course-item-${anchor}`)
        ?.scrollIntoView?.({ block: "center" });
  }, []);

  function patch(next: Partial<View>) {
    const value = { ...view, ...next };
    cache.setQueryData(key, value);
    setView(value);
  }

  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-center gap-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/55 p-2.5">
        <fieldset
          className="flex flex-wrap items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] p-0.5"
          aria-label="内容类型"
        >
          {[
            ["all", "全部"],
            ["lecture", "讲义"],
            ["unit", "练习"],
          ].map(([value, label]) => (
            <Button
              key={value}
              variant={type === value ? "secondary" : "ghost"}
              size="sm"
              className={
                type === value
                  ? "min-h-8 bg-card px-2.5 text-xs font-medium text-foreground shadow-2xs"
                  : "min-h-8 px-2.5 text-xs text-muted-foreground"
              }
              aria-pressed={type === value}
              onClick={() => patch({ type: value ?? "all", status: "all" })}
            >
              {label}
            </Button>
          ))}
        </fieldset>

        {type === "unit" && (
          <fieldset
            className="flex flex-wrap gap-1 border-s border-[var(--border-hairline)] ps-2.5"
            aria-label="练习状态"
          >
            {[
              ["all", "全部练习"],
              ["new", "未开始"],
              ["draft", "进行中"],
              ["submitted", "已交卷"],
            ].map(([value, label]) => (
              <Button
                key={value}
                variant={status === value ? "secondary" : "ghost"}
                size="sm"
                className={
                  status === value
                    ? "min-h-8 bg-card px-2.5 text-xs font-medium text-foreground shadow-2xs"
                    : "min-h-8 px-2.5 text-xs text-muted-foreground"
                }
                aria-pressed={status === value}
                onClick={() => patch({ status: value ?? "all" })}
              >
                {label}
              </Button>
            ))}
          </fieldset>
        )}

        <Input
          aria-label="搜索讲义或练习名称"
          placeholder="搜索名称或章节"
          value={view.q}
          onChange={(e) => patch({ q: e.target.value })}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          className="min-h-9 w-auto min-w-40 flex-1 basis-40 bg-card text-sm"
        />

        <span
          role="status"
          className="whitespace-nowrap px-1 text-xs tabular-nums text-muted-foreground"
        >
          {filtering ? "找到" : "共"} {matched.length} 项内容
        </span>

        {filtering && (
          <Button
            variant="ghost"
            size="sm"
            className="min-h-9 px-2.5 text-xs"
            onClick={() => patch({ q: "", type: "all", status: "all" })}
          >
            清除筛选
          </Button>
        )}
      </div>

      {matched.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-card/50 p-6 text-center text-sm text-muted-foreground">
          {filtering
            ? "没有匹配的内容，试试其他名称或清除筛选。"
            : "老师还没有发布内容。"}
        </div>
      ) : (
        <ol className="flex flex-col gap-2">
          {rows
            .filter(
              (row) =>
                matchingIds.has(row.item.id) &&
                (filtering ||
                  !row.ancestors.some((id) => view.collapsed.includes(id))),
            )
            .map(({ item, depth, path }) => (
              <li
                key={item.id}
                id={`course-item-${item.id}`}
                style={{ paddingInlineStart: `${Math.min(depth, 3) * 14}px` }}
              >
                {item.kind === "section" ? (
                  <button
                    type="button"
                    aria-expanded={
                      filtering || !view.collapsed.includes(item.id)
                    }
                    className="flex min-h-10 w-full items-center gap-2 rounded-lg bg-[var(--surface-subtle)]/70 px-3 py-2 text-start text-foreground outline-none transition-colors hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() =>
                      patch({
                        collapsed: view.collapsed.includes(item.id)
                          ? view.collapsed.filter((id) => id !== item.id)
                          : [...view.collapsed, item.id],
                      })
                    }
                  >
                    {view.collapsed.includes(item.id) && !filtering ? (
                      <ChevronRight
                        aria-hidden
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                    ) : (
                      <ChevronDown
                        aria-hidden
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                    )}
                    <Folder
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                    <span className="min-w-0 break-words text-sm font-semibold">
                      {item.title}
                    </span>
                  </button>
                ) : (
                  <Link
                    onClick={() => patch({ anchor: item.id })}
                    aria-label={
                      item.kind === "unit"
                        ? `打开练习 ${item.title}（${item.questionCount ?? 0} 题）`
                        : `${item.docKind === "lesson" ? "打开讲练" : "阅读讲义"} ${item.title}`
                    }
                    to={
                      item.kind === "unit"
                        ? routes.learning(
                            `courses/${course.id}/units/${item.refId}`,
                          )
                        : item.docKind === "lesson"
                          ? lessonHref(routes, String(item.refId), course.id)
                          : routes.learning(
                              `lectures/${item.refId}?courseId=${course.id}`,
                            )
                    }
                    className="group flex min-h-14 items-center gap-3 rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-3 text-card-foreground shadow-[var(--card-shadow)] outline-none transition-[border-color,background-color,box-shadow] hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:shadow-[var(--card-hover-shadow)] focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span
                      aria-hidden
                      className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground"
                    >
                      {item.kind === "lecture" ? (
                        <BookOpen className="size-4" />
                      ) : (
                        <Dumbbell className="size-4" />
                      )}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex flex-wrap items-center gap-1.5 break-words text-sm font-medium text-foreground">
                          {item.docKind === "lesson" && <LessonBadge />}
                          <span>{item.title}</span>
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {item.kind === "unit" ? (
                            <>
                              练习 · <span>{item.questionCount ?? 0} 题</span>
                            </>
                          ) : (
                            `讲义${item.docKind === "lesson" ? " · 可边学边练" : ""}`
                          )}
                        </span>
                      </span>
                      {item.kind === "unit" && renderStatus(item)}
                      {depth > 3 && (
                        <span className="break-words text-xs text-muted-foreground">
                          {path}
                        </span>
                      )}
                    </span>
                    <ChevronRight
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                    />
                  </Link>
                )}
              </li>
            ))}
        </ol>
      )}
    </div>
  );
}
