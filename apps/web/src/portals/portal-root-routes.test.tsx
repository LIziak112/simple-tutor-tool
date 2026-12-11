import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { StudentMeData, TeacherInfo } from "@tutor/contract";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { PortalHost } from "./PortalHost";
import { PORTALS, type PortalId } from "./registry";

vi.mock("@/features/student/use-learner-bindings", () => ({
  useLearnerBindings: vi.fn(),
}));
vi.mock("@/features/ink/use-ink-profiles", () => ({
  useBindInkProfiles: vi.fn(),
}));

const PORTAL_ROOT_PATHS: Record<PortalId, string> = {
  student: "/s",
  teacher: "/t",
  personal: "/p",
  admin: "/a",
};

const CLASS_STUDENT: StudentMeData = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "测试学生",
  loginName: "stu_demo",
  linkEnabled: true,
  passwordEnabled: true,
  accountKind: "class",
};

const CLASS_ADMIN_TEACHER: TeacherInfo = {
  id: "22222222-2222-4222-8222-222222222222",
  loginName: "admin_teacher",
  isAdmin: true,
  accountKind: "class",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const PERSONAL_STUDENT: StudentMeData = {
  id: "33333333-3333-4333-8333-333333333333",
  displayName: "个人学习者",
  loginName: "personal_demo",
  linkEnabled: false,
  passwordEnabled: true,
  accountKind: "personal",
};

const PERSONAL_TEACHER: TeacherInfo = {
  id: "44444444-4444-4444-8444-444444444444",
  loginName: "personal_demo",
  isAdmin: false,
  accountKind: "personal",
  createdAt: "2026-01-01T00:00:00.000Z",
};

function stubPortalFetch(mode: "anonymous" | PortalId) {
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const { pathname } = new URL(rawUrl, "http://localhost");

    if (pathname === "/api/public/config") {
      return Response.json({
        ok: true,
        data: {
          registrationOpen: false,
          personalRegistrationOpen: false,
          needsSetup: false,
          pwaEnabled: false,
        },
      });
    }

    if (pathname === "/api/public/session") {
      return Response.json({
        ok: true,
        data: {
          teacher:
            mode === "teacher" || mode === "admin"
              ? CLASS_ADMIN_TEACHER
              : mode === "personal"
                ? PERSONAL_TEACHER
                : null,
          student:
            mode === "student"
              ? CLASS_STUDENT
              : mode === "personal"
                ? PERSONAL_STUDENT
                : null,
        },
      });
    }

    if (pathname === "/api/public/personal/session/check") {
      return Response.json({
        ok: true,
        data:
          mode === "personal"
            ? { student: PERSONAL_STUDENT, teacher: PERSONAL_TEACHER }
            : null,
      });
    }

    if (pathname === "/api/student/me") {
      if (mode === "student") {
        return Response.json({ ok: true, data: CLASS_STUDENT });
      }
      if (mode === "personal") {
        return Response.json({ ok: true, data: PERSONAL_STUDENT });
      }
      return Response.json(
        {
          ok: false,
          error: "UNAUTHORIZED",
          message: "请先登录",
        },
        { status: 401 },
      );
    }

    if (pathname === "/api/teacher/me") {
      if (mode === "teacher" || mode === "admin") {
        return Response.json({ ok: true, data: CLASS_ADMIN_TEACHER });
      }
      if (mode === "personal") {
        return Response.json({ ok: true, data: PERSONAL_TEACHER });
      }
      return Response.json(
        {
          ok: false,
          error: "UNAUTHORIZED",
          message: "请先登录",
        },
        { status: 401 },
      );
    }

    if (pathname === "/api/student/ai/queue-summary") {
      return Response.json({
        ok: true,
        data: { pendingCount: 0, processingCount: 0, unreadReplyCount: 0 },
      });
    }

    if (pathname === "/api/teacher/marks/pending") {
      return Response.json({ ok: true, data: { marks: [] } });
    }

    if (pathname === "/api/admin/overview") {
      return Response.json({
        ok: true,
        data: {
          teacherCount: 1,
          studentCount: 1,
          courseCount: 0,
          lectureCount: 0,
          attemptCount: 0,
          sharedFileCount: 0,
          dbBytes: 4096,
        },
      });
    }

    return Response.json({
      ok: true,
      data: {
        items: [],
        folders: [],
        courses: [],
        lectures: [],
        assignments: [],
        records: [],
        questions: [],
        students: [],
      },
    });
  });
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="portal-root-location">
      {location.pathname + location.search}
    </output>
  );
}

function renderAppAt(entry: string, mode: "anonymous" | PortalId) {
  stubPortalFetch(mode);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[entry]}>
        <PortalHost>
          <LocationProbe />
          <App />
        </PortalHost>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("四大门户根路径契约（/s、/t、/p、/a 零 404）", () => {
  it("覆盖 PORTALS 注册表全部门户根路径", () => {
    expect(Object.keys(PORTALS).sort()).toEqual(
      Object.keys(PORTAL_ROOT_PATHS).sort(),
    );
  });

  it.each([
    ["student", "/s", "/s/login?returnTo=%2Fs"],
    ["teacher", "/t", "/t/login?returnTo=%2Ft"],
    ["personal", "/p", "/p/login?returnTo=%2Fp%2Flearn%2Fhome"],
    ["admin", "/a", "/t/login?returnTo=%2Fa"],
  ] as const)(
    "匿名访问 %s 门户根路径 %s 进入对应登录守卫而非 404",
    async (_portal, rootPath, expectedLoginLocation) => {
      renderAppAt(rootPath, "anonymous");

      await waitFor(() => {
        expect(screen.getByTestId("portal-root-location")).toHaveTextContent(
          expectedLoginLocation,
        );
      });
      expect(screen.queryByText("页面不存在")).not.toBeInTheDocument();
    },
  );

  it.each([
    ["student", "/s", "/s/home", "学生端导航"],
    ["teacher", "/t", "/t/library", "教师端导航"],
    ["personal", "/p", "/p/learn/home", "个人学习导航"],
    ["admin", "/a", "/a", "系统管理工作台"],
  ] as const)(
    "已认证访问 %s 门户根路径 %s 进入对应业务门户壳层而非 404",
    async (portal, rootPath, expectedLandingPath, expectedLandmark) => {
      renderAppAt(rootPath, portal);

      await waitFor(() => {
        expect(screen.getByTestId("portal-root-location")).toHaveTextContent(
          expectedLandingPath,
        );
      });
      if (portal === "admin") {
        expect(await screen.findByText(expectedLandmark)).toBeInTheDocument();
      } else {
        expect(
          await screen.findByRole("navigation", { name: expectedLandmark }),
        ).toBeInTheDocument();
      }
      expect(screen.queryByText("页面不存在")).not.toBeInTheDocument();
    },
  );
});
