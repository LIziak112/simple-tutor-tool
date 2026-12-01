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
              <Link
                to="/t"
                {...(onNavigate ? { onClick: onNavigate } : {})}
                aria-label="返回教师端"
                className={
                  collapsed
                    ? "mt-2 flex min-h-10 items-center justify-center rounded-lg border-t border-sidebar-border py-2 text-sm font-medium text-sidebar-foreground hover:bg-sidebar-accent hover:text-foreground"
                    : "mt-2 flex min-h-10 items-center gap-2.5 rounded-lg border-t border-sidebar-border px-2.5 py-2 text-sm font-medium text-sidebar-foreground hover:bg-sidebar-accent hover:text-foreground"
                }
              >
                <ArrowLeft aria-hidden className="size-[18px] shrink-0" />
                {!collapsed ? <span>返回教师端</span> : null}
              </Link>
            )}
            drawerFooterRenderer={(onClose) => (
              <Link
                to="/t/settings?section=account"
                onClick={onClose}
                className="mx-3 mt-2 flex min-h-10 items-center gap-2.5 rounded-lg px-2.5 text-sm text-sidebar-foreground hover:bg-sidebar-accent"
              >
                <ShieldCheck aria-hidden className="size-4 shrink-0" />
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
                className={`flex min-h-10 items-center rounded-lg py-1.5 text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent ${
                  collapsed ? "justify-center px-1.5" : "gap-2.5 px-2"
                }`}
              >
                <ShieldCheck aria-hidden className="size-4 shrink-0" />
                <span className={collapsed ? "sr-only" : "min-w-0 truncate"}>
                  <span
                    data-testid="admin-login-name"
                    className="block truncate font-medium text-foreground"
                  >
                    {me.loginName}
                  </span>
                  <span className="block truncate text-[11px]">管理员账号</span>
                </span>
              </Link>
            )}
            topbarActionsSlot={
              <Link
                to="/"
                className="flex min-h-9 pointer-coarse:min-h-10 items-center rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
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
