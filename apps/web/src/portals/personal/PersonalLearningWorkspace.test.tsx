import type { ProjectedNodeView, ProjectedView, RunId } from "@learning-kernel/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Memo } from "@tutor/contract";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoSource } from "@/features/memos/MemoMetadata";
import MemoSourcePage from "@/features/memos/MemoSourcePage";
import { PortalRuntimeProvider } from "@/features/runtime/portal-runtime";
import { resetInkDraftVaultForTest } from "@/kernel/ink-vault/ink-draft-vault";
import StudentSettingsPage from "@/pages/student/StudentSettingsPage";
import { portalCapabilitiesOf } from "@/portals/registry";
import { createPortalRoutes } from "@/portals/routes";
import { createTestRuntime, testClientServices } from "@/test/portal-fixture";
import {
  PersonalAttemptReviewPage,
  PersonalCourseUnitPage,
} from "./PersonalLearningWorkspace";

vi.mock("@/features/auth/student-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/auth/student-auth")>();
  return {
    ...actual,
    useStudentMe: () => ({
      data: {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        displayName: "独立自学者",
        loginName: "personal_learner_login",
        accountKind: "personal" as const,
      },
    }),
  };
});

vi.mock("@/features/devices/DeviceSettingsSection", () => ({
  DeviceSettingsSection: () => <div data-testid="mock-devices" />,
}));
vi.mock("@/features/practice-prefs/StudentPracticePreferenceSection", () => ({
  StudentPracticePreferenceSection: () => <div data-testid="mock-prefs" />,
}));
vi.mock("@/features/theme/ThemeProvider", () => ({
  useTheme: () => ({
    themeId: "light",
    themes: [{ id: "light", label: "素白", description: "清爽" }],
    setTheme: vi.fn(),
  }),
}));
vi.mock("@/features/ink/ink-profile-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/ink/ink-profile-store")>();
  return {
    ...actual,
    useInkProfileSelection: () => ({
      selectedId: "fountain",
      profiles: [],
      selectProfile: vi.fn(),
    }),
  };
});

const COURSE_ID = "11111111-1111-4111-8111-111111111111";
const LECTURE_ID = "22222222-2222-4222-8222-222222222222";
const ATTEMPT_WRONG = "33333333-3333-4333-8333-333333333333";
const ATTEMPT_LESSON_1 = "44444444-4444-4444-8444-444444444444";
const ATTEMPT_LESSON_2 = "55555555-5555-4555-8555-555555555555";
const MEMO_ID = "66666666-6666-4666-8666-666666666666";

interface FakeKernelRunHarnessOptions {
  readonly runId: string;
  readonly nodeIds?: readonly string[];
  readonly answeredNodeIds?: readonly string[];
  readonly completed?: boolean;
  readonly effectiveDeadline?: string;
}

function createFakeKernelState(opts: FakeKernelRunHarnessOptions) {
  const nodeIds = opts.nodeIds ?? ["q_1"];
  const answered = new Set<string>(opts.answeredNodeIds ?? []);
  let runSeq = 1;
  let completed = Boolean(opts.completed);

  const buildView = (): ProjectedView => {
    const nodes: Record<string, ProjectedNodeView> = {};
    for (const nid of nodeIds) {
      const isAnswered = answered.has(nid);
      nodes[nid] = {
        nodeId: nid as ProjectedNodeView["nodeId"],
        active: true,
        unlocked: true,
        completed: isAnswered || completed,
        hasPendingEval: false,
        attemptCount: isAnswered ? 1 : 0,
        canStartNewAttempt: !completed,
        allowedCommands: completed ? [] : ["submit_delivery"],
        attempts: isAnswered
          ? [
              {
                attemptId: `att_${nid}` as NonNullable<ProjectedNodeView["attempts"]>[number]["attemptId"],
                sequence: 1,
                deliveries: [
                  {
                    envelopeVersion: 1,
                    payloadVersion: 1,
                    kind: "delivery",
                    factId: `fact_${nid}` as never,
                    runSeq,
                    runId: opts.runId as RunId,
                    operationId: `op_${nid}` as never,
                    payloadHash: ("sha256:jcs-v1:" + "a".repeat(64)) as never,
                    actorOpaqueId: "personal_learner" as never,
                    actorKind: "human",
                    recordedAt: "2026-12-05T00:01:00.000Z",
                    nodeId: nid as never,
                    attemptId: `att_${nid}` as never,
                    isPostReveal: false,
                    entries: [{ slotId: "response" as never, payload: { kind: "scalar", value: "5" } }],
                  },
                ],
              },
            ]
          : [],
      };
    }
    const submittedNodes = answered.size;
    const unansweredNodes = Math.max(0, nodeIds.length - submittedNodes);
    return {
      runId: opts.runId as RunId,
      policyRevision: completed ? 2 : 1,
      deadlineRevision: 1,
      runCompleted: completed,
      deadlinePassed: false,
      ...(opts.effectiveDeadline ? { effectiveDeadline: opts.effectiveDeadline } : {}),
      projectionVersion: {
        restoreIncarnation: 1,
        runSeq,
        policyRevision: completed ? 2 : 1,
        deadlineRevision: 1,
        authContextEpoch: 1,
      },
      progress: {
        totalRequiredNodes: nodeIds.length,
        submittedNodes,
        explicitBlankNodes: 0,
        unansweredNodes,
      },
      ...(completed
        ? {
            summary: {
              summaryBasis: "objective_only",
              numerator: submittedNodes,
              denominator: nodeIds.length,
              breakdown: {
                objectiveCorrect: submittedNodes,
                selfAuthoredPassed: 0,
                pendingEval: 0,
                postRevealOnly: 0,
                explicitBlank: 0,
                unanswered: unansweredNodes,
              },
            },
          }
        : {}),
      nodes,
    };
  };

  const buildBootstrap = () => ({
    runId: opts.runId,
    namespaceId: "ns_personal",
    principalId: "stu_personal",
    publicItems: nodeIds.map((nid, idx) => ({
      itemId: `item_${nid}`,
      version: "1.0.0",
      kind: "ownclass.question.fill",
      publicPayload: {
        questionType: "fill",
        stemMd: `第 ${idx + 1} 题：计算 $${idx + 2}+3$`,
      },
    })),
    spec: {
      specId: `spec_${opts.runId}`,
      version: "1.0.0",
      nodes: nodeIds.map((nid) => ({
        nodeId: nid,
        materialRefs: [],
        slots: [
          {
            slotId: "response",
            itemRef: { itemId: `item_${nid}`, version: "1.0.0" },
            acceptKinds: ["scalar"],
          },
        ],
      })),
    },
    initialView: buildView(),
  });

  return {
    markSubmittedDelivery(nodeId: string) {
      answered.add(nodeId);
      runSeq += 1;
      return buildView();
    },
    markWholeRunCompleted() {
      completed = true;
      runSeq += 1;
      return buildView();
    },
    buildBootstrap,
    buildView,
  };
}

function handleCommonBackgroundFetch(url: string, init?: RequestInit): Response | null {
  if (url.includes("/api/kernel/telemetry")) {
    return Response.json({ ok: true, value: { acceptedCount: 1 } });
  }
  if (url.includes("/answer-drafts/")) {
    if (init?.method === "PUT") {
      const parsed = JSON.parse(String(init.body ?? "{}")) as {
        expectedRevision?: number;
        value?: unknown;
      };
      return Response.json({
        ok: true,
        data: { revision: (parsed.expectedRevision ?? 0) + 1, value: parsed.value ?? null },
      });
    }
    return Response.json({ ok: true, data: { revision: 0, value: null } });
  }
  if (url.includes("/api/student/ai/attempt-reviews")) {
    return Response.json({ ok: true, data: { tasks: [], nextCursor: null } });
  }
  if (url.includes("/review-facts")) {
    return Response.json({ ok: true, data: { questions: [] } });
  }
  if (url.includes("/api/v3/annotations/")) {
    return Response.json({ ok: true, value: { revision: 0, draft: null } });
  }
  return null;
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{location.pathname + location.search}</div>;
}

function renderPersonal(
  initialEntry: string,
  routesElement: React.ReactNode,
  clientOverrides: Partial<typeof testClientServices> = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const runtime = createTestRuntime({
    portal: "personal",
    view: "learning",
    accountKind: "personal",
    subject: { type: "student", id: "personal-subject-1" },
    routes: createPortalRoutes("personal"),
    capabilities: portalCapabilitiesOf("personal", "personal"),
    clients: { ...testClientServices, ...clientOverrides },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <PortalRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <LocationProbe />
          {routesElement}
        </MemoryRouter>
      </PortalRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("PersonalLearningWorkspace & /p/learn 真实组件树全链路闭环（零 KernelRunPage 空壳 Mock）", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    localStorage.clear();
    resetInkDraftVaultForTest();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    resetInkDraftVaultForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("PersonalAttemptReviewPage 在 /p 存在未刷盘草稿点击交卷时，必先发出 submit_delivery 刷齐草稿、再调 /submit 并原地切只读复盘", async () => {
    let submittedAt: string | null = null;
    const mutationSequence: string[] = [];
    const kernel = createFakeKernelState({ runId: "run_wrong_1", nodeIds: ["q_1"] });

    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(`/api/student/attempts/${ATTEMPT_WRONG}/context`)) {
        return Response.json({
          ok: true,
          data: {
            sourceType: "wrong",
            assignmentId: null,
            assignmentTitle: null,
            courseId: null,
            courseName: null,
            unitId: null,
            unitTitle: null,
            attemptNo: 1,
            runId: "run_wrong_1",
            attemptId: ATTEMPT_WRONG,
            status: submittedAt ? "graded" : "draft",
            score: submittedAt ? 100 : null,
            pendingCount: 0,
            answersReleased: true,
            startedAt: "2026-12-05T00:00:00.000Z",
            submittedAt,
            questionFacts: [],
          },
        });
      }
      if (url.endsWith("/api/student/wrong-practice/run_wrong_1") && (!init?.method || init.method === "GET")) {
        return Response.json({
          ok: true,
          data: {
            attemptId: ATTEMPT_WRONG,
            runId: "run_wrong_1",
            attemptNo: 1,
            submittedAt,
            feedbackMode: "per_question",
            allowPerQuestionFeedback: true,
            allowedActions: { submit: submittedAt === null, redo: false },
          },
        });
      }
      if (url.includes("/api/kernel/runs/run_wrong_1/bootstrap")) {
        return Response.json({ ok: true, value: kernel.buildBootstrap() });
      }
      if (url.endsWith("/api/kernel/runs/run_wrong_1/commands") && init?.method === "POST") {
        const cmd = JSON.parse(String(init.body ?? "{}")) as { kind?: string; nodeId?: string };
        mutationSequence.push(`${cmd.kind}:${cmd.nodeId}`);
        const nextView = kernel.markSubmittedDelivery(cmd.nodeId ?? "q_1");
        return Response.json({ ok: true, value: { fact: null, view: nextView } });
      }
      if (url.endsWith("/api/student/wrong-practice/run_wrong_1/submit") && init?.method === "POST") {
        mutationSequence.push("portal:submit");
        submittedAt = "2026-12-05T00:10:00.000Z";
        const sealedView = kernel.markWholeRunCompleted();
        return Response.json({
          ok: true,
          data: {
            attemptId: ATTEMPT_WRONG,
            runId: "run_wrong_1",
            attemptNo: 1,
            submittedAt,
            feedbackMode: "per_question",
            allowPerQuestionFeedback: true,
            allowedActions: { submit: false, redo: false },
            view: sealedView,
          },
        });
      }
      const common = handleCommonBackgroundFetch(url, init);
      if (common) return common;
      throw new Error("Unexpected fetch: " + url);
    });

    const { container } = renderPersonal(
      `/p/learn/attempts/${ATTEMPT_WRONG}`,
      <Routes>
        <Route path="/p/learn/attempts/:attemptId" element={<PersonalAttemptReviewPage />} />
      </Routes>,
    );

    const input = await screen.findByPlaceholderText(/填写(填空|最终)答案/);
    const workspaceBefore = container.querySelector('[data-slot="kernel-attempt-workspace"]');
    expect(workspaceBefore).not.toBeNull();

    const backLinks = screen.getAllByRole("link", { name: /返回错题本/ });
    expect(backLinks.length).toBeGreaterThan(0);
    for (const link of backLinks) {
      expect(link).toHaveAttribute("href", "/p/learn/wrong");
    }

    // 产生未单题提交的脏草稿后直接点整卷「交卷」
    fireEvent.change(input, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "交卷" }));

    await waitFor(() => {
      expect(mutationSequence).toEqual(["submit_delivery:q_1", "portal:submit"]);
    });

    // 交卷后原地切换为只读态，不卸载重建工作区 DOM
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "交卷" })).toBeNull();
    });
    const workspaceAfter = container.querySelector('[data-slot="kernel-attempt-workspace"]');
    expect(workspaceAfter).toBe(workspaceBefore);
  });

  it("PersonalAttemptReviewPage 在 /p 课程自测存在未答必答题时手动交卷弹出防误触确认，而限时归零自动交卷直接放行不弹窗", async () => {
    let manualSubmitCount = 0;
    const kernelManual = createFakeKernelState({
      runId: "run_unit_guard",
      nodeIds: ["q_1", "q_2"],
      answeredNodeIds: ["q_1"],
    });

    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(`/api/student/attempts/${ATTEMPT_LESSON_1}/context`)) {
        return Response.json({
          ok: true,
          data: {
            sourceType: "course",
            assignmentId: null,
            assignmentTitle: null,
            courseId: COURSE_ID,
            courseName: "个人限时自测",
            unitId: "unit_guard",
            unitTitle: "综合限时练习",
            attemptNo: 1,
            runId: "run_unit_guard",
            attemptId: ATTEMPT_LESSON_1,
            status: manualSubmitCount > 0 ? "graded" : "draft",
            score: manualSubmitCount > 0 ? 50 : null,
            pendingCount: 0,
            answersReleased: true,
            startedAt: "2026-12-05T00:00:00.000Z",
            submittedAt: manualSubmitCount > 0 ? "2026-12-05T00:10:00.000Z" : null,
            questionFacts: [],
          },
        });
      }
      if (url.includes("/api/kernel/runs/run_unit_guard/bootstrap")) {
        return Response.json({ ok: true, value: kernelManual.buildBootstrap() });
      }
      if (url.endsWith("/api/kernel/runs/run_unit_guard/commands") && init?.method === "POST") {
        return Response.json({ ok: true, value: { fact: null, view: kernelManual.buildView() } });
      }
      if (url.endsWith(`/api/student/courses/${COURSE_ID}/units/unit_guard/submit`) && init?.method === "POST") {
        manualSubmitCount += 1;
        return Response.json({
          ok: true,
          data: {
            attemptId: ATTEMPT_LESSON_1,
            runId: "run_unit_guard",
            attemptNo: 1,
            submittedAt: "2026-12-05T00:10:00.000Z",
            feedbackMode: "after_attempt",
            allowPerQuestionFeedback: false,
            allowedActions: { submit: false, redo: false },
            view: kernelManual.markWholeRunCompleted(),
          },
        });
      }
      const common = handleCommonBackgroundFetch(url, init);
      if (common) return common;
      throw new Error("Unexpected fetch: " + url);
    });

    const firstRender = renderPersonal(
      `/p/learn/attempts/${ATTEMPT_LESSON_1}`,
      <Routes>
        <Route path="/p/learn/attempts/:attemptId" element={<PersonalAttemptReviewPage />} />
      </Routes>,
    );

    const submitBtn = await screen.findByRole("button", { name: "交卷" });
    fireEvent.click(submitBtn);

    const dialog = await screen.findByRole("dialog", { name: "交卷前请确认" });
    expect(dialog).toHaveTextContent("还有 1 道题未作答。");
    expect(dialog).toHaveTextContent("第 2 题尚未作答，确认现在交卷吗？");
    expect(manualSubmitCount).toBe(0);

    fireEvent.click(within(dialog).getByRole("button", { name: "返回检查" }));
    expect(screen.queryByRole("dialog", { name: "交卷前请确认" })).toBeNull();
    expect(manualSubmitCount).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "交卷" }));
    const dialogAgain = await screen.findByRole("dialog", { name: "交卷前请确认" });
    fireEvent.click(within(dialogAgain).getByRole("button", { name: "确认交卷" }));

    await waitFor(() => expect(manualSubmitCount).toBe(1));
    firstRender.unmount();

    // 限时倒计时已归零时自动交卷：不弹确认弹窗，直接完成交卷
    let autoSubmitCount = 0;
    const expiredDeadline = new Date(Date.now() - 2_000).toISOString();
    const kernelAuto = createFakeKernelState({
      runId: "run_unit_deadline",
      nodeIds: ["q_1", "q_2"],
      answeredNodeIds: [],
      effectiveDeadline: expiredDeadline,
    });

    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(`/api/student/attempts/${ATTEMPT_LESSON_2}/context`)) {
        return Response.json({
          ok: true,
          data: {
            sourceType: "course",
            assignmentId: null,
            assignmentTitle: null,
            courseId: COURSE_ID,
            courseName: "倒计时收卷测试",
            unitId: "unit_deadline",
            unitTitle: "限时测验",
            attemptNo: 1,
            runId: "run_unit_deadline",
            attemptId: ATTEMPT_LESSON_2,
            status: autoSubmitCount > 0 ? "graded" : "draft",
            score: autoSubmitCount > 0 ? 0 : null,
            pendingCount: 0,
            answersReleased: true,
            startedAt: "2026-12-05T00:00:00.000Z",
            submittedAt: autoSubmitCount > 0 ? "2026-12-05T00:12:00.000Z" : null,
            questionFacts: [],
          },
        });
      }
      if (url.includes("/api/kernel/runs/run_unit_deadline/bootstrap")) {
        return Response.json({ ok: true, value: kernelAuto.buildBootstrap() });
      }
      if (url.endsWith("/api/kernel/runs/run_unit_deadline/commands") && init?.method === "POST") {
        return Response.json({ ok: true, value: { fact: null, view: kernelAuto.buildView() } });
      }
      if (url.endsWith(`/api/student/courses/${COURSE_ID}/units/unit_deadline/submit`) && init?.method === "POST") {
        autoSubmitCount += 1;
        return Response.json({
          ok: true,
          data: {
            attemptId: ATTEMPT_LESSON_2,
            runId: "run_unit_deadline",
            attemptNo: 1,
            submittedAt: "2026-12-05T00:12:00.000Z",
            feedbackMode: "after_attempt",
            allowPerQuestionFeedback: false,
            allowedActions: { submit: false, redo: false },
            view: kernelAuto.markWholeRunCompleted(),
          },
        });
      }
      const common = handleCommonBackgroundFetch(url, init);
      if (common) return common;
      throw new Error("Unexpected fetch: " + url);
    });

    renderPersonal(
      `/p/learn/attempts/${ATTEMPT_LESSON_2}`,
      <Routes>
        <Route path="/p/learn/attempts/:attemptId" element={<PersonalAttemptReviewPage />} />
      </Routes>,
    );

    await waitFor(() => expect(autoSubmitCount).toBe(1));
    expect(screen.queryByRole("dialog", { name: "交卷前请确认" })).toBeNull();
  });

  it("PersonalAttemptReviewPage 打开已交卷讲练记录时按 lectureId 走 /lesson/redo 并跳转新 attemptId", async () => {
    const calls: string[] = [];
    const lesson1 = createFakeKernelState({
      runId: "run_lesson_1",
      nodeIds: ["q_1"],
      answeredNodeIds: ["q_1"],
      completed: true,
    });
    const lesson2 = createFakeKernelState({
      runId: "run_lesson_2",
      nodeIds: ["q_1"],
    });

    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith(`/api/student/attempts/${ATTEMPT_LESSON_1}/context`)) {
        return Response.json({
          ok: true,
          data: {
            sourceType: "course",
            assignmentId: null,
            assignmentTitle: null,
            courseId: COURSE_ID,
            courseName: "自驱代数",
            unitId: "lesson_unit_1",
            unitTitle: "第一讲 边学边练",
            lectureId: LECTURE_ID,
            attemptNo: 1,
            runId: "run_lesson_1",
            attemptId: ATTEMPT_LESSON_1,
            status: "graded",
            score: 50,
            pendingCount: 0,
            answersReleased: true,
            startedAt: "2026-12-05T00:00:00.000Z",
            submittedAt: "2026-12-05T00:05:00.000Z",
            questionFacts: [],
          },
        });
      }
      if (url.endsWith(`/api/student/attempts/${ATTEMPT_LESSON_2}/context`)) {
        return Response.json({
          ok: true,
          data: {
            sourceType: "course",
            assignmentId: null,
            assignmentTitle: null,
            courseId: COURSE_ID,
            courseName: "自驱代数",
            unitId: "lesson_unit_1",
            unitTitle: "第一讲 边学边练",
            lectureId: LECTURE_ID,
            attemptNo: 2,
            runId: "run_lesson_2",
            attemptId: ATTEMPT_LESSON_2,
            status: "draft",
            score: null,
            pendingCount: 0,
            answersReleased: true,
            startedAt: "2026-12-05T00:06:00.000Z",
            submittedAt: null,
            questionFacts: [],
          },
        });
      }
      if (url.includes("/api/kernel/runs/run_lesson_1/bootstrap")) {
        return Response.json({ ok: true, value: lesson1.buildBootstrap() });
      }
      if (url.includes("/api/kernel/runs/run_lesson_2/bootstrap")) {
        return Response.json({ ok: true, value: lesson2.buildBootstrap() });
      }
      if (url === `/api/student/lectures/${LECTURE_ID}/lesson/redo?courseId=${COURSE_ID}` && init?.method === "POST") {
        return Response.json({
          ok: true,
          data: {
            attemptId: ATTEMPT_LESSON_2,
            runId: "run_lesson_2",
            attemptNo: 2,
            submittedAt: null,
            feedbackMode: "per_question",
            allowPerQuestionFeedback: true,
            allowedActions: { submit: false, redo: false },
          },
        });
      }
      if (url.includes("/api/kernel/runs/run_lesson_2/view")) {
        return Response.json({ ok: true, value: lesson2.buildView() });
      }
      const common = handleCommonBackgroundFetch(url, init);
      if (common) return common;
      throw new Error("Unexpected fetch: " + url);
    });

    renderPersonal(
      `/p/learn/attempts/${ATTEMPT_LESSON_1}`,
      <Routes>
        <Route path="/p/learn/attempts/:attemptId" element={<PersonalAttemptReviewPage />} />
      </Routes>,
    );

    await screen.findByText("已交卷，当前为只读结果");
    const redoBtn = screen.getByRole("button", { name: "再做一次" });
    fireEvent.click(redoBtn);

    await waitFor(() => {
      expect(screen.getByTestId("location-probe")).toHaveTextContent(
        `/p/learn/attempts/${ATTEMPT_LESSON_2}`,
      );
    });
    expect(calls).toContain(
      `POST /api/student/lectures/${LECTURE_ID}/lesson/redo?courseId=${COURSE_ID}`,
    );
  });

  it("PersonalCourseUnitPage 已交卷后展示“再做一次”并原地切换新 runId 的真实练习宿主", async () => {
    const unit1 = createFakeKernelState({
      runId: "run_unit_1",
      nodeIds: ["q_1"],
      answeredNodeIds: ["q_1"],
      completed: true,
    });
    const unit2 = createFakeKernelState({
      runId: "run_unit_2",
      nodeIds: ["q_1"],
    });

    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(`/api/student/courses/${COURSE_ID}/units/unit_1/landing`)) {
        throw new TypeError("landing endpoint fallback");
      }
      if (url === `/api/student/courses/${COURSE_ID}/units/unit_1/attempt` && init?.method === "POST") {
        return Response.json({
          ok: true,
          data: {
            attemptId: ATTEMPT_LESSON_1,
            runId: "run_unit_1",
            attemptNo: 1,
            submittedAt: "2026-12-05T00:05:00.000Z",
            feedbackMode: "after_attempt",
            allowPerQuestionFeedback: false,
            allowedActions: { submit: false, redo: true },
          },
        });
      }
      if (url === `/api/student/courses/${COURSE_ID}/units/unit_1/redo` && init?.method === "POST") {
        return Response.json({
          ok: true,
          data: {
            attemptId: ATTEMPT_LESSON_2,
            runId: "run_unit_2",
            attemptNo: 2,
            submittedAt: null,
            feedbackMode: "after_attempt",
            allowPerQuestionFeedback: false,
            allowedActions: { submit: false, redo: false },
          },
        });
      }
      if (url.includes("/api/kernel/runs/run_unit_1/bootstrap")) {
        return Response.json({ ok: true, value: unit1.buildBootstrap() });
      }
      if (url.includes("/api/kernel/runs/run_unit_2/bootstrap")) {
        return Response.json({ ok: true, value: unit2.buildBootstrap() });
      }
      if (url.includes("/api/kernel/runs/run_unit_2/view")) {
        return Response.json({ ok: true, value: unit2.buildView() });
      }
      const common = handleCommonBackgroundFetch(url, init);
      if (common) return common;
      throw new Error("Unexpected fetch: " + url);
    });

    renderPersonal(
      `/p/learn/courses/${COURSE_ID}/units/unit_1`,
      <Routes>
        <Route path="/p/learn/courses/:id/units/:unitId" element={<PersonalCourseUnitPage />} />
      </Routes>,
      {
        fetchStudentCourseApi: vi.fn().mockResolvedValue({
          id: COURSE_ID,
          name: "自驱几何",
          description: "",
          items: [
            {
              id: "item-1",
              kind: "unit",
              refId: "unit_1",
              title: "三角形全等",
              questionCount: 1,
              attempt: {
                count: 1,
                submittedCount: 1,
                hasDraft: false,
                firstScore: 80,
                latestScore: 80,
                bestScore: 80,
                pendingCount: 0,
              },
            },
          ],
        }),
      },
    );

    fireEvent.click(await screen.findByRole("button", { name: "查看已交卷" }));
    await screen.findByText(/已交卷/);
    expect(screen.queryByRole("button", { name: "交卷" })).toBeNull();
    const redoBtns = screen.getAllByRole("button", { name: "再做一次" });
    fireEvent.click(redoBtns[0]!);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "交卷" })).toBeEnabled();
    });
    expect(await screen.findByPlaceholderText(/填写(填空|最终)答案/)).toBeEnabled();
  });

  it("个人门户下闪念 MemoSource 可跳入 /p/learn/memos/:id/source 且打开整卷指向 /p/learn/attempts/:id", async () => {
    const memo: Memo = {
      id: MEMO_ID,
      seq: 1,
      parentMemoSeq: null,
      kind: "text",
      text: "这道题要注意符号",
      media: null,
      context: null,
      deviceId: null,
      anchor: {
        kind: "question",
        attemptId: ATTEMPT_LESSON_1,
        questionId: "q_1",
        label: "第一讲第1题",
      },
      tags: [],
      source: "self",
      device: "desktop",
      createdAt: "2026-12-05T00:00:00.000Z",
      recordedAt: "2026-12-05T00:00:00.000Z",
    };

    renderPersonal(
      "/p/learn/memos",
      <Routes>
        <Route path="/p/learn/memos" element={<MemoSource memo={memo} />} />
        <Route path="/p/learn/memos/:memoId/source" element={<MemoSourcePage />} />
      </Routes>,
      {
        memoSourceTargetApi: vi.fn().mockResolvedValue({
          kind: "attempt",
          attemptId: ATTEMPT_LESSON_1,
          questionId: "q_1",
          replaced: false,
        }),
        memoSourceQuestionApi: vi.fn().mockResolvedValue({
          kind: "question",
          paperTitle: "第一讲 边学边练",
          attemptPath: `/p/learn/attempts/${ATTEMPT_LESSON_1}`,
          attemptId: ATTEMPT_LESSON_1,
          question: {
            id: "q_1",
            questionRevisionId: "rev_1",
            type: "choice",
            difficulty: 1,
            knowledge: [],
            stemMd: "1 + 1 = ?",
            options: ["2", "3"],
          },
          questionNo: 1,
          questionCount: 1,
          materials: [],
          answer: null,
        }),
      },
    );

    fireEvent.click(screen.getByRole("button", { name: /查看来源/ }));
    await waitFor(() => {
      expect(screen.getByTestId("location-probe")).toHaveTextContent(
        `/p/learn/memos/${MEMO_ID}/source`,
      );
    });
    const openAttemptLink = await screen.findByRole("link", { name: "打开整卷" });
    expect(openAttemptLink).toHaveAttribute("href", `/p/learn/attempts/${ATTEMPT_LESSON_1}`);
  });

  it("StudentSettingsPage 在个人门户 capabilities.showLoginName=false 时隐藏登录名", async () => {
    renderPersonal(
      "/p/learn/settings",
      <Routes>
        <Route path="/p/learn/settings" element={<StudentSettingsPage />} />
      </Routes>,
    );

    expect(await screen.findByText("独立自学者")).toBeInTheDocument();
    expect(screen.queryByText("personal_learner_login")).not.toBeInTheDocument();
  });
});
