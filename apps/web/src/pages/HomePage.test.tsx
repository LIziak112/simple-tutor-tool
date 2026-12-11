import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { StudentMeData, TeacherInfo } from "@tutor/contract";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchHealth,
  fetchPublicSession,
  fetchStudentMe,
  fetchTeacherMe,
} from "@/test/api-mock-seam";
import { fireEvent, render, screen, waitFor } from "@/test/render-with-portal";
import { HomePage } from "./HomePage";

/**
 * 首页登录面板测试（PR-D 零 401 公开会话快照契约）：
 * 未登录时通过 GET /api/public/session（200 { teacher: null, student: null }）渲染三入口且零 /api/*\/me 401 请求，
 * 已登录时对应卡换文案并直达端内页、个人账号登录后收成一张「个人学习」卡、
 * 底部系统状态卡三态（成功时间/错误重试）。
 */

vi.mock("@/test/api-mock-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/test/api-mock-seam")>();
  return {
    ...actual,
    fetchHealth: vi.fn(),
    fetchPublicSession: vi.fn(),
    fetchStudentMe: vi.fn(),
    fetchTeacherMe: vi.fn(),
  };
});

const mockedHealth = vi.mocked(fetchHealth);
const mockedPublicSession = vi.mocked(fetchPublicSession);
const mockedStudentMe = vi.mocked(fetchStudentMe);
const mockedTeacherMe = vi.mocked(fetchTeacherMe);

const STUDENT: StudentMeData = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "张三",
  loginName: "张三",
  linkEnabled: true,
  passwordEnabled: true,
  accountKind: "class",
};

const TEACHER: TeacherInfo = {
  id: "22222222-2222-4222-8222-222222222222",
  loginName: "demo",
  isAdmin: false,
  accountKind: "class",
  createdAt: "2026-09-01T00:00:00.000Z",
};

function renderHomePage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="/" element={<HomePage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedPublicSession.mockResolvedValue({ teacher: null, student: null });
  mockedHealth.mockResolvedValue({ time: "2026-10-05T08:30:00.000Z" });
});

describe("HomePage 登录入口面板", () => {
  it("未登录时通过单一公开会话快照展示学生/教师/个人学习入口且不触发任何 /api/*/me 请求", async () => {
    renderHomePage();

    const studentLink = await screen.findByRole("link", { name: /学生登录/ });
    expect(studentLink).toHaveAttribute("href", "/s/login");
    expect(screen.getByRole("link", { name: /教师登录/ })).toHaveAttribute(
      "href",
      "/t/login",
    );
    expect(screen.getByRole("link", { name: /个人学习/ })).toHaveAttribute(
      "href",
      "/p/login",
    );
    expect(mockedPublicSession).toHaveBeenCalledTimes(1);
    expect(mockedStudentMe).not.toHaveBeenCalled();
    expect(mockedTeacherMe).not.toHaveBeenCalled();
  });

  it("个人账号已登录（两侧会话同在）→ 个人学习直达 /p/learn/home，其他登录端口保持可达", async () => {
    mockedPublicSession.mockResolvedValue({
      student: {
        ...STUDENT,
        displayName: "小考",
        loginName: "kaosheng",
        accountKind: "personal",
      },
      teacher: {
        ...TEACHER,
        loginName: "kaosheng",
        accountKind: "personal",
      },
    });
    renderHomePage();

    await waitFor(() => {
      expect(screen.getByRole("link", { name: /个人学习/ })).toHaveAttribute(
        "href",
        "/p/learn/home",
      );
    });
    const link = screen.getByRole("link", { name: /个人学习/ });
    expect(link).toHaveTextContent("已登录：小考");
    expect(screen.getByRole("link", { name: /学生登录/ })).toHaveAttribute(
      "href",
      "/s/login",
    );
    expect(screen.getByRole("link", { name: /教师登录/ })).toHaveAttribute(
      "href",
      "/t/login",
    );
  });

  it("学生已登录时学生卡直达 /s/home 并显示姓名，教师卡仍是登录入口", async () => {
    mockedPublicSession.mockResolvedValue({ teacher: null, student: STUDENT });
    renderHomePage();

    const studentLink = await screen.findByRole("link", {
      name: /学生端.*以张三身份进入/,
    });
    expect(studentLink).toHaveAttribute("href", "/s/home");
    expect(studentLink).toHaveTextContent("已登录：张三");
    expect(screen.getByRole("link", { name: /教师登录/ })).toHaveAttribute(
      "href",
      "/t/login",
    );
  });

  it("个人管理会话和班级学习会话并存时首页保留两张独立入口", async () => {
    mockedPublicSession.mockResolvedValue({
      teacher: {
        ...TEACHER,
        loginName: "kaosheng",
        accountKind: "personal",
      },
      student: STUDENT,
    });
    renderHomePage();
    const personal = await screen.findByRole("link", {
      name: /个人学习.*kaosheng/,
    });
    expect(personal).toHaveAttribute("href", "/t");
    expect(personal).not.toHaveTextContent(STUDENT.displayName);
    expect(screen.getByRole("link", { name: /学生端.*张三/ })).toHaveAttribute(
      "href",
      "/s/home",
    );
  });

  it("教师已登录时教师卡直达 /t 并显示登录名，学生卡仍是登录入口", async () => {
    mockedPublicSession.mockResolvedValue({ teacher: TEACHER, student: null });
    renderHomePage();

    const teacherLink = await screen.findByRole("link", {
      name: /教师端.*以demo身份进入/,
    });
    expect(teacherLink).toHaveAttribute("href", "/t");
    expect(teacherLink).toHaveTextContent("已登录：demo");
    expect(screen.getByRole("link", { name: /学生登录/ })).toHaveAttribute(
      "href",
      "/s/login",
    );
  });
});

describe("HomePage 系统状态卡", () => {
  it("成功态显示 Asia/Shanghai 服务器时间", async () => {
    renderHomePage();

    expect(
      await screen.findByText("2026年10月5日 16:30:00"),
    ).toBeInTheDocument();
  });

  it("错误态显示原因与重试按钮，点击重试重新请求", async () => {
    mockedHealth.mockRejectedValue(new Error("网络断开"));
    renderHomePage();

    expect(await screen.findByText(/无法获取服务器时间/)).toHaveTextContent(
      "网络断开",
    );
    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    await waitFor(() => {
      expect(mockedHealth).toHaveBeenCalledTimes(2);
    });
  });
});

it("管理员首页显示管理端登录状态且不自动离开首页", async () => {
  mockedPublicSession.mockResolvedValue({
    teacher: { ...TEACHER, isAdmin: true },
    student: null,
  });
  renderHomePage();
  expect(
    await screen.findByRole("link", { name: /管理端.*以demo身份进入/ }),
  ).toHaveAttribute("href", "/a");
  expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
});
