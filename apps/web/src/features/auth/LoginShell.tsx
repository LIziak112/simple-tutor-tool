import { BookOpen, GraduationCap, Moon, Sun } from "lucide-react";
import type { ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import {
  type PortalId,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
import { useTheme } from "@/features/theme/ThemeProvider";
import type { ThemeId } from "@/features/theme/theme-registry";
import { BRAND_NAME, BRAND_TAGLINE } from "@/lib/brand";
import { loginPathWithReturnTo } from "./return-navigation";

const THEME_ICONS: Record<ThemeId, typeof Sun> = {
  light: Sun,
  paper: BookOpen,
  dark: Moon,
};

/** 七个认证页面共用导航壳，等待、失败和关闭注册时也保留出口。 */
export function LoginShell({
  portal,
  children,
}: {
  portal: PortalId;
  children: ReactNode;
}) {
  const PORTALS = usePortalRoutes().all;
  const [params] = useSearchParams();
  const { themeId, themes, setTheme } = useTheme();
  const otherPortals = (Object.keys(PORTALS) as PortalId[]).filter(
    (id) => id !== portal,
  );

  return (
    <main className="relative flex min-h-dvh flex-col items-center justify-center gap-6 bg-background px-4 py-10 text-foreground sm:px-6">
      <div className="flex w-full max-w-[420px] items-center justify-between gap-3">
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
          <p lang="en" className="pl-1.5 text-[11px] text-muted-foreground">
            {BRAND_TAGLINE}
          </p>
        </header>

        <div
          role="group"
          aria-label="界面皮肤"
          className="inline-flex shrink-0 items-center gap-0.5 rounded-xl border border-[var(--border-hairline)] bg-card p-1 shadow-2xs"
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
                className={`inline-flex h-7 max-md:min-h-9 pointer-coarse:min-h-9 items-center gap-1 rounded-lg px-2 text-[11px] font-medium transition-colors ${
                  active
                    ? "bg-accent text-accent-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon aria-hidden className="size-3" />
                <span>{spec.shortLabel}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex w-full flex-col items-center gap-6">{children}</div>

      <nav
        aria-label="切换登录端口"
        className="flex max-w-[420px] flex-wrap items-center justify-center gap-1 rounded-xl border border-[var(--border-hairline)] bg-card/75 px-3 py-1.5 text-xs text-muted-foreground shadow-2xs"
      >
        <span className="px-1">切换登录端口</span>
        {otherPortals.map((id) => (
          <Link
            key={id}
            to={loginPathWithReturnTo(
              PORTALS[id].loginPath,
              id === "admin" ? PORTALS.admin.homePath : params.get("returnTo"),
            )}
            className="inline-flex h-8 max-md:min-h-10 pointer-coarse:min-h-10 items-center rounded-lg px-2.5 font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
          >
            {PORTALS[id].label}
          </Link>
        ))}
      </nav>
    </main>
  );
}
