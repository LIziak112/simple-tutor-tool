import { BookOpen, GraduationCap, Moon, Sun } from "lucide-react";
import { createContext, type ReactNode, useContext, useEffect } from "react";
import { Link, Outlet, useLocation, useSearchParams } from "react-router";
import {
  type PortalId,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
import { useTheme } from "@/features/theme/ThemeProvider";
import type { ThemeId } from "@/features/theme/theme-registry";
import { BRAND_NAME, BRAND_TAGLINE } from "@/lib/brand";
import { safeReturnTo } from "@/portals/registry";
import { loginPathWithReturnTo } from "./return-navigation";

const THEME_ICONS: Record<ThemeId, typeof Sun> = {
  light: Sun,
  paper: BookOpen,
  dark: Moon,
};

/** 底部切换栏固定四槽顺序，与 PORTALS 注册表一一对应，不剔除当前端。 */
export const LOGIN_PORTAL_ORDER: readonly PortalId[] = [
  "student",
  "teacher",
  "personal",
  "admin",
] as const;

const LoginShellMountedContext = createContext(false);

/** 依据当前路由路径、合法 returnTo 查询参数与显式兜底推导唯一激活门户。 */
export function resolveLoginShellPortal(
  pathname: string,
  returnTo: string | null,
  fallbackPortal: PortalId = "student",
): PortalId {
  if (pathname === "/p" || pathname.startsWith("/p/")) return "personal";
  if (pathname === "/a" || pathname.startsWith("/a/")) return "admin";
  if (pathname === "/t/login" && safeReturnTo(returnTo, "admin", "") !== "") {
    return "admin";
  }
  if (pathname === "/t" || pathname.startsWith("/t/")) return "teacher";
  if (pathname === "/s" || pathname.startsWith("/s/")) return "student";
  return fallbackPortal;
}

/** 计算底部四槽分段链接的目标 returnTo：切离管理端时自动剥离 /a/* 防黏着锁死。 */
export function resolvePortalSwitchReturnTo(
  targetPortal: PortalId,
  currentReturnTo: string | null,
): string | null {
  const adminReturnTo = safeReturnTo(currentReturnTo, "admin", "");
  if (targetPortal === "admin") {
    return adminReturnTo !== "" ? adminReturnTo : "/a";
  }
  return adminReturnTo !== "" ? null : currentReturnTo;
}

function LoginShellFrame({
  fallbackPortal,
  children,
}: {
  fallbackPortal: PortalId;
  children: ReactNode;
}) {
  const PORTALS = usePortalRoutes().all;
  const location = useLocation();
  const [params] = useSearchParams();
  const { themeId, themes, setTheme } = useTheme();
  const currentReturnTo = params.get("returnTo");
  const activePortal = resolveLoginShellPortal(
    location.pathname,
    currentReturnTo,
    fallbackPortal,
  );

  useEffect(() => {
    if (activePortal !== "student") return;
    const root = document.documentElement;
    root.classList.add("student-theme");
    return () => {
      root.classList.remove("student-theme");
    };
  }, [activePortal]);

  return (
    <main className="relative grid min-h-dvh w-full grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0.75rem,1fr)_auto_minmax(0.75rem,1.15fr)] justify-items-center bg-background px-4 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] text-foreground sm:px-6">
      <div aria-hidden="true" />

      <div className="flex w-full max-w-[420px] flex-col items-center gap-[clamp(0.75rem,2dvh,1.375rem)]">
        <div className="flex w-full items-center justify-between gap-2.5">
          <header className="min-w-0">
            <Link
              to="/"
              aria-label="返回首页"
              className="inline-flex min-h-11 items-center gap-2.5 rounded-xl px-1.5 text-lg font-semibold tracking-tight outline-offset-2 transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-primary"
            >
              <span
                aria-hidden
                className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-2xs"
              >
                <GraduationCap className="size-4" />
              </span>
              <span>{BRAND_NAME}</span>
            </Link>
            <p
              lang="en"
              className="hidden pl-1.5 text-[11px] text-muted-foreground sm:block"
            >
              {BRAND_TAGLINE}
            </p>
          </header>

          <div
            role="group"
            aria-label="界面皮肤"
            className="inline-flex shrink-0 flex-nowrap items-center gap-0.5 whitespace-nowrap rounded-xl border border-[var(--border-hairline)] bg-card p-0.5 shadow-2xs"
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
                  onClick={() => setTheme(spec.id)}
                  className={`inline-flex h-7 shrink-0 flex-nowrap max-md:min-h-10 pointer-coarse:min-h-10 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1.5 text-[11px] font-medium transition-colors ${
                    active
                      ? "bg-accent text-accent-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Icon aria-hidden className="size-3 shrink-0" />
                  <span>{spec.shortLabel}</span>
                </button>
              );
            })}
          </div>
        </div>

        <LoginShellMountedContext value={true}>
          <div className="flex w-full flex-col items-center">{children}</div>
        </LoginShellMountedContext>

        <nav
          aria-label="切换登录端口"
          className="flex w-full items-center gap-0.5 rounded-xl border border-[var(--border-hairline)] bg-card p-1 text-xs text-muted-foreground shadow-2xs"
        >
          {LOGIN_PORTAL_ORDER.map((id) => {
            const active = id === activePortal;
            return (
              <Link
                key={id}
                to={loginPathWithReturnTo(
                  PORTALS[id].loginPath,
                  resolvePortalSwitchReturnTo(id, currentReturnTo),
                )}
                aria-current={active ? "page" : undefined}
                className={`inline-flex h-8 min-w-11 flex-1 max-md:min-h-11 pointer-coarse:min-h-11 items-center justify-center rounded-lg px-1.5 font-medium whitespace-nowrap transition-colors sm:px-2.5 ${
                  active
                    ? "bg-accent text-accent-foreground shadow-2xs"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                }`}
              >
                {PORTALS[id].label}
              </Link>
            );
          })}
        </nav>
      </div>

      <div aria-hidden="true" />
    </main>
  );
}

/** 七个认证页面共用导航壳；外层已挂载 LoginShellLayout 时自动幂等透传子节点。 */
export function LoginShell({
  portal = "student",
  children,
}: {
  portal?: PortalId;
  children: ReactNode;
}) {
  const outerMounted = useContext(LoginShellMountedContext);
  if (outerMounted) {
    return <>{children}</>;
  }
  return <LoginShellFrame fallbackPortal={portal}>{children}</LoginShellFrame>;
}

/** 顶层认证路由共享持久布局：切端时顶栏与底栏 DOM 常驻不卸载。 */
export function LoginShellLayout() {
  return (
    <LoginShellFrame fallbackPortal="student">
      <Outlet />
    </LoginShellFrame>
  );
}
