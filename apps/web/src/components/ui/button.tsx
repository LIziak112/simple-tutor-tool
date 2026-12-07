import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import { Loader2 } from "lucide-react";
import { Slot } from "radix-ui";
import * as React from "react";

const buttonVariants = cva(
  "group/button relative inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:pointer-events-none disabled:border-[var(--border-hairline)] disabled:bg-muted disabled:text-muted-foreground disabled:opacity-75 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/25 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground shadow-2xs hover:opacity-92",
        outline:
          "border-[var(--border-control)] bg-card text-foreground shadow-2xs hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] aria-expanded:bg-muted aria-expanded:text-foreground",
        secondary:
          "border-[var(--border-hairline)] bg-secondary text-secondary-foreground hover:bg-accent aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-[var(--surface-hover)] hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground",
        destructive:
          "border-[var(--status-danger-fg)]/25 bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)] hover:opacity-90 focus-visible:border-destructive/50 focus-visible:ring-destructive/25",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-9 max-md:min-h-11 pointer-coarse:min-h-11 gap-1.5 px-3.5 has-data-[icon=inline-end]:pr-3 has-data-[icon=inline-start]:pl-3",
        xs: "h-7 max-md:min-h-11 pointer-coarse:min-h-11 gap-1 rounded-md px-2 text-xs [&_svg:not([class*='size-'])]:size-3.5",
        sm: "h-8 max-md:min-h-11 pointer-coarse:min-h-11 gap-1.5 rounded-lg px-2.5 text-xs [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-10 max-md:min-h-11 pointer-coarse:min-h-11 gap-2 px-4 text-sm",
        icon: "size-9 max-md:size-11 pointer-coarse:size-11",
        "icon-xs":
          "size-7 max-md:size-11 pointer-coarse:size-11 rounded-md [&_svg:not([class*='size-'])]:size-3.5",
        "icon-sm": "size-8 max-md:size-11 pointer-coarse:size-11 rounded-lg",
        "icon-lg": "size-10 max-md:size-11 pointer-coarse:size-11",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  busy = false,
  children,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean | undefined;
    busy?: boolean | undefined;
  }) {
  const Comp = asChild ? Slot.Root : "button";
  const content = (value: React.ReactNode) => (
    <>
      <span
        data-slot="button-content"
        className={cn(
          "inline-flex min-w-0 flex-1 items-center",
          busy && "opacity-0",
        )}
        style={{
          justifyContent: "inherit",
          gap: "inherit",
        }}
      >
        {value}
      </span>
      {busy ? (
        <Loader2
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 motion-safe:animate-spin"
        />
      ) : null}
    </>
  );

  const renderedChildren =
    asChild && React.isValidElement<{ children?: React.ReactNode }>(children)
      ? React.cloneElement(
          children,
          undefined,
          content(children.props.children),
        )
      : content(children);

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      aria-busy={busy || undefined}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    >
      {renderedChildren}
    </Comp>
  );
}

export { Button, buttonVariants };
