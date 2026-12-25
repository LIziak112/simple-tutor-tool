import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TeacherGradingPage from "@/pages/teacher/TeacherGradingPage";
import { createPortalRoutes } from "@/portals/routes";
import { createTestRuntime, TestPortalProvider } from "@/test/portal-fixture";
import {
  PersonalAttemptReviewPage,
  PersonalLessonRunPage,
} from "./PersonalLearningWorkspace";
import { personalRoutes } from "./routes";

vi.mock("./PersonalLayout", () => ({
  default: function MockPersonalLayout() {
    return <Outlet />;
  },
}));

function makeBootstrapPayload(runId: string) {
  return {
    ok: true,
    value: {
      runId,
      namespaceId: "ns_personal",
      principalId: "stu_personal",
      learnerOpaqueId: "opaque_personal",
      originErasureSeq: 0,
      spec: {
        specId: "spec_personal_1",
        version: "1.0.0",
        nodes: [
          {
            nodeId: "node_q1",
            materialRefs: [],
            slots: [
              {
                slotId: "response",
                acceptKinds: ["scalar"],
                itemRef: { itemId: "item_q1", version: "1.0.0" },
              },
            ],
          },
        ],
      },
      publicItems: [
        {
          itemId: "item_q1",
          version: "1.0.0",
          kind: "ownclass.question.choice",
          publicPayload: {
            id: "q1",
            type: "choice",
            stemMd: "1 + 1 等于多少？",
            options: ["1", "2"],
            knowledge: ["四则运算"],
            difficulty: 1,
            hintCount: 0,
          },
        },
      ],
      initialView: {
        runId,
        nodes: {
          node_q1: {
            nodeId: "node_q1",
            active: true,
            unlocked: true,
            completed: false,
            hasPendingEval: false,
            attemptCount: 0,
            canStartNewAttempt: true,
            allowedCommands: [],
            attempts: [],
            feedback: { verdictFields: { outcome: "correct" } },
          },
        },
      },
    },
  };
}

const LESSON_RESPONSES: Readonly<Record<string, unknown>> = {
  "/api/student/lectures/lec-1/lesson/attempt": {
    attemptId: "0199aaaa-2222-4222-8333-444455556666",
    runId: "run_lesson_draft_1",
    attemptNo: 1,
    submittedAt: null,
    feedbackMode: "after_attempt",
    allowPerQuestionFeedback: true,
    allowedActions: { submit: true, redo: false },
  },
  "/api/student/lectures/lec-1/lesson/submit": {
    attemptId: "0199aaaa-2222-4222-8333-444455556666",
    runId: "run_lesson_draft_1",
    attemptNo: 1,
    submittedAt: "2026-12-04T08:00:00.000Z",
    feedbackMode: "after_attempt",
    allowPerQuestionFeedback: true,
    allowedActions: { submit: false, redo: true },
  },
  "/api/student/lectures/lec-1/lesson/redo": {
    attemptId: "0199aaaa-3333-4222-8333-444455556666",
    runId: "run_lesson_draft_2",
    attemptNo: 2,
    submittedAt: null,
    feedbackMode: "after_attempt",
    allowPerQuestionFeedback: true,
    allowedActions: { submit: false, redo: false },
  },
  "/api/student/lectures/lec-plain/lesson/attempt": {
    attemptId: "0199aaaa-4444-4222-8333-444455556666",
    runId: "run_lesson_plain",
    attemptNo: 1,
    submittedAt: null,
    feedbackMode: "after_attempt",
    allowPerQuestionFeedback: true,
    allowedActions: { submit: false, redo: false },
  },
};

function stubLessonFetch(failFirstOpen = false): string[] {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    if (url.pathname.includes("/answer-drafts/")) {
      return Response.json({ ok: true, data: { revision: 0, value: null } });
    }
    if (url.pathname.includes("/ai/reports")) {
      return Response.json({ ok: true, data: { reports: [], tasks: [] } });
    }
    const lessonPayload = LESSON_RESPONSES[url.pathname];
    if (lessonPayload !== undefined) {
      if (failFirstOpen && url.pathname.endsWith("/lesson/attempt")) {
        failFirstOpen = false;
        throw new TypeError("合成断网");
      }
      return Response.json({ ok: true, data: lessonPayload });
    }
    const bootstrapMatch = /^\/api\/kernel\/runs\/([^/]+)\/bootstrap$/.exec(url.pathname);
    if (bootstrapMatch?.[1]) {
      return Response.json(makeBootstrapPayload(bootstrapMatch[1]));
    }
    throw new Error(`Unexpected fetch: ${url.pathname}${url.search}`);
  });
  return calls;
}

function renderInPersonalPortal(
  entry: string,
  view: "learning" | "management",
  routesNode: ReactNode = personalRoutes,
) {
  const runtime = createTestRuntime({
    portal: "personal",
    view,
    subject: {
      type: view === "management" ? "teacher" : "student",
      id: view === "management" ? "t_personal" : "s_personal",
    },
    routes: createPortalRoutes("personal"),
  });
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TestPortalProvider runtime={runtime}>
        <MemoryRouter initialEntries={[entry]}>
          <Routes>{routesNode}</Routes>
        </MemoryRouter>
      </TestPortalProvider>,
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("个人端漏切路由对齐与返回边界（Phase 1.1）", () => {
  it("个人管理端真实路由 /p/manage/data/attempts/:id 挂载 TeacherGradingPage 并保持 /p/manage 返回前缀", async () => {
    const runId = "run_personal_grade_1";
    vi.stubGlobal("fetch", async (input: string) => {
      const { pathname } = new URL(input, "http://localhost");
      if (pathname === `/api/teacher/attempts/${runId}`) {
        return Response.json({}, { status: 404 });
      }
      if (pathname === `/api/kernel/runs/${runId}/bootstrap`) {
        return Response.json(makeBootstrapPayload(runId));
      }
      throw new Error(`Unexpected fetch: ${pathname}`);
    });

    renderInPersonalPortal(`/p/manage/data/attempts/${runId}`, "management");

    await screen.findByRole("navigation", { name: "批改目录" });
    expect(screen.getByRole("link", { name: "返回数据页" })).toHaveAttribute(
      "href",
      "/p/manage/data",
    );
    expect(
      screen.getByRole("link", { name: "进入跨卷待批队列" }),
    ).toHaveAttribute("href", "/p/manage/data/pending");
  });

  it("个人管理端 /p/manage/data/attempts/:id 在 404 时返回链接仍指向 /p/manage/data；无宿主单测安全回退 /t/data", async () => {
    vi.stubGlobal("fetch", async () => Response.json({}, { status: 404 }));

    const first = renderInPersonalPortal(
      "/p/manage/data/attempts/0199aaaa-1111-4222-8333-444455556666",
      "management",
      <Route path="/p/manage/data/attempts/:id" element={<TeacherGradingPage />} />,
    );

    await screen.findByText("作答不存在或不属于你");
    expect(screen.getByRole("link", { name: "返回数据页" })).toHaveAttribute(
      "href",
      "/p/manage/data",
    );
    first.unmount();

    render(
      <MemoryRouter initialEntries={["/t/data/attempts/0199aaaa-1111-4222-8333-444455556666"]}>
        <Routes>
          <Route
            path="/t/data/attempts/:id"
            element={<TeacherGradingPage />}
          />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText("作答不存在或不属于你");
    expect(screen.getByRole("link", { name: "返回数据页" })).toHaveAttribute(
      "href",
      "/t/data",
    );
  });

  it("个人学习端真实路由 /p/learn/lectures/:id/lesson/run 支持携带 courseId 的开卷、交卷与再做一次，并保持 /p/learn 返回前缀", async () => {
    const calls = stubLessonFetch();
    renderInPersonalPortal(
      "/p/learn/lectures/lec-1/lesson/run?courseId=course-9",
      "learning",
    );

    const startBtn = await screen.findByRole("button", { name: "开始作答" });
    expect(calls.filter(call => call.startsWith("POST "))).toEqual([]);
    fireEvent.click(startBtn);
    const submitBtn = await screen.findByRole("button", { name: "确认交卷" });
    const backLink = await screen.findByRole("link", { name: "返回讲练概览" });
    expect(backLink).toHaveAttribute(
      "href",
      "/p/learn/lectures/lec-1/lesson?courseId=course-9",
    );

    fireEvent.click(submitBtn);
    await screen.findByText("已交卷，当前为只读结果");
    expect(screen.queryByRole("button", { name: "确认交卷" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "再做一次" }));
    await waitFor(() =>
      expect(screen.getAllByText("第 2 次作答").length).toBeGreaterThan(0),
    );

    expect(calls).toContain("POST /api/student/lectures/lec-1/lesson/attempt?courseId=course-9");
    expect(calls).toContain("POST /api/student/lectures/lec-1/lesson/submit?courseId=course-9");
    expect(calls).toContain("POST /api/student/lectures/lec-1/lesson/redo?courseId=course-9");
    expect(calls.filter(call => call.startsWith("POST /api/student/lectures/"))).toHaveLength(3);
  });

  it("个人讲练开场断网后等待明确重试，只重发原课程的开场请求", async () => {
    const calls = stubLessonFetch(true);
    const target = "POST /api/student/lectures/lec-1/lesson/attempt?courseId=course-9";
    renderInPersonalPortal("/p/learn/lectures/lec-1/lesson/run?courseId=course-9", "learning");
    const start = await screen.findByRole("button", { name: "开始作答" });
    expect(calls.filter(call => call.startsWith("POST "))).toEqual([]);
    fireEvent.click(start);
    expect(await screen.findByRole("alert")).toHaveTextContent("讲练打开失败");
    expect(calls.filter(call => call.startsWith("POST "))).toEqual([target]);
    expect(calls.some(call => call.endsWith("/bootstrap"))).toBe(false);
    expect(screen.queryByRole("button", { name: "确认交卷" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("button", { name: "确认交卷" })).toBeEnabled();
    expect(calls.filter(call => call.startsWith("POST /api/student/lectures/"))).toEqual([target, target]);
  });

  it("个人学习端 /p/learn/lectures/:id/lesson/run 无 courseId 时不带查询参数，缺失讲义 ID 时给出回退入口", async () => {
    const calls = stubLessonFetch();
    const plain = renderInPersonalPortal(
      "/p/learn/lectures/lec-plain/lesson/run",
      "learning",
    );

    const startBtn = await screen.findByRole("button", { name: "开始作答" });
    expect(calls.filter(call => call.startsWith("POST "))).toEqual([]);
    fireEvent.click(startBtn);
    await screen.findByRole("button", { name: "确认交卷" });
    const backLink = await screen.findByRole("link", { name: "返回讲练概览" });
    expect(backLink).toHaveAttribute("href", "/p/learn/lectures/lec-plain/lesson");
    expect(calls).toContain("POST /api/student/lectures/lec-plain/lesson/attempt");
    plain.unmount();

    renderInPersonalPortal(
      "/p/learn/lesson/run",
      "learning",
      <Route path="/p/learn/lesson/run" element={<PersonalLessonRunPage />} />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("缺少讲义 ID。");
    expect(screen.getByRole("link", { name: "返回讲练概览" })).toHaveAttribute(
      "href",
      "/p/learn/lectures",
    );
  });

  it("个人学习端 /p/learn/attempts/:attemptId 保留合法记录筛选返回目标并拒绝外链与跨门户伪造地址", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ message: "作答不存在。" }, { status: 404 }),
    );

    const valid = renderInPersonalPortal(
      `/p/learn/attempts/att-1?returnTo=${encodeURIComponent("/p/learn/records?sourceType=course")}`,
      "learning",
      <Route
        path="/p/learn/attempts/:attemptId"
        element={<PersonalAttemptReviewPage />}
      />,
    );
    await screen.findByRole("alert");
    expect(screen.getByRole("link", { name: "返回记录" })).toHaveAttribute(
      "href",
      "/p/learn/records?sourceType=course",
    );
    valid.unmount();

    for (const badReturnTo of ["https://evil.example/phish", "//evil.example", "/t/data"]) {
      const rejected = renderInPersonalPortal(
        `/p/learn/attempts/att-1?returnTo=${encodeURIComponent(badReturnTo)}`,
        "learning",
        <Route
          path="/p/learn/attempts/:attemptId"
          element={<PersonalAttemptReviewPage />}
        />,
      );
      await screen.findByRole("alert");
      expect(screen.getByRole("link", { name: "返回记录" })).toHaveAttribute(
        "href",
        "/p/learn/records",
      );
      rejected.unmount();
    }
  });
});
