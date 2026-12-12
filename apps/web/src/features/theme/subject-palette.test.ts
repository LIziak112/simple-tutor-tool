// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  getSubjectPalette,
  isSubjectColorKey,
  resolveCourseSubjectKey,
  resolveCourseSubjectPalette,
  SUBJECT_PALETTE_LIST,
} from "./subject-palette";

describe("subject-palette", () => {
  it("resolves all 6 subjects deterministically from course metadata", () => {
    expect(resolveCourseSubjectKey({ name: "高三数学一轮复习" })).toBe("math");
    expect(resolveCourseSubjectKey({ name: "初一上", description: "有理数与数轴" })).toBe("math");
    expect(resolveCourseSubjectKey({ name: "电磁学与力学专题" })).toBe("physics");
    expect(resolveCourseSubjectKey({ name: "有机化学推断" })).toBe("chem");
    expect(resolveCourseSubjectKey({ name: "高考英语阅读与写作" })).toBe("english");
    expect(resolveCourseSubjectKey({ name: "遗传与细胞代谢" })).toBe("bio");
    expect(resolveCourseSubjectKey({ name: "中国近代史专题" })).toBe("history");
  });

  it("prefers explicit override over keyword inference", () => {
    expect(
      resolveCourseSubjectKey({
        name: "高三数学冲刺班",
        override: "physics",
      }),
    ).toBe("physics");
  });

  it("falls back to neutral when no subject keyword matches", () => {
    expect(
      resolveCourseSubjectKey({
        name: "秋季综合素养提升班",
        description: null,
        examType: null,
      }),
    ).toBe("neutral");
  });

  it("exposes valid CSS variable tokens for every palette entry without type casts", () => {
    expect(isSubjectColorKey("unknown")).toBe(false);
    expect(isSubjectColorKey("__proto__")).toBe(false);
    for (const item of SUBJECT_PALETTE_LIST) {
      expect(isSubjectColorKey(item.key)).toBe(true);
      const spec = getSubjectPalette(item.key);
      expect(spec.fgVar).toMatch(/^var\(--subj-[a-z]+-fg\)$/);
      expect(spec.bgVar).toMatch(/^var\(--subj-[a-z]+-bg\)$/);
      expect(spec.dotVar).toMatch(/^var\(--subj-[a-z]+-dot\)$/);
      expect(spec.borderVar).toMatch(/^var\(--subj-[a-z]+-border\)$/);
    }
    expect(resolveCourseSubjectPalette({ name: "微积分基础" }).label).toBe("数学");
  });
});
