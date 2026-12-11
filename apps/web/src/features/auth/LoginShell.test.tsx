import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { ApiError } from "@/lib/api-response";
import { BRAND_TAGLINE } from "@/lib/brand";
import { testClientServices } from "@/test/portal-fixture";
import { fireEvent, render, screen, within } from "@/test/render-with-portal";
import { AuthScreenError, AuthScreenLoading } from "./AuthScreen";
import { LoginShell } from "./LoginShell";

beforeEach(() => {
  document.documentElement.classList.remove("student-theme");
  vi.spyOn(testClientServices, "fetchPublicSession").mockResolvedValue({
    teacher: null,
    student: null,
  });
  vi.spyOn(testClientServices, "fetchStudentMe").mockRejectedValue(
    new ApiError("UNAUTHORIZED", "未登录或会话已过期，请重新登录", 401),
  );
  vi.spyOn(testClientServices, "fetchTeacherStatus").mockResolvedValue({
    hasTeacher: true,
    registrationOpen: false,
    personalRegistrationOpen: false,
  });
  vi.spyOn(testClientServices, "loginStudentByLinkApi").mockRejectedValue(
    new ApiError("LINK_INVALID", "专属链接不存在或已失效", 401),
  );
});

afterEach(() => {
  document.documentElement.classList.remove("student-theme");
  vi.restoreAllMocks();
});

function renderAppAt(initialEntry: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("统一登录壳", () => {
  it.each(["loading", "error", "closed"])(
    "%s 状态保持首页出口与固定四槽分段导航",
    (state) => {
      render(
        <MemoryRouter initialEntries={["/p/login?returnTo=%2Ft%2Fcourses"]}>
          <LoginShell portal="personal">
            {state === "loading" ? (
              <AuthScreenLoading text="正在检查…" />
            ) : state === "error" ? (
              <AuthScreenError message="网络失败" onRetry={() => {}} />
            ) : (
              <p>注册已关闭</p>
            )}
          </LoginShell>
        </MemoryRouter>,
      );

      expect(screen.getByRole("link", { name: "返回首页" })).toHaveAttribute(
        "href",
        "/",
      );
      const nav = within(
        screen.getByRole("navigation", { name: "切换登录端口" }),
      );
      const links = nav.getAllByRole("link");
      expect(links.map((link) => link.textContent)).toEqual([
        "学生端",
        "教师端",
        "个人学习端",
        "管理端",
      ]);
      expect(nav.getByRole("link", { name: "个人学习端" })).toHaveAttribute(
        "aria-current",
        "page",
      );
      expect(nav.getByRole("link", { name: "学生端" })).not.toHaveAttribute(
        "aria-current",
      );
      expect(nav.getByRole("link", { name: "教师端" })).toHaveAttribute(
        "href",
        "/t/login?returnTo=%2Ft%2Fcourses",
      );
      expect(nav.getByRole("link", { name: "管理端" })).toHaveAttribute(
        "href",
        "/t/login?returnTo=%2Fa",
      );
    },
  );

  it("管理端回跳参数下高亮管理端槽位，切往其他三端自动剥离 /a/* 防锁死并保留管理端深链", () => {
    const view = render(
      <MemoryRouter initialEntries={["/t/login?returnTo=%2Fa"]}>
        <LoginShell portal="teacher">
          <p>表单内容</p>
        </LoginShell>
      </MemoryRouter>,
    );

    let nav = within(screen.getByRole("navigation", { name: "切换登录端口" }));
    expect(nav.getByRole("link", { name: "管理端" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(nav.getByRole("link", { name: "教师端" })).not.toHaveAttribute(
      "aria-current",
    );
    expect(nav.getByRole("link", { name: "教师端" })).toHaveAttribute(
      "href",
      "/t/login",
    );
    expect(nav.getByRole("link", { name: "学生端" })).toHaveAttribute(
      "href",
      "/s/login",
    );
    expect(nav.getByRole("link", { name: "个人学习端" })).toHaveAttribute(
      "href",
      "/p/login",
    );

    view.unmount();

    const deepView = render(
      <MemoryRouter initialEntries={["/t/login?returnTo=%2Fa%2Fteachers"]}>
        <LoginShell portal="teacher">
          <p>深链表单</p>
        </LoginShell>
      </MemoryRouter>,
    );

    nav = within(screen.getByRole("navigation", { name: "切换登录端口" }));
    expect(nav.getByRole("link", { name: "管理端" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(nav.getByRole("link", { name: "管理端" })).toHaveAttribute(
      "href",
      "/t/login?returnTo=%2Fa%2Fteachers",
    );
    expect(nav.getByRole("link", { name: "教师端" })).toHaveAttribute(
      "href",
      "/t/login",
    );

    deepView.unmount();

    render(
      <MemoryRouter initialEntries={["/t/login?returnTo=%2F%2Fa"]}>
        <LoginShell portal="teacher">
          <p>非法回跳</p>
        </LoginShell>
      </MemoryRouter>,
    );

    nav = within(screen.getByRole("navigation", { name: "切换登录端口" }));
    expect(nav.getByRole("link", { name: "教师端" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(nav.getByRole("link", { name: "管理端" })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("真实 App 四端连续切换时顶栏与底栏 DOM 节点零卸载重挂，且精确同步 student-theme", async () => {
    renderAppAt("/s/login");

    expect(
      await screen.findByRole("heading", { name: "学生登录" }),
    ).toBeInTheDocument();
    const initialHeaderLink = screen.getByRole("link", { name: "返回首页" });
    const initialBottomNav = screen.getByRole("navigation", {
      name: "切换登录端口",
    });
    expect(document.documentElement.classList.contains("student-theme")).toBe(
      true,
    );

    fireEvent.click(
      within(initialBottomNav).getByRole("link", { name: "教师端" }),
    );
    expect(
      screen.getByRole("heading", { name: "教师登录" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "返回首页" })).toBe(
      initialHeaderLink,
    );
    expect(
      screen.getByRole("navigation", { name: "切换登录端口" }),
    ).toBe(initialBottomNav);
    expect(document.documentElement.classList.contains("student-theme")).toBe(
      false,
    );

    fireEvent.click(
      within(initialBottomNav).getByRole("link", { name: "个人学习端" }),
    );
    expect(
      screen.getByRole("heading", { name: "个人学习登录" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "返回首页" })).toBe(
      initialHeaderLink,
    );
    expect(
      screen.getByRole("navigation", { name: "切换登录端口" }),
    ).toBe(initialBottomNav);
    expect(document.documentElement.classList.contains("student-theme")).toBe(
      false,
    );

    fireEvent.click(
      within(initialBottomNav).getByRole("link", { name: "管理端" }),
    );
    expect(
      screen.getByRole("heading", { name: "管理端登录" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "返回首页" })).toBe(
      initialHeaderLink,
    );
    expect(
      screen.getByRole("navigation", { name: "切换登录端口" }),
    ).toBe(initialBottomNav);
    expect(
      within(initialBottomNav).getByRole("link", { name: "管理端" }),
    ).toHaveAttribute("aria-current", "page");

    fireEvent.click(
      within(initialBottomNav).getByRole("link", { name: "学生端" }),
    );
    expect(
      screen.getByRole("heading", { name: "学生登录" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "返回首页" })).toBe(
      initialHeaderLink,
    );
    expect(
      screen.getByRole("navigation", { name: "切换登录端口" }),
    ).toBe(initialBottomNav);
    expect(document.documentElement.classList.contains("student-theme")).toBe(
      true,
    );
  });

  it("从失效专属链接 /s/bad-token 点去密码登录跳 /s/login 后保持 student-theme 不丢失且外壳常驻", async () => {
    renderAppAt("/s/bad-token");

    const initialHeaderLink = screen.getByRole("link", { name: "返回首页" });
    const initialBottomNav = screen.getByRole("navigation", {
      name: "切换登录端口",
    });
    expect(document.documentElement.classList.contains("student-theme")).toBe(
      true,
    );

    expect(
      await screen.findByRole("heading", { name: "链接已失效" }),
    ).toBeInTheDocument();
    expect(document.documentElement.classList.contains("student-theme")).toBe(
      true,
    );

    fireEvent.click(screen.getByRole("link", { name: "去密码登录" }));
    expect(
      await screen.findByRole("heading", { name: "学生登录" }),
    ).toBeInTheDocument();
    expect(document.documentElement.classList.contains("student-theme")).toBe(
      true,
    );
    expect(screen.getByRole("link", { name: "返回首页" })).toBe(
      initialHeaderLink,
    );
    expect(
      screen.getByRole("navigation", { name: "切换登录端口" }),
    ).toBe(initialBottomNav);
  });

  it("守护跨端三轨比例弹性网格、420px 轴线对齐、软键盘滚动安全阀与全局无常驻滚动槽契约", async () => {
    const view = renderAppAt("/s/login");

    expect(
      await screen.findByRole("heading", { name: "学生登录" }),
    ).toBeInTheDocument();

    const main = screen.getByRole("main");
    const mainTokens = main.className.split(/\s+/);
    expect(mainTokens).toEqual(
      expect.arrayContaining([
        "grid",
        "min-h-dvh",
        "grid-cols-[minmax(0,1fr)]",
        "grid-rows-[minmax(0.75rem,1fr)_auto_minmax(0.75rem,1.15fr)]",
      ]),
    );
    expect(mainTokens).not.toContain("overflow-hidden");
    expect(mainTokens).not.toContain("h-dvh");

    expect(main.children).toHaveLength(3);
    expect(main.children[0]).toHaveAttribute("aria-hidden", "true");
    expect(main.children[2]).toHaveAttribute("aria-hidden", "true");
    const stageTokens = main.children[1]?.className.split(/\s+/) ?? [];
    expect(stageTokens).toEqual(
      expect.arrayContaining([
        "w-full",
        "max-w-[420px]",
        "gap-[clamp(0.75rem,2dvh,1.375rem)]",
      ]),
    );

    const taglineTokens = screen.getByText(BRAND_TAGLINE).className.split(/\s+/);
    expect(taglineTokens).toEqual(expect.arrayContaining(["hidden", "sm:block"]));

    const bottomNav = screen.getByRole("navigation", { name: "切换登录端口" });
    expect(bottomNav.className.split(/\s+/)).toContain("w-full");
    const portalLinks = within(bottomNav).getAllByRole("link");
    expect(portalLinks).toHaveLength(4);
    for (const link of portalLinks) {
      expect(link.className.split(/\s+/)).toEqual(
        expect.arrayContaining([
          "flex-1",
          "whitespace-nowrap",
          "pointer-coarse:min-h-11",
        ]),
      );
    }

    const studentFooterSlot = screen.getByText(/还没有账号/);
    expect(studentFooterSlot.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["min-h-[42px]", "gap-0.5"]),
    );
    expect(
      view.container.querySelector("form")?.className.split(/\s+/),
    ).toContain("gap-[clamp(0.75rem,1.6dvh,1rem)]");

    fireEvent.click(within(bottomNav).getByRole("link", { name: "教师端" }));
    expect(
      screen.getByRole("heading", { name: "教师登录" }),
    ).toBeInTheDocument();
    expect(
      view.container.querySelector("form")?.className.split(/\s+/),
    ).toContain("gap-[clamp(0.75rem,1.6dvh,1rem)]");

    fireEvent.click(
      within(bottomNav).getByRole("link", { name: "个人学习端" }),
    );
    expect(
      screen.getByRole("heading", { name: "个人学习登录" }),
    ).toBeInTheDocument();
    expect(
      view.container.querySelector("form")?.className.split(/\s+/),
    ).toContain("gap-[clamp(0.75rem,1.6dvh,1rem)]");

    const indexCssPath = existsSync(resolve(process.cwd(), "src/index.css"))
      ? resolve(process.cwd(), "src/index.css")
      : resolve(process.cwd(), "apps/web/src/index.css");
    const indexCss = readFileSync(indexCssPath, "utf8");
    const htmlBlock = indexCss.match(/\bhtml\s*\{[^}]*\}/)?.[0];
    expect(htmlBlock).toBeDefined();
    expect(htmlBlock).not.toMatch(/scrollbar-gutter\s*:\s*stable/);
  });
});
