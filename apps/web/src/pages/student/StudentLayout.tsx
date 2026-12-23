import type { StudentMeData } from "@tutor/contract";
import { LayoutDashboard, Loader2, LogOut, Settings2 } from "lucide-react";
import { useState } from "react";
import {
  Link,
  Navigate,
  NavLink,
  Outlet,
  useLocation,
  useNavigate,
} from "react-router";
import { UnifiedAppShell } from "@/components/shell/UnifiedAppShell";
import { PersonalViewButton } from "@/features/auth/PersonalViewButton";
import { PortalGuard } from "@/features/auth/PortalGuard";
import {
  useAccountLoginPath,
  useLogoutPersonal,
} from "@/features/auth/personal-auth";
import { useLogoutStudent, useStudentMe } from "@/features/auth/student-auth";
import { V22OfflineRescueBanner } from "@/features/ink/V22OfflineRescueBanner";
import { LearningContextEnvironment } from "@/features/learning-context/LearningContextEnvironment";
import {
  MemoQuickCapture,
  MemoQuickCaptureScopeProvider,
  useMemoQuickCaptureScope,
} from "@/features/memos/MemoQuickCapture";
import { QuestionMemoCaptureProvider } from "@/features/memos/QuestionMemoCapture";
import { StudentWorkspaceContext } from "@/features/student/student-workspace-layout";
import { useLearnerBindings } from "@/features/student/use-learner-bindings";
import { useStudentTheme } from "@/features/student/use-student-theme";
import { AiQueueButton } from "@/features/student-ai/AiQueueButton";
import { legacyPersonalLocation } from "@/portals/legacy-personal-location";

function StudentShellInner({
  me,
  workspace,
  isLogoutPending,
  logoutErrorMessage,
  onLogout,
}: {
  readonly me: StudentMeData;
  readonly workspace: boolean;
  readonly isLogoutPending: boolean;
  readonly logoutErrorMessage: string | null;
  readonly onLogout: () => void;
}) {
  const memoScope = useMemoQuickCaptureScope();
  const personal = me.accountKind === "personal";
  const displayName = me.displayName;

  const renderIdentityLink = (
    compactMobile: boolean,
    railCollapsed = false,
  ) => (
    <NavLink
      to="/s/settings"
      aria-label={`${displayName}，学生设置`}
      title={`${displayName} · 学生设置`}
      className={({ isActive }) =>
        `flex min-h-8.5 ${
          compactMobile ? "min-h-9 min-w-10 shrink-0 gap-1.5 px-1.5" : "min-w-0 max-w-full"
        } items-center ${
          railCollapsed
            ? "justify-center px-1"
            : compactMobile
              ? ""
              : "gap-1.5 px-1"
        } rounded-lg outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 ${
          isActive
            ? "bg-primary/10 text-primary"
            : "hover:bg-sidebar-accent hover:text-foreground"
        }`
      }
    >
      <span
        aria-hidden
        className={`flex shrink-0 items-center justify-center rounded-full bg-primary font-semibold text-primary-foreground ${
          compactMobile || railCollapsed ? "size-7 text-xs" : "size-6 text-[11px]"
        }`}
      >
        {displayName.slice(0, 1)}
      </span>
      {!railCollapsed ? (
        <>
          <span
            className={
              compactMobile
                ? "hidden max-w-20 truncate text-sm font-semibold sm:block"
                : "min-w-0 flex-1 truncate text-[13px] font-medium text-foreground"
            }
          >
            {displayName}
          </span>
          {compactMobile ? (
            <Settings2
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground"
            />
          ) : null}
        </>
      ) : null}
    </NavLink>
  );

  const renderLogoutButton = () => (
    <button
      type="button"
      onClick={onLogout}
      disabled={isLogoutPending}
      aria-label="退出"
      className="flex min-h-9 pointer-coarse:min-h-10 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60"
    >
      {isLogoutPending ? (
        <Loader2 aria-hidden className="size-3.5 animate-spin" />
      ) : (
        <LogOut aria-hidden className="size-3.5 shrink-0" />
      )}
      <span className="hidden sm:inline">退出</span>
    </button>
  );

  const renderManageViewButton = () =>
    personal ? (
      <PersonalViewButton
        from="student"
        to="/t"
        aria-label="切换到管理视角"
        title="管理视角：导入资料、整理课程、看学情"
        className="flex min-h-9 pointer-coarse:min-h-10 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <LayoutDashboard aria-hidden className="size-3.5 shrink-0" />
        <span className="hidden sm:inline">管理视角</span>
      </PersonalViewButton>
    ) : null;

  return (
    <UnifiedAppShell
      portal="student"
      view="learning"
      accountKind={me.accountKind}
      navAriaLabel="学生端导航"
      mainId="student-main"
      skipLinkLabel="跳到主内容"
      workspaceMode={workspace}
      brandHref="/s/home"
      fallbackPageTitle="学生学习空间"
      onOpenMemo={memoScope?.openCapture}
      mainClassName={
        workspace
          ? "mx-auto w-full max-w-[1120px] px-3 py-4 pb-[env(safe-area-inset-bottom)] sm:px-6"
          : "w-full pb-[env(safe-area-inset-bottom)]"
      }
      sidebarUtilitySlot={({ collapsed, onNavigate }) => (
        <>
          <AiQueueButton variant="sidebar" collapsed={collapsed} />
          <MemoQuickCapture
            variant="sidebar"
            collapsed={collapsed}
            onTrigger={onNavigate}
          />
        </>
      )}
      sidebarIdentitySlot={({ collapsed }) => renderIdentityLink(false, collapsed)}
      mobileIdentitySlot={renderIdentityLink(true)}
      mobileTopbarActionsSlot={
        <>
          <AiQueueButton />
          {renderManageViewButton()}
          <Link
            to="/"
            className="flex min-h-10 items-center rounded-lg px-2 text-xs text-muted-foreground hover:bg-accent"
          >
            切换身份
          </Link>
          {renderLogoutButton()}
        </>
      }
      topbarActionsSlot={
        <>
          {renderManageViewButton()}
          <Link
            to="/"
            className="flex min-h-9 pointer-coarse:min-h-10 items-center rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            切换身份
          </Link>
          {renderLogoutButton()}
        </>
      }
      topAlertSlot={
        <>
          <V22OfflineRescueBanner principalId={me.id} spaceId={me.id} />
          {logoutErrorMessage ? (
            <p role="alert" className="px-4 pt-3 text-sm text-destructive md:px-7">
              {logoutErrorMessage}
            </p>
          ) : null}
        </>
      }
    >
      <Outlet key={me.id} />
    </UnifiedAppShell>
  );
}

export function StudentLayout() {
  const legacyLocation = useLocation();
  const [workspace, setWorkspace] = useState(false);
  useStudentTheme();
  const meQuery = useStudentMe();
  useLearnerBindings(meQuery.data);
  const loginPath = useAccountLoginPath(meQuery.data?.accountKind, "/s/login");
  const navigate = useNavigate();
  const onLoggedOut = () => navigate(loginPath, { replace: true });
  const logoutStudentMutation = useLogoutStudent(onLoggedOut);
  const logoutPersonalMutation = useLogoutPersonal("student", onLoggedOut);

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
    <PortalGuard portal="student" loginPath={loginPath} query={meQuery}>
      {(me) => {
        const logoutMutation =
          me.accountKind === "personal"
            ? logoutPersonalMutation
            : logoutStudentMutation;

        return (
          <LearningContextEnvironment principal={me.id}>
            <QuestionMemoCaptureProvider>
              <MemoQuickCaptureScopeProvider>
                <StudentWorkspaceContext.Provider value={setWorkspace}>
                  <StudentShellInner
                    me={me}
                    workspace={workspace}
                    isLogoutPending={logoutMutation.isPending}
                    logoutErrorMessage={
                      logoutMutation.isError
                        ? logoutMutation.error.message
                        : null
                    }
                    onLogout={() => logoutMutation.mutate()}
                  />
                </StudentWorkspaceContext.Provider>
              </MemoQuickCaptureScopeProvider>
            </QuestionMemoCaptureProvider>
          </LearningContextEnvironment>
        );
      }}
    </PortalGuard>
  );
}

export default StudentLayout;
