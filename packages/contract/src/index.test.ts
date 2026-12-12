import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { teacherLoginNameSchema } from "./auth";
import {
  apiErrSchema,
  apiOkSchema,
  apiResponseSchema,
  DEVICE_ID_HEADER,
  DEVICE_INFO_HEADER,
  MEMO_OUTBOX_ACCOUNT_HEADER,
  publicConfigDataSchema,
  studentPracticePreferenceSchema,
} from "./index";
import {
  DEVICE_ID_HEADER as LITE_DEVICE_ID_HEADER,
  DEVICE_INFO_HEADER as LITE_DEVICE_INFO_HEADER,
  MEMO_OUTBOX_ACCOUNT_HEADER as LITE_MEMO_OUTBOX_ACCOUNT_HEADER,
  parsePublicConfigData,
  parseStrictPracticePreferenceV1,
  validateTeacherLoginName,
} from "./lite";

describe("@tutor/contract：API 响应壳（占位示例，正式契约在 T1.1 定义）", () => {
  it("成功响应 { ok: true, data } 能解析且 data 原样保留", () => {
    const input = { ok: true, data: { time: "2026-09-26T08:00:00.000Z" } };
    expect(apiOkSchema.parse(input)).toEqual(input);
  });

  it("失败响应要求 UPPER_SNAKE_CODE 错误码与非空说明", () => {
    const parsed = apiErrSchema.parse({
      ok: false,
      error: "NOT_FOUND",
      message: "资源不存在",
    });
    expect(parsed.error).toBe("NOT_FOUND");
    // 小写错误码应被拒绝
    expect(
      apiErrSchema.safeParse({ ok: false, error: "oops", message: "不合法" })
        .success,
    ).toBe(false);
  });

  it("联合响应壳按 ok 字段区分成功/失败，负载缺失时解析失败", () => {
    const ok = apiResponseSchema.parse({ ok: true, data: null });
    expect(ok.ok).toBe(true);
    const err = apiResponseSchema.parse({
      ok: false,
      error: "BAD_REQUEST",
      message: "参数错误",
    });
    expect(err.ok).toBe(false);
    // ok: false 但缺少 error/message，应解析失败
    expect(apiResponseSchema.safeParse({ ok: false }).success).toBe(false);
  });
});

describe("@tutor/contract/lite（零 Zod 单一真相源轻量入口）", () => {
  it("lite.ts 自身不含任何 zod 导入，确保前端首屏引入不拉取 zod 包", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = fs.readFileSync(path.join(here, "lite.ts"), "utf8");
    expect(source).not.toMatch(/from\s+["']zod["']/);
    expect(source).not.toMatch(/import\s*\(\s*["']zod["']\s*\)/);
  });

  it("请求头常量与主入口保持完全同一引用值", () => {
    expect(LITE_DEVICE_ID_HEADER).toBe(DEVICE_ID_HEADER);
    expect(LITE_DEVICE_INFO_HEADER).toBe(DEVICE_INFO_HEADER);
    expect(LITE_MEMO_OUTBOX_ACCOUNT_HEADER).toBe(MEMO_OUTBOX_ACCOUNT_HEADER);
  });

  it("validateTeacherLoginName 与 teacherLoginNameSchema 在边界与错误提示上严格等价", () => {
    const samples = [
      "",
      "a",
      "李",
      "𠮷",
      "𠮷".repeat(17),
      "𠮷".repeat(33),
      "李明",
      "teacher_01-A",
      "x".repeat(32),
      "x".repeat(33),
      " alice",
      "alice ",
      "alice/bob",
      "alice:bob",
      "alice<bob>",
      "张三 老师",
    ];
    for (const sample of samples) {
      const zodRes = teacherLoginNameSchema.safeParse(sample);
      const liteErr = validateTeacherLoginName(sample);
      if (zodRes.success) {
        expect(liteErr).toBeNull();
      } else {
        expect(liteErr).toBe(zodRes.error.issues[0]?.message);
      }
    }
  });

  it("parsePublicConfigData 与 publicConfigDataSchema 在空串与类型边界上严格等价", () => {
    const samples: unknown[] = [
      { pwaEnabled: true, publicUrl: "https://www.ownclass.top" },
      { pwaEnabled: false, publicUrl: "http://localhost:8787" },
      { pwaEnabled: true, publicUrl: "" },
      { pwaEnabled: true },
      { pwaEnabled: "yes", publicUrl: "https://example.com" },
      null,
      [],
    ];
    for (const sample of samples) {
      const zodRes = publicConfigDataSchema.safeParse(sample);
      const liteRes = parsePublicConfigData(sample);
      if (zodRes.success) {
        expect(liteRes).toEqual(zodRes.data);
      } else {
        expect(liteRes).toBeNull();
      }
    }
  });

  it("parseStrictPracticePreferenceV1 与 studentPracticePreferenceSchema 在严格键集与枚举值上严格等价", () => {
    const validSamples: unknown[] = [
      { version: 1, keyboardShortcuts: true },
      { version: 1, keyboardShortcuts: false, layout: "list" },
      {
        version: 1,
        keyboardShortcuts: true,
        layout: "single",
        feedback: "per_question",
      },
      {
        version: 1,
        keyboardShortcuts: false,
        feedback: "after_attempt",
      },
      {
        version: 1,
        keyboardShortcuts: true,
        layout: undefined,
        feedback: undefined,
      },
    ];
    for (const sample of validSamples) {
      const zodRes = studentPracticePreferenceSchema.safeParse(sample);
      expect(zodRes.success).toBe(true);
      if (zodRes.success) {
        expect(parseStrictPracticePreferenceV1(sample)).toEqual(zodRes.data);
      }
    }

    const invalidSamples: unknown[] = [
      null,
      undefined,
      "bad",
      [],
      {},
      { version: 2, keyboardShortcuts: true },
      { version: 1, keyboardShortcuts: "true" },
      { version: 1, keyboardShortcuts: true, layout: "grid" },
      { version: 1, keyboardShortcuts: true, layout: null },
      { version: 1, keyboardShortcuts: true, feedback: "instant" },
      { version: 1, keyboardShortcuts: true, feedback: null },
      { version: 1, keyboardShortcuts: true, unknownKey: 1 },
      { version: 1, keyboardShortcuts: true, autoNextOnChoice: true },
      Object.create(
        { secretExtra: 123 },
        {
          version: { value: 1, enumerable: true },
          keyboardShortcuts: { value: true, enumerable: true },
        },
      ),
    ];
    for (const sample of invalidSamples) {
      const zodRes = studentPracticePreferenceSchema.safeParse(sample);
      expect(zodRes.success).toBe(false);
      expect(() => parseStrictPracticePreferenceV1(sample)).toThrow();
    }
  });
});
