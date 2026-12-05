import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PendingMarkCard, PendingMarkListData } from "@tutor/contract";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/test/render-with-portal";
import PendingMarkQueuePage from "./PendingMarkQueuePage";

const STUDENT_A = "11111111-1111-4111-8111-111111111111";
const STUDENT_B = "22222222-2222-4222-8222-222222222222";

function makeCard(overrides: Partial<PendingMarkCard> = {}): PendingMarkCard {
  return {
    sourceType: "course",
    courseId: "33333333-3333-4333-8333-333333333333",
    courseName: "初一上",
    assignmentId: null,
    assignmentTitle: null,
    unitId: "unit-有理数",
    unitTitle: "有理数加法",
    attemptNo: 1,
    id: "deliv_card_1:response",
    responseId: "88888888-8888-4888-8888-888888888881",
    attemptId: "99999999-9999-4999-8999-999999999991",
    runId: "run_card_1",
    questionId: "unit-有理数-2",
    nodeId: "node_unit_2",
    deliveryId: "deliv_card_1",
    slotId: "response",
    targetUnitId: "auto_response",
    studentId: STUDENT_A,
    studentName: "张三",
    type: "solve",
    difficulty: 2,
    knowledge: ["有理数加法"],
    stemMd: "计算：$(-2)+5=$",
    answerText: null,
    answers: { kind: "final", answer: "3" },
    ink: {
      inkId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      pngUrl: "/api/teacher/ink/cccccccc-cccc-4ccc-8ccc-cccccccccccc.png",
      hasStrokes: true,
      documentUrl:
        "/api/kernel/artifacts/ownclass.ink/ink_card_1/1?runId=run_card_1&nodeId=unit-%E6%9C%89%E7%90%86%E6%95%B0-2",
    },
    hasScratch: false,
    scratchEvidence: { state: "none" },
    activeSec: 40,
    hintsUsed: 1,
    changeCount: 2,
    submittedAt: "2026-09-30T10:00:00.000Z",
    ...overrides,
  };
}

interface RecordedKernelCommand {
  readonly runId: string;
  readonly portalHeader: string | null;
  readonly body: Record<string, unknown>;
}

let pendingMarksResponder: () => Promise<Response>;
let kernelCommandResponder: (
  cmd: RecordedKernelCommand,
) => Promise<Response>;
let recordedCommands: RecordedKernelCommand[];
let forbiddenLegacyUrls: string[];

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setPendingMarks(cards: PendingMarkCard[]): void {
  const payload: { ok: true; data: PendingMarkListData } = {
    ok: true,
    data: { marks: cards },
  };
  pendingMarksResponder = async () => jsonResponse(payload);
}

function renderPage(initialEntry = "/t/data/pending") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/t/data/pending" element={<PendingMarkQueuePage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  recordedCommands = [];
  forbiddenLegacyUrls = [];
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  setPendingMarks([]);
  let seq = 0;
  kernelCommandResponder = async ({ runId, portalHeader }) => {
    if (portalHeader !== "teacher") {
      return jsonResponse(
        {
          ok: false,
          error: {
            code: "UNAUTHORIZED",
            message: "缺少 x-portal: teacher 头",
            retryable: false,
          },
        },
        403,
      );
    }
    seq += 1;
    return jsonResponse({
      ok: true,
      value: {
        fact: { factId: `vf_manual_${seq}`, casRevision: seq },
        view: { runId, nodes: {} },
      },
    });
  };

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl, "http://localhost");
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );

    if (
      url.pathname.startsWith("/api/teacher/responses/") ||
      url.pathname.includes("/evidence/") ||
      url.pathname.endsWith(".json.gz")
    ) {
      forbiddenLegacyUrls.push(url.pathname);
      return jsonResponse(
        { ok: false, error: "NOT_FOUND", message: "HTTP 404" },
        404,
      );
    }

    if (url.pathname === "/api/teacher/pending-marks") {
      return pendingMarksResponder();
    }
    if (url.pathname === "/api/teacher/courses") {
      return jsonResponse({ ok: true, data: { courses: [] } });
    }
    if (url.pathname === "/api/teacher/assignments") {
      return jsonResponse({ ok: true, data: { assignments: [] } });
    }
    if (url.pathname === "/api/teacher/students") {
      return jsonResponse({ ok: true, data: { students: [] } });
    }
    if (url.pathname.startsWith("/api/teacher/ink/") && url.pathname.endsWith(".png")) {
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }
    const cmdMatch = url.pathname.match(/^\/api\/kernel\/runs\/([^/]+)\/commands$/);
    if (cmdMatch && (init?.method ?? "GET").toUpperCase() === "POST") {
      const runId = decodeURIComponent(cmdMatch[1] ?? "");
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      const parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
      const cmd: RecordedKernelCommand = {
        runId,
        portalHeader: headers.get("x-portal"),
        body: parsedBody,
      };
      recordedCommands.push(cmd);
      return kernelCommandResponder(cmd);
    }

    return jsonResponse(
      { ok: false, error: "NOT_FOUND", message: `Unhandled ${url.pathname}` },
      404,
    );
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PendingMarkQueuePage 快捷键与导航", () => {
  it("J/K 在队列内上下移动（第 x / y 张）；评语框聚焦时按 1 不触发批改", async () => {
    setPendingMarks([
      makeCard({ studentName: "张三" }),
      makeCard({
        id: "deliv_card_2:response",
        responseId: "88888888-8888-4888-8888-888888888882",
        runId: "run_card_2",
        deliveryId: "deliv_card_2",
        studentId: STUDENT_B,
        studentName: "李四",
      }),
    ]);
    renderPage();
    expect(
      await screen.findByRole("article", { name: "待批卡片：张三" }),
    ).toBeInTheDocument();
    expect(screen.getByText("第 1 / 2 张")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "j" });
    expect(
      screen.getByRole("article", { name: "待批卡片：李四" }),
    ).toBeInTheDocument();
    expect(screen.getByText("第 2 / 2 张")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "k" });
    expect(
      screen.getByRole("article", { name: "待批卡片：张三" }),
    ).toBeInTheDocument();

    const comment = screen.getByLabelText(/评语/);
    comment.focus();
    fireEvent.keyDown(comment, { key: "1" });
    expect(recordedCommands).toHaveLength(0);
    expect(forbiddenLegacyUrls).toEqual([]);
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("0/2");
  });
});

describe("PendingMarkQueuePage V3 Kernel 批改与进度", () => {
  it("lesson（讲练）来源卡片：徽章「讲练」+ 上下文为讲义标题", async () => {
    setPendingMarks([
      makeCard({
        sourceType: "lesson",
        courseName: null,
        unitId: "随堂讲练",
        unitTitle: "第1讲 有理数讲练",
        attemptNo: 2,
      }),
    ]);
    renderPage();
    await screen.findByRole("article", { name: "待批卡片：张三" });
    expect(screen.getByText("讲练")).toBeInTheDocument();
    expect(screen.getByText("第1讲 有理数讲练 · 第 2 次")).toBeInTheDocument();
    expect(screen.queryByText("课程练习")).toBeNull();
    expect(forbiddenLegacyUrls).toEqual([]);
  });

  it("键盘 1 标对：向 /api/kernel/runs/:runId/commands 发送 record_verdict assert（携带 x-portal=teacher 与 targetUnitId），进度 0/2→1/2", async () => {
    setPendingMarks([
      makeCard({
        sourceType: "assignment",
        assignmentId: "77777777-7777-4777-8777-777777777777",
        assignmentTitle: "有理数周末作业",
        unitId: null,
        unitTitle: null,
        studentName: "张三",
      }),
      makeCard({
        id: "deliv_card_2:response",
        responseId: "88888888-8888-4888-8888-888888888882",
        runId: "run_card_2",
        deliveryId: "deliv_card_2",
        studentId: STUDENT_B,
        studentName: "李四",
      }),
    ]);
    renderPage();
    await screen.findByRole("article", { name: "待批卡片：张三" });

    fireEvent.change(screen.getByLabelText(/评语/), {
      target: { value: "  过程清晰  " },
    });
    fireEvent.keyDown(window, { key: "1" });

    await waitFor(() => expect(recordedCommands).toHaveLength(1));
    expect(forbiddenLegacyUrls).toEqual([]);
    const sent = recordedCommands[0];
    expect(sent?.runId).toBe("run_card_1");
    expect(sent?.portalHeader).toBe("teacher");
    expect(sent?.body).toMatchObject({
      kind: "record_verdict",
      action: "assert",
      runId: "run_card_1",
      lane: "manual",
      expectedRevision: "append_only",
      outcome: "correct",
      score: 1,
      rationale: "过程清晰",
      target: {
        scope: "slot",
        deliveryId: "deliv_card_1",
        slotId: "response",
        unitId: "auto_response",
      },
    });

    await waitFor(() =>
      expect(
        screen.getByRole("article", { name: "待批卡片：李四" }),
      ).toBeInTheDocument(),
    );
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("1/2");
  });

  it("标错按钮（触控入口）：发送 outcome=incorrect, score=0，队列清空", async () => {
    setPendingMarks([makeCard({ studentName: "张三" })]);
    renderPage();
    await screen.findByRole("article", { name: "待批卡片：张三" });
    fireEvent.click(screen.getByRole("button", { name: /标错（2）/ }));

    await waitFor(() => expect(recordedCommands).toHaveLength(1));
    expect(recordedCommands[0]?.body).toMatchObject({
      kind: "record_verdict",
      action: "assert",
      lane: "manual",
      outcome: "incorrect",
      score: 0,
    });
    expect(recordedCommands[0]?.body).not.toHaveProperty("rationale");
    await waitFor(() =>
      expect(screen.getByText("本组待批题已全部批完")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("1/1");
  });

  it("批改失败回滚：卡片插回原位并显示错误提示，进度回到 0/1", async () => {
    setPendingMarks([makeCard({ studentName: "张三" })]);
    kernelCommandResponder = async () =>
      jsonResponse(
        {
          ok: false,
          error: {
            code: "STATE_NOT_ALLOWED",
            message: "网络中断",
            retryable: true,
          },
        },
        409,
      );
    renderPage();
    await screen.findByRole("article", { name: "待批卡片：张三" });

    fireEvent.keyDown(window, { key: "2" });
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("批改未保存"),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("article", { name: "待批卡片：张三" }),
      ).toBeInTheDocument(),
    );
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("0/1");
  });
});

describe("PendingMarkQueuePage 撤销（U）", () => {
  it("标对确认后按 U：发送 record_verdict revoke（携带 factId 与 casRevision），恢复卡片与评语草稿且单次生效", async () => {
    setPendingMarks([
      makeCard({ studentName: "张三" }),
      makeCard({
        id: "deliv_card_2:response",
        responseId: "88888888-8888-4888-8888-888888888882",
        runId: "run_card_2",
        deliveryId: "deliv_card_2",
        studentId: STUDENT_B,
        studentName: "李四",
      }),
    ]);
    renderPage();
    await screen.findByRole("article", { name: "待批卡片：张三" });

    fireEvent.change(screen.getByLabelText(/评语/), {
      target: { value: "写得很好" },
    });
    fireEvent.keyDown(window, { key: "1" });
    await waitFor(() =>
      expect(
        screen.getByRole("article", { name: "待批卡片：李四" }),
      ).toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /撤销上一题（U）/ }),
      ).not.toBeDisabled(),
    );

    fireEvent.keyDown(window, { key: "u" });
    await waitFor(() => expect(recordedCommands).toHaveLength(2));
    expect(recordedCommands[1]?.body).toMatchObject({
      kind: "record_verdict",
      action: "revoke",
      runId: "run_card_1",
      revokedFactId: "vf_manual_1",
      expectedRevision: 1,
    });
    await waitFor(() =>
      expect(
        screen.getByRole("article", { name: "待批卡片：张三" }),
      ).toBeInTheDocument(),
    );
    expect(screen.getByLabelText(/评语/)).toHaveValue("写得很好");
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("0/2");

    fireEvent.keyDown(window, { key: "u" });
    expect(recordedCommands).toHaveLength(2);
    expect(forbiddenLegacyUrls).toEqual([]);
  });
});

describe("PendingMarkQueuePage 三态与空态", () => {
  it("加载中提示，不白屏", () => {
    pendingMarksResponder = () => new Promise(() => undefined);
    renderPage();
    expect(screen.getByText("正在加载待批队列…")).toBeInTheDocument();
  });

  it("空队列显示「没有待批题」，进度 0/0", async () => {
    setPendingMarks([]);
    renderPage();
    expect(await screen.findByText("没有待批题")).toBeInTheDocument();
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("0/0");
  });

  it("加载失败显示错误与重试；重试后恢复", async () => {
    let attempts = 0;
    pendingMarksResponder = async () => {
      attempts += 1;
      if (attempts === 1) {
        return jsonResponse(
          { ok: false, error: "VALIDATION_ERROR", message: "服务暂时繁忙" },
          500,
        );
      }
      return jsonResponse({ ok: true, data: { marks: [] } });
    };
    renderPage();
    expect(await screen.findByText("待批队列加载失败")).toBeInTheDocument();
    expect(screen.getByText("服务暂时繁忙")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("没有待批题")).toBeInTheDocument();
  });
});

describe("待批卡 V3 随交演算纸展示（零旧 /evidence/ 请求）", () => {
  it("渲染 KernelSealedScratchpad 封存演算纸且不触发任何 /evidence/ 404", async () => {
    const fillCard = makeCard({
      id: "deliv_card_2:response",
      responseId: "88888888-8888-4888-8888-888888888882",
      runId: "run_card_2",
      deliveryId: "deliv_card_2",
      questionId: "unit-有理数-3",
      nodeId: "node_unit_3",
      type: "fill",
      answerText: "1/2",
      answers: null,
      ink: null,
      hasScratch: true,
      scratchEvidence: {
        state: "frozen",
        versionId: "ver_scratch_2",
        revision: 2,
        bodySha256: "a".repeat(64),
        document: {
          version: 1,
          paperHeightLogical: 400,
          background: "grid",
          ink: {
            width: 1000,
            strokes: [
              {
                id: "stroke_1",
                tool: "pen",
                color: "#111111",
                weight: 2,
                points: [
                  { x: 10, y: 20, p: 0.5, t: 0 },
                  { x: 50, y: 80, p: 0.6, t: 30 },
                ],
              },
            ],
          },
        },
      },
    });
    setPendingMarks([fillCard]);
    renderPage();

    expect(
      await screen.findByText("随交演算纸 · 已封存 v2 · 只读回看"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("img", { name: "已封存演算纸原稿" }),
    ).toBeInTheDocument();
    expect(forbiddenLegacyUrls).toEqual([]);
  });
});
