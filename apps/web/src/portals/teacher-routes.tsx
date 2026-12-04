import { lazy, Suspense } from "react";
import { Navigate, Route, useLocation, useParams } from "react-router";
import { TeacherRouteFallback, withPageSuspense } from "./route-fallbacks";

const SetupPage = lazy(() => import("../pages/teacher/SetupPage"));
const LoginPage = lazy(() => import("../pages/teacher/LoginPage"));
const RegisterPage = lazy(() => import("../pages/teacher/RegisterPage"));
const TeacherLayout = lazy(() => import("../pages/teacher/TeacherLayout"));
const SettingsPage = lazy(() => import("../pages/teacher/SettingsPage"));
const LibraryPage = lazy(() => import("../pages/teacher/LibraryPage"));
const SharedPage = lazy(() => import("../pages/teacher/SharedPage"));
const ImportPage = lazy(() => import("../pages/teacher/ImportPage"));
const CoursesPage = lazy(() => import("../pages/teacher/CoursesPage"));
const CourseEditPage = lazy(() => import("../pages/teacher/CourseEditPage"));
const StudentsPage = lazy(() => import("../pages/teacher/StudentsPage"));
const AssignmentsPage = lazy(() => import("../pages/teacher/AssignmentsPage"));
const DataPage = lazy(() => import("../pages/teacher/DataPage"));
const AttemptDetailPage = lazy(
  () => import("../pages/teacher/TeacherGradingPage"),
);
const PendingMarkQueuePage = lazy(
  () => import("../pages/teacher/PendingMarkQueuePage"),
);
const InsightsOverviewPage = lazy(
  () => import("../pages/teacher/InsightsOverviewPage"),
);
const StudentHomePage = lazy(() => import("../pages/teacher/StudentHomePage"));
const InsightsQuestionsPage = lazy(
  () => import("../pages/teacher/InsightsQuestionsPage"),
);
const ExportPage = lazy(() => import("../pages/teacher/ExportPage"));
const ConnectPage = lazy(() => import("../pages/teacher/ConnectPage"));
const TeacherKernelRunPage = lazy(() =>
  import("../kernel/KernelRunPage").then((m) => ({
    default: m.TeacherKernelRunPage,
  })),
);
const TeacherAuthoringPage = lazy(() =>
  import("../kernel/KernelStandalonePages").then((m) => ({
    default: m.TeacherAuthoringPage,
  })),
);

/** 旧学生画像链接 -> 学生主页（保留查询串兼容外部书签与历史链接） */
export function StudentHomeRedirect() {
  const { id } = useParams();
  const { search } = useLocation();
  return <Navigate to={`/t/students/${id ?? ""}${search}`} replace />;
}

/** 教师端 `/t` 与个人管理端 `/p/manage` 共享的内容与学情子路由片段 */
export const sharedManagementChildRoutes = (
  <>
    <Route path="library" element={withPageSuspense(<LibraryPage />)} />
    <Route path="shared" element={withPageSuspense(<SharedPage />)} />
    <Route path="import" element={withPageSuspense(<ImportPage />)} />
    <Route path="courses" element={withPageSuspense(<CoursesPage />)} />
    <Route path="courses/:id" element={withPageSuspense(<CourseEditPage />)} />
    <Route path="data" element={withPageSuspense(<DataPage />)} />
    <Route
      path="data/attempts/:id"
      element={withPageSuspense(<AttemptDetailPage />)}
    />
    <Route
      path="data/pending"
      element={withPageSuspense(<PendingMarkQueuePage />)}
    />
    <Route
      path="insights"
      element={withPageSuspense(<InsightsOverviewPage />)}
    />
    <Route
      path="insights/questions"
      element={withPageSuspense(<InsightsQuestionsPage />)}
    />
    <Route path="export" element={withPageSuspense(<ExportPage />)} />
    <Route path="connect" element={withPageSuspense(<ConnectPage />)} />
    <Route path="settings" element={withPageSuspense(<SettingsPage />)} />
  </>
);

/** 教师端路由（`/t/*`） */
export const teacherRoutes = (
  <>
    <Route
      path="/t/setup"
      element={
        <Suspense fallback={<TeacherRouteFallback />}>
          <SetupPage />
        </Suspense>
      }
    />
    <Route
      path="/t/login"
      element={
        <Suspense fallback={<TeacherRouteFallback />}>
          <LoginPage />
        </Suspense>
      }
    />
    <Route
      path="/t/register"
      element={
        <Suspense fallback={<TeacherRouteFallback />}>
          <RegisterPage />
        </Suspense>
      }
    />
    <Route
      path="/t"
      element={
        <Suspense fallback={<TeacherRouteFallback />}>
          <TeacherLayout />
        </Suspense>
      }
    >
      <Route index element={<Navigate to="/t/library" replace />} />
      <Route path="content" element={<Navigate to="/t/library" replace />} />
      {sharedManagementChildRoutes}
      <Route path="students" element={withPageSuspense(<StudentsPage />)} />
      <Route
        path="students/:id"
        element={withPageSuspense(<StudentHomePage />)}
      />
      <Route
        path="assignments"
        element={withPageSuspense(<AssignmentsPage />)}
      />
      <Route
        path="runs/:runId"
        element={withPageSuspense(<TeacherKernelRunPage />)}
      />
      <Route
        path="v3/runs/:runId"
        element={withPageSuspense(<TeacherKernelRunPage />)}
      />
      <Route
        path="authoring"
        element={withPageSuspense(<TeacherAuthoringPage />)}
      />
      <Route path="insights/students/:id" element={<StudentHomeRedirect />} />
    </Route>
  </>
);
