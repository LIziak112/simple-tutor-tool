import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindPracticePreferenceAccount,
  savePracticePreference,
} from "@/features/practice-prefs/practice-preference-store";
import { PortalRuntimeProvider } from "@/features/runtime/portal-runtime";
import {
  PersonalAttemptReviewPage,
} from "@/portals/personal/PersonalLearningWorkspace";
import { createPortalRoutes } from "@/portals/routes";
import { createTestRuntime } from "@/test/portal-fixture";
import { KernelStudentAssignmentAttemptPage } from "./KernelAssignmentPage";
import {
  KernelStudentCourseUnitRunPage,
  KernelStudentLessonRunPage,
} from "./KernelMigratedPages";

const ASSIGNMENT_ID = "11111111-1111-4111-8111-111111111111";
const COURSE_ID = "22222222-2222-4222-8222-222222222222";
const LECTURE_ID = "33333333-3333-4333-8333-333333333333";
const ATTEMPT_ID_1 = "44444444-4444-4444-8444-444444444444";
const ATTEMPT_ID_2 = "55555555-5555-4555-8555-555555555555";

function okJson(data: unknown, status = 200) {
  return new Response(JSON.stringify({ ok: true, data }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  localStorage.clear();
  bindPracticePreferenceAccount(null);
  bindPracticePreferenceAccount("student-pref-1");
  savePracticePreference({ feedback: "per_question" });
});

afterEach(() => {
  cleanup();
  bindPracticePreferenceAccount(null);
  vi.unstubAllGlobals();
});

describe("Kernel 与个人端练习反馈偏好联动与讲练隔离边界", () => {
  it("作业开卷页在教师允许自选时默认继承学生保存的 per_question，受限时自动夹逼为 after_attempt", async () => {
    const startBodies: unknown[] = [];
    let allowedModes: ("per_question" | "after_attempt")[] = [
      "per_question",
      "after_attempt",
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(`/api/student/assignments/${ASSIGNMENT_ID}/session`)) {
          return okJson({
            assignmentId: ASSIGNMENT_ID,
            title: "有理数作业",
            dueAt: null,
            answerRelease: "on_submit",
            allowRedo: true,
            allowedFeedbackModes: allowedModes,
            attempt: null,
          });
        }
        if (url.endsWith(`/api/student/assignments/${ASSIGNMENT_ID}/attempt`)) {
          startBodies.push(JSON.parse(String(init?.body ?? "{}")));
          return okJson({
            attemptId: ATTEMPT_ID_1,
            runId: "run_asgn_1",
            attemptNo: 1,
            submittedAt: null,
            feedbackMode:
              startBodies.at(-1) &&
              (startBodies.at(-1) as { feedbackMode?: string }).feedbackMode ===
                "per_question"
                ? "per_question"
                : "after_attempt",
            allowPerQuestionFeedback: allowedModes.includes("per_question"),
            allowedActions: { submit: false, redo: false },
          });
        }
        if (url.includes("/api/kernel/runs/")) {
          return new Promise<Response>(() => undefined);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const view1 = render(
      <MemoryRouter initialEntries={[`/s/assignments/${ASSIGNMENT_ID}`]}>
        <Routes>
          <Route
            path="/s/assignments/:id"
            element={<KernelStudentAssignmentAttemptPage />}
          />
        </Routes>
      </MemoryRouter>,
    );

    const perQRadio = await screen.findByRole("radio", {
      name: /每题提交后查看反馈/,
    });
    expect(perQRadio).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "开始作答" }));
    await waitFor(() => expect(startBodies).toHaveLength(1));
    expect(startBodies[0]).toEqual({
      workflowVersion: 1,
      feedbackMode: "per_question",
      redo: false,
    });
    view1.unmount();

    allowedModes = ["after_attempt"];
    render(
      <MemoryRouter initialEntries={[`/s/assignments/${ASSIGNMENT_ID}`]}>
        <Routes>
          <Route
            path="/s/assignments/:id"
            element={<KernelStudentAssignmentAttemptPage />}
          />
        </Routes>
      </MemoryRouter>,
    );

    const afterSubmitRadio = await screen.findByRole("radio", {
      name: /确认交卷后查看反馈/,
    });
    expect(afterSubmitRadio).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "开始作答" }));
    await waitFor(() => expect(startBodies).toHaveLength(2));
    expect(startBodies[1]).toEqual({
      workflowVersion: 1,
      feedbackMode: "after_attempt",
      redo: false,
    });
  });

  it("课程单元运行器在 attempt 与 redo 携带 workflowStartOptions，而边学边练运行器保持零 workflowVersion", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/kernel/runs/")) {
          return new Promise<Response>(() => undefined);
        }
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ url, body: parsedBody });
        if (url.endsWith("/attempt")) {
          return okJson({
            attemptId: ATTEMPT_ID_1,
            runId: "run_course_1",
            attemptNo: 1,
            submittedAt: "2026-12-05T01:00:00.000Z",
            feedbackMode: "per_question",
            allowPerQuestionFeedback: true,
            allowedActions: { submit: false, redo: true },
          });
        }
        if (url.endsWith("/redo")) {
          return okJson({
            attemptId: ATTEMPT_ID_2,
            runId: "run_course_2",
            attemptNo: 2,
            submittedAt: null,
            feedbackMode: "per_question",
            allowPerQuestionFeedback: true,
            allowedActions: { submit: false, redo: false },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const unitView = render(
      <MemoryRouter initialEntries={[`/s/courses/${COURSE_ID}/units/unit_1`]}>
        <Routes>
          <Route
            path="/s/courses/:id/units/:unitId"
            element={<KernelStudentCourseUnitRunPage />}
          />
        </Routes>
      </MemoryRouter>,
    );

    const unitStart = await screen.findByRole("button", { name: "开始作答" });
    expect(calls).toHaveLength(0);
    fireEvent.click(unitStart);
    const unitRedo = await screen.findByRole("button", { name: "再做一次" });
    expect(screen.queryByRole("button", { name: "交卷" })).toBeNull();
    fireEvent.click(unitRedo);
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0]).toEqual({
      url: `/api/student/courses/${COURSE_ID}/units/unit_1/attempt`,
      body: { workflowVersion: 1, feedbackMode: "per_question" },
    });
    expect(calls[1]).toEqual({
      url: `/api/student/courses/${COURSE_ID}/units/unit_1/redo`,
      body: {
        runId: "run_course_1",
        workflowVersion: 1,
        feedbackMode: "per_question",
      },
    });
    unitView.unmount();
    calls.length = 0;

    render(
      <MemoryRouter initialEntries={[`/s/lectures/${LECTURE_ID}/lesson/run`]}>
        <Routes>
          <Route
            path="/s/lectures/:id/lesson/run"
            element={<KernelStudentLessonRunPage />}
          />
        </Routes>
      </MemoryRouter>,
    );

    const lessonStart = await screen.findByRole("button", { name: "开始作答" });
    expect(calls).toHaveLength(0);
    fireEvent.click(lessonStart);
    const lessonRedo = await screen.findByRole("button", { name: "再做一次" });
    expect(screen.queryByRole("button", { name: "确认交卷" })).toBeNull();
    fireEvent.click(lessonRedo);
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0]).toEqual({
      url: `/api/student/lectures/${LECTURE_ID}/lesson/attempt`,
      body: {},
    });
    expect(calls[1]).toEqual({
      url: `/api/student/lectures/${LECTURE_ID}/lesson/redo`,
      body: { runId: "run_course_1" },
    });
  });

  it("PersonalAttemptReviewPage 对讲练记录重做只传 { runId }（防 strict 400），对普通课程单元记录重做携带 workflowStartOptions", async () => {
    const redoCalls: Array<{ url: string; body: unknown }> = [];
    let currentLectureId: string | null = LECTURE_ID;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/kernel/runs/") || url.includes("/review-facts")) {
          return new Promise<Response>(() => undefined);
        }
        if (url.endsWith(`/api/student/attempts/${ATTEMPT_ID_1}/context`)) {
          return okJson({
            attemptId: ATTEMPT_ID_1,
            runId: "run_hist_1",
            sourceType: "course",
            courseId: COURSE_ID,
            courseName: "几何课",
            assignmentId: null,
            assignmentTitle: null,
            unitId: "unit_1",
            unitTitle: "第一练",
            lectureId: currentLectureId,
            attemptNo: 1,
            status: "graded",
            score: 100,
            pendingCount: 0,
            answersReleased: true,
            startedAt: "2026-12-05T00:00:00.000Z",
            submittedAt: "2026-12-05T00:10:00.000Z",
          });
        }
        if (url.includes("/redo")) {
          redoCalls.push({
            url,
            body: JSON.parse(String(init?.body ?? "{}")),
          });
          return okJson({
            attemptId: ATTEMPT_ID_2,
            runId: "run_hist_2",
            attemptNo: 2,
            submittedAt: null,
            feedbackMode: "per_question",
            allowPerQuestionFeedback: true,
            allowedActions: { submit: false, redo: false },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const renderReview = () => {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      const runtime = createTestRuntime({
        portal: "personal",
        view: "learning",
        subject: { type: "student", id: "student-pref-1" },
        routes: createPortalRoutes("personal"),
      });
      return render(
        <QueryClientProvider client={queryClient}>
          <PortalRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/p/learn/attempts/${ATTEMPT_ID_1}`]}>
              <Routes>
                <Route
                  path="/p/learn/attempts/:attemptId"
                  element={<PersonalAttemptReviewPage />}
                />
                <Route path="*" element={<div data-testid="navigated" />} />
              </Routes>
            </MemoryRouter>
          </PortalRuntimeProvider>
        </QueryClientProvider>,
      );
    };

    const lessonView = renderReview();
    fireEvent.click(await screen.findByRole("button", { name: "再做一次" }));
    await waitFor(() => expect(redoCalls).toHaveLength(1));
    expect(redoCalls[0]).toEqual({
      url: `/api/student/lectures/${LECTURE_ID}/lesson/redo?courseId=${COURSE_ID}`,
      body: { runId: "run_hist_1" },
    });
    lessonView.unmount();

    currentLectureId = null;
    renderReview();
    fireEvent.click(await screen.findByRole("button", { name: "再做一次" }));
    await waitFor(() => expect(redoCalls).toHaveLength(2));
    expect(redoCalls[1]).toEqual({
      url: `/api/student/courses/${COURSE_ID}/units/unit_1/redo`,
      body: {
        runId: "run_hist_1",
        workflowVersion: 1,
        feedbackMode: "per_question",
      },
    });
  });
});
