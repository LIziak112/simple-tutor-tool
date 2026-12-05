import {
  aiPolicyOverrideDataSchema,
  aiTeacherSettingsDataSchema,
} from "@tutor/contract";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createV3RouteTestEnv,
  type V3RouteTestEnv,
} from "@/test/v3-route-test-env";

const teacherAiSettingsShellSchema = z.object({
  ok: z.literal(true),
  data: aiTeacherSettingsDataSchema,
});
const kvRowSchema = z.object({ value_json: z.string() });

let env: V3RouteTestEnv;

beforeEach(async () => {
  env = await createV3RouteTestEnv(["student-route"]);
});

afterEach(() => {
  env.close();
  vi.unstubAllGlobals();
});

describe("v3 真实路由联调（AI 设置）", { timeout: 30_000 }, () => {
  it("教师 AI 设置按正式契约默认读取，部分更新与 KV 一致", async () => {
    const settings = "/api/teacher/ai/settings";
    const headers = { "content-type": "application/json", cookie: env.teacherCookie };
    const initial = teacherAiSettingsShellSchema.parse(
      await (await env.app.request(settings, { headers })).json(),
    ).data;
    expect(initial).toMatchObject({ defaultMode: "open_study", promptsGuided: null });

    const save = async (body: object) => teacherAiSettingsShellSchema.parse(
      await (await env.app.request(settings, {
        method: "PUT", headers, body: JSON.stringify(body),
      })).json(),
    ).data;
    const first = await save({ defaultMode: "guided_only", baseUpdatedAt: initial.updatedAt });
    const second = await save({ promptsGuided: "合成模板", baseUpdatedAt: first.updatedAt });
    expect(second).toMatchObject({ defaultMode: "guided_only", promptsGuided: "合成模板" });

    const row = kvRowSchema.parse(env.db.prepare(
      `SELECT value_json FROM host_kv_prefs
       WHERE namespace_id = ? AND scope_id = '__ns__' AND pref_key = 'ai_settings'`,
    ).get(env.namespaceId));
    expect(aiTeacherSettingsDataSchema.parse(JSON.parse(row.value_json))).toEqual(second);
    const refetched = await env.app.request(settings, { headers });
    expect(teacherAiSettingsShellSchema.parse(await refetched.json()).data).toEqual(second);
  });

  it("历史局部设置可以读回，无效存量数据采用仅完成后可用", async () => {
    const writeLegacy = env.db.prepare(
      `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
       VALUES (?, '__ns__', 'ai_settings', ?, '2026-11-18T00:00:00.000Z')
       ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json=excluded.value_json`,
    );
    const read = async () => teacherAiSettingsShellSchema.parse(
      await (await env.app.request("/api/teacher/ai/settings", {
        headers: { cookie: env.teacherCookie },
      })).json(),
    ).data;
    writeLegacy.run(env.namespaceId, JSON.stringify({ promptsGuided: "历史模板" }));
    expect(await read()).toMatchObject({ defaultMode: "open_study", promptsGuided: "历史模板" });
    for (const invalid of [{ unknown: true }, { promptsGuided: 4 }, { defaultMode: "unknown" }]) {
      writeLegacy.run(env.namespaceId, JSON.stringify(invalid));
      expect((await read()).defaultMode).toBe("post_submit_only");
    }

    for (const defaultMode of ["open_study", "guided_only", "post_submit_only"]) {
      writeLegacy.run(env.namespaceId, JSON.stringify({
        allowStudentAi: false, defaultMode, promptsOpen: "原开放模板",
      }));
      expect(await read()).toMatchObject({
        defaultMode: "post_submit_only", promptsOpen: "原开放模板",
      });
    }

    writeLegacy.run(env.namespaceId, JSON.stringify({
      allowStudentAi: false, defaultMode: "open_study", promptsOpen: "原开放模板",
    }));
    const save = async (changes: object) => teacherAiSettingsShellSchema.parse(
      await (await env.app.request("/api/teacher/ai/settings", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie: env.teacherCookie },
        body: JSON.stringify(changes),
      })).json(),
    ).data;
    const promptsOnly = await save({
      promptsGuided: "新版启发模板", baseUpdatedAt: (await read()).updatedAt,
    });
    expect(promptsOnly).toMatchObject({
      defaultMode: "post_submit_only", promptsOpen: "原开放模板", promptsGuided: "新版启发模板",
    });
    const enabled = await save({ defaultMode: "open_study", baseUpdatedAt: promptsOnly.updatedAt });
    expect(enabled).toMatchObject({
      defaultMode: "open_study", promptsOpen: "原开放模板", promptsGuided: "新版启发模板",
    });
    expect(await read()).toEqual(enabled);
  });

  it("教师设置拒绝学生会话，本班学生覆盖返回正式回执", async () => {
    const studentCookie = env.studentCookie("student-route");
    expect((await env.app.request("/api/teacher/ai/settings", {
      headers: { cookie: studentCookie },
    })).status).toBe(401);

    const path = "/api/teacher/students/student-route/ai-policy";
    const headers = { "content-type": "application/json", cookie: env.teacherCookie };
    const response = await env.app.request(path, {
      method: "PUT", headers, body: JSON.stringify({ mode: "post_submit_only" }),
    });
    const contract = z.object({ ok: z.literal(true), data: aiPolicyOverrideDataSchema });
    const saved = contract.parse(await response.json()).data;
    expect(saved).toEqual({
      mode: "post_submit_only", resolution: { usable: false, reason: "student_closed" },
    });
    expect(contract.parse(await (await env.app.request(path, { headers })).json()).data).toEqual(saved);
  });
});
