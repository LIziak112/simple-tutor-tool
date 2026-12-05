import type { ReactNode } from "react";
import { prefetchStudentQueries } from "@/features/auth/student-prefetch";
import {
  type PortalRuntime,
  PortalRuntimeProvider,
} from "@/features/runtime/portal-runtime";
import type { ApiServices } from "@/features/runtime/ports/api-services";
import { resolveTeacherLanding } from "@/features/students/teacher-landing";
import { defaultClientServices } from "@/portals/clients/default-services";
import { portalCapabilitiesOf } from "@/portals/registry";
import { createPortalRoutes } from "@/portals/routes";
import * as apiMockSeam from "./api-mock-seam";

/** 测试显式注入现有 mock 接缝；生产代码没有缺省宿主/缺省端口。 */
export const testClientServices: ApiServices = {
  ...defaultClientServices,
  ...apiMockSeam,
};

export function createTestRuntime(
  overrides: Partial<PortalRuntime> = {},
): PortalRuntime {
  return {
    portal: "student",
    view: "learning",
    subject: { type: "student", id: "test" },
    accountKind: "class",
    clients: testClientServices,
    routes: createPortalRoutes("student"),
    capabilities: portalCapabilitiesOf("student", "class"),
    capabilitiesFor: portalCapabilitiesOf,
    signal: new AbortController().signal,
    teacherLandingAfterAuth: async (teacher, _cache, confirmation) => {
      const routes = overrides.routes ?? createPortalRoutes("student");
      if (!confirmation.isCurrent()) return routes.management("students");
      if (teacher.accountKind === "personal") return routes.learning("home");
      const landing = await resolveTeacherLanding(
        routes,
        overrides.clients ?? testClientServices,
      );
      return confirmation.isCurrent() ? landing : routes.management("students");
    },
    prefetchStudentAfterAuth: (student, cache) => {
      void prefetchStudentQueries(
        cache,
        overrides.clients ?? testClientServices,
        portalCapabilitiesOf("student", student.accountKind).assignments,
      );
    },
    ...overrides,
  };
}

export function TestPortalProvider({
  children,
  runtime = createTestRuntime(),
}: {
  children: ReactNode;
  runtime?: PortalRuntime;
}) {
  return (
    <PortalRuntimeProvider runtime={runtime}>{children}</PortalRuntimeProvider>
  );
}

export const testPortalRoutes = createPortalRoutes("student");
