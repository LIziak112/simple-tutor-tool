import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AssignmentCheckData,
  CourseDetailData,
  CourseListData,
  LibraryUnitList,
  LibraryUnitSummary,
  StudentListData,
  TeacherAssignment,
} from "@tutor/contract";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { courseDetailKey } from "@/features/courses/course-queries";
import { ApiError } from "@/lib/api-response";
import { localInputToUtcIso } from "@/lib/time";
import { testClientServices } from "@/test/portal-fixture";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@/test/render-with-portal";
import { chooseSelectOption } from "@/test/select-test-utils";
import { AssignmentComposeWizard } from "./AssignmentComposeWizard";

/**
 * 布置作业三步向导组件测试：覆盖对象选择、课程与资源库双页签去重重排、公布时机校验及未保存关闭守卫。
 */

let mockedDetail: MockInstance<typeof testClientServices.fetchCourseDetail>;
let mockedPracticeFeedback: MockInstance<
  typeof testClientServices.fetchPracticeFeedbackSettings
>;
let mockedCheck: MockInstance<typeof testClientServices.checkAssignmentApi>;
let mockedCreate: MockInstance<typeof testClientServices.createAssignmentApi>;

const COURSE_ID = "33333333-3333-4333-8333-333333333333";
const FOLDER_ID = "55555555-5555-4555-8555-555555555555";
const STUDENT_A_ID = "11111111-1111-4111-8111-111111111111"; // 张三（课程成员）
const STUDENT_B_ID = "22222222-2222-4222-8222-222222222222"; // 李四（非成员）
const STUDENT_C_ID = "66666666-6666-4666-8666-666666666666"; // 王五（课程成员）
const NEW_COURSE_MEMBER = {
  studentId: STUDENT_B_ID,
  displayName: "李四",
  joinedAt: "2026-09-03T00:00:00.000Z",
  archived: false,
};
const UNIT_A_ID = "unit-一元一次方程";
const UNIT_B_ID = "unit-有理数乘除";
const UNIT_C_ID = "unit-几何入门";
const UNIT_TITLES = {
  A: "一元一次方程",
  B: "有理数乘除",
  C: "几何入门",
} as const;

const COURSES: CourseListData = {
  courses: [
    {
      id: COURSE_ID,
      name: "初一上",
      description: null,
      archived: false,
      archivedAt: null,
      order: 0,
      memberCount: 2,
      itemCount: 6,
      visibleItemCount: 4,
      memberIds: [STUDENT_A_ID, STUDENT_C_ID],
      hasAttempts: false,
      createdAt: "2026-09-01T00:00:00.000Z",
    },
  ],
};

const COURSE_DETAIL: CourseDetailData = {
  id: COURSE_ID,
  name: "初一上",
  description: null,
  archived: false,
  archivedAt: null,
  order: 0,
  hasAttempts: false,
  createdAt: "2026-09-01T00:00:00.000Z",
  members: [
    {
      studentId: STUDENT_A_ID,
      displayName: "张三",
      joinedAt: "2026-09-01T00:00:00.000Z",
      archived: false,
    },
    {
      studentId: STUDENT_C_ID,
      displayName: "王五",
      joinedAt: "2026-09-02T00:00:00.000Z",
      archived: false,
    },
  ],
  items: [
    {
      id: "77777777-7777-4777-8777-777777777770",
      kind: "lecture",
      refId: "88888888-8888-4888-8888-888888888880",
      title: "第1讲 有理数",
      order: 0,
      visible: true,
      publishAt: null,
      status: "visible",
      questionCount: null,
      resourceUpdatedAt: "2026-09-01T00:00:00.000Z",
      createdAt: "2026-09-01T00:00:00.000Z",
    },
    {
      id: "77777777-7777-4777-8777-777777777771",
      kind: "unit",
      refId: UNIT_A_ID,
      title: UNIT_TITLES.A,
      order: 1,
      visible: true,
      publishAt: null,
      status: "visible",
      questionCount: 2,
      resourceUpdatedAt: "2026-09-01T00:00:00.000Z",
      createdAt: "2026-09-01T00:00:00.000Z",
    },
    {
      id: "77777777-7777-4777-8777-777777777772",
      kind: "unit",
      refId: UNIT_B_ID,
      title: UNIT_TITLES.B,
      order: 2,
      visible: false,
      publishAt: null,
      status: "hidden",
      questionCount: 1,
      resourceUpdatedAt: "2026-09-01T00:00:00.000Z",
      createdAt: "2026-09-01T00:00:00.000Z",
    },
    {
      id: "77777777-7777-4777-8777-777777777773",
      kind: "unit",
      refId: UNIT_C_ID,
      title: UNIT_TITLES.C,
      order: 3,
      visible: true,
      publishAt: "2099-09-30T00:00:00.000Z",
      status: "scheduled",
      questionCount: 3,
      resourceUpdatedAt: "2026-09-01T00:00:00.000Z",
      createdAt: "2026-09-01T00:00:00.000Z",
    },
    {
      id: "77777777-7777-4777-8777-777777777774",
      kind: "unit",
      refId: "unit-旧单元",
      title: "旧单元",
      order: 4,
      visible: true,
      publishAt: null,
      status: "deleted",
      questionCount: 5,
      resourceUpdatedAt: "2026-09-01T00:00:00.000Z",
      createdAt: "2026-09-01T00:00:00.000Z",
    },
    {
      id: "77777777-7777-4777-8777-777777777775",
      kind: "unit",
      refId: "unit-empty",
      title: "空单元",
      order: 5,
      visible: true,
      publishAt: null,
      status: "no-questions",
      questionCount: 0,
      resourceUpdatedAt: "2026-09-01T00:00:00.000Z",
      createdAt: "2026-09-01T00:00:00.000Z",
    },
  ],
};

const STUDENTS: StudentListData = {
  students: [
    {
      id: STUDENT_A_ID,
      displayName: "张三",
      loginName: "张三",
      linkEnabled: true,
      passwordEnabled: true,
      hasPassword: true,
      linkToken: "token-a",
      note: null,
      archived: false,
      createdAt: "2026-09-20T10:00:00.000Z",
    },
    {
      id: STUDENT_B_ID,
      displayName: "李四",
      loginName: "李四",
      linkEnabled: true,
      passwordEnabled: false,
      hasPassword: false,
      linkToken: "token-b",
      note: null,
      archived: false,
      createdAt: "2026-09-21T10:00:00.000Z",
    },
  ],
};

function makeLibraryUnit(
  overrides: Partial<LibraryUnitSummary> & {
    id: string;
    title: string;
  },
): LibraryUnitSummary {
  return {
    topic: null,
    folderId: null,
    lectureId: null,
    lectureTitle: null,
    updatedAt: "2026-09-01T00:00:00.000Z",
    deletedAt: null,
    questionCount: 1,
    typeDistribution: {},
    knowledge: [],
    courseCount: 0,
    assignmentCount: 0,
    questions: [],
    ...overrides,
  };
}

const LIBRARY_UNITS: LibraryUnitList = {
  units: [
    makeLibraryUnit({
      id: UNIT_A_ID,
      title: UNIT_TITLES.A,
      questionCount: 2,
      typeDistribution: { fill: 2 },
      knowledge: ["方程"],
    }),
    makeLibraryUnit({
      id: UNIT_B_ID,
      title: UNIT_TITLES.B,
      folderId: FOLDER_ID,
      questionCount: 1,
      typeDistribution: { judge: 1 },
    }),
    makeLibraryUnit({
      id: UNIT_C_ID,
      title: UNIT_TITLES.C,
      questionCount: 3,
      typeDistribution: { choice: 2, solve: 1 },
    }),
    makeLibraryUnit({
      id: "unit-empty",
      title: "空单元",
      questionCount: 0,
    }),
  ],
};

const FOLDERS = {
  folders: [
    {
      id: FOLDER_ID,
      name: "代数",
      order: 0,
      lectureCount: 0,
      unitCount: 1,
      createdAt: "2026-09-01T00:00:00.000Z",
    },
  ],
};

const CHECK_EMPTY: AssignmentCheckData = { hints: [] };

function makeAssignment(): TeacherAssignment {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    courseId: null,
    courseName: null,
    title: "周末加练",
    dueAt: null,
    answerRelease: "on_submit",
    units: [],
    totalQuestionCount: 3,
    containsDeletedUnit: false,
    locked: false,
    studentCount: 1,
    rosterStats: { notStarted: 1, inProgress: 0, submitted: 0, graded: 0 },
    deleted: false,
    deletedAt: null,
    createdAt: "2026-09-26T08:00:00.000Z",
  };
}

function renderWizard(
  initialCourseId: string | null = null,
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  }),
) {
  const onClose = vi.fn();
  const utils = render(
    <QueryClientProvider client={client}>
      <AssignmentComposeWizard
        initialCourseId={initialCourseId}
        onClose={onClose}
      />
    </QueryClientProvider>,
  );
  return { ...utils, onClose };
}

function courseList(): HTMLElement {
  return screen.getByRole("list", { name: "本课程练习单元列表" });
}

function libraryList(): HTMLElement {
  return screen.getByRole("list", { name: "资源库单元列表" });
}

function clickCourseUnit(title: string): void {
  fireEvent.click(within(courseList()).getByLabelText(new RegExp(title)));
}

function clickLibraryUnit(title: string): void {
  fireEvent.click(within(libraryList()).getByLabelText(new RegExp(title)));
}

async function openWizardWithCourse() {
  const utils = renderWizard();
  const courseTrigger = await screen.findByLabelText(/所属课程/);
  await chooseSelectOption(courseTrigger, /初一上/);
  const zhang = await screen.findByLabelText(/张三/);
  await waitFor(() => expect((zhang as HTMLInputElement).checked).toBe(true));
  return utils;
}

async function openStep2() {
  await openWizardWithCourse();
  fireEvent.click(screen.getByRole("button", { name: "下一步" }));
  await screen.findByRole("tablist", { name: "内容来源" });
}

afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
});

beforeEach(() => {
  vi.spyOn(testClientServices, "fetchTeacherCourses").mockResolvedValue(
    COURSES,
  );
  mockedDetail = vi
    .spyOn(testClientServices, "fetchCourseDetail")
    .mockResolvedValue(COURSE_DETAIL);
  vi.spyOn(testClientServices, "fetchStudentsApi").mockResolvedValue(STUDENTS);
  vi.spyOn(testClientServices, "fetchLibraryFolders").mockResolvedValue(
    FOLDERS,
  );
  vi.spyOn(testClientServices, "fetchLibraryUnits").mockResolvedValue(
    LIBRARY_UNITS,
  );
  mockedPracticeFeedback = vi
    .spyOn(testClientServices, "fetchPracticeFeedbackSettings")
    .mockResolvedValue({
      practiceFeedbackPolicy: null,
      studentSelfReviewEnabled: false,
      updatedAt: "1970-01-01T00:00:00.000Z",
    });
  mockedCheck = vi
    .spyOn(testClientServices, "checkAssignmentApi")
    .mockResolvedValue(CHECK_EMPTY);
  mockedCreate = vi
    .spyOn(testClientServices, "createAssignmentApi")
    .mockResolvedValue({ assignments: [makeAssignment()] });
});

describe("AssignmentComposeWizard 第①步 对象", () => {
  it("移出的已选成员从人数中剔除，仍在课程内的手动取消保持有效", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderWizard(COURSE_ID, client);
    const wang = await screen.findByRole("checkbox", { name: "王五" });
    fireEvent.click(wang);
    expect(screen.getByText("已选 1 人")).toBeInTheDocument();

    mockedDetail.mockResolvedValue({
      ...COURSE_DETAIL,
      members: COURSE_DETAIL.members.filter(
        (member) => member.studentId !== STUDENT_A_ID,
      ),
    });
    await act(async () => {
      await client.invalidateQueries({ queryKey: courseDetailKey(COURSE_ID) });
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("checkbox", { name: "张三" }),
      ).not.toBeInTheDocument();
      expect(screen.getByRole("checkbox", { name: "王五" })).not.toBeChecked();
      expect(screen.getByRole("button", { name: "下一步" })).toBeDisabled();
    });
  });

  it("缓存名单刷新后默认勾选新增成员，并保留手动取消的选择", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 10_000 } },
    });
    const key = courseDetailKey(COURSE_ID);
    client.setQueryData(key, {
      ...COURSE_DETAIL,
      members: COURSE_DETAIL.members.slice(0, 1),
    });
    await client.invalidateQueries({ queryKey: key });
    const refreshed = Promise.withResolvers<CourseDetailData>();
    mockedDetail.mockReturnValueOnce(refreshed.promise);
    renderWizard(COURSE_ID, client);
    await waitFor(() => expect(mockedDetail).toHaveBeenCalledWith(COURSE_ID));
    refreshed.resolve(COURSE_DETAIL);

    const wang = await screen.findByRole("checkbox", { name: "王五" });
    expect(wang).toBeChecked();
    fireEvent.click(wang);
    expect(wang).not.toBeChecked();

    mockedDetail.mockResolvedValue({
      ...COURSE_DETAIL,
      members: [...COURSE_DETAIL.members, NEW_COURSE_MEMBER],
    });
    await act(async () => {
      await client.invalidateQueries({ queryKey: key });
    });
    expect(await screen.findByRole("checkbox", { name: "李四" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "王五" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "张三" })).toBeChecked();
  });

  it("选课程带出全部成员且默认全勾选，可逐个取消；未选成员时下一步禁用", async () => {
    await openWizardWithCourse();
    expect(screen.getByText("① 对象")).toHaveAttribute("aria-current", "step");
    const zhang = screen.getByLabelText(/张三/) as HTMLInputElement;
    const wang = screen.getByLabelText(/王五/) as HTMLInputElement;
    expect(zhang.checked).toBe(true);
    expect(wang.checked).toBe(true);
    expect(screen.getByText("已选 2 人")).toBeInTheDocument();

    fireEvent.click(wang);
    expect(screen.getByText("已选 1 人")).toBeInTheDocument();

    fireEvent.click(zhang);
    expect(screen.getByRole("button", { name: "下一步" })).toBeDisabled();
    fireEvent.click(zhang);
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    expect(await screen.findByText("② 内容")).toHaveAttribute(
      "aria-current",
      "step",
    );
  });

  it("不按课程：从学生列表直接多选", async () => {
    renderWizard();
    const li = await screen.findByLabelText(/李四/);
    expect((li as HTMLInputElement).checked).toBe(false);
    fireEvent.click(li);
    expect(screen.getByText("已选 1 人")).toBeInTheDocument();
    expect(mockedDetail).not.toHaveBeenCalled();
  });
});

it("提交时名单变更回到对象步骤，刷新后保留单元和标题并重试", async () => {
  await openStep2();
  clickCourseUnit(UNIT_TITLES.A);
  fireEvent.click(screen.getByRole("button", { name: "下一步" }));
  const title = await screen.findByLabelText(/作业标题/);
  fireEvent.change(title, { target: { value: "周末复习" } });
  mockedCreate.mockImplementationOnce(async () => {
    mockedDetail.mockResolvedValue({
      ...COURSE_DETAIL,
      members: [
        ...COURSE_DETAIL.members.filter(
          (member) => member.studentId !== STUDENT_C_ID,
        ),
        NEW_COURSE_MEMBER,
      ],
    });
    throw new ApiError(
      "COURSE_ROSTER_CHANGED",
      "课程名单已变更，请重新确认指派学生",
      409,
    );
  });
  fireEvent.click(screen.getByRole("button", { name: /^布置作业（/ }));

  expect(await screen.findByRole("checkbox", { name: "张三" })).toBeChecked();
  expect(
    screen.queryByRole("checkbox", { name: "王五" }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole("checkbox", { name: "李四" })).not.toBeChecked();
  expect(screen.getByText(/课程名单已变更/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "下一步" }));
  expect(
    within(courseList()).getByLabelText(new RegExp(UNIT_TITLES.A)),
  ).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "下一步" }));
  expect(await screen.findByLabelText(/作业标题/)).toHaveValue("周末复习");
  fireEvent.click(screen.getByRole("button", { name: /^布置作业（/ }));
  await waitFor(() => {
    expect(mockedCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        courseId: COURSE_ID,
        requireCourseMembership: true,
        studentIds: [STUDENT_A_ID],
        unitIds: [UNIT_A_ID],
        title: "周末复习",
        operationId: expect.any(String),
      }),
    );
  });
});

describe("AssignmentComposeWizard 第②步 内容", () => {
  it("本课程练习按目录顺序列出单元并标注隐藏/定时状态；跳过已删除、无题目与讲义条目", async () => {
    await openStep2();
    const list = courseList();

    expect(within(list).queryByLabelText(/第1讲/)).not.toBeInTheDocument();
    expect(within(list).queryByLabelText(/旧单元/)).not.toBeInTheDocument();
    expect(within(list).queryByLabelText(/空单元/)).not.toBeInTheDocument();

    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain(UNIT_TITLES.A);
    expect(rows[1]?.textContent).toContain(UNIT_TITLES.B);
    expect(rows[2]?.textContent).toContain(UNIT_TITLES.C);
    expect(within(list).getByText("隐藏")).toBeInTheDocument();
    expect(
      within(list).getByText(/定时（9月30日 08:00 发布）/),
    ).toBeInTheDocument();
  });

  it("资源库页签：文件夹筛选与搜索即时过滤，显示题数与题型分布", async () => {
    await openStep2();
    fireEvent.click(screen.getByRole("tab", { name: "资源库" }));
    const list = libraryList();

    expect(within(list).getByText("2 题")).toBeInTheDocument();
    expect(within(list).getByText("填空×2")).toBeInTheDocument();
    expect(within(list).getByText("3 题")).toBeInTheDocument();
    expect(within(list).getByText("单选×2 计算×1")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/搜索单元/), {
      target: { value: "几何" },
    });
    expect(within(list).getByLabelText(/几何入门/)).toBeInTheDocument();
    expect(
      within(list).queryByLabelText(/一元一次方程/),
    ).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/搜索单元/), {
      target: { value: "" },
    });
    await chooseSelectOption(/文件夹筛选/, "代数");
    expect(within(list).getByLabelText(/有理数乘除/)).toBeInTheDocument();
    expect(
      within(list).queryByLabelText(/一元一次方程/),
    ).not.toBeInTheDocument();
  });

  it("同一单元不可重复选：跨页签标记「已选」且勾选态联动；已选汇总含题型分布", async () => {
    await openStep2();
    clickCourseUnit(UNIT_TITLES.A);
    expect(screen.getByText("已选 1 个单元 · 共 2 题")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "资源库" }));
    const list = libraryList();
    const inLibrary = within(list).getByLabelText(
      new RegExp(UNIT_TITLES.A),
    ) as HTMLInputElement;
    expect(inLibrary.checked).toBe(true);
    expect(within(list).getByText("已选")).toBeInTheDocument();

    clickLibraryUnit(UNIT_TITLES.B);
    expect(screen.getByText("已选 2 个单元 · 共 3 题")).toBeInTheDocument();
    expect(screen.getByText("填空×2 判断×1")).toBeInTheDocument();
  });

  it("已选列表上移/下移调整顺序；无题目单元在资源库页签置灰不可选", async () => {
    await openStep2();
    clickCourseUnit(UNIT_TITLES.A);
    clickCourseUnit(UNIT_TITLES.B);

    fireEvent.click(
      screen.getByRole("button", { name: `下移 ${UNIT_TITLES.A}` }),
    );
    const aside = screen.getByLabelText("已选单元");
    const first = within(aside).getByText(UNIT_TITLES.B);
    const second = within(aside).getByText(UNIT_TITLES.A);
    expect(
      first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);

    fireEvent.click(screen.getByRole("tab", { name: "资源库" }));
    expect(within(libraryList()).getByLabelText(/空单元/)).toBeDisabled();
    expect(within(libraryList()).getByText("无题目")).toBeInTheDocument();
  });
});

describe("AssignmentComposeWizard 第③步 确认", () => {
  it("组合方式默认「每个单元一份」：按钮份数口径 + 标题说明文案 + payload 带 unitGrouping=separate（留空不带 title）", async () => {
    await openStep2();
    clickCourseUnit(UNIT_TITLES.A);
    clickCourseUnit(UNIT_TITLES.B);
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    await screen.findByText("③ 确认");

    expect(
      screen.getByRole("radio", { name: /每个单元一份作业（推荐）/ }),
    ).toBeChecked();
    expect(
      screen.getByRole("radio", { name: /合并为一份作业/ }),
    ).not.toBeChecked();
    expect(
      screen.getByText("学生端分别看到 2 份作业，各自作答与交卷"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "布置作业（2 份 · 共 3 题）" }),
    ).toBeEnabled();
    expect(
      screen.getByLabelText(/留空时每份使用各自单元的标题/),
    ).toHaveAttribute(
      "placeholder",
      "填写后每份标题为「标题·单元名」，留空则用各单元自己的标题",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "布置作业（2 份 · 共 3 题）" }),
    );
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    expect(mockedCreate.mock.calls[0]?.[0]).toEqual({
      operationId: expect.any(String),
      unitIds: [UNIT_A_ID, UNIT_B_ID],
      studentIds: [STUDENT_A_ID, STUDENT_C_ID],
      courseId: COURSE_ID,
      requireCourseMembership: true,
      allowPerQuestionFeedback: true,
      allowRedo: true,
      answerRelease: "on_submit",
      unitGrouping: "separate",
    });
  });

  it("切「合并为一份作业」：标题回默认占位、按钮单元口径、payload 带 unitGrouping=merged；提交请求体 unitIds 顺序 = 已选顺序（含 courseId/title/dueAt）", async () => {
    await openStep2();
    clickCourseUnit(UNIT_TITLES.A);
    clickCourseUnit(UNIT_TITLES.B);
    fireEvent.click(
      screen.getByRole("button", { name: `下移 ${UNIT_TITLES.A}` }),
    );
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));

    await screen.findByText("③ 确认");
    fireEvent.click(screen.getByRole("radio", { name: /合并为一份作业/ }));
    expect(
      screen.getByText("所有单元合成一份试卷，一次作答一次交卷"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "布置作业（2 个单元 · 3 题）" }),
    ).toBeEnabled();
    expect(
      screen.getByLabelText(/作业标题（留空使用默认标题）/),
    ).toHaveAttribute("placeholder", "默认：有理数乘除 等 2 个单元");

    fireEvent.change(screen.getByLabelText(/作业标题（留空使用默认标题）/), {
      target: { value: "国庆专项" },
    });
    fireEvent.change(screen.getByLabelText(/截止时间（可选，北京时间）/), {
      target: { value: "2026-10-01T20:00" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "布置作业（2 个单元 · 3 题）" }),
    );

    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    expect(mockedCreate.mock.calls[0]?.[0]).toEqual({
      operationId: expect.any(String),
      unitIds: [UNIT_B_ID, UNIT_A_ID],
      studentIds: [STUDENT_A_ID, STUDENT_C_ID],
      courseId: COURSE_ID,
      requireCourseMembership: true,
      title: "国庆专项",
      dueAt: localInputToUtcIso("2026-10-01T20:00"),
      allowPerQuestionFeedback: true,
      allowRedo: true,
      answerRelease: "on_submit",
      unitGrouping: "merged",
    });
  });

  it("M1b 反馈公布三选项：默认由学生选择（逐题授权 true）；「截止后公布」未填截止 → 即时提示且提交禁用；填截止后请求体带 after_due + false", async () => {
    await openStep2();
    clickCourseUnit(UNIT_TITLES.A);
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    await screen.findByText("③ 确认");

    expect(
      screen.getByRole("radio", { name: /由学生选择（默认）/ }),
    ).toBeChecked();
    expect(
      screen.getByRole("button", { name: "布置作业（1 份 · 共 2 题）" }),
    ).toBeEnabled();

    fireEvent.click(screen.getByRole("radio", { name: /截止后公布/ }));
    expect(screen.getByText(/必须先填写截止时间/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "布置作业（1 份 · 共 2 题）" }),
    ).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/截止时间（可选，北京时间）/), {
      target: { value: "2026-10-01T20:00" },
    });
    expect(screen.queryByText(/必须先填写截止时间/)).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "布置作业（1 份 · 共 2 题）" }),
    );
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    expect(mockedCreate.mock.calls[0]?.[0]).toMatchObject({
      dueAt: localInputToUtcIso("2026-10-01T20:00"),
      answerRelease: "after_due",
      allowPerQuestionFeedback: false,
    });
  });

  it("M1b 默认「由学生选择」提交携带 on_submit + allowPerQuestionFeedback=true；旧「交卷后公布」选项携带 false", async () => {
    await openStep2();
    clickCourseUnit(UNIT_TITLES.A);
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    await screen.findByText("③ 确认");
    fireEvent.click(
      screen.getByRole("button", { name: "布置作业（1 份 · 共 2 题）" }),
    );
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    expect(mockedCreate.mock.calls[0]?.[0]).toMatchObject({
      answerRelease: "on_submit",
      allowPerQuestionFeedback: true,
    });
    mockedCreate.mockClear();

    fireEvent.click(screen.getByRole("radio", { name: /^交卷后公布/ }));
    fireEvent.click(
      screen.getByRole("button", { name: "布置作业（1 份 · 共 2 题）" }),
    );
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    expect(mockedCreate.mock.calls[0]?.[0]).toMatchObject({
      answerRelease: "on_submit",
      allowPerQuestionFeedback: false,
    });
  });

  it("hall-15313 重做默认允许：payload 恒带 allowRedo=true；选「不允许重做」提交 false", async () => {
    await openStep2();
    clickCourseUnit(UNIT_TITLES.A);
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    await screen.findByText("③ 确认");
    fireEvent.click(
      screen.getByRole("button", { name: "布置作业（1 份 · 共 2 题）" }),
    );
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    expect(mockedCreate.mock.calls[0]?.[0]).toMatchObject({
      allowRedo: true,
    });
    mockedCreate.mockClear();
    fireEvent.click(screen.getByRole("radio", { name: /^不允许重做/ }));
    fireEvent.click(
      screen.getByRole("button", { name: "布置作业（1 份 · 共 2 题）" }),
    );
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    expect(mockedCreate.mock.calls[0]?.[0]).toMatchObject({
      allowRedo: false,
    });
  });

  it("D15 已做过提示逐条渲染，仅提示不阻止提交", async () => {
    mockedCheck.mockResolvedValue({
      hints: [
        {
          studentId: STUDENT_A_ID,
          studentName: "张三",
          courseId: COURSE_ID,
          courseName: "初一上",
          unitId: UNIT_A_ID,
          unitTitle: UNIT_TITLES.A,
          submittedCount: 2,
        },
      ],
    });
    await openStep2();
    clickCourseUnit(UNIT_TITLES.A);
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));

    expect(
      await screen.findByText(
        "张三：已在〈初一上〉中做过〈一元一次方程〉2 次（已看过答案）",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "布置作业（1 份 · 共 2 题）" }),
    ).toBeEnabled();
    expect(mockedCheck.mock.calls[0]?.[0]).toEqual({
      unitIds: [UNIT_A_ID],
      studentIds: [STUDENT_A_ID, STUDENT_C_ID],
    });
  });

  it("未选课程：本课程练习页签置灰并提示先选课程；提交不带 courseId；合并模式单单元缺省标题为该单元标题", async () => {
    renderWizard();
    const li = await screen.findByLabelText(/李四/);
    fireEvent.click(li);
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));

    expect(screen.getByRole("tab", { name: "本课程练习" })).toBeDisabled();
    expect(screen.getByText(/先在第①步选择课程后可用/)).toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: "资源库" }).getAttribute("aria-selected"),
    ).toBe("true");

    clickLibraryUnit(UNIT_TITLES.A);
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    await screen.findByText("③ 确认");
    fireEvent.click(screen.getByRole("radio", { name: /合并为一份作业/ }));
    expect(
      screen.getByLabelText(/作业标题（留空使用默认标题）/),
    ).toHaveAttribute("placeholder", "默认：一元一次方程");

    fireEvent.click(
      screen.getByRole("button", { name: "布置作业（1 个单元 · 2 题）" }),
    );
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    expect(mockedCreate.mock.calls[0]?.[0]).toEqual({
      operationId: expect.any(String),
      unitIds: [UNIT_A_ID],
      studentIds: [STUDENT_B_ID],
      allowPerQuestionFeedback: true,
      allowRedo: true,
      answerRelease: "on_submit",
      unitGrouping: "merged",
    });
  });
});

describe("AssignmentComposeWizard 关闭守卫（§4-5）", () => {
  it("空向导直接关闭，无确认弹层", async () => {
    const empty = renderWizard();
    await screen.findByLabelText(/李四/);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(empty.onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("放弃未保存的内容？")).not.toBeInTheDocument();
  });

  it("有已选内容时取消 → 确认弹层；继续编辑留在向导，放弃并关闭调用 onClose", async () => {
    const utils = renderWizard();
    const li = await screen.findByLabelText(/李四/);
    fireEvent.click(li);
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    clickLibraryUnit(UNIT_TITLES.A);

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(await screen.findByText("放弃未保存的内容？")).toBeInTheDocument();
    expect(utils.onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    expect(screen.queryByText("放弃未保存的内容？")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "取消" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(await screen.findByRole("button", { name: "放弃并关闭" }));
    expect(utils.onClose).toHaveBeenCalledTimes(1);
  });

  it("教师默认策略为 after_attempt 时向导默认落「交卷后公布」，且未改动直接取消不弹脏确认", async () => {
    mockedPracticeFeedback.mockResolvedValue({
      practiceFeedbackPolicy: "after_attempt",
      studentSelfReviewEnabled: false,
      updatedAt: "2026-10-01T00:00:00.000Z",
    });

    const empty = renderWizard();
    await screen.findByLabelText(/李四/);
    await waitFor(() =>
      expect(mockedPracticeFeedback).toHaveBeenCalledTimes(1),
    );
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(empty.onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("放弃未保存的内容？")).not.toBeInTheDocument();
    cleanup();

    renderWizard();
    const li = await screen.findByLabelText(/李四/);
    fireEvent.click(li);
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    clickLibraryUnit(UNIT_TITLES.A);
    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    await screen.findByText("③ 确认");

    const afterSubmitRadio = screen.getByRole("radio", { name: /交卷后公布/ });
    expect((afterSubmitRadio as HTMLInputElement).checked).toBe(true);

    fireEvent.click(
      screen.getByRole("button", { name: "布置作业（1 份 · 共 2 题）" }),
    );
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledTimes(1));
    expect(mockedCreate.mock.calls[0]?.[0]).toMatchObject({
      unitIds: [UNIT_A_ID],
      studentIds: [STUDENT_B_ID],
      allowPerQuestionFeedback: false,
      answerRelease: "on_submit",
    });
  });
});
