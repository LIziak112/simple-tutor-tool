import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { V22OfflineRescueBanner } from "@/features/ink/V22OfflineRescueBanner";
import * as rescueProbe from "@/kernel/v22-offline-rescue-probe";
import { createHttpRuntime } from "@/portals/clients/http-runtime";
import { createV22ClientServices } from "@/portals/clients/v22-client-services";
import { PortalHost, isV22Runtime } from "@/portals/PortalHost";
import { createSubjectScope } from "@/portals/subject-scope";

const ORIGINAL_FETCH = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function setV22Meta(enabled: boolean) {
  const existing = document.querySelector('meta[name="ownclass-runtime"]');
  if (existing) existing.remove();
  if (enabled) {
    const meta = document.createElement("meta");
    meta.name = "ownclass-runtime";
    meta.content = "v2.2";
    document.head.appendChild(meta);
  }
}

function renderAt(path: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <PortalHost>
          <App />
        </PortalHost>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("v2.2 single-session PortalHost and read-only bridge", () => {
  beforeEach(() => {
    setV22Meta(true);
  });

  afterEach(() => {
    setV22Meta(false);
    globalThis.fetch = ORIGINAL_FETCH;
    vi.restoreAllMocks();
  });

  it("renders HomePage on / in v2.2 mode with server time and zero /api/*/me calls", async () => {
    expect(isV22Runtime()).toBe(true);
    const seenUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes("/api/health") || url.includes("/api/public/health")) {
        return jsonResponse({
          ok: true,
          data: {
            status: "ok",
            time: "2026-12-21T08:00:00.000Z",
            storageLayout: "v2.2-dual-db-dual-pool",
            runtime: "ownclass-v2.2",
          },
        });
      }
      if (url.includes("/api/public/config")) {
        return jsonResponse({
          ok: true,
          data: {
            pwaEnabled: false,
            publicUrl: "http://127.0.0.1:8080",
            storageLayout: "v2.2-dual-db-dual-pool",
            runtime: "ownclass-v2.2",
          },
        });
      }
      if (url.endsWith("/session/public")) {
        return jsonResponse({
          ok: true,
          data: {
            authenticated: false,
            actor: null,
            teacherStatus: {
              hasTeacher: true,
              registrationOpen: false,
              personalRegistrationOpen: false,
            },
          },
        });
      }
      return jsonResponse({ ok: true, data: {} });
    }) as typeof globalThis.fetch;

    renderAt("/");

    await waitFor(() => {
      expect(screen.getByText(/OwnClass/)).toBeTruthy();
    });
    expect(seenUrls.some((u) => u.includes("/api/student/me"))).toBe(false);
    expect(seenUrls.some((u) => u.includes("/api/teacher/me"))).toBe(false);
  });

  it("deduplicates concurrent /session/public calls for personal single-session actor", async () => {
    let sessionPublicCalls = 0;
    let lastLoginBody: Record<string, unknown> | null = null;
    const mockFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/session/public")) {
          sessionPublicCalls += 1;
          return jsonResponse({
            ok: true,
            data: {
              authenticated: true,
              actor: {
                id: "p_admin_01",
                space: "personal_p_admin_01",
                role: "personal",
                isAdmin: true,
                loginName: "owner_01",
                displayName: "管理员一号",
                linkEnabled: false,
                passwordEnabled: true,
                createdAt: "2026-01-01T00:00:00.000Z",
              },
              teacherStatus: {
                hasTeacher: true,
                registrationOpen: false,
                personalRegistrationOpen: false,
              },
            },
          });
        }
        if (url.endsWith("/space/session")) {
          lastLoginBody = JSON.parse(String(init?.body ?? "{}"));
          return jsonResponse({
            id: "p_admin_01",
            space: "personal_p_admin_01",
            role: "personal",
            isAdmin: true,
            authMode: "personal_fallback",
          });
        }
        if (url.endsWith("/portal/query")) {
          return jsonResponse({
            ok: true,
            data: {
              teacherCount: 2,
              activeTeacherCount: 2,
              studentCount: 5,
              attemptCount: 10,
              sharedFileCount: 1,
              registrationOpen: false,
            },
          });
        }
        return jsonResponse({ ok: false, error: "NOT_FOUND", message: "missing" }, 404);
      },
    );

    const scope = createSubjectScope(
      { type: "student", id: "unconfirmed" },
      mockFetch as typeof globalThis.fetch,
    );
    const svc = createV22ClientServices(createHttpRuntime(scope));

    const [stu, tea] = await Promise.all([
      svc.fetchStudentMe(),
      svc.fetchTeacherMe(),
    ]);
    expect(sessionPublicCalls).toBe(1);
    expect(stu.accountKind).toBe("personal");
    expect(tea.accountKind).toBe("personal");
    expect(tea.isAdmin).toBe(true);
    expect(stu.id).toBe(tea.id);

    // loginTeacher omits hardcoded role so personal-only admins can sign in
    const loggedIn = await svc.loginTeacher({
      loginName: "owner_01",
      password: "Password#2026",
    });
    expect(lastLoginBody).not.toBeNull();
    expect(lastLoginBody).not.toHaveProperty("role");
    expect(loggedIn.isAdmin).toBe(true);

    const ov = await svc.fetchAdminOverview();
    expect(ov.teacherCount).toBe(2);
  });

  it("propagates 409 TEACHER_LOGIN_REQUIRED and 429 LOCKED as ApiError", async () => {
    let callCount = 0;
    const mockFetch = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return jsonResponse(
          {
            ok: false,
            error: "TEACHER_LOGIN_REQUIRED",
            message: "存在多个同名学生账号，请补充任课老师的登录名",
          },
          409,
        );
      }
      return jsonResponse(
        {
          ok: false,
          error: "LOCKED",
          message: "尝试次数过多，已暂时锁定，请约 10 分钟后再试",
        },
        429,
      );
    });

    const scope = createSubjectScope(
      { type: "student", id: "unconfirmed" },
      mockFetch as typeof globalThis.fetch,
    );
    const svc = createV22ClientServices(createHttpRuntime(scope));

    await expect(
      svc.loginStudentApi({ loginName: "重名生", password: "secret" }),
    ).rejects.toMatchObject({
      code: "TEACHER_LOGIN_REQUIRED",
      status: 409,
    });

    await expect(
      svc.loginStudentApi({ loginName: "重名生", password: "secret" }),
    ).rejects.toMatchObject({
      code: "LOCKED",
      status: 429,
    });
  });

  it("renders V22OfflineRescueBanner only when legacy rescued items exist", async () => {
    type RescueReportMock = Awaited<
      ReturnType<typeof rescueProbe.probeLegacyOfflineInkStoresReadOnly>
    >;
    const spy = vi
      .spyOn(rescueProbe, "probeLegacyOfflineInkStoresReadOnly")
      .mockResolvedValueOnce({
        legacyDbFound: false,
        principalId: "s_1",
        syncableItems: [],
        localOnlyItems: [],
        skippedTombstonedItems: [],
      } as unknown as RescueReportMock)
      .mockResolvedValueOnce({
        legacyDbFound: true,
        principalId: "s_1",
        syncableItems: [{ itemId: "sync_1" }],
        localOnlyItems: [{ itemId: "red_1" }],
        skippedTombstonedItems: [],
      } as unknown as RescueReportMock);

    const { rerender, queryByText } = render(
      <V22OfflineRescueBanner principalId="s_1" spaceId="cls_1" />,
    );
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(queryByText(/检测到本机存有旧版离线手写草稿/)).toBeNull();

    rerender(<V22OfflineRescueBanner principalId="s_2" spaceId="cls_1" />);
    await waitFor(() => {
      expect(
        screen.getByText(/检测到本机存有旧版离线手写草稿 1 项、本机红笔订正 1 项/),
      ).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: "导出本机红笔订正记录" })).toBeTruthy();
  });
});
