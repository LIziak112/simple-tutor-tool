import {
  answerDirective,
  blankDirective,
  boxDirective,
  colDirective,
  columnsDirective,
  type DirectiveDefinition,
  exampleDirective,
  foldDirective,
  getDirective,
  graphDirective,
  groupDirective,
  hintDirective,
  imageDirective,
  itemDirective,
  markDirective,
  materialDirective,
  optionDirective,
  optionsDirective,
  questionDirective,
  refDirective,
  rubricDirective,
  segDirective,
  solutionDirective,
  stepDirective,
  stepsDirective,
  tipDirective,
  variantDirective,
  warningDirective,
} from "@tutor/contract";
import { type ComponentType, createElement, type ReactNode } from "react";
import type { z } from "zod";
import { BoxDirective, TipDirective, WarningDirective } from "./Callout";
import { ColDirective, ColumnsDirective } from "./Columns";
import { BlankDirective, MarkDirective } from "./Inline";
import { GraphDirective, ImageDirective } from "./Media";
import {
  GroupDirective,
  ItemDirective,
  MaterialDirective,
  OptionDirective,
  OptionsDirective,
  RefDirective,
  RubricDirective,
  SegDirective,
  VariantDirective,
} from "./Qm";
import {
  ExampleDirective,
  QuestionDirective,
  QuestionPlaceholderDirective,
} from "./Question";
import { useQuestionView } from "./question-view";
import {
  AnswerDirective,
  FoldDirective,
  HintDirective,
  SolutionDirective,
  StepDirective,
  StepsDirective,
} from "./Steps";
import type { DirectiveProps } from "./types";
import { UnknownDirective } from "./UnknownDirective";

/**
 * 指令 → React 组件 映射层（T1.8 设计决策 2；T7.2 起消费 Zod 属性解析）。
 *
 * 数据流：remarkDirectiveHost（remark 插件）把指令节点变成
 * directive-container / directive-leaf / directive-text 三个宿主标签并携带
 * { directive: 指令名, …属性 }；本文件导出的三个宿主组件接管这三个标签，
 * 按注册表（@tutor/contract）确认指令是否已支持：
 * - 已注册：查下表渲染对应组件（别名自动归一到主名组件），业务 attrs 先经
 *   该指令注册 schema 的 safeParse——类型化输出传组件，非法属性整体降级
 *   <UnknownDirective>（§4.1：属性合法性在渲染层得到校验，不抛异常）；
 * - 未注册：渲染 <UnknownDirective> 优雅降级（§5.1.1(3)），不报错不崩溃。
 *
 * 新增一个指令 = 注册表加定义 + 此表加一行 + 写组件（add-directive 技能四步）。
 */

/**
 * 一个指令的渲染器：接收宿主还原的原始字符串属性形态的 DirectiveProps；
 * schema 解析成功渲染组件，属性非法返回 null——null 是本层唯一的失败信号，
 * 宿主据此降级 UnknownDirective（正文保留）。渲染器不得用 null 表达
 * 「合法的空输出」（请返回空 fragment），该约定由 withTypedAttrs 保证。
 */
type DirectiveRenderer = (
  props: DirectiveProps<Readonly<Record<string, string>>>,
) => ReactNode;

/**
 * 把组件与其指令的属性 schema 绑定成渲染器（safeParse 的类型安全挂载点）：
 * 泛型在注册行上具体化——safeParse 输出类型与组件 props 的 attrs 类型由
 * 同一个 schema 推导，无 any、无强制断言；组件声明错 attrs 类型时编译即报错。
 */
function withTypedAttrs<TSchema extends z.ZodType>(
  definition: DirectiveDefinition<TSchema>,
  component: ComponentType<DirectiveProps<z.output<TSchema>>>,
): DirectiveRenderer {
  return ({ attrs, ...base }) => {
    const parsed = definition.attrs.safeParse(attrs);
    if (!parsed.success) return null; // 属性非法：宿主降级 UnknownDirective
    return createElement(component, { ...base, attrs: parsed.data });
  };
}

export const directiveComponents: Readonly<Record<string, DirectiveRenderer>> =
  {
    // 题目结构
    question: withTypedAttrs(questionDirective, QuestionDirective),
    hint: withTypedAttrs(hintDirective, HintDirective),
    answer: withTypedAttrs(answerDirective, AnswerDirective),
    solution: withTypedAttrs(solutionDirective, SolutionDirective),
    blank: withTypedAttrs(blankDirective, BlankDirective),
    // 讲义互动
    example: withTypedAttrs(exampleDirective, ExampleDirective),
    steps: withTypedAttrs(stepsDirective, StepsDirective),
    step: withTypedAttrs(stepDirective, StepDirective),
    fold: withTypedAttrs(foldDirective, FoldDirective),
    // 版式与强调
    tip: withTypedAttrs(tipDirective, TipDirective),
    warning: withTypedAttrs(warningDirective, WarningDirective),
    box: withTypedAttrs(boxDirective, BoxDirective),
    columns: withTypedAttrs(columnsDirective, ColumnsDirective),
    col: withTypedAttrs(colDirective, ColDirective),
    mark: withTypedAttrs(markDirective, MarkDirective),
    // 媒体
    image: withTypedAttrs(imageDirective, ImageDirective),
    graph: withTypedAttrs(graphDirective, GraphDirective),
    // TT-06 材料/组/引用（静态渲染壳，交互接 TT-08/TT-10——见 Qm.tsx 注释）
    material: withTypedAttrs(materialDirective, MaterialDirective),
    group: withTypedAttrs(groupDirective, GroupDirective),
    seg: withTypedAttrs(segDirective, SegDirective),
    ref: withTypedAttrs(refDirective, RefDirective),
    options: withTypedAttrs(optionsDirective, OptionsDirective),
    option: withTypedAttrs(optionDirective, OptionDirective),
    item: withTypedAttrs(itemDirective, ItemDirective),
    variant: withTypedAttrs(variantDirective, VariantDirective),
    rubric: withTypedAttrs(rubricDirective, RubricDirective),
  };

/**
 * 题块占位卡渲染器（教师讲练语境，2026-10 讲练一体）：**不在** directiveComponents
 * 映射内——该映射与注册表保持 1:1（directive-registry-consistency 测试锁定），
 * 占位卡是 question 的语境变体而非新指令；宿主在 QuestionView.placeholder
 * 模式下以它替代 question 行。attrs 同 schema 校验（非法属性同样降级）。
 */
const questionPlaceholderRenderer = withTypedAttrs(
  questionDirective,
  QuestionPlaceholderDirective,
);

/** hast 元素（本层只读 properties 与 position） */
interface HastElementLike {
  tagName?: string | undefined;
  properties?: Record<string, unknown> | undefined;
  position?: HastPosition | undefined;
  children?: unknown[] | undefined;
}

/** 宿主组件收到的 props（node 由 react-markdown 注入） */
interface DirectiveHostProps {
  node?: HastElementLike | undefined;
  children?: ReactNode | undefined;
}

/** hast 节点的 position 形态（只读偏移；sanitize 后保留） */
interface HastPosition {
  start?: { offset?: number | undefined } | undefined;
  end?: { offset?: number | undefined } | undefined;
}

/** 从 hast properties 还原指令信息 */
function readDirective(node: HastElementLike | undefined): {
  name: string;
  attrs: Record<string, string>;
  directiveClass: string | undefined;
  index: number;
  docIndex: number;
  sourceRange: { start: number; end: number } | undefined;
} {
  const properties = node?.properties ?? {};
  const attrs: Record<string, string> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (
      key === "directive" ||
      key === "index" ||
      key === "dindex" ||
      key === "dclass"
    ) {
      continue;
    }
    // LR-5 守卫（PR2 e2e 回归根因）：data-lr-* 是渲染器自有键
    //（questionNodeKeySchema 域），不进 attrs——指令组件的严格 attrs 校验
    // 会拒绝未知键而降级为「未支持指令」
    if (key === "data-lr-node" || key.startsWith("data-lr-")) continue;
    if (typeof value === "string") attrs[key] = value;
    else if (typeof value === "number") attrs[key] = String(value);
  }
  const { directive, dclass, index, dindex } = properties;
  return {
    name: typeof directive === "string" ? directive : "",
    attrs,
    directiveClass: typeof dclass === "string" ? dclass : undefined,
    index: typeof index === "number" ? index : 0,
    docIndex: typeof dindex === "number" ? dindex : 0,
    // 原文区间（可选）：hast position 的字符偏移在 sanitize 后保留
    //（hast-util-sanitize 会把 position 贴回节点）；丢失时缺席，消费方降级
    sourceRange:
      typeof node?.position?.start?.offset === "number" &&
      typeof node.position.end?.offset === "number"
        ? {
            start: node.position.start.offset,
            end: node.position.end.offset,
          }
        : undefined,
  };
}

function createDirectiveHost(inline: boolean) {
  function DirectiveHost({ node, children }: DirectiveHostProps) {
    const info = readDirective(node);
    // 别名经注册表归一到主名（§5.1.1(3) 改名兼容）
    const definition = getDirective(info.name);
    const primaryName = definition?.name ?? info.name;
    // 题块占位模式（教师讲练语境，2026-10 讲练一体）：question 选用占位卡
    // 渲染器（attrs 同 schema 校验；其余指令不受影响）
    const { placeholder } = useQuestionView();
    const usePlaceholder = placeholder && primaryName === "question";
    const render = usePlaceholder
      ? questionPlaceholderRenderer
      : definition !== undefined &&
          Object.hasOwn(directiveComponents, primaryName)
        ? directiveComponents[primaryName]
        : undefined;
    // 降级元素单点构造：未注册（查表未命中）与属性非法（渲染器返回 null，
    // 如值越界、必填缺失、strict 拒绝跨指令串用键）共用同一条路径保留正文。
    const degrade = (): ReactNode => (
      <UnknownDirective name={info.name} inline={inline}>
        {children}
      </UnknownDirective>
    );
    return (
      render?.({
        name: primaryName,
        attrs: info.attrs,
        index: info.index,
        docIndex: info.docIndex,
        children,
        // exactOptionalPropertyTypes：仅在存在时携带该字段
        ...(info.directiveClass !== undefined
          ? { directiveClass: info.directiveClass }
          : {}),
        ...(info.sourceRange !== undefined
          ? { sourceRange: info.sourceRange }
          : {}),
      }) ?? degrade()
    );
  }
  DirectiveHost.displayName = inline
    ? "DirectiveTextHost"
    : "DirectiveBlockHost";
  return DirectiveHost;
}

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "directive-container": { children?: import("react").ReactNode | undefined };
      "directive-leaf": { children?: import("react").ReactNode | undefined };
      "directive-text": { children?: import("react").ReactNode | undefined };
    }
  }
}

/** 容器指令（:::name … :::）的宿主组件 */
export const DirectiveContainerHost = createDirectiveHost(false);
/** 块指令（::name[文字]{属性}）的宿主组件 */
export const DirectiveLeafHost = createDirectiveHost(false);
/** 行内指令（:name[文字]{属性}）的宿主组件 */
export const DirectiveTextHost = createDirectiveHost(true);
