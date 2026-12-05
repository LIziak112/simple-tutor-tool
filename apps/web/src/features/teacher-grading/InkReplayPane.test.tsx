import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@/test/render-with-portal";
import { InkReplayPane } from "./InkLightbox";

// jsdom 无 canvas 2d context：InkReplay 的绘制薄层 mock
vi.mock("@/features/ink/replay/draw.ts", () => ({
  createAtramentReplayCanvas: () => ({
    drawFrame: vi.fn(),
    drawOrdered: vi.fn(),
    destroy: vi.fn(),
  }),
}));

const V3_DOCUMENT_URL =
  "/api/kernel/artifacts/ownclass.ink/ink_abc_01/1?runId=run_01&nodeId=q_01";

const KERNEL_INK_ARTIFACT_RESPONSE = {
  ok: true,
  value: {
    mimeType: "application/vnd.ownclass.ink+json",
    generatedFromRevision: 1,
    representation: {
      engine: "atrament",
      logicalWidth: 1000,
      logicalHeight: 500,
      strokes: [
        {
          id: "s1",
          tool: "pen",
          color: "#1f2328",
          weight: 4,
          points: [
            { x: 10, y: 10, p: 0.5, t: 0 },
            { x: 60, y: 40, p: 0.6, t: 120 },
          ],
        },
      ],
      deleted: [],
    },
  },
};

function renderPane(options?: {
  documentUrl?: string | undefined;
  hasStrokes?: boolean;
}): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <InkReplayPane
        documentUrl={
          options && "documentUrl" in options
            ? options.documentUrl
            : V3_DOCUMENT_URL
        }
        pngUrl="/api/teacher/ink/dddddddd-dddd-4ddd-8ddd-dddddddd0001.png"
        alt="第 2 题的手写笔迹"
        {...(options?.hasStrokes === undefined
          ? {}
          : { hasStrokes: options.hasStrokes })}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("InkReplayPane V3 工件矢量回放与降级", () => {
  it("加载中：spinner 文案，不白屏", () => {
    vi.spyOn(globalThis, "fetch").mockReturnValue(
      new Promise(() => undefined),
    );
    renderPane();
    expect(screen.getByText("正在加载回放数据…")).toBeInTheDocument();
  });

  it("V3 documentUrl 可用：带 x-portal=teacher 请求并解包 InkArtifactDriver 渲染 InkReplay 播放控件（零 .json.gz 请求）", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const rawUrl = typeof input === "string" ? input : String(input);
        expect(rawUrl).not.toContain(".json.gz");
        const headers = new Headers(init?.headers);
        expect(headers.get("x-portal")).toBe("teacher");
        return new Response(JSON.stringify(KERNEL_INK_ARTIFACT_RESPONSE), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });

    renderPane();
    expect(
      await screen.findByRole("button", { name: "播放" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("slider", { name: "回放进度" }),
    ).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(V3_DOCUMENT_URL);
  });

  it("接口 404：降级显示 PNG 快照 + 「无回放数据」提示与原因", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: false,
          error: { code: "ARTIFACT_NOT_FOUND", message: "笔迹矢量数据不存在" },
        }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      ),
    );
    renderPane();
    expect(
      await screen.findByText("无回放数据，已显示快照图片"),
    ).toBeInTheDocument();
    expect(screen.getByText("（笔迹矢量数据不存在）")).toBeInTheDocument();
    expect(screen.getByAltText("第 2 题的手写笔迹")).toHaveAttribute(
      "src",
      "/api/teacher/ink/dddddddd-dddd-4ddd-8ddd-dddddddd0001.png",
    );
  });

  it("数据可取回但结构非法：同样走快照降级", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({ ok: true, value: { representation: { engine: "unknown" } } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    renderPane();
    expect(
      await screen.findByText("无回放数据，已显示快照图片"),
    ).toBeInTheDocument();
    expect(screen.getByAltText("第 2 题的手写笔迹")).toBeInTheDocument();
  });

  it("hasStrokes=false 或无 documentUrl：不发起网络请求，直接显示快照", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    renderPane({ hasStrokes: false });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.getByText("无回放数据，已显示快照图片")).toBeInTheDocument();
    expect(screen.getByText("（该题未书写笔迹）")).toBeInTheDocument();

    cleanup();
    renderPane({ documentUrl: undefined, hasStrokes: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.getByText("无回放数据，已显示快照图片")).toBeInTheDocument();
  });
});
