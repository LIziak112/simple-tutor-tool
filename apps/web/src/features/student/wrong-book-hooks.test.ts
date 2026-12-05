// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { selectStudentTodayFocus } from "./select-student-today-focus";
import { resolveWrongPracticeHref } from "./use-wrong-practice-launcher";

describe("resolveWrongPracticeHref 双分支路由兼容", () => {
  const studentRoutes = { learning: (path: string) => `/s/${path}` };
  const personalRoutes = { learning: (path: string) => `/p/learn/${path}` };

  it("同时携带 runId 与 attemptId/id 时优先跳转到带交卷栏的 attempts/:id（兼容班级与个人门户）", () => {
    expect(
      resolveWrongPracticeHref(studentRoutes, {
        runId: "run_wrong_01",
        attemptId: "11111111-1111-4111-8111-111111111111",
      }),
    ).toBe("/s/attempts/11111111-1111-4111-8111-111111111111");
    expect(
      resolveWrongPracticeHref(personalRoutes, {
        runId: "run_wrong_02",
        id: "33333333-3333-4333-8333-333333333333",
      }),
    ).toBe("/p/learn/attempts/33333333-3333-4333-8333-333333333333");
  });

  it("仅携带 runId（无 attemptId/id）时回退跳转到 runs/:runId", () => {
    expect(
      resolveWrongPracticeHref(studentRoutes, {
        runId: "run_wrong_only",
      }),
    ).toBe("/s/runs/run_wrong_only");
    expect(
      resolveWrongPracticeHref(personalRoutes, {
        runId: "run_wrong_personal_only",
        attemptId: "   ",
      }),
    ).toBe("/p/learn/runs/run_wrong_personal_only");
  });

  it("仅携带 attemptId 或 id 时跳转到 attempts/:id", () => {
    expect(
      resolveWrongPracticeHref(studentRoutes, {
        attemptId: "22222222-2222-4222-8222-222222222222",
      }),
    ).toBe("/s/attempts/22222222-2222-4222-8222-222222222222");
  });
});

describe("selectStudentTodayFocus", () => {
  it("聚合待办作业前两项与问候语摘要，过滤已交卷作业", () => {
    const result = selectStudentTodayFocus({
      displayName: "庄国权",
      assignmentsEnabled: true,
      masteryStandard: "strict",
      assignments: [
        {
          id: "a-done",
          title: "已交作业",
          units: [],
          unitCount: 1,
          questionCount: 4,
          dueAt: null,
          createdAt: "2026-10-03T08:00:00.000Z",
          status: "submitted",
        },
        {
          id: "a-1",
          title: "待办一",
          units: [],
          unitCount: 1,
          questionCount: 5,
          dueAt: null,
          createdAt: "2026-10-02T08:00:00.000Z",
          status: "in_progress",
        },
        {
          id: "a-2",
          title: "待办二",
          units: [],
          unitCount: 1,
          questionCount: 3,
          dueAt: null,
          createdAt: "2026-10-01T08:00:00.000Z",
          status: "not_started",
        },
        {
          id: "a-3",
          title: "待办三",
          units: [],
          unitCount: 1,
          questionCount: 3,
          dueAt: null,
          createdAt: "2026-09-30T08:00:00.000Z",
          status: "not_started",
        },
      ],
      wrongQuestions: [],
    });

    expect(result.greetingTitle).toBe("庄国权，你好");
    expect(result.todoCount).toBe(3);
    expect(result.featuredTodo.map((item) => item.id)).toEqual(["a-1", "a-2"]);
    expect(result.greetingSummary).toBe("今天有 3 份作业待完成。");
  });
});
