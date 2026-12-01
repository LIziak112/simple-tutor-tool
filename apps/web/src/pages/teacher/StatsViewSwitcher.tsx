import { cn } from "cn";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";

/**
 * 「作答记录 / 统计」次级分段切换（v11 分段胶囊样式，保留无障碍语义与触屏命中高度）。
 */
export function StatsViewSwitcher({
  active,
}: {
  active: "attempts" | "stats";
}) {
  const routes = usePortalRoutes();
  const pillBase =
    "h-8 max-md:min-h-11 pointer-coarse:min-h-11 rounded-md px-3 text-xs font-medium";

  return (
    <fieldset className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)] p-0.5">
      <legend className="sr-only">数据视图</legend>
      {active === "attempts" ? (
        <Button
          variant="secondary"
          className={cn(pillBase, "bg-card text-foreground shadow-2xs")}
          aria-pressed={true}
        >
          作答记录
        </Button>
      ) : (
        <Button
          variant="ghost"
          className={cn(pillBase, "text-muted-foreground hover:text-foreground")}
          aria-pressed={false}
          asChild
        >
          <Link to={routes.management("data")}>作答记录</Link>
        </Button>
      )}
      {active === "stats" ? (
        <Button
          variant="secondary"
          className={cn(pillBase, "bg-card text-foreground shadow-2xs")}
          aria-pressed={true}
        >
          统计
        </Button>
      ) : (
        <Button
          variant="ghost"
          className={cn(pillBase, "text-muted-foreground hover:text-foreground")}
          aria-pressed={false}
          asChild
        >
          <Link to={routes.management("insights")}>统计</Link>
        </Button>
      )}
    </fieldset>
  );
}
