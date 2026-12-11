import type { StudentMeData } from "@tutor/contract";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  fetchPublicSession,
  fetchStudentMe,
  loginStudentApi,
} from "@/test/api-mock-seam";
import { act, fireEvent, screen, waitFor } from "@/test/render-with-portal";
import { renderWithStudentRoutes } from "@/test/student-routes";
import StudentLoginPage from "./StudentLoginPage";

/**
 * 学生密码登录页组件测试（T2.3 + PR-D 零 401 公开会话探测）：
 * 冷启动通过 GET /api/public/session 判断已登录态而零 /api/student/me 401，
 * 登录成功跳 /s/home、失败按错误码提示、已登录访问直接跳走。
 */

vi.mock("@/test/api-mock-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/test/api-mock-seam")>();
  return {
    ...actual,
    loginStudentApi: vi.fn(),
    fetchPublicSession: vi.fn(),
    fetchStudentMe: vi.fn(),
    fetchStudentAssignmentsApi: vi.fn(async () => ({ assignments: [] })),
    fetchStudentCoursesApi: vi.fn(async () => ({ courses: [] })),
    fetchStudentLecturesApi: vi.fn(async () => ({ lectures: [] })),
  };
});

const mockedLogin = vi.mocked(loginStudentApi);
const mockedPublicSession = vi.mocked(fetchPublicSession);
const mockedMe = vi.mocked(fetchStudentMe);

const STUDENT: StudentMeData = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "张三",
  loginName: "张三",
  linkEnabled: true,
  passwordEnabled: true,
  accountKind: "class",
};

function renderPage(initialPath = "/s/login") {
  return renderWithStudentRoutes({
    initialPath,
    routePath: "/s/login",
    element: <StudentLoginPage />,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedPublicSession.mockResolvedValue({ teacher: null, student: null });
});

describe("StudentLoginPage", () => {
  it("未登录时通过零 401 公开快照显示登录表单（不调用 fetchStudentMe）", async () => {
    renderPage();
    expect(await screen.findByLabelText("登录名")).toBeInTheDocument();
    expect(screen.getByLabelText("密码")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "登录" })).toBeInTheDocument();
    expect(mockedPublicSession).toHaveBeenCalledTimes(1);
    expect(mockedMe).not.toHaveBeenCalled();
  });

  it("登录成功跳转 /s/home", async () => {
    mockedLogin.mockResolvedValue(STUDENT);
    renderPage();

    fireEvent.change(await screen.findByLabelText("登录名"), {
      target: { value: "张三" },
    });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "stu-pass-6" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    await waitFor(() => {
      expect(screen.getByTestId("route-stub")).toHaveTextContent("学生首页");
    });
    expect(mockedLogin).toHaveBeenCalledWith({
      loginName: "张三",
      password: "stu-pass-6",
    });
  });

  it("凭证错误显示统一口径中文提示（防枚举）", async () => {
    mockedLogin.mockRejectedValue(
      new ApiError("INVALID_CREDENTIALS", "登录名或密码不正确", 401),
    );
    renderPage();

    fireEvent.change(await screen.findByLabelText("登录名"), {
      target: { value: "张三" },
    });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "wrong-pass" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "登录名或密码不正确，请检查后再试",
    );
    expect(screen.getByLabelText("登录名")).toBeInTheDocument();
  });

  it("限流锁定提示稍后再试", async () => {
    mockedLogin.mockRejectedValue(new ApiError("LOCKED", "尝试次数过多", 429));
    renderPage();

    fireEvent.change(await screen.findByLabelText("登录名"), {
      target: { value: "张三" },
    });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "whatever" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "尝试次数过多，已暂时锁定",
    );
  });

  it("切换登录名后清除上一个账号的任课老师要求", async () => {
    mockedLogin.mockRejectedValueOnce(
      new ApiError("TEACHER_LOGIN_REQUIRED", "请输入任课老师的登录名", 409),
    );
    mockedLogin.mockResolvedValueOnce(STUDENT);
    renderPage();
    const login = await screen.findByLabelText("登录名");
    fireEvent.change(login, { target: { value: "重名学生" } });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "sample-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    const teacher = await screen.findByLabelText("任课老师的登录名");
    fireEvent.change(teacher, { target: { value: "teacher_a" } });

    fireEvent.change(login, { target: { value: "张三" } });
    expect(screen.queryByLabelText("任课老师的登录名")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByTestId("route-stub")).toHaveTextContent(
      "学生首页",
    );
    expect(mockedLogin).toHaveBeenLastCalledWith({
      loginName: "张三",
      password: "sample-password",
    });
  });

  it("已登录访问直接跳 /s/home（不显示表单）", async () => {
    mockedPublicSession.mockResolvedValue({ teacher: null, student: STUDENT });
    renderPage();

    await waitFor(() => {
      expect(screen.getByTestId("route-stub")).toHaveTextContent("学生首页");
    });
    expect(mockedMe).not.toHaveBeenCalled();
  });
});

it("已有学生会话仍直接进首页，不消费登录表单的回跳", async () => {
  mockedPublicSession.mockResolvedValue({ teacher: null, student: STUDENT });
  renderPage("/s/login?returnTo=%2Fs%2Frecords");
  await waitFor(() =>
    expect(screen.getByTestId("route-stub")).toHaveTextContent("学生首页"),
  );
});

it("密码应用取消后即使B的me成功也不能走旧登录自动导航", async () => {
  let release: (data: StudentMeData) => void = () => {};
  mockedLogin.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const view = renderPage();
  fireEvent.change(await screen.findByLabelText("登录名"), {
    target: { value: "张三" },
  });
  fireEvent.change(screen.getByLabelText("密码"), {
    target: { value: "1234abcd" },
  });
  fireEvent.click(screen.getByRole("button", { name: "登录" }));
  await waitFor(() => expect(mockedLogin).toHaveBeenCalled());
  await act(async () => {
    view.client.setQueryData(["student", "me"], { ...STUDENT, id: "new-b" });
    release(STUDENT);
  });
  expect(await screen.findByRole("alert")).toHaveTextContent("账号状态已变化");
  expect(screen.queryByTestId(view.stubTestId)).not.toBeInTheDocument();
  expect(view.client.getQueryData<{ id: string }>(["student", "me"])?.id).toBe(
    "new-b",
  );
});
