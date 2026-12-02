import { cn } from "cn";
import { X } from "lucide-react";
import { Dialog as SheetPrimitive } from "radix-ui";
import type * as React from "react";

const Sheet = SheetPrimitive.Root;
const SheetTrigger = SheetPrimitive.Trigger;
const SheetClose = SheetPrimitive.Close;
const SheetPortal = SheetPrimitive.Portal;

const SheetOverlay = ({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Overlay>) => (
  <SheetPrimitive.Overlay
    data-slot="sheet-overlay"
    className={cn("fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px]", className)}
    {...props}
  />
);

const SheetContent = ({
  className,
  children,
  side = "right",
  closeLabel = "关闭抽屉",
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Content> & {
  side?: "right" | "left" | "bottom" | undefined;
  closeLabel?: string | undefined;
}) => (
  <SheetPortal>
    <SheetOverlay />
    <SheetPrimitive.Content
      data-slot="sheet-content"
      data-side={side}
      className={cn(
        "fixed z-50 flex flex-col overscroll-contain bg-card text-card-foreground shadow-[var(--overlay-shadow)]",
        side === "bottom"
          ? "inset-x-0 bottom-0 max-h-[86dvh] w-full rounded-t-2xl border-t border-[var(--border-subtle)] pb-[env(safe-area-inset-bottom)]"
          : "inset-y-0 h-full w-full sm:max-w-[min(80vw,56rem)]",
        side === "right" && "right-0 border-l border-[var(--border-subtle)]",
        side === "left" && "left-0 border-r border-[var(--border-subtle)]",
        className,
      )}
      {...props}
    >
      {children}
      <SheetPrimitive.Close
        data-slot="sheet-close"
        aria-label={closeLabel}
        className="absolute top-3 right-3 flex size-9 pointer-coarse:size-11 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <X aria-hidden className="size-4" />
      </SheetPrimitive.Close>
    </SheetPrimitive.Content>
  </SheetPortal>
);

const SheetHeader = ({ className, ...props }: React.ComponentProps<"div">) => (
  <div
    data-slot="sheet-header"
    className={cn(
      "flex flex-col gap-1 border-b border-border p-4 pr-14",
      className,
    )}
    {...props}
  />
);

const SheetTitle = ({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Title>) => (
  <SheetPrimitive.Title
    data-slot="sheet-title"
    className={cn("text-base font-semibold tracking-[-0.005em]", className)}
    {...props}
  />
);

const SheetDescription = ({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Description>) => (
  <SheetPrimitive.Description
    data-slot="sheet-description"
    className={cn("text-sm text-muted-foreground", className)}
    {...props}
  />
);

export {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetPortal,
  SheetTitle,
  SheetTrigger,
};
