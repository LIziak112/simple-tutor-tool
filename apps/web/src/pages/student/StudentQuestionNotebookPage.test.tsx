import type { NotebookRound, StudentNotebookData } from "@tutor/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@/test/render-with-portal";
import { renderWithStudentRoutes } from "@/test/student-routes";
import StudentQuestionNotebookPage from "./StudentQuestionNotebookPage";

const QUESTION_ID = "p1-q8";
const ATTEMPT_1 = "0199aaaa-0000-4000-8000-000000000001";
const ATTEMPT_2 = "0199aaaa-0000-4000-8000-000000000002";

function attemptUuid(ordinal: number): string {
  return `0199aaaa-0000-4000-8000-${String(ordinal).padStart(12, "0")}`;
}

function round(
  overrides: Partial<NotebookRound> & Pick<NotebookRound, "roundOrdinal">,
): NotebookRound {
  return {
    attemptId: attemptUuid(overrides.roundOrdinal),
    sourceType: "assignment",
    sourceLabel: `第 ${overrides.roundOrdinal} 轮来源`,
    submittedAt: "2026-10-06T02:30:00.000Z",
    questionVersion: null,
    question: null,
    release: null,
    evidence: null,
    correctionNote: null,
    corrections: [],
    supplements: [],
    context: null,
    ...overrides,
  };
}

const QUESTION_VIEW: NonNullable<NotebookRound["question"]> = {
  id: QUESTION_ID,
  type: "choice",
  difficulty: 3,
  knowledge: ["一元一次方程"],
  stemMd: "下列哪个选项正确？",
  options: ["选项甲", "选项乙", "选项丙"],
  hintCount: 2,
  questionRevisionId: "qrev-view-1",
};

const RELEASE_VIEW: NonNullable<NotebookRound["release"]> = {
  answers: { kind: "choice", index: 2 },
  solutionMd: "先移项，再合并同类项。",
};

let notebookResponder: () => Promise<Response>;
let forbiddenLegacyUrls: string[];

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setNotebook(rounds: NotebookRound[]): void {
  const data: StudentNotebookData = { questionId: QUESTION_ID, rounds };
  notebookResponder = async () => jsonResponse({ ok: true, data });
}

function renderPage(returnTo?: string) {
  return renderWithStudentRoutes({
    initialPath: `/s/notebook/${QUESTION_ID}${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ""}`,
    routePath: "/s/notebook/:questionId",
    element: <StudentQuestionNotebookPage />,
  });
}

beforeEach(() => {
  forbiddenLegacyUrls = [];
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  setNotebook([]);

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl, "http://localhost");
    if (
      url.pathname.includes("/notes/") ||
      url.pathname.includes("/note-versions/") ||
      url.pathname.includes("/evidence/")
    ) {
      forbiddenLegacyUrls.push(url.pathname);
      return jsonResponse(
        { ok: false, error: "NOT_FOUND", message: "HTTP 404" },
        404,
      );
    }
    if (url.pathname === `/api/student/notebook/questions/${QUESTION_ID}`) {
      return notebookResponder();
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

describe("StudentQuestionNotebookPage：V3 Kernel 提交证据与封存演算纸", () => {
  it("显示真实 scalar/空白/文件版本与随交演算纸，零旧版笔记接口请求", async () => {
    setNotebook([
      round({
        roundOrdinal: 1,
        question: QUESTION_VIEW,
        kernelEvidence: {
          runId: "run_evidence",
          nodeId: "node_evidence",
          deliveries: [
            {
              deliveryId: "delivery_evidence",
              recordedAt: "2026-11-27T10:00:00.000Z",
              entries: [
                {
                  slotId: "response",
                  payload: { kind: "scalar", value: "学生自己的提交 B" },
                },
                { slotId: "blank", payload: { kind: "explicit_blank" } },
                {
                  slotId: "ink",
                  payload: {
                    kind: "artifact_ref",
                    ref: {
                      schemaVersion: 1,
                      artifactId: "ink_one",
                      revision: 3,
                      driverId: "ownclass.ink",
                      driverVersion: "1.0.0",
                      contentHash: "sha256:jcs-v1:test",
                      mimeType: "application/json",
                    },
                  },
                },
              ],
            },
          ],
        },
        scratchEvidence: {
          state: "frozen",
          versionId: "ver_nb_1",
          revision: 1,
          bodySha256: "b".repeat(64),
          document: {
            version: 1,
            paperHeightLogical: 400,
            background: "grid",
            ink: {
              width: 1000,
              strokes: [
                {
                  id: "stroke_nb_01",
                  tool: "pen",
                  color: "#111111",
                  weight: 2,
                  points: [
                    { x: 12, y: 24, p: 0.5, t: 0 },
                    { x: 48, y: 64, p: 0.5, t: 20 },
                  ],
                },
              ],
            },
          },
        },
      }),
    ]);
    renderPage();
    expect(await screen.findByText("学生自己的提交 B")).toBeInTheDocument();
    expect(screen.getByText("已明确提交空白")).toBeInTheDocument();
    expect(screen.getByText(/ownclass.ink.*版本 3/)).toBeInTheDocument();
    expect(
      screen.getByText("随交演算纸 · 已封存 v1 · 只读回看"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "查看这一轮" }),
    ).toHaveAttribute("href", "/s/runs/run_evidence");
    expect(screen.getByText(/这一轮的答案还未公布/)).toBeInTheDocument();
    expect(forbiddenLegacyUrls).toEqual([]);
  });
});

describe("StudentQuestionNotebookPage：三态与安全跳转", () => {
  it("从作业入口查看已交卷结果，也能返回原作业结果", async () => {
    setNotebook([]);
    const source =
      "/s/assignments/assignment-1?reviewScope=all&reviewQuestion=p1-q8";
    renderPage(source);
    expect(
      await screen.findByRole("link", { name: "返回作答结果" }),
    ).toHaveAttribute("href", source);
  });

  it.each(["loading", "error", "empty"])(
    "%s 状态也能返回原结果与题目",
    async (state) => {
      if (state === "loading") {
        notebookResponder = () => new Promise(() => undefined);
      } else if (state === "error") {
        notebookResponder = async () =>
          jsonResponse(
            { ok: false, error: "UNAUTHORIZED", message: "登录已过期" },
            401,
          );
      } else {
        setNotebook([]);
      }
      const target =
        "/s/attempts/att-1?returnTo=%2Fs%2Frecords&reviewScope=wrong&reviewQuestion=p1-q8";
      renderPage(target);
      expect(
        await screen.findByRole("link", { name: "返回作答结果" }),
      ).toHaveAttribute("href", target);
    },
  );

  it.each([
    undefined,
    "https://evil.example/",
    "//evil.example/",
    "/t/attempts/att-1",
    "/s/attempts/../home",
  ])("不可信来源 %s 回退我的记录", async (target) => {
    setNotebook([]);
    renderPage(target);
    expect(
      await screen.findByRole("link", { name: "返回我的记录" }),
    ).toHaveAttribute("href", "/s/records");
  });

  it("加载中显示骨架（不白屏）；返回入口可回来源结果页", async () => {
    notebookResponder = () => new Promise(() => undefined);
    renderPage("/s/attempts/att-back-loading");
    expect(
      await screen.findByLabelText("正在加载题目笔记本"),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "返回作答结果" })).toHaveAttribute(
      "href",
      "/s/attempts/att-back-loading",
    );
  });

  it("错误态：中文错误 + 重试恢复", async () => {
    let calls = 0;
    notebookResponder = async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse(
          {
            ok: false,
            error: "UNAUTHORIZED",
            message: "登录已过期，请重新登录",
          },
          401,
        );
      }
      return jsonResponse({
        ok: true,
        data: { questionId: QUESTION_ID, rounds: [round({ roundOrdinal: 1 })] },
      });
    };
    renderPage("/s/assignments/asn-back-error");
    expect(await screen.findByText("笔记本加载失败")).toBeInTheDocument();
    expect(screen.getByText(/登录已过期/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(screen.getAllByText("第 1 次").length).toBeGreaterThanOrEqual(1);
    });
  });

  it("空态：无已交卷轮次的解释与下一步动作", async () => {
    setNotebook([]);
    renderPage();
    expect(await screen.findByText("这道题还没有历史记录")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "返回首页" })).toHaveAttribute(
      "href",
      "/s/home",
    );
  });
});

describe("StudentQuestionNotebookPage：轮次导航、V3 订正笔记与历史反思回显", () => {
  const TWO_ROUNDS: NotebookRound[] = [
    round({
      attemptId: ATTEMPT_1,
      roundOrdinal: 1,
      sourceLabel: "周末加练",
      questionVersion: 2,
    }),
    round({
      attemptId: ATTEMPT_2,
      roundOrdinal: 2,
      sourceType: "wrong",
      sourceLabel: "错题重练 · 第 3 次",
      questionVersion: null,
      submittedAt: "2026-10-07T05:00:00.000Z",
      correctionNote: {
        text: "订正总结：移项必须变号，最终解得 x = 2。",
        revision: 3,
        updatedAt: "2026-10-07T06:15:00.000Z",
      },
      corrections: [
        {
          noteId: "88888888-8888-4888-8888-888888888801",
          attemptId: ATTEMPT_2,
          questionId: QUESTION_ID,
          questionRevisionId: "qrev-1",
          phase: "correction",
          revision: 2,
          currentVersionId: "33333333-3333-4333-8333-333333333321",
          serverSavedAt: "2026-10-07T05:30:00.000Z",
          sealedAt: "2026-10-07T06:00:00.000Z",
          stuckAt: "第二问不会代入",
          errorCause: "符号漏看",
        },
        {
          noteId: "88888888-8888-4888-8888-888888888802",
          attemptId: ATTEMPT_2,
          questionId: QUESTION_ID,
          questionRevisionId: "qrev-1",
          phase: "correction",
          revision: 1,
          currentVersionId: "33333333-3333-4333-8333-333333333322",
          serverSavedAt: "2026-10-07T07:00:00.000Z",
          sealedAt: null,
          stuckAt: null,
          errorCause: null,
        },
      ],
      supplements: [
        {
          noteId: "99999999-9999-4999-8999-999999999901",
          attemptId: ATTEMPT_2,
          questionId: QUESTION_ID,
          questionRevisionId: "qrev-1",
          phase: "supplement",
          revision: 1,
          currentVersionId: "33333333-3333-4333-8333-333333333331",
          serverSavedAt: "2026-10-07T08:00:00.000Z",
        },
      ],
    }),
  ];

  it("默认显示最新一轮，无 kernelEvidence 时显示纯文本说明且零旧 /evidence/ 请求", async () => {
    setNotebook(TWO_ROUNDS);
    renderPage();
    expect(
      (await screen.findAllByText("第 2 次")).length,
    ).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("错题重练 · 第 3 次")).toBeInTheDocument();
    expect(screen.getByText(/交卷时间：2026年10月7日/)).toBeInTheDocument();
    expect(screen.queryByText("题目 v3")).toBeNull();
    expect(
      screen.getByText(/这一轮没有可核验的原稿快照/),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看这一轮" })).toHaveAttribute(
      "href",
      `/s/attempts/${ATTEMPT_2}`,
    );
    expect(forbiddenLegacyUrls).toEqual([]);
  });

  it("上一轮导航到第 1 轮：题目版本徽标 v2 显示、轮次边界与直跳正常", async () => {
    setNotebook(TWO_ROUNDS);
    renderPage();
    await screen.findAllByText("第 2 次");
    expect(screen.getByRole("button", { name: "下一轮" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "上一轮" }));
    await waitFor(() => {
      expect(screen.getByText("题目 v2")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "上一轮" })).toBeDisabled();
    });
    expect(screen.getByText("周末加练")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "第 2 次" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "上一轮" })).toBeEnabled();
    });
  });

  it("订正与补充稿区：回显 V3 correctionNote 正文与版次、内联历史反思分栏与补充稿，零旧版笔记接口请求", async () => {
    setNotebook(TWO_ROUNDS);
    renderPage();
    await screen.findAllByText("第 2 次");

    expect(screen.getByText("订正（3 份）")).toBeInTheDocument();
    expect(
      screen.getByText("订正总结：移项必须变号，最终解得 x = 2。"),
    ).toBeInTheDocument();
    expect(screen.getByText("第 3 版")).toBeInTheDocument();
    expect(screen.getByText("第 2 版")).toBeInTheDocument();

    expect(screen.getByText("第二问不会代入")).toBeInTheDocument();
    expect(screen.getByText("我卡在哪里：")).toBeInTheDocument();
    expect(screen.getByText("我的错因：")).toBeInTheDocument();
    expect(screen.getByText("符号漏看")).toBeInTheDocument();
    expect(screen.getByText("编辑中")).toBeInTheDocument();

    expect(
      screen.getByText(/交卷后找回的材料，不能证明交卷前已固定/),
    ).toBeInTheDocument();
    expect(screen.getAllByText("补充稿").length).toBeGreaterThanOrEqual(1);
    expect(forbiddenLegacyUrls).toEqual([]);
  });

  it("空分区与防御性空时间：无订正/无补充稿显示解释文案，serverSavedAt null 不渲染 Invalid Date", async () => {
    setNotebook([
      round({
        roundOrdinal: 1,
        sourceLabel: "周末加练",
        supplements: [
          {
            noteId: "99999999-9999-4999-8999-999999999902",
            attemptId: ATTEMPT_1,
            questionId: QUESTION_ID,
            questionRevisionId: "qrev-1",
            phase: "supplement",
            revision: 0,
            currentVersionId: null,
            serverSavedAt: null,
          },
        ],
      }),
    ]);
    renderPage();
    await screen.findAllByText("第 1 次");
    expect(screen.getByText("这一轮没有订正。")).toBeInTheDocument();
    expect(screen.queryByText(/Invalid Date/)).toBeNull();
    expect(forbiddenLegacyUrls).toEqual([]);
  });
});

describe("StudentQuestionNotebookPage：题面、解析区与冻结材料", () => {
  it("题面渲染与公布门控：未公布占位、公布后显示答案与详解", async () => {
    setNotebook([
      round({ roundOrdinal: 1, question: QUESTION_VIEW, release: null }),
      round({
        roundOrdinal: 2,
        question: QUESTION_VIEW,
        release: RELEASE_VIEW,
      }),
    ]);
    renderPage();
    expect(await screen.findByText("正确答案：")).toBeInTheDocument();
    expect(screen.getByText("C")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看详解" }));
    expect(await screen.findByText(/先移项/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "上一轮" }));
    expect(await screen.findByText(/答案还未公布/)).toBeInTheDocument();
    expect(screen.queryByText("正确答案：")).toBeNull();
  });

  it("快照缺失与来源材料多版本：不泄露未公布文案，正确标注历史材料版本", async () => {
    setNotebook([
      round({
        roundOrdinal: 1,
        context: {
          materials: [
            {
              id: "mat-1",
              contentMd: "v1 正文。",
              anchors: [],
              slots: [],
              mediaPaths: [],
              sourceVersion: 1,
            },
            {
              id: "mat-1",
              contentMd: "v2 正文。",
              anchors: [],
              slots: [],
              mediaPaths: [],
              sourceVersion: 2,
            },
          ],
          groups: [
            {
              id: "grp-1",
              title: "资料分析组",
              introMd: "根据以下资料回答。",
              materialRefs: [{ material: "mat-1" }],
              questionIds: [QUESTION_ID],
              sourceVersion: 1,
            },
          ],
        },
      }),
    ]);
    renderPage();
    expect(await screen.findByText(/历史题目快照缺失/)).toBeInTheDocument();
    expect(screen.queryByText("参考答案与解析")).toBeNull();
    expect(screen.getByText("资料分析组")).toBeInTheDocument();
    expect(screen.getByText("v1 正文。")).toBeInTheDocument();
    expect(screen.getByText("v2 正文。")).toBeInTheDocument();
    expect(screen.getByText("历史版本 1")).toBeInTheDocument();
    expect(screen.getByText("历史版本 2")).toBeInTheDocument();
    expect(forbiddenLegacyUrls).toEqual([]);
  });
});
