import { listDirectives, type RegisteredDirective } from "@tutor/contract";
import type rehypeSanitize from "rehype-sanitize";
import { defaultSchema } from "rehype-sanitize";
import { z } from "zod";

/** 清洗 schema 类型：直接从 rehype-sanitize 的入参推导（v6 未在入口导出 Schema 名） */
type SanitizeSchema = NonNullable<Parameters<typeof rehypeSanitize>[0]>;

/**
 * RichMarkdown 的 rehype-sanitize 白名单（T1.8 最大坑位，用 XSS 测试锁定）。
 *
 * 管线顺序：remark → rehype-katex → rehype-sanitize → rehypeSanitizeMediaUrls。
 * 即 KaTeX 输出也要过白名单，必须在 defaultSchema 之上放行 KaTeX 的实际产出，
 * 否则公式排版会被静默剥坏（strut 靠内联 style 控制行高、MathML 靠标签结构表达语义、
 * \sqrt 用 svg/path 画根号——以上均已用 katex.renderToString 实测确认）。
 *
 * 同时保持危险内容被清除：script/onerror 等事件属性不在白名单、
 * javascript: 协议被 protocols 拦截、协议相对外链与相对路径穿越由
 * rehypeSanitizeMediaUrls 拦截、原始 HTML 在 remark-rehype 阶段已被丢弃
 * （未开 allowDangerousHtml）。sanitize 是纵深防御的第二层。
 */

/** 指令宿主标签（remarkDirectiveHost 注入的 hName，见 remark-directive-host.ts） */
const DIRECTIVE_HOST_TAGS = [
  "directive-container",
  "directive-leaf",
  "directive-text",
] as const;

/**
 * KaTeX MathML 输出涉及的标签（htmlAndMathml 模式）。
 * 列表覆盖 KaTeX 文档声明的全部 MathML 标签，未知表达式也不致剥坏结构。
 */
const KATEX_MATHML_TAGS = [
  "math",
  "semantics",
  "annotation",
  "annotation-xml",
  "mrow",
  "mi",
  "mn",
  "mo",
  "ms",
  "mtext",
  "mspace",
  "mfrac",
  "msqrt",
  "mroot",
  "mstyle",
  "merror",
  "mpadded",
  "mphantom",
  "mfenced",
  "menclose",
  "msub",
  "msup",
  "msubsup",
  "munder",
  "mover",
  "munderover",
  "mmultiscripts",
  "mtable",
  "mtr",
  "mlabeledtr",
  "mtd",
  "maction",
  "mgroupalign",
  "mprescripts",
] as const;

/** KaTeX \sqrt / 大括号等用内联 SVG 绘制的标签 */
const KATEX_SVG_TAGS = ["svg", "path", "g", "line", "rect", "use"] as const;

/** MathML 标签上实际出现的属性（实测 katex 0.18 输出） */
const KATEX_MATHML_ATTRS = [
  "encoding",
  "xmlns",
  "display",
  "displaystyle",
  "scriptlevel",
  "lspace",
  "rspace",
  "voffset",
  "mathvariant",
  "stretchy",
  "fence",
  "separator",
  "columnalign",
  "columnspacing",
  "rowspacing",
  "rowalign",
  "notation",
  "open",
  "close",
  "width",
  "height",
  "depth",
] as const;

/** KaTeX 内联 SVG 上出现的属性 */
const KATEX_SVG_ATTRS = [
  "viewBox",
  "preserveAspectRatio",
  "xmlns",
  "width",
  "height",
  "d",
  "fill",
  "stroke",
  "strokeWidth",
  "points",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
] as const;

/** 四个宿主语义属性与注册表 schema 属性同源合并，仅用于指令宿主。 */
export function deriveDirectiveHostAttrs(
  directives: readonly RegisteredDirective[],
): string[] {
  const attrs = new Set(["directive", "dclass", "index", "dindex"]);
  for (const definition of directives) {
    if (definition.attrs instanceof z.ZodObject) {
      for (const key of Object.keys(definition.attrs.shape)) attrs.add(key);
    }
  }
  return [...attrs];
}

/** id/class 的上游宿主处理不变，不改变 sanitize 的 clobber 与协议规则。 */
export const DIRECTIVE_HOST_ATTRS = deriveDirectiveHostAttrs(listDirectives());

function buildMathmlAttributes(): Record<string, string[]> {
  const entries: Record<string, string[]> = {};
  for (const tag of KATEX_MATHML_TAGS) {
    entries[tag] = [...KATEX_MATHML_ATTRS];
  }
  for (const tag of KATEX_SVG_TAGS) {
    entries[tag] = [...KATEX_SVG_ATTRS];
  }
  return entries;
}

/** RichMarkdown 专用清洗 schema */
export const richMarkdownSanitizeSchema: SanitizeSchema = {
  ...defaultSchema,
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    ...DIRECTIVE_HOST_TAGS,
    ...KATEX_MATHML_TAGS,
    ...KATEX_SVG_TAGS,
  ],
  attributes: {
    ...defaultSchema.attributes,
    // 全局放行 class（KaTeX 的 katex/mord/strut 等大量样式类）、内联 style
    // （strut 高度与垂直对齐）与 aria 标注。style 仅由可信管线产出（rehype-katex），
    // 原始 HTML 已在上游被丢弃，不会把用户输入的 style 放进来。
    "*": [
      ...(defaultSchema.attributes?.["*"] ?? []),
      "className",
      "style",
      "aria-hidden",
      "aria-label",
      // 题面语义节点键（LR-5）：remark-lr-nodes 产出，measureQuestionSurface
      // 采集进底图布局证据——值是 questionNodeKeySchema 格式的枚举键。
      // 两种拼写都放行：hProperties 经 remark-rehype 原样合并（连字键），
      // sanitize 白名单按 property-information 名匹配（驼峰键）
      "data-lr-node",
      "dataLrNode",
    ],
    ...buildMathmlAttributes(),
    "directive-container": [...DIRECTIVE_HOST_ATTRS],
    "directive-leaf": [...DIRECTIVE_HOST_ATTRS],
    "directive-text": [...DIRECTIVE_HOST_ATTRS],
    // GFM 任务列表复选框（checked/disabled 由 remark-gfm 生成，不可交互属预期）
    input: [
      ...new Set([
        ...(defaultSchema.attributes?.input ?? []),
        "type",
        "checked",
        "disabled",
      ]),
    ],
  },
  protocols: {
    ...defaultSchema.protocols,
    // src（::image 的图片路径等）只允许 http/https 与安全的站内相对路径（blobs/…），
    // javascript: 等危险协议被拦截；协议相对 URL 与路径穿越在 rehypeSanitizeMediaUrls 二次拦截
    src: [
      ...new Set([...(defaultSchema.protocols?.src ?? []), "http", "https"]),
    ],
  },
};

const UNSAFE_SRC_CHARS_RE = /[\u0000-\u001f\u007f\\]/;
const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function hasDotTraversalSegment(pathValue: string): boolean {
  for (const segment of pathValue.split("/")) {
    if (segment === "." || segment === "..") return true;
  }
  return false;
}

/**
 * 校验并归一化媒体 src：
 * - 允许 http/https 绝对 URL，以及不含 `.` / `..` 穿越段的站内路径（如 blobs/…、media/…）；
 * - 拒绝空串、控制字符、反斜杠、协议相对外链（双斜杠前缀）、非 http(s) 协议及 URL 编码路径穿越。
 */
export function sanitizeImageSrc(rawSrc: string): string | null {
  const trimmed = rawSrc.trim();
  if (trimmed.length === 0 || UNSAFE_SRC_CHARS_RE.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith("/" + "/")) {
    return null;
  }
  if (EXPLICIT_SCHEME_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return null;
      }
      if (parsed.hostname.length === 0) {
        return null;
      }
      return trimmed;
    } catch {
      return null;
    }
  }
  const pathPart = trimmed.split(/[?#]/, 1)[0] ?? "";
  if (pathPart.length === 0 || hasDotTraversalSegment(pathPart)) {
    return null;
  }
  let current = pathPart;
  for (let pass = 0; pass < 2; pass += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (
      UNSAFE_SRC_CHARS_RE.test(decoded) ||
      decoded.startsWith("/" + "/") ||
      hasDotTraversalSegment(decoded)
    ) {
      return null;
    }
    if (decoded === current) break;
    current = decoded;
  }
  return trimmed;
}

interface HastNodeLike {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNodeLike[];
}

/**
 * rehype-sanitize 之后二次收紧媒体 src：拦截无显式协议前缀的协议相对外链与
 * `blobs/../../` 等路径穿越，非法时剥除 properties.src 使下游组件失败关闭。
 */
export function rehypeSanitizeMediaUrls() {
  return (tree: HastNodeLike) => {
    const visit = (node: HastNodeLike): void => {
      if (node.properties !== undefined && "src" in node.properties) {
        const raw = node.properties.src;
        if (typeof raw !== "string" || sanitizeImageSrc(raw) === null) {
          delete node.properties.src;
        }
      }
      if (node.children !== undefined) {
        for (const child of node.children) {
          visit(child);
        }
      }
    };
    visit(tree);
  };
}
