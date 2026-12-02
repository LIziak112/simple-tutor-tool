import { cn } from "cn";
import type * as React from "react";

/**
 * 标准输入框：桌面端 h-9 紧凑干练，触屏/窄屏自动升至 min-h-11 + text-base 防 iOS 聚焦放大；
 * 采用 v11 `>=3.06:1` 实测控件描边 `--border-control`。
 */
function Input({
  className,
  type,
  density = "default",
  ...props
}: React.ComponentProps<"input"> & {
  density?: "default" | "comfortable" | undefined;
}) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "flex w-full min-w-0 rounded-lg border border-[var(--border-control)] bg-card px-3 py-1 text-sm text-foreground shadow-2xs transition-colors outline-none select-none pointer-coarse:text-base",
        density === "comfortable"
          ? "h-11 text-base"
          : "h-9 max-md:min-h-11 pointer-coarse:min-h-11",
        "placeholder:text-muted-foreground hover:border-[var(--border-strong)]",
        "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25",
        "disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-70",
        "aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20",
        className,
      )}
      {...props}
    />
  );
}

export { Input };
