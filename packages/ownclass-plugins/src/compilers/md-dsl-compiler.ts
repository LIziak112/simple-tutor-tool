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
  materialPublicSchema,
  type Question,
  questionCapabilityBindings,
  questionGroupPublicSchema,
  questionPublicSchema,
} from '@tutor/contract';
import { lintDocument, stemMdLeaksAnswers, studentStemMd } from '@tutor/md-dsl';
import type { CompiledDocumentBundle, CompileDocumentInput, ContentCompiler } from './registry.js';

/** Convert any arbitrary OwnClass entity ID (including CJK) into a deterministic KERNEL_ID_PATTERN-safe ID. */
export function toKernelSafeId(rawId: string, prefix = 'id'): string {
  if (KERNEL_ID_PATTERN.test(rawId)) return rawId;
  const hash = computeJcsDigest(rawId).split(':').at(-1)?.slice(0, 12) ?? '000000000000';
  const asciiPart = rawId.replace(/[^a-zA-Z0-9._:-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
  return asciiPart ? `${prefix}_${asciiPart}_${hash}` : `${prefix}_${hash}`;
}

function buildPublicQuestionPayload(q: Question): Record<string, unknown> {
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
  if (q.orderingItems !== undefined) {
    rawPublic['orderingItems'] = q.orderingItems.map(({ id, text, fixedPosition }) => ({
      id,
      text,
      ...(fixedPosition !== undefined ? { fixedPosition } : {}),
    }));
    rawPublic['sortableCount'] = q.orderingItems.filter((it) => !it.distractor && it.fixedPosition === undefined).length;
  }
  if (q.wordMin !== undefined) rawPublic['wordMin'] = q.wordMin;
  if (q.wordMax !== undefined) rawPublic['wordMax'] = q.wordMax;
  if (q.materialRefs !== undefined) rawPublic['materialRefs'] = q.materialRefs;

  // Enforce OwnClass fail-closed whitelist schema (`questionPublicSchema`)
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
    // 1. Run full real @tutor/md-dsl parse + 30+ lint rules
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
    const itemVersion = input.specVersion as ItemVersion;
    const materialItemIdByRawId = new Map<string, ItemId>();

    // 2. Compile top-level Materials (fail-closed via materialPublicSchema)
    for (const mat of doc.materials ?? []) {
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
    }

    // 3. Compile top-level QuestionGroups (fail-closed via questionGroupPublicSchema)
    for (const grp of doc.groups ?? []) {
      const safeId = toKernelSafeId(grp.id, 'grp') as ItemId;
      const pubGrp = questionGroupPublicSchema.parse({
        id: grp.id,
        ...(grp.title !== undefined ? { title: grp.title } : {}),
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
    }

    // 4. Compile Lectures (lecture / mixed / lesson documents)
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
    });

    // 5. Compile Questions -> ContentItem + Kernel NodeSpec
    const allQuestions = doc.units.flatMap((u) => u.questions);
    const nodes: NodeSpec[] = [];
    let maxHints = 0;

    for (const q of allQuestions) {
      const safeId = toKernelSafeId(q.id, 'q');
      const binding = questionCapabilityBindings[q.type];
      const acceptInk = binding.inputType === 'ink' || binding.evidence.format === 'ink-strokes';
      const canAutoGrade = binding.validation.shape === 'exact' && q.answers !== undefined;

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
        publicPayload: buildPublicQuestionPayload(q),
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

      const matRefs: { readonly itemId: ItemId; readonly version: ItemVersion }[] = [];
      const seenMat = new Set<string>();
      for (const mr of q.materialRefs ?? []) {
        const mapped = materialItemIdByRawId.get(mr.material);
        if (mapped && !seenMat.has(mapped)) {
          seenMat.add(mapped);
          matRefs.push({ itemId: mapped, version: itemVersion });
        }
      }

      nodes.push({
        nodeId: safeId as NodeId,
        materialRefs: matRefs,
        slots,
        submissionMode: 'atomic_all_slots',
        dependsOn: [],
        completionRole: 'required',
      });
    }

    // Lecture-only documents (0 questions) still compile cleanly with a reading acknowledgement node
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
      return { ok: false, error: { code: 'VALIDATION_FAILED', message: err instanceof Error ? err.message : String(err), retryable: false } };
    }
  }
}
