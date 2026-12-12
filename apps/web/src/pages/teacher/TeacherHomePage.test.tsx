// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CourseSummary, PendingMarkCard } from "@tutor/contract";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetPinStoreCacheForTests,
  togglePinnedId,
} from "@/features/courses/course-pin-store";
import {
  fetchPendingMarksApi,
  fetchTeacherCourses,
  fetchTeacherMe,
} from "@/test/api-mock-seam";
import { act, render, screen, within } from "@/test/render-with-portal";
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

const VALID_PENDING_MARK: PendingMarkCard = {
  sourceType: "course",
  courseId: "00000000-0000-4000-8000-000000000001",
  courseName: "高三数学 1 班",
  assignmentId: null,
  assignmentTitle: null,
  unitId: "unit-1",
  unitTitle: "导数压轴专项",
  attemptNo: 1,
  id: "del_1:response",
  responseId: "0199aaaa-1111-4222-8333-444455556666",
  attemptId: "0199bbbb-1111-4222-8333-444455556666",
  runId: "run_1",
  questionId: "q-1",
  nodeId: "q1",
  deliveryId: "del_1",
  slotId: "response",
  targetUnitId: "auto_response",
  studentId: "0199cccc-1111-4222-8333-444455556666",
  studentName: "李华",
  type: "solve",
  difficulty: 3,
  knowledge: ["导数单调性"],
  stemMd: "求函数 $f(x)=x\\ln x$ 的极值。",
  answers: null,
  answerText: null,
  ink: null,
  activeSec: 120,
  hintsUsed: 0,
  changeCount: 1,
  submittedAt: "2026-09-25T10:00:00.000Z",
};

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
    createdAt: "2026-09-01T00:00:00.000Z",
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
    createdAt: "2026-09-01T00:00:00.000Z",
  });
  mockedPending.mockResolvedValue({ marks: [] });
});

describe("TeacherHomePage", () => {
  it("caps pinned classes shelf to 3 cards when 8 classes exist and avoids cold-load guest reorder flash", async () => {
    const courses = Array.from({ length: 8 }, (_, idx) => makeCourse(idx + 1));
    mockedCourses.mockResolvedValue({ courses });
    const sixthCourse = courses[5];
    if (!sixthCourse) throw new Error("missing fixture");
    togglePinnedId("teacher:teacher-1", sixthCourse.id);

    let resolveMe:
      | ((val: Awaited<ReturnType<typeof fetchTeacherMe>>) => void)
      | null = null;
    mockedMe.mockReturnValueOnce(
      new Promise((res) => {
        resolveMe = res;
      }),
    );

    renderHome();

    // 在 me 尚未返回前，不以默认顺序闪出卡片架，杜绝冷加载突变重排
    expect(screen.queryByTestId("teacher-home-class-shelf")).toBeNull();

    await act(async () => {
      if (!resolveMe) throw new Error("missing resolver");
      resolveMe({
        id: "teacher-1",
        loginName: "teacher",
        isAdmin: false,
        accountKind: "class",
        createdAt: "2026-09-01T00:00:00.000Z",
      });
    });

    const shelf = await screen.findByTestId("teacher-home-class-shelf");
    const cards = within(shelf).getAllByRole("listitem");
    expect(cards).toHaveLength(3);
    expect(cards[0]).toHaveTextContent("高三数学 6 班");
    expect(
      screen.getByRole("link", { name: /查看全部 8 个班级/ }),
    ).toHaveAttribute("href", "/t/courses");
  });

  it("shows pending grading hero CTA with contract-compliant PendingMarkCard", async () => {
    mockedCourses.mockResolvedValue({ courses: [makeCourse(1)] });
    mockedPending.mockResolvedValue({
      marks: [VALID_PENDING_MARK],
    });

    renderHome();

    expect(await screen.findByText(/待批 1 题/)).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "立即进入红笔批改" }),
    ).toHaveAttribute(
      "href",
      `/t/data/attempts/${VALID_PENDING_MARK.attemptId}`,
    );
  });
});
