import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import type * as React from "react";

const badgeVariants = cva(
  "inline-flex shrink-0 items-center gap-1 font-medium whitespace-nowrap transition-colors [&_svg]:size-3 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        neutral: "bg-muted text-muted-foreground",
        primary: "bg-primary/10 text-primary",
        success: "bg-[var(--status-success-bg)] text-[var(--status-success-fg)]",
        warning: "bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]",
        danger: "bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]",
        info: "bg-[var(--status-info-bg)] text-[var(--status-info-fg)]",
        outline: "border border-[var(--border-control)] bg-transparent text-muted-foreground",
      },
      shape: {
        pill: "rounded-full px-2.5 py-0.5 text-xs",
        tag: "rounded-md px-1.5 py-0.5 text-[11px]",
      },
    },
    defaultVariants: {
      variant: "neutral",
      shape: "pill",
    },
  },
);

export interface BadgeProps
  extends React.ComponentProps<"span">,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, shape, ...props }: BadgeProps) {
  return (
    <span
      data-slot="badge"
      className={cn(badgeVariants({ variant, shape }), className)}
      {...props}
    />
  );
}

export { Badge, badgeVariants };
