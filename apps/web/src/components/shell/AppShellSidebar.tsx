import { cn } from "cn";
import {
  BookOpen,
  GraduationCap,
  Keyboard,
  Moon,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Sun,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useTheme } from "@/features/theme/ThemeProvider";
import type { ThemeId } from "@/features/theme/theme-registry";
import { BRAND_NAME } from "@/lib/brand";
import {
  isPortalNavItemActive,
  type ResolvedNavGroup,
} from "@/portals/nav-config";

const THEME_ICONS: Record<ThemeId, typeof Sun> = {
  light: Sun,
  paper: BookOpen,
  dark: Moon,
};

export interface AppShellUtilitySlotContext {
  readonly collapsed: boolean;
  readonly onNavigate?: (() => void) | undefined;
}

export interface SidebarNavListProps {
  readonly navAriaLabel: string;
  readonly groups: readonly ResolvedNavGroup[];
  readonly pathname: string;
  readonly collapsed: boolean;
  readonly navFooterRenderer?:
    | ((opts: { collapsed: boolean; onNavigate?: (() => void) | undefined }) => ReactNode)
    | undefined;
  readonly onItemSelect?: (() => void) | undefined;
}

export function SidebarNavList({
  navAriaLabel,
  groups,
  pathname,
  collapsed,
  navFooterRenderer,
  onItemSelect,
}: SidebarNavListProps) {
  return (
    <TooltipProvider>
      <nav
        aria-label={navAriaLabel}
        className={cn(
          "flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto overscroll-contain py-1",
          collapsed ? "px-2" : "px-3",
        )}
      >
        {groups.map((group) => (
          <section key={group.label} aria-label={group.label}>
            {!collapsed ? (
              <p className="mb-1 px-2.5 text-[11px] font-medium text-muted-foreground">
                {group.label}
              </p>
            ) : null}
            <div className="flex flex-col gap-0.5">
              {group.items.map((item) => {
                const active = isPortalNavItemActive(item, pathname);
                const badgeCount = item.badgeCount ?? 0;
                const hasUnread = badgeCount > 0;
                const Icon = item.icon;
                const linkNode = (
                  <Link
                    key={item.id}
                    to={item.to}
                    aria-label={item.label}
                    aria-current={active ? "page" : undefined}
                    {...(onItemSelect ? { onClick: onItemSelect } : {})}
                    className={cn(
                      "group relative flex min-h-9 pointer-coarse:min-h-11 items-center rounded-[9px] text-[13.5px] outline-offset-2 transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                      collapsed
                        ? "justify-center px-0 py-2"
                        : "gap-2.5 px-2.5 py-1.5",
                      active
                        ? "bg-[var(--nav-active-bg)] font-semibold text-sidebar-accent-foreground shadow-[var(--nav-active-shadow)]"
                        : "font-medium text-sidebar-foreground hover:bg-sidebar-accent hover:text-foreground",
                    )}
                  >
                    <Icon
                      aria-hidden
                      className={cn(
                        "size-[17px] shrink-0",
                        active
                          ? "text-[var(--brand-text,var(--foreground))]"
                          : "text-muted-foreground group-hover:text-foreground",
                      )}
                    />
                    {collapsed ? (
                      hasUnread ? (
                        <span
                          aria-hidden
                          data-testid={`collapsed-dot-${item.id}`}
                          className="absolute top-1.5 right-1.5 size-2 rounded-full bg-destructive ring-2 ring-sidebar"
                        />
                      ) : null
                    ) : (
                      <>
                        <span className="min-w-0 flex-1 truncate">
                          {item.label}
                        </span>
                        {hasUnread ? (
                          <span
                            className={cn(
                              "rounded-full px-1.5 py-0.5 text-[11px] font-semibold tabular-nums",
                              active
                                ? "bg-[var(--brand-soft)] text-[var(--brand-text)]"
                                : "bg-primary/12 text-foreground",
                            )}
                          >
                            {badgeCount}
                          </span>
                        ) : null}
                      </>
                    )}
                  </Link>
                );

                if (!collapsed) return linkNode;
                return (
                  <Tooltip key={item.id}>
                    <TooltipTrigger asChild>{linkNode}</TooltipTrigger>
                    <TooltipContent
                      side="right"
                      {...(item.chordKey
                        ? { shortcut: `G ${item.chordKey.toUpperCase()}` }
                        : {})}
                    >
                      {item.label}
                      {hasUnread ? ` (${badgeCount})` : ""}
                    </TooltipContent>
                  </Tooltip>
                );
              })}
            </div>
          </section>
        ))}
        {navFooterRenderer
          ? navFooterRenderer({ collapsed, onNavigate: onItemSelect })
          : null}
      </nav>
    </TooltipProvider>
  );
}

function InlineThemeAndShortcutsControls({
  onOpenShortcuts,
}: {
  readonly onOpenShortcuts: () => void;
}) {
  const { themeId, themes, setTheme } = useTheme();
  return (
    <div className="flex shrink-0 items-center gap-0.5">
      <div
        role="group"
        aria-label="界面外观"
        className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)] p-0.5"
      >
        {themes.map((spec) => {
          const Icon = THEME_ICONS[spec.id];
          const active = themeId === spec.id;
          return (
            <button
              key={spec.id}
              type="button"
              aria-label={`切换到${spec.shortLabel}主题`}
              aria-pressed={active}
              title={`切换到${spec.shortLabel}主题`}
              onClick={() => setTheme(spec.id)}
              className={cn(
                "flex size-[22px] shrink-0 items-center justify-center rounded-[5px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "bg-[var(--nav-active-bg)] text-foreground shadow-[var(--nav-active-shadow)]"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon aria-hidden className="size-3 shrink-0" />
            </button>
          );
        })}
      </div>
      <button
        type="button"
        aria-label="外观主题与快捷键"
        title="键盘快捷键速查 (?)"
        onClick={onOpenShortcuts}
        className="flex size-[22px] shrink-0 items-center justify-center rounded-[5px] font-mono text-[11px] font-semibold text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        ?
      </button>
    </div>
  );
}

function ThemeAndShortcutsPopover({
  collapsed,
  onOpenShortcuts,
}: {
  readonly collapsed: boolean;
  readonly onOpenShortcuts: () => void;
}) {
  const { themeId, themes, setTheme } = useTheme();
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="外观主题与快捷键"
          title="切换主题或查看快捷键"
          className="flex size-9 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Palette aria-hidden className="size-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side={collapsed ? "right" : "top"}
        sideOffset={collapsed ? 22 : 6}
        align="end"
        className="w-60 p-2.5"
      >
        <p className="px-1.5 pb-1.5 text-[11px] font-medium text-muted-foreground">
          界面外观
        </p>
        <div className="grid grid-cols-3 gap-1 rounded-lg bg-[var(--surface-sunken)] p-1">
          {themes.map((spec) => {
            const Icon = THEME_ICONS[spec.id];
            const active = themeId === spec.id;
            return (
              <button
                key={spec.id}
                type="button"
                aria-label={`切换到${spec.shortLabel}主题`}
                aria-pressed={active}
                onClick={() => setTheme(spec.id)}
                className={cn(
                  "flex min-h-8 pointer-coarse:min-h-11 items-center justify-center gap-1 rounded-md px-1.5 text-xs font-medium transition-colors",
                  active
                    ? "bg-[var(--nav-active-bg)] text-foreground shadow-[var(--nav-active-shadow)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon aria-hidden className="size-3.5 shrink-0" />
                <span>{spec.shortLabel}</span>
              </button>
            );
          })}
        </div>
        <div className="my-2 h-px bg-border" />
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            onOpenShortcuts();
          }}
          className="flex min-h-9 pointer-coarse:min-h-11 w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
        >
          <span className="flex items-center gap-2">
            <Keyboard aria-hidden className="size-3.5 text-muted-foreground" />
            <span>键盘快捷键速查</span>
          </span>
          <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            ?
          </kbd>
        </button>
      </PopoverContent>
    </Popover>
  );
}

export interface AppShellSidebarProps {
  readonly collapsed: boolean;
  readonly brandHref: string;
  readonly brandSubtitle?: string | undefined;
  readonly navAriaLabel: string;
  readonly groups: readonly ResolvedNavGroup[];
  readonly pathname: string;
  readonly navFooterRenderer?:
    | ((opts: { collapsed: boolean; onNavigate?: (() => void) | undefined }) => ReactNode)
    | undefined;
  readonly sidebarUtilitySlot?:
    | ((opts: AppShellUtilitySlotContext) => ReactNode)
    | undefined;
  readonly sidebarIdentitySlot?:
    | ReactNode
    | ((opts: { readonly collapsed: boolean }) => ReactNode)
    | undefined;
  readonly onToggleSidebar: () => void;
  readonly onOpenCommandPalette: () => void;
  readonly onOpenShortcuts: () => void;
}

export function AppShellSidebar({
  collapsed,
  brandHref,
  brandSubtitle,
  navAriaLabel,
  groups,
  pathname,
  navFooterRenderer,
  sidebarUtilitySlot,
  sidebarIdentitySlot,
  onToggleSidebar,
  onOpenCommandPalette,
  onOpenShortcuts,
}: AppShellSidebarProps) {
  const utilityContent = sidebarUtilitySlot
    ? sidebarUtilitySlot({ collapsed })
    : null;
  const identityContent =
    typeof sidebarIdentitySlot === "function"
      ? sidebarIdentitySlot({ collapsed })
      : sidebarIdentitySlot;

  return (
    <aside
      data-collapsed={collapsed ? "true" : "false"}
      className={cn(
        "hidden h-dvh shrink-0 flex-col bg-sidebar md:flex",
        collapsed ? "w-16" : "w-[208px] xl:w-[236px]",
      )}
    >
      <div
        className={cn(
          "flex items-center pt-3.5 pb-2",
          collapsed
            ? "flex-col justify-center gap-1.5 px-2"
            : "justify-between px-3.5",
        )}
      >
        <Link
          to={brandHref}
          className="flex min-w-0 items-center gap-2.5 rounded-lg p-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex size-7 shrink-0 items-center justify-center rounded-[8px] bg-primary text-primary-foreground shadow-2xs">
            <GraduationCap aria-hidden className="size-4" />
          </span>
          {!collapsed ? (
            <span className="min-w-0">
              <span className="block truncate text-[15px] font-semibold leading-tight tracking-tight text-foreground">
                {BRAND_NAME}
              </span>
              {brandSubtitle ? (
                <span className="block truncate text-[11px] text-muted-foreground">
                  {brandSubtitle}
                </span>
              ) : null}
            </span>
          ) : null}
        </Link>
        <button
          type="button"
          onClick={onToggleSidebar}
          aria-label={collapsed ? "展开侧边栏" : "折叠侧边栏"}
          title={collapsed ? "展开侧边栏 ([)" : "折叠侧边栏 ([)"}
          className="flex size-8 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          {collapsed ? (
            <PanelLeftOpen aria-hidden className="size-4" />
          ) : (
            <PanelLeftClose aria-hidden className="size-4" />
          )}
        </button>
      </div>

      <div className={cn("pb-2.5", collapsed ? "px-2" : "px-3")}>
        <button
          type="button"
          onClick={onOpenCommandPalette}
          aria-label="打开全局搜索与命令跳转"
          title="搜索或跳转 (⌘K)"
          className={cn(
            "flex min-h-9 pointer-coarse:min-h-11 w-full items-center rounded-lg border border-[var(--border-subtle)] bg-card/80 text-xs text-muted-foreground transition-colors hover:border-[var(--border-control)] hover:bg-card hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
            collapsed ? "justify-center px-0" : "justify-between px-2.5",
          )}
        >
          <span className="flex items-center gap-2">
            <Search aria-hidden className="size-3.5 shrink-0" />
            {!collapsed ? <span>搜索或跳转…</span> : null}
          </span>
          {!collapsed ? (
            <kbd className="rounded border border-[var(--border-hairline)] bg-muted px-1.5 py-0.5 font-mono text-[10px]">
              ⌘K
            </kbd>
          ) : null}
        </button>
      </div>

      <SidebarNavList
        navAriaLabel={navAriaLabel}
        groups={groups}
        pathname={pathname}
        collapsed={collapsed}
        navFooterRenderer={navFooterRenderer}
      />

      {utilityContent ? (
        <div
          data-slot="sidebar-utility-stack"
          className={cn(
            "flex shrink-0 flex-col gap-0.5 pb-2 empty:hidden",
            collapsed ? "items-center px-2" : "px-3",
          )}
        >
          {utilityContent}
        </div>
      ) : null}

      <div
        className={cn(
          "flex items-center border-t border-sidebar-border py-2.5",
          collapsed
            ? "flex-col justify-center gap-1.5 px-1.5"
            : "justify-between gap-1 px-2.5",
        )}
      >
        {collapsed ? (
          <>
            <ThemeAndShortcutsPopover
              collapsed={collapsed}
              onOpenShortcuts={onOpenShortcuts}
            />
            <div className="flex w-full min-w-0 justify-center overflow-hidden">
              {identityContent}
            </div>
          </>
        ) : (
          <>
            <div className="min-w-0 flex-1 overflow-hidden">
              {identityContent}
            </div>
            <InlineThemeAndShortcutsControls
              onOpenShortcuts={onOpenShortcuts}
            />
          </>
        )}
      </div>
    </aside>
  );
}
