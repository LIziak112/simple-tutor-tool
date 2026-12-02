import { cn } from "cn";
import { Skeleton } from "@/components/ui/skeleton";

export type SkeletonPreset =
  | "row-list"
  | "card-grid"
  | "detail-panel"
  | "chat-turns";

const STATIC_INDICES = [0, 1, 2, 3, 4, 5] as const;

export interface LoadingSkeletonProps {
  readonly preset?: SkeletonPreset | undefined;
  readonly variant?: SkeletonPreset | "stat-grid" | undefined;
  readonly count?: number | undefined;
  readonly rows?: number | undefined;
  readonly label?: string | undefined;
  readonly showLabelText?: boolean | undefined;
  readonly className?: string | undefined;
}

export function LoadingSkeleton({
  preset,
  variant,
  count,
  rows,
  label = "正在加载内容",
  showLabelText = true,
  className,
}: LoadingSkeletonProps) {
  const resolvedPreset: SkeletonPreset =
    preset ?? (variant === "stat-grid" ? "card-grid" : variant) ?? "row-list";
  const resolvedCount = count ?? rows ?? 3;
  const items = STATIC_INDICES.slice(0, Math.max(1, Math.min(6, resolvedCount)));

  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      className={cn("flex flex-col gap-3", className)}
    >
      {resolvedPreset === "card-grid" ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {items.map((idx) => (
            <Skeleton
              key={idx}
              className="h-32 w-full rounded-xl border border-[var(--border-hairline)]"
            />
          ))}
        </div>
      ) : resolvedPreset === "detail-panel" ? (
        <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-card p-5">
          <Skeleton className="h-6 w-1/3" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-36 w-full rounded-xl" />
        </div>
      ) : resolvedPreset === "chat-turns" ? (
        <div className="space-y-2.5">
          {items.map((idx) => (
            <Skeleton key={idx} className="h-14 w-full rounded-xl" />
          ))}
        </div>
      ) : (
        items.map((idx) => (
          <Skeleton
            key={idx}
            className="h-24 w-full rounded-xl border border-[var(--border-hairline)]"
          />
        ))
      )}
      {showLabelText ? (
        <p className="text-xs text-muted-foreground">{label}…</p>
      ) : null}
    </div>
  );
}
