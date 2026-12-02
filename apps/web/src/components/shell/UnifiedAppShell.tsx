import type { AccountKind } from "@tutor/contract";
import { cn } from "cn";
import {
  BookOpen,
  GraduationCap,
  Keyboard,
  Menu,
  Moon,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Sun,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { CommandPaletteDialog } from "@/features/command-palette/CommandPaletteDialog";
import { ShortcutsCheatSheetDialog } from "@/features/command-palette/ShortcutsCheatSheetDialog";
import {
  ChordSequenceHud,
  useGlobalShellShortcuts,
} from "@/features/command-palette/useGlobalShellShortcuts";
import type { PortalView } from "@/features/runtime/portal-runtime";
import { useTheme } from "@/features/theme/ThemeProvider";
import type { ThemeId } from "@/features/theme/theme-registry";
import { BRAND_NAME } from "@/lib/brand";
import {
  buildPortalNavGroups,
  isPortalNavItemActive,
  type ResolvedNavGroup,
  type ResolvedNavItem,
  resolveBottomTabs,
  resolvePortalBreadcrumb,
} from "@/portals/nav-config";
import type { PortalId } from "@/portals/registry";

const SIDEBAR_STORAGE_KEY = "ownclass.sidebar.collapsed.v1";
const MOBILE_QUERY = "(max-width: 767px)";
const TABLET_RAIL_QUERY = "(min-width: 768px) and (max-width: 1279px)";

function subscribeMedia(query: string, onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function")
    return () => {};
  const media = window.matchMedia(query);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function subscribeMobile(onChange: () => void): () => void {
  return subscribeMedia(MOBILE_QUERY, onChange);
}
function getMobileSnapshot(): boolean {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
    ? window.matchMedia(MOBILE_QUERY).matches
    : false;
}
function subscribeTablet(onChange: () => void): () => void {
  return subscribeMedia(TABLET_RAIL_QUERY, onChange);
}
function getTabletSnapshot(): boolean {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
    ? window.matchMedia(TABLET_RAIL_QUERY).matches
    : false;
}
function getServerFalse(): boolean {
  return false;
}

function useMobileViewport(): boolean {
  return useSyncExternalStore(
    subscribeMobile,
    getMobileSnapshot,
    getServerFalse,
  );
}

function useTabletViewport(): boolean {
  return useSyncExternalStore(
    subscribeTablet,
    getTabletSnapshot,
    getServerFalse,
  );
}

const THEME_ICONS: Record<ThemeId, typeof Sun> = {
  light: Sun,
  paper: BookOpen,
  dark: Moon,
};

function SidebarNavList({
  navAriaLabel,
  groups,
  pathname,
  collapsed,
  navFooterRenderer,
  onItemSelect,
}: {
  readonly navAriaLabel: string;
  readonly groups: readonly ResolvedNavGroup[];
  readonly pathname: string;
  readonly collapsed: boolean;
  readonly navFooterRenderer?:
    | ((opts: { collapsed: boolean; onNavigate?: (() => void) | undefined }) => ReactNode)
    | undefined;
  readonly onItemSelect?: (() => void) | undefined;
}) {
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
                      "group relative flex min-h-9 pointer-coarse:min-h-10 items-center rounded-[9px] text-[13.5px] outline-offset-2 transition-colors focus-visible:outline-2 focus-visible:outline-ring",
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
                        active ? "text-foreground" : "text-muted-foreground group-hover:text-foreground",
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
                          <span className="rounded-full bg-primary/12 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-foreground">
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
          className="flex size-9 pointer-coarse:size-10 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Palette aria-hidden className="size-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent side={collapsed ? "right" : "top"} align="end" className="w-60 p-2.5">
        <p className="px-1.5 pb-1.5 text-[11px] font-medium text-muted-foreground">
          界面外观
        </p>
        <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1">
          {themes.map((spec) => {
            const Icon = THEME_ICONS[spec.id];
            const active = themeId === spec.id;
            return (
              <button
                key={spec.id}
                type="button"
                aria-pressed={active}
                onClick={() => setTheme(spec.id)}
                className={cn(
                  "flex min-h-8 pointer-coarse:min-h-10 items-center justify-center gap-1 rounded-md px-1.5 text-xs font-medium transition-colors",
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
          className="flex min-h-9 pointer-coarse:min-h-10 w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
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

export interface UnifiedAppShellProps {
  readonly portal: PortalId;
  readonly view: PortalView;
  readonly accountKind: AccountKind;
  readonly navAriaLabel: string;
  readonly mainId: string;
  readonly skipLinkLabel: string;
  readonly workspaceMode?: boolean | undefined;
  readonly rootClassName?: string | undefined;
  readonly mainClassName?: string | undefined;
  readonly brandHref: string;
  readonly brandSubtitle?: string | undefined;
  readonly drawerTitle?: string | undefined;
  readonly breadcrumbPrefix?: string | undefined;
  readonly fallbackPageTitle: string;
  readonly badges?: Readonly<Record<string, number | undefined>> | undefined;
  readonly navFooterRenderer?:
    | ((opts: { collapsed: boolean; onNavigate?: (() => void) | undefined }) => ReactNode)
    | undefined;
  readonly drawerFooterRenderer?:
    | ((onClose: () => void) => ReactNode)
    | undefined;
  readonly sidebarIdentitySlot?:
    | ReactNode
    | ((opts: { readonly collapsed: boolean }) => ReactNode)
    | undefined;
  readonly mobileIdentitySlot?: ReactNode | undefined;
  readonly topbarActionsSlot?: ReactNode | undefined;
  readonly mobileTopbarActionsSlot?: ReactNode | undefined;
  readonly topAlertSlot?: ReactNode | undefined;
  readonly onGuardedNavigate?: ((action: () => void) => void) | undefined;
  readonly onOpenMemo?: (() => void) | undefined;
  readonly children: ReactNode;
}

/**
 * 全站统一壳层底座（v11 Framed Inset Canvas + 双模滚动隔离）：
 * - 日常导航态（`!workspaceMode`）：在 `>=768px` 锁定 `md:h-dvh md:overflow-hidden`，左侧 `236px`（平板 `64px`）导航轨常驻，
 *   右侧内嵌圆角画布框（`rounded-[14px]` + `--frame-shadow`）内顶栏固定、`<main>` 独立纵向滚动（`[scrollbar-gutter:stable]`），根治整窗滚动拉长失真；
 * - 专注作答与讲义阅读态（`workspaceMode === true`）：隐藏导航轨与顶栏，退回纯净文档窗口滚动，100% 保护 `useReadingToolbar`、`lazy-mount-window` 与手写全屏坐标；
 * - 整条 `<main>` 祖先链严禁引入任何 `transform` / `filter` / `backdrop-filter` / `contain`。
 */
export function UnifiedAppShell({
  portal,
  view,
  accountKind,
  navAriaLabel,
  mainId,
  skipLinkLabel,
  workspaceMode = false,
  rootClassName,
  mainClassName,
  brandHref,
  brandSubtitle,
  drawerTitle,
  breadcrumbPrefix,
  fallbackPageTitle,
  badges,
  navFooterRenderer,
  drawerFooterRenderer,
  sidebarIdentitySlot,
  mobileIdentitySlot,
  topbarActionsSlot,
  mobileTopbarActionsSlot,
  topAlertSlot,
  onGuardedNavigate,
  onOpenMemo,
  children,
}: UnifiedAppShellProps) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const isMobile = useMobileViewport();
  const isTablet = useTabletViewport();

  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(() => {
    if (typeof window === "undefined") return null;
    try {
      const saved = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);
      return saved === "1" ? true : saved === "0" ? false : null;
    } catch {
      return null;
    }
  });
  const collapsed = userCollapsed ?? isTablet;

  const toggleSidebar = useCallback(() => {
    setUserCollapsed((prev) => {
      const next = !(prev ?? isTablet);
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  }, [isTablet]);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const previousPath = useRef(pathname);
  useEffect(() => {
    if (previousPath.current !== pathname) {
      previousPath.current = pathname;
      setDrawerOpen(false);
    }
  }, [pathname]);

  const guardedNavigate = useCallback(
    (to: string) => {
      const run = () => navigate(to);
      if (onGuardedNavigate) onGuardedNavigate(run);
      else run();
    },
    [navigate, onGuardedNavigate],
  );

  const groups = useMemo(
    () => buildPortalNavGroups(portal, view, accountKind, badges),
    [portal, view, accountKind, badges],
  );

  const bottomTabs: readonly ResolvedNavItem[] = useMemo(
    () => resolveBottomTabs(groups),
    [groups],
  );

  const currentGroup = groups.find((group) =>
    group.items.some((item) => isPortalNavItemActive(item, pathname)),
  );
  const currentItem = currentGroup?.items.find((item) =>
    isPortalNavItemActive(item, pathname),
  );

  const { chordPending, hintSummary } = useGlobalShellShortcuts({
    enabled: !workspaceMode,
    portal,
    view,
    accountKind,
    onNavigate: guardedNavigate,
    onToggleCommandPalette: () => setCmdkOpen((v) => !v),
    onOpenShortcuts: () => setShortcutsOpen(true),
    onOpenMemo,
    onToggleSidebar: toggleSidebar,
  });

  const resolvedBreadcrumb = resolvePortalBreadcrumb({
    pathname,
    breadcrumbPrefix,
    currentGroupLabel: currentGroup?.label,
    currentItemLabel: currentItem?.label,
    fallbackPageTitle,
  });
  const groupBreadcrumbText = resolvedBreadcrumb.group;

  return (
    <div
      className={cn(
        "flex min-h-dvh text-foreground",
        workspaceMode
          ? "bg-[var(--canvas-surface,var(--background))]"
          : "bg-[var(--shell-surface,var(--background))] md:h-dvh md:overflow-hidden",
        rootClassName,
      )}
    >
      <a
        href={`#${mainId}`}
        className="sr-only z-50 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-sm focus:not-sr-only focus:fixed focus:top-2 focus:left-3"
      >
        {skipLinkLabel}
      </a>

      {!workspaceMode ? (
        <aside
          data-collapsed={collapsed ? "true" : "false"}
          className={cn(
            "hidden h-dvh shrink-0 flex-col bg-sidebar md:flex",
            collapsed ? "w-16" : "w-[236px]",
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
              onClick={toggleSidebar}
              aria-label={collapsed ? "展开侧边栏" : "折叠侧边栏"}
              title={collapsed ? "展开侧边栏 ([)" : "折叠侧边栏 ([)"}
              className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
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
              onClick={() => setCmdkOpen(true)}
              aria-label="打开全局搜索与命令跳转"
              title="搜索或跳转 (⌘K)"
              className={cn(
                "flex min-h-8.5 w-full items-center rounded-lg border border-[var(--border-subtle)] bg-card/80 text-xs text-muted-foreground transition-colors hover:border-[var(--border-control)] hover:bg-card hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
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

          <div
            className={cn(
              "flex items-center border-t border-sidebar-border py-2.5",
              collapsed
                ? "flex-col justify-center gap-1.5 px-1.5"
                : "justify-between gap-1.5 px-3",
            )}
          >
            <div
              className={cn(
                "min-w-0",
                collapsed
                  ? "flex w-full justify-center overflow-hidden"
                  : "flex-1",
              )}
            >
              {typeof sidebarIdentitySlot === "function"
                ? sidebarIdentitySlot({ collapsed })
                : sidebarIdentitySlot}
            </div>
            <ThemeAndShortcutsPopover
              collapsed={collapsed}
              onOpenShortcuts={() => setShortcutsOpen(true)}
            />
          </div>
        </aside>
      ) : null}

      <div
        className={cn(
          "flex min-w-0 flex-1 flex-col",
          !workspaceMode && "md:min-h-0 md:p-2 md:pl-0",
        )}
      >
        <div
          data-slot="workspace-frame"
          className={cn(
            "flex min-w-0 flex-1 flex-col bg-[var(--canvas-surface,var(--background))]",
            !workspaceMode &&
              "md:min-h-0 md:overflow-hidden md:rounded-[14px] md:border md:border-[var(--border-hairline)] md:shadow-[var(--frame-shadow)]",
          )}
        >
          {!workspaceMode ? (
            <header className="z-10 flex h-13 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--canvas-surface,var(--background))] px-4 max-md:sticky max-md:top-0 md:h-12 md:px-6 lg:px-8">
              <div className="flex min-w-0 items-center gap-2.5">
                <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
                  <SheetTrigger asChild>
                    <Button
                      variant="outline"
                      size="icon"
                      className="md:hidden"
                      aria-label="打开导航"
                    >
                      <Menu aria-hidden className="size-4" />
                    </Button>
                  </SheetTrigger>
                  <SheetContent
                    side="left"
                    className={cn(
                      "flex w-[min(18.5rem,88vw)] max-w-full flex-col p-0 sm:max-w-76",
                      rootClassName,
                    )}
                  >
                    <SheetHeader className="border-b border-border px-4 py-3.5 text-left">
                      <SheetTitle className="flex items-center gap-2 text-base">
                        <span className="flex size-7 items-center justify-center rounded-lg bg-primary text-primary-foreground">
                          <GraduationCap aria-hidden className="size-4" />
                        </span>
                        <span>{drawerTitle ?? `${BRAND_NAME} 导航`}</span>
                      </SheetTitle>
                    </SheetHeader>
                    <div className="flex min-h-0 flex-1 flex-col py-2">
                      <SidebarNavList
                        navAriaLabel={`${navAriaLabel}抽屉`}
                        groups={groups}
                        pathname={pathname}
                        collapsed={false}
                        navFooterRenderer={navFooterRenderer}
                        onItemSelect={() => setDrawerOpen(false)}
                      />
                      {drawerFooterRenderer
                        ? drawerFooterRenderer(() => setDrawerOpen(false))
                        : null}
                    </div>
                  </SheetContent>
                </Sheet>

                {mobileIdentitySlot ? (
                  <div className="flex items-center md:hidden">
                    {mobileIdentitySlot}
                  </div>
                ) : null}

                <p className="min-w-0 truncate text-[13.5px]">
                  {groupBreadcrumbText ? (
                    <span className="hidden text-muted-foreground sm:inline">
                      {groupBreadcrumbText}
                      <span aria-hidden className="px-1.5 text-muted-foreground/60">
                        /
                      </span>
                    </span>
                  ) : null}
                  <span className="font-semibold text-foreground">
                    {resolvedBreadcrumb.label}
                  </span>
                </p>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {mobileTopbarActionsSlot ? (
                  <div className="flex items-center gap-1 md:hidden">
                    {mobileTopbarActionsSlot}
                  </div>
                ) : null}
                <div
                  className={cn(
                    "items-center gap-1.5",
                    mobileTopbarActionsSlot ? "hidden md:flex" : "flex",
                  )}
                >
                  {topbarActionsSlot}
                </div>
              </div>
            </header>
          ) : null}

          {topAlertSlot}

          <main
            id={mainId}
            tabIndex={-1}
            className={cn(
              "min-w-0 flex-1 outline-none",
              !workspaceMode &&
                "md:min-h-0 md:overflow-y-auto md:overflow-x-hidden md:overscroll-contain md:[scrollbar-gutter:stable]",
              !workspaceMode &&
                isMobile &&
                "pb-[calc(4rem+env(safe-area-inset-bottom))]",
              mainClassName,
            )}
          >
            {children}
          </main>
        </div>
      </div>

      {!workspaceMode && isMobile && bottomTabs.length > 0 ? (
        <nav
          aria-label="底部快捷导航"
          className="fixed inset-x-0 bottom-0 z-20 border-t border-[var(--border-hairline)] bg-card/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden"
        >
          <div
            className="grid h-14"
            style={{
              gridTemplateColumns: `repeat(${bottomTabs.length}, minmax(0, 1fr))`,
            }}
          >
            {bottomTabs.map((tab) => {
              const active = isPortalNavItemActive(tab, pathname);
              const Icon = tab.icon;
              return (
                <Link
                  key={tab.id}
                  to={tab.to}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex min-h-11 flex-col items-center justify-center gap-0.5 text-[11px] font-medium whitespace-nowrap transition-colors",
                    active
                      ? "font-semibold text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon aria-hidden className="size-5 shrink-0" />
                  <span>{tab.shortLabel}</span>
                </Link>
              );
            })}
          </div>
        </nav>
      ) : null}

      {!workspaceMode ? (
        <>
          <CommandPaletteDialog
            open={cmdkOpen}
            onOpenChange={setCmdkOpen}
            portal={portal}
            view={view}
            accountKind={accountKind}
            onNavigate={guardedNavigate}
            onToggleSidebar={toggleSidebar}
            onOpenShortcuts={() => setShortcutsOpen(true)}
            onOpenMemo={onOpenMemo}
          />
          <ShortcutsCheatSheetDialog
            open={shortcutsOpen}
            onOpenChange={setShortcutsOpen}
            portal={portal}
            view={view}
            accountKind={accountKind}
          />
          <ChordSequenceHud visible={chordPending} hintSummary={hintSummary} />
        </>
      ) : null}
    </div>
  );
}
