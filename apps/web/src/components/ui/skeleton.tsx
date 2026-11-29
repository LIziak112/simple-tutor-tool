import { cn } from "cn";
import type * as React from "react";

function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  const hasAccessibleIdentity = Boolean(
    props.role || props["aria-label"] || props["aria-labelledby"],
  );
  return (
    <div
      data-slot="skeleton"
      aria-hidden={hasAccessibleIdentity ? undefined : "true"}
      className={cn(
        "animate-pulse rounded-lg bg-muted/70 motion-reduce:animate-none",
        className,
      )}
      {...props}
    />
  );
}

export { Skeleton };
