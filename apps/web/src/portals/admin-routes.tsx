import { lazy, Suspense } from "react";
import { Route } from "react-router";
import { PortalRouteFallback, withPageSuspense } from "./route-fallbacks";

const AdminLayout = lazy(() => import("../pages/admin/AdminLayout"));
const AdminOverviewPage = lazy(() => import("../pages/admin/AdminOverviewPage"));
const AdminTeachersPage = lazy(() => import("../pages/admin/AdminTeachersPage"));
const AdminSharedFilesPage = lazy(
  () => import("../pages/admin/AdminSharedFilesPage"),
);

/** 管理端路由（`/a/*`）：独立管理布局 + `me.isAdmin` 守卫 */
export const adminRoutes = (
  <Route
    path="/a"
    element={
      <Suspense fallback={<PortalRouteFallback />}>
        <AdminLayout />
      </Suspense>
    }
  >
    <Route index element={withPageSuspense(<AdminOverviewPage />)} />
    <Route path="teachers" element={withPageSuspense(<AdminTeachersPage />)} />
    <Route
      path="shared-files"
      element={withPageSuspense(<AdminSharedFilesPage />)}
    />
  </Route>
);
