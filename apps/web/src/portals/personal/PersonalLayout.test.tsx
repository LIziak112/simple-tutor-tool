import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PendingMarkCard, PersonalSessionData } from "@tutor/contract";
import { useEffect, useState } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { useStudentWorkspace } from "@/features/student/student-workspace-layout";
import { useSettingsNavigation } from "@/features/teacher-settings/settings-navigation";
import { ApiError } from "@/lib/api-response";
import { ConnectPage } from "@/pages/teacher/ConnectPage";
import {
  createTestRuntime,
  TestPortalProvider,
  testClientServices,
} from "@/test/portal-fixture";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@/test/render-with-portal";
import { createPortalRoutes } from "../routes";
import PersonalLayout from "./PersonalLayout";
import { personalRoutes } from "./routes";

vi.mock("@/features/student/use-learner-bindings", () => ({
  useLearnerBindings: vi.fn(),
}));
vi.mock("@/features/ink/use-ink-profiles", () => ({
  useBindInkProfiles: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

function makePendingStub(index: number): PendingMarkCard {
  return {
    sourceType: "course",
    courseId: "33333333-3333-4333-8333-333333333333",
    courseName: "初一数学",
    assignmentId: null,
    assignmentTitle: null,
    unitId: "u_1",
    unitTitle: "有理数",
    attemptNo: 1,
    id: `deliv_${index}:response`,
    responseId: `88888888-8888-4888-8888-88888888888${index}`,
    attemptId: "99999999-9999-4999-8999-999999999991",
    runId: `run_${index}`,
    questionId: `q_${index}`,
    nodeId: `node_${index}`,
    deliveryId: `deliv_${index}`,
    slotId: "response",
    targetUnitId: "auto_response",
    studentId: "11111111-1111-4111-8111-111111111111",
    studentName: "张三",
    type: "response",
    difficulty: 1,
    knowledge: [],
    stemMd: "简答题",
    answerText: "作答",
    answers: null,
    ink: null,
    hasScratch: false,
    scratchEvidence: { state: "none" },
    activeSec: 10,
    hintsUsed: 0,
    changeCount: 0,
    submittedAt: "2026-12-05T10:00:00.000Z",
  };
}
const pair: PersonalSessionData = {
  student: {
    id: "s",
    displayName: "个人学习者",
    loginName: "personal",
    linkEnabled: false,
    passwordEnabled: false,
    accountKind: "personal",
  },
  teacher: {
    id: "t",
    loginName: "personal",
    isAdmin: false,
    accountKind: "personal",
    createdAt: "2026-01-01T00:00:00Z",
  },
};
function DirtySettingsSample() {
  const navigation = useSettingsNavigation();
  const [registered, setRegistered] = useState(false);
  const setDraft = navigation?.setDraft;
  useEffect(() => {
    if (!setDraft) throw new Error("管理设置样本缺少离开保护");
    setDraft("test", { dirty: true, discard: () => {} });
    setRegistered(true);
  }, [setDraft]);
  // 标签随注册状态提交，避免把首次挂载的正文当作已登记的未保存草稿。
  return <p>{registered ? "未保存设置样本" : "正在登记设置样本"}</p>;
}
function WorkspaceSample() {
  useStudentWorkspace();
  return <p>专用作答工作区</p>;
}
function LoginDestination() {
  const location = useLocation();
  return (
    <>
      <p>个人登录页</p>
      <output data-testid="login-path">
        {location.pathname + location.search + location.hash}
      </output>
    </>
  );
}
function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="current-location">
      {location.pathname + location.search + location.hash}
    </output>
  );
}
function createMockClients(unauthorized = false, pendingTotal = 0) {
  const check = vi.fn(async () => (unauthorized ? null : pair));
  const logout = vi.fn(async () => ({ paired: true }));
  const teacherToken = vi.fn();
  const pendingMarks = vi.fn(async () => ({
    marks: Array.from({ length: pendingTotal }, (_, i) =>
      makePendingStub(i + 1),
    ),
  }));
  const clients = {
    ...testClientServices,
    fetchStudentMe: vi.fn(async () => {
      if (unauthorized) throw new ApiError("UNAUTHORIZED", "请登录", 401);
      return pair.student;
    }),
    fetchTeacherMe: vi.fn(async () => {
      if (unauthorized) throw new ApiError("UNAUTHORIZED", "请登录", 401);
      return pair.teacher;
    }),
    checkPersonalSessionApi: check,
    logoutPersonalApi: logout,
    fetchApiToken: teacherToken,
    fetchPendingMarksApi: pendingMarks,
    fetchStudentAiQueueSummaryApi: vi.fn(async () => ({
      pendingCount: 2,
      processingCount: 1,
      unreadReplyCount: 4,
    })),
  };
  return { clients, check, logout, teacherToken, pendingMarks };
}
function setup(entry = "/p/learn/home", unauthorized = false, pendingTotal = 0) {
  const { clients, check, logout, teacherToken, pendingMarks } =
    createMockClients(unauthorized, pendingTotal);
  function Host() {
    const location = useLocation();
    const management = location.pathname.startsWith("/p/manage");
    return (
      <TestPortalProvider
        runtime={createTestRuntime({
          portal: "personal",
          view: management ? "management" : "learning",
          subject: {
            type: management ? "teacher" : "student",
            id: management ? "t" : "s",
          },
          clients,
          routes: createPortalRoutes("personal"),
        })}
      >
        <Routes>
          <Route path="/p/learn" element={<PersonalLayout />}>
            <Route path="attempts/:id" element={<WorkspaceSample />} />
            <Route path="*" element={<p>个人学习内容</p>} />
          </Route>
          <Route path="/p/manage" element={<PersonalLayout />}>
            <Route path="settings" element={<DirtySettingsSample />} />
            <Route path="connect" element={<ConnectPage />} />
            <Route path="*" element={<p>个人管理内容</p>} />
          </Route>
          <Route path="/p/login" element={<LoginDestination />} />
          <Route path="/" element={<p>身份选择首页</p>} />
        </Routes>
      </TestPortalProvider>
    );
  }
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
          },
        })
      }
    >
      <MemoryRouter initialEntries={[entry]}>
        <Host />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { check, logout, teacherToken, pendingMarks };
}

function setupRealPersonalRoutes(entry: string, unauthorized: boolean) {
  const { clients } = createMockClients(unauthorized, 0);
  vi.stubGlobal("fetch", async () =>
    Response.json({
      ok: true,
      data: {
        items: [],
        courses: [],
        lectures: [],
        records: [],
        questions: [],
      },
    }),
  );
  function Host() {
    const location = useLocation();
    const management = location.pathname.startsWith("/p/manage");
    return (
      <TestPortalProvider
        runtime={createTestRuntime({
          portal: "personal",
          view: management ? "management" : "learning",
          subject: unauthorized
            ? null
            : {
                type: management ? "teacher" : "student",
                id: management ? "t" : "s",
              },
          accountKind: "personal",
          clients,
          routes: createPortalRoutes("personal"),
        })}
      >
        <LocationProbe />
        <Routes>
          {personalRoutes}
          <Route path="/p/login" element={<LoginDestination />} />
        </Routes>
      </TestPortalProvider>
    );
  }
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
          },
        })
      }
    >
      <MemoryRouter initialEntries={[entry]}>
        <Host />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it("独立个人壳裁剪班级入口，切换前核验双会话，不显示教师导航", async () => {
  const { check } = setup();
  const learn = await screen.findByRole("navigation", { name: "个人学习导航" });
  expect(within(learn).getByRole("link", { name: "课程" })).toHaveAttribute(
    "href",
    "/p/learn/courses",
  );
  expect(
    within(learn).queryByRole("link", { name: "我的作业" }),
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "切换到管理视角" }));
  const manage = await screen.findByRole("navigation", {
    name: "个人管理导航",
  });
  expect(within(manage).getByRole("link", { name: "资源库" })).toHaveAttribute(
    "href",
    "/p/manage/library",
  );
  for (const name of ["学生", "作业", "连接 AI"])
    expect(
      within(manage).queryByRole("link", { name }),
    ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("navigation", { name: "教师端导航" }),
  ).not.toBeInTheDocument();
  expect(check).toHaveBeenCalledWith("student");
  expect(check).toHaveBeenCalledWith("teacher");
});
it("个人退出失败保留内容并可重试，成功结束个人会话返回登录", async () => {
  const { logout } = setup();
  await screen.findByText("个人学习内容");
  logout.mockRejectedValueOnce(new Error("退出失败，请重试"));
  fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "退出失败，请重试",
  );
  expect(screen.getByText("个人学习内容")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
  await waitFor(() => expect(screen.getByText("个人登录页")).toBeVisible());
  expect(logout).toHaveBeenCalledTimes(2);
  expect(logout).toHaveBeenCalledWith("student");
});

it("个人作答复用专用工作区，卸载前隐藏普通门户导航", async () => {
  setup("/p/learn/attempts/a");
  await screen.findByText("专用作答工作区");
  await waitFor(() =>
    expect(
      screen.queryByRole("navigation", { name: "个人学习导航" }),
    ).not.toBeInTheDocument(),
  );
});

it("个人管理401复用认证守卫并保留业务查询和hash", async () => {
  setup("/p/manage/library?folder=f#q2", true);
  expect(await screen.findByTestId("login-path")).toHaveTextContent(
    "/p/login?returnTo=%2Fp%2Fmanage%2Flibrary%3Ffolder%3Df%23q2",
  );
});

for (const view of ["学习", "管理"] as const) {
  it(`个人${view}视角有「切换身份」：回首页选身份，不退出个人会话`, async () => {
    const { logout } = setup(
      view === "学习" ? "/p/learn/home" : "/p/manage/library",
    );
    await screen.findByText(`个人${view}内容`);
    const link = screen.getByRole("link", { name: "切换身份" });
    expect(link).toHaveAttribute("href", "/");
    fireEvent.click(link);
    expect(await screen.findByText("身份选择首页")).toBeVisible();
    expect(logout).not.toHaveBeenCalled();
  });
}

it("管理未保存设置保护顶栏切换身份", async () => {
  setup("/p/manage/settings");
  await screen.findByText("未保存设置样本");
  fireEvent.click(screen.getByRole("link", { name: "切换身份" }));
  expect(
    await screen.findByRole("dialog", { name: "放弃未保存的更改？" }),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
  expect(screen.getByText("未保存设置样本")).toBeVisible();
  fireEvent.click(screen.getByRole("link", { name: "切换身份" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "放弃更改并离开" }),
  );
  expect(await screen.findByText("身份选择首页")).toBeVisible();
});

for (const action of ["资源库", "切换到学习视角", "退出登录"]) {
  it(`管理未保存设置保护顶栏${action}`, async () => {
    const { logout, check } = setup("/p/manage/settings");
    await screen.findByText("未保存设置样本");
    const checked = check.mock.calls.length;
    fireEvent.click(
      screen.getByRole(action === "资源库" ? "link" : "button", {
        name: action,
      }),
    );
    expect(
      await screen.findByRole("dialog", { name: "放弃未保存的更改？" }),
    ).toBeVisible();
    expect(logout).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(checked);
    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    expect(screen.getByText("未保存设置样本")).toBeVisible();
    fireEvent.click(
      screen.getByRole(action === "资源库" ? "link" : "button", {
        name: action,
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "放弃更改并离开" }),
    );
    if (action === "退出登录") await screen.findByText("个人登录页");
    else
      await screen.findByText(
        action === "资源库" ? "个人管理内容" : "个人学习内容",
      );
  });
}
it("普通个人学习页保留助教队列入口，且学习视角零待批接口请求", async () => {
  const { pendingMarks } = setup("/p/learn/home", false, 3);
  await screen.findByText("个人学习内容");
  expect(
    await screen.findByRole("button", { name: "助教队列：待处理 3，新回复 4" }),
  ).toBeVisible();
  expect(pendingMarks).not.toHaveBeenCalled();
  expect(screen.queryByRole("link", { name: /待批主观题/ })).toBeNull();
});

it("个人管理视角有待批题时展示侧边栏角标与顶栏直达入口，0 题时不渲染角标", async () => {
  const { pendingMarks } = setup("/p/manage/data/pending", false, 3);
  const manage = await screen.findByRole("navigation", {
    name: "个人管理导航",
  });
  const dataLink = within(manage).getByRole("link", { name: "作答记录" });
  expect(dataLink).toHaveAttribute("aria-current", "page");
  expect(await within(dataLink).findByText("3")).toBeVisible();
  expect(pendingMarks).toHaveBeenCalledTimes(1);

  const quickLink = await screen.findByRole("link", {
    name: "待批主观题 3 题",
  });
  expect(quickLink).toHaveAttribute("href", "/p/manage/data/pending");
  expect(quickLink).toHaveTextContent("待批 3");
  expect(screen.getByText("待批队列")).toBeVisible();
});

it("个人管理连接AI只给配对学习指路，不读取教师token", async () => {
  const { teacherToken } = setup("/p/manage/connect");
  const button = await screen.findByRole("button", {
    name: "去学习视角管理 AI 连接",
  });
  expect(screen.getByText(/个人账号只有一枚 AI 连接 Token/)).toBeVisible();
  expect(teacherToken).not.toHaveBeenCalled();
  fireEvent.click(button);
  await screen.findByText("个人学习内容");
  expect(teacherToken).not.toHaveBeenCalled();
});

it("未登录访问个人门户根路径 /p 经真实守卫重定向到 /p/login?returnTo=%2Fp%2Flearn%2Fhome", async () => {
  setupRealPersonalRoutes("/p", true);
  expect(await screen.findByTestId("login-path")).toHaveTextContent(
    "/p/login?returnTo=%2Fp%2Flearn%2Fhome",
  );
});

it("已登录个人双会话访问根路径 /p 自动跳转至 /p/learn/home 并挂载个人学习导航", async () => {
  setupRealPersonalRoutes("/p", false);
  await screen.findByRole("navigation", { name: "个人学习导航" });
  expect(screen.getByTestId("current-location")).toHaveTextContent(
    "/p/learn/home",
  );
});
