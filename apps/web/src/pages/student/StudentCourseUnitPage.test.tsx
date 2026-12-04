import type { StudentUnitLandingData } from "@tutor/contract";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { consumeAttemptStartLayoutIntent } from "@/features/practice-prefs/attempt-start-intent";
import {
  bindPracticePreferenceAccount,
  savePracticePreference,
} from "@/features/practice-prefs/practice-preference-store";
import { fetchStudentUnitLandingApi, startCourseAttemptApi } from "@/lib/api";
import { act, fireEvent, screen, waitFor } from "@/test/render-with-portal";
import { renderWithStudentRoutes } from "@/test/student-routes";
import StudentCourseUnitPage from "./StudentCourseUnitPage";

/**
 * 单元落地页组件测试（T2A.6，D10）：题数/题型分布/历次记录/得分汇总渲染、
 * 入口三态（开始练习 / 继续作答 / 再做一次确认）、越权 403/404 友好引导。
 * API 层 mock（后端行为由 student-course-attempts.test.ts 覆盖）。
 */

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchStudentUnitLandingApi: vi.fn(),
    startCourseAttemptApi: vi.fn(),
  };
});

const mockedLanding = vi.mocked(fetchStudentUnitLandingApi);
const mockedStart = vi.mocked(startCourseAttemptApi);

const COURSE_ID = "12121212-1212-4121-8121-121212121212";
const UNIT_ID = "有理数小练";
const ATTEMPT_ID = "55555555-5555-4555-8555-555555555555";

/** 从未做过 */
const NEVER_DONE: StudentUnitLandingData = {
  courseId: COURSE_ID,
  courseName: "初一上",
  unitId: UNIT_ID,
  title: "有理数小练",
  topic: "正数与负数",
  questionCount: 4,
  typeDistribution: { judge: 2, fill: 2 },
  practiceRecommendation: null,
  attempts: [],
  summary: null,
};

/** 已交卷一次（可再做一次） */
const SUBMITTED_ONCE: StudentUnitLandingData = {
  ...NEVER_DONE,
  attempts: [
    {
      attemptId: ATTEMPT_ID,
      attemptNo: 1,
      status: "submitted",
      score: 75,
      resultCounts: {
        correctCount: 3,
        totalCount: 4,
        pendingCount: 0,
        pendingSelfReviewCount: 0,
      },
      startedAt: "2026-09-27T02:00:00.000Z",
      submittedAt: "2026-09-27T02:30:00.000Z",
    },
  ],
  summary: {
    count: 1,
    submittedCount: 1,
    hasDraft: false,
    firstScore: 75,
    firstResultCounts: {
      correctCount: 3,
      totalCount: 4,
      pendingCount: 0,
      pendingSelfReviewCount: 0,
    },
    latestScore: 75,
    latestResultCounts: {
      correctCount: 3,
      totalCount: 4,
      pendingCount: 0,
      pendingSelfReviewCount: 0,
    },
    bestScore: 75,
    bestResultCounts: {
      correctCount: 3,
      totalCount: 4,
      pendingCount: 0,
      pendingSelfReviewCount: 0,
    },
    pendingCount: 1,
  },
};

function renderPage(landing?: StudentUnitLandingData) {
  if (landing !== undefined) mockedLanding.mockResolvedValue(landing);
  return renderWithStudentRoutes({
    initialPath: `/s/courses/${COURSE_ID}/units/${UNIT_ID}`,
    routePath: "/s/courses/:id/units/:unitId",
    element: <StudentCourseUnitPage />,
  });
}

beforeEach(() => {
  localStorage.clear();
  bindPracticePreferenceAccount(null);
  bindPracticePreferenceAccount("m5d3-unit");
  // M5-D3 开始页 transient 预选为模块级一次性变量，测试间显式清防串扰
  consumeAttemptStartLayoutIntent();
  mockedLanding.mockReset();
  mockedStart.mockReset();
  mockedStart.mockResolvedValue({
    id: ATTEMPT_ID,
    sourceType: "course",
    assignmentId: null,
    lectureId: null,
    courseId: COURSE_ID,
    unitId: UNIT_ID,
    attemptNo: 1,
    status: "draft",
    startedAt: "2026-09-27T02:00:00.000Z",
    submittedAt: null,
    scoreAuto: null,
  });
});

describe("StudentCourseUnitPage", () => {
  it("自定义时长无效时禁用开始，修正后使用当前值", async () => {
    renderPage(NEVER_DONE);
    fireEvent.click(await screen.findByRole("switch", { name: "限时测试" }));
    const custom = screen.getByRole("spinbutton", {
      name: "自定义时长（分钟）",
    });
    const start = screen.getByRole("button", { name: /开始练习/ });
    for (const value of ["601", "1.5", ""]) {
      fireEvent.change(custom, { target: { value } });
      expect(start).toBeDisabled();
    }
    expect(mockedStart).not.toHaveBeenCalled();
    fireEvent.change(custom, { target: { value: "600" } });
    fireEvent.click(start);
    await waitFor(() =>
      expect(mockedStart).toHaveBeenCalledWith(
        COURSE_ID,
        UNIT_ID,
        expect.objectContaining({ timeLimitMinutes: 600 }),
      ),
    );
  });

  it("模态请求中 Esc 不关闭，失败后可原地重试", async () => {
    let fail: (error: Error) => void = () => {
      throw new Error("请求未开始");
    };
    vi.mocked(mockedStart).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    renderPage(SUBMITTED_ONCE);
    fireEvent.click(
      (
        await screen.findAllByRole("button", { name: "再做一次" })
      )[0] as HTMLElement,
    );

    fireEvent.click(screen.getByRole("button", { name: "开始新一次" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /正在开始/ })).toBeDisabled(),
    );
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
      code: "Escape",
    });
    expect(
      screen.getByRole("dialog", { name: "再做一次确认" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "关闭弹层" }),
    ).not.toBeInTheDocument();
    await act(async () => fail(new Error("审查模拟失败")));
    await waitFor(() =>
      expect(screen.getByRole("dialog")).toHaveTextContent("审查模拟失败"),
    );
    expect(screen.getByRole("button", { name: "开始新一次" })).toBeEnabled();
  });

  it("模态初始聚焦、约束背景焦点，Esc 取消后归还触发者", async () => {
    renderPage(SUBMITTED_ONCE);
    const trigger = (
      await screen.findAllByRole("button", { name: "再做一次" })
    )[0];
    if (!trigger) throw new Error("缺少真实触发按钮");
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "再做一次确认" });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "先不做" })).toHaveFocus(),
    );
    trigger.focus();
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    fireEvent.keyDown(document.activeElement ?? dialog, {
      key: "Escape",
      code: "Escape",
    });
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(mockedStart).not.toHaveBeenCalled();
  });

  it("从未做过：渲染题数/题型分布/历次空态，「开始练习」直达答题页", async () => {
    const utils = renderPage(NEVER_DONE);
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    expect(screen.getByText("课程：初一上")).toBeInTheDocument();
    expect(
      screen.getByText((_, el) => el?.textContent === "共 4 题"),
    ).toBeInTheDocument();
    expect(screen.getByText("判断 2 · 填空 2")).toBeInTheDocument();
    expect(screen.getByText(/历次记录（0）/)).toBeInTheDocument();
    expect(screen.getByText(/还没有做过/)).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "开始练习 有理数小练" }),
    );
    await waitFor(() => expect(mockedStart).toHaveBeenCalledTimes(1));
    // 跳转通用答题页 /s/attempts/:attemptId（路由桩「未匹配」承接）
    expect(await screen.findByTestId(utils.stubTestId)).toBeInTheDocument();
  });

  it("已交卷一次：显示得分汇总与历次记录；「再做一次」先确认（第 n+1 次、从空白开始）", async () => {
    const utils = renderPage(SUBMITTED_ONCE);
    expect(await screen.findByText(/已做 1 次/)).toBeInTheDocument();
    expect(screen.getByText("首次表现").closest("div")).toHaveTextContent(
      "做对 3 / 4 题",
    );
    expect(screen.getAllByRole("term")).toHaveLength(3);
    expect(screen.getAllByRole("definition")).toHaveLength(3);
    expect(screen.getByText(/有 1 题待批/)).toBeInTheDocument();
    // 历次记录：点击进入该次结果视图（只读）
    expect(
      screen.getByRole("button", { name: "查看第 1 次记录" }),
    ).toBeInTheDocument();

    // 再做一次：确认弹层 → 确认后开始新一次
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "再做一次" }));
    expect(screen.getByRole("dialog", { name: "再做一次确认" })).toBeVisible();
    expect(screen.getByText(/将开始第 2 次，从空白开始/)).toBeInTheDocument();
    expect(mockedStart).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "开始新一次" }));
    await waitFor(() => expect(mockedStart).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId(utils.stubTestId)).toBeInTheDocument();
  });

  it.each(["继续作答", "清空并重新作答"])(
    "存在未交卷作答：%s",
    async (action) => {
      const hasDraft: StudentUnitLandingData = {
        ...SUBMITTED_ONCE,
        attempts: [
          {
            attemptId: "66666666-6666-4666-8666-666666666666",
            attemptNo: 2,
            status: "draft",
            score: null,
            startedAt: "2026-09-28T02:00:00.000Z",
            submittedAt: null,
          },
          ...SUBMITTED_ONCE.attempts,
        ],
        summary: {
          count: 2,
          submittedCount: 1,
          hasDraft: true,
          firstScore: 75,
          firstResultCounts: {
            correctCount: 3,
            totalCount: 4,
            pendingCount: 0,
            pendingSelfReviewCount: 0,
          },
          latestScore: 75,
          latestResultCounts: {
            correctCount: 3,
            totalCount: 4,
            pendingCount: 0,
            pendingSelfReviewCount: 0,
          },
          bestScore: 75,
          bestResultCounts: {
            correctCount: 3,
            totalCount: 4,
            pendingCount: 0,
            pendingSelfReviewCount: 0,
          },
          pendingCount: 0,
        },
      };
      const utils = renderPage(hasDraft);
      fireEvent.click(await screen.findByRole("button", { name: action }));
      if (action === "清空并重新作答") {
        expect(await screen.findByRole("dialog")).toHaveTextContent("当前作答");
        expect(mockedStart).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "确认清空并重开" }));
        await waitFor(() =>
          expect(mockedStart).toHaveBeenCalledWith(
            COURSE_ID,
            UNIT_ID,
            expect.objectContaining({
              restartAttemptId: hasDraft.attempts[0]?.attemptId,
            }),
          ),
        );
      }
      await waitFor(() => expect(mockedStart).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(await screen.findByTestId(utils.stubTestId)).toBeInTheDocument();
    },
  );

  it("越权（403 COURSE_ACCESS_DENIED）：中文引导 + 返回我的课程", async () => {
    const { ApiError } = await import("@/lib/api");
    mockedLanding.mockRejectedValue(
      new ApiError("COURSE_ACCESS_DENIED", "无法访问该课程", 403),
    );
    renderWithStudentRoutes({
      initialPath: `/s/courses/${COURSE_ID}/units/${UNIT_ID}`,
      routePath: "/s/courses/:id/units/:unitId",
      element: <StudentCourseUnitPage />,
    });
    expect(await screen.findByText("暂时看不到这个练习")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "返回我的课程" })).toHaveAttribute(
      "href",
      "/s/courses",
    );
  });

  it("条目不可见（404 NOT_FOUND）：提示未开放 + 返回课程目录", async () => {
    const { ApiError } = await import("@/lib/api");
    mockedLanding.mockRejectedValue(
      new ApiError("NOT_FOUND", "没有找到该内容", 404),
    );
    renderWithStudentRoutes({
      initialPath: `/s/courses/${COURSE_ID}/units/${UNIT_ID}`,
      routePath: "/s/courses/:id/units/:unitId",
      element: <StudentCourseUnitPage />,
    });
    expect(await screen.findByText("练习还没有开放")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });

  // ---------- M5-D3 开始页做题方式选择（裁决⑨） ----------

  it("M6 闸门 A3：契约合法的空推荐（practice: {}）不出「本单元推荐：」悬空标签", async () => {
    // practiceDefaultsOf 对 {} safeParse 通过（两键均可选），landing 会携带
    // 空对象而非 null——join 结果为空串时不得按非 null 过渲染门
    renderPage({ ...NEVER_DONE, practiceRecommendation: {} });
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    expect(screen.queryByText(/本单元推荐/)).toBeNull();
  });

  it("M5-D3：呈现单元推荐标注（布局与节奏标签同源）", async () => {
    renderPage({
      ...NEVER_DONE,
      practiceRecommendation: { layout: "single", feedback: "after_attempt" },
    });
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    expect(
      screen.getByText(/本单元推荐：单题 · 交卷后查看/),
    ).toBeInTheDocument();
  });

  it("M5-D3 初值链（无偏好）：布局与节奏按单元推荐预选", async () => {
    renderPage({
      ...NEVER_DONE,
      practiceRecommendation: { layout: "single", feedback: "after_attempt" },
    });
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "单题专注" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "交卷后查看" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "列表作答" })).not.toBeChecked();
    expect(
      screen.getByRole("radio", { name: "每题提交后查看" }),
    ).not.toBeChecked();
  });

  it("M5-D3 初值链（已保存偏好）：偏好优先于单元推荐", async () => {
    savePracticePreference({
      layout: "list",
      keyboardShortcuts: true,
      feedback: "per_question",
    });
    renderPage({
      ...NEVER_DONE,
      practiceRecommendation: { layout: "single", feedback: "after_attempt" },
    });
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "列表作答" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "每题提交后查看" })).toBeChecked();
  });

  it("M5-D3：未触碰节奏时开始练习按 M5-D2 链发选项（无 feedbackMode 键），布局恒写 transient", async () => {
    renderPage({
      ...NEVER_DONE,
      practiceRecommendation: { feedback: "after_attempt" },
    });
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "开始练习 有理数小练" }),
    );
    await waitFor(() =>
      expect(mockedStart).toHaveBeenCalledWith(COURSE_ID, UNIT_ID, {
        workflowVersion: 1,
      }),
    );
    // 布局当前值（缺省列表）恒经一次性 transient 传作答页（不经服务端）
    expect(consumeAttemptStartLayoutIntent()).toBe("list");
  });

  it("M5-D3：显式触碰节奏后开始练习发送所选节奏（显式选择恒最高）", async () => {
    renderPage({
      ...NEVER_DONE,
      practiceRecommendation: { feedback: "after_attempt" },
    });
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    // 推荐预选为交卷后查看，显式改选逐题并开始：发送显式选择而非推荐
    fireEvent.click(screen.getByRole("radio", { name: "每题提交后查看" }));
    fireEvent.click(
      screen.getByRole("button", { name: "开始练习 有理数小练" }),
    );
    await waitFor(() =>
      expect(mockedStart).toHaveBeenCalledWith(COURSE_ID, UNIT_ID, {
        workflowVersion: 1,
        feedbackMode: "per_question",
      }),
    );
  });

  it("M5-D3：切换单题布局后开始练习，transient 携带所选布局", async () => {
    renderPage(NEVER_DONE);
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "单题专注" }));
    fireEvent.click(
      screen.getByRole("button", { name: "开始练习 有理数小练" }),
    );
    await waitFor(() => expect(mockedStart).toHaveBeenCalledTimes(1));
    expect(consumeAttemptStartLayoutIntent()).toBe("single");
  });

  it("闸门 A1：建卷失败不写布局 transient（防残留劫持后续无关作答）", async () => {
    renderPage(NEVER_DONE);
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "单题专注" }));
    mockedStart.mockRejectedValueOnce(new Error("网络中断"));
    fireEvent.click(
      screen.getByRole("button", { name: "开始练习 有理数小练" }),
    );
    await waitFor(() => expect(mockedStart).toHaveBeenCalledTimes(1));
    // 失败不导航：transient 不残留（一次性不得变「下一次消费」）
    expect(consumeAttemptStartLayoutIntent()).toBeNull();
    // 同页重试成功：携带成功时刻的当前选择
    fireEvent.click(
      screen.getByRole("button", { name: "开始练习 有理数小练" }),
    );
    await waitFor(() => expect(mockedStart).toHaveBeenCalledTimes(2));
    expect(consumeAttemptStartLayoutIntent()).toBe("single");
  });

  it("闸门 B1：偏好绑定晚到按初值链对齐一次（硬刷新竞态不丢已保存偏好）", async () => {
    // 预置该账号已保存偏好（列表/每题），再解绑模拟「landing 先到、绑定未到」
    bindPracticePreferenceAccount("m5d3-late");
    savePracticePreference({
      layout: "list",
      keyboardShortcuts: true,
      feedback: "per_question",
    });
    bindPracticePreferenceAccount(null);
    renderPage({
      ...NEVER_DONE,
      practiceRecommendation: { layout: "single", feedback: "after_attempt" },
    });
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    // 未绑定初值：退化为单元推荐预选
    expect(screen.getByRole("radio", { name: "单题专注" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "交卷后查看" })).toBeChecked();
    // 绑定到达（未绑定 → 已绑定迁移）：对齐已保存偏好，展示与实际建卷一致
    act(() => {
      bindPracticePreferenceAccount("m5d3-late");
    });
    expect(screen.getByRole("radio", { name: "列表作答" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "每题提交后查看" })).toBeChecked();
  });

  it("闸门 B1：显式触碰选择器后绑定到达不拉扯本次选择", async () => {
    bindPracticePreferenceAccount("m5d3-late");
    savePracticePreference({
      layout: "list",
      keyboardShortcuts: true,
      feedback: "per_question",
    });
    bindPracticePreferenceAccount(null);
    renderPage({
      ...NEVER_DONE,
      practiceRecommendation: { layout: "single", feedback: "after_attempt" },
    });
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    // 显式改选布局（点已选中项不触发 change——原生 radio 语义，不构成显式
    // 触碰；必须真实改选）。之后绑定到达：布局保持显式选择、节奏不被对齐
    // 拉到已保存的 per_question（无守卫时对齐会同时改写两枚）
    fireEvent.click(screen.getByRole("radio", { name: "列表作答" }));
    act(() => {
      bindPracticePreferenceAccount("m5d3-late");
    });
    expect(screen.getByRole("radio", { name: "列表作答" })).toBeChecked();
    // 节奏未被触碰：显式触碰守卫生效后整个初值链对齐被跳过
    expect(screen.getByRole("radio", { name: "交卷后查看" })).toBeChecked();
  });

  it("模块 2 限时测试：缺省关闭，开卷请求不带 timeLimitMinutes", async () => {
    renderPage(NEVER_DONE);
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /限时测试/ })).not.toBeChecked();
    fireEvent.click(
      screen.getByRole("button", { name: "开始练习 有理数小练" }),
    );
    await waitFor(() => expect(mockedStart).toHaveBeenCalledTimes(1));
    expect(mockedStart.mock.calls[0]?.[2]).toEqual({ workflowVersion: 1 });
  });

  it("模块 2 限时测试：单元推荐时长 → 默认开启并预选，开卷携带 timeLimitMinutes", async () => {
    renderPage({
      ...NEVER_DONE,
      practiceRecommendation: { timeLimitMinutes: 45 },
    });
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /限时测试/ })).toBeChecked();
    expect(screen.getByText("本单元推荐 45 分钟")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "45 分钟" })).toBeChecked();
    fireEvent.click(
      screen.getByRole("button", { name: "开始练习 有理数小练" }),
    );
    await waitFor(() =>
      expect(mockedStart).toHaveBeenCalledWith(COURSE_ID, UNIT_ID, {
        workflowVersion: 1,
        timeLimitMinutes: 45,
      }),
    );
  });

  it("模块 2 限时测试：手动开启并自定义 25 分钟 → 开卷携带 25", async () => {
    renderPage(NEVER_DONE);
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: /限时测试/ }));
    expect(screen.getByRole("radio", { name: "60 分钟" })).toBeChecked();
    fireEvent.change(screen.getByLabelText("自定义时长（分钟）"), {
      target: { value: "25" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "开始练习 有理数小练" }),
    );
    await waitFor(() =>
      expect(mockedStart).toHaveBeenCalledWith(COURSE_ID, UNIT_ID, {
        workflowVersion: 1,
        timeLimitMinutes: 25,
      }),
    );
  });

  it("模块 2 限时测试：有进行中卷时「继续作答」不带时长（时钟以首次建卷为准）", async () => {
    renderPage({
      ...NEVER_DONE,
      practiceRecommendation: { timeLimitMinutes: 45 },
      attempts: [
        {
          attemptId: ATTEMPT_ID,
          attemptNo: 1,
          status: "draft",
          score: null,
          resultCounts: null,
          startedAt: "2026-11-09T10:00:00.000Z",
          submittedAt: null,
        },
      ],
      summary: {
        count: 1,
        submittedCount: 0,
        hasDraft: true,
        firstScore: null,
        firstResultCounts: null,
        latestScore: null,
        latestResultCounts: null,
        bestScore: null,
        bestResultCounts: null,
        pendingCount: 0,
      },
    });
    expect(await screen.findByText("有理数小练")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "继续作答" }));
    await waitFor(() => expect(mockedStart).toHaveBeenCalledTimes(1));
    expect(mockedStart.mock.calls[0]?.[2]).toEqual({ workflowVersion: 1 });
  });
});
