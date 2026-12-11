import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createOwnClassV3Server } from "@ownclass/server";
import type Database from "better-sqlite3";
import { vi } from "vitest";

const teacherRowSchema = z.object({
  account_id: z.string().min(1),
  namespace_id: z.string().min(1),
});

function cookieFrom(response: Response, name: string): string {
  const raw = response.headers.get("set-cookie") ?? "";
  const match = new RegExp(`(?:^|[,;]\\s*)${name}=([^;]+)`).exec(raw);
  const token = match?.[1];
  if (token === undefined || token.length === 0) {
    throw new Error(`响应未设置 ${name} Cookie`);
  }
  return `${name}=${token}`;
}

type V3Server = ReturnType<typeof createOwnClassV3Server>;

export interface V3RouteTestEnv {
  readonly app: V3Server["app"];
  readonly db: Database.Database;
  readonly namespaceId: string;
  readonly teacherCookie: string;
  studentCookie(studentId: string): string;
  close(): void;
}

export async function createV3RouteTestEnv(
  studentIds: readonly string[],
): Promise<V3RouteTestEnv> {
  const root = mkdtempSync(join(tmpdir(), "ownclass-v3-route-"));
  const server = createOwnClassV3Server({
    databasePath: join(root, "ownclass-v3.sqlite"),
    blobDir: join(root, "blobs"),
    backupDir: join(root, "backups"),
  });
  const setup = await server.app.request("/api/public/teacher/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      loginName: "teacher",
      password: "route-pass-v3",
    }),
  });
  if (setup.status !== 201) {
    throw new Error(`教师测试账号初始化失败（HTTP ${setup.status}）`);
  }
  const teacherCookie = cookieFrom(setup, "tutor_session");
  const db = server.handle.app.kernel.store.db;
  const teacher = teacherRowSchema.parse(
    db
      .prepare(
        "SELECT account_id, namespace_id FROM host_accounts WHERE role = 'teacher' LIMIT 1",
      )
      .get(),
  );
  const nowIso = "2026-10-16T00:00:00.000Z";
  const expiresAt = "2099-01-01T00:00:00.000Z";
  const insertStudent = db.prepare(
    `INSERT INTO host_students
      (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const [index, studentId] of studentIds.entries()) {
    insertStudent.run(
      studentId,
      teacher.namespace_id,
      `联调学生${index + 1}`,
      `route-login-hash-${index}-${studentId}`,
      expiresAt,
      nowIso,
    );
  }
  return {
    app: server.app,
    db,
    namespaceId: teacher.namespace_id,
    teacherCookie,
    studentCookie(studentId: string): string {
      if (!studentIds.includes(studentId)) {
        throw new Error(`未知测试学生：${studentId}`);
      }
      const session = server.sessionStore.createSession({
        subjectType: "student",
        subjectId: studentId,
        namespaceId: teacher.namespace_id,
      });
      return `tutor_student_session=${session.token}`;
    },
    close(): void {
      server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Forward browser-relative fetch calls into the in-memory Hono app. */
export function installV3FetchStub(
  env: V3RouteTestEnv,
  cookie: string,
): void {
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const url = new URL(raw, "http://localhost/");
      const headers = new Headers(
        input instanceof Request ? input.headers : undefined,
      );
      new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
      headers.set("cookie", cookie);
      if (!headers.has("sec-fetch-site")) {
        headers.set("sec-fetch-site", url.origin === "http://localhost" ? "same-origin" : "cross-site");
      }
      return env.app.request(url.pathname + url.search, {
        ...init,
        headers,
      });
    },
  );
}
