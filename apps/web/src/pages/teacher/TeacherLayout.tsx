import { BookOpenCheck, ClipboardCheck, UserRound } from "lucide-react";
import { useEffect } from "react";
import { Link, Navigate, Outlet, useLocation } from "react-router";
import { UnifiedAppShell } from "@/components/shell/UnifiedAppShell";
import { PersonalViewButton } from "@/features/auth/PersonalViewButton";
import { PortalGuard } from "@/features/auth/PortalGuard";
import { useAccountLoginPath } from "@/features/auth/personal-auth";
import { useTeacherMe } from "@/features/auth/teacher-auth";
import { useBindInkProfiles } from "@/features/ink/use-ink-profiles";
import { usePendingMarks } from "@/features/teacher-grading/mark-queries";
import {
  SettingsNavigationProvider,
  useSettingsNavigation,
} from "@/features/teacher-settings/settings-navigation";
import { legacyPersonalLocation } from "@/portals/legacy-personal-location";

function TeacherShellInner({
  loginName,
  personal,
}: {
  readonly loginName: string;
  readonly personal: boolean;
}) {
  const settingsNavigation = useSettingsNavigation();
  const pendingMarks = usePendingMarks({});
  const pendingCount = pendingMarks.data?.marks.length ?? 0;
  const leave = (action: () => void) =>
    settingsNavigation ? settingsNavigation.leave(action) : action();

  return (
    <UnifiedAppShell
      portal="teacher"
      view="management"
      accountKind={personal ? "personal" : "class"}
      navAriaLabel="教师端导航"
      mainId="teacher-content"
      skipLinkLabel="跳到主要内容"
      rootClassName="teacher-theme"
      brandHref={personal ? "/t/library" : "/t/home"}
      fallbackPageTitle={personal ? "管理视角" : "教师工作台"}
      badges={pendingCount > 0 ? { "manage-data": pendingCount } : undefined}
      onGuardedNavigate={leave}
      sidebarIdentitySlot={({ collapsed }) => (
        <Link
          to="/t/settings?section=account"
          aria-label={personal ? "查看个人账号" : "查看教师账号"}
          title={personal ? `${loginName} · 个人账号` : `${loginName} · 教师账号`}
          className={`flex min-h-10 items-center rounded-lg py-1.5 text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent ${
            collapsed ? "justify-center px-1.5" : "gap-2.5 px-2"
          }`}
        >
          <UserRound aria-hidden className="size-4 shrink-0" />
          <span className={collapsed ? "sr-only" : "min-w-0 truncate"}>
            <span
              data-testid="teacher-login-name"
              className="block truncate font-medium text-foreground"
            >
              {loginName}
            </span>
            <span className="block truncate text-[11px]">
              {personal ? "个人账号 · 管理视角" : "教师账号"}
            </span>
          </span>
        </Link>
      )}
      topbarActionsSlot={
        <>
          {pendingCount > 0 ? (
            <Link
              to="/t/data/pending"
              aria-label={`待批主观题 ${pendingCount} 题`}
              className="flex min-h-9 pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg border border-[var(--grade-red-border)] bg-[var(--grade-red-soft)] px-2.5 text-xs font-semibold text-[var(--grade-red)] tabular-nums transition-opacity hover:opacity-85"
            >
              <ClipboardCheck aria-hidden className="size-3.5 shrink-0" />
              <span>待批 {pendingCount}</span>
            </Link>
          ) : null}
          {personal && (
            <PersonalViewButton
              from="teacher"
              beforeAction={leave}
              to="/s/home"
              aria-label="切换到学习视角"
              className="flex min-h-9 pointer-coarse:min-h-10 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-foreground outline-offset-2 hover:bg-accent focus-visible:outline-2 focus-visible:outline-primary"
            >
              <BookOpenCheck aria-hidden className="size-4 shrink-0" />
              <span>学习视角</span>
            </PersonalViewButton>
          )}
          <Link
            to="/"
            className="flex min-h-9 pointer-coarse:min-h-10 items-center rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            切换身份
          </Link>
        </>
      }
    >
      <Outlet />
    </UnifiedAppShell>
  );
}

export function TeacherLayout() {
  const legacyLocation = useLocation();
  useEffect(() => {
    document.documentElement.classList.add("teacher-theme");
    return () => document.documentElement.classList.remove("teacher-theme");
  }, []);
  const meQuery = useTeacherMe();
  const loginPath = useAccountLoginPath(meQuery.data?.accountKind, "/t/login");
  useBindInkProfiles("teacher", meQuery.data?.id);

  if (meQuery.data?.accountKind === "personal")
    return (
      <Navigate
        to={legacyPersonalLocation(
          `${legacyLocation.pathname}${legacyLocation.search}${legacyLocation.hash}`,
        )}
        replace
      />
    );

  return (
    <PortalGuard portal="teacher" loginPath={loginPath} query={meQuery}>
      {(me) => (
        <SettingsNavigationProvider>
          <TeacherShellInner
            loginName={me.loginName}
            personal={me.accountKind === "personal"}
          />
        </SettingsNavigationProvider>
      )}
    </PortalGuard>
  );
}

export default TeacherLayout;
