import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { StudentMeData } from "@tutor/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindLearnerSession,
  currentLearnerSession,
  getLearnerSessionEpoch,
} from "@/lib/learner-session-epoch";
import { act, renderHook, waitFor } from "@/test/render-with-portal";
import {
  useApplyStudentAuthed,
  useLogoutStudent,
  useStudentLinkLogin,
} from "./student-auth";

/**
 * 学生登录/登出的学习者会话代际接线：
 * - 登录身份与当前学习者会话不同 → 立即切换绑定并推进 epoch 代际；
 * - 同账号重登不推进代际；登出统一解绑会话并推进代际。
 */

vi.mock("@/test/api-mock-seam", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/test/api-mock-seam")>()),
  loginStudentByLinkApi: vi.fn(),
  logoutStudentApi: vi.fn(async () => ({ ok: true })),
  fetchStudentAssignmentsApi: vi.fn(async () => ({ assignments: [] })),
  fetchStudentCoursesApi: vi.fn(async () => ({ courses: [] })),
  fetchStudentLecturesApi: vi.fn(async () => ({ lectures: [] })),
}));

import {
  fetchStudentAssignmentsApi,
  fetchStudentCoursesApi,
  fetchStudentLecturesApi,
  loginStudentByLinkApi,
} from "@/test/api-mock-seam";

const linkMock = vi.mocked(loginStudentByLinkApi);

const ME_A: StudentMeData = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "学生甲",
  loginName: "stu-a",
  linkEnabled: true,
  passwordEnabled: false,
  accountKind: "class",
};
const ME_B: StudentMeData = {
  ...ME_A,
  id: "44444444-4444-4444-8444-444444444444",
  displayName: "学生乙",
  loginName: "stu-b",
};

function renderAuthHooks() {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return {
    logout: renderHook(() => useLogoutStudent(), { wrapper }).result,
    linkLogin: renderHook(() => useStudentLinkLogin(), { wrapper }).result,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  bindLearnerSession(null);
  linkMock.mockReset();
});

afterEach(() => {
  bindLearnerSession(null);
});

describe("登录成功路径的学习者会话代际接线", () => {
  it("登录另一学生：推进 epoch 代际并立即切换到新学生", async () => {
    bindLearnerSession({
      origin: window.location.origin,
      studentId: ME_A.id,
    });
    const epochBefore = getLearnerSessionEpoch();
    linkMock.mockResolvedValue(ME_B);
    const hooks = renderAuthHooks();
    await act(async () => {
      await hooks.linkLogin.current.mutateAsync("t");
    });
    await waitFor(() => expect(hooks.linkLogin.current.isSuccess).toBe(true));
    expect(getLearnerSessionEpoch()).toBe(epochBefore + 1);
    expect(currentLearnerSession()).toEqual({
      origin: window.location.origin,
      studentId: ME_B.id,
    });
  });

  it("同账号重登（专属链接重进）：不推进代际，会话维持不变", async () => {
    bindLearnerSession({
      origin: window.location.origin,
      studentId: ME_A.id,
    });
    const epochBefore = getLearnerSessionEpoch();
    linkMock.mockResolvedValue(ME_A);
    const hooks = renderAuthHooks();
    await act(async () => {
      await hooks.linkLogin.current.mutateAsync("t");
    });
    await waitFor(() => expect(hooks.linkLogin.current.isSuccess).toBe(true));
    expect(getLearnerSessionEpoch()).toBe(epochBefore);
    expect(currentLearnerSession()).toEqual({
      origin: window.location.origin,
      studentId: ME_A.id,
    });
  });

  it("登出成功 → bindLearnerSession(null)（会话解绑并推进代际）", async () => {
    bindLearnerSession({
      origin: window.location.origin,
      studentId: ME_A.id,
    });
    const epochBefore = getLearnerSessionEpoch();
    const hooks = renderAuthHooks();
    await act(async () => {
      await hooks.logout.current.mutateAsync();
    });
    await waitFor(() => expect(hooks.logout.current.isSuccess).toBe(true));
    expect(currentLearnerSession()).toBeNull();
    expect(getLearnerSessionEpoch()).toBe(epochBefore + 1);
  });
});

describe("登录预取遵循门户能力", () => {
  it.each(["personal", "class"] as const)(
    "%s 账号只预取已开放的功能",
    async (accountKind) => {
      const client = new QueryClient();
      const wrapper = ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useApplyStudentAuthed(), { wrapper });
      await act(async () => {
        await result.current({ ...ME_A, accountKind });
      });
      await waitFor(() => {
        expect(fetchStudentCoursesApi).toHaveBeenCalledTimes(1);
        expect(fetchStudentLecturesApi).toHaveBeenCalledTimes(1);
      });
      if (accountKind === "personal") {
        expect(fetchStudentAssignmentsApi).not.toHaveBeenCalled();
      } else {
        expect(fetchStudentAssignmentsApi).toHaveBeenCalledTimes(1);
      }
      client.clear();
    },
  );
});
