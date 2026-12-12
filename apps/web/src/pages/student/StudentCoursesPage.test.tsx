import type { StudentCourseListData } from "@tutor/contract";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetPinStoreCacheForTests } from "@/features/student/course-pin-store";
import { fetchStudentCourseApi, fetchStudentCoursesApi } from "@/test/api-mock-seam";
import { fireEvent, screen, within } from "@/test/render-with-portal";
import { renderWithStudentRoutes } from "@/test/student-routes";
import StudentCoursesPage from "./StudentCoursesPage";

vi.mock("@/test/api-mock-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/test/api-mock-seam")>();
  return {
    ...actual,
    fetchStudentCoursesApi: vi.fn(),
    fetchStudentCourseApi: vi.fn(),
  };
});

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
      completedUnitCount: 0,
    },
    {
      id: "23232323-2323-4232-8232-232323232323",
      name: "物理力学专项",
      description: null,
      visibleLectureCount: 2,
      visibleUnitCount: 0,
      completedUnitCount: 0,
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
  mockedCourses.mockReset();
  mockedCourseDetail.mockReset();
  mockedCourseDetail.mockImplementation(async (id: string) => ({
    id,
    name: id === COURSES.courses[0]!.id ? "初一数学上" : "物理力学专项",
    description: id === COURSES.courses[0]!.id ? "有理数与数轴" : null,
    items: [],
  }));
  resetPinStoreCacheForTests();
  window.localStorage.clear();
});

describe("StudentCoursesPage", () => {
  it("移动端渲染课程列表：名称、简介、可见计数、进度条与直达目录链接", async () => {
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
      expect(within(list).getByText("0/5")).toBeInTheDocument();
      expect(within(list).getByText("练习即将开放")).toBeInTheDocument();
      expect(
        within(list).getByRole("link", { name: "打开课程 物理力学专项" }),
      ).toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it("支持关键词搜索、行内清空、无匹配同步空态重置与星标置顶", async () => {
    mockedCourses.mockResolvedValue(COURSES);
    renderPage();

    await screen.findByRole("list", { name: "课程列表" });
    const search = screen.getByRole("searchbox", { name: "搜索课程" });
    fireEvent.change(search, { target: { value: "不存在的课程" } });
    expect(screen.getByText("没有匹配的课程")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重置筛选" }));
    const list = screen.getByRole("list", { name: "课程列表" });
    expect(
      within(list).getByRole("button", { name: "预览课程 物理力学专项" }),
    ).toBeInTheDocument();

    const pinBtn = within(list).getByRole("button", {
      name: "置顶 物理力学专项 到首页",
    });
    fireEvent.click(pinBtn);
    expect(
      within(list).getByRole("button", { name: "取消置顶 物理力学专项" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("「按讲义浏览」二级入口指向讲义列表", async () => {
    mockedCourses.mockResolvedValue(COURSES);
    renderPage();

    expect(
      await screen.findByRole("link", { name: /按讲义浏览/ }),
    ).toHaveAttribute("href", "/s/lectures");
  });

  it("空态：还没有加入课程（引导文案）", async () => {
    mockedCourses.mockResolvedValue({ courses: [] });
    renderPage();

    expect(await screen.findByText("还没有加入课程")).toBeInTheDocument();
    expect(screen.getByText(/请联系老师把你加入课程/)).toBeInTheDocument();
  });

  it("错误态：加载失败与重试", async () => {
    mockedCourses.mockRejectedValue(new Error("连不上服务器"));
    renderPage();

    expect(await screen.findByText("课程加载失败")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });

  it("桌面与 iPad 横屏分栏下点击课程切换右侧预览而不直接跳页", async () => {
    const restore = mockViewportDesktop(true);
    try {
      mockedCourses.mockResolvedValue(COURSES);
      renderPage();

      const list = await screen.findByRole("list", { name: "课程列表" });
      const secondBtn = within(list).getByRole("button", {
        name: "预览课程 物理力学专项",
      });
      fireEvent.click(secondBtn);

      expect(secondBtn).toHaveAttribute("aria-current", "true");
      expect(
        await screen.findByRole("heading", { name: "物理力学专项" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("link", { name: /完整目录/ }),
      ).toHaveAttribute(
        "href",
        "/s/courses/23232323-2323-4232-8232-232323232323",
      );
    } finally {
      restore();
    }
  });
});
