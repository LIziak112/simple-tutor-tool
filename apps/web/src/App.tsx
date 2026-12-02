import { lazy, Suspense } from "react";
import { Navigate, Route, Routes, useLocation, useParams } from "react-router";
import { HomePage } from "./pages/HomePage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { personalRoutes } from "./portals/personal/routes";

/**
 * 开发环境专属路由（T1.8 渲染开发页）。
 * import.meta.env.DEV 在生产构建中被静态替换为 false，整个 IIFE 连同其中的
 * 动态 import 一起被 tree-shaking 移除——/dev/render 的代码不进入生产产物。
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

/** 用户手感配置页独立加载，生产构建保留入口及原试写地址。 */
const InkFeelPage = lazy(() => import("./pages/InkFeelPage"));
const StudentKernelRunPage = lazy(() =>
  import("./kernel/KernelRunPage").then((m) => ({ default: m.StudentKernelRunPage })),
);
const TeacherKernelRunPage = lazy(() =>
  import("./kernel/KernelRunPage").then((m) => ({ default: m.TeacherKernelRunPage })),
);
const StudentCognitivePage = lazy(() =>
  import("./kernel/KernelStandalonePages").then((m) => ({ default: m.StudentCognitivePage })),
);
const TeacherAuthoringPage = lazy(() =>
  import("./kernel/KernelStandalonePages").then((m) => ({ default: m.TeacherAuthoringPage })),
);

/** 教师端路由（T1.9）：路由级代码分割，登录/设置页与主布局分块加载 */
const teacherRoutes = (() => {
  const SetupPage = lazy(() => import("./pages/teacher/SetupPage"));
  const LoginPage = lazy(() => import("./pages/teacher/LoginPage"));
  const RegisterPage = lazy(() => import("./pages/teacher/RegisterPage"));
  const TeacherLayout = lazy(() => import("./pages/teacher/TeacherLayout"));
  const SettingsPage = lazy(() => import("./pages/teacher/SettingsPage"));
  const LibraryPage = lazy(() => import("./pages/teacher/LibraryPage"));
  const SharedPage = lazy(() => import("./pages/teacher/SharedPage"));
  const ImportPage = lazy(() => import("./pages/teacher/ImportPage"));
  const CoursesPage = lazy(() => import("./pages/teacher/CoursesPage"));
  const CourseEditPage = lazy(() => import("./pages/teacher/CourseEditPage"));
  const StudentsPage = lazy(() => import("./pages/teacher/StudentsPage"));
  const AssignmentsPage = lazy(() => import("./pages/teacher/AssignmentsPage"));
  const DataPage = lazy(() => import("./pages/teacher/DataPage"));
  const AttemptDetailPage = lazy(() =>
    import("./kernel/KernelMigratedPages").then((m) => ({ default: m.KernelTeacherAttemptDetailPage })),
  );
  const PendingMarkQueuePage = lazy(
    () => import("./pages/teacher/PendingMarkQueuePage"),
  );
  const InsightsOverviewPage = lazy(
    () => import("./pages/teacher/InsightsOverviewPage"),
  );
  const StudentHomePage = lazy(() => import("./pages/teacher/StudentHomePage"));
  const InsightsQuestionsPage = lazy(
    () => import("./pages/teacher/InsightsQuestionsPage"),
  );
  const ExportPage = lazy(() => import("./pages/teacher/ExportPage"));
  const ConnectPage = lazy(() => import("./pages/teacher/ConnectPage"));

  /** 布局内的懒加载兜底（骨架级提示即可，布局本身很快） */
  const pageFallback = (
    <p className="p-8 text-sm text-muted-foreground">页面加载中…</p>
  );

  return (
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
        // T2B.6：教师自助注册（注册开关关闭时页面内显示关闭提示）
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
        <Route
          // T2A.2：内容页由资源库页替代，旧路径重定向（外部书签/旧链接兼容）
          path="content"
          element={<Navigate to="/t/library" replace />}
        />
        <Route
          path="library"
          element={
            <Suspense fallback={pageFallback}>
              <LibraryPage />
            </Suspense>
          }
        />
        <Route
          // T2B.7：共享目录（发布 → 浏览 → 导入）
          path="shared"
          element={
            <Suspense fallback={pageFallback}>
              <SharedPage />
            </Suspense>
          }
        />
        <Route
          path="import"
          element={
            <Suspense fallback={pageFallback}>
              <ImportPage />
            </Suspense>
          }
        />
        <Route
          path="courses"
          element={
            <Suspense fallback={pageFallback}>
              <CoursesPage />
            </Suspense>
          }
        />
        <Route
          path="courses/:id"
          element={
            <Suspense fallback={pageFallback}>
              <CourseEditPage />
            </Suspense>
          }
        />
        <Route
          path="students"
          element={
            <Suspense fallback={pageFallback}>
              <StudentsPage />
            </Suspense>
          }
        />
        <Route
          // T-PR1：学生主页（原 T4.2 学生画像迁入；教师端以学生为导航单位）
          path="students/:id"
          element={
            <Suspense fallback={pageFallback}>
              <StudentHomePage />
            </Suspense>
          }
        />
        <Route
          path="assignments"
          element={
            <Suspense fallback={pageFallback}>
              <AssignmentsPage />
            </Suspense>
          }
        />
        <Route
          // T3.1：作答数据页（三视图 + 筛选，侧边栏「数据」入口的落点）
          path="data"
          element={
            <Suspense fallback={pageFallback}>
              <DataPage />
            </Suspense>
          }
        />
        <Route
          // T3.1：作答详情（D7 逐题 + 手写缩略图；draft 亦可用，D5）
          path="data/attempts/:id"
          element={
            <Suspense fallback={pageFallback}>
              <AttemptDetailPage />
            </Suspense>
          }
        />
        <Route
          path="runs/:runId"
          element={
            <Suspense fallback={pageFallback}>
              <TeacherKernelRunPage />
            </Suspense>
          }
        />
        <Route
          path="v3/runs/:runId"
          element={
            <Suspense fallback={pageFallback}>
              <TeacherKernelRunPage />
            </Suspense>
          }
        />
        <Route
          path="authoring"
          element={
            <Suspense fallback={pageFallback}>
              <TeacherAuthoringPage />
            </Suspense>
          }
        />
        <Route
          // T3.2b：待批队列（D4 单题卡片连续批改；数据页头部「待批队列」入口的落点）
          path="data/pending"
          element={
            <Suspense fallback={pageFallback}>
              <PendingMarkQueuePage />
            </Suspense>
          }
        />
        <Route
          // T4.2：学情总览（完成矩阵 + 下节课重点 + 关键计数；侧边栏「学情」落点）
          path="insights"
          element={
            <Suspense fallback={pageFallback}>
              <InsightsOverviewPage />
            </Suspense>
          }
        />
        <Route
          // T-PR1：旧画像路径保留并重定向到学生主页（T2A.2 /t/content 先例）
          path="insights/students/:id"
          element={<StudentHomeRedirect />}
        />
        <Route
          // T4.2：题目视角（正确率/用时/高频错误答案；与总览同筛选）
          path="insights/questions"
          element={
            <Suspense fallback={pageFallback}>
              <InsightsQuestionsPage />
            </Suspense>
          }
        />
        <Route
          // T4.4：导出中心（「导出给 AI」五步向导；学情页/学生主页入口落点，
          // ?studentId= 预填该生；T4.7 起侧边栏「导出」同指此页）
          path="export"
          element={
            <Suspense fallback={pageFallback}>
              <ExportPage />
            </Suspense>
          }
        />
        <Route
          // T4.7（D26）：连接 AI 说明页——MCP 地址 / Token / 通用与
          // Claude Desktop 配置示例；设置页与侧边栏「连接 AI」入口落点
          path="connect"
          element={
            <Suspense fallback={pageFallback}>
              <ConnectPage />
            </Suspense>
          }
        />
        <Route
          path="settings"
          element={
            <Suspense fallback={pageFallback}>
              <SettingsPage />
            </Suspense>
          }
        />
      </Route>
    </>
  );
})();

/** 旧学生画像链接 → 学生主页（replace 重定向，外部书签与旧链接兼容） */
export function StudentHomeRedirect() {
  const { id } = useParams();
  const { search } = useLocation();
  // 旧路径迁移重定向：时间范围 / 课程筛选在 query 里，原样带走（评审 #11725 顺手①）
  return <Navigate to={`/t/students/${id ?? ""}${search}`} replace />;
}

/** 教师端整页加载兜底（懒加载期间） */
function TeacherRouteFallback() {
  return (
    <main
      aria-live="polite"
      className="flex min-h-dvh items-center justify-center bg-background"
    >
      <p className="text-sm text-muted-foreground">页面加载中…</p>
    </main>
  );
}

/**
 * 管理端路由（T2B.6，D19）：独立布局（不套教师端导航）+ 路由守卫
 * （me.isAdmin 否则跳 /t）。页面：概览（含注册开关行）/ 教师管理。
 */
const adminRoutes = (() => {
  const AdminLayout = lazy(() => import("./pages/admin/AdminLayout"));
  const AdminOverviewPage = lazy(
    () => import("./pages/admin/AdminOverviewPage"),
  );
  const AdminTeachersPage = lazy(
    () => import("./pages/admin/AdminTeachersPage"),
  );
  const AdminSharedFilesPage = lazy(
    () => import("./pages/admin/AdminSharedFilesPage"),
  );

  /** 页面级懒加载兜底（与教师端一致） */
  const pageFallback = (
    <p className="p-8 text-sm text-muted-foreground">页面加载中…</p>
  );

  return (
    <Route
      path="/a"
      element={
        <Suspense fallback={<TeacherRouteFallback />}>
          <AdminLayout />
        </Suspense>
      }
    >
      <Route
        index
        element={
          <Suspense fallback={pageFallback}>
            <AdminOverviewPage />
          </Suspense>
        }
      />
      <Route
        path="teachers"
        element={
          <Suspense fallback={pageFallback}>
            <AdminTeachersPage />
          </Suspense>
        }
      />
      <Route
        // T2B.7：共享文件管理（列表/删除任意，含本地文件）
        path="shared-files"
        element={
          <Suspense fallback={pageFallback}>
            <AdminSharedFilesPage />
          </Suspense>
        }
      />
    </Route>
  );
})();

/**
 * 学生端路由（T2.3）：路由级代码分割，登录相关页与学生主布局分块加载。
 * 路由匹配：/s/login、/s/home 等静态段优先于 /s/:token（专属链接令牌为
 * base64url 随机串，不会与保留路径冲突）。
 */
const studentRoutes = (() => {
  const StudentLinkLoginPage = lazy(
    () => import("./pages/student/StudentLinkLoginPage"),
  );
  const StudentLoginPage = lazy(
    () => import("./pages/student/StudentLoginPage"),
  );
  const StudentLayout = lazy(() => import("./pages/student/StudentLayout"));
  const StudentHomePage = lazy(() => import("./pages/student/StudentHomePage"));
  const StudentSettingsPage = lazy(
    () => import("./pages/student/StudentSettingsPage"),
  );
  const StudentAiConnectionPage = lazy(
    () => import("./pages/student/StudentAiConnectionPage"),
  );
  const StudentAssignmentsPage = lazy(
    () => import("./pages/student/StudentAssignmentsPage"),
  );
  const StudentAssignmentAttemptPage = lazy(() =>
    import("./kernel/KernelMigratedPages").then((m) => ({ default: m.KernelStudentAssignmentAttemptPage })),
  );
  const StudentAttemptPage = lazy(() =>
    import("./kernel/KernelMigratedPages").then((m) => ({ default: m.KernelStudentAttemptPage })),
  );
  const StudentCourseUnitPage = lazy(() =>
    import("./kernel/KernelMigratedPages").then((m) => ({ default: m.KernelStudentCourseUnitRunPage })),
  );
  const StudentCoursesPage = lazy(
    () => import("./pages/student/StudentCoursesPage"),
  );
  const StudentCourseDetailPage = lazy(
    () => import("./pages/student/StudentCourseDetailPage"),
  );
  const StudentLecturesPage = lazy(
    () => import("./pages/student/StudentLecturesPage"),
  );
  const StudentLectureViewPage = lazy(
    () => import("./pages/student/StudentLectureViewPage"),
  );
  const StudentLessonLandingPage = lazy(
    () => import("./pages/student/StudentLessonLandingPage"),
  );
  const StudentLessonRunPage = lazy(() =>
    import("./kernel/KernelMigratedPages").then((m) => ({ default: m.KernelStudentLessonRunPage })),
  );
  const StudentRecordsPage = lazy(
    () => import("./pages/student/StudentRecordsPage"),
  );
  const StudentReportsPage = lazy(
    () => import("./pages/student/StudentReportsPage"),
  );
  const StudentWrongQuestionsPage = lazy(
    () => import("./pages/student/StudentWrongQuestionsPage"),
  );
  const StudentMemosPage = lazy(
    () => import("./pages/student/StudentMemosPage"),
  );
  const MemoSourcePage = lazy(() => import("./features/memos/MemoSourcePage"));
  const StudentQuestionNotebookPage = lazy(
    () => import("./pages/student/StudentQuestionNotebookPage"),
  );

  const pageFallback = (
    <p className="p-8 text-sm text-muted-foreground">页面加载中…</p>
  );

  return (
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
        <Route
          path="settings"
          element={
            <Suspense fallback={pageFallback}>
              <StudentSettingsPage />
            </Suspense>
          }
        />
        <Route
          path="settings/ink-feel"
          element={
            <Suspense fallback={pageFallback}>
              <InkFeelPage embedded />
            </Suspense>
          }
        />
        {/* SAI-18:连接 AI(学生布局登录守卫之内,同手写手感页) */}
        <Route
          path="settings/ai"
          element={
            <Suspense fallback={pageFallback}>
              <StudentAiConnectionPage />
            </Suspense>
          }
        />
        <Route
          path="home"
          element={
            <Suspense fallback={pageFallback}>
              <StudentHomePage />
            </Suspense>
          }
        />
        <Route
          path="assignments"
          element={
            <Suspense fallback={pageFallback}>
              <StudentAssignmentsPage />
            </Suspense>
          }
        />
        <Route
          path="assignments/:id"
          element={
            <Suspense fallback={pageFallback}>
              <StudentAssignmentAttemptPage />
            </Suspense>
          }
        />
        <Route
          path="attempts/:attemptId"
          element={
            <Suspense fallback={pageFallback}>
              <StudentAttemptPage />
            </Suspense>
          }
        />
        <Route
          path="courses"
          element={
            <Suspense fallback={pageFallback}>
              <StudentCoursesPage />
            </Suspense>
          }
        />
        <Route
          path="courses/:id"
          element={
            <Suspense fallback={pageFallback}>
              <StudentCourseDetailPage />
            </Suspense>
          }
        />
        <Route
          path="courses/:id/units/:unitId"
          element={
            <Suspense fallback={pageFallback}>
              <StudentCourseUnitPage />
            </Suspense>
          }
        />
        <Route
          path="lectures"
          element={
            <Suspense fallback={pageFallback}>
              <StudentLecturesPage />
            </Suspense>
          }
        />
        <Route
          path="lectures/:id"
          element={
            <Suspense fallback={pageFallback}>
              <StudentLectureViewPage />
            </Suspense>
          }
        />
        <Route
          path="lectures/:id/lesson"
          element={
            <Suspense fallback={pageFallback}>
              <StudentLessonLandingPage />
            </Suspense>
          }
        />
        <Route
          path="lectures/:id/lesson/run"
          element={
            <Suspense fallback={pageFallback}>
              <StudentLessonRunPage />
            </Suspense>
          }
        />
        <Route
          path="reports"
          element={
            <Suspense fallback={pageFallback}>
              <StudentReportsPage />
            </Suspense>
          }
        />
        <Route
          path="reports/:id"
          element={
            <Suspense fallback={pageFallback}>
              <StudentReportsPage />
            </Suspense>
          }
        />
        <Route
          path="records"
          element={
            <Suspense fallback={pageFallback}>
              <StudentRecordsPage />
            </Suspense>
          }
        />
        <Route
          // 2026-10 IA 调整：错题本升为一级路由（D11 跨来源聚合；
          // 顶栏导航与首页概览卡的入口落点）
          path="wrong"
          element={
            <Suspense fallback={pageFallback}>
              <StudentWrongQuestionsPage />
            </Suspense>
          }
        />
        <Route
          // 旧路径重定向（书签/历史链接不 404）
          path="records/wrong"
          element={<Navigate to="/s/wrong" replace />}
        />
        <Route
          // 模块 5 第一步：随笔记录端（默认仅本人；浮动「随手记」在布局层）
          path="memos"
          element={
            <Suspense fallback={pageFallback}>
              <StudentMemosPage />
            </Suspense>
          }
        />
        <Route
          path="memos/:memoId/source"
          element={
            <Suspense fallback={pageFallback}>
              <MemoSourcePage />
            </Suspense>
          }
        />
        <Route
          // T6R.15：题目笔记本（按题聚合跨来源已交卷轮次——原稿/订正/补充稿
          // 历史对照；结果页题卡「本题历史」链接的落点）
          path="notebook/:questionId"
          element={
            <Suspense fallback={pageFallback}>
              <StudentQuestionNotebookPage />
            </Suspense>
          }
        />
        <Route
          path="runs/:runId"
          element={
            <Suspense fallback={pageFallback}>
              <StudentKernelRunPage />
            </Suspense>
          }
        />
        <Route
          path="v3/runs/:runId"
          element={
            <Suspense fallback={pageFallback}>
              <StudentKernelRunPage />
            </Suspense>
          }
        />
        <Route
          path="cognitive"
          element={
            <Suspense fallback={pageFallback}>
              <StudentCognitivePage />
            </Suspense>
          }
        />
      </Route>
    </>
  );
})();

/** 个人学习账号公开页（模块 0）：登录 / 邀请码注册；登录后走学生端与教师端既有布局 */
/** 学生端整页加载兜底（懒加载期间） */
function StudentRouteFallback() {
  return (
    <main
      aria-live="polite"
      className="flex min-h-dvh items-center justify-center bg-background"
    >
      <p className="text-sm text-muted-foreground">页面加载中…</p>
    </main>
  );
}

/** 顶层路由。学生端（/s/*，T2.3）与教师端（/t）、管理端（/a，T2B.6）、个人账号公开页（/p，模块 0）分区扩展 */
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
