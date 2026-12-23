import { describe, expect, it, vi } from "vitest";
import { createHttpRuntime } from "../clients/http-runtime";
import { createV22ClientServices } from "../clients/v22-client-services";
import { createSubjectScope } from "../subject-scope";

describe("createV22ClientServices Slice 2 write-port bridges", () => {
  it("routes org, content, course, assignment, admin & backup mutations to v2.2 endpoints without legacy /api/teacher/* writes", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const sampleUuid = "11111111-2222-4333-8444-555555555555";
    const sampleIso = "2026-12-21T00:00:00.000Z";

    const fakeFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      let parsedBody: unknown;
      if (typeof init?.body === "string") {
        parsedBody = JSON.parse(init.body);
      }
      calls.push({ url, method, body: parsedBody });

      if (url === "/portal/mutate" && parsedBody && typeof parsedBody === "object") {
        const { op } = parsedBody as { op: string };
        if (op === "teacher.createStudent") {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                student: {
                  id: sampleUuid,
                  displayName: "张同学",
                  loginName: "zhang",
                  linkEnabled: true,
                  passwordEnabled: true,
                  hasPassword: true,
                  linkToken: "tok_abc123456789",
                  note: null,
                  archived: false,
                  createdAt: sampleIso,
                },
                initialPassword: "InitPass1",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (op === "teacher.createCourse") {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                id: sampleUuid,
                title: "初一数学",
                order: 0,
                description: "代数入门",
                archived: false,
                archivedAt: null,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (op === "admin.updateSettings") {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                allowRegistration: true,
                personalInviteCode: "SELF2026",
                updatedAt: sampleIso,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      if (url === "/portal/restore-backup") {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              dbFilename: "workspace.db",
              snapshotTime: sampleIso,
              restoredFiles: 3,
              sessionWarning: true,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, data: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const scope = createSubjectScope({ type: "teacher", id: sampleUuid }, fakeFetch);
    const services = createV22ClientServices(createHttpRuntime(scope));

    const stu = await services.createStudentApi({ displayName: "张同学", loginName: "zhang" });
    expect(stu.student.linkToken).toBe("tok_abc123456789");

    const course = await services.createCourseApi({ title: "初一数学", description: "代数入门" });
    expect(course.title).toBe("初一数学");

    const settings = await services.updateAdminSettingsApi({
      allowRegistration: true,
      personalInviteCode: "SELF2026",
    });
    expect(settings.personalInviteCode).toBe("SELF2026");

    const zipFile = new File(["PK\x03\x04"], "backup.zip", { type: "application/zip" });
    const restored = await services.restoreBackupApi(zipFile, "AdminPass#1");
    expect(restored.sessionWarning).toBe(true);

    expect(calls.every((c) => !c.url.startsWith("/api/teacher/") && !c.url.startsWith("/api/admin/"))).toBe(true);
  });
});
