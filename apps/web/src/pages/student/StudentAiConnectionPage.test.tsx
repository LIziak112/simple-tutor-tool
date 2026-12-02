import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@/test/render-with-portal";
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
});
