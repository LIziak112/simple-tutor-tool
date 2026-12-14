import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AiAttemptOriginSummary,
  AiAttemptReviewTaskPublic,
  AiTaskOriginSummary,
  AiTaskPublic,
} from "@tutor/contract";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
} from "react-router";
import {
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import type { ApiServices } from "@/features/runtime/ports/api-services";
import { testClientServices } from "@/test/portal-fixture";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@/test/render-with-portal";
import { attemptOriginLineOf } from "./AiQueueItem";
import { AiQueuePanel } from "./AiQueuePanel";
import { aiTaskStatusLabelOf } from "./ai-queue-groups";

/**
 * 「求助记录」的任务呈现：整卷复盘与单题求助两段清晰分明；
 * 单题求助逐条渲染并带来源与类型标签；整卷任务进列表并能打开报告。
 * 浏览只读——不取报告正文、不记已读。
 */

let mockedList: MockInstance<ApiServices["listStudentAiQueueApi"]>;
let mockedReviewQueue: MockInstance<
  ApiServices["listStudentAiAttemptReviewQueueApi"]
>;
let mockedReviewDetail: MockInstance<
  ApiServices["fetchStudentAiAttemptReviewDetailApi"]
>;
let mockedReviewAction: MockInstance<
  ApiServices["postStudentAiAttemptReviewActionApi"]
>;

const ATTEMPT_ID = "55555555-5555-4555-8555-555555555555";
const OTHER_ATTEMPT_ID = "44444444-4444-4444-8444-444444444444";
const REVIEW_TASK_ID = "22222222-2222-4222-8222-222222222222";

const ATTEMPT_ORIGIN: AiAttemptOriginSummary = {
  sourceType: "lesson",
  attemptNo: 2,
  title: "二次函数讲练",
  unitTitle: null,
  assignmentId: null,
  courseId: "12121212-1212-4121-8121-121212121212",
  unitId: null,
  lectureId: "13131313-1313-4131-8131-131313131313",
  attemptStatus: "submitted",
};

function queueTask(over: Partial<AiTaskPublic> = {}): AiTaskPublic {
  return {
    id: "task-single",
    attemptId: ATTEMPT_ID,
    questionId: "q-single",
    questionRevisionId: "rev-1",
    channel: "mcp",
    status: "created",
    modeAtSend: "open_study",
    question: "请帮我复盘这道题",
    beforeSubmit: false,
    contextVersion: "ctx-1",
    snapshotAt: "2026-11-12T17:09:19.000Z",
    hasReply: false,
    replyDeliveredAt: null,
    errorText: null,
    retryCount: 0,
    archivedAt: null,
    allowedActions: ["cancel"],
    materials: [],
    createdAt: "2026-11-12T17:09:19.000Z",
    updatedAt: "2026-11-12T17:09:19.000Z",
    ...over,
  };
}

const originOf = (questionNo: number): AiTaskOriginSummary => ({
  ...ATTEMPT_ORIGIN,
  questionNo,
  batch: null,
});

const reviewTask = (
  over: Partial<AiAttemptReviewTaskPublic> = {},
): AiAttemptReviewTaskPublic => ({
  id: REVIEW_TASK_ID,
  attemptId: ATTEMPT_ID,
  status: "replied",
  purpose: "复盘",
  questionCount: 27,
  counts: {
    total: 27,
    correctCount: 20,
    incorrectCount: 6,
    unansweredCount: 1,
    pendingCount: 0,
    unknownAnswerCount: 0,
    hasAnswerCount: 26,
    missingAnswerCount: 1,
    gradedCount: 26,
    accuracyAmongGraded: 20 / 26,
  },
  snapshotVersion: "v",
  generation: 1,
  retryCount: 0,
  errorText: null,
  hasResult: true,
  openedAt: null,
  archivedAt: null,
  allowedActions: ["open", "archive"],
  createdAt: "2026-11-12T17:11:55.000Z",
  updatedAt: "2026-11-12T17:20:00.000Z",
  ...over,
});

function LocationProbe() {
  const location = useLocation();
  return (
    <p data-testid="location">
      {location.pathname}
      {location.search}
    </p>
  );
}

function renderPanel(
  initialEntry = "/s/records",
  props: import("./AiQueuePanel").AiQueueNavigationProps = {},
) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
          },
        })
      }
    >
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/s/records" element={<AiQueuePanel {...props} />} />
          <Route
            path="/s/attempts/:id"
            element={
              <>
                <LocationProbe />
                <AiQueuePanel {...props} />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.spyOn(testClientServices, "fetchStudentAiQueueSummaryApi").mockResolvedValue({
    pendingCount: 2,
    processingCount: 0,
    unreadReplyCount: 1,
  });
  mockedList = vi
    .spyOn(testClientServices, "listStudentAiQueueApi")
    .mockResolvedValue({ tasks: [], nextCursor: null });
  mockedReviewQueue = vi
    .spyOn(testClientServices, "listStudentAiAttemptReviewQueueApi")
    .mockResolvedValue({ tasks: [], nextCursor: null });
  mockedReviewDetail = vi
    .spyOn(testClientServices, "fetchStudentAiAttemptReviewDetailApi")
    .mockImplementation(() => new Promise(() => undefined));
  mockedReviewAction = vi
    .spyOn(testClientServices, "postStudentAiAttemptReviewActionApi")
    .mockImplementation(() => new Promise(() => undefined));
});

describe("任务状态文案与来源一行", () => {
  it("状态短文案覆盖全部八态", () => {
    expect(aiTaskStatusLabelOf("created")).toBe("待领取");
    expect(aiTaskStatusLabelOf("dispatching")).toBe("发送中");
    expect(aiTaskStatusLabelOf("uncertain")).toBe("待确认");
    expect(aiTaskStatusLabelOf("claimed")).toBe("处理中");
    expect(aiTaskStatusLabelOf("replied")).toBe("已回复");
    expect(aiTaskStatusLabelOf("paused")).toBe("已暂停");
    expect(aiTaskStatusLabelOf("failed")).toBe("失败");
    expect(aiTaskStatusLabelOf("cancelled")).toBe("已取消");
  });

  it("讲练 / 作业：卷名 · 来源 · 第几次", () => {
    expect(attemptOriginLineOf(ATTEMPT_ORIGIN)).toBe(
      "二次函数讲练 · 讲练 · 第 2 次",
    );
  });

  it("课程练习：先写单元名（结果页的卷名）再写课程名，分得清同一门课的多份练习", () => {
    expect(
      attemptOriginLineOf({
        ...ATTEMPT_ORIGIN,
        sourceType: "course",
        title: "初二数学",
        unitTitle: "有理数小练",
        lectureId: null,
        attemptNo: 3,
      }),
    ).toBe("有理数小练 · 初二数学 · 课程练习 · 第 3 次");
  });

  it("错题重练没有卷名：只写来源与第几次", () => {
    expect(
      attemptOriginLineOf({
        ...ATTEMPT_ORIGIN,
        sourceType: "wrong",
        title: null,
        lectureId: null,
      }),
    ).toBe("错题重练 · 第 2 次");
  });
});

describe("求助记录：逐题单题求助", () => {
  it("单题求助逐条渲染并带类型标签与题号", async () => {
    mockedList.mockResolvedValue({
      tasks: [
        queueTask({ id: "task-1", questionId: "q-5", question: "这一步为什么？" }),
        queueTask({ id: "task-2", questionId: "q-8", question: "求导符号怎么定？" }),
      ],
      nextCursor: null,
      origins: {
        "task-1": originOf(5),
        "task-2": originOf(8),
      },
    });
    renderPanel();
    const list = await screen.findByRole("list", { name: "助教任务列表" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getAllByText("单题求助")).toHaveLength(2);
    expect(within(list).getByText(/第 5 题/)).toBeInTheDocument();
    expect(within(list).getByText(/第 8 题/)).toBeInTheDocument();
    expect(
      within(list).getAllByRole("button", { name: "回到本题" }),
    ).toHaveLength(2);
  });

  it("点单题求助回到那次作答的那道题，并携带来源位置", async () => {
    mockedList.mockResolvedValue({
      tasks: [queueTask({ id: "task-8", questionId: "q-8" })],
      nextCursor: null,
      origins: { "task-8": originOf(8) },
    });
    renderPanel("/s/records?tab=ai");
    fireEvent.click(
      await screen.findByRole("button", { name: "回到本题" }),
    );
    expect((await screen.findByTestId("location")).textContent).toBe(
      `/s/attempts/${ATTEMPT_ID}?aiFrom=${encodeURIComponent("/s/records?tab=ai")}&aiQuestion=q-8`,
    );
  });
});

describe("求助记录：整卷复盘", () => {
  it("整卷任务出现在列表里：类型、状态、卷名与轮次、覆盖题数；浏览不取正文不记已读", async () => {
    mockedList.mockResolvedValue({
      tasks: [queueTask({ id: "task-single-1", questionId: "q-1" })],
      nextCursor: null,
      origins: { "task-single-1": originOf(1) },
    });
    mockedReviewQueue.mockResolvedValue({
      tasks: [reviewTask()],
      nextCursor: null,
      origins: { [REVIEW_TASK_ID]: ATTEMPT_ORIGIN },
    });
    renderPanel();
    const section = await screen.findByRole("list", {
      name: "整卷复盘任务列表",
    });
    expect(within(section).getAllByRole("listitem")).toHaveLength(1);
    expect(within(section).getByText("整卷复盘")).toBeInTheDocument();
    expect(within(section).getByText("报告已出 · 未读")).toBeInTheDocument();
    expect(
      within(section).getByText(/二次函数讲练 · 讲练 · 第 2 次 · 覆盖 27 题/),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("list", { name: "助教任务列表" })).getAllByRole(
        "listitem",
      ),
    ).toHaveLength(1);
    expect(mockedReviewDetail).not.toHaveBeenCalled();
    expect(mockedReviewAction).not.toHaveBeenCalled();
    expect(mockedReviewQueue).toHaveBeenCalledWith("exclude", undefined);
  });

  it("从别的页面点「查看整卷复盘报告」：去那次作答的结果页打开这份报告，并带回程", async () => {
    mockedReviewQueue.mockResolvedValue({
      tasks: [reviewTask({ attemptId: OTHER_ATTEMPT_ID })],
      nextCursor: null,
      origins: { [REVIEW_TASK_ID]: ATTEMPT_ORIGIN },
    });
    renderPanel("/s/records?tab=ai");
    fireEvent.click(
      await screen.findByRole("button", { name: "查看整卷复盘报告" }),
    );
    expect((await screen.findByTestId("location")).textContent).toBe(
      `/s/attempts/${OTHER_ATTEMPT_ID}?aiReview=${REVIEW_TASK_ID}&aiFrom=${encodeURIComponent("/s/records?tab=ai")}`,
    );
    expect(mockedReviewAction).not.toHaveBeenCalled();
  });

  it.each(["/s/attempts", "/s/assignments"])(
    "%s 的同卷报告优先调用宿主 onOpenAttemptReview 回调且不改路由",
    async (prefix) => {
      mockedReviewQueue.mockResolvedValue({
        tasks: [reviewTask()],
        nextCursor: null,
        origins: { [REVIEW_TASK_ID]: ATTEMPT_ORIGIN },
      });
      const onOpenAttemptReview = vi.fn();
      const onNavigated = vi.fn();
      const resultLocation = `${prefix}/${ATTEMPT_ID}?reviewQuestion=q-8&returnTo=%2Fs%2Frecords`;
      render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter initialEntries={[resultLocation]}>
            <Routes>
              <Route
                path={`${prefix}/:id`}
                element={
                  <>
                    <LocationProbe />
                    <AiQueuePanel
                      currentAttemptId={ATTEMPT_ID}
                      onOpenAttemptReview={onOpenAttemptReview}
                      onNavigated={onNavigated}
                    />
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      fireEvent.click(
        await screen.findByRole("button", { name: "查看整卷复盘报告" }),
      );
      expect(onOpenAttemptReview).toHaveBeenCalledWith(REVIEW_TASK_ID);
      expect(onNavigated).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("location").textContent).toBe(resultLocation);
    },
  );

  it("等待领取的整卷任务：按钮是「查看进度」，打开的是面板而不是报告", async () => {
    mockedReviewQueue.mockResolvedValue({
      tasks: [
        reviewTask({
          status: "created",
          hasResult: false,
          allowedActions: ["cancel"],
        }),
      ],
      nextCursor: null,
      origins: { [REVIEW_TASK_ID]: ATTEMPT_ORIGIN },
    });
    renderPanel();
    expect(await screen.findByText("等待领取")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看进度" }));
    expect((await screen.findByTestId("location")).textContent).toBe(
      `/s/attempts/${ATTEMPT_ID}?aiReview=panel&aiFrom=${encodeURIComponent("/s/records")}`,
    );
  });

  it("「本次练习」让服务端在分页前筛选，归档切换保留作答范围", async () => {
    const otherTasks = Array.from({ length: 50 }, (_, index) =>
      reviewTask({ id: `other-review-${index}`, attemptId: OTHER_ATTEMPT_ID }),
    );
    mockedReviewQueue.mockImplementation(async (_archived, attemptId) => ({
      tasks: attemptId === ATTEMPT_ID ? [reviewTask()] : otherTasks,
      nextCursor: attemptId === ATTEMPT_ID ? null : "next",
      origins: {
        [REVIEW_TASK_ID]: ATTEMPT_ORIGIN,
        "other-review-0": { ...ATTEMPT_ORIGIN, title: "另一份卷" },
      },
    }));
    renderPanel("/s/records", { currentAttemptId: ATTEMPT_ID });
    const section = await screen.findByRole("list", {
      name: "整卷复盘任务列表",
    });
    expect(within(section).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByText(/另一份卷/)).toBeNull();
    expect(mockedReviewQueue).toHaveBeenCalledWith("exclude", ATTEMPT_ID);
    fireEvent.click(screen.getByRole("button", { name: "全部来源" }));
    expect(await screen.findByText(/另一份卷/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "本次练习" }));
    fireEvent.click(screen.getByRole("tab", { name: "已归档" }));
    await waitFor(() =>
      expect(mockedReviewQueue).toHaveBeenCalledWith("only", ATTEMPT_ID),
    );
  });
});
