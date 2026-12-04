import { lazy, Suspense } from "react";
import { Navigate, Route, Routes } from "react-router";
import { HomePage } from "./pages/HomePage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { adminRoutes } from "./portals/admin-routes";
import { personalRoutes } from "./portals/personal/routes";
import { studentRoutes } from "./portals/student-routes";
import { teacherRoutes } from "./portals/teacher-routes";

/**
 * 开发环境专属路由（T1.8 渲染开发页）。
 * `import.meta.env.DEV` 在生产构建中被静态替换为 `false`，整段代码随 tree-shaking 移除。
 */
const devOnlyRoutes = import.meta.env.DEV
  ? (() => {
      const RenderDevPage = lazy(() => import("./pages/dev/RenderDevPage"));
      const QuestionBaseDevPage = lazy(
        () => import("./pages/dev/QuestionBaseDevPage"),
      );
      return (
        <>
          <Route
            key="dev-question-base"
            path="/dev/question-base"
            element={
              <Suspense fallback={<p>开发页加载中…</p>}>
                <QuestionBaseDevPage />
              </Suspense>
            }
          />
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
        </>
      );
    })()
  : null;

/** 用户手感调校页独立加载，生产构建保留公开与教师试写地址。 */
const InkFeelPage = lazy(() => import("./pages/InkFeelPage"));

/** 顶层路由编排：公开页与四大门户（`/t`、`/s`、`/p`、`/a`）模块化路由表汇总 */
export function App() {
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
      <Route
        path="/t/ink-feel"
        element={
          <Suspense fallback={<p>正在加载手感设置…</p>}>
            <InkFeelPage />
          </Suspense>
        }
      />

      {teacherRoutes}
      {studentRoutes}
      {personalRoutes}
      {adminRoutes}

      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}
