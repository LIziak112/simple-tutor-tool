import { lazy, Suspense } from "react";
import { Navigate, Route } from "react-router";
import { StudentRouteFallback, withPageSuspense } from "./route-fallbacks";

const InkFeelPage = lazy(() => import("../pages/InkFeelPage"));
const StudentLinkLoginPage = lazy(
  () => import("../pages/student/StudentLinkLoginPage"),
);
const StudentLoginPage = lazy(
  () => import("../pages/student/StudentLoginPage"),
);
const StudentLayout = lazy(() => import("../pages/student/StudentLayout"));
const StudentHomePage = lazy(() => import("../pages/student/StudentHomePage"));
const StudentSettingsPage = lazy(
  () => import("../pages/student/StudentSettingsPage"),
);
const StudentAiConnectionPage = lazy(
  () => import("../pages/student/StudentAiConnectionPage"),
);
const StudentAssignmentsPage = lazy(
  () => import("../pages/student/StudentAssignmentsPage"),
);
const StudentAssignmentAttemptPage = lazy(() =>
  import("../kernel/KernelAssignmentPage").then((m) => ({
    default: m.KernelStudentAssignmentAttemptPage,
  })),
);
const StudentAttemptPage = lazy(
  () => import("../pages/student/StudentAttemptReviewPage"),
);
const StudentCourseUnitPage = lazy(() =>
  import("../kernel/KernelMigratedPages").then((m) => ({
    default: m.KernelStudentCourseUnitRunPage,
  })),
);
const StudentCoursesPage = lazy(
  () => import("../pages/student/StudentCoursesPage"),
);
const StudentCourseDetailPage = lazy(
  () => import("../pages/student/StudentCourseDetailPage"),
);
const StudentLecturesPage = lazy(
  () => import("../pages/student/StudentLecturesPage"),
);
const StudentLectureViewPage = lazy(
  () => import("../pages/student/StudentLectureViewPage"),
);
const StudentLessonLandingPage = lazy(
  () => import("../pages/student/StudentLessonLandingPage"),
);
const StudentLessonRunPage = lazy(() =>
  import("../kernel/KernelMigratedPages").then((m) => ({
    default: m.KernelStudentLessonRunPage,
  })),
);
const StudentRecordsPage = lazy(
  () => import("../pages/student/StudentRecordsPage"),
);
const StudentReportsPage = lazy(
  () => import("../pages/student/StudentReportsPage"),
);
const StudentWrongQuestionsPage = lazy(
  () => import("../pages/student/StudentWrongQuestionsPage"),
);
const StudentMemosPage = lazy(
  () => import("../pages/student/StudentMemosPage"),
);
const MemoSourcePage = lazy(() => import("../features/memos/MemoSourcePage"));
const StudentQuestionNotebookPage = lazy(
  () => import("../pages/student/StudentQuestionNotebookPage"),
);
const StudentKernelRunPage = lazy(() =>
  import("../kernel/KernelRunPage").then((m) => ({
    default: m.StudentKernelRunPage,
  })),
);
const StudentCognitivePage = lazy(() =>
  import("../kernel/KernelStandalonePages").then((m) => ({
    default: m.StudentCognitivePage,
  })),
);

/** 学生端 `/s` 与个人学习端 `/p/learn` 共享的通用学习子路由片段 */
export const sharedLearningChildRoutes = (
  <>
    <Route path="home" element={withPageSuspense(<StudentHomePage />)} />
    <Route
      path="settings"
      element={withPageSuspense(<StudentSettingsPage />)}
    />
    <Route
      path="settings/ink-feel"
      element={withPageSuspense(<InkFeelPage embedded />)}
    />
    <Route
      path="settings/ai"
      element={withPageSuspense(<StudentAiConnectionPage />)}
    />
    <Route path="courses" element={withPageSuspense(<StudentCoursesPage />)} />
    <Route
      path="courses/:id"
      element={withPageSuspense(<StudentCourseDetailPage />)}
    />
    <Route
      path="lectures"
      element={withPageSuspense(<StudentLecturesPage />)}
    />
    <Route
      path="lectures/:id"
      element={withPageSuspense(<StudentLectureViewPage />)}
    />
    <Route
      path="lectures/:id/lesson"
      element={withPageSuspense(<StudentLessonLandingPage />)}
    />
    <Route path="reports" element={withPageSuspense(<StudentReportsPage />)} />
    <Route
      path="reports/:id"
      element={withPageSuspense(<StudentReportsPage />)}
    />
    <Route path="records" element={withPageSuspense(<StudentRecordsPage />)} />
    <Route
      path="wrong"
      element={withPageSuspense(<StudentWrongQuestionsPage />)}
    />
    <Route path="memos" element={withPageSuspense(<StudentMemosPage />)} />
    <Route
      path="notebook/:questionId"
      element={withPageSuspense(<StudentQuestionNotebookPage />)}
    />
  </>
);

/** 学生端路由（`/s/*`） */
export const studentRoutes = (
  <>
    <Route
      path="/s/:token"
      element={
        <Suspense fallback={<StudentRouteFallback />}>
          <StudentLinkLoginPage />
        </Suspense>
      }
    />
    <Route
      path="/s/login"
      element={
        <Suspense fallback={<StudentRouteFallback />}>
          <StudentLoginPage />
        </Suspense>
      }
    />
    <Route
      path="/s"
      element={
        <Suspense fallback={<StudentRouteFallback />}>
          <StudentLayout />
        </Suspense>
      }
    >
      <Route index element={<Navigate to="/s/home" replace />} />
      {sharedLearningChildRoutes}
      <Route
        path="assignments"
        element={withPageSuspense(<StudentAssignmentsPage />)}
      />
      <Route
        path="assignments/:id"
        element={withPageSuspense(<StudentAssignmentAttemptPage />)}
      />
      <Route
        path="attempts/:attemptId"
        element={withPageSuspense(<StudentAttemptPage />)}
      />
      <Route
        path="courses/:id/units/:unitId"
        element={withPageSuspense(<StudentCourseUnitPage />)}
      />
      <Route
        path="lectures/:id/lesson/run"
        element={withPageSuspense(<StudentLessonRunPage />)}
      />
      <Route
        path="records/wrong"
        element={<Navigate to="/s/wrong" replace />}
      />
      <Route
        path="memos/:memoId/source"
        element={withPageSuspense(<MemoSourcePage />)}
      />
      <Route
        path="runs/:runId"
        element={withPageSuspense(<StudentKernelRunPage />)}
      />
      <Route
        path="v3/runs/:runId"
        element={withPageSuspense(<StudentKernelRunPage />)}
      />
      <Route
        path="cognitive"
        element={withPageSuspense(<StudentCognitivePage />)}
      />
    </Route>
  </>
);
