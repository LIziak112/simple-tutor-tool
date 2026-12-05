import { render as rawRender } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { studentAiQueueSummaryKey } from "@/features/student-ai/ai-queue-queries";
import { UI_COPY } from "@/lib/copy";
import { createPortalRoutes } from "@/portals/routes";
import { sharedLearningChildRoutes } from "@/portals/student-routes";
import { createTestRuntime, TestPortalProvider } from "@/test/portal-fixture";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test/render-with-portal";
import StudentAiConnectionPage from "./StudentAiConnectionPage";

vi.mock("@/features/student-ai/AiConnectionManager", () => ({
  AiConnectionManager: () => (
    <div data-testid="ai-connection-manager">三通道连接管理器</div>
  ),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("StudentAiConnectionPage", () => {
  it("默认展示三通道连接管理器，展开底部折叠卡后按需读取伴学记录摘要", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/student/ai/companion-tasks") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              tasks: [
                {
                  id: "task-1",
                  prompt: "为什么绝对值去括号要变号？",
                  status: "completed",
                  createdAt: "2026-11-28T12:00:00.000Z",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/s/settings/ai"]}>
          <StudentAiConnectionPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("ai-connection-manager")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    const details = screen
      .getByText("学习记忆与近期伴学记录")
      .closest("details");
    if (!details) throw new Error("未找到折叠详情容器");
    details.open = true;
    fireEvent(details, new Event("toggle"));

    expect(
      await screen.findByText("为什么绝对值去括号要变号？"),
    ).toBeInTheDocument();
    expect(screen.getByText("已完成")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("展开折叠卡展示已完成伴学回复正文，并对 openedAt=null 的未读记录调 /opened 清未读缓存", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/student/ai/companion-tasks" && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              tasks: [
                {
                  id: "task-unread-1",
                  prompt: "为什么绝对值去括号要变号？",
                  status: "completed",
                  resultText: "当绝对值内部整体小于零时，去掉绝对值符号等价于乘以 -1，因此括号内每一项都要变号。",
                  openedAt: null,
                  createdAt: "2026-11-28T12:00:00.000Z",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url === "/api/student/ai/companion-tasks/task-unread-1/opened" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { openedAt: "2026-11-28T12:05:00.000Z" },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");

    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/s/settings/ai"]}>
          <StudentAiConnectionPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const details = screen
      .getByText("学习记忆与近期伴学记录")
      .closest("details");
    if (!details) throw new Error("未找到折叠详情容器");
    details.open = true;
    fireEvent(details, new Event("toggle"));

    expect(
      await screen.findByText(
        "当绝对值内部整体小于零时，去掉绝对值符号等价于乘以 -1，因此括号内每一项都要变号。",
      ),
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/student/ai/companion-tasks/task-unread-1/opened",
        expect.objectContaining({ method: "POST" }),
      );
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: studentAiQueueSummaryKey,
    });
  });

  it("个人门户学习端 (/p/learn/settings/ai) 同样开放学习记忆与近期伴学记录卡片", () => {
    const personalRuntime = createTestRuntime({
      portal: "personal",
      accountKind: "personal",
      routes: createPortalRoutes("personal"),
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    rawRender(
      <TestPortalProvider runtime={personalRuntime}>
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/p/learn/settings/ai"]}>
            <StudentAiConnectionPage />
          </MemoryRouter>
        </QueryClientProvider>
      </TestPortalProvider>,
    );

    expect(screen.getByText("学习记忆与近期伴学记录")).toBeInTheDocument();
  });

  it("sharedLearningChildRoutes 包含 cognitive 子路由，使 /p/learn/cognitive 可直接挂载访问", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/api/v3/cognitive/memories")) {
          return new Response(
            JSON.stringify({
              ok: true,
              value: { learnerOpaqueId: "p-learner", memories: [] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/api/v3/cognitive/chats/student_global_companion")) {
          return new Response(
            JSON.stringify({
              ok: false,
              error: { code: "NOT_FOUND", message: "未找到", retryable: false },
            }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const personalRuntime = createTestRuntime({
      portal: "personal",
      accountKind: "personal",
      routes: createPortalRoutes("personal"),
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    rawRender(
      <TestPortalProvider runtime={personalRuntime}>
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/p/learn/cognitive"]}>
            <Routes>
              <Route path="/p/learn" element={<Outlet />}>
                {sharedLearningChildRoutes}
              </Route>
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </TestPortalProvider>,
    );

    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: UI_COPY.aiCompanion.cognitiveCenterTitle,
      }),
    ).toBeInTheDocument();
  });
});
