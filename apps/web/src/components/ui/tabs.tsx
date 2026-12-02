import { cn } from "cn";
import { Tabs as TabsPrimitive } from "radix-ui";
import * as React from "react";

type TabsVariant = "segmented" | "underline";

type TabsValueContextType = {
  value?: string | undefined;
  onValueChange?: ((value: string) => void) | undefined;
};

const TabsVariantContext = React.createContext<TabsVariant>("segmented");
const TabsValueContext = React.createContext<TabsValueContextType>({});

function Tabs({
  value,
  defaultValue,
  onValueChange,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Root>) {
  const [internalValue, setInternalValue] = React.useState<string | undefined>(value ?? defaultValue);
  const activeValue = value !== undefined ? value : internalValue;

  const handleValueChange = React.useCallback(
    (next: string) => {
      if (value === undefined) {
        setInternalValue(next);
      }
      onValueChange?.(next);
    },
    [value, onValueChange],
  );

  return (
    <TabsValueContext value={{ value: activeValue, onValueChange: handleValueChange }}>
      <TabsPrimitive.Root
        {...(activeValue !== undefined ? { value: activeValue } : {})}
        onValueChange={handleValueChange}
        {...props}
      />
    </TabsValueContext>
  );
}

function TabsList({
  className,
  variant = "segmented",
  ...props
}: React.ComponentProps<typeof TabsPrimitive.List> & {
  variant?: TabsVariant | undefined;
}) {
  return (
    <TabsVariantContext value={variant}>
      <TabsPrimitive.List
        data-slot="tabs-list"
        data-variant={variant}
        className={cn(
          variant === "segmented"
            ? "inline-flex min-h-9 max-md:min-h-11 pointer-coarse:min-h-11 flex-wrap items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-muted p-1 text-muted-foreground"
            : "flex flex-wrap items-center gap-x-5 border-b border-border text-muted-foreground",
          className,
        )}
        {...props}
      />
    </TabsVariantContext>
  );
}

function TabsTrigger({
  className,
  value,
  disabled,
  onClick,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  const variant = React.useContext(TabsVariantContext);
  const tabsCtx = React.useContext(TabsValueContext);
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      value={value}
      disabled={disabled}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented && !disabled && tabsCtx.value !== value) {
          tabsCtx.onValueChange?.(value);
        }
      }}
      className={cn(
        "inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap text-sm font-medium outline-none select-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0",
        variant === "segmented"
          ? "min-h-7 max-md:min-h-9 pointer-coarse:min-h-9 rounded-md px-3 py-1 data-[state=active]:bg-[var(--nav-active-bg)] data-[state=active]:font-semibold data-[state=active]:text-foreground data-[state=active]:shadow-[var(--nav-active-shadow)] hover:text-foreground"
          : "-mb-px min-h-10 pointer-coarse:min-h-11 border-b-2 border-transparent px-1 py-2 data-[state=active]:border-primary data-[state=active]:font-semibold data-[state=active]:text-foreground hover:text-foreground",
        className,
      )}
      {...props}
    />
  );
}

function TabsContent({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn("mt-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/40", className)}
      {...props}
    />
  );
}

export { Tabs, TabsContent, TabsList, TabsTrigger };
