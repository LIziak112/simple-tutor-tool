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
import {
  buildHostAssignmentPreset,
  type RestartableOwnClassKernel,
  type SpecPreset,
} from '@ownclass/plugins';
import { questionPublicSchema } from '@tutor/contract';
import { compareSemVerDesc, nextAvailablePatchSemVer } from './course-lesson-policy.js';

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

const storedSpecVersionRowsSchema = z.array(
  z.object({
    version: z.string(),
    spec_json: z.string(),
  }),
);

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
  const feedback = parsed.defaultPolicies?.feedback;
  return Boolean(
    reveal?.allowHintBeforeSubmit === true &&
      reveal.allowedScaffolds?.includes('hint') &&
      Array.isArray(feedback?.progressiveHintAssetKeys),
  );
}

export function assignmentPreset(perQuestion: boolean): SpecPreset {
  return buildHostAssignmentPreset(perQuestion);
}

function collectHintKeysFromItems(items: readonly ContentItem[]): string[] {
  return [
    ...new Set(
      items.flatMap((it) => (it.restrictedAssetKeys ?? []).filter((k) => HINT_KEY_RE.test(k))),
    ),
  ].sort((a, b) => Number(HINT_KEY_RE.exec(a)?.[1] ?? 0) - Number(HINT_KEY_RE.exec(b)?.[1] ?? 0));
}

export async function publishAssignmentSpecs(input: {
  readonly db: Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly clock: Clock;
  readonly actor: ActorContext;
  readonly assignmentId: string;
  readonly units: readonly AssignmentUnitSpecSource[];
  readonly modes: readonly boolean[];
  readonly revision?: string;
  readonly targetSpecVersion?: string;
  readonly onFail: (code: string, message: string, status?: 400 | 409) => never;
}): Promise<readonly { readonly perQuestion: boolean; readonly specId: SpecId; readonly specVersion: SpecVersion }[]> {
  const { db, handle, clock, actor, assignmentId, units, modes, onFail } = input;
  const revision = input.revision ?? '1.0.0';
  const targetVersion = specVersionSchema.parse(input.targetSpecVersion ?? revision);
  const revSlug = revision.replaceAll('.', '_');

  const compiler = handle.app.compilers.get('ownclass.md-dsl');
  if (!compiler.ok) return onFail(compiler.error.code, compiler.error.message);
  const basePreset = assignmentPreset(false);
  const items: ContentItem[] = [];
  const nodes: SpecDocument['nodes'][number][] = [];
  const origins: { nodeId: string; unit: AssignmentUnitSpecSource; questionId: string; publicDigest: string }[] = [];
  const nowIso = clock.nowIso();

  for (const [index, unit] of units.entries()) {
    const compiled = compiler.value.compile({
      namespaceId: actor.namespaceId,
      ownerPrincipalId: actor.principalId,
      specId: `assignment_${assignmentId}_${revSlug}_${index}`,
      specVersion: revision,
      source: unit.markdown,
      preset: basePreset,
      nowIso,
    });
    if (!compiled.ok) return onFail(compiled.error.code, compiled.error.message);
    const renameItem = (id: ItemId) => itemId(`aq_${hash(`${assignmentId}:${revision}:${index}:${id}`)}`);
    const renameNode = (id: NodeId) => nodeId(`an_${hash(`${assignmentId}:${revision}:${index}:${id}`)}`);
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

  const collectedHintKeys = collectHintKeysFromItems(items);
  const uniqueModes = [...new Set(modes)];
  const specDocs: SpecDocument[] = [];
  const publishedMeta: { readonly perQuestion: boolean; readonly specId: SpecId; readonly specVersion: SpecVersion }[] = [];

  for (const perQuestion of uniqueModes) {
    const modeSlug = perQuestion ? 'instant' : 'blind';
    const specId = specIdSchema.parse(`assignment_${assignmentId}_${modeSlug}_${revSlug}`);
    const preset = assignmentPreset(perQuestion);
    const maxDisclosableAssetKeys = perQuestion
      ? [...new Set([...preset.maxDisclosableAssetKeys, ...collectedHintKeys])]
      : preset.maxDisclosableAssetKeys;
    specDocs.push({
      schemaVersion: 1,
      namespaceId: actor.namespaceId,
      specId,
      version: targetVersion,
      ephemeral: false,
      nodes,
      defaultPolicies: preset.buildPolicies(
        perQuestion ? { progressiveHintAssetKeys: collectedHintKeys } : undefined,
      ),
      lockedPolicyKeys: preset.lockedPolicyKeys,
      startRunOverridableKeys: preset.startRunOverridableKeys,
      maxDisclosableAssetKeys,
    });
    publishedMeta.push({ perQuestion, specId, specVersion: targetVersion });
  }

  const published = await handle.app.publishCompiledBatch(
    actor,
    { items, specs: specDocs },
    () => {
      const insertSpec = db.prepare(
        'INSERT OR IGNORE INTO host_assignment_specs(namespace_id,spec_id,assignment_id) VALUES (?,?,?)',
      );
      const insertOrigin = db.prepare(
        `INSERT OR IGNORE INTO host_assignment_question_origins
          (namespace_id,spec_id,spec_version,node_id,unit_id,unit_title,question_id,source_spec_id,source_spec_version,source_revision,public_digest)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      );
      for (const entry of publishedMeta) {
        insertSpec.run(actor.namespaceId, entry.specId, assignmentId);
        for (const origin of origins) {
          insertOrigin.run(
            actor.namespaceId,
            entry.specId,
            entry.specVersion,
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
      }
    },
  );
  if (!published.ok) return onFail(published.error.code, published.error.message);

  return publishedMeta;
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
  readonly targetSpecVersion?: string;
  readonly onFail: (code: string, message: string, status?: 400 | 409) => never;
}): Promise<SpecId> {
  const res = await publishAssignmentSpecs({
    db: input.db,
    handle: input.handle,
    clock: input.clock,
    actor: input.actor,
    assignmentId: input.assignmentId,
    units: input.units,
    modes: [input.perQuestion],
    ...(input.revision !== undefined ? { revision: input.revision } : {}),
    ...(input.targetSpecVersion !== undefined ? { targetSpecVersion: input.targetSpecVersion } : {}),
    onFail: input.onFail,
  });
  return res[0]!.specId;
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
}): Promise<{ readonly specId: SpecId; readonly specVersion: SpecVersion }> {
  const { db, handle, clock, authorActor, assignment, mode, onFail } = input;
  const perQuestion = mode === 'per_question';
  const revSlug = assignment.spec_version.replaceAll('.', '_');
  const canonicalSpecId = `assignment_${assignment.id}_${perQuestion ? 'instant' : 'blind'}_${revSlug}`;
  const candidates = new Set<string>([canonicalSpecId]);

  const suffixMatch = /^(.+)_(blind|instant|instant_h2)_([0-9]+_[0-9]+_[0-9]+)$/.exec(assignment.spec_id);
  if (suffixMatch) {
    candidates.add(`${suffixMatch[1]}_${perQuestion ? 'instant' : 'blind'}_${suffixMatch[3]}`);
  }
  const storedSpecs = z
    .array(z.object({ spec_id: z.string() }))
    .parse(
      db
        .prepare('SELECT spec_id FROM host_assignment_specs WHERE namespace_id=? AND assignment_id=?')
        .all(authorActor.namespaceId, assignment.id),
    );
  for (const row of storedSpecs) {
    if (!row.spec_id.startsWith('v2_frozen_') && !row.spec_id.includes('_h2_')) {
      candidates.add(row.spec_id);
    }
  }
  for (const row of storedSpecs) {
    if (!row.spec_id.startsWith('v2_frozen_')) candidates.add(row.spec_id);
  }
  if (!assignment.spec_id.startsWith('v2_frozen_')) candidates.add(assignment.spec_id);

  let anyRegisteredFallback: { readonly specId: SpecId; readonly specVersion: SpecVersion } | undefined;
  let legacyInstantFallback: { readonly specId: SpecId; readonly specVersion: SpecVersion } | undefined;
  const versionsByCandidate = new Map<string, string[]>();

  for (const candidate of candidates) {
    const parsedId = specIdSchema.safeParse(candidate);
    if (!parsedId.success) continue;
    const rows = storedSpecVersionRowsSchema.parse(
      db
        .prepare('SELECT version, spec_json FROM compiled_specs WHERE namespace_id=? AND spec_id=?')
        .all(authorActor.namespaceId, parsedId.data),
    );
    if (rows.length === 0) continue;
    const sortedRows = [...rows].sort((a, b) => compareSemVerDesc(a.version, b.version));
    versionsByCandidate.set(
      parsedId.data,
      sortedRows.map((r) => r.version),
    );
    for (const specRow of sortedRows) {
      const parsedVer = specVersionSchema.safeParse(specRow.version);
      if (!parsedVer.success) continue;
      if (anyRegisteredFallback === undefined) {
        anyRegisteredFallback = { specId: parsedId.data, specVersion: parsedVer.data };
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(specRow.spec_json) as unknown;
      } catch {
        continue;
      }
      const parsedSpec = storedSpecJsonSchema.safeParse(parsedJson);
      const feedbackMode = parsedSpec.success ? parsedSpec.data.defaultPolicies?.feedback?.mode : undefined;
      const matchesMode = perQuestion
        ? feedbackMode === 'immediate_full' || feedbackMode === 'progressive'
        : feedbackMode === 'manual_release' || feedbackMode === 'run_summary_only';
      if (!matchesMode) continue;
      if (!perQuestion) {
        return { specId: parsedId.data, specVersion: parsedVer.data };
      }
      if (parsedSpec.success && storedSpecSupportsInstantHints(parsedSpec.data)) {
        return { specId: parsedId.data, specVersion: parsedVer.data };
      }
      if (legacyInstantFallback === undefined) {
        legacyInstantFallback = { specId: parsedId.data, specVersion: parsedVer.data };
      }
    }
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
    const targetSpecId = specIdSchema.parse(canonicalSpecId);
    const existingVersions = versionsByCandidate.get(targetSpecId) ?? [];
    const targetSpecVersion =
      existingVersions.length === 0
        ? assignment.spec_version
        : nextAvailablePatchSemVer(existingVersions, assignment.spec_version);
    const published = await publishAssignmentSpecs({
      db,
      handle,
      clock,
      actor: authorActor,
      assignmentId: assignment.id,
      units,
      modes: [perQuestion],
      revision: assignment.spec_version,
      targetSpecVersion,
      onFail,
    });
    return { specId: published[0]!.specId, specVersion: published[0]!.specVersion };
  }
  if (perQuestion && legacyInstantFallback) return legacyInstantFallback;
  if (anyRegisteredFallback && !perQuestion) return anyRegisteredFallback;
  return onFail('SPEC_NOT_FOUND', '作业缺少对应反馈模式的题目规格。', 409);
}
