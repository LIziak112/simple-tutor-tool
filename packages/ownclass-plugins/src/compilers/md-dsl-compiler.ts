/**
 * OwnClass Markdown DSL Compiler (`documentKind = "ownclass.md-dsl"`)
 *
 * Production integration backed directly by `@tutor/md-dsl` (`lintDocument`,
 * `studentStemMd`, `stemMdLeaksAnswers`) and `@tutor/contract`
 * (`questionPublicSchema`, `materialPublicSchema`, `questionGroupPublicSchema`,
 * `questionCapabilityBindings`).
 *
 * Compiles full OwnClass v2 documents (practice / lecture / mixed / lesson,
 * including `::::material`, `::::group`, `::ref`, `{{slot}}`, matching/ordering,
 * and all 30+ lint rules) into fail-closed kernel `ContentItem[]` + `SpecDocument`.
 */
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
  gradingPolicyOf,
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
  lintDocument as defaultLintDocument,
  parseDocument as defaultParseDocument,
  processor,
  stemMdLeaksAnswers,
  studentStemMd,
} from '@tutor/md-dsl';
import { buildLessonLectureSlices } from '../lesson-lecture-slices.js';
import type { CompiledDocumentBundle, CompileDocumentInput, ContentCompiler } from './registry.js';

/** Convert any arbitrary OwnClass entity ID (including CJK) into a deterministic KERNEL_ID_PATTERN-safe ID. */
export function toKernelSafeId(rawId: string, prefix = 'id'): string {
  if (KERNEL_ID_PATTERN.test(rawId)) return rawId;
  const hash = computeJcsDigest(rawId).split(':').at(-1)?.slice(0, 12) ?? '000000000000';
  const asciiPart = rawId.replace(/[^a-zA-Z0-9._:-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
  return asciiPart ? `${prefix}_${asciiPart}_${hash}` : `${prefix}_${hash}`;
}

const SLOT_MARKER_SCAN_RE = /\{\{([^{}]*)\}\}/g;

function extractAuthorizedMaterialSlice(
  mat: Material,
  authorizedSegIds: readonly string[],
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
  const anchors = mat.anchors.filter((a) => authorizedSet.has(a.id)).map((a, idx) => ({ id: a.id, order: idx }));
  const referencedSlotIds = new Set<string>();
  for (const m of contentMd.matchAll(SLOT_MARKER_SCAN_RE)) {
    const id = (m[1] ?? '').trim();
    if (id.length > 0) referencedSlotIds.add(id);
  }
  const slots = mat.slots.filter((s) => referencedSlotIds.has(s.id)).map((s, idx) => ({ ...s, order: idx }));
  const mediaPaths = mat.mediaPaths.filter((mp) => contentMd.includes(mp));
  return { contentMd, anchors, slots, mediaPaths };
}

function mergePublicMaterialRefs(
  groupRefs: readonly MaterialRef[],
  questionRefs: readonly MaterialRef[],
): MaterialRef[] {
  const seen = new Set<string>();
  const out: MaterialRef[] = [];
  for (const ref of [...groupRefs, ...questionRefs]) {
    const sig = `${ref.material}\0${ref.segs ?? ''}\0${ref.slot ?? ''}\0${ref.slots ?? ''}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(ref);
  }
  return out;
}

function buildPublicQuestionPayload(
  q: Question,
  effectiveMaterialRefs: readonly MaterialRef[],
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
  if (q.options !== undefined) rawPublic['options'] = q.options.map((o) => o.text);
  if (q.matchingOptions !== undefined) {
    rawPublic['matchingOptions'] = {
      allowRepeat: q.matchingOptions.allowRepeat,
      options: q.matchingOptions.options.map(({ id, text }) => ({ id, text })),
    };
  }
  if (q.orderingItems !== undefined) {
    rawPublic['orderingItems'] = q.orderingItems.map(({ id, text, fixedPosition }) => ({
      id,
      text,
      ...(fixedPosition !== undefined ? { fixedPosition } : {}),
    }));
    rawPublic['sortableCount'] = q.orderingItems.filter((it) => !it.distractor && it.fixedPosition == null).length;
    rawPublic['gradingPolicy'] = gradingPolicyOf(q);
  }
  if (q.wordMin !== undefined) rawPublic['wordMin'] = q.wordMin;
  if (q.wordMax !== undefined) rawPublic['wordMax'] = q.wordMax;
  if (q.rubric !== undefined) rawPublic['rubric'] = q.rubric;
  if (effectiveMaterialRefs.length > 0) rawPublic['materialRefs'] = effectiveMaterialRefs;
  return toPlainRecord(questionPublicSchema.parse(rawPublic));
}

function toPlainRecord(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value) as Array<[string, unknown]>);
}

export interface OwnClassMdDslCompilerOptions {
  readonly lintDocument?: typeof defaultLintDocument;
  readonly parseDocument?: typeof defaultParseDocument;
}

export class OwnClassMdDslCompiler implements ContentCompiler {
  public readonly documentKind = 'ownclass.md-dsl';
  public readonly version = '2.0.0';
  private readonly lintDoc: typeof defaultLintDocument;
  public readonly parseDoc: typeof defaultParseDocument;

  constructor(options?: OwnClassMdDslCompilerOptions) {
    this.lintDoc = options?.lintDocument ?? defaultLintDocument;
    this.parseDoc = options?.parseDocument ?? defaultParseDocument;
  }

  compile(input: CompileDocumentInput): Result<CompiledDocumentBundle> {
    if (typeof input.source !== 'string') {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: 'ownclass.md-dsl requires string markdown source.', retryable: false },
      };
    }

    try {
      const linted = this.lintDoc(input.source);
      const errors = linted.issues.filter((iss) => iss.level === 'error');
      if (errors.length > 0) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION_FAILED',
            message: errors.map((e) => `[${e.code}] L${e.line}: ${e.message}`).join('; '),
            retryable: false,
            details: { errorCodes: errors.map((e) => e.code), issues: errors },
          },
        };
      }

      const doc = linted.parsed;
      const items: ContentItem[] = [];
      const emittedItemIds = new Set<string>();
      const itemVersion = input.specVersion as ItemVersion;
      const materialByRawId = new Map<string, Material>();
      const materialItemIdByRawId = new Map<string, ItemId>();

      // 2. Compile top-level Materials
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
          publicPayload: toPlainRecord(pubMat),
          restrictedAssetKeys: [],
          restrictedAssets: {},
          createdAt: input.nowIso,
        });
        emittedItemIds.add(safeId);
      }

      // 3. Compile top-level QuestionGroups
      const groupByQuestionId = new Map<string, QuestionGroup>();
      for (const grp of doc.groups ?? []) {
        for (const qid of grp.questionIds) groupByQuestionId.set(qid, grp);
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
          publicPayload: toPlainRecord(pubGrp),
          restrictedAssetKeys: [],
          restrictedAssets: {},
          createdAt: input.nowIso,
        });
        emittedItemIds.add(safeId);
      }

      const allQuestions = doc.units.flatMap((u) => u.questions);
      const lessonSlices = buildLessonLectureSlices({
        kind: doc.frontmatter?.kind,
        presetId: input.preset.presetId,
        namespaceId: input.namespaceId,
        ownerPrincipalId: input.ownerPrincipalId,
        specId: input.specId,
        itemVersion,
        nowIso: input.nowIso,
        unitId: doc.units[0]?.id,
        lectures: doc.lectures,
        questions: allQuestions,
        toSafeId: toKernelSafeId,
      });

      if (lessonSlices.sliceItems.length > 0) {
        for (const sliceItem of lessonSlices.sliceItems) {
          items.push(sliceItem);
          emittedItemIds.add(sliceItem.itemId);
        }
      } else if (doc.frontmatter?.kind !== 'lesson' || allQuestions.length === 0) {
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
            publicPayload: { title: lec.title, markdown: lec.markdown, headings: lec.headings },
            restrictedAssetKeys: [],
            restrictedAssets: {},
            createdAt: input.nowIso,
          });
          emittedItemIds.add(safeId);
        });
      }

      const resolveNodeMaterialRefs = (
        effectiveRefs: readonly MaterialRef[],
      ): { readonly itemId: ItemId; readonly version: ItemVersion }[] => {
        const groupedByMaterial = new Map<string, MaterialRef[]>();
        for (const mr of effectiveRefs) {
          const bucket = groupedByMaterial.get(mr.material);
          if (bucket) bucket.push(mr);
          else groupedByMaterial.set(mr.material, [mr]);
        }

        const resolved: { readonly itemId: ItemId; readonly version: ItemVersion }[] = [];
        const seenResolved = new Set<string>();

        for (const [rawMatId, refsForMat] of groupedByMaterial.entries()) {
          const mat = materialByRawId.get(rawMatId);
          const fullItemId = materialItemIdByRawId.get(rawMatId);
          if (!mat || !fullItemId) continue;

          const allowsFullMaterial = refsForMat.some((r) => r.segs === undefined);
          let targetItemId = fullItemId;

          if (!allowsFullMaterial) {
            const orderedAnchorIds = mat.anchors.map((a) => a.id);
            const selectedSet = new Set<string>();
            for (const r of refsForMat) {
              if (r.segs !== undefined) {
                for (const id of expandSelectionIds(r.segs, orderedAnchorIds)) selectedSet.add(id);
              }
            }
            const orderedSelected = orderedAnchorIds.filter((id) => selectedSet.has(id));
            if (orderedSelected.length === 0) continue;
            const sliced = extractAuthorizedMaterialSlice(mat, orderedSelected);
            if (!sliced.contentMd) continue;
            const sliceKey = `mat_slice_${computeJcsDigest([mat.id, mat.title ?? null, orderedSelected, sliced])}`;
            targetItemId = toKernelSafeId(sliceKey, 'mat') as ItemId;
            if (!emittedItemIds.has(targetItemId)) {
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
                publicPayload: toPlainRecord(pubSliced),
                restrictedAssetKeys: [],
                restrictedAssets: {},
                createdAt: input.nowIso,
              });
              emittedItemIds.add(targetItemId);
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

      // 5. Compile Questions -> ContentItem + Kernel NodeSpec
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
          q.materialRefs ?? [],
        );

        const restrictedAssets: Record<string, unknown> = { question: q };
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
          publicPayload: buildPublicQuestionPayload(q, effectiveMaterialRefs),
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
              (k) => toKernelSafeId(k, 'obj') as ObjectiveId,
            ),
          },
        ];

        const beforeLectureRef = lessonSlices.beforeByQuestionId.get(q.id);
        const afterLectureRef = lessonSlices.afterByQuestionId.get(q.id);
        const matRefs = [
          ...(beforeLectureRef ? [beforeLectureRef] : []),
          ...resolveNodeMaterialRefs(effectiveMaterialRefs),
          ...(afterLectureRef ? [afterLectureRef] : []),
        ];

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
      const probePolicies = input.preset.buildPolicies(input.presetOptions);
      const supportsHints =
        probePolicies.reveal.allowHintBeforeSubmit ||
        probePolicies.reveal.allowedScaffolds.includes('hint');
      const effectiveHintKeys =
        input.presetOptions?.progressiveHintAssetKeys !== undefined
          ? [...input.presetOptions.progressiveHintAssetKeys]
          : hintKeys;
      const policies = input.preset.buildPolicies({
        ...input.presetOptions,
        ...(supportsHints ? { progressiveHintAssetKeys: effectiveHintKeys } : {}),
      });
      const baseMaxAssets = input.preset.maxDisclosableAssetKeys.filter((k) => !/^hint_\d+$/.test(k));
      const maxDisclosableAssetKeys = supportsHints
        ? [...new Set([...baseMaxAssets, ...effectiveHintKeys])]
        : baseMaxAssets;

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
        maxDisclosableAssetKeys,
      };

      return { ok: true, value: { items, spec } };
    } catch (err) {
      return { ok: false, error: { code: 'VALIDATION_FAILED', message: err instanceof Error ? err.message : String(err), retryable: false } };
    }
  }
}
