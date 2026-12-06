import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AttemptStartData,
  StudentCourseListData,
  WrongQuestionCard,
  WrongQuestionsData,
} from "@tutor/contract";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  bindPracticePreferenceAccount,
  getPracticePreference,
} from "@/features/practice-prefs/practice-preference-store";
import type { WrongQuestionsUrlState } from "@/features/student/wrong-questions-model";
import {
  filterWrongQuestions,
  filterWrongQuestionsByCourse,
  groupWrongQuestions,
  parseWrongQuestionsUrl,
  wrongKnowledgeOptions,
} from "@/features/student/wrong-questions-ui";
import { testClientServices } from "@/test/portal-fixture";
import { cleanup, fireEvent, render, screen, waitFor } from "@/test/render-with-portal";
import { chooseSelectOption } from "@/test/select-test-utils";
import StudentWrongQuestionsPage from "./StudentWrongQuestionsPage";

/**
 * /s/wrong 错题本页组件测试：两 tab（待复习/已攻克）、分组维度（按练习/按时间/按考点）、
 * 课程与综合筛选 URL 同步、紧凑行防答案泄露、展开卡轮次史、重练组卷与跨 tab 选题状态机。
 */

let mockedWrong: MockInstance<typeof testClientServices.fetchStudentWrongQuestionsApi>;
let mockedCourses: MockInstance<typeof testClientServices.fetchStudentCoursesApi>;
let mockedPractice: MockInstance<typeof testClientServices.startWrongPracticeApi>;

const ATTEMPT_A = "66666666-6666-4666-8666-666666666666";
const ATTEMPT_B = "77777777-7777-4777-8777-777777777777";
const ATTEMPT_C = "88888888-8888-4888-8888-888888888888";
const COURSE_A = "12121212-1212-4121-8121-121212121212"; // 初一上
const COURSE_B = "34343434-3434-4343-8343-343434343434"; // 初一下

const COURSES_DATA: StudentCourseListData = {
  courses: [
    {
      id: COURSE_A,
      name: "初一上",
      description: null,
      visibleLectureCount: 1,
      visibleUnitCount: 1,
      completedUnitCount: 0,
    },
    {
      id: COURSE_B,
      name: "初一下",
      description: null,
      visibleLectureCount: 1,
      visibleUnitCount: 1,
      completedUnitCount: 0,
    },
  ],
};

function round(
  attemptId: string,
  correct: boolean,
  submittedAt: string,
  sourceTitle = "周末加练",
  courseId: string | null = COURSE_A,
  courseName: string | null = "初一上",
  sourceType: WrongQuestionCard["rounds"][number]["sourceType"] = "assignment",
): WrongQuestionCard["rounds"][number] {
  return {
    attemptId,
    sourceType,
    correct,
    answered: true,
    studentFlag: null,
    submittedAt,
    sourceTitle,
    courseId,
    courseName,
  };
}

function makeQuestion(overrides: Partial<WrongQuestionCard> = {}): WrongQuestionCard {
  return {
    sourceType: "assignment",
    courseId: COURSE_A,
    courseName: "初一上",
    assignmentId: "44444444-4444-4444-8444-444444444444",
    assignmentTitle: "周末加练",
    unitId: null,
    unitTitle: null,
    attemptNo: 1,
    questionId: "q-judge-1",
    type: "judge",
    difficulty: 1,
    knowledge: ["有理数的概念"],
    stemMd: "$1$ 是正数。[[正确]]",
    answers: { kind: "judge", value: true },
    solutionMd: "$1$ 大于 $0$，是正数。",
    answerText: "错",
    firstCorrect: false,
    resolved: false,
    firstAt: "2020-09-20T02:00:00.000Z",
    lastAt: "2020-09-28T02:00:00.000Z",
    rounds: [
      round(ATTEMPT_A, false, "2020-09-20T02:00:00.000Z"),
      round(ATTEMPT_B, false, "2020-09-28T02:00:00.000Z"),
    ],
    wrongCount: 2,
    correctCount: 0,
    pendingCount: 0,
    originUnitId: "unit-有理数",
    originUnitTitle: "有理数",
    ...overrides,
  };
}

/** 错-对：严格标准下待复习、宽松标准下已攻克 */
const WRONG_THEN_RIGHT = makeQuestion({
  questionId: "q-fill-2",
  type: "fill",
  difficulty: 2,
  knowledge: ["有理数加法"],
  stemMd: "计算：$(-2)+5=$（　）。",
  answers: { kind: "fill", blanks: [["3"]] },
  solutionMd: "$(-2)+5=3$。",
  answerText: "3",
  resolved: true,
  lastAt: "2020-09-29T02:00:00.000Z",
  rounds: [
    round(ATTEMPT_A, false, "2020-09-21T02:00:00.000Z"),
    round(ATTEMPT_B, true, "2020-09-29T02:00:00.000Z"),
  ],
  wrongCount: 1,
  correctCount: 1,
  originUnitId: "unit-有理数加法",
  originUnitTitle: "有理数加法",
});

/** 错-对-对：两种标准下都已攻克 */
const CONQUERED_TWO = makeQuestion({
  questionId: "q-judge-3",
  stemMd: "$0$ 是负数。[[错误]]",
  answers: { kind: "judge", value: false },
  answerText: "对",
  resolved: true,
  lastAt: "2020-09-27T02:00:00.000Z",
  rounds: [
    round(ATTEMPT_A, false, "2020-09-19T02:00:00.000Z"),
    round(ATTEMPT_B, true, "2020-09-25T02:00:00.000Z"),
    round(ATTEMPT_C, true, "2020-09-27T02:00:00.000Z"),
  ],
  wrongCount: 1,
  correctCount: 2,
});

const ALL_DATA: WrongQuestionsData = {
  questions: [WRONG_THEN_RIGHT, CONQUERED_TWO, makeQuestion()],
};

/** 跨两门课的题：第 1 轮初一上、第 2 轮初一下——任一轮命中即保留 */
const CROSS_COURSE = makeQuestion({
  questionId: "q-cross",
  knowledge: ["数轴"],
  stemMd: "$-1$ 在数轴上位于原点左边。[[正确]]",
  answerText: "错",
  lastAt: "2020-09-26T02:00:00.000Z",
  rounds: [
    round(ATTEMPT_A, false, "2020-09-22T02:00:00.000Z", "周末加练"),
    round(ATTEMPT_B, true, "2020-09-26T02:00:00.000Z", "有理数小练 · 第 1 次", COURSE_B, "初一下", "course"),
  ],
  wrongCount: 1,
  correctCount: 1,
  originUnitId: "unit-数轴",
  originUnitTitle: "数轴",
});

/** 只有错题重练轮的题（rounds.courseId 恒 null）——任意课程筛选下都不出现 */
const WRONG_PRACTICE_ONLY = makeQuestion({
  questionId: "q-wrong-only",
  knowledge: ["绝对值"],
  stemMd: "$|-3|=3$。[[正确]]",
  answerText: "错",
  sourceType: "wrong",
  courseId: null,
  courseName: null,
  assignmentId: null,
  assignmentTitle: null,
  unitId: null,
  unitTitle: null,
  lastAt: "2020-09-30T02:00:00.000Z",
  rounds: [
    round(ATTEMPT_C, false, "2020-09-30T02:00:00.000Z", "错题重练 · 第 1 次", null, null, "wrong"),
  ],
  wrongCount: 1,
  correctCount: 0,
  originUnitId: "unit-绝对值",
  originUnitTitle: "绝对值",
});

const COURSE_FILTER_DATA: WrongQuestionsData = {
  questions: [makeQuestion(), CROSS_COURSE, WRONG_PRACTICE_ONLY],
};

/** 公式子树外的正文（KaTeX 的 MathML <annotation> 本就携带 TeX 源码，不算残留） */
function textOutsideMath(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  for (const math of clone.querySelectorAll(".katex")) math.remove();
  return clone.textContent ?? "";
}

function LocationProbe() {
  const location = useLocation();
  return (
    <p data-testid="location-probe">
      {location.pathname}
      {location.search}
    </p>
  );
}

const PRACTICE_NEW_ATTEMPT_ID = "99999999-9999-4999-8999-999999999999";
const PRACTICE_SUMMARY: AttemptStartData = {
  id: PRACTICE_NEW_ATTEMPT_ID,
  sourceType: "wrong",
  assignmentId: null,
  lectureId: null,
  courseId: null,
  unitId: null,
  attemptNo: 1,
  status: "draft",
  startedAt: "2020-09-30T02:00:00.000Z",
  submittedAt: null,
  scoreAuto: null,
};

function renderPage(initialEntry = "/s/wrong") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route
            path="/s/wrong"
            element={
              <>
                <StudentWrongQuestionsPage />
                <LocationProbe />
              </>
            }
          />
          <Route path="/s/attempts/:attemptId" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  mockedWrong = vi.spyOn(testClientServices, "fetchStudentWrongQuestionsApi");
  mockedCourses = vi
    .spyOn(testClientServices, "fetchStudentCoursesApi")
    .mockResolvedValue(COURSES_DATA);
  mockedPractice = vi.spyOn(testClientServices, "startWrongPracticeApi");
});

describe("StudentWrongQuestionsPage 视图与 URL 同步", () => {
  it("默认：待复习 tab + 按练习分组（组头=单元标题+计数）；紧凑行要素；请求只发全量形态", async () => {
    mockedWrong.mockResolvedValue(ALL_DATA);
    renderPage();

    await waitFor(() => expect(mockedWrong).toHaveBeenCalledWith({ includeResolved: true }));
    expect(await screen.findByRole("button", { name: "待复习 2 题" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "已攻克 1 题" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /有理数加法 · 待复习 1 题/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /有理数 · 待复习 1 题/ })).toBeInTheDocument();
    expect(await screen.findByText("错 2 · 对 0")).toBeInTheDocument();
    expect(screen.getByText("错 1 · 对 1")).toBeInTheDocument();
    expect(screen.getByText(/是正数。/)).toBeInTheDocument();
    expect(screen.getByText("2020年9月28日 10:00:00")).toBeInTheDocument();
    expect(screen.getByText("2020年9月29日 10:00:00")).toBeInTheDocument();
    expect(screen.queryByText(/年前|天前|小时前|分钟前/)).not.toBeInTheDocument();
    expect(screen.queryByText("我的最近答案：")).not.toBeInTheDocument();
  });

  it("紧凑行题干真渲染（#6972 第 1 条）：公式为 KaTeX 而非 LaTeX 原文、图片/表格降级为占位、[[答案]] 为空框且不显示答案、按钮内无块级/交互元素", async () => {
    mockedWrong.mockResolvedValue({
      questions: [
        makeQuestion({
          questionId: "q-rich",
          type: "fill",
          stemMd: [
            "如图，![三角形 ABC](blobs/tri.png)",
            "",
            "| 边 | 长 |",
            "| - | - |",
            "| a | 3 |",
            "",
            "解方程 $\\frac{1}{2}x+3=5$，得 $x=$ [[4]]。",
          ].join("\n"),
          answers: { kind: "fill", blanks: [["4"]] },
          answerText: "2",
        }),
      ],
    });
    renderPage();
    const row = await screen.findByRole("button", { name: /错 2 · 对 0/ });
    const stem = row.querySelector(".rich-markdown");
    if (!(stem instanceof HTMLElement)) {
      throw new Error("紧凑行缺少题干真渲染容器 .rich-markdown");
    }
    // 公式：KaTeX 输出（两处公式各一份）；公式子树外的正文不残留 \frac / $ 原文
    //（KaTeX 自带的 MathML <annotation> 携带 TeX 源码供读屏且视觉隐藏，不算残留）
    expect(stem.querySelectorAll(".katex")).toHaveLength(2);
    const prose = textOutsideMath(stem);
    expect(prose).not.toContain("\\frac");
    expect(prose).not.toContain("$");
    // 图片 / 表格：降级为占位，不残留 Markdown 记号（![…](…)、竖线）
    expect(stem.querySelector("img")).toBeNull();
    expect(stem.querySelector("table")).toBeNull();
    expect(prose).not.toContain("![");
    expect(prose).not.toContain("|");
    expect(stem).toHaveTextContent("[图]");
    expect(stem).toHaveTextContent("[表格]");
    // 填空：空框占位，答案原文不显示（与展开卡同一 blank 指令）
    expect(stem.querySelector('[data-testid="blank"]')).not.toBeNull();
    expect(prose).not.toContain("4");
    // 单行收敛：按钮内只允许短语内容，不得出现块级 / 交互元素
    expect(
      stem.querySelector(
        "p, div, h1, h2, h3, h4, h5, h6, ul, ol, li, pre, blockquote, a, input, hr",
      ),
    ).toBeNull();
    // 正文仍完整可读
    expect(stem).toHaveTextContent(/如图，/);
    expect(stem).toHaveTextContent(/解方程/);
  });

  it("点击紧凑行展开完整卡片：答案/详解折叠/轮次史（统计 + 每轮一行 + 绝对时间）；再点收起", async () => {
    mockedWrong.mockResolvedValue(ALL_DATA);
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /错 2 · 对 0/ }));
    expect(screen.getByText("首次做错")).toBeInTheDocument();
    expect(screen.getByText("我的最近答案：")).toBeInTheDocument();
    expect(screen.getByText("正确答案：")).toBeInTheDocument();
    expect(screen.getByText("已做错 2 次 · 做对 0 次")).toBeInTheDocument();
    expect(screen.getAllByText("第 1 轮")).toHaveLength(1);
    expect(screen.getAllByText("第 2 轮")).toHaveLength(1);
    expect(screen.getAllByText("做错").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(/周末加练/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole("link", { name: "查看第 1 轮作答：周末加练" })).toHaveAttribute(
      "href",
      `/s/attempts/${ATTEMPT_A}`,
    );
    expect(screen.getByRole("link", { name: "查看第 2 轮作答：周末加练" })).toHaveAttribute(
      "href",
      `/s/attempts/${ATTEMPT_B}`,
    );
    expect(screen.getAllByText("2020年9月20日 10:00:00")).toHaveLength(1);
    expect(screen.getAllByText("2020年9月28日 10:00:00")).toHaveLength(3);
    expect(screen.queryByText(/另有 \d+ 轮待老师批改/)).not.toBeInTheDocument();
    expect(screen.queryByText(/大于/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /查看详解/ }));
    expect(await screen.findByText(/大于/, {}, { timeout: 3000 })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /错 2 · 对 0/ }));
    expect(screen.queryByText("我的最近答案：")).not.toBeInTheDocument();
  });

  it("tab 切换写 URL（tab=conquered）且已攻克分区组头计数换口径", async () => {
    mockedWrong.mockResolvedValue(ALL_DATA);
    renderPage();
    await screen.findByRole("button", { name: "待复习 2 题" });

    fireEvent.click(screen.getByRole("button", { name: "已攻克 1 题" }));
    await waitFor(() =>
      expect(screen.getByTestId("location-probe")).toHaveTextContent("tab=conquered"),
    );
    expect(screen.getByRole("heading", { name: /有理数 · 已攻克 1 题/ })).toBeInTheDocument();
    expect(screen.getByText(/是负数。/)).toBeInTheDocument();
    expect(screen.queryByText(/是正数。/)).not.toBeInTheDocument();
    expect(screen.queryByText(/计算：/)).not.toBeInTheDocument();
  });

  it("分组维度切换写 URL：按时间出现时间桶组头、按考点出现考点组头", async () => {
    mockedWrong.mockResolvedValue(ALL_DATA);
    renderPage();
    await screen.findByRole("button", { name: "按练习" });

    fireEvent.click(screen.getByRole("button", { name: "按时间" }));
    await waitFor(() =>
      expect(screen.getByTestId("location-probe")).toHaveTextContent("group=time"),
    );
    expect(await screen.findByRole("heading", { name: /更早 · 待复习 2 题/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "按考点" }));
    await waitFor(() =>
      expect(screen.getByTestId("location-probe")).toHaveTextContent("group=knowledge"),
    );
    expect(
      await screen.findByRole("heading", { name: /有理数的概念 · 待复习 1 题/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /有理数加法 · 待复习 1 题/ })).toBeInTheDocument();
    expect(screen.getByText(/多考点的题按第一个考点归组/)).toBeInTheDocument();
  });

  it("攻克标准切换（严格 → 做对 1 次）：错-对 的题移进已攻克，写 localStorage", async () => {
    mockedWrong.mockResolvedValue(ALL_DATA);
    renderPage();
    await screen.findByRole("button", { name: "待复习 2 题" });

    expect(screen.getByText(/计算：/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "做对 1 次" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "待复习 1 题" })).toBeVisible());
    expect(screen.getByRole("button", { name: "已攻克 2 题" })).toBeInTheDocument();
    expect(localStorage.getItem("tutor.wrong-mastery-standard")).toBe("lenient");
    fireEvent.click(screen.getByRole("button", { name: "连续做对 2 次（默认）" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "待复习 2 题" })).toBeVisible());
    expect(localStorage.getItem("tutor.wrong-mastery-standard")).toBe("strict");
  });

  it("旧 URL 参数兼容：includeResolved=true 映射已攻克 tab；knowledge 直接生效", async () => {
    mockedWrong.mockResolvedValue(ALL_DATA);
    renderPage("/s/wrong?includeResolved=true&knowledge=有理数的概念");
    expect(await screen.findByRole("button", { name: "已攻克 1 题" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("heading", { name: /有理数 · 已攻克 1 题/ })).toBeInTheDocument();
  });
});

describe("StudentWrongQuestionsPage 三态", () => {
  it("加载中显示骨架", () => {
    mockedWrong.mockReturnValue(new Promise(() => undefined));
    renderPage();
    expect(screen.getByText("正在加载错题本…")).toBeInTheDocument();
  });

  it("空列表：还没有错题；有错题但当前分区空：按 tab 给解释文案", async () => {
    mockedWrong.mockResolvedValue({ questions: [] });
    renderPage();
    expect(await screen.findByText("还没有错题")).toBeInTheDocument();

    mockedWrong.mockResolvedValue({ questions: [makeQuestion()] });
    renderPage("/s/wrong?tab=conquered");
    expect(await screen.findByText("还没有攻克过的错题")).toBeInTheDocument();
    expect(
      screen.getByText(/按当前攻克标准（连续做对 2 次）还没有攻克的错题/),
    ).toBeInTheDocument();
  });

  it("加载失败显示错误与重试", async () => {
    mockedWrong.mockRejectedValue(new Error("连不上服务器"));
    renderPage();
    expect(await screen.findByText("错题本加载失败")).toBeInTheDocument();
    expect(screen.getByText("连不上服务器")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });
});

describe("StudentWrongQuestionsPage 课程筛选（2026-10）", () => {
  it("选课程后列表/tab 计数/重练全部只剩该课程的题并写 URL；改回全部课程恢复", async () => {
    mockedWrong.mockResolvedValue(COURSE_FILTER_DATA);
    renderPage();
    await screen.findByText("错 2 · 对 0");
    expect(screen.getByRole("button", { name: "待复习 3 题" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重练全部（3 题）" })).toBeEnabled();

    const select = screen.getByLabelText("课程");
    expect(select).toHaveTextContent("全部课程");
    fireEvent.pointerDown(select, { button: 0, ctrlKey: false });
    fireEvent.click(select);
    expect(await screen.findByRole("option", { name: "初一上" })).toBeInTheDocument();
    const courseBOption = screen.getByRole("option", { name: "初一下" });
    expect(courseBOption).toBeInTheDocument();

    fireEvent.click(courseBOption);
    await waitFor(() =>
      expect(screen.getByTestId("location-probe")).toHaveTextContent(`courseId=${COURSE_B}`),
    );
    expect(screen.getByRole("button", { name: "待复习 1 题" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "已攻克 0 题" })).toBeInTheDocument();
    expect(screen.getByText(/在数轴上位于原点左边/)).toBeInTheDocument();
    expect(screen.queryByText(/是正数。/)).not.toBeInTheDocument();
    expect(screen.queryByText("2020年9月30日 10:00:00")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重练全部（1 题）" })).toBeEnabled();

    await chooseSelectOption("课程", "全部课程");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "待复习 3 题" })).toBeInTheDocument(),
    );
    expect(screen.getByTestId("location-probe")).not.toHaveTextContent("courseId=");
  });

  it("深链 courseId 直接生效；课程列表外的 courseId 给占位选项且空态指向筛选", async () => {
    mockedWrong.mockResolvedValue(COURSE_FILTER_DATA);
    renderPage(`/s/wrong?courseId=${COURSE_B}`);
    expect(await screen.findByText(/在数轴上位于原点左边/)).toBeInTheDocument();
    expect(screen.getByLabelText("课程")).toHaveTextContent("初一下");
    expect(screen.queryByText(/是正数。/)).not.toBeInTheDocument();
    cleanup();

    const unknownId = "00000000-0000-4000-8000-000000000000";
    renderPage(`/s/wrong?courseId=${unknownId}`);
    const unknownTrigger = await screen.findByLabelText("课程");
    await waitFor(() => expect(unknownTrigger).toHaveTextContent("已不在我的课程"));
    fireEvent.pointerDown(unknownTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(unknownTrigger);
    expect(await screen.findByRole("option", { name: "已不在我的课程" })).toBeInTheDocument();
    expect(screen.getByText("这门课暂无待复习的错题")).toBeInTheDocument();
    expect(screen.getByText(/可以换一门课程试试/)).toBeInTheDocument();
  });

  it("课程接口失败/为空不阻塞列表：下拉只显示全部课程", async () => {
    mockedCourses.mockResolvedValue({ courses: [] });
    mockedWrong.mockResolvedValue(COURSE_FILTER_DATA);
    renderPage();
    await screen.findByRole("button", { name: "待复习 3 题" });
    const emptyCourseTrigger = screen.getByLabelText("课程");
    fireEvent.pointerDown(emptyCourseTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(emptyCourseTrigger);
    expect(await screen.findByRole("option", { name: "全部课程" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "初一上" })).not.toBeInTheDocument();
  });

  it("pendingCount>0 的题展开卡轮次史尾部显示「另有 N 轮待老师批改」", async () => {
    mockedWrong.mockResolvedValue({ questions: [makeQuestion({ pendingCount: 2 })] });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /错 2 · 对 0/ }));
    expect(screen.getByText("另有 2 轮待老师批改")).toBeInTheDocument();
  });
});

describe("wrong-questions-ui 纯函数", () => {
  const BASE_URL_STATE: WrongQuestionsUrlState = {
    tab: "pending",
    group: "unit",
    courseId: null,
    knowledge: [],
    days: null,
    wrongMin: null,
  };

  it.each([
    ["默认空串", "", {}],
    [
      "显式 tab+group+courseId",
      "tab=conquered&group=time&courseId=abc",
      { tab: "conquered", group: "time", courseId: "abc" },
    ],
    ["旧参数 includeResolved=true", "includeResolved=true", { tab: "conquered" }],
    ["未知枚举回默认", "tab=what&group=nope", {}],
    ["空 courseId 视作未选", "courseId=", {}],
    [
      "多选考点去空白去重与时间错次",
      "knowledge=数轴, 有理数加法,数轴&days=30&wrongMin=2",
      { knowledge: ["数轴", "有理数加法"], days: 30, wrongMin: 2 },
    ],
    ["自定义正整数档位", "days=45&wrongMin=5", { days: 45, wrongMin: 5 }],
    ["越界与非整数回默认", "days=0&wrongMin=abc&knowledge=,,", {}],
  ] as Array<[string, string, Partial<WrongQuestionsUrlState>]>)(
    "%s：parseWrongQuestionsUrl 解析查询参数",
    (_label, raw, patch) => {
      expect(parseWrongQuestionsUrl(new URLSearchParams(raw))).toEqual({
        ...BASE_URL_STATE,
        ...patch,
      });
    },
  );

  const FILTER_NOW = new Date("2026-10-27T04:00:00.000Z"); // 北京 10-27 12:00
  const FILTER_SAMPLE = [
    makeQuestion({ questionId: "q-recent", lastAt: "2026-10-26T20:00:00.000Z", wrongCount: 2 }),
    makeQuestion({
      questionId: "q-week",
      knowledge: ["数轴"],
      lastAt: "2026-10-19T02:00:00.000Z",
      wrongCount: 2,
    }),
    makeQuestion({
      questionId: "q-old",
      knowledge: ["有理数加法"],
      lastAt: "2026-09-01T02:00:00.000Z",
      wrongCount: 3,
    }),
  ];

  type FilterPatch = Pick<WrongQuestionsUrlState, "courseId" | "knowledge" | "days" | "wrongMin">;
  it.each([
    ["仅时间 7 天（含今天）", FILTER_SAMPLE, { courseId: null, knowledge: [], days: 7, wrongMin: null }, ["q-recent"]],
    ["仅错次 ≥3", FILTER_SAMPLE, { courseId: null, knowledge: [], days: null, wrongMin: 3 }, ["q-old"]],
    ["单考点 × 30 天", FILTER_SAMPLE, { courseId: null, knowledge: ["数轴"], days: 30, wrongMin: null }, ["q-week"]],
    [
      "多选考点 OR 语义",
      FILTER_SAMPLE,
      { courseId: null, knowledge: ["数轴", "有理数加法"], days: null, wrongMin: null },
      ["q-week", "q-old"],
    ],
    [
      "课程条件收窄至跨课程题",
      COURSE_FILTER_DATA.questions,
      { courseId: COURSE_B, knowledge: [], days: null, wrongMin: null },
      ["q-cross"],
    ],
  ] as Array<[string, WrongQuestionCard[], FilterPatch, string[]]>)(
    "%s：filterWrongQuestions 组合条件过滤",
    (_label, input, filter, expectedIds) => {
      expect(filterWrongQuestions(input, filter, FILTER_NOW).map((q) => q.questionId)).toEqual(
        expectedIds,
      );
    },
  );

  it("filterWrongQuestions 全空条件与 filterWrongQuestionsByCourse 课程命中口径", () => {
    expect(
      filterWrongQuestions(
        FILTER_SAMPLE,
        { courseId: null, knowledge: [], days: null, wrongMin: null },
        FILTER_NOW,
      ),
    ).toBe(FILTER_SAMPLE);

    const questions = COURSE_FILTER_DATA.questions;
    expect(filterWrongQuestionsByCourse(questions, null)).toBe(questions);
    expect(filterWrongQuestionsByCourse(questions, COURSE_A).map((q) => q.questionId)).toEqual([
      "q-judge-1",
      "q-cross",
    ]);
    expect(filterWrongQuestionsByCourse(questions, COURSE_B).map((q) => q.questionId)).toEqual([
      "q-cross",
    ]);
    expect(
      filterWrongQuestionsByCourse(questions, "00000000-0000-4000-8000-000000000000"),
    ).toEqual([]);
  });

  it("wrongKnowledgeOptions 与 groupWrongQuestions 排序及未归类分桶", () => {
    const q1 = makeQuestion({ knowledge: ["有理数的概念"] });
    const q2 = makeQuestion({ knowledge: ["有理数的概念", "数轴"] });
    const q3 = makeQuestion({ knowledge: ["数轴"] });
    expect(wrongKnowledgeOptions([q1, q2, q3])).toEqual([
      { name: "数轴", count: 2 },
      { name: "有理数的概念", count: 2 },
    ]);

    const now = new Date("2026-10-08T04:00:00.000Z"); // 北京 10-08 12:00（周四）
    const thisWeek = makeQuestion({ questionId: "q-week", lastAt: "2026-10-07T02:00:00.000Z" });
    const lastWeek = makeQuestion({ questionId: "q-lastweek", lastAt: "2026-09-30T02:00:00.000Z" });
    const earlier = makeQuestion({ questionId: "q-earlier", lastAt: "2026-08-01T02:00:00.000Z" });
    const orphans = makeQuestion({
      questionId: "q-orphan",
      originUnitId: null,
      originUnitTitle: null,
      lastAt: "2026-10-06T02:00:00.000Z",
    });
    const timeGroups = groupWrongQuestions([earlier, thisWeek, lastWeek, orphans], "time", now);
    expect(timeGroups.map((group) => group.title)).toEqual(["本周", "上周", "更早"]);
    expect(timeGroups[0]?.questions.map((q) => q.questionId)).toEqual(["q-week", "q-orphan"]);
    expect(groupWrongQuestions([orphans], "unit", now)[0]?.title).toBe("未归类");
  });
});

describe("StudentWrongQuestionsPage 重练入口（2026-10）", () => {
  const NEW_ATTEMPT_ID = PRACTICE_NEW_ATTEMPT_ID;

  it("按钮示数：页头「重练全部」= 当前 tab 题数；组头「重练本组」= 组内题数；空 tab 禁用", async () => {
    mockedWrong.mockResolvedValue({ questions: [makeQuestion()] });
    renderPage();
    expect(await screen.findByRole("button", { name: "重练全部（1 题）" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "重练本组（1 题）" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "已攻克 0 题" }));
    const emptyPractice = screen.getByRole("button", { name: /重练全部/ });
    expect(emptyPractice).toHaveTextContent("重练全部（0 题）");
    expect(emptyPractice).toBeDisabled();
  });

  it("点击「重练全部」→ 按列表序提交 questionIds → 成功后跳 /s/attempts/:id", async () => {
    mockedWrong.mockResolvedValue(ALL_DATA);
    mockedPractice.mockResolvedValue({ ...PRACTICE_SUMMARY, id: NEW_ATTEMPT_ID });
    renderPage();
    await screen.findByRole("button", { name: "重练全部（2 题）" });
    fireEvent.click(screen.getByRole("button", { name: "重练全部（2 题）" }));
    await waitFor(() => {
      expect(mockedPractice).toHaveBeenCalledWith(
        ["q-fill-2", "q-judge-1"],
        { workflowVersion: 1 },
        { kind: "all" },
        expect.any(String),
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId("location-probe")).toHaveTextContent(
        `/s/attempts/${NEW_ATTEMPT_ID}`,
      );
    });
  });

  it("M3-D1.5：偏好为 after_attempt 时，重练请求按点击时刻的偏好携带", async () => {
    const key = `ownclass:practice-pref:${JSON.stringify([location.origin, "student", "wrong-pref-user"])}`;
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 1,
        layout: "list",
        feedback: "after_attempt",
        keyboardShortcuts: true,
      }),
    );
    bindPracticePreferenceAccount(null);
    bindPracticePreferenceAccount("wrong-pref-user");
    expect(getPracticePreference().feedback).toBe("after_attempt");
    mockedWrong.mockResolvedValue(ALL_DATA);
    mockedPractice.mockResolvedValue({ ...PRACTICE_SUMMARY, id: NEW_ATTEMPT_ID });
    renderPage();
    await screen.findByRole("button", { name: "重练全部（2 题）" });
    fireEvent.click(screen.getByRole("button", { name: "重练全部（2 题）" }));
    await waitFor(() => {
      expect(mockedPractice).toHaveBeenCalledWith(
        ["q-fill-2", "q-judge-1"],
        { workflowVersion: 1, feedbackMode: "after_attempt" },
        { kind: "all" },
        expect.any(String),
      );
    });
    bindPracticePreferenceAccount(null);
  });

  it("点击「重练本组」只提交该组题目；组卷失败显示错误横幅，重试成功后照常跳转", async () => {
    mockedWrong.mockResolvedValue(ALL_DATA);
    mockedPractice
      .mockRejectedValueOnce(new Error("这些题目不在你的错题本里"))
      .mockResolvedValueOnce({ ...PRACTICE_SUMMARY, id: NEW_ATTEMPT_ID });
    renderPage();
    const groupButtons = await screen.findAllByRole("button", { name: "重练本组（1 题）" });
    expect(groupButtons).toHaveLength(2);
    fireEvent.click(groupButtons[0] as HTMLElement);
    await waitFor(() => {
      expect(mockedPractice).toHaveBeenCalledWith(
        ["q-fill-2"],
        { workflowVersion: 1 },
        { kind: "group", dimension: "unit", groupTitle: "有理数加法" },
        expect.any(String),
      );
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("重练组卷失败");
    expect(screen.getByTestId("location-probe")).toHaveTextContent("/s/wrong");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(screen.getByTestId("location-probe")).toHaveTextContent(
        `/s/attempts/${NEW_ATTEMPT_ID}`,
      );
    });
    expect(mockedPractice.mock.calls[1]).toEqual(mockedPractice.mock.calls[0]);
  });
});

describe("StudentWrongQuestionsPage 综合筛选（2026-10）", () => {
  function filterData(): WrongQuestionsData {
    const recent = makeQuestion({
      questionId: "q-recent",
      knowledge: ["有理数的概念"],
      lastAt: new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString(),
      rounds: [
        round(ATTEMPT_A, false, new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString()),
        round(ATTEMPT_B, false, new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString()),
      ],
      wrongCount: 2,
      correctCount: 0,
    });
    return {
      questions: [
        recent,
        makeQuestion({ questionId: "q-old-2", knowledge: ["有理数加法"], wrongCount: 2 }),
        makeQuestion({ questionId: "q-old-1", knowledge: ["数轴"], wrongCount: 1 }),
      ],
    };
  }

  it("考点筛选（输入 + 建议多选）：datalist 建议来自当前列表，回车添加后列表/计数收窄并写 URL，chips 可单清", async () => {
    mockedWrong.mockResolvedValue(filterData());
    renderPage();
    const knowledgeInput = await screen.findByLabelText("考点");
    const datalist = document.getElementById("wrong-knowledge-options");
    expect(datalist).not.toBeNull();
    await waitFor(() => expect(datalist?.children).toHaveLength(3));
    expect(datalist?.children[0]?.getAttribute("value")).toBe("数轴");

    fireEvent.change(knowledgeInput, { target: { value: "有理数的概念" } });
    fireEvent.keyDown(knowledgeInput, { key: "Enter" });
    expect(await screen.findByText("错 2 · 对 0")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "待复习 1 题" })).toBeTruthy();
    expect(screen.getByTestId("location-probe")).toHaveTextContent("knowledge=");
    expect(knowledgeInput).toHaveValue("");

    fireEvent.change(knowledgeInput, { target: { value: "数轴" } });
    fireEvent.keyDown(knowledgeInput, { key: "Enter" });
    expect(await screen.findByRole("button", { name: "待复习 2 题" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "清除考点「数轴」" }));
    expect(await screen.findByRole("button", { name: "待复习 1 题" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "重练全部（1 题）" })).toBeTruthy();
  });

  it("时间 + 错次组合：最近 30 天 × 错 ≥2 只剩近期题；URL 同步、chips 可单清；清除全部连课程一起清", async () => {
    mockedWrong.mockResolvedValue(filterData());
    renderPage(`/s/wrong?courseId=${COURSE_A}`);
    await screen.findByLabelText("考点");
    fireEvent.change(screen.getByLabelText("时间"), { target: { value: "30" } });
    expect(await screen.findByText("错 2 · 对 0")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "待复习 1 题" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("错次"), { target: { value: "2" } });
    expect(screen.getByRole("button", { name: "待复习 1 题" })).toBeTruthy();
    expect(screen.getByTestId("location-probe")).toHaveTextContent("days=30");
    expect(screen.getByTestId("location-probe")).toHaveTextContent("wrongMin=2");

    fireEvent.change(screen.getByLabelText("时间"), { target: { value: "45" } });
    expect(await screen.findByText("最近 45 天")).toBeTruthy();
    expect(screen.getByTestId("location-probe")).toHaveTextContent("days=45");

    expect(screen.getByRole("button", { name: "清除时间筛选" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "清除错次筛选" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清除时间筛选" }));
    expect(screen.getByRole("button", { name: "待复习 2 题" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "清除全部筛选" }));
    expect(screen.getByRole("button", { name: "待复习 3 题" })).toBeTruthy();
    expect(screen.getByTestId("location-probe")).not.toHaveTextContent("days=");
    expect(screen.getByTestId("location-probe")).not.toHaveTextContent("wrongMin=");
    expect(screen.getByTestId("location-probe")).not.toHaveTextContent("courseId=");
  });

  it("筛选后空态归因筛选并给「清除全部筛选」；深链参数直接生效", async () => {
    mockedWrong.mockResolvedValue(filterData());
    renderPage(`/s/wrong?courseId=${COURSE_A}&knowledge=%E6%95%B0%E8%BD%B4&days=30&wrongMin=2`);
    expect(await screen.findByText("当前筛选下没有错题")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "清除全部筛选" })[1] as HTMLElement);
    expect(await screen.findByRole("button", { name: "待复习 3 题" })).toBeInTheDocument();
    expect(screen.getByTestId("location-probe")).not.toHaveTextContent("courseId=");
  });
});

describe("StudentWrongQuestionsPage 选题重练（2026-10）", () => {
  const NEW_ATTEMPT_ID = PRACTICE_NEW_ATTEMPT_ID;

  function selectionData(): WrongQuestionsData {
    return {
      questions: [
        makeQuestion(),
        makeQuestion({ questionId: "q-judge-2", stemMd: "$-2$ 是正数。[[错误]]" }),
        makeQuestion({
          questionId: "q-cross-unit",
          knowledge: ["数轴"],
          originUnitId: "unit-数轴",
          originUnitTitle: "数轴",
          lastAt: "2020-09-25T02:00:00.000Z",
        }),
      ],
    };
  }

  it("进退选题模式（取消/Esc 清空）、组头全选/反选、跨分区保留计数并按列表序提交跳转", async () => {
    mockedWrong.mockResolvedValue(selectionData());
    mockedPractice.mockResolvedValue(PRACTICE_SUMMARY);
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "选题重练" }));
    const cb1 = screen.getByRole("checkbox", { name: /q-judge-1/ });
    expect(cb1).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByRole("button", { name: /重练全部/ })).not.toBeInTheDocument();
    expect(screen.getByText("已选 0 题")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重练已选（0 题）" })).toBeDisabled();

    fireEvent.click(cb1);
    expect(screen.getByText("已选 1 题")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消选题" }));
    expect(await screen.findByRole("button", { name: "重练全部（3 题）" })).toBeEnabled();
    expect(screen.queryByRole("checkbox", { name: /q-judge-1/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/已选 \d+ 题/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "选题重练" }));
    expect(screen.getByRole("button", { name: "重练已选（0 题）" })).toBeDisabled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("button", { name: "重练全部（3 题）" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "选题重练" }));
    fireEvent.click(screen.getByRole("button", { name: "全选本组（2 题）" }));
    expect(screen.getByText("已选 2 题")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: /q-judge-1/ })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: "取消全选（2 题）" }));
    expect(screen.getByRole("button", { name: "重练已选（0 题）" })).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: /q-judge-1/ }));
    fireEvent.click(screen.getByRole("button", { name: "已攻克 0 题" }));
    expect(screen.getByText("已选 1 题")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重练已选（1 题）" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "待复习 3 题" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /q-judge-2/ }));
    expect(screen.getByRole("button", { name: "重练已选（2 题）" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "重练已选（2 题）" }));
    await waitFor(() => {
      expect(mockedPractice).toHaveBeenCalledWith(
        ["q-judge-1", "q-judge-2"],
        { workflowVersion: 1 },
        { kind: "selection", questionCount: 2 },
        expect.any(String),
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId("location-probe")).toHaveTextContent(
        `/s/attempts/${NEW_ATTEMPT_ID}`,
      );
    });
  });

  it("跨 tab 选题提交顺序（评审修复）：当前 tab 列表序在前，另一 tab 的已选题垫后", async () => {
    // 已攻克题排数组最前（错→对→对，严格标准下攻克）
    const conquered = makeQuestion({
      questionId: "q-conquered",
      rounds: [
        round(ATTEMPT_A, false, "2020-09-10T02:00:00.000Z"),
        round(ATTEMPT_B, true, "2020-09-18T02:00:00.000Z"),
        round(ATTEMPT_C, true, "2020-09-25T02:00:00.000Z"),
      ],
      wrongCount: 1,
      correctCount: 2,
      lastAt: "2020-09-25T02:00:00.000Z",
    });
    mockedWrong.mockResolvedValue({
      questions: [conquered, ...selectionData().questions],
    });
    mockedPractice.mockResolvedValue(PRACTICE_SUMMARY);
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "选题重练" }));
    // 待复习选 q-judge-1 → 切已攻克选 q-conquered（数组序在前）→ 回待复习
    fireEvent.click(screen.getByRole("checkbox", { name: /q-judge-1/ }));
    fireEvent.click(screen.getByRole("button", { name: "已攻克 1 题" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /q-conquered/ }));
    fireEvent.click(screen.getByRole("button", { name: "待复习 3 题" }));
    expect(screen.getByText("已选 2 题")).toBeTruthy();
    expect(screen.getByText(/另有 1 题不在当前列表/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重练已选（2 题）" }));
    await waitFor(() => {
      // 当前 tab（待复习）列表序在前：q-judge-1 先于另一 tab 的 q-conquered
      // ——修复前按两 tab 合集数组序提交 [q-conquered, q-judge-1]
      expect(mockedPractice).toHaveBeenCalledWith(
        ["q-judge-1", "q-conquered"],
        { workflowVersion: 1 },
        { kind: "selection", questionCount: 2 },
        expect.any(String),
      );
    });
  });

  it("重练失败后刷新错题本致已选题退出聚合（评审修复）：计数按有效选择归零并禁用，不再静默死端", async () => {
    const data = selectionData();
    mockedWrong.mockResolvedValueOnce(data);
    // 首次组卷网络失败 → 错误横幅提供「刷新错题本」手动 refetch（真实触发路径）
    mockedPractice.mockRejectedValueOnce(new Error("网络异常"));
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "选题重练" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /q-judge-1/ }));
    expect(screen.getByText("已选 1 题")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重练已选（1 题）" }));
    expect(await screen.findByText("重练组卷失败")).toBeTruthy();
    // 刷新后 q-judge-1 已不在聚合（如公布 gate 变化）：勾选集合保留但有效选择为 0
    mockedWrong.mockResolvedValue({
      questions: data.questions.filter((question) => question.questionId !== "q-judge-1"),
    });
    fireEvent.click(screen.getByRole("button", { name: "刷新错题本" }));
    expect(await screen.findByText("已选 0 题")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重练已选（0 题）" })).toBeDisabled();
  });
});
