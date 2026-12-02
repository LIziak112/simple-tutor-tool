import { cn } from "cn";
import type { ElementType, HTMLAttributes, ReactNode } from "react";

export type PageWidthPreset = "standard" | "reading" | "wide" | "full";

export interface PageShellContainerProps
  extends Omit<HTMLAttributes<HTMLElement>, "children"> {
  readonly as?: "div" | "section" | "article" | "main" | undefined;
  readonly width?: PageWidthPreset | undefined;
  readonly size?: PageWidthPreset | undefined;
  readonly padded?: boolean | undefined;
  readonly hasBottomStickyBar?: boolean | undefined;
  readonly children: ReactNode;
}

/**
 * 全站统一页面网格容器（v11 等距 16/24/32px 水平呼吸轴线）：
 * - 与 `UnifiedAppShell` 顶栏及 `.teacher-page` 严格共享 `px-4 md:px-6 lg:px-8`，切页零水平跳动；
 * - 严禁挂载任何 `transform` / `filter` / `backdrop-filter` / `contain`，保护 `PaperPresentation` 全屏手写层。
 */
export function PageShellContainer({
  as = "div",
  width,
  size,
  padded = true,
  hasBottomStickyBar = false,
  className,
  children,
  ...props
}: PageShellContainerProps) {
  const Tag: ElementType = as;
  const resolvedWidth = size ?? width ?? "standard";
  if (resolvedWidth === "full") {
    return (
      <Tag className={cn("min-w-0 w-full", className)} {...props}>
        {children}
      </Tag>
    );
  }

  return (
    <Tag
      className={cn(
        "flex min-w-0 w-full flex-col gap-5",
        padded && "px-4 py-5 md:px-6 md:py-6 lg:px-8",
        resolvedWidth === "standard" && "max-w-[1280px]",
        resolvedWidth === "reading" && "max-w-[960px]",
        resolvedWidth === "wide" && "max-w-[1440px]",
        hasBottomStickyBar && "pb-24 md:pb-20",
        className,
      )}
      {...props}
    >
      {children}
    </Tag>
  );
}
