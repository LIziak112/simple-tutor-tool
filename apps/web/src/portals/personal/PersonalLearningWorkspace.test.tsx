import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Memo } from "@tutor/contract";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoSource } from "@/features/memos/MemoMetadata";
import MemoSourcePage from "@/features/memos/MemoSourcePage";
import { PortalRuntimeProvider } from "@/features/runtime/portal-runtime";
import StudentSettingsPage from "@/pages/student/StudentSettingsPage";
import { portalCapabilitiesOf } from "@/portals/registry";
import { createPortalRoutes } from "@/portals/routes";
import { createTestRuntime, testClientServices } from "@/test/portal-fixture";
import {
  PersonalAttemptReviewPage,
  PersonalCourseUnitPage,
} from "./PersonalLearningWorkspace";

vi.mock("@/kernel/KernelRunPage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/kernel/KernelRunPage")>();
  return {
    ...actual,
    KernelRunPage: (props: {
      portal: string;
      runIdOverride?: string;
      readOnly?: boolean;
      backHref?: string;
      onSubmitAttempt?: () => Promise<void>;
      onRedoAttempt?: () => void;
    }) => (
      <div
        data-testid="mock-kernel-run"
        data-portal={props.portal}
        data-run-id={props.runIdOverride ?? ""}
        data-readonly={String(Boolean(props.readOnly))}
        data-back-href={props.backHref ?? ""}
      >
        {!props.readOnly && props.onSubmitAttempt ? (
          <button
            type="button"
            onClick={() => {
              void props.onSubmitAttempt?.();
            }}
          >
            交卷
          </button>
        ) : null}
        {props.readOnly && props.onRedoAttempt ? (
          <button type="button" onClick={() => props.onRedoAttempt?.()}>
            再做一次
          </button>
        ) : null}
      </div>
    ),
    StudentKernelRunPage: () => <div data-testid="mock-student-kernel-run" />,
    TeacherKernelRunPage: () => <div data-testid="mock-teacher-kernel-run" />,
  };
});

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
vi.mock("@/features/ink/ink-profile-store", () => ({
  useInkProfileSelection: () => ({
    selectedId: "fountain",
    profiles: [],
    selectProfile: vi.fn(),
  }),
}));

const COURSE_ID = "11111111-1111-4111-8111-111111111111";
const LECTURE_ID = "22222222-2222-4222-8222-222222222222";
const ATTEMPT_WRONG = "33333333-3333-4333-8333-333333333333";
const ATTEMPT_LESSON_1 = "44444444-4444-4444-8444-444444444444";
const ATTEMPT_LESSON_2 = "55555555-5555-4555-8555-555555555555";
const MEMO_ID = "66666666-6666-4666-8666-666666666666";

function mockProjectedView(runId: string, unansweredNodes: number) {
  return {
    runId,
    policyRevision: 1,
    deadlineRevision: 1,
    runCompleted: false,
    deadlinePassed: false,
    projectionVersion: {
      restoreIncarnation: 1,
      runSeq: 1,
      policyRevision: 1,
      deadlineRevision: 1,
      authContextEpoch: 1,
    },
    progress: {
      totalRequiredNodes: 2,
      submittedNodes: 2 - unansweredNodes,
      explicitBlankNodes: 0,
      unansweredNodes,
    },
  };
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

describe("PersonalLearningWorkspace & /p/learn 全链路闭环", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("PersonalAttemptReviewPage 支持错题重练整卷交卷底栏、默认返回 /p/learn/wrong，并挂载题目复盘订正区", async () => {
    let submittedAt: string | null = null;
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
      if (url.endsWith("/api/student/wrong-practice/run_wrong_1")) {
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
      if (url.endsWith("/api/student/wrong-practice/run_wrong_1/submit") && init?.method === "POST") {
        submittedAt = "2026-12-05T00:10:00.000Z";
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
          },
        });
      }
      if (url.endsWith(`/api/student/attempts/${ATTEMPT_WRONG}/review-facts`)) {
        return Response.json({
          ok: true,
          data: {
            questions: [
              {
                nodeId: "q_1",
                questionNo: 1,
                stemMd: "求 $2+3$ 的值",
                studentFlag: null,
                canFlag: true,
                canCorrect: true,
                correction: null,
              },
            ],
          },
        });
      }
      throw new Error("Unexpected fetch: " + url);
    });

    renderPersonal(
      `/p/learn/attempts/${ATTEMPT_WRONG}`,
      <Routes>
        <Route path="/p/learn/attempts/:attemptId" element={<PersonalAttemptReviewPage />} />
      </Routes>,
    );

    const submitBtn = await screen.findByRole("button", { name: "交卷" });
    expect(submitBtn).toBeEnabled();
    expect(screen.getByTestId("mock-kernel-run")).toHaveAttribute("data-portal", "student");
    expect(screen.getByTestId("mock-kernel-run")).toHaveAttribute("data-back-href", "/p/learn/wrong");
    expect(screen.getByText("题目复盘")).toBeInTheDocument();

    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(screen.getByTestId("mock-kernel-run")).toHaveAttribute("data-readonly", "true");
    });
  });

  it("PersonalAttemptReviewPage 打开已交卷讲练记录时按 lectureId 走 /lesson/redo 并跳转新 attemptId", async () => {
    const calls: string[] = [];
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
        return Response.json({ ok: true, value: mockProjectedView("run_lesson_2", 2) });
      }
      throw new Error("Unexpected fetch: " + url);
    });

    renderPersonal(
      `/p/learn/attempts/${ATTEMPT_LESSON_1}`,
      <Routes>
        <Route path="/p/learn/attempts/:attemptId" element={<PersonalAttemptReviewPage />} />
      </Routes>,
    );

    const redoBtn = await screen.findByRole("button", { name: "再做一次" });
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

  it("PersonalCourseUnitPage 已交卷后展示“再做一次”并原地切换新 runId", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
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
      if (url.includes("/api/kernel/runs/run_unit_2/view")) {
        return Response.json({ ok: true, value: mockProjectedView("run_unit_2", 0) });
      }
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
    const mountedRun = await screen.findByTestId("mock-kernel-run");
    expect(mountedRun).toHaveAttribute("data-run-id", "run_unit_1");
    expect(mountedRun).toHaveAttribute("data-readonly", "true");

    fireEvent.click(within(mountedRun).getByRole("button", { name: "再做一次" }));

    await waitFor(() => {
      expect(screen.getByTestId("mock-kernel-run")).toHaveAttribute("data-run-id", "run_unit_2");
      expect(screen.getByTestId("mock-kernel-run")).toHaveAttribute("data-readonly", "false");
      expect(screen.getByRole("button", { name: "交卷" })).toBeEnabled();
    });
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
