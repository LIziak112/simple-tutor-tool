import "katex/dist/katex.min.css";

import { cn } from "cn";
import { type ComponentProps, memo } from "react";
import type { Components } from "react-markdown";
import {
  DirectiveContainerHost,
  DirectiveLeafHost,
  DirectiveTextHost,
} from "./directives/directive-host";
import { QuestionViewProvider } from "./directives/question-view";
import type { DirectiveTelemetryInfo } from "./directives/session-context";
import { DirectiveSessionProvider } from "./directives/session-context";
import { renderMarkdownCached } from "./render-cache";
import { sanitizeImageSrc } from "./sanitize";

/**
 * <RichMarkdown source>（T1.8）：Markdown/DSL v2 统一渲染入口。
 *
 * 管线（与 packages/md-dsl 解析器同一套 remark 插件，保证解析口径一致；
 * 插件清单见 pipeline.ts 单一来源）：
 *   remarkParse → remark-frontmatter → remark-math → remark-gfm → remark-directive
 *   → remarkBlank（[[…]] → blank 指令）→ remarkDirectiveHost（指令 → 宿主标签）
 *   → rehype-katex（公式）→ rehype-sanitize（自定义 schema：放行 KaTeX 输出与
 *     指令宿主标签，清除 script/事件属性/javascript: 协议）→ rehypeSanitizeMediaUrls
 *
 * KaTeX 的 CSS/字体经上方 css 导入随 Vite 本地打包（禁 CDN）。
 * 基础 Markdown 元素排版样式见 src/index.css 的 .rich-markdown 段。
 */

// 自定义宿主标签（directive-container 等）不在 react-markdown Components
// 类型（JSX.IntrinsicElements）的键集合内；以变量合并传入，避开对象字面量的
// 多余属性检查。宿主组件内部只读 node.properties，不依赖 DOM 属性透传。
const TABLE_BLOCK = /(?:^[^\S\n]*\|.*(?:\n|$))+/gm;
const IMAGE = /!\[[^\]]*\]\([^)]*\)/g;
const DISPLAY_MATH = /\$\$([\s\S]+?)\$\$/g;
const DIRECTIVE_FENCE_LINE =
  /^[^\S\n]*:{3,}(?:[a-zA-Z][a-zA-Z0-9_-]*(?:\[[^\]\n]*\])?(?:\{[^}\n]*\})?)?[^\S\n]*\n?/gm;
const EXTERNAL_HREF_RE = new RegExp("^(?:https?:)?/" + "/", "i");

export function compactInlineSource(md: string): string {
  return md
    .replace(TABLE_BLOCK, "[表格]\n")
    .replace(IMAGE, "[图]")
    .replace(DISPLAY_MATH, (_, body: string) => `$${body.trim()}$`)
    .replace(DIRECTIVE_FENCE_LINE, "");
}

function RichMarkdownLink({
  node: _node,
  href,
  children,
  ...props
}: ComponentProps<"a"> & { node?: unknown }) {
  if (typeof href === "string" && EXTERNAL_HREF_RE.test(href.trim())) {
    return (
      <a {...props} href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }
  return (
    <a {...props} href={href}>
      {children}
    </a>
  );
}

function RichMarkdownImage({
  node: _node,
  src,
  alt,
  ...props
}: ComponentProps<"img"> & { node?: unknown }) {
  const safeSrc = typeof src === "string" ? sanitizeImageSrc(src) : null;
  if (safeSrc === null) return null;
  const resolved = safeSrc.startsWith("blobs/") ? `/${safeSrc}` : safeSrc;
  return <img {...props} src={resolved} alt={alt ?? ""} />;
}

const directiveHostComponents: Components = {
  a: RichMarkdownLink,
  img: RichMarkdownImage,
  "directive-container": DirectiveContainerHost,
  "directive-leaf": DirectiveLeafHost,
  "directive-text": DirectiveTextHost,
};

export interface RichMarkdownProps {
  /** Markdown 原文（DSL v2：指令 + 数学 + GFM + frontmatter） */
  source: string;
  /** 追加到根容器的样式类 */
  className?: string;
  /**
   * 指令交互遥测回调（T4.0b directive_interact 埋点）：折叠开/合、steps 揭晓
   * 都经会话上下文的 telemetry 子命名空间下发到各指令组件，组件只报
   * {name, index(文档全局序号), action, step?}——归属哪个 scope/宿主由本回调
   * 的提供方（页面层）决定；缺省不收集（教师端预览等场景）。本组件是会话
   * 上下文的内层 Provider：只覆盖 telemetry，外层（题卡）提供的 fill 作答
   * 状态原样穿透（T7.3）。
   */
  onDirectiveTelemetry?: ((event: DirectiveTelemetryInfo) => void) | undefined;
  /**
   * 指令展开回调（T2.10 兼容别名，仅 open 方向）：内部映射为
   * onDirectiveTelemetry 的 action=open；与 onDirectiveTelemetry 同时提供时
   * 以后者为准（新回调信息量是旧回调的严格超集）。
   */
  onDirectiveExpand?:
    | ((info: { name: string; index: number }) => void)
    | undefined;
  /**
   * 题块占位模式（2026-10 讲练一体，教师语境）：true 时 ::::question 块渲染
   * 为只读占位卡（题号/题型/难度 + 「内容请在题库编辑」+ 可折叠原文）——教师
   * 预览 lesson 讲义时用；缺省 false 照常渲染题面（题目编辑抽屉等既有消费方
   * 零变化）。学生端 markdown 永不含题块，本模式仅教师路径触达。
   */
  questionPlaceholder?: boolean | undefined;
  /**
   * 单行收敛形态（错题本紧凑行等行内预览）：块级公式收敛为行内、图片与
   * 表格降级为「[图]」「[表格]」文本占位、指令围栏标记剥离（内容保留），
   * 根容器 line-clamp 收敛为单行（超出省略）。解析与 sanitize 与缺省形态
   * 完全一致，仅 KaTeX 输出改纯 HTML（见 pipeline.ts
   * richMarkdownRehypePluginsCompact：行内读屏语义由 sr-only 摘要承担，
   * 不产 MathML 副本），源文降级见 compactInlineSource。
   */
  compact?: boolean | undefined;
  /**
   * LR-5：题面语义节点键形态——true 时 remark 管线追加 remarkLrNodes，给
   * 块级元素打 data-lr-node（与 questionNodesOf 同一枚举器，键序列跨
   * 「枚举 / 渲染」一致）。默认关闭：只有题面 stem 的顶层渲染显式开启
   * （QuestionSurface），嵌套渲染（选项正文、指令宿主内部）不开启，避免
   * 嵌套块重复计数撞出同名 stem 键。
   */
  lrNodes?: boolean | undefined;
}

/** 相同属性不重复解析；内部指令的上下文与交互状态仍独立更新。 */
export const RichMarkdown = memo(function RichMarkdown({
  source,
  className,
  onDirectiveTelemetry,
  onDirectiveExpand,
  questionPlaceholder,
  compact,
  lrNodes,
}: RichMarkdownProps) {
  // 兼容别名：旧回调只收 open 方向（收起/揭晓是 T4.0b 新增语义，旧回调不感知）
  const telemetry: ((event: DirectiveTelemetryInfo) => void) | null =
    onDirectiveTelemetry ??
    (onDirectiveExpand !== undefined
      ? (event) => {
          if (event.action === "open") {
            onDirectiveExpand({ name: event.name, index: event.index });
          }
        }
      : null);
  // 渲染结果按（管线变体 + 源文）缓存：题卡懒挂载后滚动反复挂载同一题面时
  // 不再重跑 remark→rehype→KaTeX→sanitize（见 render-cache.ts）。
  const body = (
    <DirectiveSessionProvider telemetry={telemetry}>
      {renderMarkdownCached(
        compact === true ? compactInlineSource(source) : source,
        { lrNodes: lrNodes === true, compact: compact === true },
        directiveHostComponents,
      )}
    </DirectiveSessionProvider>
  );
  return (
    <div
      className={cn(
        "rich-markdown",
        compact && "rich-markdown-compact",
        className,
      )}
    >
      {questionPlaceholder === true ? (
        // 占位卡按 sourceRange 从 source 切题块原文（position 经 sanitize 保留）
        <QuestionViewProvider value={{ placeholder: true, source }}>
          {body}
        </QuestionViewProvider>
      ) : (
        body
      )}
    </div>
  );
});
