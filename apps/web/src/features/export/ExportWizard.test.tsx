import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  CourseListData,
  LearningPackPreviewData,
  LectureDetail,
  LibraryLectureList,
  StudentListData,
  TeacherAssignmentListData,
} from "@tutor/contract";
import { learningPackExportRequestSchema, NOTE_PHASE_LABELS } from "@tutor/contract";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import ExportPage from "@/pages/teacher/ExportPage";
import { testClientServices } from "@/test/portal-fixture";
import { fireEvent, render, screen, waitFor, within } from "@/test/render-with-portal";
import { chooseSelectOption } from "@/test/select-test-utils";
import { ExportWizard } from "./ExportWizard";

/**
 * 「导出给 AI」五步向导组件测试：覆盖范围筛选、模块与手写证据分组、隐私化名确认、预览体积校验及未完成离开守卫。
 */

let mockedStudents: MockInstance<typeof testClientServices.fetchStudentsApi>;
let mockedLectures: MockInstance<typeof testClientServices.fetchLibraryLectures>;
let mockedLectureDetail: MockInstance<typeof testClientServices.fetchLectureDetail>;
let mockedPreview: MockInstance<typeof testClientServices.previewLearningPackApi>;
let mockedDownload: MockInstance<typeof testClientServices.downloadLearningPackApi>;

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";
const COURSE_A = "44444444-4444-4444-8444-444444444444";
const ASSIGNMENT_1 = "55555555-5555-4555-8555-555555555555";
const ASSIGNMENT_2 = "66666666-6666-4666-8666-666666666666";
const LECTURE_1 = "77777777-7777-4777-8777-777777777771";
const LECTURE_2 = "77777777-7777-4777-8777-777777777772";
const NOW = "2026-10-01T04:00:00.000Z";

function makeStudent(
  id: string,
  displayName: string,
  loginName: string,
  linkToken: string,
  overrides: Partial<StudentListData["students"][number]> = {},
): StudentListData["students"][number] {
  return {
    id,
    displayName,
    loginName,
    linkEnabled: true,
    passwordEnabled: true,
    hasPassword: true,
    linkToken,
    note: null,
    archived: false,
    createdAt: NOW,
    ...overrides,
  };
}

const STUDENTS: StudentListData = {
  students: [
    makeStudent(S1, "陈小明", "chenxm", "tok-1"),
    makeStudent(S2, "李小红", "lixh", "tok-2", { passwordEnabled: false, hasPassword: false }),
    makeStudent(S3, "王小刚", "wangxg", "tok-3", { linkEnabled: false, archived: true }),
  ],
};

const COURSES: CourseListData = {
  courses: [
    {
      id: COURSE_A,
      name: "初一数学·上学期",
      description: null,
      archived: false,
      archivedAt: null,
      order: 0,
      memberCount: 2,
      itemCount: 2,
      visibleItemCount: 2,
      memberIds: [S1, S2],
      hasAttempts: true,
      createdAt: NOW,
    },
  ],
};

const ASSIGNMENTS: TeacherAssignmentListData = {
  assignments: [
    {
      id: ASSIGNMENT_1,
      courseId: COURSE_A,
      courseName: "初一数学·上学期",
      title: "开学摸底练习",
      dueAt: null,
      answerRelease: "on_submit",
      units: [],
      totalQuestionCount: 5,
      containsDeletedUnit: false,
      locked: true,
      studentCount: 2,
      rosterStats: { notStarted: 0, inProgress: 0, submitted: 1, graded: 1 },
      deleted: false,
      deletedAt: null,
      createdAt: NOW,
    },
    {
      id: ASSIGNMENT_2,
      courseId: null,
      courseName: null,
      title: "周末加练",
      dueAt: null,
      answerRelease: "on_submit",
      units: [],
      totalQuestionCount: 3,
      containsDeletedUnit: false,
      locked: false,
      studentCount: 2,
      rosterStats: { notStarted: 2, inProgress: 0, submitted: 0, graded: 0 },
      deleted: true,
      deletedAt: NOW,
      createdAt: NOW,
    },
  ],
};

const LECTURE_1_DETAIL: LectureDetail = {
  id: LECTURE_1,
  title: "有理数讲义",
  kind: "lecture",
  markdown: "# 有理数讲义\n\n## 第一节 概念\n\n正文。\n\n### 概念小结\n\n正文。\n\n## 第二节 运算\n\n正文。\n",
  updatedAt: NOW,
};

const LECTURES: LibraryLectureList = {
  lectures: [
    {
      id: LECTURE_1,
      kind: "lecture",
      title: "有理数讲义",
      folderId: null,
      updatedAt: NOW,
      deletedAt: null,
      courseCount: 1,
    },
    {
      id: LECTURE_2,
      kind: "lecture",
      title: "方程讲义",
      folderId: null,
      updatedAt: NOW,
      deletedAt: null,
      courseCount: 0,
    },
  ],
};

const PREVIEW_OK: LearningPackPreviewData = {
  files: [
    { path: "pack.json", estimatedBytes: 40_960 },
    { path: "summary.md", estimatedBytes: 2_048 },
    { path: "prompt.md", estimatedBytes: 1_024 },
    { path: "schema.json", estimatedBytes: 8_192 },
    { path: "映射.txt", estimatedBytes: 64 },
  ],
  totalEstimatedBytes: 52_288,
  limitBytes: 52_428_800,
  overLimit: false,
  hint: null,
  asOf: "2026-10-07T01:02:03.456Z",
  evidenceImages: [],
};

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

async function renderWizard(initialStudentId: string | null = null) {
  render(
    <QueryClientProvider client={makeQueryClient()}>
      <MemoryRouter>
        <ExportWizard initialStudentId={initialStudentId} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText("陈小明");
}

async function renderWizardWithExitRoute() {
  const tracker = { pathname: "" };
  function LocationProbe(): null {
    tracker.pathname = useLocation().pathname;
    return null;
  }
  render(
    <QueryClientProvider client={makeQueryClient()}>
      <MemoryRouter initialEntries={["/t/export"]}>
        <Routes>
          <Route path="/t/export" element={<ExportWizard initialStudentId={null} />} />
          <Route path="/t/insights" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText("陈小明");
  return tracker;
}

function nextButton(): HTMLElement {
  return screen.getByRole("button", { name: "下一步" });
}

async function pickStudentAndGoStep2(): Promise<void> {
  await renderWizard();
  fireEvent.click(screen.getByRole("checkbox", { name: /陈小明/ }));
  fireEvent.click(nextButton());
  await screen.findByText(/讲义（候选集为资源库全部讲义/);
}

async function goToPreview(): Promise<void> {
  await pickStudentAndGoStep2();
  fireEvent.click(screen.getByRole("checkbox", { name: /作答汇总/ }));
  fireEvent.click(nextButton());
  fireEvent.click(nextButton());
  fireEvent.click(nextButton());
  await waitFor(() => expect(mockedPreview).toHaveBeenCalledTimes(1));
}

beforeEach(() => {
  mockedStudents = vi.spyOn(testClientServices, "fetchStudentsApi").mockResolvedValue(STUDENTS);
  vi.spyOn(testClientServices, "fetchTeacherCourses").mockResolvedValue(COURSES);
  vi.spyOn(testClientServices, "fetchAssignmentsApi").mockResolvedValue(ASSIGNMENTS);
  mockedLectures = vi.spyOn(testClientServices, "fetchLibraryLectures").mockResolvedValue(LECTURES);
  mockedLectureDetail = vi
    .spyOn(testClientServices, "fetchLectureDetail")
    .mockResolvedValue(LECTURE_1_DETAIL);
  mockedPreview = vi
    .spyOn(testClientServices, "previewLearningPackApi")
    .mockResolvedValue(PREVIEW_OK);
  mockedDownload = vi
    .spyOn(testClientServices, "downloadLearningPackApi")
    .mockResolvedValue("learning-pack-20260101-120000.zip");
});

describe("ExportWizard 五步流转", () => {
  it("①未选学生时下一步禁用；勾选后进入②；②无内容模块时下一步禁用", async () => {
    await renderWizard();
    expect(nextButton()).toBeDisabled();
    expect(screen.getByText(/下一步需要至少一名学生/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("checkbox", { name: /陈小明/ }));
    expect(nextButton()).toBeEnabled();
    fireEvent.click(nextButton());
    await screen.findByText(/讲义（候选集为资源库全部讲义/);

    fireEvent.click(screen.getByRole("checkbox", { name: /手写过程 PNG/ }));
    expect(nextButton()).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /作答汇总/ }));
    expect(nextButton()).toBeEnabled();
  });

  it("走完五步进入预览：④展示手写脱敏提示与默认化名，④→⑤调用 preview 并展示不自动外发提示", async () => {
    await renderWizard();
    fireEvent.click(screen.getByRole("checkbox", { name: /陈小明/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /李小红/ }));
    fireEvent.click(nextButton());
    await screen.findByText(/讲义（候选集为资源库全部讲义/);

    fireEvent.click(screen.getByRole("checkbox", { name: /作答汇总/ }));
    fireEvent.click(nextButton());
    await screen.findByText(/任务目标（决定数据包内/);
    fireEvent.click(nextButton());
    await screen.findByText(/化名导出（默认开启）/);
    expect(screen.getByRole("checkbox", { name: /包含真实姓名/ })).not.toBeChecked();
    expect(
      screen.getByText(
        /化名不等于图像脱敏——手写笔迹中可能出现真实姓名，请导出前在第⑤步预览图片确认。/,
      ),
    ).toBeInTheDocument();
    fireEvent.click(nextButton());

    await screen.findByText("包内文件清单");
    expect(
      screen.getByText("本系统不会自动把数据包发送给任何 AI 服务，需你自行交给对话客户端。"),
    ).toBeInTheDocument();
    await waitFor(() => expect(mockedPreview).toHaveBeenCalledTimes(1));
    const payload = mockedPreview.mock.calls[0]?.[0];
    expect(payload?.scope).toEqual({ studentIds: [S1, S2], days: 30 });
    expect(payload?.goal).toBe("diagnose-weakness");
    expect(payload?.privacy).toEqual({ anonymize: true });
    expect(payload).not.toHaveProperty("packVersion");
    expect(payload?.modules?.evidence).toBe(false);
    expect(payload?.modules?.evidencePhases).toEqual(["scratch"]);
    expect(screen.getByText("pack.json")).toBeInTheDocument();
    expect(screen.getByText("映射.txt")).toBeInTheDocument();
    expect(screen.getByText(/51 KB/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /生成并下载/ })).toBeEnabled();
  });

  it("回退保留状态：⑤→① 学生勾选仍在，改勾后再进⑤重新预览", async () => {
    await goToPreview();
    await screen.findByText("包内文件清单");

    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    expect(screen.getByRole("checkbox", { name: /作答汇总/ })).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    expect(screen.getByRole("checkbox", { name: /陈小明/ })).toBeChecked();

    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    await screen.findByText("包内文件清单");
    await waitFor(() => expect(mockedPreview).toHaveBeenCalledTimes(2));
  });

  it("画像入口预填：ExportPage 读 ?studentId= 自动勾选该生", async () => {
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <MemoryRouter initialEntries={[`/t/export?studentId=${S2}`]}>
          <Routes>
            <Route path="/t/export" element={<ExportPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByText("李小红");
    expect(screen.getByRole("checkbox", { name: /李小红/ })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /陈小明/ })).not.toBeChecked();
    expect(screen.getByText(/已选 1 人/)).toBeInTheDocument();
  });
});

describe("ExportWizard 模块联动", () => {
  it("讲义小节树勾选进 payload：勾讲义=仅大纲，勾小节自动纳入并带 sectionIndexes", async () => {
    await pickStudentAndGoStep2();
    fireEvent.click(screen.getByRole("button", { name: "展开 有理数讲义 的小节目录" }));
    await screen.findByText("第一节 概念");
    fireEvent.click(screen.getByRole("checkbox", { name: /第一节 概念/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /第二节 运算/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /方程讲义/ }));

    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    await screen.findByText("包内文件清单");
    await waitFor(() => expect(mockedPreview).toHaveBeenCalledTimes(1));
    expect(mockedPreview.mock.calls[0]?.[0]?.modules.lectures).toEqual([
      { lectureId: LECTURE_1, sectionIndexes: [0, 2] },
      { lectureId: LECTURE_2, sectionIndexes: [] },
    ]);
  });

  it("题目三层单选升级：默认不含，选「题干 + 参考答案」后 payload questions=answer", async () => {
    await pickStudentAndGoStep2();
    expect(screen.getByRole("radio", { name: "不包含题目" })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: "仅题干（题干中的答案标记会隐去）" }));
    fireEvent.click(screen.getByRole("radio", { name: "题干 + 参考答案" }));
    expect(screen.getByRole("radio", { name: "题干 + 参考答案" })).toBeChecked();
    expect(
      screen.getByRole("radio", { name: "仅题干（题干中的答案标记会隐去）" }),
    ).not.toBeChecked();

    fireEvent.click(screen.getByRole("checkbox", { name: /逐题答案/ }));
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    await screen.findByText("包内文件清单");
    const payload = mockedPreview.mock.calls.at(-1)?.[0];
    expect(payload?.modules.questions).toBe("answer");
    expect(payload?.modules.responses).toBe(true);
  });

  it("勾选手写 PNG 出现体积提示；范围步骤的课程/作业/时间进 payload", async () => {
    await renderWizard();
    fireEvent.click(screen.getByRole("checkbox", { name: /陈小明/ }));
    await chooseSelectOption(/按课程筛选/, /初一数学·上学期/);
    await chooseSelectOption(/按作业筛选/, /开学摸底练习/);
    fireEvent.click(screen.getByRole("radio", { name: "最近 90 天" }));
    fireEvent.click(nextButton());
    await screen.findByText(/讲义（候选集为资源库全部讲义/);

    expect(screen.queryByText(/手写图片体积大/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: /手写过程 PNG/ }));
    expect(screen.getByText(/手写图片体积大/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("checkbox", { name: /每题派生指标/ }));
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    await screen.findByText("包内文件清单");
    const payload = mockedPreview.mock.calls.at(-1)?.[0];
    expect(payload?.scope).toEqual({
      studentIds: [S1],
      courseId: COURSE_A,
      assignmentId: ASSIGNMENT_1,
      days: 90,
    });
    expect(payload?.modules.ink).toBe(true);
    expect(payload?.modules.traces).toBe(true);
  });

  it("任务目标四模板单选 + 自定义附加段随 payload 提交", async () => {
    await pickStudentAndGoStep2();
    fireEvent.click(screen.getByRole("checkbox", { name: /作答汇总/ }));
    fireEvent.click(nextButton());
    await screen.findByText(/任务目标/);
    fireEvent.click(screen.getByRole("radio", { name: /生成变式练习/ }));
    fireEvent.change(screen.getByLabelText(/教师附加要求/), {
      target: { value: "侧重有理数运算" },
    });
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    await screen.findByText("包内文件清单");
    const payload = mockedPreview.mock.calls.at(-1)?.[0];
    expect(payload?.goal).toBe("variant-practice");
    expect(payload?.customPrompt).toBe("侧重有理数运算");
  });
});

describe("ExportWizard 隐私（D16）", () => {
  it("开真实姓名弹二次确认：取消保持化名；确认后 anonymize=false", async () => {
    await pickStudentAndGoStep2();
    fireEvent.click(screen.getByRole("checkbox", { name: /作答汇总/ }));
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    await screen.findByText(/化名导出（默认开启）/);

    const realNameToggle = screen.getByRole("checkbox", { name: /包含真实姓名/ });
    expect(realNameToggle).not.toBeChecked();
    fireEvent.click(realNameToggle);
    expect(screen.getByText(/确认在数据包中包含真实姓名/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "仍使用化名" }));
    expect(screen.queryByText(/确认在数据包中包含真实姓名/)).not.toBeInTheDocument();
    expect(realNameToggle).not.toBeChecked();

    fireEvent.click(realNameToggle);
    fireEvent.click(screen.getByRole("button", { name: "确认包含真实姓名" }));
    expect(realNameToggle).toBeChecked();
    fireEvent.click(nextButton());
    await screen.findByText("包内文件清单");
    expect(mockedPreview.mock.calls.at(-1)?.[0].privacy).toEqual({ anonymize: false });
  });
});

describe("ExportWizard 预览与下载", () => {
  it("preview 失败呈现错误态并可重试成功", async () => {
    mockedPreview.mockRejectedValueOnce(new Error("连不上服务器"));
    await goToPreview();
    expect(await screen.findByText("预览加载失败")).toBeInTheDocument();
    expect(screen.getByText("连不上服务器")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新预览" }));
    await screen.findByText("包内文件清单");
  });

  it("超限（overLimit）→ 精简提示出现且下载禁用", async () => {
    mockedPreview.mockResolvedValue({
      ...PREVIEW_OK,
      totalEstimatedBytes: 60_000_000,
      overLimit: true,
      hint: "建议减少学生人数或取消手写图片",
    });
    await goToPreview();
    expect(screen.getByText(/超过 50 MB 上限，无法下载/)).toBeInTheDocument();
    expect(screen.getByText(/服务端提示：/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /生成并下载/ })).toBeDisabled();
  });

  it("正常预览 → 点下载调用下载接口；下载中禁用防重复；成功显示文件名", async () => {
    let resolveDownload!: (filename: string) => void;
    mockedDownload.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDownload = resolve;
        }),
    );
    await goToPreview();
    fireEvent.click(screen.getByRole("button", { name: /生成并下载/ }));
    const pendingButton = await screen.findByRole("button", { name: /正在生成数据包/ });
    expect(pendingButton).toBeDisabled();
    fireEvent.click(pendingButton);
    await waitFor(() => expect(mockedDownload).toHaveBeenCalledTimes(1));
    expect(mockedDownload.mock.calls[0]?.[0]?.asOf).toBe(PREVIEW_OK.asOf);

    resolveDownload("learning-pack-20260101-120000.zip");
    expect(await screen.findByText(/已生成并开始下载/)).toBeInTheDocument();
    expect(screen.getByText(/learning-pack-20260101-120000\.zip/)).toBeInTheDocument();
  });

  it("下载失败呈现中文错误且按钮恢复", async () => {
    mockedDownload.mockRejectedValueOnce(new Error("内容合计超过 50 MB 上限，请精简后重试"));
    await goToPreview();
    fireEvent.click(screen.getByRole("button", { name: /生成并下载/ }));
    expect(await screen.findByText(/内容合计超过 50 MB 上限/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /生成并下载/ })).toBeEnabled();
  });
});

describe("ExportWizard 未完成离开确认", () => {
  it("未改动时直接退出（无确认弹层）", async () => {
    const tracker = await renderWizardWithExitRoute();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(tracker.pathname).toBe("/t/insights"));
    expect(screen.queryByText("放弃未保存的内容？")).not.toBeInTheDocument();
  });

  it("有勾选改动后退出需确认：继续编辑留在向导，放弃并关闭才离开", async () => {
    const tracker = await renderWizardWithExitRoute();
    fireEvent.click(screen.getByRole("checkbox", { name: /陈小明/ }));

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("放弃未保存的内容？")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByText("① 范围")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: "放弃并关闭" }));
    await waitFor(() => expect(tracker.pathname).toBe("/t/insights"));
  });

  it("有改动时刷新/关闭触发 beforeunload 拦截；无改动不拦截", async () => {
    await renderWizard();
    const cleanEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanEvent);
    expect(cleanEvent.defaultPrevented).toBe(false);

    fireEvent.click(screen.getByRole("checkbox", { name: /陈小明/ }));
    const dirtyEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyEvent);
    expect(dirtyEvent.defaultPrevented).toBe(true);
  });

  it("下载成功后退出不再确认（向导已完成）", async () => {
    const tracker = await renderWizardWithExitRoute();
    fireEvent.click(screen.getByRole("checkbox", { name: /陈小明/ }));
    fireEvent.click(nextButton());
    await screen.findByText(/讲义（候选集为资源库全部讲义/);
    fireEvent.click(screen.getByRole("checkbox", { name: /作答汇总/ }));
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    fireEvent.click(await screen.findByRole("button", { name: /生成并下载/ }));
    await screen.findByText(/已生成并开始下载/);

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(tracker.pathname).toBe("/t/insights"));
    expect(screen.queryByText("放弃未保存的内容？")).not.toBeInTheDocument();
  });
});

describe("ExportWizard 手写证据分组（T6R.16 A）", () => {
  it("默认主开关关闭且不显示阶段选择；开启后显示三个阶段且默认勾选原稿", async () => {
    await pickStudentAndGoStep2();
    const evidenceToggle = screen.getByRole("checkbox", {
      name: /手写原稿与订正图片（v2 数据包）/,
    });
    expect(evidenceToggle).not.toBeChecked();
    expect(screen.queryByText("选择收录阶段")).not.toBeInTheDocument();

    fireEvent.click(evidenceToggle);
    expect(evidenceToggle).toBeChecked();
    expect(screen.getByText(/选择收录阶段/)).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /^原稿/ })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /^订正/ })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /^补充稿/ })).not.toBeChecked();
    expect(screen.getByText(/证据图片体积较大（上限 50MB）/)).toBeInTheDocument();
    expect(screen.getByText(/手写图片可能包含真实姓名/)).toBeInTheDocument();
  });

  it("开启证据并勾选三阶段后，payload 携带 packVersion: 2 / evidence: true / 规范序 evidencePhases", async () => {
    await pickStudentAndGoStep2();
    fireEvent.click(screen.getByRole("checkbox", { name: /逐题答案/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /手写原稿与订正图片/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /^补充稿/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /^订正/ }));

    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    await screen.findByText("包内文件清单");
    await waitFor(() => expect(mockedPreview).toHaveBeenCalledTimes(1));

    const payload = mockedPreview.mock.calls[0]?.[0];
    expect(payload?.packVersion).toBe(2);
    expect(payload?.modules.evidence).toBe(true);
    expect(payload?.modules.evidencePhases).toEqual(["scratch", "correction", "supplement"]);
  });

  it("保证至少一门阶段勾选：尝试取消唯一的勾选阶段被阻止", async () => {
    await pickStudentAndGoStep2();
    fireEvent.click(screen.getByRole("checkbox", { name: /手写原稿与订正图片/ }));
    const scratchCheckbox = screen.getByRole("checkbox", { name: /^原稿/ });
    expect(scratchCheckbox).toBeChecked();
    fireEvent.click(scratchCheckbox);
    expect(scratchCheckbox).toBeChecked();
  });

  it("勾选证据但未勾逐题作答时行内提示；证据只是附件开关不单独构成有效模块", async () => {
    await pickStudentAndGoStep2();
    fireEvent.click(screen.getByRole("checkbox", { name: /手写原稿与订正图片/ }));
    expect(screen.getByText(/证据附件挂在逐题作答行上，需同时勾选/)).toBeInTheDocument();
    expect(nextButton()).toBeDisabled();
  });
});

describe("ExportWizard 逐题评析联动（T6R.16 B）", () => {
  it("选中逐题评析时自动开启证据主开关（原稿默认勾），并显示 aria-live 提示", async () => {
    await pickStudentAndGoStep2();
    fireEvent.click(screen.getByRole("checkbox", { name: /逐题答案/ }));
    expect(screen.getByRole("checkbox", { name: /手写原稿与订正图片/ })).not.toBeChecked();

    fireEvent.click(nextButton());
    await screen.findByText(/任务目标/);

    const reviewRadio = screen.getByRole("radio", { name: /逐题评析/ });
    fireEvent.click(reviewRadio);
    expect(reviewRadio).toBeChecked();
    expect(
      screen.getByText(/逐题评析需要 v2 证据附件与逐题作答，已自动开启并勾选/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    expect(screen.getByRole("checkbox", { name: /手写原稿与订正图片/ })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /^原稿/ })).toBeChecked();
  });

  it("目标为逐题评析时试图关闭证据主开关 → 阻止并提示", async () => {
    await pickStudentAndGoStep2();
    fireEvent.click(screen.getByRole("checkbox", { name: /逐题答案/ }));
    fireEvent.click(nextButton());
    await screen.findByText(/任务目标/);
    fireEvent.click(screen.getByRole("radio", { name: /逐题评析/ }));

    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    const evidenceToggle = screen.getByRole("checkbox", { name: /手写原稿与订正图片/ });
    expect(evidenceToggle).toBeChecked();
    fireEvent.click(evidenceToggle);
    expect(evidenceToggle).toBeChecked();
    expect(screen.getByText(/逐题评析依赖证据附件，请先改选其他任务目标/)).toBeInTheDocument();
  });
});

describe("ExportWizard 证据联动防御与缩略图渲染（闸门 F1/F9/F10 & T6R.16 D）", () => {
  it("F1①：勾证据且有其他内容模块但未勾逐题作答 → 下一步仍禁用；补勾后恢复", async () => {
    await pickStudentAndGoStep2();
    fireEvent.click(screen.getByRole("checkbox", { name: /作答汇总/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /手写原稿与订正图片/ }));
    expect(nextButton()).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /逐题答案/ }));
    expect(nextButton()).toBeEnabled();
  });

  it("F1②：选逐题评析时未勾逐题作答 → 自动开证据并勾选逐题作答，回②步核对", async () => {
    await pickStudentAndGoStep2();
    fireEvent.click(screen.getByRole("checkbox", { name: /作答汇总/ }));
    fireEvent.click(nextButton());
    await screen.findByText(/任务目标/);
    fireEvent.click(screen.getByRole("radio", { name: /逐题评析/ }));
    expect(
      screen.getByText(/逐题评析需要 v2 证据附件与逐题作答，已自动开启并勾选/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    expect(screen.getByRole("checkbox", { name: /逐题答案/ })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /手写原稿与订正图片/ })).toBeChecked();
  });

  it("F1③：buildRequest 契约 parse 抛错 → 预览错误态中文提示，重试恢复", async () => {
    const broken = learningPackExportRequestSchema.safeParse({ goal: "diagnose-weakness" });
    if (broken.success) throw new Error("夹具应当构造出解析失败");
    vi.spyOn(learningPackExportRequestSchema, "parse").mockImplementationOnce(() => {
      throw broken.error;
    });

    await pickStudentAndGoStep2();
    fireEvent.click(screen.getByRole("checkbox", { name: /作答汇总/ }));
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());
    fireEvent.click(nextButton());

    expect(await screen.findByText("预览加载失败")).toBeInTheDocument();
    expect(screen.getByText(/请求组装失败：/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新预览" }));
    await screen.findByText("包内文件清单");
  });

  it("F9：ready 行 downloadUrl 非同源白名单 → 按缺失分支渲染（不外链外域）", async () => {
    mockedPreview.mockResolvedValueOnce({
      ...PREVIEW_OK,
      evidenceImages: [
        {
          file: "evidence/e001-original-01.png",
          ref: "e001",
          phase: "scratch",
          pageIndex: 0,
          state: "ready",
          bytes: 102_400,
          downloadUrl: "https://evil.example.com/e001.png",
        },
      ],
    });
    await goToPreview();
    await screen.findByText(/手写证据图片/);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByText(/缺失：图片未生成或丢失/)).toBeInTheDocument();
  });

  it("F10：缩略图上限 60——61 条只渲染 60 个，其余提示下载数据包查看", async () => {
    mockedPreview.mockResolvedValueOnce({
      ...PREVIEW_OK,
      evidenceImages: Array.from({ length: 61 }, (_, i) => ({
        file: `evidence/e${String(i + 1).padStart(3, "0")}-original-01.png`,
        ref: `e${String(i + 1).padStart(3, "0")}`,
        phase: "scratch" as const,
        pageIndex: 0,
        state: "ready" as const,
        bytes: 100,
        downloadUrl: `/api/teacher/note-versions/v-${i + 1}/images/img-${i + 1}.png`,
      })),
    });
    await goToPreview();
    expect(await screen.findByText(/手写证据图片（共 61 项）/)).toBeVisible();
    expect(screen.getAllByRole("img")).toHaveLength(60);
    expect(screen.getByText(/其余 1 项请在下载数据包后查看/)).toBeInTheDocument();
  });

  it("第⑤步渲染 ready 与 missing 证据缩略图及契约阶段徽标", async () => {
    mockedPreview.mockResolvedValueOnce({
      ...PREVIEW_OK,
      evidenceImages: [
        {
          file: "evidence/e001-original-01.png",
          ref: "e001",
          phase: "scratch",
          pageIndex: 0,
          state: "ready",
          bytes: 102_400,
          downloadUrl: "/api/teacher/note-versions/v1/images/img1.png",
        },
        {
          file: "evidence/e002-correction-01.png",
          ref: "e002",
          phase: "correction",
          pageIndex: 0,
          state: "missing",
          bytes: 0,
          reason: "草稿未生成分析图",
        },
      ],
    });

    await goToPreview();
    await screen.findByText(/手写证据图片/);
    const img = screen.getByRole("img", { name: "evidence/e001-original-01.png" });
    expect(img).toHaveAttribute("loading", "lazy");
    expect(img).toHaveAttribute("src", "/api/teacher/note-versions/v1/images/img1.png");
    expect(screen.getByText("100 KB")).toBeInTheDocument();
    expect(screen.getByText(/缺失：草稿未生成分析图/)).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "evidence/e002-correction-01.png" })).not.toBeInTheDocument();
    expect(screen.getByText(NOTE_PHASE_LABELS.scratch)).toBeInTheDocument();
    expect(screen.getByText(NOTE_PHASE_LABELS.correction)).toBeInTheDocument();
  });
});

describe("ExportWizard ErrorRetry 错误重试（T6R.16 E）", () => {
  it.each([
    [
      "学生名单失败",
      async () => {
        mockedStudents.mockRejectedValueOnce(new Error("学生列表网络错误"));
        render(
          <QueryClientProvider client={makeQueryClient()}>
            <MemoryRouter>
              <ExportWizard initialStudentId={null} />
            </MemoryRouter>
          </QueryClientProvider>,
        );
      },
      "学生列表网络错误",
      "陈小明",
    ],
    [
      "讲义列表失败",
      async () => {
        mockedLectures.mockRejectedValueOnce(new Error("讲义列表网络错误"));
        await renderWizard();
        fireEvent.click(screen.getByRole("checkbox", { name: /陈小明/ }));
        fireEvent.click(nextButton());
      },
      "讲义列表网络错误",
      "有理数讲义",
    ],
    [
      "讲义大纲加载失败",
      async () => {
        mockedLectureDetail.mockRejectedValueOnce(new Error("大纲解析失败"));
        await pickStudentAndGoStep2();
        fireEvent.click(screen.getByRole("button", { name: "展开 有理数讲义 的小节目录" }));
      },
      "大纲解析失败",
      "第一节 概念",
    ],
  ] as const)("%s：通过 ErrorRetry 重试恢复", async (_label, setupAndTrigger, errorMsg, recovered) => {
    await setupAndTrigger();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByText(errorMsg)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText(recovered);
  });
});
