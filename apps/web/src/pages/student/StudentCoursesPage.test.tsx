import type { StudentCourseListData } from "@tutor/contract";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetPinStoreCacheForTests } from "@/features/courses/course-pin-store";
import {
  fetchStudentCourseApi,
  fetchStudentCoursesApi,
  fetchStudentMe,
} from "@/test/api-mock-seam";
import { fireEvent, screen, within } from "@/test/render-with-portal";
import { renderWithStudentRoutes } from "@/test/student-routes";
import StudentCoursesPage from "./StudentCoursesPage";

vi.mock("@/test/api-mock-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/test/api-mock-seam")>();
  return {
    ...actual,
    fetchStudentMe: vi.fn(),
    fetchStudentCoursesApi: vi.fn(),
    fetchStudentCourseApi: vi.fn(),
  };
});

const mockedMe = vi.mocked(fetchStudentMe);
const mockedCourses = vi.mocked(fetchStudentCoursesApi);
const mockedCourseDetail = vi.mocked(fetchStudentCourseApi);

const COURSES: StudentCourseListData = {
  courses: [
    {
      id: "12121212-1212-4121-8121-121212121212",
      name: "初一数学上",
      description: "有理数与数轴",
      visibleLectureCount: 3,
      visibleUnitCount: 5,
      completedUnitCount: 2,
    },
    {
      id: "23232323-2323-4232-8232-232323232323",
      name: "物理力学专项",
      description: null,
      visibleLectureCount: 2,
      visibleUnitCount: 0,
      completedUnitCount: 0,
    },
    {
      id: "34343434-3434-4343-8343-343434343434",
      name: "英语阅读精讲",
      description: "长难句拆解",
      visibleLectureCount: 4,
      visibleUnitCount: 4,
      completedUnitCount: 4,
    },
  ],
};

function renderPage() {
  return renderWithStudentRoutes({
    initialPath: "/s/courses",
    routePath: "/s/courses",
    element: <StudentCoursesPage />,
  });
}

function mockViewportDesktop(isDesktop: boolean) {
  const origMatchMedia = window.matchMedia;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: isDesktop && query.includes("min-width: 1024px"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  return () => {
    window.matchMedia = origMatchMedia;
  };
}

beforeEach(() => {
  mockedMe.mockReset();
  mockedCourses.mockReset();
  mockedCourseDetail.mockReset();
  mockedMe.mockResolvedValue({
    id: "stu-1",
    displayName: "小明",
    loginName: "xiaoming",
    accountKind: "class",
    passwordEnabled: true,
    linkEnabled: true,
  });
  mockedCourseDetail.mockImplementation(async (id: string) => {
    const found = COURSES.courses.find((c) => c.id === id);
    return {
      id,
      name: found?.name ?? "课程",
      description: found?.description ?? null,
      items: [],
    };
  });
  resetPinStoreCacheForTests();
  window.localStorage.clear();
});

describe("StudentCoursesPage", () => {
  it("移动端渲染课程列表：名称、简介、可见计数、15px SVG 环形进度与直达目录链接", async () => {
    const restore = mockViewportDesktop(false);
    try {
      mockedCourses.mockResolvedValue(COURSES);
      renderPage();

      const list = await screen.findByRole("list", { name: "课程列表" });
      const first = within(list).getByRole("link", {
        name: "打开课程 初一数学上",
      });
      expect(first).toHaveAttribute(
        "href",
        "/s/courses/12121212-1212-4121-8121-121212121212",
      );
      expect(within(list).getByText("有理数与数轴")).toBeInTheDocument();
      expect(within(list).getByText("3 篇讲义 · 5 个练习")).toBeInTheDocument();
      expect(within(list).getByText("2/5")).toBeInTheDocument();
      const ring = within(list).getByRole("progressbar", {
        name: "初一数学上 的练习进度",
      });
      expect(ring.tagName.toLowerCase()).toBe("svg");
      expect(within(list).getByText("练习即将开放")).toBeInTheDocument();
      expect(
        within(list).getByRole("link", { name: "打开课程 物理力学专项" }),
      ).toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it("支持关键词搜索、44px 粗指针清空热区、空态重置与保持先后顺序的星标置顶", async () => {
    const restore = mockViewportDesktop(true);
    try {
      mockedCourses.mockResolvedValue(COURSES);
      renderPage();

      await screen.findByRole("list", { name: "课程列表" });
      const search = screen.getByRole("searchbox", { name: "搜索课程" });
      fireEvent.change(search, { target: { value: "不存在的课程" } });
      expect(
        screen.getByRole("button", { name: "清空搜索" }).className,
      ).toContain("pointer-coarse:size-11");
      expect(screen.getByText("没有匹配的课程")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "重置筛选" }));
      const list = screen.getByRole("list", { name: "课程列表" });

      // 先置顶物理，再置顶英语 -> 最新置顶的英语排第 1，物理排第 2（与首页 selectPinnedShelf 1:1 一致）
      fireEvent.click(
        within(list).getByRole("button", {
          name: "置顶 物理力学专项 到首页",
        }),
      );
      fireEvent.click(
        within(list).getByRole("button", {
          name: "置顶 英语阅读精讲 到首页",
        }),
      );

      const previewButtons = within(list).getAllByRole("button", {
        name: /^预览课程 /,
      });
      expect(
        previewButtons.map((b) => b.getAttribute("aria-label")),
      ).toEqual([
        "预览课程 英语阅读精讲",
        "预览课程 物理力学专项",
        "预览课程 初一数学上",
      ]);
    } finally {
      restore();
    }
  });

  it("桌面分栏下激活卡片互斥使用 focal-surface，且筛选剔除当前项时右侧预览零空帧切换", async () => {
    const restore = mockViewportDesktop(true);
    try {
      mockedCourses.mockResolvedValue(COURSES);
      renderPage();

      const list = await screen.findByRole("list", { name: "课程列表" });
      const physicsBtn = within(list).getByRole("button", {
        name: "预览课程 物理力学专项",
      });
      const mathBtn = within(list).getByRole("button", {
        name: "预览课程 初一数学上",
      });
      fireEvent.click(physicsBtn);
      expect(
        await screen.findByRole("heading", { name: "物理力学专项" }),
      ).toBeInTheDocument();

      const activeItem = physicsBtn.closest("li");
      const inactiveItem = mathBtn.closest("li");
      expect(activeItem?.className).toContain("bg-[var(--focal-surface)]");
      expect(activeItem?.className).not.toContain("bg-card");
      expect(inactiveItem?.className).toContain("bg-card");

      // 点击「英语」学科筛选剔除当前选中的物理课 -> 同一渲染帧右侧预览立即派生为英语课，绝不卸载预览框
      const subjectGroup = screen.getByRole("group", { name: "学科筛选" });
      fireEvent.click(within(subjectGroup).getByRole("button", { name: "英语" }));

      const previewPane = screen.getByTestId("student-course-preview-pane");
      expect(previewPane).toBeInTheDocument();
      expect(
        within(previewPane).getByRole("heading", { name: "英语阅读精讲" }),
      ).toBeInTheDocument();
      expect(
        within(previewPane).getByRole("link", { name: /完整目录/ }),
      ).toHaveAttribute(
        "href",
        "/s/courses/34343434-3434-4343-8343-343434343434",
      );
    } finally {
      restore();
    }
  });

  it("「按讲义浏览」二级入口指向讲义列表，空态与错误态完备", async () => {
    mockedCourses.mockResolvedValue({ courses: [] });
    const { unmount } = renderPage();

    expect(
      await screen.findByRole("link", { name: /按讲义浏览/ }),
    ).toHaveAttribute("href", "/s/lectures");
    expect(await screen.findByText("还没有加入课程")).toBeInTheDocument();
    unmount();

    mockedCourses.mockRejectedValue(new Error("连不上服务器"));
    renderPage();
    expect(await screen.findByText("课程加载失败")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });
});
