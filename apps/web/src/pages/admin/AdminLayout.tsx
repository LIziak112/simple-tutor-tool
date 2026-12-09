import { ArrowLeft, ShieldCheck } from "lucide-react";
import { useEffect } from "react";
import { Link, Navigate, Outlet } from "react-router";
import { UnifiedAppShell } from "@/components/shell/UnifiedAppShell";
import { PortalGuard } from "@/features/auth/PortalGuard";
import { useTeacherMe } from "@/features/auth/teacher-auth";
import { BRAND_NAME } from "@/lib/brand";

export function AdminLayout() {
  useEffect(() => {
    document.documentElement.classList.add("teacher-theme");
    return () => document.documentElement.classList.remove("teacher-theme");
  }, []);
  const meQuery = useTeacherMe();

  return (
    <PortalGuard portal="admin" query={meQuery}>
      {(me) =>
        me.isAdmin ? (
          <UnifiedAppShell
            portal="admin"
            view="management"
            accountKind="class"
            navAriaLabel="管理端导航"
            mainId="admin-content"
            skipLinkLabel="跳到主要内容"
            rootClassName="teacher-theme"
            brandHref="/a"
            brandSubtitle="系统管理工作台"
            drawerTitle={`${BRAND_NAME} 系统管理`}
            breadcrumbPrefix="系统管理"
            fallbackPageTitle="管理工作台"
            navFooterRenderer={({ collapsed, onNavigate }) => (
              <div className="mt-2 border-t border-[var(--border-hairline)] pt-2">
                <Link
                  to="/t"
                  {...(onNavigate ? { onClick: onNavigate } : {})}
                  aria-label="返回教师端"
                  className={
                    collapsed
                      ? "flex min-h-9 max-md:min-h-11 pointer-coarse:min-h-11 items-center justify-center rounded-lg py-2 text-sm font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground"
                      : "flex min-h-9 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground"
                  }
                >
                  <ArrowLeft aria-hidden className="size-4 shrink-0" />
                  {!collapsed ? <span>返回教师端</span> : null}
                </Link>
              </div>
            )}
            drawerFooterRenderer={(onClose) => (
              <Link
                to="/t/settings?section=account"
                onClick={onClose}
                className="mx-3 mt-2 flex min-h-10 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm text-sidebar-foreground transition-colors hover:bg-sidebar-accent"
              >
                <ShieldCheck
                  aria-hidden
                  className="size-4 shrink-0 text-primary"
                />
                <span className="min-w-0 break-all">
                  {me.loginName} · 管理员账号
                </span>
              </Link>
            )}
            sidebarIdentitySlot={({ collapsed }) => (
              <Link
                to="/t/settings?section=account"
                aria-label="查看管理员账号"
                title={`${me.loginName} · 管理员账号`}
                className={`flex min-h-9 min-w-0 max-w-full items-center rounded-lg py-1 text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent ${
                  collapsed ? "justify-center px-1.5" : "gap-1.5 px-1"
                }`}
              >
                <span
                  className={`flex shrink-0 items-center justify-center rounded-md border border-primary/20 bg-primary/10 text-primary ${
                    collapsed ? "size-7" : "size-5"
                  }`}
                >
                  <ShieldCheck
                    aria-hidden
                    className={collapsed ? "size-3.5" : "size-3"}
                  />
                </span>
                <span className={collapsed ? "sr-only" : "min-w-0 truncate"}>
                  <span
                    data-testid="admin-login-name"
                    className="block truncate text-[13px] font-medium text-foreground"
                  >
                    {me.loginName}
                  </span>
                  <span className="block truncate text-[11px] text-muted-foreground">
                    管理员账号
                  </span>
                </span>
              </Link>
            )}
            topbarActionsSlot={
              <Link
                to="/"
                className="flex min-h-9 max-md:min-h-10 pointer-coarse:min-h-10 items-center rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                切换身份
              </Link>
            }
          >
            <Outlet />
          </UnifiedAppShell>
        ) : (
          <Navigate to="/t" replace />
        )
      }
    </PortalGuard>
  );
}

export default AdminLayout;
