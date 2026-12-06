import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AnalyticsFocusCard } from "@tutor/contract";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FocusCard } from "@/features/insights/FocusCard";
import { createPortalRoutes } from "@/portals/routes";
import { createTestRuntime, TestPortalProvider } from "@/test/portal-fixture";
import TeacherGradingPage from "./TeacherGradingPage";

const runId = "run_focus_paper";
const paperPath = `/t/data/attempts/${runId}`;
const firstId = "an_first";
const secondId = "an_second";
const stemMd = "Same frozen question stem";
const submittedAt = "2026-11-01T16:01:00.000Z";
const question = { type: "choice" as const, stemMd, knowledge: ["Topic"], difficulty: 1 };
const focus: AnalyticsFocusCard = {
  focusDays: 14,
  from: submittedAt,
  points: [{
    knowledge: "Topic", wrongCount: 2, judgedCount: 2, correctRate: 0,
    representative: {
      ...question, questionId: secondId, attemptId: runId,
      studentId: "0199aaaa-1111-4222-8333-444455556666",
      studentName: "Synthetic learner", answerText: "B", submittedAt,
    },
  }],
};

beforeEach(() => {
  vi.stubGlobal("fetch", async (input: string) => {
    const { pathname } = new URL(input, "http://localhost");
    if (pathname === `/api/teacher/attempts/${runId}`) return Response.json({}, { status: 404 });
    if (pathname !== `/api/kernel/runs/${runId}/bootstrap`) throw new Error(pathname);
    const ids = [firstId, secondId];
    return Response.json({
      ok: true,
      value: {
        runId,
        spec: {
          nodes: ids.map(nodeId => ({
            nodeId, materialRefs: [], slots: [{ slotId: "response", itemRef: { itemId: nodeId, version: "1.0.0" } }],
          })),
        },
        publicItems: ids.map(itemId => ({
          itemId, version: "1.0.0", kind: "ownclass.question.choice",
          publicPayload: { ...question, id: "q1", options: ["A", "B"], hintCount: 0 },
        })),
        initialView: {
          runId,
          nodes: Object.fromEntries(ids.map(nodeId => [nodeId, {
            allowedCommands: [], feedback: { verdictFields: { outcome: "incorrect" } },
          }])),
        },
      },
    });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderRoute(path: string, queryClient?: QueryClient, portal: "teacher" | "personal" = "teacher") {
  const runtime = createTestRuntime({
    portal,
    view: "management",
    subject: { type: "teacher", id: "focus_owner" },
    routes: createPortalRoutes(portal),
  });
  const tree = (
    <TestPortalProvider runtime={runtime}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/t/insights" element={<FocusCard focus={focus} />} />
          <Route path="/t/data/attempts/:id" element={<TeacherGradingPage />} />
          <Route path="/p/manage/data/attempts/:id" element={<TeacherGradingPage />} />
        </Routes>
      </MemoryRouter>
    </TestPortalProvider>
  );
  return render(queryClient ? <QueryClientProvider client={queryClient}>{tree}</QueryClientProvider> : tree);
}

async function expectSecondQuestionFocused() {
  const directory = await screen.findByRole("navigation", { name: "批改目录" });
  const anchors = within(directory).getAllByRole("link");
  expect(anchors.map(anchor => anchor.getAttribute("href"))).toEqual([`#grade-${firstId}`, `#grade-${secondId}`]);
  expect(screen.getAllByText(stemMd, { exact: true })).toHaveLength(2);
  const target = document.getElementById(`grade-${secondId}`);
  expect(target).toBeInTheDocument();
  await waitFor(() => expect(target).toHaveFocus());
  return target;
}

describe("teacher grading route focus target", () => {
  it("clicks the real focus card link and focuses the second same-stem question", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    renderRoute("/t/insights");

    const link = screen.getByRole("link", { name: "查看作答详情" });
    expect(link).toHaveAttribute("href", `${paperPath}#grade-${secondId}`);
    fireEvent.click(link);

    const target = await expectSecondQuestionFocused();
    expect(scroll.mock.contexts).toContain(target);
    expect(scroll.mock.contexts).not.toContain(document.getElementById(`grade-${firstId}`));
  });

  it("restores focus from the grading URL when opened directly", async () => {
    renderRoute(`${paperPath}#grade-${secondId}`);
    await expectSecondQuestionFocused();
  });

  it.each(["", "#grade-missing", "#grade-%zz"])("opens the paper without moving focus for fragment %j", async (fragment) => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    renderRoute(paperPath + fragment);
    await screen.findByRole("navigation", { name: "批改目录" });

    expect(screen.getAllByText(stemMd, { exact: true })).toHaveLength(2);
    expect(document.getElementById(`grade-${firstId}`)).not.toHaveFocus();
    expect(document.getElementById(`grade-${secondId}`)).not.toHaveFocus();
    expect(scroll).not.toHaveBeenCalled();
  });

  it("resolves UUID attemptId directly via detail.runId without fetching /api/teacher/attempts list", async () => {
    const attemptId = "0199aaaa-2222-4333-8444-555566667777";
    const detailRunId = "run_beyond_page_50";
    const requestedPaths: string[] = [];

    vi.stubGlobal("fetch", async (input: string) => {
      const { pathname } = new URL(input, "http://localhost");
      requestedPaths.push(pathname);
      if (pathname === `/api/teacher/attempts/${attemptId}`) {
        return Response.json({
          ok: true,
          data: {
            sourceType: "course",
            courseId: "0199aaaa-9999-4888-8777-666655554444",
            courseName: "初一数学",
            assignmentId: null,
            assignmentTitle: null,
            unitId: "u_1",
            unitTitle: "有理数",
            attemptNo: 1,
            runId: detailRunId,
            attemptId,
            studentId: "0199aaaa-1111-4222-8333-444455556666",
            studentName: "李华",
            status: "submitted",
            scoreAuto: null,
            scoreFinal: null,
            correctCount: 0,
            wrongCount: 0,
            notDoneCount: 0,
            pendingCount: 1,
            startedAt: submittedAt,
            submittedAt,
            activeSec: 30,
            questions: [],
          },
        });
      }
      if (pathname === `/api/kernel/runs/${detailRunId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: detailRunId,
            spec: {
              nodes: [{ nodeId: firstId, materialRefs: [], slots: [{ slotId: "response", itemRef: { itemId: firstId, version: "1.0.0" } }] }],
            },
            publicItems: [{
              itemId: firstId, version: "1.0.0", kind: "ownclass.question.choice",
              publicPayload: { ...question, id: "q1", options: ["A", "B"], hintCount: 0 },
            }],
            initialView: {
              runId: detailRunId,
              nodes: { [firstId]: { allowedCommands: [], feedback: { verdictFields: { outcome: "incorrect" } } } },
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });

    renderRoute(`/t/data/attempts/${attemptId}`);
    await screen.findByRole("navigation", { name: "批改目录" });
    expect(requestedPaths).toEqual([
      `/api/teacher/attempts/${attemptId}`,
      `/api/kernel/runs/${detailRunId}/bootstrap`,
    ]);
  });

  it("单卷详情接口返回服务端错误时展示可重试错误态且不请求运行态启动，重试成功后恢复", async () => {
    const attemptId = "0199aaaa-3333-4444-8555-666677778888";
    const detailRunId = "run_retry_recovered";
    const requestedPaths: string[] = [];
    let detailCalls = 0;

    vi.stubGlobal("fetch", async (input: string) => {
      const { pathname } = new URL(input, "http://localhost");
      requestedPaths.push(pathname);
      if (pathname === `/api/teacher/attempts/${attemptId}`) {
        detailCalls += 1;
        if (detailCalls === 1) {
          return Response.json(
            { ok: false, error: "INTERNAL_ERROR", message: "单卷服务暂时繁忙" },
            { status: 500 },
          );
        }
        return Response.json({
          ok: true,
          data: {
            sourceType: "course",
            courseId: "0199aaaa-9999-4888-8777-666655554444",
            courseName: "初一数学",
            assignmentId: null,
            assignmentTitle: null,
            unitId: "u_1",
            unitTitle: "有理数",
            attemptNo: 1,
            runId: detailRunId,
            attemptId,
            studentId: "0199aaaa-1111-4222-8333-444455556666",
            studentName: "李华",
            status: "submitted",
            scoreAuto: null,
            scoreFinal: null,
            correctCount: 0,
            wrongCount: 0,
            notDoneCount: 0,
            pendingCount: 1,
            startedAt: submittedAt,
            submittedAt,
            activeSec: 30,
            questions: [],
          },
        });
      }
      if (pathname === `/api/kernel/runs/${detailRunId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: detailRunId,
            spec: {
              nodes: [{ nodeId: firstId, materialRefs: [], slots: [{ slotId: "response", itemRef: { itemId: firstId, version: "1.0.0" } }] }],
            },
            publicItems: [{
              itemId: firstId, version: "1.0.0", kind: "ownclass.question.choice",
              publicPayload: { ...question, id: "q1", options: ["A", "B"], hintCount: 0 },
            }],
            initialView: {
              runId: detailRunId,
              nodes: { [firstId]: { allowedCommands: [], feedback: { verdictFields: { outcome: "incorrect" } } } },
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });

    renderRoute(`/t/data/attempts/${attemptId}`);
    expect(await screen.findByText("单卷详情加载失败")).toBeVisible();
    expect(screen.getByText("单卷服务暂时繁忙")).toBeVisible();
    expect(requestedPaths).toEqual([`/api/teacher/attempts/${attemptId}`]);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByRole("navigation", { name: "批改目录" });
    expect(requestedPaths).toEqual([
      `/api/teacher/attempts/${attemptId}`,
      `/api/teacher/attempts/${attemptId}`,
      `/api/kernel/runs/${detailRunId}/bootstrap`,
    ]);
  });
});

describe("single-attempt teacher comment, save-comment, and dynamic-CAS chained revoke", () => {
  it("writes rationale on subjective assert, updates via 保存评语, and chains revoke with dynamically incremented expectedRevision", async () => {
    const subjRunId = "run_subj_comment";
    const nodeId = "an_subj_1";
    const deliveryId = "del_subj_1";
    const commands: Record<string, unknown>[] = [];
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    const baseNode = {
      allowedCommands: ["record_verdict"],
      hasPendingEval: false,
      attempts: [{
        attemptNo: 1,
        deliveries: [{
          factId: deliveryId,
          entries: [{ slotId: "response", payload: { kind: "scalar", value: "任取 x1 < x2 作差" } }],
        }],
      }],
    };

    let revokeStep = 0;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input, "http://localhost");
      if (pathname === `/api/teacher/attempts/${subjRunId}`) return Response.json({}, { status: 404 });
      if (pathname === `/api/kernel/runs/${subjRunId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: subjRunId,
            spec: {
              nodes: [{ nodeId, materialRefs: [], slots: [{ slotId: "response", itemRef: { itemId: nodeId, version: "1.0.0" } }] }],
            },
            publicItems: [{
              itemId: nodeId,
              version: "1.0.0",
              kind: "ownclass.question.response",
              publicPayload: { type: "response", id: "q_subj", stemMd: "证明函数单调性", knowledge: ["函数"], difficulty: 2, hintCount: 0 },
            }],
            initialView: {
              runId: subjRunId,
              nodes: { [nodeId]: { ...baseNode, feedback: { unitVerdicts: [] } } },
            },
            teacherReview: {
              [`${deliveryId}:response`]: {
                defaultUnitId: "auto_response",
                defaultUnitLatestCasRevision: 0,
                manualTargets: [],
                outcome: null,
                rationale: null,
                hasAutoVerdict: false,
              },
            },
          },
        });
      }
      if (pathname === `/api/kernel/runs/${subjRunId}/commands`) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        commands.push(body);
        if (body.action === "assert") {
          const isFirst = commands.filter((c) => c.action === "assert").length === 1;
          const cas = isFirst ? 1 : 2;
          const fid = isFirst ? "vrd_1" : "vrd_2";
          return Response.json({
            ok: true,
            value: {
              fact: { factId: fid, casRevision: cas },
              view: {
                runId: subjRunId,
                nodes: {
                  [nodeId]: {
                    ...baseNode,
                    feedback: {
                      verdictFields: { outcome: "correct", score: 1 },
                      unitVerdicts: [{
                        target: { scope: "slot", deliveryId, slotId: "response", unitId: "auto_response" },
                        outcome: "correct",
                        score: 1,
                        winningLane: "manual",
                        winningFactId: fid,
                        latestCasRevision: cas,
                        rationale: body.rationale,
                      }],
                    },
                  },
                },
              },
            },
          });
        }
        revokeStep += 1;
        const nextCas = revokeStep === 1 ? 3 : 4;
        const stillManual = revokeStep === 1;
        return Response.json({
          ok: true,
          value: {
            fact: { factId: `vrd_rev_${revokeStep}`, casRevision: nextCas },
            view: {
              runId: subjRunId,
              nodes: {
                [nodeId]: {
                  ...baseNode,
                  feedback: stillManual
                    ? {
                        verdictFields: { outcome: "correct", score: 1 },
                        unitVerdicts: [{
                          target: { scope: "slot", deliveryId, slotId: "response", unitId: "auto_response" },
                          outcome: "correct",
                          score: 1,
                          winningLane: "manual",
                          winningFactId: "vrd_1",
                          latestCasRevision: nextCas,
                          rationale: "初评：推理严谨",
                        }],
                      }
                    : { unitVerdicts: [] },
                },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });

    renderRoute(`/t/data/attempts/${subjRunId}`, queryClient);
    const section = await screen.findByText("证明函数单调性").then((el) => el.closest("section")!);

    const commentBox = within(section).getByLabelText("教师评语（选填）");
    fireEvent.change(commentBox, { target: { value: "  初评：推理严谨  " } });
    fireEvent.click(within(section).getByRole("button", { name: "判对（人工 · 1 分）" }));

    await waitFor(() => expect(commands).toHaveLength(1));
    expect(commands[0]).toMatchObject({
      kind: "record_verdict",
      action: "assert",
      lane: "manual",
      expectedRevision: "append_only",
      outcome: "correct",
      score: 1,
      rationale: "初评：推理严谨",
      target: { scope: "slot", deliveryId, slotId: "response", unitId: "auto_response" },
    });
    expect(await within(section).findByRole("button", { name: "撤回人工批改" })).toBeVisible();
    expect(within(within(section).getByRole("region", { name: "已存评语" })).getByText("初评：推理严谨")).toBeVisible();
    expect(within(section).queryByRole("button", { name: "保存评语" })).toBeNull();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["teacher", "pending-marks"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["teacher", "analytics"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["teacher", "question-review"] });

    fireEvent.change(commentBox, { target: { value: "复评：补充边界说明" } });
    const saveCommentBtn = await within(section).findByRole("button", { name: "保存评语" });
    fireEvent.click(saveCommentBtn);

    await waitFor(() => expect(commands).toHaveLength(2));
    expect(commands[1]).toMatchObject({
      kind: "record_verdict",
      action: "assert",
      lane: "manual",
      expectedRevision: "append_only",
      outcome: "correct",
      score: 1,
      rationale: "复评：补充边界说明",
    });
    await waitFor(() => expect(within(within(section).getByRole("region", { name: "已存评语" })).getByText("复评：补充边界说明")).toBeVisible());

    fireEvent.click(within(section).getByRole("button", { name: "撤回人工批改" }));
    await waitFor(() => expect(commands).toHaveLength(4));
    expect(commands[2]).toMatchObject({
      kind: "record_verdict",
      action: "revoke",
      revokedFactId: "vrd_2",
      expectedRevision: 2,
    });
    expect(commands[3]).toMatchObject({
      kind: "record_verdict",
      action: "revoke",
      revokedFactId: "vrd_1",
      expectedRevision: 3,
    });
    await waitFor(() => expect(within(section).getByText("待人工批改")).toBeVisible());
    expect(within(section).queryByRole("button", { name: "撤回人工批改" })).toBeNull();
  });

  it("overrides an objective auto verdict with comment and restores auto outcome on revoke", async () => {
    const objRunId = "run_obj_override";
    const nodeId = "an_obj_1";
    const deliveryId = "del_obj_1";
    const commands: Record<string, unknown>[] = [];

    const baseNode = {
      allowedCommands: ["record_verdict"],
      hasPendingEval: false,
      attempts: [{
        attemptNo: 1,
        deliveries: [{
          factId: deliveryId,
          entries: [{ slotId: "response", payload: { kind: "scalar", value: "B" } }],
        }],
      }],
    };

    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input, "http://localhost");
      if (pathname === `/api/teacher/attempts/${objRunId}`) return Response.json({}, { status: 404 });
      if (pathname === `/api/kernel/runs/${objRunId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: objRunId,
            spec: {
              nodes: [{ nodeId, materialRefs: [], slots: [{ slotId: "response", itemRef: { itemId: nodeId, version: "1.0.0" } }] }],
            },
            publicItems: [{
              itemId: nodeId,
              version: "1.0.0",
              kind: "ownclass.question.choice",
              publicPayload: { ...question, id: "q_obj", stemMd: "客观题人工覆写", options: ["A", "B"], hintCount: 0 },
            }],
            initialView: {
              runId: objRunId,
              nodes: {
                [nodeId]: {
                  ...baseNode,
                  feedback: {
                    verdictFields: { outcome: "incorrect", score: 0 },
                    unitVerdicts: [{
                      target: { scope: "slot", deliveryId, slotId: "response", unitId: "auto_response" },
                      outcome: "incorrect",
                      score: 0,
                      winningLane: "auto",
                      winningFactId: "vrd_auto_1",
                      latestCasRevision: 1,
                    }],
                  },
                },
              },
            },
          },
        });
      }
      if (pathname === `/api/kernel/runs/${objRunId}/commands`) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        commands.push(body);
        if (body.action === "assert") {
          return Response.json({
            ok: true,
            value: {
              fact: { factId: "vrd_man_1", casRevision: 2 },
              view: {
                runId: objRunId,
                nodes: {
                  [nodeId]: {
                    ...baseNode,
                    feedback: {
                      verdictFields: { outcome: "correct", score: 1 },
                      unitVerdicts: [{
                        target: { scope: "slot", deliveryId, slotId: "response", unitId: "auto_response" },
                        outcome: "correct",
                        score: 1,
                        winningLane: "manual",
                        winningFactId: "vrd_man_1",
                        latestCasRevision: 2,
                        rationale: body.rationale,
                      }],
                    },
                  },
                },
              },
            },
          });
        }
        return Response.json({
          ok: true,
          value: {
            fact: { factId: "vrd_rev_obj", casRevision: 3 },
            view: {
              runId: objRunId,
              nodes: {
                [nodeId]: {
                  ...baseNode,
                  feedback: {
                    verdictFields: { outcome: "incorrect", score: 0 },
                    unitVerdicts: [{
                      target: { scope: "slot", deliveryId, slotId: "response", unitId: "auto_response" },
                      outcome: "incorrect",
                      score: 0,
                      winningLane: "auto",
                      winningFactId: "vrd_auto_1",
                      latestCasRevision: 3,
                    }],
                  },
                },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });

    renderRoute(`/t/data/attempts/${objRunId}`);
    const section = await screen.findByText("客观题人工覆写").then((el) => el.closest("section")!);
    expect(within(section).queryByRole("button", { name: "撤回人工批改" })).toBeNull();

    fireEvent.change(within(section).getByLabelText("教师评语（选填）"), { target: { value: "勘误给分" } });
    fireEvent.click(within(section).getByRole("button", { name: "判对（人工 · 1 分）" }));
    await waitFor(() => expect(commands).toHaveLength(1));
    expect(await within(section).findByRole("button", { name: "撤回人工批改" })).toBeVisible();

    fireEvent.click(within(section).getByRole("button", { name: "撤回人工批改" }));
    await waitFor(() => expect(commands).toHaveLength(2));
    expect(commands[1]).toMatchObject({
      kind: "record_verdict",
      action: "revoke",
      revokedFactId: "vrd_man_1",
      expectedRevision: 2,
    });
    await waitFor(() => expect(within(section).getByText(/已判错/)).toBeVisible());
    expect(within(section).queryByRole("button", { name: "撤回人工批改" })).toBeNull();
  });

  it("supports personal management portal grading and revoke when unitVerdicts is undefined", async () => {
    const pRunId = "run_personal_manage";
    const nodeId = "an_p_1";
    const deliveryId = "del_p_1";
    const commands: Record<string, unknown>[] = [];

    const baseNode = {
      allowedCommands: ["record_verdict"],
      hasPendingEval: false,
      attempts: [{
        attemptNo: 1,
        deliveries: [{
          factId: deliveryId,
          entries: [{ slotId: "response", payload: { kind: "scalar", value: "自学答案" } }],
        }],
      }],
    };

    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input, "http://localhost");
      if (pathname === `/api/teacher/attempts/${pRunId}`) return Response.json({}, { status: 404 });
      if (pathname === `/api/kernel/runs/${pRunId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: pRunId,
            spec: {
              nodes: [{ nodeId, materialRefs: [], slots: [{ slotId: "response", itemRef: { itemId: nodeId, version: "1.0.0" } }] }],
            },
            publicItems: [{
              itemId: nodeId,
              version: "1.0.0",
              kind: "ownclass.question.response",
              publicPayload: { type: "response", id: "q_p", stemMd: "个人管理端主观题", knowledge: [], difficulty: 1, hintCount: 0 },
            }],
            initialView: {
              runId: pRunId,
              nodes: {
                [nodeId]: {
                  ...baseNode,
                  feedback: { verdictFields: { outcome: "correct", score: 1 } },
                },
              },
            },
            teacherReview: {
              [`${deliveryId}:response`]: {
                defaultUnitId: "auto_response",
                defaultUnitLatestCasRevision: 1,
                manualTargets: [{
                  unitId: "auto_response",
                  latestCasRevision: 1,
                  activeManualFactIds: ["vrd_p_1"],
                }],
                outcome: "correct",
                rationale: "个人复盘备注",
                hasAutoVerdict: false,
              },
            },
          },
        });
      }
      if (pathname === `/api/kernel/runs/${pRunId}/commands`) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        commands.push(body);
        if (body.action === "revoke") {
          return Response.json({
            ok: true,
            value: {
              fact: { factId: "vrd_p_rev", casRevision: 2 },
              view: {
                runId: pRunId,
                nodes: { [nodeId]: { ...baseNode, feedback: {} } },
              },
            },
          });
        }
        return Response.json({
          ok: true,
          value: {
            fact: { factId: "vrd_p_2", casRevision: 3 },
            view: {
              runId: pRunId,
              nodes: { [nodeId]: { ...baseNode, feedback: { verdictFields: { outcome: "incorrect", score: 0 } } } },
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });

    renderRoute(`/p/manage/data/attempts/${pRunId}`, undefined, "personal");
    const section = await screen.findByText("个人管理端主观题").then((el) => el.closest("section")!);
    expect(within(section).getByLabelText("教师评语（选填）")).toHaveValue("个人复盘备注");
    fireEvent.click(within(section).getByRole("button", { name: "撤回人工批改" }));

    await waitFor(() => expect(commands).toHaveLength(1));
    expect(commands[0]).toMatchObject({
      kind: "record_verdict",
      action: "revoke",
      revokedFactId: "vrd_p_1",
      expectedRevision: 1,
    });
    await waitFor(() => expect(within(section).getByText("待人工批改")).toBeVisible());

    fireEvent.click(within(section).getByRole("button", { name: "判错（人工 · 0 分）" }));
    await waitFor(() => expect(commands).toHaveLength(2));
    expect(commands[1]).toMatchObject({
      kind: "record_verdict",
      action: "assert",
      outcome: "incorrect",
      target: { scope: "slot", deliveryId, slotId: "response", unitId: "auto_response" },
    });
  });
});
