import { cn } from "cn";
import { Tooltip as TooltipPrimitive } from "radix-ui";
import type * as React from "react";

function TooltipProvider({
  delayDuration = 260,
  skipDelayDuration = 450,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      skipDelayDuration={skipDelayDuration}
      {...props}
    />
  );
}

const Tooltip = TooltipPrimitive.Root;
const TooltipTrigger = TooltipPrimitive.Trigger;

function TooltipContent({
  className,
  sideOffset = 6,
  shortcut,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content> & {
  shortcut?: string | undefined;
}) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        collisionPadding={8}
        className={cn(
          "z-[60] inline-flex items-center gap-2 rounded-lg border border-[var(--inverse-float-border)] bg-[var(--inverse-float)] px-2.5 py-1.5 text-xs font-medium text-[var(--inverse-float-fg)] shadow-[var(--overlay-shadow)]",
          className,
        )}
        {...props}
      >
        <span>{children}</span>
        {shortcut ? (
          <kbd className="rounded bg-white/14 px-1.5 py-0.5 font-mono text-[10px] text-[var(--inverse-float-muted)]">
            {shortcut}
          </kbd>
        ) : null}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
}

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger };
