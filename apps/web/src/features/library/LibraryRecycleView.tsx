import type { LibraryLectureSummary, LibraryUnitSummary } from "@tutor/contract";
import { RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ListError, ListSkeleton } from "@/features/library/LibraryListStates";
import type { ResourceDeleteTarget } from "@/features/library/ResourceDeleteDialog";
import { formatRelativeTime } from "@/lib/time";

/** 回收站视图 */
export function LibraryRecycleView({
  lecturesPending,
  unitsPending,
  lecturesError,
  unitsError,
  lectures,
  units,
  onRetry,
  onRestore,
  onPurge,
}: {
  lecturesPending: boolean;
  unitsPending: boolean;
  lecturesError: string | null;
  unitsError: string | null;
  lectures: LibraryLectureSummary[];
  units: LibraryUnitSummary[];
  onRetry: () => void;
  onRestore: (target: ResourceDeleteTarget) => void;
  onPurge: (target: ResourceDeleteTarget) => void;
}) {
  if (lecturesPending || unitsPending)
    return <ListSkeleton label="正在加载回收站…" />;
  if (lecturesError !== null || unitsError !== null) {
    return (
      <ListError
        message={lecturesError ?? (unitsError as string)}
        onRetry={onRetry}
      />
    );
  }
  if (lectures.length === 0 && units.length === 0) {
    return (
      <div className="mt-3 flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-card/50 px-6 py-16 text-center">
        <Trash2 aria-hidden className="size-10 text-muted-foreground" />
        <p className="text-sm font-medium">回收站是空的</p>
        <p className="max-w-sm text-sm text-muted-foreground">
          删除的讲义与练习单元会进入回收站，可随时恢复或彻底删除。
        </p>
      </div>
    );
  }
  return (
    <div className="mt-3 space-y-5">
      {units.length > 0 ? (
        <section aria-label="已删除的练习单元">
          <h2 className="px-1 text-xs font-medium tracking-wide text-muted-foreground">
            练习单元（{units.length}）
          </h2>
          <ul className="mt-1.5 space-y-1.5">
            {units.map((unit) => (
              <RecycleRow
                key={unit.id}
                name={unit.title}
                meta={`${unit.questionCount} 题 · 删除于 ${formatRelativeTime(unit.deletedAt ?? "")}`}
                onRestore={() =>
                  onRestore({ kind: "unit", id: unit.id, name: unit.title })
                }
                onPurge={() =>
                  onPurge({ kind: "unit", id: unit.id, name: unit.title })
                }
              />
            ))}
          </ul>
        </section>
      ) : null}
      {lectures.length > 0 ? (
        <section aria-label="已删除的讲义">
          <h2 className="px-1 text-xs font-medium tracking-wide text-muted-foreground">
            讲义（{lectures.length}）
          </h2>
          <ul className="mt-1.5 space-y-1.5">
            {lectures.map((lecture) => (
              <RecycleRow
                key={lecture.id}
                name={lecture.title}
                meta={`删除于 ${formatRelativeTime(lecture.deletedAt ?? "")}`}
                onRestore={() =>
                  onRestore({
                    kind: "lecture",
                    id: lecture.id,
                    name: lecture.title,
                  })
                }
                onPurge={() =>
                  onPurge({
                    kind: "lecture",
                    id: lecture.id,
                    name: lecture.title,
                  })
                }
              />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function RecycleRow({
  name,
  meta,
  onRestore,
  onPurge,
}: {
  name: string;
  meta: string;
  onRestore: () => void;
  onPurge: () => void;
}) {
  return (
    <li className="flex min-h-11 items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 opacity-80">
      <p className="min-w-0 flex-1 truncate text-sm font-medium">{name}</p>
      <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
        {meta}
      </span>
      <Button
        type="button"
        variant="outline"
        className="min-h-11 shrink-0 px-3"
        onClick={onRestore}
      >
        <RotateCcw aria-hidden />
        恢复
      </Button>
      <Button
        type="button"
        variant="ghost"
        className="min-h-11 shrink-0 px-3 text-destructive hover:bg-destructive/10 hover:text-destructive"
        title="彻底删除（仅当没有作答记录与作业引用时可用）"
        onClick={onPurge}
      >
        <Trash2 aria-hidden />
        彻底删除…
      </Button>
    </li>
  );
}
