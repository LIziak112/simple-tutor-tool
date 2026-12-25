// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  assignmentSealPreviewRequestSchema, sealExpiredAssignmentRequestSchema,
  type SealExpiredAssignmentRequest, type TeacherAssignment,
} from "@tutor/contract";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it } from "vitest";
import { createHttpRuntime } from "@/portals/clients/http-runtime";
import { createClientServices } from "@/portals/clients/services";
import { createV22ClientServices } from "@/portals/clients/v22-client-services";
import { portalCapabilitiesOf } from "@/portals/registry";
import { createPortalRoutes } from "@/portals/routes";
import { createSubjectScope } from "@/portals/subject-scope";
import { createTestRuntime, TestPortalProvider } from "@/test/portal-fixture";
import AssignmentsPage from "./AssignmentsPage";

const blue = "11111111-1111-4111-8111-111111111111";
const red = "22222222-2222-4222-8222-222222222222";
const first = "a".repeat(64);
const second = "b".repeat(64);
const success = (data: unknown) => Response.json({ ok: true, data });
const assignment = (id: string, title: string): TeacherAssignment => ({
  id, title, courseId: null, courseName: null, dueAt: "2026-10-01T12:00:00.000Z",
  answerRelease: "after_due", locked: true, deleted: false, deletedAt: null,
  createdAt: "2026-09-26T08:00:00.000Z", totalQuestionCount: 1, containsDeletedUnit: false,
  units: [{ unitId: "unit-" + id, title: "一次函数", questionCount: 1, deleted: false }],
  studentCount: 6, rosterStats: { notStarted: 2, inProgress: 3, submitted: 1, graded: 0 },
});

afterEach(cleanup);

function mount(mode: "normal" | "stale" | "lost" | "legacy") {
  const reads: string[] = [];
  const writes: SealExpiredAssignmentRequest[] = [];
  const unexpected: string[] = [];
  const subject = { type: "teacher", id: "teacher_clock" } as const;
  const assignments = [assignment(red, "红卷"), assignment(blue, "蓝卷")];
  const scope = createSubjectScope(subject, async (input, init) => {
    const path = new URL(String(input), "http://localhost").pathname;
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (mode === "legacy") {
      if (path === "/api/teacher/assignments") return success({ assignments });
      if (path === "/api/teacher/courses") return success({ courses: [] });
    } else if (path === "/portal/query" && init?.method === "POST") {
      if (body.op === "teacher.assignments") return success({ assignments });
      if (body.op === "teacher.courses") return success({ courses: [] });
      if (body.op === "teacher.assignmentSealPreview") {
        const { id } = assignmentSealPreviewRequestSchema.parse(body.params);
        reads.push(id);
        const changed = mode === "stale" && reads.length > 1;
        return success({
          id, version: changed ? second : first, eligibleCount: changed ? 1 : 3,
          unstartedCount: 1, extendedCount: changed ? 3 : 1, sealedCount: 1, openCount: 1,
        });
      }
    } else if (path === "/portal/mutate" && init?.method === "POST" &&
        body.op === "teacher.sealExpiredAssignment") {
      const request = sealExpiredAssignmentRequestSchema.parse(body.params);
      writes.push(request);
      if (mode === "lost" && writes.length === 1) throw new TypeError("已发送但回执丢失");
      if (mode === "stale" && request.version === first) {
        return Response.json({ ok: false, error: "ASSIGNMENT_SEAL_STALE", message: "预览已过时" }, { status: 409 });
      }
      return success({ ...request, sealedCount: request.version === second ? 1 : 3 });
    }
    unexpected.push(path + " " + body.op);
    return Response.json({ ok: false, error: "NOT_FOUND", message: "未约定的请求" }, { status: 404 });
  });
  const http = createHttpRuntime(scope);
  const runtime = createTestRuntime({
    portal: "teacher", view: "management", subject, signal: scope.signal,
    routes: createPortalRoutes("teacher"), capabilities: portalCapabilitiesOf("teacher", "class"),
    clients: mode === "legacy" ? createClientServices(http) : createV22ClientServices(http),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <TestPortalProvider runtime={runtime}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/t/assignments"]}><AssignmentsPage /></MemoryRouter>
      </QueryClientProvider>
    </TestPortalProvider>,
  );
  return { reads, writes, unexpected };
}

async function open(title: string) {
  const row = (await screen.findByText(title)).closest("li");
  if (!row) throw new Error("缺少作业卡片");
  fireEvent.click(within(row).getByRole("button", { name: "结束延期窗口" }));
  const dialog = await screen.findByRole("dialog", { name: "结束延期窗口" });
  expect(within(dialog).getByText(title)).toBeVisible();
  await within(dialog).findByRole("button", { name: "确认封存" });
  return within(dialog);
}

it("K07 教师只预览当前作业，取消零写，再打开另一张卷单独读取", async () => {
  const page = mount("normal");
  await screen.findByText("蓝卷");
  expect(page.reads).toEqual([]);
  for (const [title, id] of [["蓝卷", blue], ["红卷", red]] as const) {
    const dialog = await open(title);
    expect(page.reads.at(-1)).toBe(id);
    for (const [label, count] of [
      ["过期可封存", 3], ["其中未开始（按白卷交卷）", 1],
      ["延期仍有效", 1], ["已交卷", 1], ["未到期", 1],
    ] as const) expect(dialog.getByText(label).parentElement).toHaveTextContent(count + " 人");
    expect(dialog.getByText(/封存后无法恢复作答或再延期/)).toBeVisible();
    fireEvent.click(dialog.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(page.writes).toEqual([]);
  }
  expect(page.reads).toEqual([blue, red]);
  expect(page.unexpected).toEqual([]);
});

it("K07 确认时作业状态变化 409，重看新人数后必须再次明确确认", async () => {
  const page = mount("stale");
  const dialog = await open("蓝卷");
  fireEvent.click(dialog.getByRole("button", { name: "确认封存" }));
  expect(await dialog.findByRole("alert")).toHaveTextContent("作业状态已变化");
  expect(dialog.queryByRole("button", { name: /确认封存|重试封存/ })).toBeNull();
  expect(page.reads).toEqual([blue]);
  expect(page.writes).toEqual([{ id: blue, version: first, clientMutationId: expect.any(String) }]);
  fireEvent.click(dialog.getByRole("button", { name: "重新预览" }));
  const confirm = await dialog.findByRole("button", { name: "确认封存" });
  expect(page.reads).toEqual([blue, blue]);
  expect(dialog.getByText("过期可封存").parentElement).toHaveTextContent("1 人");
  expect(dialog.getByText("延期仍有效").parentElement).toHaveTextContent("3 人");
  expect(page.writes).toHaveLength(1);
  fireEvent.click(confirm);
  expect(await dialog.findByText("已封存 1 人的作答。")).toBeVisible();
  expect(page.writes).toHaveLength(2);
  expect(page.writes[1]).toEqual({ id: blue, version: second, clientMutationId: expect.any(String) });
  expect(page.writes[1]?.clientMutationId).not.toBe(page.writes[0]?.clientMutationId);
  expect(page.unexpected).toEqual([]);
});

it("K07 发送后丢回执，教师选择重试才按原作业、版本和操作号重发", async () => {
  const page = mount("lost");
  const dialog = await open("蓝卷");
  fireEvent.click(dialog.getByRole("button", { name: "确认封存" }));
  expect(await dialog.findByRole("alert")).toHaveTextContent("暂时没有收到封存结果");
  expect(page.writes).toEqual([{ id: blue, version: first, clientMutationId: expect.any(String) }]);
  expect(dialog.queryByRole("button", { name: "重新预览" })).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "重试封存" }));
  expect(await dialog.findByText("已封存 3 人的作答。")).toBeVisible();
  expect(page.writes).toEqual([page.writes[0], page.writes[0]]);
  expect(page.reads).toEqual([blue]);
  expect(page.unexpected).toEqual([]);
});

it("K07 旧门户同一作业列表仍可用，不显示或请求 V2.2 封存", async () => {
  const page = mount("legacy");
  expect(await screen.findByText("蓝卷")).toBeVisible();
  expect(screen.getByText("红卷")).toBeVisible();
  expect(screen.queryByRole("button", { name: "结束延期窗口" })).toBeNull();
  expect(page).toEqual({ reads: [], writes: [], unexpected: [] });
});
