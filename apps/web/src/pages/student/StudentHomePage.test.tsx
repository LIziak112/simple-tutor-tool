import type {
  StudentAssignmentListData,
  StudentCourseListData,
  WrongQuestionCard,
  WrongQuestionsData,
} from "@tutor/contract";
import { beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { resetPinStoreCacheForTests, togglePinnedId } from "@/features/courses/course-pin-store";
import { testClientServices } from "@/test/portal-fixture";
import { screen, within } from "@/test/render-with-portal";
import { renderWithStudentRoutes } from "@/test/student-routes";
import StudentHomePage from "./StudentHomePage";

/**
 * 学生首页组件测试（单轴叙事流改版）：首项焦点卡（focal）+ 次项极细分割线行（row）+
 * 我的课程 15px SVG 环形进度圈 +「按讲义浏览」二级入口 + 错题本单行复盘条
 * （待复习/已攻克计数 + 去复习入口）；作业/课程/错题本空态、错误态；
 * 首页不再有「我的记录」入口（导航独占）。
 */

let mockedMe: MockInstance<typeof testClientServices.fetchStudentMe>;
let mockedAssignments: MockInstance<
  typeof testClientServices.fetchStudentAssignmentsApi
>;
let mockedCourses: MockInstance<
  typeof testClientServices.fetchStudentCoursesApi
>;
let mockedWrong: MockInstance<
  typeof testClientServices.fetchStudentWrongQuestionsApi
>;

const ASSIGNMENTS: StudentAssignmentListData = {
  assignments: [
    {
      id: "44444444-4444-4444-8444-444444444444",
      title: "周末加练",
      units: [
        { id: "unit-一元一次方程", title: "一元一次方程" },
        { id: "unit-绝对值", title: "绝对值" },
      ],
      unitCount: 2,
      questionCount: 5,
      dueAt: "2026-10-01T12:00:00.000Z",
      createdAt: "2026-09-26T08:00:00.000Z",
      status: "not_started",
    },
    {
      id: "55555555-5555-4555-8555-555555555555",
      title: "课前预习",
      units: [{ id: "unit-有理数", title: "有理数" }],
      unitCount: 1,
      questionCount: 3,
      dueAt: null,
      createdAt: "2026-09-25T08:00:00.000Z",
      status: "not_started",
    },
  ],
};

const COURSES: StudentCourseListData = {
  courses: [
    {
      id: "12121212-1212-4121-8121-121212121212",
      name: "初一上",
      description: "有理数与数轴",
      visibleLectureCount: 3,
      visibleUnitCount: 5,
      completedUnitCount: 0,
    },
    {
      id: "23232323-2323-4232-8232-232323232323",
      name: "计算专项",
      description: null,
      visibleLectureCount: 0,
      visibleUnitCount: 0,
      completedUnitCount: 0,
    },
  ],
};

/** 错题本全量形态（includeResolved=true）：1 道仍错（错）+ 1 道错-对-对（严格标准下已攻克） */
const WRONG_DATA: WrongQuestionsData = {
  questions: [
    {
      sourceType: "course",
      courseId: "12121212-1212-4121-8121-121212121212",
      courseName: "初一上",
      assignmentId: null,
      assignmentTitle: null,
      unitId: "unit-有理数",
      unitTitle: "有理数",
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
      firstAt: "2026-09-20T02:00:00.000Z",
      lastAt: "2026-09-28T02:00:00.000Z",
      rounds: [
        {
          attemptId: "66666666-6666-4666-8666-666666666666",
          sourceType: "course",
          correct: false,
          answered: true,
          studentFlag: null,
          submittedAt: "2026-09-20T02:00:00.000Z",
          sourceTitle: "有理数 · 第 1 次",
          courseId: "12121212-1212-4121-8121-121212121212",
          courseName: "初一上",
        },
      ],
      wrongCount: 1,
      correctCount: 0,
      pendingCount: 0,
      originUnitId: "unit-有理数",
      originUnitTitle: "有理数",
    },
    {
      sourceType: "course",
      courseId: "12121212-1212-4121-8121-121212121212",
      courseName: "初一上",
      assignmentId: null,
      assignmentTitle: null,
      unitId: "unit-有理数",
      unitTitle: "有理数",
      attemptNo: 2,
      questionId: "q-fill-2",
      type: "fill",
      difficulty: 2,
      knowledge: ["有理数加法"],
      stemMd: "计算：$(-2)+5=$（　）。",
      answers: { kind: "fill", blanks: [["3"]] },
      solutionMd: "$(-2)+5=3$。",
      answerText: "3",
      firstCorrect: false,
      resolved: true,
      firstAt: "2026-09-21T02:00:00.000Z",
      lastAt: "2026-09-29T02:00:00.000Z",
      rounds: [
        {
          attemptId: "77777777-7777-4777-8777-777777777777",
          sourceType: "course",
          correct: false,
          answered: true,
          studentFlag: null,
          submittedAt: "2026-09-21T02:00:00.000Z",
          sourceTitle: "有理数 · 第 1 次",
          courseId: "12121212-1212-4121-8121-121212121212",
          courseName: "初一上",
        },
        {
          attemptId: "88888888-8888-4888-8888-888888888888",
          sourceType: "course",
          correct: true,
          answered: true,
          studentFlag: null,
          submittedAt: "2026-09-28T02:00:00.000Z",
          sourceTitle: "有理数 · 第 2 次",
          courseId: "12121212-1212-4121-8121-121212121212",
          courseName: "初一上",
        },
        {
          attemptId: "99999999-9999-4999-8999-999999999999",
          sourceType: "course",
          correct: true,
          answered: true,
          studentFlag: null,
          submittedAt: "2026-09-29T02:00:00.000Z",
          sourceTitle: "有理数 · 第 3 次",
          courseId: "12121212-1212-4121-8121-121212121212",
          courseName: "初一上",
        },
      ],
      wrongCount: 1,
      correctCount: 2,
      pendingCount: 0,
      originUnitId: "unit-有理数",
      originUnitTitle: "有理数",
    },
  ],
};

function renderPage() {
  return renderWithStudentRoutes({
    initialPath: "/s/home",
    routePath: "/s/home",
    element: <StudentHomePage />,
  });
}

beforeEach(() => {
  localStorage.clear();
  mockedMe = vi.spyOn(testClientServices, "fetchStudentMe").mockResolvedValue({
    id: "11111111-1111-4111-8111-111111111111",
    displayName: "班级同学",
    loginName: "class",
    accountKind: "class",
    passwordEnabled: true,
    linkEnabled: true,
  });
  mockedAssignments = vi.spyOn(testClientServices, "fetchStudentAssignmentsApi");
  mockedCourses = vi.spyOn(testClientServices, "fetchStudentCoursesApi");
  mockedWrong = vi
    .spyOn(testClientServices, "fetchStudentWrongQuestionsApi")
    .mockResolvedValue({ questions: [] });
});

describe("StudentHomePage", () => {
  it("班级学生可以从首页进入只读报告列表", async () => {
    mockedAssignments.mockResolvedValue({ assignments: [] });
    mockedCourses.mockResolvedValue({ courses: [] });
    renderPage();
    expect(
      await screen.findByRole("link", { name: /AI 报告/ }),
    ).toHaveAttribute("href", "/s/reports");
  });

  it("个人账号不出现教师报告入口", async () => {
    mockedMe.mockResolvedValue({
      id: "11111111-1111-4111-8111-111111111111",
      displayName: "个人同学",
      loginName: "personal",
      accountKind: "personal",
      passwordEnabled: false,
      linkEnabled: false,
    });
    mockedAssignments.mockResolvedValue({ assignments: [] });
    mockedCourses.mockResolvedValue({ courses: [] });
    renderPage();
    expect(await screen.findByText(/个人同学/)).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: /AI 报告/ }),
    ).not.toBeInTheDocument();
  });

  it("大量作业时只显示最新两份待办，已交卷从首页移出", async () => {
    const base = ASSIGNMENTS.assignments[0];
    if (!base) throw new Error("缺少夹具");
    mockedAssignments.mockResolvedValue({
      assignments: [
        ...Array.from({ length: 15 }, (_, index) => ({
          ...base,
          id: `assignment-${index}`,
          title: `待办${index}`,
          createdAt: new Date(Date.UTC(2026, 9, index + 1)).toISOString(),
        })),
        { ...base, id: "done", title: "已交作业", status: "submitted" },
      ],
    });
    mockedCourses.mockResolvedValue(COURSES);
    renderPage();
    expect(await screen.findByText("待办14")).toBeInTheDocument();
    expect(screen.getByText("待办13")).toBeInTheDocument();
    expect(screen.queryByText("待办12")).toBeNull();
    expect(screen.queryByText("已交作业")).toBeNull();
    expect(screen.getAllByRole("link", { name: "开始练习" })).toHaveLength(2);
    expect(screen.getByRole("link", { name: "查看全部" })).toHaveAttribute(
      "href",
      "/s/assignments",
    );
    expect(screen.getByText(/15 份作业待完成/)).toBeInTheDocument();
  });

  it("渲染作业卡片：标题、单元、题数、截止北京时间、不限截止、状态徽章", async () => {
    mockedAssignments.mockResolvedValue(ASSIGNMENTS);
    mockedCourses.mockResolvedValue(COURSES);
    renderPage();

    expect(await screen.findByText("周末加练")).toBeInTheDocument();
    expect(
      screen.getByText("2 个单元（一元一次方程、绝对值）"),
    ).toBeInTheDocument();
    expect(screen.getByText("单元：有理数")).toBeInTheDocument();
    expect(screen.getByText("共 5 题")).toBeInTheDocument();
    expect(screen.getByText("10月1日 20:00 截止")).toBeInTheDocument();
    expect(screen.getAllByText("未开始").length).toBe(2);
    expect(screen.getByText("课前预习")).toBeInTheDocument();
    expect(screen.getByText("不限截止")).toBeInTheDocument();
  });

  it("单轴叙事流：首项待办为唯一 focal 柔和焦点卡，后续待办为去盒子化 row 分割线行", async () => {
    mockedAssignments.mockResolvedValue(ASSIGNMENTS);
    mockedCourses.mockResolvedValue(COURSES);
    const { container } = renderPage();

    await screen.findByText("周末加练");
    const cards = container.querySelectorAll(
      '[data-slot="student-assignment-card"]',
    );
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAttribute("data-variant", "focal");
    expect(cards[0]).toHaveTextContent("周末加练");
    expect(cards[1]).toHaveAttribute("data-variant", "row");
    expect(cards[1]).toHaveTextContent("课前预习");
    expect(container.querySelector("aside")).toBeNull();
  });

  it("全部交卷时显示待办空态，结果可通过查看全部访问", async () => {
    mockedAssignments.mockResolvedValue({
      assignments: ASSIGNMENTS.assignments.map((item) => ({
        ...item,
        status: "graded" as const,
      })),
    });
    mockedCourses.mockResolvedValue(COURSES);
    renderPage();
    expect(await screen.findByText("现在没有待完成的作业")).toBeInTheDocument();
    expect(
      screen.getByText("已完成的作业可以在“我的作业”中查看。"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "查看结果" })).toBeNull();
    expect(screen.getByRole("link", { name: "查看全部" })).toHaveAttribute(
      "href",
      "/s/assignments",
    );
  });

  it("首页待办入口进入答题页，已交作业移入完整列表", async () => {
    const first = ASSIGNMENTS.assignments[0];
    const second = ASSIGNMENTS.assignments[1];
    if (first === undefined || second === undefined) {
      throw new Error("测试夹具缺少作业数据");
    }
    mockedAssignments.mockResolvedValue({
      assignments: [
        first,
        { ...second, status: "in_progress" as const },
        {
          ...second,
          id: "88888888-8888-4888-8888-888888888888",
          title: "已交的作业",
          status: "submitted" as const,
        },
      ],
    });
    mockedCourses.mockResolvedValue(COURSES);
    renderPage();

    const start = await screen.findByRole("link", { name: "开始练习" });
    expect(start).toHaveAttribute("href", `/s/assignments/${first.id}`);
    expect(screen.getByRole("link", { name: "继续作答" })).toHaveAttribute(
      "href",
      `/s/assignments/${second.id}`,
    );
    expect(screen.queryByRole("link", { name: "查看结果" })).toBeNull();
    expect(screen.queryByText("已交的作业")).toBeNull();
  });

  it("渲染我的课程卡片：名称/简介/可见计数/进度条（T2A.6 前恒 0）与课程页链接", async () => {
    mockedAssignments.mockResolvedValue({ assignments: [] });
    mockedCourses.mockResolvedValue(COURSES);
    renderPage();

    const courseLink = await screen.findByRole("link", {
      name: "打开课程 初一上",
    });
    expect(courseLink).toHaveAttribute(
      "href",
      "/s/courses/12121212-1212-4121-8121-121212121212",
    );
    expect(screen.getByText("有理数与数轴")).toBeInTheDocument();
    expect(screen.getByText("3 篇讲义 · 5 个练习")).toBeInTheDocument();
    expect(screen.getByText("0/5")).toBeInTheDocument();
    expect(screen.getByText("练习即将开放")).toBeInTheDocument();
    expect(screen.queryByText("0/0")).not.toBeInTheDocument();
  });

  it("课程卡片渲染 15px SVG 环形进度圈（含进度弧计算）且无练习课程不渲染环形进度", async () => {
    const firstCourse = COURSES.courses[0];
    const secondCourse = COURSES.courses[1];
    if (!firstCourse || !secondCourse) throw new Error("缺少课程夹具");

    mockedAssignments.mockResolvedValue({ assignments: [] });
    mockedCourses.mockResolvedValue({
      courses: [
        { ...firstCourse, completedUnitCount: 2, visibleUnitCount: 5 },
        secondCourse,
      ],
    });
    renderPage();

    const ring = await screen.findByRole("progressbar", {
      name: "初一上 的练习进度",
    });
    expect(ring.tagName.toLowerCase()).toBe("svg");
    expect(ring).toHaveAttribute("width", "15");
    expect(ring).toHaveAttribute("height", "15");
    expect(ring).toHaveAttribute("aria-valuenow", "40");
    expect(ring).toHaveAttribute("aria-valuemin", "0");
    expect(ring).toHaveAttribute("aria-valuemax", "100");
    expect(ring.querySelectorAll("circle")).toHaveLength(2);
    expect(screen.getByText("2/5")).toBeInTheDocument();
    expect(
      screen.queryByRole("progressbar", { name: "计算专项 的练习进度" }),
    ).toBeNull();
  });

  it("「按讲义浏览」二级入口指向讲义列表（顶栏导航已无讲义项）", async () => {
    mockedAssignments.mockResolvedValue({ assignments: [] });
    mockedCourses.mockResolvedValue(COURSES);
    renderPage();

    const lecturesLink = await screen.findByRole("link", {
      name: /按讲义浏览/,
    });
    expect(lecturesLink).toHaveAttribute("href", "/s/lectures");
  });

  it("作业空态：解释性文案（下一步去课程看讲义）", async () => {
    mockedAssignments.mockResolvedValue({ assignments: [] });
    mockedCourses.mockResolvedValue(COURSES);
    renderPage();

    expect(await screen.findByText("现在没有待完成的作业")).toBeInTheDocument();
  });

  it("课程空态：还没有加入课程（引导文案）", async () => {
    mockedAssignments.mockResolvedValue({ assignments: [] });
    mockedCourses.mockResolvedValue({ courses: [] });
    renderPage();

    expect(await screen.findByText("还没有加入课程")).toBeInTheDocument();
  });

  it("作业加载失败显示错误态与重试按钮", async () => {
    mockedAssignments.mockRejectedValue(new Error("服务器响应异常"));
    mockedCourses.mockResolvedValue(COURSES);
    renderPage();

    expect(await screen.findByText("作业加载失败")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });

  it("课程加载失败显示错误态与重试按钮（两个分区互不影响）", async () => {
    mockedAssignments.mockResolvedValue(ASSIGNMENTS);
    mockedCourses.mockRejectedValue(new Error("服务器响应异常"));
    renderPage();

    expect(await screen.findByText("课程加载失败")).toBeInTheDocument();
    expect(await screen.findByText("周末加练")).toBeInTheDocument();
  });

  it("首页不再有「我的记录」入口（顶栏导航独占，去重复）", async () => {
    mockedAssignments.mockResolvedValue(ASSIGNMENTS);
    mockedCourses.mockResolvedValue(COURSES);
    renderPage();

    await screen.findByText("周末加练");
    expect(
      screen.queryByRole("link", { name: /我的记录/ }),
    ).not.toBeInTheDocument();
  });

  it("错题本概览卡：待复习/已攻克计数 + 去复习入口指向 /s/wrong", async () => {
    mockedAssignments.mockResolvedValue(ASSIGNMENTS);
    mockedCourses.mockResolvedValue(COURSES);
    mockedWrong.mockResolvedValue(WRONG_DATA);
    renderPage();

    expect(
      await screen.findByText("待复习 1 题 · 已攻克 1 题"),
    ).toBeInTheDocument();
    const reviewLink = screen.getByRole("link", { name: "去复习" });
    expect(reviewLink).toHaveAttribute("href", "/s/wrong");
  });

  it("概览卡计数随攻克标准：错→对 的题严格算待复习、宽松算已攻克（与 /s/wrong 同口径）", async () => {
    mockedAssignments.mockResolvedValue(ASSIGNMENTS);
    mockedCourses.mockResolvedValue(COURSES);
    const base = WRONG_DATA.questions[0];
    if (base === undefined) throw new Error("夹具缺少错题数据");
    const onceRight: WrongQuestionCard = {
      ...base,
      rounds: [
        ...base.rounds,
        {
          attemptId: "99999999-9999-4999-8999-999999999999",
          sourceType: "course",
          correct: true,
          answered: true,
          studentFlag: null,
          submittedAt: "2026-09-29T02:00:00.000Z",
          sourceTitle: "有理数 · 第 2 次",
          courseId: "12121212-1212-4121-8121-121212121212",
          courseName: "初一上",
        },
      ],
      correctCount: 1,
    };
    mockedWrong.mockResolvedValue({ questions: [onceRight] });
    renderPage();
    expect(
      await screen.findByText("待复习 1 题 · 已攻克 0 题"),
    ).toBeInTheDocument();

    localStorage.setItem("tutor.wrong-mastery-standard", "lenient");
    renderPage();
    expect(
      await screen.findByText("待复习 0 题 · 已攻克 1 题"),
    ).toBeInTheDocument();
  });

  it("错题本空态：还没有错题的解释文案 + 查看错题本次级入口", async () => {
    mockedAssignments.mockResolvedValue(ASSIGNMENTS);
    mockedCourses.mockResolvedValue(COURSES);
    renderPage();

    expect(await screen.findByText("还没有错题")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看错题本" })).toHaveAttribute(
      "href",
      "/s/wrong",
    );
  });

  it("错题本加载失败显示错误态与重试按钮（不影响作业与课程分区）", async () => {
    mockedAssignments.mockResolvedValue(ASSIGNMENTS);
    mockedCourses.mockResolvedValue(COURSES);
    mockedWrong.mockRejectedValue(new Error("服务器响应异常"));
    renderPage();

    expect(await screen.findByText("错题本加载失败")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(await screen.findByText("周末加练")).toBeInTheDocument();
  });
});

it("个人学习首页不展示或请求作业，空课程给本人建课指引", async () => {
  mockedMe.mockResolvedValue({
    id: "11111111-1111-4111-8111-111111111111",
    displayName: "个人同学",
    loginName: "personal",
    accountKind: "personal",
    passwordEnabled: false,
    linkEnabled: false,
  });
  mockedAssignments.mockResolvedValue(ASSIGNMENTS);
  mockedCourses.mockResolvedValue({ courses: [] });
  renderPage();
  await screen.findByText(/个人同学/);
  expect(screen.queryByText("我的作业")).not.toBeInTheDocument();
  expect(mockedAssignments).not.toHaveBeenCalled();
  expect(screen.queryByText(/作业都完成/)).not.toBeInTheDocument();
  expect(await screen.findByText(/管理视角.*创建课程/)).toBeInTheDocument();
});

it("多门课程时首页常学架严格封顶 3 张并按星标顺序置顶，顶部渲染查看全部入口", async () => {
  resetPinStoreCacheForTests();
  window.localStorage.clear();
  const sixCourses: StudentCourseListData = {
    courses: [
      { id: "c1111111-1111-4111-8111-111111111111", name: "高三数学", description: null, visibleLectureCount: 2, visibleUnitCount: 4, completedUnitCount: 2 },
      { id: "c2222222-2222-4222-8222-222222222222", name: "高三物理", description: null, visibleLectureCount: 2, visibleUnitCount: 4, completedUnitCount: 1 },
      { id: "c3333333-3333-4333-8333-333333333333", name: "有机化学", description: null, visibleLectureCount: 2, visibleUnitCount: 4, completedUnitCount: 0 },
      { id: "c4444444-4444-4444-8444-444444444444", name: "高考英语", description: null, visibleLectureCount: 2, visibleUnitCount: 4, completedUnitCount: 3 },
      { id: "c5555555-5555-4555-8555-555555555555", name: "生物遗传", description: null, visibleLectureCount: 2, visibleUnitCount: 4, completedUnitCount: 4 },
      { id: "c6666666-6666-4666-8666-666666666666", name: "近代历史", description: null, visibleLectureCount: 2, visibleUnitCount: 4, completedUnitCount: 1 },
    ],
  };
  togglePinnedId("student:11111111-1111-4111-8111-111111111111", "c5555555-5555-4555-8555-555555555555");
  mockedAssignments.mockResolvedValue(ASSIGNMENTS);
  mockedCourses.mockResolvedValue(sixCourses);
  renderPage();

  const shelf = await screen.findByTestId("student-home-course-shelf");
  const items = within(shelf).getAllByRole("listitem");
  expect(items).toHaveLength(3);
  expect(items[0]).toHaveTextContent("生物遗传");
  expect(items[0]).toHaveTextContent("常学");
  expect(screen.getByRole("link", { name: /查看全部 6 门/ })).toHaveAttribute("href", "/s/courses");
});
