import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TeacherInfo } from "@tutor/contract";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchTeacherMe } from "@/test/api-mock-seam";
import { fireEvent, render, screen, within } from "@/test/render-with-portal";
import AdminLayout from "./AdminLayout";

/**
 * /a 管理端布局与路由守卫测试（T2B.6，D19）：
 * 非管理员（me.isAdmin=false）→ 跳 /t；401 → 跳 /t/login；管理员 → 独立布局
 * （概览/教师管理导航 + 返回教师端 + 侧栏登录名）。
 */

vi.mock("@/test/api-mock-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/test/api-mock-seam")>();
  return {
    ...actual,
    fetchTeacherMe: vi.fn(),
  };
});

const mockedMe = vi.mocked(fetchTeacherMe);

const ADMIN: TeacherInfo = {
  id: "11111111-1111-4111-8111-111111111111",
  loginName: "teacher",
  isAdmin: true,
  accountKind: "class",
  createdAt: "2026-01-01T00:00:00.000Z",
};

function renderLayout(initialEntry: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/a" element={<AdminLayout />}>
            <Route
              index
              element={<p data-testid="admin-route-stub">管理端页面占位</p>}
            />
            <Route
              path="*"
              element={<p data-testid="admin-route-stub">管理端页面占位</p>}
            />
          </Route>
          <Route path="/t" element={<p data-testid="teacher-home">教师端</p>} />
          <Route
            path="/t/login"
            element={<p data-testid="login-page">登录页</p>}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mockedMe.mockReset();
});

describe("AdminLayout 路由守卫（D19：管理入口只对 isAdmin）", () => {
  it("复用教师主题与品牌，卸载时清理 Portal 主题", async () => {
    mockedMe.mockResolvedValue(ADMIN);
    const view = renderLayout("/a");
    await screen.findByTestId("admin-route-stub");
    expect(screen.getByText("OwnClass")).toBeInTheDocument();
    expect(screen.getByText("系统管理工作台")).toBeInTheDocument();
    expect(document.documentElement).toHaveClass("teacher-theme");
    expect(screen.getByRole("link", { name: "跳到主要内容" })).toHaveAttribute(
      "href",
      "#admin-content",
    );
    expect(screen.getByRole("main")).toHaveAttribute("id", "admin-content");
    view.unmount();
    expect(document.documentElement).not.toHaveClass("teacher-theme");
  });

  it("子页只高亮所属导航项，概览不随全部 /a 子路由高亮", async () => {
    mockedMe.mockResolvedValue(ADMIN);
    renderLayout("/a/teachers");
    await screen.findByTestId("admin-route-stub");
    expect(screen.getByRole("link", { name: "教师管理" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("link", { name: "概览" })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("抽屉包含完整导航，选中页面后关闭", async () => {
    mockedMe.mockResolvedValue(ADMIN);
    renderLayout("/a");
    await screen.findByTestId("admin-route-stub");
    fireEvent.click(screen.getByRole("button", { name: "打开导航" }));
    const drawer = screen.getByRole("dialog");
    expect(
      within(drawer).getByRole("link", { name: "返回教师端" }),
    ).toHaveAttribute("href", "/t");
    fireEvent.click(within(drawer).getByRole("link", { name: "共享文件" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "共享文件" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("非管理员直接访问 /a → 跳回教师端 /t", async () => {
    mockedMe.mockResolvedValue({ ...ADMIN, isAdmin: false });
    renderLayout("/a");

    expect(await screen.findByTestId("teacher-home")).toBeInTheDocument();
  });

  it("未登录（401 UNAUTHORIZED）→ 跳 /t/login", async () => {
    const { ApiError } = await import("@/test/api-mock-seam");
    mockedMe.mockRejectedValue(
      new ApiError("UNAUTHORIZED", "未登录或会话已过期，请重新登录", 401),
    );
    renderLayout("/a");

    expect(await screen.findByTestId("login-page")).toBeInTheDocument();
  });

  it("管理员：独立布局渲染（概览/教师管理导航、返回教师端、侧栏登录名）", async () => {
    mockedMe.mockResolvedValue(ADMIN);
    renderLayout("/a");

    expect(await screen.findByTestId("admin-route-stub")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "概览" })).toHaveAttribute(
      "href",
      "/a",
    );
    expect(screen.getByRole("link", { name: "教师管理" })).toHaveAttribute(
      "href",
      "/a/teachers",
    );
    expect(screen.getByRole("link", { name: "返回教师端" })).toHaveAttribute(
      "href",
      "/t",
    );
    // 教师端导航不出现在管理端布局（D19 独立布局）
    expect(
      screen.queryByRole("link", { name: "资源库" }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("admin-login-name")).toHaveTextContent("teacher");
  });

  it("me 查询失败（非 401）→ 错误态与重试", async () => {
    mockedMe.mockRejectedValue(new Error("网络异常"));
    renderLayout("/a");

    expect(await screen.findByText("无法完成请求")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });
});
