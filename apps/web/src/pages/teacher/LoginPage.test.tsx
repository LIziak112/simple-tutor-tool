import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  StudentListData,
  StudentSummary,
  TeacherStatusData,
} from "@tutor/contract";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import {
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import type { ApiServices } from "@/features/runtime/ports/api-services";
import { ApiError } from "@/lib/api-response";
import { testClientServices } from "@/test/portal-fixture";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@/test/render-with-portal";
import { LoginPage } from "./LoginPage";

/**
 * /t/login 登录表单测试（T2B.2：「登录名 + 密码」双字段）：
 * 登录名（D2 字符集）与密码的本地校验提示、账号停用（ACCOUNT_DISABLED）等
 * 服务端错误文案展示、成功登录后 localStorage 记住登录名供下次预填。
 */

let mockedFetchTeacherStatus: MockInstance<ApiServices["fetchTeacherStatus"]>;
let mockedLoginTeacher: MockInstance<ApiServices["loginTeacher"]>;
let mockedFetchStudents: MockInstance<ApiServices["fetchStudentsApi"]>;

function makeStudentSummary(
  id: string,
  overrides: Partial<StudentSummary> = {},
): StudentSummary {
  return {
    id,
    displayName: id,
    loginName: id,
    linkEnabled: true,
    passwordEnabled: true,
    hasPassword: false,
    linkToken: "tok",
    note: null,
    archived: false,
    createdAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

function CurrentPath() {
  return <output aria-label="当前路径">{useLocation().pathname}</output>;
}
function renderLoginPage(
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
  initialEntry = "/t/login",
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <CurrentPath />
        <Routes>
          <Route path="/t/login" element={<LoginPage />} />
          <Route
            path="/t/setup"
            element={<p data-testid="teacher-setup">初始化</p>}
          />
          <Route path="/t" element={<p data-testid="teacher-home">教师端</p>} />
          <Route path="/a" element={<p data-testid="admin-home">管理端</p>} />
          <Route
            path="/t/students"
            element={<p data-testid="students-list">学生列表</p>}
          />
          <Route
            path="/t/students/:id"
            element={<p data-testid="student-home">学生主页</p>}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  // 默认场景：教师已设置（登录页正常展示）
  mockedFetchTeacherStatus = vi
    .spyOn(testClientServices, "fetchTeacherStatus")
    .mockResolvedValue({
      hasTeacher: true,
      registrationOpen: false,
      personalRegistrationOpen: false,
    });
  vi.spyOn(testClientServices, "setupTeacher").mockImplementation(
    () => new Promise(() => undefined),
  );
  mockedLoginTeacher = vi
    .spyOn(testClientServices, "loginTeacher")
    .mockImplementation(() => new Promise(() => undefined));
  vi.spyOn(testClientServices, "logoutTeacher").mockResolvedValue(null);
  vi.spyOn(testClientServices, "fetchTeacherMe").mockImplementation(
    () => new Promise(() => undefined),
  );
  // Web-4 落点解析的默认场景：空学生名单 → 学生列表
  mockedFetchStudents = vi
    .spyOn(testClientServices, "fetchStudentsApi")
    .mockResolvedValue({ students: [] });
});

describe("LoginPage 表单校验", () => {
  it("登录名为空提交时提示「登录名至少需要 2 个字符」，且不发起请求", async () => {
    renderLoginPage();
    await waitFor(() => {
      expect(screen.getByLabelText("登录名")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "1234abcd" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "登录名至少需要 2 个字符",
    );
    expect(mockedLoginTeacher).not.toHaveBeenCalled();
  });

  it("登录名含非法字符（空格/斜杠）时提示字符集规则，且不发起请求", async () => {
    renderLoginPage();
    await waitFor(() => {
      expect(screen.getByLabelText("登录名")).toBeInTheDocument();
    });

    for (const bad of ["张 三", "a/b"]) {
      fireEvent.change(screen.getByLabelText("登录名"), {
        target: { value: bad },
      });
      fireEvent.click(screen.getByRole("button", { name: "登录" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "登录名只能包含中文、字母、数字、下划线或连字符",
      );
    }
    expect(mockedLoginTeacher).not.toHaveBeenCalled();
  });

  it("密码为空提交时提示「请输入密码」，且不发起请求", async () => {
    renderLoginPage();
    await waitFor(() => {
      expect(screen.getByLabelText("密码")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText("登录名"), {
      target: { value: "teacher" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("请输入密码");
    expect(mockedLoginTeacher).not.toHaveBeenCalled();
  });
});

describe("LoginPage 服务端错误文案", () => {
  it("账号停用（403 ACCOUNT_DISABLED）时展示服务端文案", async () => {
    mockedLoginTeacher.mockRejectedValue(
      new ApiError("ACCOUNT_DISABLED", "账号已被停用，请联系管理员", 403),
    );
    renderLoginPage();
    await waitFor(() => {
      expect(screen.getByLabelText("登录名")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText("登录名"), {
      target: { value: "teacher" },
    });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "1234abcd" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "账号已被停用，请联系管理员",
    );
  });

  it("凭证错误（401 INVALID_CREDENTIALS）时展示统一口径文案", async () => {
    mockedLoginTeacher.mockRejectedValue(
      new ApiError("INVALID_CREDENTIALS", "登录名或密码不正确", 401),
    );
    renderLoginPage();
    await waitFor(() => {
      expect(screen.getByLabelText("登录名")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText("登录名"), {
      target: { value: "teacher" },
    });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "wrong-pass" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "登录名或密码不正确",
    );
  });
});

describe("LoginPage 记住登录名（localStorage 预填）", () => {
  it("成功登录后写入 localStorage 并进入教师端", async () => {
    mockedLoginTeacher.mockResolvedValue({
      id: "t1",
      loginName: "王老师",
      accountKind: "class",
      isAdmin: false,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    renderLoginPage();
    await waitFor(() => {
      expect(screen.getByLabelText("登录名")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText("登录名"), {
      target: { value: "王老师" },
    });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "1234abcd" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    // Web-4：空学生名单 → 落学生列表（不再落 /t 首页）
    await waitFor(() => {
      expect(screen.getByTestId("students-list")).toBeInTheDocument();
    });
    // TanStack Query v5 的 mutationFn 会附带第二个 context 参数，只断言首个参数
    expect(mockedLoginTeacher.mock.calls[0]?.[0]).toEqual({
      loginName: "王老师",
      password: "1234abcd",
    });
    expect(window.localStorage.getItem("tutor:teacher-login-name")).toBe(
      "王老师",
    );
  });

  it("登录失败不写入 localStorage（避免记住敲错的登录名）", async () => {
    mockedLoginTeacher.mockRejectedValue(
      new ApiError("INVALID_CREDENTIALS", "登录名或密码不正确", 401),
    );
    renderLoginPage();
    await waitFor(() => {
      expect(screen.getByLabelText("登录名")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText("登录名"), {
      target: { value: "teacher" },
    });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "wrong-pass" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await screen.findByRole("alert");

    expect(window.localStorage.getItem("tutor:teacher-login-name")).toBeNull();
  });

  it("再次进入登录页时用 localStorage 预填登录名", async () => {
    window.localStorage.setItem("tutor:teacher-login-name", "王老师");
    renderLoginPage();
    await waitFor(() => {
      expect(screen.getByLabelText("登录名")).toBeInTheDocument();
    });
    expect(screen.getByLabelText("登录名")).toHaveValue("王老师");
  });
});

describe("LoginPage 登录后落点（T-PR4 Web-4）", () => {
  async function submitLogin(): Promise<void> {
    await waitFor(() => {
      expect(screen.getByLabelText("登录名")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText("登录名"), {
      target: { value: "王老师" },
    });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "1234abcd" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
  }

  function mockSuccessfulLogin(): void {
    mockedLoginTeacher.mockResolvedValue({
      id: "t1",
      loginName: "王老师",
      accountKind: "class",
      isAdmin: false,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  }

  it("名下恰 1 名未归档学生 → 登录后直接落到该生学生主页", async () => {
    mockSuccessfulLogin();
    mockedFetchStudents.mockResolvedValue({
      students: [
        makeStudentSummary("stu-solo", {
          displayName: "独苗",
          loginName: "solo",
        }),
      ],
    });
    renderLoginPage();
    await submitLogin();
    expect(await screen.findByTestId("student-home")).toBeInTheDocument();
  });

  it("学生列表取失败 → 回落学生列表（不阻塞登录，localStorage 照常记住）", async () => {
    mockSuccessfulLogin();
    mockedFetchStudents.mockRejectedValue(new Error("network"));
    renderLoginPage();
    await submitLogin();
    expect(await screen.findByTestId("students-list")).toBeInTheDocument();
    expect(window.localStorage.getItem("tutor:teacher-login-name")).toBe(
      "王老师",
    );
  });
});

describe("LoginPage 注册入口（T2B.6：按 status.registrationOpen 显示）", () => {
  it("开关开：显示「没有账号？注册」链接指向 /t/register", async () => {
    mockedFetchTeacherStatus.mockResolvedValue({
      hasTeacher: true,
      registrationOpen: true,
      personalRegistrationOpen: false,
    });
    renderLoginPage();
    const link = await screen.findByRole("link", { name: "注册" });
    expect(link).toHaveAttribute("href", "/t/register");
  });

  it("开关关：不显示注册入口", async () => {
    mockedFetchTeacherStatus.mockResolvedValue({
      hasTeacher: true,
      registrationOpen: false,
      personalRegistrationOpen: false,
    });
    renderLoginPage();
    await waitFor(() => {
      expect(screen.getByLabelText("登录名")).toBeInTheDocument();
    });
    expect(
      screen.queryByRole("link", { name: "注册" }),
    ).not.toBeInTheDocument();
  });
});

describe("LoginPage 管理端身份与首帧非阻塞水合", () => {
  it("访问 /t/login?returnTo=%2Fa 时展示管理端登录标题、底栏高亮管理端，管理员登录成功后落点 /a", async () => {
    mockedLoginTeacher.mockResolvedValue({
      id: "admin-1",
      loginName: "admin",
      accountKind: "class",
      isAdmin: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    renderLoginPage(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      "/t/login?returnTo=%2Fa",
    );

    expect(
      screen.getByRole("heading", { name: "管理端登录" }),
    ).toBeInTheDocument();
    const nav = within(
      screen.getByRole("navigation", { name: "切换登录端口" }),
    );
    expect(nav.getByRole("link", { name: "管理端" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    fireEvent.change(screen.getByLabelText("登录名"), {
      target: { value: "admin" },
    });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "1234abcd" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByTestId("admin-home")).toBeInTheDocument();
    expect(screen.getByLabelText("当前路径")).toHaveTextContent("/a");
  });

  it("fetchTeacherStatus 挂起期间首帧直出登录表单不坍缩为加载矮卡，解析 hasTeacher=false 后重定向 /t/setup", async () => {
    let resolveStatus: (data: TeacherStatusData) => void = () => {};
    mockedFetchTeacherStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
    );

    renderLoginPage();

    expect(
      screen.getByRole("heading", { name: "教师登录" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("登录名")).toBeInTheDocument();
    expect(screen.getByLabelText("密码")).toBeInTheDocument();
    expect(
      screen.queryByText("正在检查初始状态…"),
    ).not.toBeInTheDocument();

    await act(async () => {
      resolveStatus({
        hasTeacher: false,
        registrationOpen: false,
        personalRegistrationOpen: false,
      });
    });

    expect(await screen.findByTestId("teacher-setup")).toBeInTheDocument();
    expect(screen.getByLabelText("当前路径")).toHaveTextContent("/t/setup");
  });
});

it("异步落点等待时外部B替换，不消费旧A成功结果导航", async () => {
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  mockedLoginTeacher.mockResolvedValue({
    id: "teacher-a",
    loginName: "teacher-a",
    isAdmin: false,
    accountKind: "class",
    createdAt: "2026-01-01",
  });
  let release: (data: StudentListData) => void = () => {};
  mockedFetchStudents.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  renderLoginPage(cache);
  fireEvent.change(await screen.findByLabelText("登录名"), {
    target: { value: "teacher-a" },
  });
  fireEvent.change(screen.getByLabelText("密码"), {
    target: { value: "1234abcd" },
  });
  fireEvent.click(screen.getByRole("button", { name: "登录" }));
  await waitFor(() => expect(mockedFetchStudents).toHaveBeenCalled());
  await act(async () => {
    cache.setQueryData(["teacher", "me"], { id: "teacher-b" });
    cache.setQueryData(["teacher", "private-b"], "B");
    release({ students: [makeStudentSummary("student-of-a")] });
  });
  expect(await screen.findByRole("alert")).toHaveTextContent("账号状态已变化");
  expect(screen.queryByTestId("student-home")).not.toBeInTheDocument();
  expect(screen.queryByTestId("students-list")).not.toBeInTheDocument();
  expect(cache.getQueryData(["teacher", "me"])).toEqual({ id: "teacher-b" });
  expect(cache.getQueryData(["teacher", "private-b"])).toBe("B");
});

it("同页第二次登录B后旧A异步落点不能借B凭据导航", async () => {
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  mockedLoginTeacher
    .mockResolvedValueOnce({
      id: "teacher-a",
      loginName: "teacher-a",
      accountKind: "class",
      isAdmin: false,
      createdAt: "2026-01-01",
    })
    .mockResolvedValueOnce({
      id: "teacher-b",
      loginName: "teacher-b",
      accountKind: "class",
      isAdmin: false,
      createdAt: "2026-01-01",
    });
  let releaseA: (value: StudentListData) => void = () => {},
    releaseB: (value: StudentListData) => void = () => {};
  mockedFetchStudents
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseA = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseB = resolve;
        }),
    );
  renderLoginPage(cache);
  fireEvent.change(await screen.findByLabelText("登录名"), {
    target: { value: "teacher-a" },
  });
  fireEvent.change(screen.getByLabelText("密码"), {
    target: { value: "1234abcd" },
  });
  fireEvent.click(screen.getByRole("button", { name: "登录" }));
  await waitFor(() =>
    expect(mockedFetchStudents).toHaveBeenCalledTimes(1),
  );
  fireEvent.change(await screen.findByLabelText("登录名"), {
    target: { value: "teacher-b" },
  });
  fireEvent.click(screen.getByRole("button", { name: "登录" }));
  await waitFor(() =>
    expect(mockedFetchStudents).toHaveBeenCalledTimes(2),
  );
  await act(async () => releaseA({ students: [makeStudentSummary("a-student")] }));
  expect(screen.getByLabelText("当前路径")).toHaveTextContent("/t/login");
  expect(cache.getQueryData<{ id: string }>(["teacher", "me"])?.id).toBe(
    "teacher-b",
  );
  await act(async () => releaseB({ students: [makeStudentSummary("b-student")] }));
  await waitFor(() =>
    expect(screen.getByLabelText("当前路径")).toHaveTextContent(
      "/t/students/b-student",
    ),
  );
});
