import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Memo, MemoAnchor, MemoListData } from "@tutor/contract";
import { MemoryRouter, Route, Routes, useNavigate, useParams } from "react-router";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { learningContextStore } from "@/features/learning-context/learning-context-store";
import {
  bindMemoOutboxAccount,
  installMemoOutboxBackendForTest,
} from "@/features/memos/memo-outbox";
import { MemoNetworkError } from "@/features/runtime/ports/memos-types";
import { memoryKVBackend } from "@/lib/kv-backend";
import { testClientServices } from "@/test/portal-fixture";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test/render-with-portal";
import StudentMemosPage from "./StudentMemosPage";

/**
 * /s/memos 随笔页组件测试（模块 5 第一步）：列表按形态渲染（文字 / 语音 <audio> /
 * 手写 <img>）、锚回链、Agent 转记标识；记录端文字保存走队列 → 调创建接口并刷新
 * 列表；锚自动带上且可去掉；离线时条目留在「待补传」区；删除；形态筛选改 URL。
 */

function publishLearningFocus(anchor: MemoAnchor): void {
  const lease = learningContextStore.registerHost("test", () => ({ anchor }));
  learningContextStore.explicit(lease, { anchor });
}

let mockedList: MockInstance<typeof testClientServices.listMemosApi>;
let mockedCreate: MockInstance<typeof testClientServices.createTextMemoApi>;
let mockedDelete: MockInstance<typeof testClientServices.deleteMemoApi>;

const ATTEMPT = "11111111-1111-4111-8111-111111111111";
const LECTURE = "22222222-2222-4222-8222-222222222222";

function memo(
  partial: Partial<Memo> & { id: string; kind: Memo["kind"] },
): Memo {
  return {
    text: null,
    media: null,
    anchor: { kind: "none" },
    tags: [],
    source: "self",
    device: "phone",
    createdAt: "2026-06-01T00:00:00.000Z",
    recordedAt: "2026-06-01T00:00:00.000Z",
    ...partial,
  };
}

const LIST: MemoListData = {
  memos: [
    memo({
      id: "m-text",
      kind: "text",
      text: "基期现期别搞反",
      tags: ["易错", "资料分析"],
      anchor: {
        kind: "question",
        attemptId: ATTEMPT,
        questionId: "q-7",
        label: "第 7 题 · 资料分析",
      },
    }),
    memo({
      id: "m-voice",
      kind: "voice",
      media: { format: "m4a", bytes: 2048, durationSec: 75 },
      device: "phone",
    }),
    memo({
      id: "m-ink",
      kind: "ink",
      media: { format: "png", bytes: 4096, durationSec: null },
      device: "tablet",
      anchor: {
        kind: "lecture",
        lectureId: LECTURE,
        sectionId: null,
        label: "第二讲 比例",
      },
    }),
    memo({
      id: "m-agent",
      kind: "text",
      text: "转写：这题先算总量",
      source: "agent",
      device: "agent",
    }),
  ],
  nextCursor: null,
};

function MemoSourceStub() {
  const navigate = useNavigate();
  const { memoId } = useParams();
  return (
    <>
      <p>原题来源页</p>
      <p>{memoId}</p>
      <button type="button" onClick={() => navigate(-1)}>
        返回关联条目
      </button>
    </>
  );
}

function renderPage(path = "/s/memos") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/s/memos" element={<StudentMemosPage />} />
          <Route path="/s/memos/:memoId/source" element={<MemoSourceStub />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  vi.spyOn(testClientServices, "memoSourceTargetApi").mockImplementation(
    async (id: string) =>
      id === "m-ink"
        ? { kind: "lecture" as const, lectureId: LECTURE, sectionId: null }
        : {
            kind: "attempt" as const,
            attemptId: ATTEMPT,
            questionId: "q-7",
            replaced: false,
          },
  );
  vi.spyOn(testClientServices, "memoTagSuggestionsApi").mockResolvedValue({
    tags: [],
  });
  vi.spyOn(testClientServices, "uploadMemoMediaApi").mockImplementation(
    vi.fn(),
  );
  mockedList = vi
    .spyOn(testClientServices, "listMemosApi")
    .mockResolvedValue(LIST);
  mockedCreate = vi.spyOn(testClientServices, "createTextMemoApi");
  mockedDelete = vi.spyOn(testClientServices, "deleteMemoApi");
  installMemoOutboxBackendForTest(memoryKVBackend());
  await bindMemoOutboxAccount("stu-test", testClientServices);
  learningContextStore.reset();
});

afterEach(() => {
  cleanup();
  learningContextStore.reset();
  installMemoOutboxBackendForTest(null);
});

describe("StudentMemosPage", () => {
  it("列表：文字 / 语音 <audio> / 手写 <img> 各按形态渲染，锚回链到作答页，Agent 转记有标识", async () => {
    renderPage();
    expect(await screen.findByText("基期现期别搞反")).toBeInTheDocument();
    expect(screen.getByText("#易错")).toBeInTheDocument();
    const audio = document.querySelector("audio");
    expect(audio).not.toBeNull();
    expect(audio?.getAttribute("src")).toBe("/api/student/memos/m-voice/media");
    expect(screen.getByText("· 1:15")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "手写随笔" })).toHaveAttribute(
      "src",
      "/api/student/memos/m-ink/media",
    );
    expect(screen.getByText("Agent 转记")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /第二讲 比例/ }));
    expect(
      await screen.findByRole("link", { name: /第二讲 比例/ }),
    ).toHaveAttribute("href", `/s/lectures/${LECTURE}`);
    fireEvent.click(screen.getByRole("button", { name: /第 7 题 · 资料分析/ }));
    expect(await screen.findByText("原题来源页")).toBeInTheDocument();
  });

  it("记录端：带当前题锚保存文字 → 调创建接口（含锚与标签）并刷新列表；锚可去掉", async () => {
    publishLearningFocus({
      kind: "question",
      attemptId: ATTEMPT,
      questionId: "q-1",
      label: "第 1 题 · 模考",
    });
    mockedCreate.mockImplementation(async (input) =>
      memo({ id: "created", kind: "text", text: input.text }),
    );
    renderPage();
    await screen.findByText("基期现期别搞反");
    expect(screen.getByText("锚到：第 1 题 · 模考")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("随笔内容"), {
      target: { value: "  单位换算再看一眼  " },
    });
    fireEvent.change(screen.getByLabelText("标签"), {
      target: { value: "易错, 单位" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    const sent = mockedCreate.mock.calls[0]?.[0];
    expect(sent?.text).toBe("单位换算再看一眼");
    expect(sent?.tags).toEqual(["易错", "单位"]);
    expect(sent?.anchor).toEqual({
      kind: "question",
      attemptId: ATTEMPT,
      questionId: "q-1",
      label: "第 1 题 · 模考",
    });
    expect(sent?.device).toBeDefined();
    await waitFor(() =>
      expect(mockedList.mock.calls.length).toBeGreaterThan(1),
    );
    expect(screen.getByLabelText("随笔内容")).toHaveValue("");

    fireEvent.click(screen.getByRole("button", { name: "去掉上下文锚" }));
    expect(
      screen.getByText("没有上下文锚（只记时间与设备）"),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("随笔内容"), {
      target: { value: "无锚的一条" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(2));
    expect(mockedCreate.mock.calls[1]?.[0].anchor).toEqual({ kind: "none" });
  });

  it("离线：创建失败在网络层 → 条目留在「待补传」区置顶，不丢", async () => {
    mockedCreate.mockRejectedValue(new MemoNetworkError());
    renderPage();
    await screen.findByText("基期现期别搞反");
    fireEvent.change(screen.getByLabelText("随笔内容"), {
      target: { value: "地铁上想到的" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(
      await screen.findByRole("article", { name: "待补传的随笔" }),
    ).toHaveTextContent("地铁上想到的");
    expect(screen.getByText("待补传（联网后自动）")).toBeInTheDocument();
  });

  it("本机保存失败且传不上去：输入恢复、给出错误说明（#104-02）", async () => {
    const broken = memoryKVBackend();
    broken.set = async () => {
      throw new Error("QuotaExceededError");
    };
    installMemoOutboxBackendForTest(broken);
    await bindMemoOutboxAccount("stu-test", testClientServices);
    mockedCreate.mockRejectedValue(new MemoNetworkError());
    renderPage();
    await screen.findByText("基期现期别搞反");
    fireEvent.change(screen.getByLabelText("随笔内容"), {
      target: { value: "没存下来的一条" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("本机保存失败");
    expect(screen.getByLabelText("随笔内容")).toHaveValue("没存下来的一条");
    expect(screen.queryByRole("article", { name: "待补传的随笔" })).toBeNull();
  });

  it("空文本保存给提示；删除调接口；形态筛选写入 URL 并带进列表查询", async () => {
    mockedDelete.mockResolvedValue({ id: "m-text" });
    renderPage();
    await screen.findByText("基期现期别搞反");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByRole("status")).toHaveTextContent("先写点什么");
    expect(mockedCreate).not.toHaveBeenCalled();

    const [firstDelete] = screen.getAllByRole("button", {
      name: "删除这条随笔",
    });
    expect(firstDelete).toBeDefined();
    if (firstDelete !== undefined) fireEvent.click(firstDelete);
    // 防误触：首次点击仅展开二次确认提示，未真正调用删除接口
    expect(mockedDelete).not.toHaveBeenCalled();
    const confirmBar = await screen.findByRole("alertdialog", {
      name: /确认删除这条随笔吗/,
    });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(mockedDelete).not.toHaveBeenCalled();
    expect(confirmBar).not.toBeInTheDocument();

    if (firstDelete !== undefined) fireEvent.click(firstDelete);
    fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(mockedDelete).toHaveBeenCalledWith("m-text"));

    fireEvent.click(screen.getByRole("tab", { name: "语音" }));
    await waitFor(() =>
      expect(mockedList).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "voice" }),
      ),
    );
    expect(screen.getByRole("tab", { name: "语音" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("空列表给空态", async () => {
    mockedList.mockResolvedValue({ memos: [], nextCursor: null });
    renderPage();
    expect(await screen.findByText("还没有随笔")).toBeInTheDocument();
  });
});

describe("随笔关联入口", () => {
  it("seq精确筛父条仍能进入关联页；独立按父序号分页，错误可重试并保留来源回链", async () => {
    const parent = memo({ id: "parent", seq: 12, kind: "text", text: "原条" });
    const child = memo({
      id: "child",
      seq: 13,
      parentMemoSeq: 12,
      source: "agent",
      kind: "text",
      text: "Agent整理稿",
      anchor: {
        kind: "question",
        attemptId: ATTEMPT,
        questionId: "q-7",
        label: "第 7 题 · 资料分析",
      },
    });
    let failed = true;
    mockedList.mockImplementation(async (query) => {
      if (query?.parentMemoSeq === 12) {
        if (failed) {
          failed = false;
          throw new Error("关联暂时不可用");
        }
        return query.cursor
          ? {
              memos: [
                memo({
                  id: "child-2",
                  seq: 14,
                  parentMemoSeq: 12,
                  kind: "text",
                  text: "更早关联",
                }),
              ],
              nextCursor: null,
            }
          : { memos: [child], nextCursor: "older" };
      }
      return { memos: [parent], nextCursor: null };
    });
    renderPage("/s/memos?seq=12");
    const entry = await screen.findByRole("link", {
      name: "查看 #12 的关联条目",
    });
    expect(entry).toHaveAttribute("href", "/s/memos?parentMemoSeq=12");
    fireEvent.click(entry);
    expect(await screen.findByText("关联暂时不可用")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("Agent整理稿")).toBeInTheDocument();
    expect(mockedList).toHaveBeenCalledWith({ parentMemoSeq: 12 });
    expect(screen.queryByText("原条")).toBeNull();
    expect(
      screen.getByRole("link", { name: "关联原随笔 #12" }),
    ).toHaveAttribute("href", "/s/memos?seq=12");
    fireEvent.click(screen.getByRole("button", { name: /第 7 题/ }));
    expect(await screen.findByText("原题来源页")).toBeInTheDocument();
    expect(screen.getByText(child.id)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "返回关联条目" }));
    fireEvent.click(await screen.findByRole("button", { name: "加载更早的" }));
    expect(await screen.findByText("更早关联")).toBeInTheDocument();
    expect(mockedList).toHaveBeenCalledWith({
      parentMemoSeq: 12,
      cursor: "older",
    });
    expect(screen.getAllByText("Agent整理稿")).toHaveLength(1);
  });
});
