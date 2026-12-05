import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AnalyticsOverviewData,
  CourseListData,
  Memo,
  MemoListData,
  MemoSourceQuestion,
  MemoSourceTarget,
} from "@tutor/contract";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useParams } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MemoSourcePage from "@/features/memos/MemoSourcePage";
import { resetLearningFocusForTest } from "@/features/memos/learning-focus-store";
import { bindMemoOutboxAccount, installMemoOutboxBackendForTest } from "@/features/memos/memo-outbox";
import { PortalRuntimeProvider } from "@/features/runtime/portal-runtime";
import { fetchAnalyticsOverviewApi, fetchTeacherCourses } from "@/lib/api";
import { memoryKVBackend } from "@/lib/kv-backend";
import { listMemosApi } from "@/lib/memo-api";
import StudentMemosPage from "@/pages/student/StudentMemosPage";
import InsightsOverviewPage from "@/pages/teacher/InsightsOverviewPage";
import TeacherGradingPage from "@/pages/teacher/TeacherGradingPage";
import { createPortalRoutes } from "@/portals/routes";
import { createTestRuntime, testClientServices } from "@/test/portal-fixture";

vi.mock("@/lib/memo-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/memo-api")>()),
  listMemosApi: vi.fn(),
}));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  fetchAnalyticsOverviewApi: vi.fn(),
  fetchTeacherCourses: vi.fn(),
}));

const mockedListMemos = vi.mocked(listMemosApi);
const mockedOverview = vi.mocked(fetchAnalyticsOverviewApi);
const mockedCourses = vi.mocked(fetchTeacherCourses);

const ATTEMPT_ID = "11111111-1111-4111-8111-111111111111";
const QUESTION_ID = "22222222-2222-4222-8222-222222222222";
const COURSE_ID = "33333333-3333-4333-8333-333333333333";
const STUDENT_ID = "44444444-4444-4444-8444-444444444444";
const RUN_ID = "run_pr228_focus_paper";
const FIRST_NODE_ID = "node_focus_1";
const SECOND_NODE_ID = "node_focus_2";
const SHARED_STEM = "Identical question text";
const NOW = "2026-11-01T16:01:00.000Z";

function makeMemo(partial: Partial<Memo> & { id: string; text: string }): Memo {
  return {
    kind: "text", media: null, anchor: { kind: "none" }, tags: [],
    source: "self", device: "desktop", createdAt: NOW, recordedAt: NOW, ...partial,
  };
}

function AttemptPaperStub() {
  const { attemptId } = useParams<{ attemptId: string }>();
  return <p data-testid="attempt-paper-route">/s/attempts/{attemptId}</p>;
}

function buildOverviewFixture(): AnalyticsOverviewData {
  return {
    range: { days: "all", from: null, to: NOW },
    focusDays: 14,
    matrix: {
      students: [{ studentId: STUDENT_ID, displayName: "Synthetic learner", archived: false }],
      assignmentColumns: [],
      unitColumns: [{
        courseId: COURSE_ID, courseName: "Focus course",
        unitId: "focus_source_a", unitTitle: "Focus source A", order: 0,
      }],
      cells: [{
        kind: "course-unit", studentId: STUDENT_ID, courseId: COURSE_ID, unitId: "focus_source_a",
        status: "graded", attemptCount: 1, redoCount: 0, firstScore: 0, pendingCount: 0, latestSubmittedAt: NOW,
      }],
    },
    trend: [],
    focus: {
      focusDays: 14,
      from: NOW,
      points: [{
        knowledge: "Identical topic", wrongCount: 3, judgedCount: 3, correctRate: 0,
        representative: {
          questionId: SECOND_NODE_ID, stemMd: SHARED_STEM, type: "choice", difficulty: 1,
          knowledge: ["Identical topic"], attemptId: RUN_ID, studentId: STUDENT_ID,
          studentName: "Synthetic learner", answerText: "B", submittedAt: NOW,
        },
      }],
    },
    pendingMarkCount: 0, studentCount: 1, redoCount: 0,
    offline: { offlineShare: 0, activeSecTotal: 60, offlineSecTotal: 0 },
    overall: { judgedCount: 3, correctCount: 0, correctRate: 0 },
  };
}

afterEach(() => {
  cleanup();
  installMemoOutboxBackendForTest(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("sunk memo_source_navigation integration (/s/memos -> /s/memos/:memoId/source)", () => {
  let sourceDeleted = false;

  beforeEach(async () => {
    sourceDeleted = false;
    resetLearningFocusForTest();
    installMemoOutboxBackendForTest(memoryKVBackend());

    const buildMemos = (): MemoListData => ({
      memos: [
        makeMemo({
          id: "memo-anchored",
          text: "第三题随笔",
          anchor: sourceDeleted
            ? { kind: "none" }
            : { kind: "question", attemptId: ATTEMPT_ID, questionId: QUESTION_ID, label: "第三题" },
          context: sourceDeleted
            ? null
            : {
                schemaVersion: 1,
                content: {
                  courseId: COURSE_ID, unitId: "source_control", lectureId: null, sectionId: null,
                  questionId: QUESTION_ID, titles: { course: "来源课程", unit: "对照单元", lecture: null },
                },
                session: {
                  attemptId: ATTEMPT_ID, questionRevisionId: "rev-q3",
                  questionNo: 3, questionCount: 3, settlementSeq: null,
                },
                view: null, deviceId: null,
              },
          ...(sourceDeleted ? { sourceUnavailable: true } : {}),
        }),
        makeMemo({ id: "memo-unavailable", text: "撤回后保留原生随笔", anchor: { kind: "none" }, context: null, sourceUnavailable: true }),
        makeMemo({ id: "memo-unanchored", text: "无来源随笔", anchor: { kind: "none" }, context: null }),
      ],
      nextCursor: null,
    });

    mockedListMemos.mockImplementation(async () => buildMemos());
    testClientServices.memoTagSuggestionsApi = vi.fn(async () => ({ tags: [] }));
    testClientServices.memoSourceTargetApi = vi.fn(async (id: string): Promise<MemoSourceTarget> =>
      id === "memo-anchored" && !sourceDeleted
        ? { kind: "attempt", attemptId: ATTEMPT_ID, questionId: QUESTION_ID, replaced: false }
        : { kind: "unavailable" },
    );
    testClientServices.memoSourceQuestionApi = vi.fn(async (id: string): Promise<MemoSourceQuestion> =>
      id === "memo-anchored" && !sourceDeleted
        ? {
            kind: "question", attemptPath: `/s/attempts/${ATTEMPT_ID}`, paperTitle: "来源课程 · 对照单元",
            questionNo: 3, questionCount: 3, materials: [], answer: { kind: "choice", index: 0 },
            question: {
              id: QUESTION_ID, questionRevisionId: "rev-q3", type: "choice",
              stemMd: "第 3 题题干正文", options: ["甲", "乙"], difficulty: 1, knowledge: [], hintCount: 0,
            },
          }
        : { kind: "unavailable" },
    );
    await bindMemoOutboxAccount("stu-memo-nav", testClientServices);
  });

  function mountStudentRouter(initialEntry: string) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const runtime = createTestRuntime({
      portal: "student", view: "learning", subject: { type: "student", id: "stu-memo-nav" },
      clients: testClientServices, routes: createPortalRoutes("student"),
    });
    const router = createMemoryRouter([
      { path: "/s/memos", element: <StudentMemosPage /> },
      { path: "/s/memos/:memoId/source", element: <MemoSourcePage /> },
      { path: "/s/attempts/:attemptId", element: <AttemptPaperStub /> },
    ], { initialEntries: [initialEntry] });
    const view = render(
      <PortalRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>
      </PortalRuntimeProvider>,
    );
    return { router, unmount: view.unmount };
  }

  it("shows 查看来源 only on anchored memos, navigates to target question #3/3, and removes the button when source is deleted", async () => {
    const firstMount = mountStudentRouter("/s/memos");
    await screen.findByText("第三题随笔");

    const items = screen.getAllByRole("listitem");
    const unavailableItem = items.find((el) => el.textContent?.includes("撤回后保留原生随笔"));
    const unanchoredItem = items.find((el) => el.textContent?.includes("无来源随笔"));
    const anchoredItem = items.find((el) => el.textContent?.includes("第三题随笔"));
    if (!unavailableItem || !unanchoredItem || !anchoredItem) throw new Error("Missing synthetic memo items");

    expect(within(unavailableItem).getByText("来源当前不可用")).toBeInTheDocument();
    expect(within(unavailableItem).queryByRole("button", { name: /查看来源/ })).toBeNull();
    expect(unavailableItem.querySelector("a[href*='/attempts/']")).toBeNull();

    expect(within(unanchoredItem).queryByRole("button", { name: /查看来源/ })).toBeNull();
    expect(within(unanchoredItem).queryByText("来源当前不可用")).toBeNull();

    fireEvent.click(within(anchoredItem).getByRole("button", { name: /查看来源/ }));
    const questionRegion = await screen.findByRole("region", { name: "第 3 题 / 共 3 题" });
    expect(within(questionRegion).getByText("第 3 题题干正文")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "打开整卷" })).toHaveAttribute("href", `/s/attempts/${ATTEMPT_ID}`);
    firstMount.unmount();

    const reloaded = mountStudentRouter("/s/memos/memo-anchored/source");
    const reloadedRegion = await screen.findByRole("region", { name: "第 3 题 / 共 3 题" });
    expect(within(reloadedRegion).getByText("第 3 题题干正文")).toBeInTheDocument();
    reloaded.unmount();

    sourceDeleted = true;
    const afterDelete = mountStudentRouter("/s/memos");
    await screen.findByText("第三题随笔");
    const updatedAnchored = screen.getAllByRole("listitem").find((el) => el.textContent?.includes("第三题随笔"));
    if (!updatedAnchored) throw new Error("Missing anchored memo item after source deletion");
    expect(within(updatedAnchored).queryByRole("button", { name: /查看来源/ })).toBeNull();
    expect(within(updatedAnchored).getByText("来源当前不可用")).toBeInTheDocument();

    await act(async () => { await afterDelete.router.navigate("/s/memos/memo-anchored/source"); });
    expect(await screen.findByRole("status")).toHaveTextContent("来源当前不可用。");
    expect(screen.queryByRole("link", { name: "打开整卷" })).toBeNull();
    afterDelete.unmount();
  });
});

describe("sunk pr228_focus_navigation integration (/t/insights -> /t/data/attempts/:id#grade-<nodeId>)", () => {
  beforeEach(() => {
    const courses: CourseListData = { courses: [] };
    mockedCourses.mockResolvedValue(courses);
    mockedOverview.mockResolvedValue(buildOverviewFixture());

    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const { pathname } = new URL(rawUrl, "http://127.0.0.1");
      if (pathname === `/api/teacher/attempts/${RUN_ID}`) return Response.json({}, { status: 404 });
      if (pathname === `/api/kernel/runs/${RUN_ID}/bootstrap`) {
        const nodeIds = [FIRST_NODE_ID, SECOND_NODE_ID];
        return Response.json({
          ok: true,
          value: {
            runId: RUN_ID,
            spec: {
              nodes: nodeIds.map((nodeId) => ({
                nodeId, materialRefs: [],
                slots: [{ slotId: "response", itemRef: { itemId: nodeId, version: "1.0.0" } }],
              })),
            },
            publicItems: nodeIds.map((itemId) => ({
              itemId, version: "1.0.0", kind: "ownclass.question.choice",
              publicPayload: {
                id: "q1", type: "choice", stemMd: SHARED_STEM, options: ["甲", "乙"],
                difficulty: 1, knowledge: ["Identical topic"], hintCount: 0,
              },
            })),
            initialView: {
              runId: RUN_ID,
              nodes: Object.fromEntries(nodeIds.map((nodeId) => [nodeId, {
                allowedCommands: [], feedback: { verdictFields: { outcome: "incorrect" } },
              }])),
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });
  });

  function mountTeacherRouter(initialEntry: string) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const runtime = createTestRuntime({
      portal: "teacher", view: "management", subject: { type: "teacher", id: "analytics_owner" },
      routes: createPortalRoutes("teacher"),
    });
    const router = createMemoryRouter([
      { path: "/t/insights", element: <InsightsOverviewPage /> },
      { path: "/t/data/attempts/:id", element: <TeacherGradingPage /> },
    ], { initialEntries: [initialEntry] });
    const view = render(
      <PortalRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>
      </PortalRuntimeProvider>,
    );
    return { router, unmount: view.unmount };
  }

  async function assertSecondQuestionFocused(scrollSpy: ReturnType<typeof vi.spyOn>) {
    const directory = await screen.findByRole("navigation", { name: "批改目录" });
    const links = within(directory).getAllByRole("link");
    expect(links).toHaveLength(2);
    expect(links[1]).toHaveAttribute("href", `#grade-${SECOND_NODE_ID}`);
    expect(screen.getAllByText(SHARED_STEM, { exact: true })).toHaveLength(2);

    const target = document.getElementById(`grade-${SECOND_NODE_ID}`);
    expect(target).not.toBeNull();
    await waitFor(() => expect(target).toHaveFocus());
    expect(scrollSpy.mock.contexts).toContain(target);
    expect(scrollSpy.mock.contexts).not.toContain(document.getElementById(`grade-${FIRST_NODE_ID}`));
  }

  it("navigates from /t/insights focus card to #grade-<nodeId>, focuses & scrolls target card, and preserves history back/forward", async () => {
    const scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView");
    const destination = `/t/data/attempts/${RUN_ID}#grade-${encodeURIComponent(SECOND_NODE_ID)}`;

    const session = mountTeacherRouter("/t/insights?days=all");
    const focusRegion = await screen.findByRole("region", { name: "下节课重点" });
    const detailLink = within(focusRegion).getByRole("link", { name: "查看作答详情" });
    expect(detailLink).toHaveAttribute("href", destination);

    fireEvent.click(detailLink);
    await assertSecondQuestionFocused(scrollSpy);

    await act(async () => { await session.router.navigate(-1); });
    const backFocus = await screen.findByRole("region", { name: "下节课重点" });
    expect(within(backFocus).getByRole("link", { name: "查看作答详情" })).toBeInTheDocument();

    scrollSpy.mockClear();
    await act(async () => { await session.router.navigate(1); });
    await assertSecondQuestionFocused(scrollSpy);
    session.unmount();

    scrollSpy.mockClear();
    const direct = mountTeacherRouter(destination);
    await assertSecondQuestionFocused(scrollSpy);
    direct.unmount();

    for (const suffix of ["", "#grade-missing"]) {
      scrollSpy.mockClear();
      const plain = mountTeacherRouter(`/t/data/attempts/${RUN_ID}${suffix}`);
      const dir = await screen.findByRole("navigation", { name: "批改目录" });
      expect(within(dir).getAllByRole("link")).toHaveLength(2);
      expect(document.querySelector('section[id^="grade-"]:focus')).toBeNull();
      expect(scrollSpy).not.toHaveBeenCalled();
      plain.unmount();
    }
  });
});
