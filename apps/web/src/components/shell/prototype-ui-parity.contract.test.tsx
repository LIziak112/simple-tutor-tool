// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AnalyticsQuestionsData,
  CourseDetailData,
  CourseStudentViewData,
  StudentAssignmentListData,
  StudentCourseListData,
} from "@tutor/contract";
import { createRef } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppShellSidebar } from "@/components/shell/AppShellSidebar";
import { CourseCatalogTab } from "@/features/courses/CourseCatalogTab";
import { MemoQuickCapture } from "@/features/memos/MemoQuickCapture";
import { AiQueueButton } from "@/features/student-ai/AiQueueButton";
import {
  AttemptListFilters,
  type AttemptListUrlState,
} from "@/features/teacher-grading/attempt-filters";
import { InkLightbox } from "@/features/teacher-grading/InkLightbox";
import { setGlobalTheme } from "@/features/theme/ThemeProvider";
import {
  applyThemeToDocument,
  resolveThemeSpec,
  THEME_REGISTRY,
} from "@/features/theme/theme-registry";
import StudentHomePage from "@/pages/student/StudentHomePage";
import InsightsQuestionsPage from "@/pages/teacher/InsightsQuestionsPage";
import {
  fetchAnalyticsQuestionsApi,
  fetchCourseStudentView,
  fetchLibraryFolders,
  fetchLibraryLectures,
  fetchLibraryUnits,
  fetchTeacherCourses,
} from "@/test/api-mock-seam";
import { testClientServices } from "@/test/portal-fixture";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@/test/render-with-portal";
import { renderWithStudentRoutes } from "@/test/student-routes";

vi.mock("@/features/ink/replay/draw.ts", () => ({
  createAtramentReplayCanvas: () => ({
    drawFrame: vi.fn(),
    drawOrdered: vi.fn(),
    destroy: vi.fn(),
  }),
}));

vi.mock("@/test/api-mock-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/test/api-mock-seam")>();
  return {
    ...actual,
    fetchAnalyticsQuestionsApi: vi.fn(),
    fetchTeacherCourses: vi.fn(),
    fetchCourseStudentView: vi.fn(),
    fetchLibraryFolders: vi.fn(),
    fetchLibraryLectures: vi.fn(),
    fetchLibraryUnits: vi.fn(),
  };
});

const V3_INK_DOC_URL =
  "/api/kernel/artifacts/ownclass.ink/ink_parity_01/1?runId=run_01&nodeId=q_01";
const INK_PNG_URL = "/api/teacher/ink/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0001.png";

const INK_REPLAY_PAYLOAD = {
  ok: true,
  value: {
    mimeType: "application/vnd.ownclass.ink+json",
    generatedFromRevision: 1,
    representation: {
      engine: "atrament",
      logicalWidth: 1000,
      logicalHeight: 500,
      strokes: [
        {
          id: "s1",
          tool: "pen",
          color: "#1f2328",
          weight: 4,
          points: [
            { x: 10, y: 10, p: 0.5, t: 0 },
            { x: 80, y: 50, p: 0.6, t: 100 },
          ],
        },
      ],
      deleted: [],
    },
  },
};

const COURSE_ID = "0b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b";
const STUDENT_ID = "1b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b";

const COURSE_DETAIL: CourseDetailData = {
  id: COURSE_ID,
  name: "初一数学实验班",
  description: null,
  archived: false,
  archivedAt: null,
  order: 0,
  hasAttempts: false,
  createdAt: "2026-09-01T00:00:00.000Z",
  members: [
    {
      studentId: STUDENT_ID,
      displayName: "张三",
      joinedAt: "2026-09-01T00:00:00.000Z",
      archived: false,
    },
  ],
  items: [
    {
      id: "3b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b",
      kind: "lecture",
      refId: "4b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b",
      title: "第1讲 有理数",
      order: 0,
      visible: true,
      publishAt: "2099-09-30T00:00:00.000Z",
      status: "scheduled",
      questionCount: null,
      resourceUpdatedAt: "2026-09-01T00:00:00.000Z",
      createdAt: "2026-09-01T00:00:00.000Z",
    },
    {
      id: "5b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b",
      kind: "unit",
      refId: "练习四",
      title: "练习四",
      order: 1,
      visible: false,
      publishAt: null,
      status: "hidden",
      questionCount: 6,
      resourceUpdatedAt: "2026-09-01T00:00:00.000Z",
      createdAt: "2026-09-01T00:00:00.000Z",
    },
  ],
};

const STUDENT_VIEW_DATA: CourseStudentViewData = {
  studentId: STUDENT_ID,
  studentName: "张三",
  courseArchived: false,
  studentArchived: false,
  isMember: true,
  items: [
    {
      id: "3b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b",
      kind: "lecture",
      refId: "4b6f18ae-6b9a-4d0e-8b7c-9b1b1b1b1b1b",
      title: "第1讲 有理数",
      order: 0,
    },
  ],
};

const ANALYTICS_DATA: AnalyticsQuestionsData = {
  range: {
    days: 30,
    from: "2026-08-25T04:00:00.000Z",
    to: "2026-09-24T04:00:00.000Z",
  },
  questions: [
    {
      questionId: "unit-u1-1",
      unitId: "unit-u1",
      unitTitle: "有理数随堂练习",
      type: "fill",
      difficulty: 2,
      knowledge: ["有理数加法"],
      stemMd: "计算：$(-3)+7=$ [[4]]。",
      submittedCount: 12,
      judgedCount: 10,
      correctCount: 6,
      pendingCount: 2,
      correctRate: 0.6,
      avgSec: 75,
      medianSec: 60,
      anomalyCount: 2,
      wrongAnswers: [{ answerText: "7", count: 2 }],
      lastSubmittedAt: "2026-09-24T04:00:00.000Z",
    },
  ],
};

const HOME_ASSIGNMENTS: StudentAssignmentListData = {
  assignments: [
    {
      id: "44444444-4444-4444-8444-444444444444",
      title: "有理数周末焦点作业",
      units: [{ id: "unit-1", title: "有理数运算" }],
      unitCount: 1,
      questionCount: 5,
      dueAt: "2026-10-01T12:00:00.000Z",
      createdAt: "2026-09-26T08:00:00.000Z",
      status: "in_progress",
      practiceSubmittedCount: 2,
    },
    {
      id: "55555555-5555-4555-8555-555555555555",
      title: "数轴绝对值巩固",
      units: [{ id: "unit-2", title: "数轴与绝对值" }],
      unitCount: 1,
      questionCount: 4,
      dueAt: null,
      createdAt: "2026-09-25T08:00:00.000Z",
      status: "not_started",
    },
  ],
};

const HOME_COURSES: StudentCourseListData = {
  courses: [
    {
      id: "12121212-1212-4121-8121-121212121212",
      name: "初一数学秋季班",
      description: "有理数与整式加减",
      visibleLectureCount: 4,
      visibleUnitCount: 5,
      completedUnitCount: 3,
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setGlobalTheme("light");
  vi.mocked(fetchTeacherCourses).mockResolvedValue({ courses: [] });
  vi.mocked(fetchAnalyticsQuestionsApi).mockResolvedValue(ANALYTICS_DATA);
  vi.mocked(fetchCourseStudentView).mockResolvedValue(STUDENT_VIEW_DATA);
  vi.mocked(fetchLibraryFolders).mockResolvedValue({ folders: [] });
  vi.mocked(fetchLibraryLectures).mockResolvedValue({ lectures: [] });
  vi.mocked(fetchLibraryUnits).mockResolvedValue({ units: [] });
});

afterEach(() => {
  cleanup();
  setGlobalTheme("light");
  vi.restoreAllMocks();
});

describe("prototype-ui-parity 跨轨联合契约：左下角单轴侧栏、单轴叙事首页与教师端缺陷清零", () => {
  it("AppShellSidebar 左下角 sidebarUtilitySlot 单轴挂载助教答疑双角标 + 随手记 + 底栏三图标换肤胶囊，且 StudentHomePage 渲染唯一 focal 焦点卡、row 分割线行与 15px SVG 环形进度", async () => {
    vi.spyOn(
      testClientServices,
      "fetchStudentAiQueueSummaryApi",
    ).mockResolvedValue({
      pendingCount: 1,
      processingCount: 1,
      unreadReplyCount: 1,
    });
    const onOpenShortcuts = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container: sidebarContainer } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/s/home"]}>
          <AppShellSidebar
            collapsed={false}
            brandHref="/s/home"
            brandSubtitle="学生端"
            navAriaLabel="学生端主导航"
            groups={[]}
            pathname="/s/home"
            sidebarUtilitySlot={({ collapsed }) => (
              <>
                <AiQueueButton variant="sidebar" collapsed={collapsed} />
                <MemoQuickCapture variant="sidebar" collapsed={collapsed} />
              </>
            )}
            sidebarIdentitySlot={<span className="truncate">张三</span>}
            onToggleSidebar={vi.fn()}
            onOpenCommandPalette={vi.fn()}
            onOpenShortcuts={onOpenShortcuts}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const utilityStack = sidebarContainer.querySelector(
      '[data-slot="sidebar-utility-stack"]',
    );
    expect(utilityStack).not.toBeNull();

    const aiBtn = await within(utilityStack as HTMLElement).findByRole(
      "button",
      {
        name: "助教队列：待处理 2，新回复 1",
      },
    );
    expect(aiBtn).toHaveTextContent("助教答疑");
    const badges = aiBtn.querySelectorAll("span[title]");
    expect(Array.from(badges).map((el) => el.getAttribute("title"))).toEqual([
      "待处理 2",
      "新回复 1",
    ]);

    const memoBtn = within(utilityStack as HTMLElement).getByRole("button", {
      name: "随手记",
    });
    expect(memoBtn).toHaveTextContent("⌘J");

    // 底栏内联三图标一键换肤胶囊 + ? 快捷键按钮
    const themeGroup = screen.getByRole("group", { name: "界面外观" });
    const paperBtn = within(themeGroup).getByRole("button", {
      name: "切换到暖纸主题",
    });
    const darkBtn = within(themeGroup).getByRole("button", {
      name: "切换到深夜主题",
    });
    const lightBtn = within(themeGroup).getByRole("button", {
      name: "切换到日光主题",
    });

    fireEvent.click(paperBtn);
    expect(document.documentElement.dataset.theme).toBe("paper");
    expect(paperBtn).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(darkBtn);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(resolveThemeSpec("dark").paperSurface).toBe("#F1EFE9");

    fireEvent.click(lightBtn);
    expect(document.documentElement.dataset.theme).toBe("light");

    fireEvent.click(screen.getByRole("button", { name: "外观主题与快捷键" }));
    expect(onOpenShortcuts).toHaveBeenCalledTimes(1);

    // 跨轨联合核验：StudentHomePage 单轴 focal / row 变体与 15px SVG StudentProgressRing
    cleanup();
    vi.spyOn(testClientServices, "fetchStudentMe").mockResolvedValue({
      id: STUDENT_ID,
      displayName: "张三",
      loginName: "zhangsan",
      accountKind: "class",
      passwordEnabled: true,
      linkEnabled: true,
    });
    vi.spyOn(
      testClientServices,
      "fetchStudentAssignmentsApi",
    ).mockResolvedValue(HOME_ASSIGNMENTS);
    vi.spyOn(testClientServices, "fetchStudentCoursesApi").mockResolvedValue(
      HOME_COURSES,
    );
    vi.spyOn(
      testClientServices,
      "fetchStudentWrongQuestionsApi",
    ).mockResolvedValue({ questions: [] });

    const { container: homeContainer } = renderWithStudentRoutes({
      initialPath: "/s/home",
      routePath: "/s/home",
      element: <StudentHomePage />,
    });

    expect(await screen.findByText("有理数周末焦点作业")).toBeVisible();
    const cards = homeContainer.querySelectorAll(
      '[data-slot="student-assignment-card"]',
    );
    expect(cards).toHaveLength(2);
    expect(cards[0]?.getAttribute("data-variant")).toBe("focal");
    expect(cards[1]?.getAttribute("data-variant")).toBe("row");

    const ring = screen.getByRole("progressbar", {
      name: "初一数学秋季班 的练习进度",
    });
    expect(ring).toHaveAttribute("aria-valuenow", "60");
    expect(ring.tagName.toLowerCase()).toBe("svg");
    expect(ring.querySelectorAll("circle").length).toBeGreaterThanOrEqual(2);
  });

  it("日光与暖纸主题下打开 InkLightbox 时，快照与回放切换胶囊保持恒定高对比度且无笔画时安全降级快照", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(INK_REPLAY_PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    applyThemeToDocument("light");
    const triggerRef = createRef<HTMLButtonElement>();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={client}>
        <InkLightbox
          pngUrl={INK_PNG_URL}
          alt="第 1 题手写笔迹"
          onClose={vi.fn()}
          triggerRef={triggerRef}
          documentUrl={V3_INK_DOC_URL}
          hasStrokes
        />
      </QueryClientProvider>,
    );

    const snapshotBtn = screen.getByRole("button", { name: "快照" });
    const replayBtn = screen.getByRole("button", { name: "回放" });
    const tabsGroup = snapshotBtn.parentElement;
    expect(tabsGroup?.className).toContain("border-white/15");
    expect(tabsGroup?.className).toContain("bg-white/10");

    // 默认快照激活：白底深字；未激活回放：text-white/85 亮字，绝无暗灰 text-muted-foreground
    expect(snapshotBtn).toHaveAttribute("aria-pressed", "true");
    expect(snapshotBtn.className).toContain("bg-white");
    expect(snapshotBtn.className).toContain("text-zinc-950");
    expect(replayBtn).toHaveAttribute("aria-pressed", "false");
    expect(replayBtn.className).toContain("text-white/85");
    expect(replayBtn.className).not.toContain("text-muted-foreground");

    // 切到暖纸主题并点击「回放」：此时未激活的「快照」按钮依然保持 text-white/85 高对比度（复现实机 :8787 缺陷反例）
    applyThemeToDocument("paper");
    fireEvent.click(replayBtn);
    expect(await screen.findByRole("button", { name: "播放" })).toBeVisible();
    expect(replayBtn).toHaveAttribute("aria-pressed", "true");
    expect(replayBtn.className).toContain("bg-white");
    expect(replayBtn.className).toContain("text-zinc-950");
    expect(snapshotBtn).toHaveAttribute("aria-pressed", "false");
    expect(snapshotBtn.className).toContain("text-white/85");
    expect(snapshotBtn.className).not.toContain("text-muted-foreground");

    // 反例边界：无笔迹（hasStrokes=false）且即使传入 initialTab="replay"，也不渲染失效切换条且零回放请求
    cleanup();
    fetchSpy.mockClear();
    render(
      <QueryClientProvider client={client}>
        <InkLightbox
          pngUrl={INK_PNG_URL}
          alt="空笔迹快照"
          onClose={vi.fn()}
          triggerRef={triggerRef}
          documentUrl={V3_INK_DOC_URL}
          hasStrokes={false}
          initialTab="replay"
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("button", { name: "回放" })).toBeNull();
    expect(screen.getByAltText("空笔迹快照")).toHaveAttribute(
      "src",
      INK_PNG_URL,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("InsightsQuestionsPage 渲染 9 列统计表时，全部表头 th 与数值/待批/异常徽标均具备 whitespace-nowrap 防竖折", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/t/insights/questions"]}>
          <Routes>
            <Route
              path="/t/insights/questions"
              element={<InsightsQuestionsPage />}
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const table = await screen.findByRole("table", {
      name: /题目统计：正确率、用时与高频错误答案/,
    });
    expect(table.parentElement?.className).toContain("overflow-x-auto");

    const expectedHeaders = [
      "单元",
      "题干",
      "题型",
      "提交",
      "对率",
      "未判断",
      "均时",
      "中位",
      "异常",
    ];
    const colHeaders = within(table).getAllByRole("columnheader");
    expect(colHeaders.map((th) => th.textContent?.trim())).toEqual(
      expectedHeaders,
    );
    for (const th of colHeaders) {
      expect(th.className).toContain("whitespace-nowrap");
    }
    const stemHeader = colHeaders[1];
    expect(stemHeader?.className).toContain("min-w-[200px]");

    // 数据行数值单元格、待批胶囊与红色异常计数徽标全部不折行
    const pendingBadge = within(table).getByText("未判断 2");
    expect(pendingBadge.className).toContain("whitespace-nowrap");
    expect(pendingBadge.closest("td")?.className).toContain(
      "whitespace-nowrap",
    );

    const rateCell = within(table).getByText("60%").closest("td");
    expect(rateCell?.className).toContain("whitespace-nowrap");

    const submittedCell = within(table).getByText("12").closest("td");
    expect(submittedCell?.className).toContain("whitespace-nowrap");

    const anomalyBadge = table.querySelector("span.text-red-700");
    expect(anomalyBadge).not.toBeNull();
    expect(anomalyBadge?.textContent).toBe("2");
    expect(anomalyBadge?.className).toContain("whitespace-nowrap");
    expect(anomalyBadge?.closest("td")?.className).toContain(
      "whitespace-nowrap",
    );
  });

  it("CourseCatalogTab 开启学生预览后打开资源库抽屉时自动退回单列，关闭抽屉恢复预览，且定时胶囊保持单文本节点", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <CourseCatalogTab courseId={COURSE_ID} detail={COURSE_DETAIL} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // 反例 B 守护：定时状态必须保持完整单文本节点，且采用防挤压胶囊类名
    const scheduledBadge = screen.getByText("定时（9月30日 08:00 发布）");
    expect(scheduledBadge.tagName).toBe("SPAN");
    expect(scheduledBadge.childNodes).toHaveLength(1);
    expect(scheduledBadge.className).toContain("shrink-0");
    expect(scheduledBadge.className).toContain("whitespace-nowrap");
    expect(scheduledBadge.className).not.toContain("max-w-32");
    expect(scheduledBadge.className).not.toContain("break-words");

    const hiddenBadge = screen.getByText("已隐藏");
    expect(hiddenBadge.className).toContain("whitespace-nowrap");

    // 1. 开启学生可见预览 -> 激活 xl:grid-cols-2 双列与右侧预览面板
    fireEvent.click(screen.getByRole("button", { name: /学生可见预览/ }));
    const previewAside = await screen.findByLabelText("学生可见预览");
    const splitContainer = previewAside.parentElement;
    expect(splitContainer?.className).toContain("xl:grid-cols-2");

    // 2. 点击「从资源库添加」打开右侧抽屉 -> 主区自动退回单列并暂隐被抽屉遮挡的预览分栏
    fireEvent.click(screen.getByRole("button", { name: "从资源库添加" }));
    expect(
      await screen.findByRole("dialog", { name: "从资源库添加" }),
    ).toBeVisible();
    expect(screen.queryByLabelText("学生可见预览")).toBeNull();
    expect(splitContainer?.className).not.toContain("xl:grid-cols-2");

    // 3. 点击抽屉底部「完成」关闭抽屉 -> 自动恢复双列与学生可见预览分栏
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    const restoredAside = await screen.findByLabelText("学生可见预览");
    expect(restoredAside.parentElement?.className).toContain("xl:grid-cols-2");
  });

  it("AttemptListFilters 起止时间输入框具备 min-w-[205px] 防裁切宽度，且 THEME_REGISTRY 深夜 paperSurface 恒为 #F1EFE9", () => {
    const onPatch = vi.fn();
    const initialState: AttemptListUrlState = {
      view: "course",
      sourceType: "all",
      status: "all",
      studentId: null,
      from: "",
      to: "",
      offset: 0,
    };

    const { container } = render(
      <AttemptListFilters
        state={initialState}
        students={[]}
        onPatch={onPatch}
        onReset={vi.fn()}
      />,
    );

    const fromInput = container.querySelector<HTMLInputElement>(
      "#attempt-from-filter",
    );
    const toInput = container.querySelector<HTMLInputElement>(
      "#attempt-to-filter",
    );
    expect(fromInput).not.toBeNull();
    expect(toInput).not.toBeNull();
    expect(fromInput?.className).toContain("min-w-[205px]");
    expect(fromInput?.className).toContain("sm:w-[212px]");
    expect(toInput?.className).toContain("min-w-[205px]");
    expect(toInput?.className).toContain("sm:w-[212px]");

    if (fromInput && toInput) {
      fireEvent.change(fromInput, { target: { value: "2026-09-01T08:30" } });
      fireEvent.change(toInput, { target: { value: "2026-09-30T22:45" } });
    }
    expect(onPatch).toHaveBeenNthCalledWith(1, { from: "2026-09-01T08:30" });
    expect(onPatch).toHaveBeenNthCalledWith(2, { to: "2026-09-30T22:45" });

    // 三皮肤切换与深夜手写纸面 #F1EFE9 红线契约
    expect(THEME_REGISTRY.map((spec) => spec.id)).toEqual([
      "light",
      "paper",
      "dark",
    ]);
    const darkSpec = THEME_REGISTRY.find((spec) => spec.id === "dark");
    expect(darkSpec?.paperSurface).toBe("#F1EFE9");
    expect(resolveThemeSpec("dark").paperSurface).toBe("#F1EFE9");

    const appliedDark = applyThemeToDocument("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(appliedDark.paperSurface).toBe("#F1EFE9");
  });
});
