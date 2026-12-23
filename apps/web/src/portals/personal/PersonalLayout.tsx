import type { StudentMeData, TeacherInfo } from "@tutor/contract";
import {
  ArrowLeftRight,
  BookOpenCheck,
  ClipboardCheck,
  LayoutDashboard,
  Loader2,
  LogOut,
  UserRound,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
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
import { useLogoutPersonal } from "@/features/auth/personal-auth";
import { useStudentMe } from "@/features/auth/student-auth";
import {
  useApplyPersonalAuthed,
  useTeacherMe,
} from "@/features/auth/teacher-auth";
import { usePersonalPair } from "@/features/auth/use-personal-pair";
import { V22OfflineRescueBanner } from "@/features/ink/V22OfflineRescueBanner";
import { useBindInkProfiles } from "@/features/ink/use-ink-profiles";
import { LearningContextEnvironment } from "@/features/learning-context/LearningContextEnvironment";
import {
  MemoQuickCapture,
  MemoQuickCaptureScopeProvider,
  useMemoQuickCaptureScope,
} from "@/features/memos/MemoQuickCapture";
import { QuestionMemoCaptureProvider } from "@/features/memos/QuestionMemoCapture";
import { usePortalRuntime } from "@/features/runtime/portal-runtime";
import { StudentWorkspaceContext } from "@/features/student/student-workspace-layout";
import { useLearnerBindings } from "@/features/student/use-learner-bindings";
import { useStudentTheme } from "@/features/student/use-student-theme";
import { AiQueueButton } from "@/features/student-ai/AiQueueButton";
import { usePendingMarks } from "@/features/teacher-grading/mark-queries";
import {
  SettingsNavigationProvider,
  useSettingsNavigation,
} from "@/features/teacher-settings/settings-navigation";

function LearningShellWithMemoScope({
  renderShell,
}: {
  readonly renderShell: (onOpenMemo?: (() => void) | undefined) => ReactNode;
}) {
  const memoScope = useMemoQuickCaptureScope();
  return <>{renderShell(memoScope?.openCapture)}</>;
}

function PersonalLearningBindings({
  me,
  setWorkspace,
  renderShell,
}: {
  readonly me: StudentMeData;
  readonly setWorkspace: (active: boolean) => void;
  readonly renderShell: (onOpenMemo?: (() => void) | undefined) => ReactNode;
}) {
  useLearnerBindings(me);
  useStudentTheme();
  return (
    <LearningContextEnvironment principal={me.id}>
      <QuestionMemoCaptureProvider>
        <MemoQuickCaptureScopeProvider>
          <StudentWorkspaceContext.Provider value={setWorkspace}>
            <LearningShellWithMemoScope renderShell={renderShell} />
          </StudentWorkspaceContext.Provider>
        </MemoQuickCaptureScopeProvider>
      </QuestionMemoCaptureProvider>
    </LearningContextEnvironment>
  );
}

function PersonalManagementBindings({
  id,
  renderShell,
}: {
  readonly id: string;
  readonly renderShell: (
    onOpenMemo?: (() => void) | undefined,
    pendingCount?: number,
  ) => ReactNode;
}) {
  useBindInkProfiles("teacher", id);
  const pendingMarks = usePendingMarks({});
  const pendingCount = pendingMarks.data?.marks.length ?? 0;
  return <>{renderShell(undefined, pendingCount)}</>;
}

/** 独立个人门户：双会话核验只写既有角色缓存，统一接入 UnifiedAppShell。 */
export default function PersonalLayout() {
  const { view } = usePortalRuntime();
  return view === "management" ? (
    <SettingsNavigationProvider>
      <PersonalLayoutContent />
    </SettingsNavigationProvider>
  ) : (
    <PersonalLayoutContent />
  );
}

function PersonalLayoutContent() {
  const settingsNavigation = useSettingsNavigation();
  const leave = (action: () => void) =>
    settingsNavigation ? settingsNavigation.leave(action) : action();
  const [workspace, setWorkspace] = useState(false);
  const { view, routes, subject } = usePortalRuntime();
  const role = view === "learning" ? "student" : "teacher";
  const student = useStudentMe();
  const teacher = useTeacherMe();
  const apply = useApplyPersonalAuthed();
  const navigate = useNavigate();
  const location = useLocation();
  const key = subject ? `${role}:${subject.id}` : null;

  const verification = usePersonalPair(
    role,
    subject?.id ?? null,
    async (pair, operation) => {
      if (
        student.data?.id !== pair.student.id ||
        teacher.data?.id !== pair.teacher.id
      ) {
        const committed = await apply(pair, operation);
        committed.assertCurrent();
      }
    },
  );

  const logout = useLogoutPersonal(role, () =>
    navigate(
      `${routes.portal("personal").loginPath}?${new URLSearchParams({ returnTo: location.pathname + location.search + location.hash })}`,
      { replace: true },
    ),
  );

  const loginTarget = `${routes.portal("personal").loginPath}?${new URLSearchParams({ returnTo: location.pathname + location.search + location.hash })}`;

  useEffect(() => {
    if (verification.status === "login")
      verification.consumeLogin(() => navigate(loginTarget, { replace: true }));
  }, [verification.status, verification.consumeLogin, navigate, loginTarget]);

  const me = role === "student" ? student.data : teacher.data;
  if (
    (student.isError && role === "student") ||
    (teacher.isError && role === "teacher")
  )
    return (
      <PortalGuard<StudentMeData | TeacherInfo>
        portal="personal"
        query={role === "student" ? student : teacher}
      >
        {() => null}
      </PortalGuard>
    );

  if (verification.status === "error")
    return (
      <main role="alert">
        <p>{verification.error?.message}</p>
        <button type="button" onClick={verification.retry}>
          重试
        </button>
      </main>
    );

  if (!me || verification.status !== "verified")
    return <main aria-live="polite">正在核验个人学习会话…</main>;

  if (me.accountKind !== "personal")
    return <Navigate to={routes.portal("personal").loginPath} replace />;

  const isLearningWorkspace = view === "learning" && workspace;
  const content = <Outlet key={key} />;

  const renderShell = (
    onOpenMemo?: (() => void) | undefined,
    pendingCount = 0,
  ) => (
    <UnifiedAppShell
      portal="personal"
      view={view}
      accountKind="personal"
      navAriaLabel={view === "learning" ? "个人学习导航" : "个人管理导航"}
      mainId="personal-main"
      skipLinkLabel="跳到主内容"
      workspaceMode={isLearningWorkspace}
      rootClassName={view === "management" ? "teacher-theme" : undefined}
      brandHref={routes.learning("home")}
      fallbackPageTitle="个人学习空间"
      badges={
        view === "management" && pendingCount > 0
          ? { "manage-data": pendingCount }
          : undefined
      }
      onGuardedNavigate={leave}
      onOpenMemo={onOpenMemo}
      mainClassName={
        isLearningWorkspace
          ? "mx-auto w-full max-w-[1120px] px-3 py-4 pb-[env(safe-area-inset-bottom)] sm:px-6"
          : view === "management"
            ? undefined
            : "w-full pb-[env(safe-area-inset-bottom)]"
      }
      sidebarUtilitySlot={({ collapsed, onNavigate }) =>
        view === "learning" ? (
          <>
            <AiQueueButton variant="sidebar" collapsed={collapsed} />
            <MemoQuickCapture
              variant="sidebar"
              collapsed={collapsed}
              onTrigger={onNavigate}
            />
          </>
        ) : pendingCount > 0 ? (
          <Link
            to={routes.management("data/pending")}
            {...(onNavigate ? { onClick: onNavigate } : {})}
            aria-label={`待批主观题 ${pendingCount} 题`}
            title={`待批主观题 ${pendingCount} 题`}
            className={`flex min-h-9 pointer-coarse:min-h-10 w-full items-center rounded-[9px] border border-amber-500/30 bg-amber-500/10 text-[13px] font-semibold text-amber-800 tabular-nums transition-colors hover:bg-amber-500/18 dark:text-amber-300 ${
              collapsed ? "justify-center px-0 py-1.5" : "gap-2 px-2.5 py-1.5"
            }`}
          >
            <ClipboardCheck aria-hidden className="size-4 shrink-0" />
            {collapsed ? (
              <span>
                <span className="sr-only">待批 </span>
                {pendingCount}
              </span>
            ) : (
              <span className="min-w-0 flex-1 truncate">待批 {pendingCount}</span>
            )}
          </Link>
        ) : null
      }
      sidebarIdentitySlot={({ collapsed }) => (
        <NavLink
          to={
            view === "learning"
              ? routes.learning("settings")
              : routes.management("settings")
          }
          aria-label={
            "displayName" in me
              ? `${me.displayName}，学生设置`
              : "个人管理设置"
          }
          className={`flex min-h-9 min-w-0 max-w-full items-center ${
            collapsed ? "justify-center px-1.5" : "gap-1.5 px-1.5"
          } rounded-lg py-1 text-[13px] font-medium text-foreground transition-colors hover:bg-sidebar-accent`}
        >
          <UserRound
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
          {!collapsed ? (
            <span className="min-w-0 truncate">
              {"displayName" in me ? me.displayName : me.loginName}
            </span>
          ) : null}
        </NavLink>
      )}
      topbarActionsSlot={
        <>
          <PersonalViewButton
            from={role}
            beforeAction={leave}
            aria-label={
              view === "learning" ? "切换到管理视角" : "切换到学习视角"
            }
            to={
              view === "learning"
                ? routes.management("library")
                : routes.learning("home")
            }
            className="flex min-h-9 pointer-coarse:min-h-10 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {view === "learning" ? (
              <LayoutDashboard aria-hidden className="size-3.5 shrink-0" />
            ) : (
              <BookOpenCheck aria-hidden className="size-3.5 shrink-0" />
            )}
            <span>{view === "learning" ? "管理视角" : "学习视角"}</span>
          </PersonalViewButton>
          <Link
            to="/"
            className="flex min-h-9 pointer-coarse:min-h-10 items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <ArrowLeftRight aria-hidden className="size-3.5 shrink-0" />
            <span>切换身份</span>
          </Link>
          <button
            type="button"
            className="flex min-h-9 pointer-coarse:min-h-10 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-60"
            onClick={() => leave(() => logout.mutate())}
            disabled={logout.isPending}
          >
            {logout.isPending ? (
              <Loader2 aria-hidden className="size-3.5 animate-spin" />
            ) : (
              <LogOut aria-hidden className="size-3.5 shrink-0" />
            )}
            <span>退出登录</span>
          </button>
        </>
      }
      topAlertSlot={
        <>
          {view === "learning" && student.data ? (
            <V22OfflineRescueBanner
              principalId={student.data.id}
              spaceId={`personal_${student.data.id}`}
            />
          ) : null}
          {logout.isError ? (
            <p role="alert" className="px-4 pt-3 text-sm text-destructive md:px-7">
              {logout.error.message}
            </p>
          ) : null}
        </>
      }
    >
      {content}
    </UnifiedAppShell>
  );

  if (view === "learning" && student.data) {
    return (
      <PersonalLearningBindings
        me={student.data}
        setWorkspace={setWorkspace}
        renderShell={renderShell}
      />
    );
  }

  return (
    <PersonalManagementBindings
      id={teacher.data?.id ?? ""}
      renderShell={renderShell}
    />
  );
}
