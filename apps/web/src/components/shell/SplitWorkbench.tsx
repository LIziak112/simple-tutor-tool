import { cn } from "cn";
import type { ReactNode } from "react";

/**
 * 宽屏双栏工作台容器（`1fr + 340px`）：
 * - 在 `>=1280px`（`xl:`）视口下并排呈现主工作流与右侧常驻摘要/辅助检查栏；
 * - 适配 `UnifiedAppShell` 独立滚动 `<main>` 容器，粘性顶距 `xl:top-6` 与页内顶距严丝合缝；
 * - 严禁引入 `transform` / `filter` / `contain`，在窄屏与平板下自然退化为上下流式布局。
 */
export function SplitWorkbench({
  aside,
  asideAriaLabel = "工作台辅助摘要",
  children,
  className,
}: {
  readonly aside?: ReactNode | undefined;
  readonly asideAriaLabel?: string | undefined;
  readonly children: ReactNode;
  readonly className?: string | undefined;
}) {
  if (!aside) {
    return <div className={cn("min-w-0", className)}>{children}</div>;
  }

  return (
    <div
      className={cn(
        "grid min-w-0 grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_340px]",
        className,
      )}
    >
      <div className="min-w-0">{children}</div>
      <aside
        aria-label={asideAriaLabel}
        className="min-w-0 space-y-4 xl:sticky xl:top-6"
      >
        {aside}
      </aside>
    </div>
  );
}
