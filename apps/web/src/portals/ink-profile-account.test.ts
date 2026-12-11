import { expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-response";
import { resolveInkProfileAccount } from "./ink-profile-account";
import { createPortalRoutes } from "./routes";

it("个人管理手写页只读取管理主体，个人学习页只读取学习主体", async () => {
  const clients = {
    fetchTeacherMe: vi.fn(async () => ({ id: "teacher" })),
    fetchStudentMe: vi.fn(async () => ({ id: "student" })),
    fetchPublicSession: vi.fn<() => Promise<{ teacher: { id: string } | null; student: { id: string } | null }>>(async () => ({ teacher: null, student: null })),
  };
  expect(
    await resolveInkProfileAccount(
      createPortalRoutes("personal"),
      "/p/manage/settings/ink-feel",
      clients,
    ),
  ).toEqual({ role: "teacher", id: "teacher" });
  expect(clients.fetchStudentMe).not.toHaveBeenCalled();
  expect(clients.fetchPublicSession).not.toHaveBeenCalled();
  expect(
    await resolveInkProfileAccount(
      createPortalRoutes("personal"),
      "/p/learn/settings/ink-feel",
      clients,
    ),
  ).toEqual({ role: "student", id: "student" });
});
it("个人学习会话失效不借管理Cookie继续配置，独立 /dev/ink-feel 走零 401 公开快照探测", async () => {
  const clients = {
    fetchTeacherMe: vi.fn(async () => ({ id: "teacher" })),
    fetchStudentMe: vi.fn(async () => {
      throw new ApiError("UNAUTHORIZED", "请登录", 401);
    }),
    fetchPublicSession: vi.fn<() => Promise<{ teacher: { id: string } | null; student: { id: string } | null }>>(async () => ({ teacher: null, student: null })),
  };
  await expect(
    resolveInkProfileAccount(
      createPortalRoutes("personal"),
      "/p/learn/settings/ink-feel",
      clients,
    ),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(clients.fetchTeacherMe).not.toHaveBeenCalled();

  clients.fetchStudentMe.mockClear();
  expect(
    await resolveInkProfileAccount(
      createPortalRoutes("student"),
      "/dev/ink-feel",
      clients,
    ),
  ).toBeNull();
  expect(clients.fetchPublicSession).toHaveBeenCalledTimes(1);
  expect(clients.fetchStudentMe).not.toHaveBeenCalled();
  expect(clients.fetchTeacherMe).not.toHaveBeenCalled();

  clients.fetchPublicSession.mockResolvedValueOnce({
    teacher: { id: "teacher-pub" },
    student: null,
  });
  expect(
    await resolveInkProfileAccount(
      createPortalRoutes("student"),
      "/dev/ink-feel",
      clients,
    ),
  ).toEqual({ role: "teacher", id: "teacher-pub" });
});
