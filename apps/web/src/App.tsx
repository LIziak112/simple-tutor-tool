import { lazy, Suspense, useEffect, useState } from "react";
import { Navigate, Route, Routes } from "react-router";
import { AuthScreenLoading } from "./features/auth/AuthScreen";
import { LoginShellLayout } from "./features/auth/LoginShell";
import { HomePage } from "./pages/HomePage";
import { NotFoundPage } from "./pages/NotFoundPage";
import PersonalLoginPage from "./pages/personal/PersonalLoginPage";
import StudentLoginPage from "./pages/student/StudentLoginPage";
import { LoginPage } from "./pages/teacher/LoginPage";
import { adminRoutes } from "./portals/admin-routes";
import { personalRoutes } from "./portals/personal/routes";
import { studentRoutes } from "./portals/student-routes";
import { teacherRoutes } from "./portals/teacher-routes";

const V22PortalApp = lazy(() => import("./v22/V22PortalApp"));

/**
 * 开发环境专属路由（T1.8 渲染开发页）。
 * `import.meta.env.DEV` 在生产构建中被静态替换为 `false`，整段代码随 tree-shaking 移除。
 */
const devOnlyRoutes = import.meta.env.DEV
  ? (() => {
      const RenderDevPage = lazy(() => import("./pages/dev/RenderDevPage"));
      return (
        <Route
          key="dev-render"
          path="/dev/render"
          element={
            <Suspense
              fallback={
                <p className="p-8 text-sm text-muted-foreground">
                  开发页加载中…
                </p>
              }
            >
              <RenderDevPage />
            </Suspense>
          }
        />
      );
    })()
  : null;

/** 用户手感调校页独立加载，生产构建保留实验与学习门户试写地址。 */
const InkFeelPage = lazy(() => import("./pages/InkFeelPage"));
const StudentLinkLoginPage = lazy(
  () => import("./pages/student/StudentLinkLoginPage"),
);
const SetupPage = lazy(() => import("./pages/teacher/SetupPage"));
const RegisterPage = lazy(() => import("./pages/teacher/RegisterPage"));
const PersonalRegisterPage = lazy(
  () => import("./pages/personal/PersonalRegisterPage"),
);

function useV22BackendMode(): boolean {
  const [isV22, setIsV22] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return Boolean(
      (window as Window & { __OWNCLASS_FORCE_V22__?: boolean })
        .__OWNCLASS_FORCE_V22__,
    );
  });

  useEffect(() => {
    if (isV22 || typeof fetch !== "function") return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/health", {
          method: "GET",
          cache: "no-store",
          credentials: "same-origin",
        });
        if (!res.ok) return;
        const body: unknown = await res.json();
        if (
          !cancelled &&
          typeof body === "object" &&
          body !== null &&
          typeof (body as Record<string, unknown>)["data"] === "object" &&
          (body as { data?: { storageLayout?: unknown } }).data
            ?.storageLayout === "v2.2-dual-db-dual-pool"
        ) {
          setIsV22(true);
        }
      } catch {
        // Offline or unit-test environment without backend health endpoint
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isV22]);

  return isV22;
}

/** 顶层路由编排：公开页、持久认证外壳与四大门户（`/t`、`/s`、`/p`、`/a`）模块化路由表汇总 */
export function App() {
  const isV22Runtime = useV22BackendMode();

  if (isV22Runtime) {
    return (
      <Suspense fallback={<AuthScreenLoading text="正在进入工作台…" />}>
        <V22PortalApp />
      </Suspense>
    );
  }

  return (
    <Routes>
      <Route path="/" element={<HomePage />} />
      {devOnlyRoutes}

      <Route
        path="/dev/ink-feel"
        element={
          <Suspense fallback={<p className="p-8">手写实验页加载中…</p>}>
            <InkFeelPage />
          </Suspense>
        }
      />
      <Route
        path="/s/ink-feel"
        element={<Navigate to="/s/settings/ink-feel" replace />}
      />

      <Route element={<LoginShellLayout />}>
        <Route path="/s/login" element={<StudentLoginPage />} />
        <Route
          path="/s/:token"
          element={
            <Suspense fallback={<AuthScreenLoading text="页面加载中…" />}>
              <StudentLinkLoginPage />
            </Suspense>
          }
        />
        <Route path="/t/login" element={<LoginPage />} />
        <Route
          path="/t/setup"
          element={
            <Suspense fallback={<AuthScreenLoading text="页面加载中…" />}>
              <SetupPage />
            </Suspense>
          }
        />
        <Route
          path="/t/register"
          element={
            <Suspense fallback={<AuthScreenLoading text="页面加载中…" />}>
              <RegisterPage />
            </Suspense>
          }
        />
        <Route path="/p/login" element={<PersonalLoginPage />} />
        <Route
          path="/p/register"
          element={
            <Suspense fallback={<AuthScreenLoading text="页面加载中…" />}>
              <PersonalRegisterPage />
            </Suspense>
          }
        />
      </Route>

      {teacherRoutes}
      {studentRoutes}
      {personalRoutes}
      {adminRoutes}

      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}
