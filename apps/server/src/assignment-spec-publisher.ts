import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  KERNEL_ID_PATTERN,
  computeJcsDigest,
  type ActorContext,
  type Clock,
  type ContentItem,
  type ItemId,
  type NodeId,
  type SpecDocument,
  type SpecId,
  type SpecVersion,
} from '@learning-kernel/core';
import type { RestartableOwnClassKernel, SpecPreset } from '@ownclass/plugins';
import { questionPublicSchema } from '@tutor/contract';
import {
  HOST_PROGRESSIVE_HINT_ASSET_KEYS,
  resolveProgressiveHintAssetKeys,
} from './course-lesson-policy.js';

export interface AssignmentUnitSpecSource {
  readonly unit_id: string;
  readonly title: string;
  readonly question_count: number;
  readonly markdown: string;
  readonly source_spec_id?: string | undefined;
  readonly source_spec_version?: string | undefined;
}

const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const idSchema = z.string().min(1).max(128).regex(KERNEL_ID_PATTERN);
const specIdSchema = idSchema.transform((value) => value as SpecId);
const itemId = (value: string) => idSchema.transform((v) => v as ItemId).parse(value);
const nodeId = (value: string) => idSchema.transform((v) => v as NodeId).parse(value);
const specVersionSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/)
  .transform((v) => v as SpecVersion);

const HINT_KEY_RE = /^hint_(\d+)$/;

const storedSpecJsonSchema = z.object({
  defaultPolicies: z
    .object({
      reveal: z
        .object({
          allowHintBeforeSubmit: z.boolean().optional(),
          allowedScaffolds: z.array(z.string()).optional(),
        })
        .optional(),
      feedback: z
        .object({
          mode: z.string(),
          progressiveHintAssetKeys: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
});

const fallbackUnitRowSchema = z.object({
  unit_id: z.string(),
  title: z.string(),
  question_count: z.number().int(),
  markdown: z.string(),
  source_spec_id: z.string().optional(),
  source_spec_version: z.string().optional(),
});

function storedSpecSupportsInstantHints(
  parsed: z.infer<typeof storedSpecJsonSchema>,
): boolean {
  const reveal = parsed.defaultPolicies?.reveal;
  return Boolean(
    reveal?.allowHintBeforeSubmit && reveal.allowedScaffolds?.includes('hint'),
  );
}

export function assignmentPreset(perQuestion: boolean): SpecPreset {
  return {
    presetId: 'host.assignment',
    description: 'Host-owned assignment submission and feedback',
    lockedPolicyKeys: ['retry', 'reveal', 'feedback', 'rollup'],
    startRunOverridableKeys: ['timing'],
    maxDisclosableAssetKeys: perQuestion
      ? [...HOST_PROGRESSIVE_HINT_ASSET_KEYS, 'answer', 'solution']
      : ['answer', 'solution'],
    buildPolicies: (opts) => ({
      retry: {
        maxAttempts: 1,
        lockOn: ['any_submit'],
        allowAmendOnIncomplete: false,
        maxAmendmentsPerAttempt: 0,
        allowPostRevealPractice: false,
      },
      reveal: {
        allowWhen: 'never',
        allowHintBeforeSubmit: perQuestion,
        allowedScaffolds: perQuestion ? ['hint'] : [],
      },
      feedback: {
        mode: perQuestion ? 'immediate_full' : 'manual_release',
        allowPerNodeBreakdown: perQuestion,
        onWrongOrIncomplete: { verdictFields: ['outcome', 'score'], assetKeys: ['answer', 'solution'] },
        onCorrectOrRevealed: { verdictFields: ['outcome', 'score'], assetKeys: ['answer', 'solution'] },
        ...(perQuestion
          ? {
              progressiveHintAssetKeys: resolveProgressiveHintAssetKeys(
                opts?.progressiveHintAssetKeys,
                true,
              ),
            }
          : {}),
      },
      rollup: {
        lanePrecedence: ['manual', 'ta', 'auto', 'self'],
        objectiveLanes: ['manual', 'ta', 'auto'],
        excludeSelfAuthoredFromObjective: true,
        fallbackToSelfAuthoredOnRevoke: false,
        unitAggregation: 'all_correct',
        attemptAggregation: 'first_attempt',
        summaryBasis: 'objective_only',
        denominatorPolicy: 'all_required_nodes',
      },
      timing: { mode: 'none' },
    }),
  };
}

export async function publishAssignmentSpec(input: {
  readonly db: Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly clock: Clock;
  readonly actor: ActorContext;
  readonly assignmentId: string;
  readonly units: readonly AssignmentUnitSpecSource[];
  readonly perQuestion: boolean;
  readonly revision?: string;
  readonly onFail: (code: string, message: string, status?: 400 | 409) => never;
}): Promise<SpecId> {
  const { db, handle, clock, actor, assignmentId, units, perQuestion, onFail } = input;
  const revision = input.revision ?? '1.0.0';
  const revSlug = revision.replaceAll('.', '_');
  const baseSlug = perQuestion ? 'instant' : 'blind';
  let specId = specIdSchema.parse(`assignment_${assignmentId}_${baseSlug}_${revSlug}`);
  if (perQuestion) {
    const existingRow = z
      .object({ spec_json: z.string() })
      .optional()
      .parse(
        db
          .prepare('SELECT spec_json FROM compiled_specs WHERE namespace_id=? AND spec_id=? AND version=?')
          .get(actor.namespaceId, specId, revision),
      );
    if (existingRow) {
      const parsedExisting = storedSpecJsonSchema.safeParse(JSON.parse(existingRow.spec_json) as unknown);
      if (!parsedExisting.success || !storedSpecSupportsInstantHints(parsedExisting.data)) {
        specId = specIdSchema.parse(`assignment_${assignmentId}_instant_h2_${revSlug}`);
      }
    }
  }

  const compiler = handle.app.compilers.get('ownclass.md-dsl');
  if (!compiler.ok) return onFail(compiler.error.code, compiler.error.message);
  const preset = assignmentPreset(perQuestion);
  const items: ContentItem[] = [];
  const nodes: SpecDocument['nodes'][number][] = [];
  const origins: { nodeId: string; unit: AssignmentUnitSpecSource; questionId: string; publicDigest: string }[] = [];

  for (const [index, unit] of units.entries()) {
    const compiled = compiler.value.compile({
      namespaceId: actor.namespaceId,
      ownerPrincipalId: actor.principalId,
      specId: `${specId}_${index}`,
      specVersion: revision,
      source: unit.markdown,
      preset,
      nowIso: clock.nowIso(),
    });
    if (!compiled.ok) return onFail(compiled.error.code, compiled.error.message);
    const renameItem = (id: ItemId) => itemId(`aq_${hash(`${specId}:${index}:${id}`)}`);
    const renameNode = (id: NodeId) => nodeId(`an_${hash(`${specId}:${index}:${id}`)}`);
    for (const item of compiled.value.items) items.push({ ...item, itemId: renameItem(item.itemId) });
    for (const node of compiled.value.spec.nodes) {
      if (node.activationCondition || node.policyOverrides || node.slots.some((s) => s.referenceSlot)) {
        return onFail('UNSUPPORTED_COMPOSITION', '此单元需要未提供的组合规则。');
      }
      const ref = node.slots.find((slot) => slot.itemRef)?.itemRef;
      const item =
        ref && compiled.value.items.find((candidate) => candidate.itemId === ref.itemId && candidate.version === ref.version);
      if (item?.kind.startsWith('ownclass.question.')) {
        const question = questionPublicSchema.parse(item.publicPayload);
        origins.push({
          nodeId: renameNode(node.nodeId),
          unit,
          questionId: question.id,
          publicDigest: computeJcsDigest(item.publicPayload),
        });
      }
      nodes.push({
        ...node,
        nodeId: renameNode(node.nodeId),
        dependsOn: node.dependsOn.map(renameNode),
        materialRefs: node.materialRefs.map((r) => ({ ...r, itemId: renameItem(r.itemId) })),
        slots: node.slots.map((s) => ({
          ...s,
          ...(s.itemRef ? { itemRef: { ...s.itemRef, itemId: renameItem(s.itemRef.itemId) } } : {}),
        })),
      });
    }
  }

  for (const item of items) {
    const put = await handle.app.kernel.putContentItem(actor, item);
    if (!put.ok && !put.error.message.includes('already exists')) return onFail(put.error.code, put.error.message);
  }

  const collectedHintKeys = [
    ...new Set(
      items.flatMap((it) => (it.restrictedAssetKeys ?? []).filter((k) => HINT_KEY_RE.test(k))),
    ),
  ].sort((a, b) => Number(HINT_KEY_RE.exec(a)?.[1] ?? 0) - Number(HINT_KEY_RE.exec(b)?.[1] ?? 0));

  const registered = await handle.app.kernel.registerSpec(actor, {
    schemaVersion: 1,
    namespaceId: actor.namespaceId,
    specId,
    version: specVersionSchema.parse(revision),
    ephemeral: false,
    nodes,
    defaultPolicies: preset.buildPolicies(
      perQuestion ? { progressiveHintAssetKeys: collectedHintKeys } : undefined,
    ),
    lockedPolicyKeys: preset.lockedPolicyKeys,
    startRunOverridableKeys: preset.startRunOverridableKeys,
    maxDisclosableAssetKeys: preset.maxDisclosableAssetKeys,
  });
  if (!registered.ok) return onFail(registered.error.code, registered.error.message);

  db.transaction(() => {
    db.prepare('INSERT OR IGNORE INTO host_assignment_specs(namespace_id,spec_id,assignment_id) VALUES (?,?,?)').run(
      actor.namespaceId,
      specId,
      assignmentId,
    );
    const insert = db.prepare(
      `INSERT OR IGNORE INTO host_assignment_question_origins
        (namespace_id,spec_id,spec_version,node_id,unit_id,unit_title,question_id,source_spec_id,source_spec_version,source_revision,public_digest)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const origin of origins) {
      insert.run(
        actor.namespaceId,
        specId,
        revision,
        origin.nodeId,
        origin.unit.unit_id,
        origin.unit.title,
        origin.questionId,
        origin.unit.source_spec_id ?? null,
        origin.unit.source_spec_version ?? null,
        hash(origin.unit.markdown),
        origin.publicDigest,
      );
    }
  }).immediate();

  return specId;
}

export async function resolveAssignmentModeSpec(input: {
  readonly db: Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly clock: Clock;
  readonly authorActor: ActorContext;
  readonly assignment: {
    readonly id: string;
    readonly unit_id: string | null;
    readonly spec_id: SpecId;
    readonly spec_version: SpecVersion;
  };
  readonly storedUnits: readonly AssignmentUnitSpecSource[];
  readonly mode: 'per_question' | 'after_attempt';
  readonly onFail: (code: string, message: string, status?: 400 | 409) => never;
}): Promise<SpecId> {
  const { db, handle, clock, authorActor, assignment, mode, onFail } = input;
  const perQuestion = mode === 'per_question';
  const revSlug = assignment.spec_version.replaceAll('.', '_');
  const candidates = new Set<string>(
    perQuestion
      ? [
          `assignment_${assignment.id}_instant_h2_${revSlug}`,
          `assignment_${assignment.id}_instant_${revSlug}`,
        ]
      : [`assignment_${assignment.id}_blind_${revSlug}`],
  );
  const suffixMatch = /^(.+)_(blind|instant|instant_h2)_([0-9]+_[0-9]+_[0-9]+)$/.exec(assignment.spec_id);
  if (suffixMatch) {
    if (perQuestion) {
      candidates.add(`${suffixMatch[1]}_instant_h2_${suffixMatch[3]}`);
      candidates.add(`${suffixMatch[1]}_instant_${suffixMatch[3]}`);
    } else {
      candidates.add(`${suffixMatch[1]}_blind_${suffixMatch[3]}`);
    }
  }
  const storedSpecs = z
    .array(z.object({ spec_id: z.string() }))
    .parse(
      db
        .prepare('SELECT spec_id FROM host_assignment_specs WHERE namespace_id=? AND assignment_id=?')
        .all(authorActor.namespaceId, assignment.id),
    );
  for (const row of storedSpecs) {
    if (!row.spec_id.startsWith('v2_frozen_')) candidates.add(row.spec_id);
  }
  if (!assignment.spec_id.startsWith('v2_frozen_')) candidates.add(assignment.spec_id);

  let anyRegisteredFallback: SpecId | undefined;
  let legacyInstantFallback: SpecId | undefined;
  for (const candidate of candidates) {
    const parsedId = specIdSchema.safeParse(candidate);
    if (!parsedId.success) continue;
    const specRow = z
      .object({ spec_json: z.string() })
      .optional()
      .parse(
        db
          .prepare('SELECT spec_json FROM compiled_specs WHERE namespace_id=? AND spec_id=? AND version=?')
          .get(authorActor.namespaceId, parsedId.data, assignment.spec_version),
      );
    if (!specRow) continue;
    if (anyRegisteredFallback === undefined) anyRegisteredFallback = parsedId.data;
    const parsedSpec = storedSpecJsonSchema.safeParse(JSON.parse(specRow.spec_json) as unknown);
    const feedbackMode = parsedSpec.success ? parsedSpec.data.defaultPolicies?.feedback?.mode : undefined;
    const matchesMode = perQuestion
      ? feedbackMode === 'immediate_full' || feedbackMode === 'progressive'
      : feedbackMode === 'manual_release' || feedbackMode === 'run_summary_only';
    if (!matchesMode) continue;
    if (!perQuestion) return parsedId.data;
    if (parsedSpec.success && storedSpecSupportsInstantHints(parsedSpec.data)) {
      return parsedId.data;
    }
    if (legacyInstantFallback === undefined) legacyInstantFallback = parsedId.data;
  }

  let units = [...input.storedUnits];
  if (units.length === 0 && assignment.unit_id !== null) {
    const fallbackUnit = db
      .prepare(
        'SELECT id AS unit_id, title, question_count, markdown, spec_id AS source_spec_id, spec_version AS source_spec_version FROM host_library_units WHERE namespace_id=? AND id=?',
      )
      .get(authorActor.namespaceId, assignment.unit_id);
    if (fallbackUnit) units = [fallbackUnitRowSchema.parse(fallbackUnit)];
  }
  if (units.length > 0) {
    return publishAssignmentSpec({
      db,
      handle,
      clock,
      actor: authorActor,
      assignmentId: assignment.id,
      units,
      perQuestion,
      revision: assignment.spec_version,
      onFail,
    });
  }
  if (perQuestion && legacyInstantFallback) return legacyInstantFallback;
  if (anyRegisteredFallback && !perQuestion) return anyRegisteredFallback;
  return onFail('SPEC_NOT_FOUND', '作业缺少对应反馈模式的题目规格。', 409);
}
