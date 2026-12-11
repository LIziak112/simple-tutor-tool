/**
 * 双端统一 6 学科语义色板解析器（学生端课程/作业与教师端班级/待批共用单源）。
 * - 所有颜色值全部通过 `src/styles/themes.css` 的 CSS 变量注入，自动随日光 / 暖纸 / 深夜三皮肤切换；
 * - 契约尚未下发 `subjectCode` 时，通过课程名、简介与考试类型确定性推断，零硬编码随机色。
 */

export type SubjectColorKey =
  | "math"
  | "physics"
  | "chem"
  | "english"
  | "bio"
  | "history"
  | "neutral";

export interface SubjectPaletteSpec {
  readonly key: SubjectColorKey;
  readonly label: string;
  readonly shortLabel: string;
  readonly fgVar: string;
  readonly bgVar: string;
  readonly dotVar: string;
  readonly borderVar: string;
}

export const SUBJECT_PALETTE_LIST: readonly SubjectPaletteSpec[] = [
  {
    key: "math",
    label: "数学",
    shortLabel: "数",
    fgVar: "var(--subj-math-fg)",
    bgVar: "var(--subj-math-bg)",
    dotVar: "var(--subj-math-dot)",
    borderVar: "var(--subj-math-border)",
  },
  {
    key: "physics",
    label: "物理",
    shortLabel: "物",
    fgVar: "var(--subj-physics-fg)",
    bgVar: "var(--subj-physics-bg)",
    dotVar: "var(--subj-physics-dot)",
    borderVar: "var(--subj-physics-border)",
  },
  {
    key: "chem",
    label: "化学",
    shortLabel: "化",
    fgVar: "var(--subj-chem-fg)",
    bgVar: "var(--subj-chem-bg)",
    dotVar: "var(--subj-chem-dot)",
    borderVar: "var(--subj-chem-border)",
  },
  {
    key: "english",
    label: "英语",
    shortLabel: "英",
    fgVar: "var(--subj-english-fg)",
    bgVar: "var(--subj-english-bg)",
    dotVar: "var(--subj-english-dot)",
    borderVar: "var(--subj-english-border)",
  },
  {
    key: "bio",
    label: "生物",
    shortLabel: "生",
    fgVar: "var(--subj-bio-fg)",
    bgVar: "var(--subj-bio-bg)",
    dotVar: "var(--subj-bio-dot)",
    borderVar: "var(--subj-bio-border)",
  },
  {
    key: "history",
    label: "文史",
    shortLabel: "文",
    fgVar: "var(--subj-history-fg)",
    bgVar: "var(--subj-history-bg)",
    dotVar: "var(--subj-history-dot)",
    borderVar: "var(--subj-history-border)",
  },
  {
    key: "neutral",
    label: "综合",
    shortLabel: "综",
    fgVar: "var(--subj-neutral-fg)",
    bgVar: "var(--subj-neutral-bg)",
    dotVar: "var(--subj-neutral-dot)",
    borderVar: "var(--subj-neutral-border)",
  },
] as const;

const SUBJECT_PALETTE_MAP = new Map<SubjectColorKey, SubjectPaletteSpec>(
  SUBJECT_PALETTE_LIST.map((spec) => [spec.key, spec]),
);

const NEUTRAL_PALETTE = SUBJECT_PALETTE_MAP.get("neutral")!;

interface SubjectMatcher {
  readonly key: Exclude<SubjectColorKey, "neutral">;
  readonly pattern: RegExp;
}

const SUBJECT_MATCHERS: readonly SubjectMatcher[] = [
  {
    key: "math",
    pattern:
      /数学|微积分|线代|线性代数|概率|几何|代数|函数|数列|导数|math|calculus|algebra|geometry/i,
  },
  {
    key: "physics",
    pattern: /物理|力学|电磁|光学|热学|动量|电路|physics|mechanics/i,
  },
  {
    key: "chem",
    pattern: /化学|有机|无机|氧化还原|平衡|元素|chem|chemistry/i,
  },
  {
    key: "english",
    pattern:
      /英语|英文|词汇|阅读理解|完形|雅思|托福|语法|english|ielts|toefl/i,
  },
  {
    key: "bio",
    pattern: /生物|遗传|细胞|生态|基因|光合|biology|bio\b/i,
  },
  {
    key: "history",
    pattern:
      /语文|古诗|文言|作文|申论|历史|近代史|古代史|世界史|政治|地理|哲学|文学|history|chinese|literature/i,
  },
];

export function isSubjectColorKey(value: unknown): value is SubjectColorKey {
  return (
    typeof value === "string" &&
    SUBJECT_PALETTE_MAP.has(value as SubjectColorKey)
  );
}

export function getSubjectPalette(key: SubjectColorKey): SubjectPaletteSpec {
  return SUBJECT_PALETTE_MAP.get(key) ?? NEUTRAL_PALETTE;
}

export function resolveCourseSubjectKey(input: {
  readonly name: string;
  readonly description?: string | null | undefined;
  readonly examType?: string | null | undefined;
  readonly override?: SubjectColorKey | null | undefined;
}): SubjectColorKey {
  if (input.override && isSubjectColorKey(input.override)) {
    return input.override;
  }
  const haystack = [input.name, input.examType ?? "", input.description ?? ""]
    .join(" ")
    .trim();
  if (!haystack) return "neutral";
  for (const matcher of SUBJECT_MATCHERS) {
    if (matcher.pattern.test(haystack)) {
      return matcher.key;
    }
  }
  return "neutral";
}

export function resolveCourseSubjectPalette(input: {
  readonly name: string;
  readonly description?: string | null | undefined;
  readonly examType?: string | null | undefined;
  readonly override?: SubjectColorKey | null | undefined;
}): SubjectPaletteSpec {
  return getSubjectPalette(resolveCourseSubjectKey(input));
}
