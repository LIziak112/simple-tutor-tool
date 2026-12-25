import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DeliveryId, SlotId } from "@learning-kernel/core";
import type { AnalyticsFocusCard } from "@tutor/contract";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FocusCard } from "@/features/insights/FocusCard";
import { createPortalRoutes } from "@/portals/routes";
import { createTestRuntime, TestPortalProvider } from "@/test/portal-fixture";
import { applyManualAssertReceipt, extractVerdictReceipt } from "@/kernel/KernelTeacherSlotGradingPanel";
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

  const mkAttemptDetailPayload = (attemptId: string, detailRunId: string) => ({
    sourceType: "course", courseId: "0199aaaa-9999-4888-8777-666655554444", courseName: "初一数学",
    assignmentId: null, assignmentTitle: null, unitId: "u_1", unitTitle: "有理数", attemptNo: 1,
    runId: detailRunId, attemptId, studentId: "0199aaaa-1111-4222-8333-444455556666", studentName: "李华",
    status: "submitted", scoreAuto: null, scoreFinal: null, correctCount: 0, wrongCount: 0, notDoneCount: 0,
    pendingCount: 1, startedAt: submittedAt, submittedAt, activeSec: 30, questions: [],
  });

  const mkSingleChoiceBootstrap = (detailRunId: string) => ({
    runId: detailRunId,
    spec: { nodes: [{ nodeId: firstId, materialRefs: [], slots: [{ slotId: "response", itemRef: { itemId: firstId, version: "1.0.0" } }] }] },
    publicItems: [{ itemId: firstId, version: "1.0.0", kind: "ownclass.question.choice", publicPayload: { ...question, id: "q1", options: ["A", "B"], hintCount: 0 } }],
    initialView: { runId: detailRunId, nodes: { [firstId]: { allowedCommands: [], feedback: { verdictFields: { outcome: "incorrect" } } } } },
  });

  it("resolves UUID attemptId directly via detail.runId without fetching /api/teacher/attempts list", async () => {
    const attemptId = "0199aaaa-2222-4333-8444-555566667777";
    const detailRunId = "run_beyond_page_50";
    const requestedPaths: string[] = [];

    vi.stubGlobal("fetch", async (input: string) => {
      const { pathname } = new URL(input, "http://localhost");
      requestedPaths.push(pathname);
      if (pathname === `/api/teacher/attempts/${attemptId}`) return Response.json({ ok: true, data: mkAttemptDetailPayload(attemptId, detailRunId) });
      if (pathname === `/api/kernel/runs/${detailRunId}/bootstrap`) return Response.json({ ok: true, value: mkSingleChoiceBootstrap(detailRunId) });
      throw new Error(`Unexpected request: ${pathname}`);
    });

    renderRoute(`/t/data/attempts/${attemptId}`);
    await screen.findByRole("navigation", { name: "批改目录" });
    expect(requestedPaths).toEqual([`/api/teacher/attempts/${attemptId}`, `/api/kernel/runs/${detailRunId}/bootstrap`]);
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
        return detailCalls === 1
          ? Response.json({ ok: false, error: "INTERNAL_ERROR", message: "单卷服务暂时繁忙" }, { status: 500 })
          : Response.json({ ok: true, data: mkAttemptDetailPayload(attemptId, detailRunId) });
      }
      if (pathname === `/api/kernel/runs/${detailRunId}/bootstrap`) return Response.json({ ok: true, value: mkSingleChoiceBootstrap(detailRunId) });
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

function slotTarget(nodeId: string, deliveryId: string, unitId = "auto_response") {
  return { scope: "slot", deliveryId, nodeId, slotId: "response", unitId };
}

function pendingFeedback(nodeId: string, deliveryId: string, latestCasRevision: number, unitId = "auto_response") {
  return {
    unitVerdicts: [{ target: slotTarget(nodeId, deliveryId, unitId), latestCasRevision, status: "pending", diagnosticTags: [] }],
  };
}

function manualFeedback(
  nodeId: string, deliveryId: string, factId: string, latestCasRevision: number,
  outcome: "correct" | "incorrect", rationale: string | null, unitId = "auto_response",
) {
  const verdictFields = { outcome, score: outcome === "correct" ? 1 : 0, rationale };
  return {
    verdictFields,
    unitVerdicts: [{
      ...verdictFields, target: slotTarget(nodeId, deliveryId, unitId), latestCasRevision,
      status: "resolved", diagnosticTags: [], winningLane: "manual", winningFactId: factId,
    }],
  };
}

function gradingCommand(init: RequestInit | undefined, expectedRunId: string) {
  const headers = new Headers(init?.headers);
  expect([init?.method, headers.get("x-portal"), headers.get("content-type"), init?.credentials])
    .toEqual(["POST", "teacher", "application/json", "include"]);
  if (typeof init?.body !== "string") throw new Error("缺少批改命令正文");
  const body = JSON.parse(init.body);
  expect(body).toMatchObject({
    runId: expectedRunId, kind: "record_verdict", operationId: expect.stringMatching(/\S/), expectedRevision: expect.any(Number),
  });
  return body;
}

function refreshedView(init: RequestInit | undefined, view: unknown) {
  expect([init?.method, new Headers(init?.headers).get("x-portal"), init?.credentials, init?.body])
    .toEqual(["GET", "teacher", "include", undefined]);
  return Response.json({ ok: true, value: view });
}

async function refreshOldCard(section: HTMLElement, commands: readonly unknown[]) {
  expect(within(section).getByText(/缺少完整的批改目标或版本/)).toBeVisible();
  expect(within(section).queryByRole("button", { name: /判对|判错|保存部分分|撤回人工批改/ })).toBeNull();
  expect(within(section).queryByLabelText("教师评语（选填）")).toBeNull();
  expect(commands).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "刷新批改结果" }));
  await waitFor(() => expect(within(section).getByLabelText("教师评语（选填）")).toBeEnabled());
  expect(commands).toHaveLength(0);
}

describe("single-attempt teacher comment, save-comment, and dynamic-CAS chained revoke", () => {
  it("writes rationale on subjective assert, updates via 保存评语, and chains revoke with dynamically incremented expectedRevision", async () => {
    const subjRunId = "run_subj_comment";
    const nodeId = "an_subj_1";
    const deliveryId = "del_subj_1";
    const commands: Record<string, unknown>[] = [];
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    const baseNode = {
      nodeId,
      allowedCommands: ["record_verdict"],
      hasPendingEval: false,
      attempts: [{
        attemptNo: 1,
        deliveries: [{
          factId: deliveryId, nodeId, runId: subjRunId,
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
              nodes: { [nodeId]: { ...baseNode, hasPendingEval: true, feedback: pendingFeedback(nodeId, deliveryId, 0) } },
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
        const body = gradingCommand(init, subjRunId);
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
                        target: slotTarget(nodeId, deliveryId),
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
                  hasPendingEval: !stillManual,
                  feedback: stillManual
                    ? {
                        verdictFields: { outcome: "correct", score: 1 },
                        unitVerdicts: [{
                          target: slotTarget(nodeId, deliveryId),
                          outcome: "correct",
                          score: 1,
                          winningLane: "manual",
                          winningFactId: "vrd_1",
                          latestCasRevision: nextCas,
                          rationale: "初评：推理严谨",
                        }],
                      }
                    : pendingFeedback(nodeId, deliveryId, 4),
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
      expectedRevision: 0,
      outcome: "correct",
      score: 1,
      rationale: "初评：推理严谨",
      target: slotTarget(nodeId, deliveryId),
    });
    expect(await within(section).findByRole("button", { name: "撤回人工批改" })).toBeVisible();
    expect(within(within(section).getByRole("region", { name: "已存评语" })).getByText("初评：推理严谨")).toBeVisible();
    expect(within(section).queryByRole("button", { name: "保存评语" })).toBeNull();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["teacher", "pending-marks"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["teacher", "analytics"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["teacher", "question-review"] });

    fireEvent.change(within(section).getByLabelText("教师评语（选填）"), { target: { value: "复评：补充边界说明" } });
    const saveCommentBtn = await within(section).findByRole("button", { name: "保存评语" });
    fireEvent.click(saveCommentBtn);

    await waitFor(() => expect(commands).toHaveLength(2));
    expect(commands[1]).toMatchObject({
      kind: "record_verdict",
      action: "assert",
      lane: "manual",
      expectedRevision: 1,
      target: slotTarget(nodeId, deliveryId),
      outcome: "correct",
      score: 1,
      rationale: "复评：补充边界说明",
    });
    await waitFor(() => expect(within(within(section).getByRole("region", { name: "已存评语" })).getByText("复评：补充边界说明")).toBeVisible());

    fireEvent.click(within(section).getByRole("button", { name: "撤回人工批改" }));
    await waitFor(() => expect(within(section).getByLabelText("教师评语（选填）")).toHaveValue("初评：推理严谨"));
    expect(commands).toHaveLength(3);
    expect(within(within(section).getByRole("region", { name: "已存评语" })).getByText("初评：推理严谨")).toBeVisible();
    fireEvent.click(within(section).getByRole("button", { name: "撤回人工批改" }));
    await waitFor(() => expect(commands).toHaveLength(4));
    expect(commands[2]).toMatchObject({
      kind: "record_verdict",
      action: "revoke",
      revokedFactId: "vrd_2",
      expectedRevision: 2,
      target: slotTarget(nodeId, deliveryId),
    });
    expect(commands[3]).toMatchObject({
      kind: "record_verdict",
      action: "revoke",
      revokedFactId: "vrd_1",
      expectedRevision: 3,
      target: slotTarget(nodeId, deliveryId),
    });
    await waitFor(() => expect(within(section).getByText("待人工批改")).toBeVisible());
    expect(within(section).queryByRole("button", { name: "撤回人工批改" })).toBeNull();
  });

  it.each([0, 1])("overrides an objective auto verdict with comment and restores auto outcome on revoke, revision %i", async initial => {
    const objRunId = "run_obj_override";
    const nodeId = "an_obj_1";
    const deliveryId = "del_obj_1";
    const commands: Record<string, unknown>[] = [];

    const baseNode = {
      nodeId,
      allowedCommands: ["record_verdict"],
      hasPendingEval: false,
      attempts: [{
        attemptNo: 1,
        deliveries: [{
          factId: deliveryId, nodeId, runId: objRunId,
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
                      target: slotTarget(nodeId, deliveryId),
                      outcome: "incorrect",
                      score: 0,
                      winningLane: "auto",
                      winningFactId: "vrd_auto_1",
                      latestCasRevision: initial,
                    }],
                  },
                },
              },
            },
          },
        });
      }
      if (pathname === `/api/kernel/runs/${objRunId}/commands`) {
        const body = gradingCommand(init, objRunId);
        commands.push(body);
        if (body.action === "assert") {
          return Response.json({
            ok: true,
            value: {
              fact: { factId: "vrd_man_1", casRevision: initial + 1 },
              view: {
                runId: objRunId,
                nodes: {
                  [nodeId]: {
                    ...baseNode,
                    feedback: {
                      verdictFields: { outcome: "correct", score: 1 },
                      unitVerdicts: [{
                        target: slotTarget(nodeId, deliveryId),
                        outcome: "correct",
                        score: 1,
                        winningLane: "manual",
                        winningFactId: "vrd_man_1",
                        latestCasRevision: initial + 1,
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
            fact: { factId: "vrd_rev_obj", casRevision: initial + 2 },
            view: {
              runId: objRunId,
              nodes: {
                [nodeId]: {
                  ...baseNode,
                  feedback: {
                    verdictFields: { outcome: "incorrect", score: 0 },
                    unitVerdicts: [{
                      target: slotTarget(nodeId, deliveryId),
                      outcome: "incorrect",
                      score: 0,
                      winningLane: "auto",
                      winningFactId: "vrd_auto_1",
                      latestCasRevision: initial + 2,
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
    expect(commands[0]).toMatchObject({
      action: "assert", lane: "manual", outcome: "correct", score: 1, expectedRevision: initial,
      target: slotTarget(nodeId, deliveryId), rationale: "勘误给分",
    });
    expect(await within(section).findByRole("button", { name: "撤回人工批改" })).toBeVisible();

    fireEvent.click(within(section).getByRole("button", { name: "撤回人工批改" }));
    await waitFor(() => expect(commands).toHaveLength(2));
    expect(commands[1]).toMatchObject({
      kind: "record_verdict",
      action: "revoke",
      revokedFactId: "vrd_man_1",
      expectedRevision: initial + 1,
      target: slotTarget(nodeId, deliveryId),
    });
    await waitFor(() => expect(within(section).getByText(/已判错/)).toBeVisible());
    expect(within(section).queryByRole("button", { name: "撤回人工批改" })).toBeNull();
  });

  it("个人管理端旧摘要缺判分单元时只读，刷新取得本次完整目标后可撤回与改判", async () => {
    const pRunId = "run_personal_manage";
    const nodeId = "an_p_1";
    const deliveryId = "del_p_1";
    const commands: Record<string, unknown>[] = [];

    const baseNode = {
      nodeId,
      allowedCommands: ["record_verdict"],
      hasPendingEval: false,
      attempts: [{
        attemptNo: 1,
        deliveries: [{
          factId: deliveryId, nodeId, runId: pRunId,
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
      if (pathname === `/api/kernel/runs/${pRunId}/view`) {
        return refreshedView(init, {
          runId: pRunId,
          nodes: { [nodeId]: { ...baseNode, feedback: manualFeedback(nodeId, deliveryId, "vrd_p_1", 1, "correct", "个人复盘备注") } },
        });
      }
      if (pathname === `/api/kernel/runs/${pRunId}/commands`) {
        const body = gradingCommand(init, pRunId);
        commands.push(body);
        if (body.action === "revoke") {
          return Response.json({
            ok: true,
            value: {
              fact: { factId: "vrd_p_rev", casRevision: 2 },
              view: {
                runId: pRunId,
                nodes: { [nodeId]: { ...baseNode, hasPendingEval: true, feedback: pendingFeedback(nodeId, deliveryId, 2) } },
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
              nodes: { [nodeId]: { ...baseNode, feedback: manualFeedback(nodeId, deliveryId, "vrd_p_2", 3, "incorrect", null) } },
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });

    renderRoute(`/p/manage/data/attempts/${pRunId}`, undefined, "personal");
    const section = await screen.findByText("个人管理端主观题").then((el) => el.closest("section")!);
    await refreshOldCard(section, commands);
    expect(within(section).getByLabelText("教师评语（选填）")).toHaveValue("个人复盘备注");
    fireEvent.click(within(section).getByRole("button", { name: "撤回人工批改" }));

    await waitFor(() => expect(commands).toHaveLength(1));
    expect(commands[0]).toMatchObject({
      kind: "record_verdict",
      action: "revoke",
      revokedFactId: "vrd_p_1",
      expectedRevision: 1,
      target: slotTarget(nodeId, deliveryId),
    });
    await waitFor(() => expect(within(section).getByText("待人工批改")).toBeVisible());

    fireEvent.click(within(section).getByRole("button", { name: "判错（人工 · 0 分）" }));
    await waitFor(() => expect(commands).toHaveLength(2));
    expect(commands[1]).toMatchObject({
      kind: "record_verdict",
      action: "assert",
      outcome: "incorrect",
      expectedRevision: 2, score: 0,
      target: slotTarget(nodeId, deliveryId),
    });
    await waitFor(() => expect(within(section).getByText(/已判错/)).toBeVisible());
  });
});

describe("F-03 monotonic HostProjectionGate, unmasked teacherReview, and partial sky tone", () => {
  const mkVersion = (runSeq: number) => ({
    restoreIncarnation: 1, authContextEpoch: 1, runSeq, policyRevision: 0, deadlineRevision: 0,
  });
  const mkNode = (delId: string, answer: string, feedback: Record<string, unknown>, allowed = ["record_verdict"]) => ({
    allowedCommands: allowed,
    hasPendingEval: false,
    attempts: [{ attemptNo: 1, deliveries: [{ factId: delId, runSeq: 1, entries: [{ slotId: "response", payload: { kind: "scalar", value: answer } }] }] }],
    feedback,
  });
  const answerNode = (
    runId: string, nodeId: string, deliveryId: string, answer: string, feedback: Record<string, unknown>, pending = false,
  ) => ({
    nodeId, allowedCommands: ["record_verdict"], hasPendingEval: pending,
    attempts: [{ sequence: 1, deliveries: [{
      nodeId, runId, factId: deliveryId, entries: [{ slotId: "response", payload: { kind: "scalar", value: answer } }],
    }] }],
    feedback,
  });

  it("rejects out-of-order stale projectionVersion (runSeq=11 arrives before runSeq=10) without left/right rail tear", async () => {
    const raceRunId = "run_fast_cross_grade";
    const [q1, q2, del1, del2] = ["an_fast_1", "an_fast_2", "del_fast_1", "del_fast_2"];
    const commands: Record<string, unknown>[] = [];
    const first = (feedback: Record<string, unknown>, pending = false) => answerNode(raceRunId, q1, del1, "学生答1", feedback, pending);
    const second = (feedback: Record<string, unknown>, pending = false) => answerNode(raceRunId, q2, del2, "学生答2", feedback, pending);
    const slowQ1Deferred: { resolve?: (res: Response) => void } = {};
    const slowQ1Promise = new Promise<Response>((resolve) => { slowQ1Deferred.resolve = resolve; });

    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input, "http://localhost");
      if (pathname === `/api/teacher/attempts/${raceRunId}`) return Response.json({}, { status: 404 });
      if (pathname === `/api/kernel/runs/${raceRunId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: raceRunId,
            spec: { nodes: [q1, q2].map((nodeId) => ({ nodeId, materialRefs: [], slots: [{ slotId: "response", itemRef: { itemId: nodeId, version: "1.0.0" } }] })) },
            publicItems: [
              { itemId: q1, version: "1.0.0", kind: "ownclass.question.response", publicPayload: { type: "response", id: "qf1", stemMd: "快批第1题题干", knowledge: [], difficulty: 1, hintCount: 0 } },
              { itemId: q2, version: "1.0.0", kind: "ownclass.question.response", publicPayload: { type: "response", id: "qf2", stemMd: "快批第2题题干", knowledge: [], difficulty: 1, hintCount: 0 } },
            ],
            initialView: {
              runId: raceRunId, projectionVersion: mkVersion(5),
              nodes: {
                [q1]: first(pendingFeedback(q1, del1, 0), true),
                [q2]: second(pendingFeedback(q2, del2, 1), true),
              },
            },
          },
        });
      }
      if (pathname === `/api/kernel/runs/${raceRunId}/commands`) {
        const body = gradingCommand(init, raceRunId);
        commands.push(body);
        if (body.target?.deliveryId === del1) return slowQ1Promise;
        return Response.json({
          ok: true,
          value: {
            fact: { factId: "vrd_fast_2", casRevision: 2 },
            view: {
              runId: raceRunId, projectionVersion: mkVersion(11),
              nodes: {
                [q1]: first(manualFeedback(q1, del1, "vrd_fast_1", 1, "correct", "第1题批注")),
                [q2]: second(manualFeedback(q2, del2, "vrd_fast_2", 2, "incorrect", "第2题批注")),
              },
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });

    renderRoute(`/t/data/attempts/${raceRunId}`);
    const sec1 = await screen.findByText("快批第1题题干").then((el) => el.closest("section")!);
    const sec2 = screen.getByText("快批第2题题干").closest("section")!;
    const nav = screen.getByRole("navigation", { name: "批改目录" });

    fireEvent.change(within(sec1).getByLabelText("教师评语（选填）"), { target: { value: "第1题批注" } });
    fireEvent.click(within(sec1).getByRole("button", { name: "判对（人工 · 1 分）" }));
    fireEvent.change(within(sec2).getByLabelText("教师评语（选填）"), { target: { value: "第2题批注" } });
    fireEvent.click(within(sec2).getByRole("button", { name: "判错（人工 · 0 分）" }));

    await waitFor(() => expect(within(nav).getByRole("link", { name: "第 2 题（已判错）" })).toBeVisible());
    expect(within(nav).getByRole("link", { name: "第 1 题（已判对）" })).toBeVisible();
    expect(commands).toEqual([
      expect.objectContaining({ target: slotTarget(q1, del1), expectedRevision: 0, score: 1, rationale: "第1题批注" }),
      expect.objectContaining({ target: slotTarget(q2, del2), expectedRevision: 1, score: 0, rationale: "第2题批注" }),
    ]);

    slowQ1Deferred.resolve?.(Response.json({
      ok: true,
      value: {
        fact: { factId: "vrd_fast_1", casRevision: 1 },
        view: {
          runId: raceRunId, projectionVersion: mkVersion(10),
          nodes: {
            [q1]: first(manualFeedback(q1, del1, "vrd_fast_1", 1, "correct", "第1题批注")),
            [q2]: second(pendingFeedback(q2, del2, 1), true),
          },
        },
      },
    }));

    await waitFor(() => expect(within(sec1).getByRole("button", { name: "判对（人工 · 1 分）" })).not.toBeDisabled());
    expect(within(nav).getByRole("link", { name: "第 1 题（已判对）" })).toBeVisible();
    expect(within(nav).getByRole("link", { name: "第 2 题（已判错）" })).toBeVisible();
    expect(within(sec2).getByText(/已判错/)).toBeVisible();
    expect(within(within(sec2).getByRole("region", { name: "已存评语" })).getByText("第2题批注")).toBeVisible();
    expect(within(sec2).getByRole("button", { name: "撤回人工批改" })).toBeVisible();
  });

  it.each(["auto_response", "rubric_custom_unit"])("旧摘要不能授权手批，刷新后使用当前判分单元 %s", async unitId => {
    const unmaskRunId = "run_unmask_null_review";
    const [nodeId, deliveryId] = ["an_unmask_1", "del_unmask_1"];
    const sentCommands: Record<string, unknown>[] = [];

    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input, "http://localhost");
      if (pathname === `/api/teacher/attempts/${unmaskRunId}`) return Response.json({}, { status: 404 });
      if (pathname === `/api/kernel/runs/${unmaskRunId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: unmaskRunId,
            spec: { nodes: [{ nodeId, materialRefs: [], slots: [{ slotId: "response", itemRef: { itemId: nodeId, version: "1.0.0" } }] }] },
            publicItems: [{ itemId: nodeId, version: "1.0.0", kind: "ownclass.question.response", publicPayload: { type: "response", id: "qu1", stemMd: "解方程并检验", knowledge: [], difficulty: 1, hintCount: 0 } }],
            initialView: { runId: unmaskRunId, nodes: { [nodeId]: mkNode(deliveryId, "x = 3", { unitVerdicts: [] }) } },
            teacherReview: {
              [`${deliveryId}:response`]: {
                defaultUnitId: "rubric_custom_unit", defaultUnitLatestCasRevision: 0, manualTargets: [],
                outcome: null, rationale: null, hasAutoVerdict: false,
              },
            },
          },
        });
      }
      if (pathname === `/api/kernel/runs/${unmaskRunId}/view`) {
        return refreshedView(init, {
          runId: unmaskRunId,
          nodes: { [nodeId]: answerNode(unmaskRunId, nodeId, deliveryId, "x = 3", pendingFeedback(nodeId, deliveryId, 0, unitId), true) },
        });
      }
      if (pathname === `/api/kernel/runs/${unmaskRunId}/commands`) {
        sentCommands.push(gradingCommand(init, unmaskRunId));
        return Response.json({
          ok: true,
          value: {
            fact: { factId: "vrd_unmask_1", casRevision: 1 },
            view: {
              runId: unmaskRunId, nodes: {
                [nodeId]: answerNode(unmaskRunId, nodeId, deliveryId, "x = 3",
                  manualFeedback(nodeId, deliveryId, "vrd_unmask_1", 1, "correct", "检验完整", unitId)),
              },
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });

    renderRoute(`/t/data/attempts/${unmaskRunId}`);
    const section = await screen.findByText("解方程并检验").then((el) => el.closest("section")!);
    expect(within(section).queryByRole("button", { name: "撤回人工批改" })).toBeNull();

    await refreshOldCard(section, sentCommands);
    fireEvent.change(within(section).getByLabelText("教师评语（选填）"), { target: { value: "检验完整" } });
    fireEvent.click(within(section).getByRole("button", { name: "判对（人工 · 1 分）" }));

    await waitFor(() => expect(sentCommands).toHaveLength(1));
    expect(sentCommands[0]).toMatchObject({
      action: "assert", target: slotTarget(nodeId, deliveryId, unitId), expectedRevision: 0, rationale: "检验完整",
    });
    expect(await within(section).findByRole("button", { name: "撤回人工批改" })).toBeVisible();
    expect(screen.getByRole("link", { name: "第 1 题（已判对）" })).toBeVisible();
  });

  it("renders consistent sky tone for partial outcome across directory tile, legend dot, and question header badge", async () => {
    const [partialRunId, nodeId] = ["run_partial_sky", "an_partial_1"];
    vi.stubGlobal("fetch", async (input: string) => {
      const { pathname } = new URL(input, "http://localhost");
      if (pathname === `/api/teacher/attempts/${partialRunId}`) return Response.json({}, { status: 404 });
      if (pathname === `/api/kernel/runs/${partialRunId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: partialRunId,
            spec: { nodes: [{ nodeId, materialRefs: [], slots: [{ slotId: "response", itemRef: { itemId: nodeId, version: "1.0.0" } }] }] },
            publicItems: [{ itemId: nodeId, version: "1.0.0", kind: "ownclass.question.response", publicPayload: { type: "response", id: "qp1", stemMd: "多空部分得分题", knowledge: [], difficulty: 2, hintCount: 0 } }],
            initialView: { runId: partialRunId, nodes: { [nodeId]: mkNode("del_partial_1", "半对答案", { verdictFields: { outcome: "partial", score: 0.5 }, unitVerdicts: [] }, []) } },
          },
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });

    renderRoute(`/t/data/attempts/${partialRunId}`);
    const nav = await screen.findByRole("navigation", { name: "批改目录" });
    const tile = within(nav).getByRole("link", { name: "第 1 题（部分得分）" });
    expect(tile.className).toContain("border-sky-500/40");
    expect(tile.className).toContain("bg-sky-500/15");
    expect(tile.className).toContain("text-sky-700");
    expect(tile.className).toContain("max-md:min-h-11");
    expect(tile.className).toContain("pointer-coarse:min-h-11");
    expect(within(nav).getByText("部分得分").querySelector("i")?.className).toContain("bg-sky-500");

    const section = screen.getByText("多空部分得分题").closest("section")!;
    const headerBadge = within(section).getByText("部分得分").closest("span")!;
    expect(headerBadge.className).toContain("bg-sky-500/12");
    expect(headerBadge.className).toContain("text-sky-700");
    expect(headerBadge).toHaveTextContent("0.5 分");
  });

  it("个人端旧摘要只读，刷新后保留跨题乱序回复中的评语和逐笔撤回链", async () => {
    const [pRaceId, q1, q2, del1, del2] = ["run_personal_race", "an_pr_1", "an_pr_2", "del_pr_1", "del_pr_2"];
    const commands: Record<string, unknown>[] = [];
    const slowQ1: { resolve?: (res: Response) => void } = {};
    const slowQ1Promise = new Promise<Response>((resolve) => { slowQ1.resolve = resolve; });
    let revokeCount = 0;
    const first = (feedback: Record<string, unknown>, pending = false) => answerNode(pRaceId, q1, del1, "答1", feedback, pending);
    const second = (feedback: Record<string, unknown>, pending = false) => answerNode(pRaceId, q2, del2, "答2", feedback, pending);
    const oldFirst = (revision: number) => first(manualFeedback(q1, del1, "vrd_boot_1", revision, "correct", "旧评语"));
    const updatedFirst = first(manualFeedback(q1, del1, "vrd_pr_1_new", 2, "correct", "新评语"));
    const updatedSecond = second(manualFeedback(q2, del2, "vrd_pr_2", 1, "incorrect", "第2题评语"));

    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input, "http://localhost");
      if (pathname === `/api/teacher/attempts/${pRaceId}`) return Response.json({}, { status: 404 });
      if (pathname === `/api/kernel/runs/${pRaceId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: pRaceId,
            spec: { nodes: [q1, q2].map((nodeId) => ({ nodeId, materialRefs: [], slots: [{ slotId: "response", itemRef: { itemId: nodeId, version: "1.0.0" } }] })) },
            publicItems: [
              { itemId: q1, version: "1.0.0", kind: "ownclass.question.response", publicPayload: { type: "response", id: "qpr1", stemMd: "个人端乱序第1题", knowledge: [], difficulty: 1, hintCount: 0 } },
              { itemId: q2, version: "1.0.0", kind: "ownclass.question.response", publicPayload: { type: "response", id: "qpr2", stemMd: "个人端乱序第2题", knowledge: [], difficulty: 1, hintCount: 0 } },
            ],
            initialView: {
              runId: pRaceId, projectionVersion: mkVersion(5),
              nodes: { [q1]: mkNode(del1, "答1", { verdictFields: { outcome: "correct", score: 1 } }), [q2]: mkNode(del2, "答2", {}) },
            },
            teacherReview: {
              [`${del1}:response`]: {
                defaultUnitId: "auto_response", defaultUnitLatestCasRevision: 1,
                manualTargets: [{ unitId: "auto_response", latestCasRevision: 1, activeManualFactIds: ["vrd_boot_1"] }],
                outcome: "correct", rationale: "旧评语", hasAutoVerdict: false,
              },
            },
          },
        });
      }
      if (pathname === `/api/kernel/runs/${pRaceId}/view`) {
        return refreshedView(init, {
          runId: pRaceId, projectionVersion: mkVersion(6),
          nodes: { [q1]: oldFirst(1), [q2]: second(pendingFeedback(q2, del2, 0), true) },
        });
      }
      if (pathname === `/api/kernel/runs/${pRaceId}/commands`) {
        const body = gradingCommand(init, pRaceId);
        commands.push(body);
        if (body.action === "assert" && body.target?.deliveryId === del1) return slowQ1Promise;
        if (body.action === "assert") {
          return Response.json({
            ok: true,
            value: {
              fact: { factId: "vrd_pr_2", casRevision: 1, runSeq: 11 },
              view: {
                runId: pRaceId, projectionVersion: mkVersion(11),
                nodes: {
                  [q1]: updatedFirst,
                  [q2]: updatedSecond,
                },
              },
            },
          });
        }
        revokeCount += 1;
        return Response.json({
          ok: true,
          value: {
            fact: { factId: `vrd_pr_rev_${revokeCount}`, casRevision: 2 + revokeCount, runSeq: 11 + revokeCount },
            view: {
              runId: pRaceId, projectionVersion: mkVersion(11 + revokeCount),
              nodes: {
                [q1]: revokeCount === 1 ? oldFirst(3) : first(pendingFeedback(q1, del1, 4), true),
                [q2]: updatedSecond,
              },
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });

    renderRoute(`/p/manage/data/attempts/${pRaceId}`, undefined, "personal");
    const sec1 = await screen.findByText("个人端乱序第1题").then((el) => el.closest("section")!);
    const sec2 = screen.getByText("个人端乱序第2题").closest("section")!;
    const nav = screen.getByRole("navigation", { name: "批改目录" });

    expect(within(sec2).queryByLabelText("教师评语（选填）")).toBeNull();
    await refreshOldCard(sec1, commands);
    const box1 = within(sec1).getByLabelText("教师评语（选填）");
    expect(box1).toHaveValue("旧评语");
    fireEvent.change(box1, { target: { value: "新评语" } });
    fireEvent.click(within(sec1).getByRole("button", { name: "保存评语" }));

    fireEvent.change(within(sec2).getByLabelText("教师评语（选填）"), { target: { value: "第2题评语" } });
    fireEvent.click(within(sec2).getByRole("button", { name: "判错（人工 · 0 分）" }));
    await waitFor(() => expect(within(nav).getByRole("link", { name: "第 2 题（已判错）" })).toBeVisible());

    slowQ1.resolve?.(Response.json({
      ok: true,
      value: {
        fact: { factId: "vrd_pr_1_new", casRevision: 2, runSeq: 10 },
        view: {
          runId: pRaceId, projectionVersion: mkVersion(10),
          nodes: { [q1]: updatedFirst, [q2]: second(pendingFeedback(q2, del2, 0), true) },
        },
      },
    }));

    await waitFor(() => expect(within(sec1).getByRole("button", { name: "判对（人工 · 1 分）" })).not.toBeDisabled());
    expect(within(nav).getByRole("link", { name: "第 2 题（已判错）" })).toBeVisible();
    expect(within(sec2).getByText(/已判错/)).toBeVisible();
    expect(within(within(sec1).getByRole("region", { name: "已存评语" })).getByText("新评语")).toBeVisible();
    expect(within(sec1).getByLabelText("教师评语（选填）")).toHaveValue("新评语");

    fireEvent.click(within(sec1).getByRole("button", { name: "撤回人工批改" }));
    await waitFor(() => expect(within(sec1).getByLabelText("教师评语（选填）")).toHaveValue("旧评语"));
    expect(commands).toHaveLength(3);
    expect(commands[0]).toMatchObject({ target: slotTarget(q1, del1), expectedRevision: 1, rationale: "新评语", score: 1 });
    expect(commands[1]).toMatchObject({ target: slotTarget(q2, del2), expectedRevision: 0, rationale: "第2题评语", score: 0 });
    expect(within(sec2).getByLabelText("教师评语（选填）")).toHaveValue("第2题评语");
    fireEvent.click(within(sec1).getByRole("button", { name: "撤回人工批改" }));
    await waitFor(() => expect(commands).toHaveLength(4));
    expect(commands[2]).toMatchObject({ action: "revoke", target: slotTarget(q1, del1), revokedFactId: "vrd_pr_1_new", expectedRevision: 2 });
    expect(commands[3]).toMatchObject({ action: "revoke", target: slotTarget(q1, del1), revokedFactId: "vrd_boot_1", expectedRevision: 3 });
    await waitFor(() => expect(within(sec1).getByText("待人工批改")).toBeVisible());
    expect(within(sec2).getByLabelText("教师评语（选填）")).toHaveValue("第2题评语");
    expect(within(nav).getByRole("link", { name: "第 2 题（已判错）" })).toBeVisible();
  });

  it("keeps latest rationale and CAS/runSeq monotonically when applyManualAssertReceipt receives same-slot stale receipts", () => {
    const target = { scope: "slot" as const, deliveryId: "del_1" as DeliveryId, slotId: "response" as SlotId, unitId: "auto_response" };
    const ledger = { manualTargets: [], rationale: "初始评语" };
    const highReceipt = extractVerdictReceipt({ factId: "vrd_hi", casRevision: 5, runSeq: 12 });
    expect(highReceipt).toEqual({ factId: "vrd_hi", casRevision: 5, runSeq: 12 });

    const afterHigh = applyManualAssertReceipt(undefined, ledger, target, "新评语", highReceipt);
    expect(afterHigh).toEqual({
      manualTargets: [{ unitId: "auto_response", latestCasRevision: 5, activeManualFactIds: ["vrd_hi"] }],
      rationale: "新评语",
      latestRunSeq: 12,
    });

    const afterStaleSeq = applyManualAssertReceipt(afterHigh, ledger, target, "过期旧评语", { factId: "vrd_lo_seq", casRevision: 6, runSeq: 9 });
    expect(afterStaleSeq.rationale).toBe("新评语");
    expect(afterStaleSeq.latestRunSeq).toBe(12);

    const afterStaleCas = applyManualAssertReceipt(afterHigh, ledger, target, "", { factId: "vrd_lo_cas", casRevision: 3 });
    expect(afterStaleCas.rationale).toBe("新评语");
    expect(afterStaleCas.latestRunSeq).toBe(12);
    expect(afterStaleCas.manualTargets[0]).toEqual({
      unitId: "auto_response",
      latestCasRevision: 5,
      activeManualFactIds: ["vrd_hi", "vrd_lo_cas"],
    });
  });
});
