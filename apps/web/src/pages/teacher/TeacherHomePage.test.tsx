import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CourseSummary, PendingMarkCard } from "@tutor/contract";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetPinStoreCacheForTests } from "@/features/student/course-pin-store";
import {
  fetchPendingMarksApi,
  fetchTeacherCourses,
  fetchTeacherMe,
} from "@/test/api-mock-seam";
import { render, screen, within } from "@/test/render-with-portal";
import { TeacherHomePage } from "./TeacherHomePage";

vi.mock("@/test/api-mock-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/test/api-mock-seam")>();
  return {
    ...actual,
    fetchTeacherMe: vi.fn(),
    fetchTeacherCourses: vi.fn(),
    fetchPendingMarksApi: vi.fn(),
  };
});

const mockedMe = vi.mocked(fetchTeacherMe);
const mockedCourses = vi.mocked(fetchTeacherCourses);
const mockedPending = vi.mocked(fetchPendingMarksApi);

function makeCourse(i: number): CourseSummary {
  return {
    id: `00000000-0000-4000-8000-00000000000${i}`,
    name: `高三数学 ${i} 班`,
    description: `一轮复习第 ${i} 班`,
    archived: false,
    archivedAt: null,
    order: i,
    memberCount: 30 + i,
    itemCount: 12,
    visibleItemCount: 8,
    memberIds: [],
    hasAttempts: false,
    createdAt: "2026-09-01T00:00:00Z",
  };
}

function renderHome() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/t/home"]}>
        <TeacherHomePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  resetPinStoreCacheForTests();
  window.localStorage.clear();
  mockedMe.mockResolvedValue({
    id: "teacher-1",
    loginName: "teacher",
    isAdmin: false,
    accountKind: "class",
    createdAt: "2026-09-01T00:00:00Z",
  });
  mockedPending.mockResolvedValue({ marks: [] });
});

describe("TeacherHomePage", () => {
  it("caps pinned classes shelf to 3 cards when 8 classes exist", async () => {
    const courses = Array.from({ length: 8 }, (_, idx) => makeCourse(idx + 1));
    mockedCourses.mockResolvedValue({ courses });

    renderHome();

    const shelf = await screen.findByTestId("teacher-home-class-shelf");
    expect(within(shelf).getAllByRole("listitem")).toHaveLength(3);
    expect(
      screen.getByRole("link", { name: /查看全部 8 个班级/ }),
    ).toHaveAttribute("href", "/t/courses");
  });

  it("shows pending grading hero CTA when subjective marks await review", async () => {
    mockedCourses.mockResolvedValue({ courses: [makeCourse(1)] });
    mockedPending.mockResolvedValue({
      marks: [
        {
          attemptId: "attempt-123",
          questionId: "q-1",
        } as unknown as PendingMarkCard,
      ],
    });

    renderHome();

    expect(await screen.findByText(/待批 1 题/)).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "立即进入红笔批改" }),
    ).toHaveAttribute("href", "/t/data/attempts/attempt-123");
  });
});
