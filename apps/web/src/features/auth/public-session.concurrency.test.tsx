import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  PublicSessionSnapshot,
  StudentMeData,
  TeacherInfo,
} from "@tutor/contract";
import { describe, expect, it, vi } from "vitest";
import {
  createTestRuntime,
  TestPortalProvider,
  testClientServices,
} from "@/test/portal-fixture";
import { act, renderHook, waitFor } from "@/test/render-with-portal";
import { publicSessionKey, usePublicSession } from "./public-session";
import { useLoginStudent, useLogoutStudent } from "./student-auth";
import { useStudentLinkEntry } from "./use-student-link-entry";

const OLD_STUDENT: StudentMeData = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "旧学生甲",
  loginName: "old_stu",
  linkEnabled: true,
  passwordEnabled: true,
  accountKind: "class",
};

const NEW_STUDENT: StudentMeData = {
  id: "22222222-2222-4222-8222-222222222222",
  displayName: "新学生乙",
  loginName: "new_stu",
  linkEnabled: true,
  passwordEnabled: true,
  accountKind: "class",
};

const OLD_TEACHER: TeacherInfo = {
  id: "33333333-3333-4333-8333-333333333333",
  loginName: "old_teacher",
  isAdmin: false,
  accountKind: "class",
  createdAt: "2026-10-01T00:00:00.000Z",
};

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("PR-D [D2] publicSession concurrency & cache coherency", () => {
  it("slow fetchPublicSession resolving mid-password-login never mutates [role,'me'] or triggers AuthCancelledError, and login/logout atomically sync publicSessionKey", async () => {
    const slowPublic = deferred<PublicSessionSnapshot>();
    const slowLogin = deferred<StudentMeData>();
    const onSuccess = vi.fn();

    const cache = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const clients = {
      ...testClientServices,
      fetchPublicSession: vi.fn((_signal?: AbortSignal) => slowPublic.promise),
      loginStudentApi: vi.fn(() => slowLogin.promise),
      logoutStudentApi: vi.fn(async () => null),
      fetchStudentAssignmentsApi: vi.fn(async () => ({ assignments: [] })),
      fetchStudentCoursesApi: vi.fn(async () => ({ courses: [] })),
      fetchStudentLecturesApi: vi.fn(async () => ({ lectures: [], courses: [] })),
    };
    const runtime = createTestRuntime({ clients });

    const view = renderHook(
      () => ({
        pub: usePublicSession(),
        login: useLoginStudent(),
        logout: useLogoutStudent(),
      }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={cache}>
            <TestPortalProvider runtime={runtime}>
              {children}
            </TestPortalProvider>
          </QueryClientProvider>
        ),
      },
    );

    await waitFor(() =>
      expect(clients.fetchPublicSession).toHaveBeenCalledTimes(1),
    );
    expect(cache.isFetching({ queryKey: publicSessionKey, exact: true })).toBe(
      1,
    );

    let loginPromise!: Promise<StudentMeData>;
    act(() => {
      loginPromise = view.result.current.login.mutateAsync(
        { loginName: "new_stu", password: "Password123!" },
        {
          onSuccess: (data, _vars, confirmation) => {
            confirmation.confirm(() => onSuccess(data));
          },
        },
      );
    });

    await waitFor(() =>
      expect(clients.loginStudentApi).toHaveBeenCalledTimes(1),
    );

    // Slow fetchPublicSession resolves mid-login with OLD_STUDENT + OLD_TEACHER (even ignoring abort signal)
    await act(async () => {
      slowPublic.resolve({ teacher: OLD_TEACHER, student: OLD_STUDENT });
      await Promise.resolve();
    });

    // Now login resolves with NEW_STUDENT -> must succeed with zero AuthCancelledError!
    await act(async () => {
      slowLogin.resolve(NEW_STUDENT);
    });
    await expect(loginPromise).resolves.toEqual(NEW_STUDENT);
    expect(view.result.current.login.error).toBeNull();
    expect(onSuccess).toHaveBeenCalledWith(NEW_STUDENT);
    expect(cache.getQueryData(["student", "me"])).toEqual(NEW_STUDENT);

    // publicSessionKey is atomically updated to reflect the newly logged-in student (and cleared teacher)
    clients.fetchPublicSession.mockResolvedValue({
      teacher: null,
      student: NEW_STUDENT,
    });
    await waitFor(() =>
      expect(cache.getQueryData(publicSessionKey)).toEqual({
        teacher: null,
        student: NEW_STUDENT,
      }),
    );

    // Logout atomically clears student in publicSessionKey
    clients.fetchPublicSession.mockResolvedValue({
      teacher: null,
      student: null,
    });
    await act(async () => {
      await view.result.current.logout.mutateAsync();
    });
    expect(cache.getQueryData(publicSessionKey)).toEqual({
      teacher: null,
      student: null,
    });
  });

  it("slow fetchPublicSession resolving mid-useStudentLinkEntry never interrupts link exchange", async () => {
    const slowPublic = deferred<PublicSessionSnapshot>();
    const slowLink = deferred<StudentMeData>();

    const cache = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const clients = {
      ...testClientServices,
      fetchPublicSession: vi.fn((_signal?: AbortSignal) => slowPublic.promise),
      loginStudentByLinkApi: vi.fn(() => slowLink.promise),
      fetchStudentAssignmentsApi: vi.fn(async () => ({ assignments: [] })),
      fetchStudentCoursesApi: vi.fn(async () => ({ courses: [] })),
      fetchStudentLecturesApi: vi.fn(async () => ({ lectures: [], courses: [] })),
    };
    const runtime = createTestRuntime({ clients });

    // Start publicSession fetch before entering /s/:token (simulating warm navigation from /)
    const probe = renderHook(() => usePublicSession(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={cache}>
          <TestPortalProvider runtime={runtime}>{children}</TestPortalProvider>
        </QueryClientProvider>
      ),
    });
    await waitFor(() =>
      expect(clients.fetchPublicSession).toHaveBeenCalledTimes(1),
    );
    probe.unmount();

    const entry = renderHook(() => useStudentLinkEntry("valid-link-tok-12345"), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={cache}>
          <TestPortalProvider runtime={runtime}>{children}</TestPortalProvider>
        </QueryClientProvider>
      ),
    });

    await waitFor(() =>
      expect(clients.loginStudentByLinkApi).toHaveBeenCalledTimes(1),
    );

    // Slow publicSession resolves mid-link-login
    await act(async () => {
      slowPublic.resolve({ teacher: OLD_TEACHER, student: OLD_STUDENT });
      slowLink.resolve(NEW_STUDENT);
    });

    await waitFor(() => expect(entry.result.current.isPending).toBe(false));
    expect(entry.result.current.isError).toBe(false);
    expect(cache.getQueryData(["student", "me"])).toEqual(NEW_STUDENT);
    expect(cache.getQueryData(publicSessionKey)).toEqual({
      teacher: null,
      student: NEW_STUDENT,
    });
  });
});
