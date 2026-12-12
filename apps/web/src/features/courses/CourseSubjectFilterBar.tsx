import { Search, X } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { Input } from "@/components/ui/input";
import {
  resolveCourseSubjectKey,
  SUBJECT_PALETTE_LIST,
  type SubjectColorKey,
} from "@/features/theme/subject-palette";
import { UI_COPY } from "@/lib/copy";

export interface SubjectFilterableCourse {
  readonly name: string;
  readonly description?: string | null | undefined;
  readonly examType?: string | null | undefined;
}

export function CourseSubjectFilterBar({
  courses,
  query,
  onQueryChange,
  subjectFilter,
  onSubjectFilterChange,
  searchPlaceholder,
  searchAriaLabel,
  rightSlot,
}: {
  readonly courses: readonly SubjectFilterableCourse[];
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly subjectFilter: SubjectColorKey | "all";
  readonly onSubjectFilterChange: (next: SubjectColorKey | "all") => void;
  readonly searchPlaceholder: string;
  readonly searchAriaLabel: string;
  readonly rightSlot?: ReactNode | undefined;
}) {
  const availableSubjects = useMemo(() => {
    const present = new Set<SubjectColorKey>();
    for (const c of courses) {
      present.add(
        resolveCourseSubjectKey({
          name: c.name,
          description: c.description,
          examType: c.examType,
        }),
      );
    }
    return SUBJECT_PALETTE_LIST.filter((spec) => present.has(spec.key));
  }, [courses]);

  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-hairline)] bg-card p-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={searchPlaceholder}
            aria-label={searchAriaLabel}
            className="h-9 pointer-coarse:min-h-11 pr-10 pl-8 text-xs"
          />
          {query ? (
            <button
              type="button"
              onClick={() => onQueryChange("")}
              aria-label={UI_COPY.courseWorkbench.clearSearchLabel}
              className="absolute top-1/2 right-1 flex size-7 pointer-coarse:size-11 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <X aria-hidden className="size-3.5" />
            </button>
          ) : null}
        </div>
        {rightSlot}
      </div>

      {availableSubjects.length > 1 ? (
        <div
          role="group"
          aria-label={UI_COPY.courseWorkbench.subjectFilterGroupLabel}
          className="flex flex-wrap items-center gap-1.5"
        >
          <button
            type="button"
            aria-pressed={subjectFilter === "all"}
            onClick={() => onSubjectFilterChange("all")}
            className={`min-h-7 pointer-coarse:min-h-11 shrink-0 whitespace-nowrap rounded-full border px-2.5 text-xs font-medium transition-colors ${
              subjectFilter === "all"
                ? "border-[var(--brand-border)] bg-[var(--brand-soft)] text-[var(--brand-text)]"
                : "border-[var(--border-hairline)] bg-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            全部学科 ({courses.length})
          </button>
          {availableSubjects.map((spec) => {
            const active = subjectFilter === spec.key;
            return (
              <button
                key={spec.key}
                type="button"
                aria-pressed={active}
                onClick={() => onSubjectFilterChange(active ? "all" : spec.key)}
                className="inline-flex min-h-7 pointer-coarse:min-h-11 shrink-0 whitespace-nowrap items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors"
                style={
                  active
                    ? {
                        color: spec.fgVar,
                        backgroundColor: spec.bgVar,
                        borderColor: spec.borderVar,
                      }
                    : {
                        borderColor: "var(--border-hairline)",
                        color: "var(--secondary-text)",
                      }
                }
              >
                <span
                  aria-hidden
                  className="size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: spec.dotVar }}
                />
                {spec.label}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
