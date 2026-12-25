import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  CourseListData,
  PendingMarkCard,
  PendingMarkListData,
} from "@tutor/contract";
import { render as baseRender } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPortalRoutes } from "@/portals/routes";
import { createTestRuntime, TestPortalProvider } from "@/test/portal-fixture";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test/render-with-portal";
import { chooseSelectOption } from "@/test/select-test-utils";
import PendingMarkQueuePage from "./PendingMarkQueuePage";

const STUDENT_A = "11111111-1111-4111-8111-111111111111";
const STUDENT_B = "22222222-2222-4222-8222-222222222222";
const COURSE_A = "33333333-3333-4333-8333-333333333333";

function makeCard(overrides: Partial<PendingMarkCard> = {}): PendingMarkCard {
  return {
    sourceType: "course",
    courseId: COURSE_A,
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
    latestCasRevision: 0,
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

let pendingMarksResponder: (url: URL) => Promise<Response>;
let coursesResponder: () => Promise<Response>;
let kernelCommandResponder: (
  cmd: RecordedKernelCommand,
) => Promise<Response>;
let recordedCommands: RecordedKernelCommand[];
let requestedUrls: string[];
let forbiddenLegacyUrls: string[];

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function targetOf(card: PendingMarkCard) {
  return {
    scope: "slot", deliveryId: card.deliveryId, nodeId: card.nodeId,
    slotId: card.slotId, unitId: card.targetUnitId,
  };
}

function markResponse(card: PendingMarkCard, factId: string, casRevision: number, body: Record<string, unknown>) {
  const { runId, nodeId, slotId, deliveryId } = card;
  const marked = body["action"] === "assert";
  const verdictFields = marked ? {
    outcome: body["outcome"], score: body["score"], rationale: body["rationale"],
  } : {};
  const delivery = {
    runId, nodeId, factId: deliveryId, entries: [{
      slotId, payload: { kind: "artifact_ref", ref: { driverId: "ownclass.ink", artifactId: "ink_card_1", revision: 1 } },
    }],
  };
  const node = {
    nodeId, allowedCommands: ["record_verdict"], hasPendingEval: !marked,
    attempts: [{ deliveries: [delivery] }],
    feedback: {
      verdictFields,
      unitVerdicts: [{
        target: targetOf(card), status: marked ? "resolved" : "pending", latestCasRevision: casRevision,
        ...verdictFields, ...(marked ? { winningLane: "manual", winningFactId: factId } : {}),
      }],
    },
  };
  return jsonResponse({
    ok: true,
    value: {
      fact: { factId, casRevision, runSeq: casRevision },
      view: { runId, nodes: { [nodeId]: node } },
    },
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
  requestedUrls = [];
  forbiddenLegacyUrls = [];
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  setPendingMarks([]);
  coursesResponder = async () =>
    jsonResponse({ ok: true, data: { courses: [] } });
  let seq = 0;
  kernelCommandResponder = async ({ portalHeader, body }) => {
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
    return markResponse(makeCard(), `vf_manual_${seq}`, seq, body);
  };

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl, "http://localhost");
    requestedUrls.push(`${url.pathname}${url.search}`);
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
      return pendingMarksResponder(url);
    }
    if (url.pathname === "/api/teacher/courses") {
      return coursesResponder();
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
      if (typeof init?.body !== "string" || init.credentials !== "include" ||
          headers.get("content-type") !== "application/json" || headers.get("x-portal") !== "teacher") {
        throw new Error("教师批改请求缺少正文、身份或请求头");
      }
      const parsedBody = JSON.parse(init.body);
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
  it.each(["旧卡缺版本", "目标单元无效"])("%s 时仅可查看，键盘和按钮均不得提交", async issue => {
    const card = { ...makeCard() };
    if (issue === "旧卡缺版本") delete card.latestCasRevision;
    else card.targetUnitId = "缺失的评分单元";
    setPendingMarks([card]);
    renderPage();
    await screen.findByRole("article", { name: "待批卡片：张三" });
    expect(screen.getByText(/缺少完整的批改目标或版本/)).toBeVisible();
    const wrong = screen.getByRole("button", { name: /标错（2）/ });
    expect(wrong).toBeDisabled();
    fireEvent.click(wrong);
    for (const key of ["1", "2", "u"]) fireEvent.keyDown(window, { key });
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("0/1");
    expect(recordedCommands).toEqual([]);
    expect(forbiddenLegacyUrls).toEqual([]);
  });

  it("无效回执不能算作批完，也不能用来撤销", async () => {
    setPendingMarks([makeCard()]);
    kernelCommandResponder = async () => jsonResponse({ ok: true, value: { fact: null } });
    renderPage();
    await screen.findByRole("article", { name: "待批卡片：张三" });
    fireEvent.keyDown(window, { key: "1" });
    expect(await screen.findByRole("alert")).toHaveTextContent(/批改未保存.*批改结果不完整/);
    expect(screen.getByRole("button", { name: /撤销上一题/ })).toBeDisabled();
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("0/1");
    expect(recordedCommands).toHaveLength(1);
  });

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
      expectedRevision: 0,
      outcome: "correct",
      score: 1,
      rationale: "过程清晰",
      target: {
        scope: "slot",
        deliveryId: "deliv_card_1",
        nodeId: "node_unit_2",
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
      expectedRevision: 0,
      target: targetOf(makeCard()),
      outcome: "incorrect",
      score: 0,
    });
    expect(recordedCommands[0]?.body).not.toHaveProperty("rationale");
    await waitFor(() =>
      expect(screen.getByText("本组待批题已全部批完")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("1/1");
  });

  it.each([503, 409])("批改失败回滚（HTTP %i），卡片插回原位并显示错误提示，进度回到 0/1", async status => {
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
        status,
      );
    renderPage();
    await screen.findByRole("article", { name: "待批卡片：张三" });

    fireEvent.keyDown(window, { key: "2" });
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(status === 409 ? "批改记录已更新，请刷新后核对" : "批改未保存"),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("article", { name: "待批卡片：张三" }),
      ).toBeInTheDocument(),
    );
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("0/1");
    expect(recordedCommands).toHaveLength(1);
  });

  it("待批队列遇版本冲突锁定提交，刷新后只用新版本与新操作号重试", async () => {
    const oldCard = makeCard({ latestCasRevision: 2 });
    const freshCard = makeCard({ latestCasRevision: 4 });
    setPendingMarks([oldCard]);
    kernelCommandResponder = async ({ body }) => {
      if (recordedCommands.length === 1) {
        return jsonResponse({
          ok: false, error: { code: "WORKFLOW_MUTATION_CONFLICT", message: "记录已更新，请刷新后重试" },
        }, 409);
      }
      setPendingMarks([]);
      return markResponse(freshCard, "vf_after_refresh", 5, body);
    };
    renderPage();
    await screen.findByRole("article", { name: "待批卡片：张三" });
    fireEvent.keyDown(window, { key: "1" });
    expect(await screen.findByRole("alert")).toHaveTextContent("批改记录已更新，请刷新后核对");
    expect(screen.getByRole("button", { name: /标错（2）/ })).toBeDisabled();
    fireEvent.keyDown(window, { key: "1" });
    expect(recordedCommands).toHaveLength(1);
    setPendingMarks([freshCard]);
    fireEvent.click(screen.getByRole("button", { name: "刷新待批队列" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /标错（2）/ })).toBeEnabled());
    fireEvent.keyDown(window, { key: "1" });
    await screen.findByText("本组待批题已全部批完");
    await waitFor(() => expect(recordedCommands).toHaveLength(2));
    expect(recordedCommands.map(c => c.body["expectedRevision"])).toEqual([2, 4]);
    for (const command of recordedCommands) {
      expect(command.body).toMatchObject({
        action: "assert", target: targetOf(oldCard), score: 1, operationId: expect.any(String),
      });
    }
    expect(recordedCommands[0]?.body["operationId"]).not.toBe(recordedCommands[1]?.body["operationId"]);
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
      target: targetOf(makeCard()),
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

describe("PendingMarkQueuePage 筛选切换与个人端能力对齐", () => {
  it("批改卡片后经历史后退或清除筛选回到原筛选时，已批改卡片不会复活", async () => {
    const coursesPayload: { ok: true; data: CourseListData } = {
      ok: true,
      data: {
        courses: [
          {
            id: COURSE_A,
            name: "初一上",
            description: null,
            archived: false,
            archivedAt: null,
            order: 0,
            memberCount: 2,
            itemCount: 1,
            visibleItemCount: 1,
            memberIds: [STUDENT_A, STUDENT_B],
            hasAttempts: true,
            createdAt: "2026-09-01T00:00:00.000Z",
          },
        ],
      },
    };
    coursesResponder = async () => jsonResponse(coursesPayload);

    const cardZhang = makeCard({ studentName: "张三" });
    const cardLi = makeCard({
      id: "deliv_card_2:response",
      responseId: "88888888-8888-4888-8888-888888888882",
      runId: "run_card_2",
      deliveryId: "deliv_card_2",
      studentId: STUDENT_B,
      studentName: "李四",
    });
    let gradedZhang = false;

    pendingMarksResponder = async (url) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      const cid = url.searchParams.get("courseId");
      if (cid === COURSE_A) {
        return jsonResponse({
          ok: true,
          data: { marks: gradedZhang ? [cardLi] : [cardZhang, cardLi] },
        });
      }
      return jsonResponse({
        ok: true,
        data: { marks: gradedZhang ? [cardLi] : [cardZhang, cardLi] },
      });
    };

    function BackButton() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => void navigate(-1)}>
          模拟浏览器后退
        </button>
      );
    }

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/t/data/pending"]}>
          <BackButton />
          <Routes>
            <Route path="/t/data/pending" element={<PendingMarkQueuePage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("article", { name: "待批卡片：张三" }),
    ).toBeInTheDocument();

    // 切到课程筛选，使无筛选缓存在非激活态保留 [张三, 李四]
    await chooseSelectOption(/^课程/, "初一上");
    expect(
      await screen.findByRole("article", { name: "待批卡片：张三" }),
    ).toBeInTheDocument();

    // 在课程筛选下批改张三 → invalidateMarkCaches 将非激活的无筛选缓存标为失效
    gradedZhang = true;
    fireEvent.keyDown(window, { key: "1" });
    await waitFor(() => expect(recordedCommands).toHaveLength(1));
    expect(
      await screen.findByRole("article", { name: "待批卡片：李四" }),
    ).toBeInTheDocument();

    // 模拟浏览器后退回到无筛选 URL（未经过 applyPatch，命中已标脏的旧缓存重验证窗口）
    fireEvent.click(screen.getByRole("button", { name: "模拟浏览器后退" }));
    await waitFor(() =>
      expect(
        screen.getByRole("article", { name: "待批卡片：李四" }),
      ).toBeInTheDocument(),
    );
    expect(
      screen.queryByRole("article", { name: "待批卡片：张三" }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("0/1");
  });

  it("个人管理端待批队列不请求班级作业与学生接口，隐藏对应筛选项且不残留加载提示", async () => {
    setPendingMarks([]);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const personalRuntime = createTestRuntime({
      portal: "personal",
      view: "management",
      subject: { type: "teacher", id: "personal_owner" },
      accountKind: "personal",
      routes: createPortalRoutes("personal"),
    });
    baseRender(
      <TestPortalProvider runtime={personalRuntime}>
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/p/manage/data/pending"]}>
            <Routes>
              <Route
                path="/p/manage/data/pending"
                element={<PendingMarkQueuePage />}
              />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </TestPortalProvider>,
    );

    expect(await screen.findByText("没有待批题")).toBeInTheDocument();
    expect(screen.getByLabelText("课程")).toBeInTheDocument();
    expect(screen.queryByLabelText("作业")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("学生")).not.toBeInTheDocument();
    expect(screen.queryByText("筛选选项加载中…")).not.toBeInTheDocument();
    expect(
      requestedUrls.some((u) => u.startsWith("/api/teacher/assignments")),
    ).toBe(false);
    expect(
      requestedUrls.some((u) => u.startsWith("/api/teacher/students")),
    ).toBe(false);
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

describe("PendingMarkQueuePage F-04 实时派生回插与 F-05 幂等 operationId", () => {
  const makeSecondCard = () =>
    makeCard({
      id: "deliv_card_2:response",
      responseId: "88888888-8888-4888-8888-888888888882",
      runId: "run_card_2",
      deliveryId: "deliv_card_2",
      studentId: STUDENT_B,
      studentName: "李四",
    });

  it("同筛选条件下后台重拉新交卷卡片实时入队，保持当前 activeCardKey 焦点不跳题且快速跳题具备 44px 粗指针热区", async () => {
    const [cardZhang, cardLi] = [makeCard({ studentName: "张三" }), makeSecondCard()];
    const cardWang = makeCard({
      id: "deliv_card_3:response",
      responseId: "88888888-8888-4888-8888-888888888883",
      runId: "run_card_3",
      deliveryId: "deliv_card_3",
      studentName: "王五",
    });

    setPendingMarks([cardZhang, cardLi]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/t/data/pending"]}>
          <Routes><Route path="/t/data/pending" element={<PendingMarkQueuePage />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByRole("article", { name: "待批卡片：张三" });
    fireEvent.keyDown(window, { key: "j" });
    expect(screen.getByRole("article", { name: "待批卡片：李四" })).toBeInTheDocument();
    expect(screen.getByText("第 2 / 2 张")).toBeInTheDocument();

    setPendingMarks([cardZhang, cardLi, cardWang]);
    await client.invalidateQueries({ queryKey: ["teacher", "pending-marks"] });

    await waitFor(() => expect(screen.getByTestId("mark-progress")).toHaveTextContent("0/3"));
    expect(screen.getByRole("article", { name: "待批卡片：李四" })).toBeInTheDocument();
    expect(screen.getByText("第 2 / 3 张")).toBeInTheDocument();

    const jumpWang = screen.getByText("3. 王五").closest("button")!;
    expect(jumpWang.className).toContain("min-h-8");
    expect(jumpWang.className).toContain("max-md:min-h-11");
    expect(jumpWang.className).toContain("pointer-coarse:min-h-11");
  });

  it("首次判分超时报错后重按复用同一 operationId，服务端已落库刷新后按 U 键仍经乐观回插池一次撤回干净", async () => {
    const [cardZhang, cardLi] = [makeCard({ studentName: "张三" }), makeSecondCard()];
    let serverGradedZhang = false;
    pendingMarksResponder = async () =>
      jsonResponse({ ok: true, data: { marks: serverGradedZhang ? [cardLi] : [cardZhang, cardLi] } });

    let assertCalls = 0;
    kernelCommandResponder = async ({ body }) => {
      if (body["action"] === "assert") {
        assertCalls += 1;
        if (assertCalls === 1) {
          return jsonResponse({ ok: false, error: { code: "STATE_NOT_ALLOWED", message: "网关响应超时", retryable: true } }, 504);
        }
        serverGradedZhang = true;
        return markResponse(cardZhang, "vf_idempotent_1", 1, body);
      }
      serverGradedZhang = false;
      cardZhang.latestCasRevision = 2;
      return markResponse(cardZhang, "vf_rev_1", 2, body);
    };

    renderPage();
    await screen.findByRole("article", { name: "待批卡片：张三" });
    fireEvent.change(screen.getByLabelText(/评语/), { target: { value: "分类讨论到位" } });
    fireEvent.keyDown(window, { key: "1" });

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("网关响应超时"));
    expect(screen.getByRole("article", { name: "待批卡片：张三" })).toBeInTheDocument();
    expect(screen.getByLabelText(/评语/)).toHaveValue("分类讨论到位");

    fireEvent.keyDown(window, { key: "1" });
    await waitFor(() => expect(recordedCommands).toHaveLength(2));
    const firstOpId = recordedCommands[0]?.body["operationId"];
    expect(typeof firstOpId).toBe("string");
    expect(recordedCommands[1]?.body["operationId"]).toBe(firstOpId);
    expect(recordedCommands[1]).toEqual(recordedCommands[0]);

    await waitFor(() => expect(screen.getByRole("article", { name: "待批卡片：李四" })).toBeInTheDocument());
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("1/2");

    fireEvent.keyDown(window, { key: "u" });
    expect(screen.getByRole("article", { name: "待批卡片：张三" })).toBeInTheDocument();
    expect(screen.getByText("第 1 / 2 张")).toBeInTheDocument();
    expect(screen.getByLabelText(/评语/)).toHaveValue("分类讨论到位");

    await waitFor(() => expect(recordedCommands).toHaveLength(3));
    expect(recordedCommands[2]?.body).toMatchObject({
      kind: "record_verdict", action: "revoke", revokedFactId: "vf_idempotent_1", expectedRevision: 1,
      target: targetOf(cardZhang),
    });
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("0/2");
  });

  it("剩最后 1～2 张卡时判分报错精准回滚焦点，且末尾卡或批完空态按 U 键撤销时焦点精准归位", async () => {
    const [cardZhang, cardLi] = [makeCard({ studentName: "张三" }), makeSecondCard()];
    const serverRemaining = new Set([cardZhang.id, cardLi.id]);
    pendingMarksResponder = async () =>
      jsonResponse({ ok: true, data: { marks: [cardZhang, cardLi].filter((c) => serverRemaining.has(c.id)) } });

    let failNextAssert = true;
    let seq = 0;
    kernelCommandResponder = async ({ runId, body }) => {
      const card = runId === cardLi.runId ? cardLi : cardZhang;
      if (body["action"] === "assert") {
        if (failNextAssert) {
          failNextAssert = false;
          return jsonResponse({ ok: false, error: { code: "STATE_NOT_ALLOWED", message: "保存暂时失败", retryable: true } }, 500);
        }
        seq += 1;
        serverRemaining.delete(card.id);
        return markResponse(card, `vf_tail_${seq}`, seq === 2 ? 3 : 1, body);
      }
      serverRemaining.add(card.id);
      card.latestCasRevision = 2;
      return markResponse(card, `vf_tail_rev_${seq}`, 2, body);
    };

    renderPage();
    await screen.findByRole("article", { name: "待批卡片：张三" });

    fireEvent.keyDown(window, { key: "j" });
    expect(screen.getByRole("article", { name: "待批卡片：李四" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/评语/), { target: { value: "李四尾卡评语" } });
    fireEvent.keyDown(window, { key: "2" });

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("保存暂时失败"));
    expect(screen.getByRole("article", { name: "待批卡片：李四" })).toBeInTheDocument();
    expect(screen.getByText("第 2 / 2 张")).toBeInTheDocument();
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("0/2");

    fireEvent.keyDown(window, { key: "2" });
    await waitFor(() => expect(screen.getByRole("article", { name: "待批卡片：张三" })).toBeInTheDocument());
    expect(screen.getByText("第 1 / 1 张")).toBeInTheDocument();
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("1/2");
    await waitFor(() => expect(screen.getByRole("button", { name: /撤销上一题（U）/ })).not.toBeDisabled());

    fireEvent.keyDown(window, { key: "u" });
    await waitFor(() => expect(screen.getByRole("article", { name: "待批卡片：李四" })).toBeInTheDocument());
    expect(screen.getByText("第 2 / 2 张")).toBeInTheDocument();
    expect(screen.getByLabelText(/评语/)).toHaveValue("李四尾卡评语");
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("0/2");
    await waitFor(() => expect(screen.getByRole("button", { name: /标错（2）/ })).toBeEnabled());

    fireEvent.keyDown(window, { key: "1" });
    await waitFor(() => expect(screen.getByRole("article", { name: "待批卡片：张三" })).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: /撤销上一题（U）/ })).not.toBeDisabled());
    fireEvent.keyDown(window, { key: "1" });
    await waitFor(() => expect(screen.getByText("本组待批题已全部批完")).toBeInTheDocument());
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("2/2");
    await waitFor(() => expect(screen.getByRole("button", { name: /撤销上一题（U）/ })).not.toBeDisabled());

    fireEvent.keyDown(window, { key: "u" });
    await waitFor(() => expect(screen.getByRole("article", { name: "待批卡片：张三" })).toBeInTheDocument());
    expect(screen.getByText("第 1 / 1 张")).toBeInTheDocument();
    expect(screen.getByTestId("mark-progress")).toHaveTextContent("1/2");
    await waitFor(() => expect(recordedCommands).toHaveLength(6));
    expect(recordedCommands.map(({ runId, body }) => [
      runId, body["action"], body["expectedRevision"], body["target"], body["revokedFactId"],
    ])).toEqual([
      [cardLi.runId, "assert", 0, targetOf(cardLi), undefined],
      [cardLi.runId, "assert", 0, targetOf(cardLi), undefined],
      [cardLi.runId, "revoke", 1, targetOf(cardLi), "vf_tail_1"],
      [cardLi.runId, "assert", 2, targetOf(cardLi), undefined],
      [cardZhang.runId, "assert", 0, targetOf(cardZhang), undefined],
      [cardZhang.runId, "revoke", 1, targetOf(cardZhang), "vf_tail_3"],
    ]);
  });
});
