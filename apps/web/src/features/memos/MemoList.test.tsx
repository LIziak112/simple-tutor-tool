import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Memo, MemoListData } from "@tutor/contract";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/test/api-mock-seam";
import { memoryKVBackend } from "@/lib/kv-backend";
import {
  createTextMemoApi,
  listMemosApi,
  MemoNetworkError,
} from "@/test/api-mock-seam";
import { testClientServices } from "@/test/portal-fixture";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test/render-with-portal";
import { MemoList } from "./MemoList";
import {
  bindMemoOutboxAccount,
  enqueueMemo,
  flushMemoOutbox,
  installMemoOutboxBackendForTest,
} from "./memo-outbox";

/**
 * 随笔列表（审查修复，PR #104 报告）：
 * - #104-05 上传失败的本机条目可原地「重试」（与「丢弃」并列，≥ 44px 触控面）；
 * - #104-07 本机待传条目不依赖云端查询状态：云端加载中 / 失败时也能看到。
 */

vi.mock("@/test/api-mock-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/test/api-mock-seam")>();
  return {
    ...actual,
    listMemosApi: vi.fn(),
    createTextMemoApi: vi.fn(),
    deleteMemoApi: vi.fn(),
    uploadMemoMediaApi: vi.fn(),
  };
});

const mockedList = vi.mocked(listMemosApi);
const mockedCreate = vi.mocked(createTextMemoApi);

const TEXT_INPUT = {
  kind: "text" as const,
  text: "地铁上想到的",
  anchor: { kind: "none" as const },
  tags: [] as string[],
  device: "phone" as const,
  durationSec: undefined,
  blob: undefined,
};

function memoOf(text: string): Memo {
  return {
    id: crypto.randomUUID(),
    kind: "text",
    text,
    media: null,
    anchor: { kind: "none" },
    tags: [],
    source: "self",
    device: "phone",
    createdAt: "2026-06-01T00:00:00.000Z",
    recordedAt: "2026-06-01T00:00:00.000Z",
  };
}

const CLOUD: MemoListData = {
  memos: [memoOf("云端那条")],
  nextCursor: null,
};

function renderList() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MemoList />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  mockedList.mockReset();
  mockedCreate.mockReset();
  installMemoOutboxBackendForTest(memoryKVBackend());
  await bindMemoOutboxAccount("stu-test", testClientServices);
});

afterEach(() => {
  cleanup();
  installMemoOutboxBackendForTest(null);
});

describe("MemoList：失败条目重试（#104-05）", () => {
  it("上传失败卡片有「重试」与「丢弃」；点重试后重新上传、成功即从本机区消失", async () => {
    mockedList.mockResolvedValue(CLOUD);
    mockedCreate.mockRejectedValueOnce(
      new ApiError("VALIDATION_ERROR", "标签太多", 400),
    );
    await enqueueMemo(TEXT_INPUT);
    await flushMemoOutbox();
    renderList();
    const card = await screen.findByRole("article", { name: "上传失败的随笔" });
    expect(card).toHaveTextContent("标签太多");
    // 多张失败卡片 + 云端错误面板的「重试」并列时读屏要能分辨：逐条可访问名
    const retry = screen.getByRole("button", { name: "重试这条随笔" });
    expect(retry.className).toContain("min-h-11");
    expect(
      screen.getByRole("button", { name: "丢弃这条随笔" }).className,
    ).toContain("min-h-11");

    mockedCreate.mockImplementation(async (input) => memoOf(input.text));
    await act(async () => {
      fireEvent.click(retry);
    });
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        screen.queryByRole("article", { name: "上传失败的随笔" }),
      ).toBeNull(),
    );
  });
});
describe("MemoList：本机条目不依赖云端查询（#104-07）", () => {
  it("云端查询失败：仍看到本机待传卡片，错误面板在其下且可重试", async () => {
    mockedList.mockRejectedValueOnce(new Error("连不上服务器"));
    mockedCreate.mockRejectedValue(new MemoNetworkError());
    await enqueueMemo(TEXT_INPUT);
    await flushMemoOutbox();
    renderList();
    const pending = await screen.findByRole("article", {
      name: "待补传的随笔",
    });
    expect(pending).toHaveTextContent("地铁上想到的");
    const panel = await screen.findByRole("alert");
    expect(panel).toHaveTextContent("随笔加载失败");
    // 本机条目在云端区之前
    expect(
      pending.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    mockedList.mockResolvedValue(CLOUD);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("云端那条")).toBeInTheDocument();
    expect(
      screen.getByRole("article", { name: "待补传的随笔" }),
    ).toBeInTheDocument();
  });

  it("云端加载中：本机待传卡片已可见，骨架在其下", async () => {
    let finishList: (data: MemoListData) => void = () => {};
    mockedList.mockImplementation(
      () =>
        new Promise<MemoListData>((resolve) => {
          finishList = resolve;
        }),
    );
    mockedCreate.mockRejectedValue(new MemoNetworkError());
    await enqueueMemo(TEXT_INPUT);
    await flushMemoOutbox();
    renderList();
    expect(
      await screen.findByRole("article", { name: "待补传的随笔" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("status", { name: "正在加载随笔" }),
    ).toBeInTheDocument();
    await act(async () => {
      finishList(CLOUD);
    });
    expect(await screen.findByText("云端那条")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "正在加载随笔" })).toBeNull();
  });

  it("云端为空且本机有待传：不显示「还没有随笔」空态", async () => {
    mockedList.mockResolvedValue({ memos: [], nextCursor: null });
    mockedCreate.mockRejectedValue(new MemoNetworkError());
    await enqueueMemo(TEXT_INPUT);
    await flushMemoOutbox();
    renderList();
    expect(
      await screen.findByRole("article", { name: "待补传的随笔" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(mockedList).toHaveBeenCalled());
    expect(screen.queryByText("还没有随笔")).toBeNull();
  });

  it("两边都空：显示空态", async () => {
    mockedList.mockResolvedValue({ memos: [], nextCursor: null });
    renderList();
    expect(await screen.findByText("还没有随笔")).toBeInTheDocument();
  });
});
