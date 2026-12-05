import { lazy, Suspense } from "react";
import { Navigate, Route } from "react-router";
import { StudentRouteFallback, withPageSuspense } from "../route-fallbacks";
import { sharedLearningChildRoutes } from "../student-routes";
import { sharedManagementChildRoutes } from "../teacher-routes";

const InkFeelPage = lazy(() => import("../../pages/InkFeelPage"));
const PersonalLoginPage = lazy(
  () => import("../../pages/personal/PersonalLoginPage"),
);
const PersonalRegisterPage = lazy(
  () => import("../../pages/personal/PersonalRegisterPage"),
);
const PersonalLayout = lazy(() => import("./PersonalLayout"));
const PersonalStudentPage = lazy(() => import("./PersonalStudentPage"));
const PersonalStudentAttemptPage = lazy(() =>
  import("./PersonalLearningWorkspace").then((m) => ({
    default: m.PersonalAttemptReviewPage,
  })),
);
const PersonalStudentCourseUnitPage = lazy(() =>
  import("./PersonalLearningWorkspace").then((m) => ({
    default: m.PersonalCourseUnitPage,
  })),
);
const PersonalStudentLessonPage = lazy(() =>
  import("./PersonalLearningWorkspace").then((m) => ({
    default: m.PersonalLessonRunPage,
  })),
);
const TeacherKernelRunPage = lazy(() =>
  import("../../kernel/KernelRunPage").then((m) => ({
    default: m.TeacherKernelRunPage,
  })),
);

/** 个人门户（`/p/*`）路由：复用学习端与管理端共享子路由，仅覆写个人门户专属运行入口 */
export const personalRoutes = (
  <>
    <Route
      path="/p/login"
      element={
        <Suspense fallback={<StudentRouteFallback />}>
          <PersonalLoginPage />
        </Suspense>
      }
    />
    <Route
      path="/p/register"
      element={
        <Suspense fallback={<StudentRouteFallback />}>
          <PersonalRegisterPage />
        </Suspense>
      }
    />
    <Route
      path="/p/learn"
      element={
        <Suspense fallback={<StudentRouteFallback />}>
          <PersonalLayout />
        </Suspense>
      }
    >
      <Route index element={<Navigate to="/p/learn/home" replace />} />
      {sharedLearningChildRoutes}
      <Route
        path="attempts/:attemptId"
        element={withPageSuspense(<PersonalStudentAttemptPage />)}
      />
      <Route
        path="courses/:id/units/:unitId"
        element={withPageSuspense(<PersonalStudentCourseUnitPage />)}
      />
      <Route
        path="lectures/:id/lesson/run"
        element={withPageSuspense(<PersonalStudentLessonPage />)}
      />
      <Route
        path="records/wrong"
        element={<Navigate to="/p/learn/wrong" replace />}
      />
    </Route>
    <Route
      path="/p/manage"
      element={
        <Suspense fallback={<StudentRouteFallback />}>
          <PersonalLayout />
        </Suspense>
      }
    >
      <Route index element={<Navigate to="/p/manage/library" replace />} />
      {sharedManagementChildRoutes}
      <Route
        path="students/:id"
        element={withPageSuspense(<PersonalStudentPage />)}
      />
      <Route
        path="runs/:runId"
        element={withPageSuspense(<TeacherKernelRunPage />)}
      />
      <Route
        path="ink-feel"
        element={withPageSuspense(<InkFeelPage embedded />)}
      />
      <Route
        path="settings/ink-feel"
        element={withPageSuspense(<InkFeelPage embedded />)}
      />
    </Route>
  </>
);
