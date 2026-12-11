import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MAX_HOME_PINNED_CARDS,
  selectPinnedShelf,
} from "@/features/student/course-pin-store";
import { resolveCourseSubjectPalette } from "@/features/theme/subject-palette";

const SIX_SUBJECT_KEYS = [
  "math",
  "physics",
  "chem",
  "english",
  "bio",
  "history",
] as const;

describe("PR-08 responsive & design-system parity", () => {
  it("defines brand, grade-red, and all 6 subject token families in themes.css", () => {
    const css = readFileSync(
      new URL("../../styles/themes.css", import.meta.url),
      "utf8",
    );

    expect(css).toContain("--accent-brand:");
    expect(css).toContain("--grade-red:");
    for (const key of SIX_SUBJECT_KEYS) {
      expect(css).toContain(`--subj-${key}-fg:`);
      expect(css).toContain(`--subj-${key}-bg:`);
      expect(css).toContain(`--subj-${key}-dot:`);
    }
  });

  it("maps 6 diverse courses to distinct subject keys and caps home shelf to 3 cards", () => {
    const courses = [
      { id: "c1", name: "高三数学一轮复习" },
      { id: "c2", name: "高三物理电磁学" },
      { id: "c3", name: "有机化学推断专项" },
      { id: "c4", name: "英语阅读与写作精讲" },
      { id: "c5", name: "生物遗传规律强化" },
      { id: "c6", name: "中国近代史核心脉络" },
    ];

    const keys = new Set(
      courses.map((c) => resolveCourseSubjectPalette({ name: c.name }).key),
    );
    expect(keys.size).toBe(6);

    const { shelfItems, explicitPinnedCount, hasOverflow } = selectPinnedShelf(
      courses,
      ["c4", "c6"],
    );
    expect(shelfItems).toHaveLength(MAX_HOME_PINNED_CARDS);
    expect(explicitPinnedCount).toBe(2);
    expect(hasOverflow).toBe(true);
    expect(shelfItems.map((c) => c.id)).toEqual(["c4", "c6", "c1"]);
  });
});
