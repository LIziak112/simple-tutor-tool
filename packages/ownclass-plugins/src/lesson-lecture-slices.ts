/**
 * Lesson Lecture Prose Slicing Collaborator (`kind: lesson`)
 *
 * Splits embedded interactive lesson markdown (`doc.lectures`) via `@tutor/md-dsl`'s
 * AST-aware `splitLessonBlocks`, attaching consecutive pre-question prose blocks as
 * `position: 'before'` and trailing post-question prose blocks as `position: 'after'`
 * `ownclass.lecture` ContentItems onto question `NodeSpec.materialRefs`.
 *
 * Preserves 1-to-1 question `NodeSpec` count, IDs, and slots while excluding formal
 * assignments (`host.assignment`) and blind exams (`timed_exam`).
 */
import type {
  ContentItem,
  ItemId,
  ItemVersion,
  NamespaceId,
  PrincipalId,
} from '@learning-kernel/core';
import type { Question } from '@tutor/contract';
import { splitLessonBlocks } from '@tutor/md-dsl';

export interface LessonMaterialItemRef {
  readonly itemId: ItemId;
  readonly version: ItemVersion;
}

export interface BuildLessonLectureSlicesParams {
  readonly kind: string | undefined;
  readonly presetId: string;
  readonly namespaceId: NamespaceId;
  readonly ownerPrincipalId: PrincipalId;
  readonly specId: string;
  readonly itemVersion: ItemVersion;
  readonly nowIso: string;
  readonly unitId: string | undefined;
  readonly lectures: readonly { readonly markdown: string }[];
  readonly questions: readonly Question[];
  readonly toSafeId: (rawId: string, prefix?: string) => string;
}

export interface LessonLectureSlicesResult {
  readonly sliceItems: readonly ContentItem[];
  readonly beforeByQuestionId: ReadonlyMap<string, LessonMaterialItemRef>;
  readonly afterByQuestionId: ReadonlyMap<string, LessonMaterialItemRef>;
}

export function buildLessonLectureSlices(
  params: BuildLessonLectureSlicesParams,
): LessonLectureSlicesResult {
  const beforeByQuestionId = new Map<string, LessonMaterialItemRef>();
  const afterByQuestionId = new Map<string, LessonMaterialItemRef>();
  if (
    params.kind !== 'lesson' ||
    params.questions.length === 0 ||
    params.lectures.length === 0 ||
    params.presetId === 'host.assignment' ||
    params.presetId === 'timed_exam'
  ) {
    return { sliceItems: [], beforeByQuestionId, afterByQuestionId };
  }

  const combinedMarkdown = params.lectures.map((lec) => lec.markdown).join('\n\n');
  const blocks = splitLessonBlocks(
    combinedMarkdown,
    params.unitId !== undefined ? { unitId: params.unitId } : {},
  );
  const questionIds = new Set(params.questions.map((q) => q.id));
  const sliceItems: ContentItem[] = [];
  let pendingMd: string[] = [];

  const createSliceItem = (rawKey: string, markdown: string, position: 'before' | 'after'): LessonMaterialItemRef => {
    const itemId = params.toSafeId(rawKey, 'lec') as ItemId;
    sliceItems.push({
      schemaVersion: 1,
      namespaceId: params.namespaceId,
      itemId,
      version: params.itemVersion,
      kind: 'ownclass.lecture',
      visibility: 'public',
      ownerPrincipalId: params.ownerPrincipalId,
      publicPayload: {
        markdown,
        position,
      },
      restrictedAssetKeys: [],
      restrictedAssets: {},
      createdAt: params.nowIso,
    });
    return { itemId, version: params.itemVersion };
  };

  for (const block of blocks) {
    if (block.type === 'md') {
      const trimmed = block.md.trim();
      if (trimmed.length > 0) pendingMd.push(trimmed);
      continue;
    }
    if (!questionIds.has(block.questionId)) continue;
    if (pendingMd.length > 0) {
      const ref = createSliceItem(
        `${params.specId}_lec_before_${block.questionId}`,
        pendingMd.join('\n\n'),
        'before',
      );
      beforeByQuestionId.set(block.questionId, ref);
      pendingMd = [];
    }
  }

  const lastQuestion = params.questions.at(-1);
  if (lastQuestion && pendingMd.length > 0) {
    const ref = createSliceItem(
      `${params.specId}_lec_after_${lastQuestion.id}`,
      pendingMd.join('\n\n'),
      'after',
    );
    afterByQuestionId.set(lastQuestion.id, ref);
  }

  return { sliceItems, beforeByQuestionId, afterByQuestionId };
}
