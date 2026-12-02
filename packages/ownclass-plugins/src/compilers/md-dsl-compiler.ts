import type {
  ContentItem,
  ItemId,
  ItemVersion,
  NodeId,
  NodeSpec,
  ObjectiveId,
  Result,
  SlotId,
  SlotSpec,
  SpecDocument,
  SpecId,
  SpecVersion,
} from '@learning-kernel/core';
import { computeJcsDigest, KERNEL_ID_PATTERN } from '@learning-kernel/core';
import {
  defaultSegmentIdOf,
  type Material,
  type MaterialRef,
  materialPublicSchema,
  type Question,
  type QuestionGroup,
  questionCapabilityBindings,
  questionGroupPublicSchema,
  questionPublicSchema,
} from '@tutor/contract';
import {
  expandSelectionIds,
  lintDocument,
  processor,
  stemMdLeaksAnswers,
  studentStemMd,
} from '@tutor/md-dsl';
import type { CompiledDocumentBundle, CompileDocumentInput, ContentCompiler } from './registry.js';

export function toKernelSafeId(rawId: string, prefix = 'id'): string {
  if (KERNEL_ID_PATTERN.test(rawId)) return rawId;
  const hash = computeJcsDigest(rawId).split(':').at(-1)?.slice(0, 12) ?? '000000000000';
  const asciiPart = rawId.replace(/[^a-zA-Z0-9._:-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
  return asciiPart ? `${prefix}_${asciiPart}_${hash}` : `${prefix}_${hash}`;
}

const SLOT_MARKER_SCAN_RE = /\{\{([^{}]*)\}\}/g;

function extractAuthorizedMaterialSlice(
  mat: Material,
  authorizedSegIds: readonly string[]
): {
  readonly contentMd: string;
  readonly anchors: Material['anchors'];
  readonly slots: Material['slots'];
  readonly mediaPaths: Material['mediaPaths'];
} {
  const authorizedSet = new Set(authorizedSegIds);
  const tree = processor.parse(mat.contentMd);
  const lines = mat.contentMd.split('\n');
  const slicedBlocks: string[] = [];

  let segOrdinal = 0;
  for (const child of tree.children) {
    if (child.type !== 'containerDirective') continue;
    const directive = child as {
      readonly name?: string;
      readonly attributes?: Record<string, string | null | undefined>;
      readonly position?: {
        readonly start?: { readonly line?: number };
        readonly end?: { readonly line?: number };
      };
    };
    if (directive.name !== 'seg') continue;
    segOrdinal += 1;
    const explicit = directive.attributes?.['id']?.trim() ?? '';
    const segId = explicit.length > 0 ? explicit : defaultSegmentIdOf(segOrdinal);
    if (!authorizedSet.has(segId)) continue;
    const startLine = directive.position?.start?.line ?? 1;
    const endLine = directive.position?.end?.line ?? startLine;
    slicedBlocks.push(lines.slice(startLine - 1, endLine).join('\n'));
  }

  const contentMd = slicedBlocks.join('\n\n').trim();
  const anchors = mat.anchors
    .filter((a) => authorizedSet.has(a.id))
    .map((a, idx) => ({ id: a.id, order: idx }));

  const referencedSlotIds = new Set<string>();
  for (const m of contentMd.matchAll(SLOT_MARKER_SCAN_RE)) {
    const id = (m[1] ?? '').trim();
    if (id.length > 0) referencedSlotIds.add(id);
  }
  const slots = mat.slots
    .filter((s) => referencedSlotIds.has(s.id))
    .map((s, idx) => ({ ...s, order: idx }));
  const mediaPaths = mat.mediaPaths.filter((mp) => contentMd.includes(mp));

  return { contentMd, anchors, slots, mediaPaths };
}

function mergePublicMaterialRefs(
  groupRefs: readonly MaterialRef[],
  questionRefs: readonly MaterialRef[]
): MaterialRef[] {
  const combined = [...groupRefs, ...questionRefs];
  const seen = new Set<string>();
  const out: MaterialRef[] = [];
  for (const ref of combined) {
    const sig = `${ref.material}\0${ref.segs ?? ''}\0${ref.slot ?? ''}\0${ref.slots ?? ''}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(ref);
  }
  return out;
}

function computePublicMatchingSlots(
  q: Question,
  effectiveMaterialRefs: readonly MaterialRef[],
  materialByRawId: ReadonlyMap<string, Material>
): readonly { readonly id: string; readonly ordinal: number }[] {
  if (q.type !== 'matching') return [];
  const out: { readonly id: string; readonly ordinal: number }[] = [];
  const seen = new Set<string>();
  const refsToInspect = q.materialRefs && q.materialRefs.length > 0 ? q.materialRefs : effectiveMaterialRefs;

  for (const ref of refsToInspect) {
    const mat = materialByRawId.get(ref.material);
    if (!mat) continue;
    const orderedIds = mat.slots.map((s) => s.id);
    const ordinalById = new Map(mat.slots.map((s, idx) => [s.id, idx + 1]));
    const expanded: string[] = [];
    if (ref.slots !== undefined) {
      expanded.push(...expandSelectionIds(ref.slots, orderedIds));
    }
    if (ref.slot !== undefined) {
      expanded.push(ref.slot);
    }
    for (const slotId of expanded) {
      if (seen.has(slotId)) continue;
      const ord = ordinalById.get(slotId);
      if (ord !== undefined) {
        seen.add(slotId);
        out.push({ id: slotId, ordinal: ord });
      }
    }
  }
  return out;
}

function buildPublicQuestionPayload(
  q: Question,
  effectiveMaterialRefs: readonly MaterialRef[],
  materialByRawId: ReadonlyMap<string, Material>
): Record<string, unknown> {
  const safeStem = studentStemMd({
    stemMd: q.stemMd,
    ...(q.options !== undefined ? { options: q.options } : {}),
  });
  if (stemMdLeaksAnswers(safeStem)) {
    throw new Error(`SECURITY_LEAK: studentStemMd for question "${q.id}" still contains answer markers.`);
  }

  const rawPublic: Record<string, unknown> = {
    id: q.id,
    type: q.type,
    difficulty: q.difficulty,
    knowledge: q.knowledge,
    stemMd: safeStem,
    hintCount: q.hints.length,
  };
  if (q.options !== undefined) {
    rawPublic['options'] = q.options.map((o) => o.text);
  }
  if (q.matchingOptions !== undefined) {
    rawPublic['matchingOptions'] = {
      allowRepeat: q.matchingOptions.allowRepeat,
      options: q.matchingOptions.options.map(({ id, text }) => ({ id, text })),
    };
  }
  const matchingSlots = computePublicMatchingSlots(q, effectiveMaterialRefs, materialByRawId);
  if (matchingSlots.length > 0) {
    rawPublic['matchingSlots'] = matchingSlots;
  }
  if (q.orderingItems !== undefined) {
    rawPublic['orderingItems'] = q.orderingItems.map(({ id, text, fixedPosition }) => ({
      id,
      text,
      ...(fixedPosition !== undefined ? { fixedPosition } : {}),
    }));
    rawPublic['sortableCount'] = q.orderingItems.filter(
      (it) => !it.distractor && (it.fixedPosition === null || it.fixedPosition === undefined)
    ).length;
  }
  if (q.wordMin !== undefined) rawPublic['wordMin'] = q.wordMin;
  if (q.wordMax !== undefined) rawPublic['wordMax'] = q.wordMax;
  if (effectiveMaterialRefs.length > 0) {
    rawPublic['materialRefs'] = effectiveMaterialRefs;
  }

  return questionPublicSchema.parse(rawPublic) as unknown as Record<string, unknown>;
}

export class OwnClassMdDslCompiler implements ContentCompiler {
  public readonly documentKind = 'ownclass.md-dsl';
  public readonly version = '2.0.0';

  compile(input: CompileDocumentInput): Result<CompiledDocumentBundle> {
    if (typeof input.source !== 'string') {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: 'ownclass.md-dsl requires string markdown source.', retryable: false },
      };
    }

    try {
      const linted = lintDocument(input.source);
      const errors = linted.issues.filter((iss) => iss.level === 'error');
      if (errors.length > 0) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION_FAILED',
            message: errors.map((e) => `[${e.code}] L${e.line}: ${e.message}`).join('; '),
            retryable: false,
            details: {
              errorCodes: errors.map((e) => e.code),
              issues: errors,
            },
          },
        };
      }

      const doc = linted.parsed;
      const items: ContentItem[] = [];
      const emittedItemIds = new Set<string>();
      const itemVersion = input.specVersion as ItemVersion;
      const materialByRawId = new Map<string, Material>();
      const materialItemIdByRawId = new Map<string, ItemId>();

      for (const mat of doc.materials ?? []) {
        materialByRawId.set(mat.id, mat);
        const safeId = toKernelSafeId(mat.id, 'mat') as ItemId;
        materialItemIdByRawId.set(mat.id, safeId);
        const pubMat = materialPublicSchema.parse({
          id: mat.id,
          ...(mat.title !== undefined ? { title: mat.title } : {}),
          contentMd: mat.contentMd,
          anchors: mat.anchors,
          slots: mat.slots,
          mediaPaths: mat.mediaPaths,
        });
        items.push({
          schemaVersion: 1,
          namespaceId: input.namespaceId,
          itemId: safeId,
          version: itemVersion,
          kind: 'ownclass.material',
          visibility: 'public',
          ownerPrincipalId: input.ownerPrincipalId,
          publicPayload: pubMat as unknown as Record<string, unknown>,
          restrictedAssetKeys: [],
          restrictedAssets: {},
          createdAt: input.nowIso,
        });
        emittedItemIds.add(safeId);
      }

      const groupByQuestionId = new Map<string, QuestionGroup>();
      for (const grp of doc.groups ?? []) {
        for (const qid of grp.questionIds) {
          groupByQuestionId.set(qid, grp);
        }
        const safeId = toKernelSafeId(grp.id, 'grp') as ItemId;
        const pubGrp = questionGroupPublicSchema.parse({
          id: grp.id,
          ...(grp.title !== undefined ? { title: grp.title } : {}),
          ...(grp.label !== undefined ? { label: grp.label } : {}),
          ...(grp.introMd !== undefined ? { introMd: grp.introMd } : {}),
          materialRefs: grp.materialRefs,
          questionIds: grp.questionIds,
        });
        items.push({
          schemaVersion: 1,
          namespaceId: input.namespaceId,
          itemId: safeId,
          version: itemVersion,
          kind: 'ownclass.group',
          visibility: 'public',
          ownerPrincipalId: input.ownerPrincipalId,
          publicPayload: pubGrp as unknown as Record<string, unknown>,
          restrictedAssetKeys: [],
          restrictedAssets: {},
          createdAt: input.nowIso,
        });
        emittedItemIds.add(safeId);
      }

      doc.lectures.forEach((lec, idx) => {
        const safeId = toKernelSafeId(`${input.specId}_lec_${idx + 1}`, 'lec') as ItemId;
        items.push({
          schemaVersion: 1,
          namespaceId: input.namespaceId,
          itemId: safeId,
          version: itemVersion,
          kind: 'ownclass.lecture',
          visibility: 'public',
          ownerPrincipalId: input.ownerPrincipalId,
          publicPayload: {
            title: lec.title,
            markdown: lec.markdown,
            headings: lec.headings,
          },
          restrictedAssetKeys: [],
          restrictedAssets: {},
          createdAt: input.nowIso,
        });
        emittedItemIds.add(safeId);
      });

      const resolveNodeMaterialRefs = (
        effectiveRefs: readonly MaterialRef[]
      ): { readonly itemId: ItemId; readonly version: ItemVersion }[] => {
        const groupedByMaterial = new Map<string, MaterialRef[]>();
        for (const mr of effectiveRefs) {
          const bucket = groupedByMaterial.get(mr.material);
          if (bucket) {
            bucket.push(mr);
          } else {
            groupedByMaterial.set(mr.material, [mr]);
          }
        }

        const resolved: { readonly itemId: ItemId; readonly version: ItemVersion }[] = [];
        const seenResolved = new Set<string>();

        for (const [rawMatId, refsForMat] of groupedByMaterial.entries()) {
          const mat = materialByRawId.get(rawMatId);
          const fullItemId = materialItemIdByRawId.get(rawMatId);
          if (!mat || !fullItemId) continue;

          const allowsFullMaterial = refsForMat.some((r) => r.segs === undefined);
          let targetItemId = fullItemId;

          if (!allowsFullMaterial && mat.anchors.length > 0) {
            const orderedAnchorIds = mat.anchors.map((a) => a.id);
            const selectedSet = new Set<string>();
            for (const r of refsForMat) {
              if (r.segs !== undefined) {
                for (const id of expandSelectionIds(r.segs, orderedAnchorIds)) {
                  selectedSet.add(id);
                }
              }
            }
            const orderedSelected = orderedAnchorIds.filter((id) => selectedSet.has(id));
            if (orderedSelected.length > 0) {
              const sliceKey = `${mat.id}__segs_${orderedSelected.join('_')}`;
              targetItemId = toKernelSafeId(sliceKey, 'mat') as ItemId;
              if (!emittedItemIds.has(targetItemId)) {
                const sliced = extractAuthorizedMaterialSlice(mat, orderedSelected);
                const pubSliced = materialPublicSchema.parse({
                  id: mat.id,
                  ...(mat.title !== undefined ? { title: mat.title } : {}),
                  contentMd: sliced.contentMd,
                  anchors: sliced.anchors,
                  slots: sliced.slots,
                  mediaPaths: sliced.mediaPaths,
                });
                items.push({
                  schemaVersion: 1,
                  namespaceId: input.namespaceId,
                  itemId: targetItemId,
                  version: itemVersion,
                  kind: 'ownclass.material',
                  visibility: 'public',
                  ownerPrincipalId: input.ownerPrincipalId,
                  publicPayload: pubSliced as unknown as Record<string, unknown>,
                  restrictedAssetKeys: [],
                  restrictedAssets: {},
                  createdAt: input.nowIso,
                });
                emittedItemIds.add(targetItemId);
              }
            }
          }

          const dedupKey = `${targetItemId}@${itemVersion}`;
          if (!seenResolved.has(dedupKey)) {
            seenResolved.add(dedupKey);
            resolved.push({ itemId: targetItemId, version: itemVersion });
          }
        }

        return resolved;
      };

      const allQuestions = doc.units.flatMap((u) => u.questions);
      const nodes: NodeSpec[] = [];
      let maxHints = 0;

      for (const q of allQuestions) {
        const safeId = toKernelSafeId(q.id, 'q');
        const binding = questionCapabilityBindings[q.type];
        const acceptInk = binding.inputType === 'ink' || binding.evidence.format === 'ink-strokes';
        const canAutoGrade = binding.validation.shape === 'exact' && q.answers !== undefined;

        const enclosingGroup = groupByQuestionId.get(q.id);
        const effectiveMaterialRefs = mergePublicMaterialRefs(
          enclosingGroup?.materialRefs ?? [],
          q.materialRefs ?? []
        );

        const restrictedAssets: Record<string, unknown> = {
          question: q,
        };
        if (q.answers !== undefined) restrictedAssets['answer'] = q.answers;
        if (q.solutionMd !== undefined) restrictedAssets['solution'] = q.solutionMd;
        q.hints.forEach((h, idx) => {
          restrictedAssets[`hint_${idx + 1}`] = h;
        });
        maxHints = Math.max(maxHints, q.hints.length);

        items.push({
          schemaVersion: 1,
          namespaceId: input.namespaceId,
          itemId: safeId as ItemId,
          version: itemVersion,
          kind: `ownclass.question.${q.type}`,
          visibility: 'public',
          ownerPrincipalId: input.ownerPrincipalId,
          publicPayload: buildPublicQuestionPayload(q, effectiveMaterialRefs, materialByRawId),
          restrictedAssetKeys: Object.keys(restrictedAssets),
          restrictedAssets,
          createdAt: input.nowIso,
        });

        const slots: SlotSpec[] = [
          {
            slotId: 'response' as SlotId,
            itemRef: { itemId: safeId as ItemId, version: itemVersion },
            acceptKinds: acceptInk ? ['scalar', 'artifact_ref'] : ['scalar'],
            ...(acceptInk ? { artifactDriverId: 'ownclass.ink' } : {}),
            ...(canAutoGrade ? { evaluatorDriverId: 'ownclass.objective-grading' } : {}),
            evidenceTier: 'primary',
            objectiveIds: (q.knowledge.length > 0 ? q.knowledge : [`obj.${safeId}`]).map(
              (k) => toKernelSafeId(k, 'obj') as ObjectiveId
            ),
          },
        ];

        const matRefs = resolveNodeMaterialRefs(effectiveMaterialRefs);

        nodes.push({
          nodeId: safeId as NodeId,
          materialRefs: matRefs,
          slots,
          submissionMode: 'atomic_all_slots',
          dependsOn: [],
          completionRole: 'required',
        });
      }

      if (nodes.length === 0 && doc.lectures.length > 0) {
        const firstLecId = toKernelSafeId(`${input.specId}_lec_1`, 'lec') as ItemId;
        nodes.push({
          nodeId: 'reading_ack' as NodeId,
          materialRefs: [{ itemId: firstLecId, version: itemVersion }],
          slots: [
            {
              slotId: 'ack' as SlotId,
              acceptKinds: ['scalar'],
              evidenceTier: 'primary',
              objectiveIds: ['obj.reading' as ObjectiveId],
            },
          ],
          submissionMode: 'atomic_all_slots',
          dependsOn: [],
          completionRole: 'required',
        });
      }

      if (nodes.length === 0) {
        return {
          ok: false,
          error: { code: 'VALIDATION_FAILED', message: 'Parsed document has neither questions nor lectures.', retryable: false },
        };
      }

      const hintKeys = Array.from({ length: maxHints }, (_, idx) => `hint_${idx + 1}`);
      const policies = input.preset.buildPolicies({
        ...input.presetOptions,
        ...(hintKeys.length > 0 && input.preset.presetId !== 'timed_exam' ? { progressiveHintAssetKeys: hintKeys } : {}),
      });

      const spec: SpecDocument = {
        schemaVersion: 1,
        namespaceId: input.namespaceId,
        specId: toKernelSafeId(input.specId, 'spec') as SpecId,
        version: input.specVersion as SpecVersion,
        ephemeral: false,
        nodes,
        defaultPolicies: policies,
        lockedPolicyKeys: input.preset.lockedPolicyKeys,
        startRunOverridableKeys: input.preset.startRunOverridableKeys,
        maxDisclosableAssetKeys: input.preset.maxDisclosableAssetKeys,
      };

      return { ok: true, value: { items, spec } };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: err instanceof Error ? err.message : String(err),
          retryable: false,
        },
      };
    }
  }
}
