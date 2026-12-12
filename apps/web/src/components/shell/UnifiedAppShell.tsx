import type { AccountKind } from "@tutor/contract";
import { cn } from "cn";
import { GraduationCap, Menu } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { CommandPaletteDialog } from "@/features/command-palette/CommandPaletteDialog";
import { ShortcutsCheatSheetDialog } from "@/features/command-palette/ShortcutsCheatSheetDialog";
import {
  ChordSequenceHud,
  useGlobalShellShortcuts,
} from "@/features/command-palette/useGlobalShellShortcuts";
import type { PortalView } from "@/features/runtime/portal-runtime";
import { BRAND_NAME } from "@/lib/brand";
import {
  useMobileViewport,
  useTabletViewport,
} from "@/lib/use-desktop-viewport";
import {
  buildPortalNavGroups,
  isPortalNavItemActive,
  type ResolvedNavItem,
  resolveBottomTabs,
  resolvePortalBreadcrumb,
} from "@/portals/nav-config";
import type { PortalId } from "@/portals/registry";
import {
  AppShellSidebar,
  type AppShellUtilitySlotContext,
  SidebarNavList,
} from "./AppShellSidebar";

export type { AppShellUtilitySlotContext } from "./AppShellSidebar";

const SIDEBAR_STORAGE_KEY = "ownclass.sidebar.collapsed.v1";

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
  readonly sidebarUtilitySlot?:
    | ((opts: AppShellUtilitySlotContext) => ReactNode)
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
  sidebarUtilitySlot,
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
        // 忽略受限存储环境错误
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
        <AppShellSidebar
          collapsed={collapsed}
          brandHref={brandHref}
          brandSubtitle={brandSubtitle}
          navAriaLabel={navAriaLabel}
          groups={groups}
          pathname={pathname}
          navFooterRenderer={navFooterRenderer}
          sidebarUtilitySlot={sidebarUtilitySlot}
          sidebarIdentitySlot={sidebarIdentitySlot}
          onToggleSidebar={toggleSidebar}
          onOpenCommandPalette={() => setCmdkOpen(true)}
          onOpenShortcuts={() => setShortcutsOpen(true)}
        />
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
                      className="min-h-10 min-w-10 pointer-coarse:min-h-11 pointer-coarse:min-w-11 md:hidden"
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
                      {sidebarUtilitySlot ? (
                        <div className="flex shrink-0 flex-col gap-0.5 border-t border-[var(--border-hairline)] px-3 pt-2 empty:hidden">
                          {sidebarUtilitySlot({
                            collapsed: false,
                            onNavigate: () => setDrawerOpen(false),
                          })}
                        </div>
                      ) : null}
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
                      <span
                        aria-hidden
                        className="px-1.5 text-muted-foreground/60"
                      >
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
              const badgeCount = tab.badgeCount ?? 0;
              const Icon = tab.icon;
              return (
                <Link
                  key={tab.id}
                  to={tab.to}
                  aria-label={tab.shortLabel}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "relative flex min-h-11 flex-col items-center justify-center gap-0.5 text-[11px] font-medium whitespace-nowrap transition-colors",
                    active
                      ? "font-semibold text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span className="relative inline-flex">
                    <Icon aria-hidden className="size-5 shrink-0" />
                    {badgeCount > 0 ? (
                      <span
                        aria-hidden
                        className="absolute -top-1.5 -right-2.5 inline-flex min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] leading-4 font-semibold text-primary-foreground tabular-nums"
                      >
                        {badgeCount}
                      </span>
                    ) : null}
                  </span>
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
