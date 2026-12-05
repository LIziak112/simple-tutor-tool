import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { StudentMeData } from "@tutor/contract";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { useStudentMe } from "@/features/auth/student-auth";
import {
  type PortalRuntime,
  usePortalRuntime,
} from "@/features/runtime/portal-runtime";
import { useLearnerBindings } from "@/features/student/use-learner-bindings";
import {
  bindLearnerSession,
  currentLearnerSession,
  getLearnerSessionEpoch,
} from "@/lib/learner-session-epoch";
import { act, cleanup, render, waitFor } from "@/test/render-with-portal";
import { PortalHost } from "./PortalHost";

afterEach(() => {
  cleanup();
  bindLearnerSession(null);
  vi.unstubAllGlobals();
});

it("ABA新lease使门户运行时换代并中止旧信号，学习者会话代际与账号归属隔离", async () => {
  const a: StudentMeData = {
    id: "11111111-1111-4111-8111-111111111111",
    displayName: "甲",
    loginName: "a",
    accountKind: "class",
    passwordEnabled: false,
    linkEnabled: true,
  };
  const b: StudentMeData = {
    ...a,
    id: "22222222-2222-4222-8222-222222222222",
    displayName: "乙",
    loginName: "b",
  };
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  cache.setQueryData(["student", "me"], a);
  const send = vi.fn<typeof fetch>(
    async () => new Response(JSON.stringify({ ok: true, data: a })),
  );
  vi.stubGlobal("fetch", send);
  let runtime: PortalRuntime | undefined;
  function Probe() {
    const me = useStudentMe().data;
    runtime = usePortalRuntime();
    useLearnerBindings(me);
    return null;
  }
  const view = render(
    <QueryClientProvider client={cache}>
      <MemoryRouter initialEntries={["/s/home"]}>
        <PortalHost>
          <Probe />
        </PortalHost>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(currentLearnerSession()?.studentId).toBe(a.id),
  );
  const oldRuntime = runtime;
  if (!oldRuntime) throw new Error("缺少初始门户运行时");
  const initialEpoch = getLearnerSessionEpoch();

  act(() => {
    cache.setQueryData(["student", "me"], b);
    cache.setQueryData(["student", "me"], a);
  });
  await waitFor(() => expect(runtime).not.toBe(oldRuntime));
  if (!runtime) throw new Error("缺少新门户运行时");
  expect(runtime.clients).not.toBe(oldRuntime.clients);
  expect(oldRuntime.signal.aborted).toBe(true);
  expect(runtime.signal.aborted).toBe(false);
  expect(currentLearnerSession()).toEqual({
    origin: location.origin,
    studentId: a.id,
  });
  send.mockClear();
  await expect(oldRuntime.clients.fetchStudentMe()).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(send).not.toHaveBeenCalled();
  await expect(runtime.clients.fetchStudentMe()).resolves.toEqual(a);
  expect(send).toHaveBeenCalledTimes(1);

  act(() => {
    cache.setQueryData(["student", "me"], b);
  });
  await waitFor(() =>
    expect(currentLearnerSession()?.studentId).toBe(b.id),
  );
  expect(getLearnerSessionEpoch()).toBeGreaterThan(initialEpoch);

  const epochAtB = getLearnerSessionEpoch();
  bindLearnerSession(null);
  expect(currentLearnerSession()).toBeNull();
  expect(getLearnerSessionEpoch()).toBe(epochAtB + 1);

  view.unmount();
  cache.clear();
});
