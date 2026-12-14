/**
 * OwnClass v3 Frontend Extensible Registries (Strict TS & Fail-Closed Props)
 */
import { KERNEL_ID_PATTERN, type ItemId } from '@learning-kernel/core';
import {
  BlockRendererRegistry,
  type BlockRenderContext,
  type BlockRenderItem,
} from '@ownclass/web-sdk';

export type BuiltinBlockComponent =
  | 'MaterialBlock'
  | 'LectureBlock'
  | 'GroupBlock'
  | 'ChoiceQuestionBlock'
  | 'MultiQuestionBlock'
  | 'JudgeQuestionBlock'
  | 'FillQuestionBlock'
  | 'InkQuestionBlock'
  | 'MatchingQuestionBlock'
  | 'OrderingQuestionBlock'
  | 'GenericQuestionBlock'
  | 'UnknownBlock';

export interface RenderedBlockNode {
  /** Open union allowing custom external block renderers under strict TS (L-1). */
  readonly component: BuiltinBlockComponent | (string & {});
  readonly itemId: string;
  readonly kind: string;
  readonly mode: BlockRenderContext['mode'];
  readonly supportsAnnotations: boolean;
  readonly props: Readonly<Record<string, unknown>>;
  readonly children?: readonly RenderedBlockNode[];
}

const FORBIDDEN_PUBLIC_KEYS = new Set(['restrictedAssets', 'answers', 'solutionMd', 'sourceMd']);

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/** Runtime defense-in-depth sanitizer ensuring publicPayload is a plain object without reserved keys (M-4). */
export function toSafePublicProps(payload: unknown): Readonly<Record<string, unknown>> {
  if (!isPlainRecord(payload)) {
    return {};
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
    if (!FORBIDDEN_PUBLIC_KEYS.has(k)) {
      clean[k] = v;
    }
  }
  return clean;
}

export function extractNestedBlockItems(value: unknown): readonly BlockRenderItem[] {
  if (!Array.isArray(value)) return [];
  const children: BlockRenderItem[] = [];
  for (const child of value) {
    if (!isPlainRecord(child)) continue;
    const itemId: unknown = child['itemId'];
    const kind: unknown = child['kind'];
    if (
      typeof itemId === 'string' &&
      KERNEL_ID_PATTERN.test(itemId) &&
      typeof kind === 'string' &&
      kind.trim().length > 0
    ) {
      children.push({
        itemId: itemId as ItemId,
        kind,
        publicPayload: toSafePublicProps(child['publicPayload']),
      });
    }
  }
  return children;
}

export function createOwnClassBlockRegistry(): BlockRendererRegistry<RenderedBlockNode> {
  const reg = new BlockRendererRegistry<RenderedBlockNode>();

  const registerSimple = (kind: string, displayName: string, component: BuiltinBlockComponent, supportsAnnotations: boolean) => {
    reg.register({
      kind,
      displayName,
      supportsAnnotations,
      render: (ctx) => {
        const props = toSafePublicProps(ctx.item.publicPayload);
        const { renderBlock } = ctx;
        const children = renderBlock && (component === 'MaterialBlock' || component === 'GroupBlock')
          ? extractNestedBlockItems(props['children']).map(renderBlock)
          : [];
        return {
          component,
          itemId: ctx.item.itemId,
          kind: ctx.item.kind,
          mode: ctx.mode,
          supportsAnnotations,
          props,
          ...(children.length > 0 ? { children } : {}),
        };
      },
    });
  };

  registerSimple('ownclass.material', '共享材料', 'MaterialBlock', true);
  registerSimple('ownclass.lecture', '讲义内容', 'LectureBlock', true);
  registerSimple('ownclass.group', '题组容器', 'GroupBlock', false);
  registerSimple('ownclass.question.choice', '单选题', 'ChoiceQuestionBlock', true);
  registerSimple('ownclass.question.multi', '多选题', 'MultiQuestionBlock', true);
  registerSimple('ownclass.question.judge', '判断题', 'JudgeQuestionBlock', true);
  registerSimple('ownclass.question.fill', '填空题', 'FillQuestionBlock', true);
  registerSimple('ownclass.question.solve', '手写解答题', 'InkQuestionBlock', true);
  registerSimple('ownclass.question.apply', '手写应用题', 'InkQuestionBlock', true);
  registerSimple('ownclass.question.find-error', '改错题', 'InkQuestionBlock', true);
  registerSimple('ownclass.question.matching', '配对题', 'MatchingQuestionBlock', true);
  registerSimple('ownclass.question.ordering', '排序题', 'OrderingQuestionBlock', true);
  registerSimple('ownclass.question.*', '通用题块', 'GenericQuestionBlock', true);

  reg.setFallback((ctx) => ({
    component: 'UnknownBlock',
    itemId: ctx.item.itemId,
    kind: ctx.item.kind,
    mode: ctx.mode,
    supportsAnnotations: false,
    props: toSafePublicProps(ctx.item.publicPayload),
  }));

  return reg;
}
