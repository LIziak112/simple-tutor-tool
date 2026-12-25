// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { type WrongQuestionCard, wrongQuestionsDataSchema } from "@tutor/contract";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it } from "vitest";
import { studentWrongQuestionsKey } from "@/features/student/student-records-queries";
import { WRONG_MASTERY_STORAGE_KEY, type WrongMasteryStandard } from "@/features/student/wrong-mastery";
import { createHttpRuntime } from "@/portals/clients/http-runtime";
import { createClientServices } from "@/portals/clients/services";
import { createV22ClientServices } from "@/portals/clients/v22-client-services";
import { createSubjectScope } from "@/portals/subject-scope";
import { createTestRuntime, TestPortalProvider } from "@/test/portal-fixture";
import StudentWrongQuestionsPage from "./StudentWrongQuestionsPage";

const blueStem = "一次函数的自变量取哪个数？";
const redStem = "有几条相等的边？";
const times = ["2026-12-25T10:09:31.422Z", "2026-12-25T10:10:31.422Z", "2026-12-25T10:41:31.422Z"];
const attempts = [
  "1c930786-4418-40c8-82dc-76653a6051d6",
  "b3ff6fcd-200e-448b-8953-464016e4efd2",
  "a2d21f02-9640-4900-8215-daab508f30e5",
];

// 蓝、红两单元均使用题库内的局部编号。轮次史只含当前披露的轮次。
function card(title: "蓝卷" | "红卷", correctCount: number, resolved: boolean): WrongQuestionCard {
  const blue = title === "蓝卷";
  return {
    sourceType: "assignment", courseId: null, courseName: null, unitId: null, unitTitle: null,
    assignmentId: blue ? "dee9280d-5eea-4b33-8d55-5a313c5fe4eb" : "661b8626-7c29-4870-8052-dd721e45bebe",
    assignmentTitle: title, attemptNo: 1, questionId: "local_1", type: "choice", difficulty: 1, knowledge: [],
    stemMd: blue ? blueStem : redStem, options: ["1", "2"], answers: { kind: "choice", index: 1 },
    solutionMd: null, answerText: JSON.stringify({ kind: "choice", index: correctCount > 0 ? 1 : 0 }),
    firstCorrect: false, resolved, firstAt: times[0]!, lastAt: times[correctCount]!,
    rounds: times.slice(0, correctCount + 1).map((submittedAt, index) => ({
      attemptId: blue ? attempts[index]! : "9b64de92-72ce-418b-8a94-734e3118c845",
      sourceType: "assignment", sourceTitle: title, courseId: null, courseName: null,
      correct: index !== 0, answered: true, studentFlag: null, submittedAt,
    })),
    wrongCount: 1, correctCount, pendingCount: 0,
    originUnitId: blue ? "p11_unit_blue" : "p11_unit_red", originUnitTitle: title,
  };
}

afterEach(() => {
  cleanup();
  localStorage.removeItem(WRONG_MASTERY_STORAGE_KEY);
});

async function mount(standard: WrongMasteryStandard, initial: WrongQuestionCard, legacy = false) {
  localStorage.setItem(WRONG_MASTERY_STORAGE_KEY, standard);
  const subject = { type: "student", id: "student_a" } as const;
  const requests: unknown[] = [];
  const unexpected: string[] = [];
  const red = card("红卷", 0, false);
  let blue = initial;
  const scope = createSubjectScope(subject, async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    const { op, params } = JSON.parse(String(init?.body ?? "{}"));
    const query = !legacy && url.pathname === "/portal/query" && init?.method === "POST";
    if ((query && op === "student.courses") || (legacy && url.pathname === "/api/student/courses")) {
      return Response.json({ ok: true, data: { courses: [] } });
    }
    if ((query && op === "student.wrongQuestions") || (legacy && url.pathname === "/api/student/wrong-questions")) {
      requests.push(legacy ? url.searchParams.get("includeResolved") : params);
      const data = wrongQuestionsDataSchema.parse({ questions: blue.correctCount ? [blue, red] : [red, blue] });
      return Response.json({ ok: true, data });
    }
    unexpected.push(url.pathname + " " + op);
    return Response.json({ ok: false, error: "NOT_FOUND", message: "未约定的请求" }, { status: 404 });
  });
  const http = createHttpRuntime(scope);
  const runtime = createTestRuntime({
    subject, signal: scope.signal,
    clients: legacy ? createClientServices(http) : createV22ClientServices(http),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <TestPortalProvider runtime={runtime}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/s/wrong"]}><StudentWrongQuestionsPage /></MemoryRouter>
      </QueryClientProvider>
    </TestPortalProvider>,
  );
  await screen.findByRole("heading", { name: "红卷 · 待复习 1 题" });
  expect(requests).toEqual([legacy ? "true" : { includeResolved: true }]);
  expect(unexpected).toEqual([]);
  return async (next: WrongQuestionCard) => {
    blue = next;
    const count = requests.length;
    await act(async () => {
      await client.invalidateQueries({ queryKey: studentWrongQuestionsKey({ includeResolved: true }) });
    });
    expect(requests).toHaveLength(count + 1);
    expect(requests.at(-1)).toEqual({ includeResolved: true });
    expect(unexpected).toEqual([]);
  };
}

function tabs(pending: number, conquered: number, label: string) {
  expect.soft(screen.getByRole("button", { name: /^待复习 / }), label).toHaveTextContent("待复习 " + pending + " 题");
  expect.soft(screen.getByRole("button", { name: /^已攻克 / }), label).toHaveTextContent("已攻克 " + conquered + " 题");
  expect.soft(screen.getByRole("button", { name: /有几条相等的边/ }), label).toBeVisible();
  expect.soft(screen.queryByRole("button", { name: /一次函数的自变量/ }) !== null, label).toBe(pending === 2);
}

it("K12 同号题只展开蓝卷，红卷的作答历史不跟随打开", async () => {
  await mount("strict", card("蓝卷", 0, false));
  const blue = screen.getByRole("button", { name: /一次函数的自变量/ });
  const red = screen.getByRole("button", { name: /有几条相等的边/ });
  fireEvent.click(blue);
  expect(blue).toHaveAttribute("aria-expanded", "true");
  expect.soft(red).toHaveAttribute("aria-expanded", "false");
  expect.soft(screen.getAllByRole("region", { name: "轮次史" })).toHaveLength(1);
  expect(screen.getByRole("link", { name: "查看第 1 轮作答：蓝卷" })).toHaveAttribute("href", "/s/attempts/" + attempts[0]);
  expect.soft(screen.queryByRole("link", { name: "查看第 1 轮作答：红卷" })).toBeNull();
  fireEvent.click(blue);
  expect(screen.queryByRole("region", { name: "轮次史" })).toBeNull();
});

it("K12 同号题只选蓝卷，选中计数与红卷勾选状态独立", async () => {
  await mount("strict", card("蓝卷", 0, false));
  fireEvent.click(screen.getByRole("button", { name: "选题重练" }));
  const blue = within(screen.getByRole("region", { name: "蓝卷 · 待复习 1 题" })).getByRole("checkbox");
  const red = within(screen.getByRole("region", { name: "红卷 · 待复习 1 题" })).getByRole("checkbox");
  expect(blue).toHaveTextContent(blueStem);
  expect(red).toHaveTextContent(redStem);
  fireEvent.click(blue);
  expect(blue).toHaveAttribute("aria-checked", "true");
  expect.soft(red).toHaveAttribute("aria-checked", "false");
  const bar = within(screen.getByRole("region", { name: "选题重练操作栏" }));
  expect.soft(bar.getByRole("status")).toHaveTextContent("已选 1 题");
  expect.soft(bar.getByRole("button", { name: /^重练已选/ })).toHaveTextContent("1 题");
  fireEvent.click(blue);
  expect(bar.getByRole("status")).toHaveTextContent("已选 0 题");
});

it.each(["strict", "lenient"] as const)("K12 V2.2 设备偏好 %s，辅助答对和撤榜后待复习，独立答对后才攻克", async standard => {
  const reread = await mount(standard, card("蓝卷", 1, false));
  tabs(2, 0, "辅助答对");
  await reread(card("蓝卷", 2, true));
  await screen.findByRole("button", { name: "已攻克 1 题" });
  tabs(1, 1, "独立答对");
  await reread(card("蓝卷", 1, false));
  await screen.findByRole("button", { name: "待复习 2 题" });
  tabs(2, 0, "撤榜后收回独立轮");
  await reread(card("蓝卷", 2, true));
  await screen.findByRole("button", { name: "已攻克 1 题" });
  tabs(1, 1, "重新公布");
  fireEvent.click(screen.getByRole("button", { name: "已攻克 1 题" }));
  expect(screen.getByRole("button", { name: /一次函数的自变量/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: /有几条相等的边/ })).toBeNull();
  expect(localStorage.getItem(WRONG_MASTERY_STORAGE_KEY)).toBe(standard);
});

it("K12 V2.2 首次独立答对已获服务端确认，严格偏好不能再要求多做一次", async () => {
  await mount("strict", card("蓝卷", 1, true));
  tabs(1, 1, "首次独立答对");
});

it.each(["strict", "lenient"] as const)("K12 旧门户继续按本机 %s 标准分组", async standard => {
  await mount(standard, card("蓝卷", 1, false), true);
  if (standard === "strict") tabs(2, 0, "连续做对两次");
  else tabs(1, 1, "做对一次");
});
