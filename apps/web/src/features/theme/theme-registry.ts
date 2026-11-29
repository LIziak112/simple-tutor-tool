/**
 * 声明式主题注册表（v9 可扩展皮肤底座）：
 * - 新增任何皮肤只需在本表追加 1 项并在 `src/styles/themes.css` 增加对应 `[data-theme="xxx"]` 块，零业务组件改动。
 * - `paperSurface` 与壳层背景彻底解耦，保证任何暗色/暖纸皮肤下手写墨水清晰且与 PNG 导出一致。
 */

export type ThemeId = "light" | "paper" | "dark";

export interface ThemeSpec {
  readonly id: ThemeId;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly colorScheme: "light" | "dark";
  readonly paperSurface: string;
  readonly metaThemeColor: string;
  readonly previewSwatches: {
    readonly shell: string;
    readonly canvas: string;
    readonly ink: string;
  };
}

export const THEME_STORAGE_KEY = "ownclass.theme.v1";
export const DEFAULT_THEME_ID: ThemeId = "light";

const LIGHT_THEME_SPEC: ThemeSpec = {
  id: "light",
    label: "日光纸墨",
    shortLabel: "日光",
    description: "清爽高对比白纸黑墨，适合明亮教室与日常办公",
    colorScheme: "light",
    paperSurface: "#FFFFFF",
    metaThemeColor: "#F3F4F6",
  previewSwatches: {
    shell: "#F3F4F6",
    canvas: "#FFFFFF",
    ink: "#18181B",
  },
};

export const THEME_REGISTRY: readonly ThemeSpec[] = [
  LIGHT_THEME_SPEC,
  {
    id: "paper",
    label: "暖纸焙墨",
    shortLabel: "暖纸",
    description: "低蓝光微暖护眼纸面，适合长时间讲义阅读与刷题",
    colorScheme: "light",
    paperSurface: "#FDFBF7",
    metaThemeColor: "#F2EFE9",
    previewSwatches: {
      shell: "#F2EFE9",
      canvas: "#FAF8F4",
      ink: "#2C241D",
    },
  },
  {
    id: "dark",
    label: "深夜反白",
    shortLabel: "深夜",
    description: "深邃暗色工作台，手写演算区自动保持柔和浅纸底",
    colorScheme: "dark",
    paperSurface: "#F1EFE9",
    metaThemeColor: "#0B0D11",
    previewSwatches: {
      shell: "#0B0D11",
      canvas: "#111318",
      ink: "#F1F5F9",
    },
  },
] as const;

const THEME_MAP = new Map<string, ThemeSpec>(
  THEME_REGISTRY.map((spec) => [spec.id, spec]),
);

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && THEME_MAP.has(value);
}

export function resolveThemeSpec(value: unknown): ThemeSpec {
  if (isThemeId(value)) {
    const found = THEME_MAP.get(value);
    if (found) return found;
  }
  return LIGHT_THEME_SPEC;
}

export function readStoredThemeId(): ThemeId {
  if (typeof window === "undefined") return DEFAULT_THEME_ID;
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeId(raw) ? raw : DEFAULT_THEME_ID;
  } catch {
    return DEFAULT_THEME_ID;
  }
}

export function applyThemeToDocument(themeId: ThemeId): ThemeSpec {
  const spec = resolveThemeSpec(themeId);
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.dataset.theme = spec.id;
    root.classList.toggle("dark", spec.colorScheme === "dark");
    root.style.colorScheme = spec.colorScheme;
    const meta = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    );
    if (meta) {
      meta.setAttribute("content", spec.metaThemeColor);
    }
  }
  return spec;
}
