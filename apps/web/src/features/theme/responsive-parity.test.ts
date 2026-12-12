// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_HOME_PINNED_CARDS,
  selectPinnedShelf,
  sortByPinnedOrder,
} from "@/features/courses/course-pin-store";
import {
  resolveCourseSubjectPalette,
  SUBJECT_PALETTE_LIST,
} from "@/features/theme/subject-palette";
import { buildPortalNavGroups, resolveBottomTabs } from "@/portals/nav-config";

const REQUIRED_THEMES = [
  { name: "light", selector: /\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/ },
  { name: "paper", selector: /\[data-theme="paper"\]\s*\{([\s\S]*?)\n\}/ },
  { name: "dark", selector: /\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/ },
] as const;

type Rgba = readonly [number, number, number, number];

function parseColor(raw: string): Rgba {
  const s = raw.trim();
  if (s.startsWith("#")) {
    const h = s.slice(1);
    return [
      Number.parseInt(h.slice(0, 2), 16),
      Number.parseInt(h.slice(2, 4), 16),
      Number.parseInt(h.slice(4, 6), 16),
      1,
    ];
  }
  const m = s.match(
    /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/,
  );
  if (!m) throw new Error(`Unsupported color token: ${raw}`);
  return [
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
    m[4] !== undefined ? Number(m[4]) : 1,
  ];
}

function composite(fg: Rgba, bg: Rgba): Rgba {
  const a = fg[3];
  return [
    fg[0] * a + bg[0] * (1 - a),
    fg[1] * a + bg[1] * (1 - a),
    fg[2] * a + bg[2] * (1 - a),
    1,
  ];
}

function relativeLuminance([r, g, b]: Rgba): number {
  const linear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrastRatio(fgRaw: string, bgRaw: string, cardRaw: string): number {
  const card = parseColor(cardRaw);
  const bg = parseColor(bgRaw);
  const bgEff = bg[3] < 1 ? composite(bg, card) : bg;
  const fg = parseColor(fgRaw);
  const fgEff = fg[3] < 1 ? composite(fg, bgEff) : fg;
  const l1 = relativeLuminance(fgEff);
  const l2 = relativeLuminance(bgEff);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("responsive & design-system structural invariants", () => {
  it("defines unified --brand*, --grade-red-*, and all 7 --subj-* token families in all 3 themes with WCAG AA (>= 4.5:1) contrast and zero duplicate --accent-brand-* tokens", () => {
    const candidate = resolve(process.cwd(), "src/styles/themes.css");
    const cssPath = existsSync(candidate)
      ? candidate
      : resolve(process.cwd(), "apps/web/src/styles/themes.css");
    const css = readFileSync(cssPath, "utf8");
    expect(css).not.toContain("--accent-brand");

    for (const theme of REQUIRED_THEMES) {
      const match = css.match(theme.selector);
      const body = match?.[1];
      expect(body, `Missing theme block ${theme.name}`).toBeDefined();
      const vars: Record<string, string> = {};
      for (const line of (body ?? "").split("\n")) {
        const vm = line.match(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/);
        if (vm?.[1] && vm[2]) vars[vm[1]] = vm[2].trim();
      }
      const card = vars["--card"];
      expect(card, `${theme.name} missing --card`).toBeDefined();

      const pairs: readonly (readonly [string, string, string])[] = [
        ["brand-fg on brand", "--brand-fg", "--brand"],
        ["brand-text on brand-soft", "--brand-text", "--brand-soft"],
        ["brand-text on card", "--brand-text", "--card"],
        ["grade-red on grade-red-soft", "--grade-red", "--grade-red-soft"],
        ["grade-red on card", "--grade-red", "--card"],
        ...SUBJECT_PALETTE_LIST.map(
          (spec) =>
            [
              `subj-${spec.key}-fg on subj-${spec.key}-bg`,
              `--subj-${spec.key}-fg`,
              `--subj-${spec.key}-bg`,
            ] as const,
        ),
      ];

      for (const [label, fgKey, bgKey] of pairs) {
        const fg = vars[fgKey];
        const bg = vars[bgKey];
        expect(fg, `${theme.name} missing ${fgKey}`).toBeDefined();
        expect(bg, `${theme.name} missing ${bgKey}`).toBeDefined();
        if (!fg || !bg || !card) continue;
        const ratio = contrastRatio(fg, bg, card);
        expect(
          ratio,
          `${theme.name} ${label} contrast ${ratio.toFixed(2)}:1 < 4.5`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("enforces unique bottomTabOrder and at most 4 mobile bottom tabs per portal view", () => {
    const scenarios = [
      { portal: "student", view: "learning", accountKind: "class" },
      { portal: "teacher", view: "management", accountKind: "class" },
      { portal: "personal", view: "learning", accountKind: "personal" },
      { portal: "personal", view: "management", accountKind: "personal" },
      { portal: "admin", view: "management", accountKind: "class" },
    ] as const;

    for (const s of scenarios) {
      const groups = buildPortalNavGroups(s.portal, s.view, s.accountKind);
      const tagged = groups
        .flatMap((g) => g.items)
        .filter((item) => item.bottomTabOrder !== undefined);
      expect(
        tagged.length,
        `${s.portal}/${s.view} declares ${tagged.length} bottomTabOrder items (> 4)`,
      ).toBeLessThanOrEqual(4);
      const orders = tagged.map((t) => t.bottomTabOrder);
      expect(
        new Set(orders).size,
        `${s.portal}/${s.view} has duplicate bottomTabOrder: ${orders.join(",")}`,
      ).toBe(orders.length);

      const tabs = resolveBottomTabs(groups);
      expect(tabs.length).toBeLessThanOrEqual(4);
    }
  });

  it("maps 6 diverse courses to distinct subject keys and aligns home shelf order with workbench sort order", () => {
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

    const pins = ["c4", "c6"];
    const { shelfItems, explicitPinnedCount, hasOverflow } = selectPinnedShelf(
      courses,
      pins,
    );
    expect(shelfItems).toHaveLength(MAX_HOME_PINNED_CARDS);
    expect(explicitPinnedCount).toBe(2);
    expect(hasOverflow).toBe(true);
    expect(shelfItems.map((c) => c.id)).toEqual(["c4", "c6", "c1"]);
    expect(
      sortByPinnedOrder(courses, pins)
        .slice(0, MAX_HOME_PINNED_CARDS)
        .map((c) => c.id),
    ).toEqual(["c4", "c6", "c1"]);
  });
});
