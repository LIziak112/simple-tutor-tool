import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { computeJcsDigest, type ActorContext, type CompiledSpec, type PublicContentItem } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import { questionPublicSchema } from '@tutor/contract';

const digest = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const sourceSchema = z.object({ node_id: z.string(), unit_id: z.string(), unit_title: z.string(), question_id: z.string(),
  source_spec_id: z.string().nullable(), source_spec_version: z.string().nullable(), source_revision: z.string(), public_digest: z.string() });
const wrongSourceSchema = z.object({ spec_id: z.string(), node_id: z.string(), question_key: z.string(),
  unit_id: z.string().nullable(), unit_title: z.string().nullable(), source_revision: z.string(), public_digest: z.string(),
});
const assignmentUnitSchema = z.object({ assignment_id: z.string(), unit_id: z.string(), title: z.string(),
  sort_order: z.number().int(), markdown: z.string(), assignment_spec_version: z.string().nullable().optional(),
});
const specKey = (specId: string, version: string) => JSON.stringify([specId, version]);
function groupBy<Key, Row>(rows: readonly Row[], keyOf: (row: Row) => Key) {
  const groups = new Map<Key, Row[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return groups;
}

export function readLearningQuestionSources(db: Database.Database, namespaceId: string,
  runs: readonly { runId: string; spec: CompiledSpec }[],
  origins: ReadonlyMap<string, { source_type: 'assignment' | 'course' | 'wrong'; assignment_id: string | null }>,
) {
  const refs = `[${[...new Set(runs.map(({ spec }) => specKey(spec.specId, spec.version)))].join(',')}]`;
  const assignmentOrigins = sourceSchema.extend({ spec_id: z.string(), spec_version: z.string() }).array().parse(db.prepare(`
    SELECT o.* FROM host_assignment_question_origins o WHERE o.namespace_id=? AND (o.spec_id, o.spec_version) IN
    (SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]') FROM json_each(?))`).all(namespaceId, refs));
  const wrongOrigins = wrongSourceSchema.array().parse(db.prepare(`
    SELECT o.* FROM host_wrong_practice_sources o WHERE o.namespace_id=? AND o.spec_id IN
    (SELECT json_extract(value,'$[0]') FROM json_each(?))`).all(namespaceId, refs));
  const assignmentsBySpec = groupBy(assignmentOrigins, row => specKey(row.spec_id, row.spec_version));
  const assignmentIds = new Set<string>();
  for (const { runId, spec } of runs) {
    const origin = origins.get(runId);
    if (origin?.source_type === 'assignment' && origin.assignment_id && (assignmentsBySpec.get(specKey(spec.specId, spec.version))?.length ?? 0) < spec.nodes.length) {
      assignmentIds.add(origin.assignment_id);
    }
  }
  const assignmentUnits = assignmentUnitSchema.array().parse(db.prepare(`
    SELECT u.assignment_id, u.unit_id, u.title, u.sort_order, u.markdown, a.spec_version AS assignment_spec_version
    FROM host_assignment_units u
    LEFT JOIN host_assignments a ON a.namespace_id = u.namespace_id AND a.id = u.assignment_id
    WHERE u.namespace_id = ?
      AND u.assignment_id IN (SELECT value FROM json_each(?))
    ORDER BY u.assignment_id, u.sort_order`)
    .all(namespaceId, JSON.stringify([...assignmentIds])));
  return { assignmentsBySpec, wrongBySpec: groupBy(wrongOrigins, row => row.spec_id),
    unitsByAssignment: groupBy(assignmentUnits, row => row.assignment_id) };
}

export interface LearningQuestionOrigin {
  readonly questionKey: string;
  readonly unitId: string | null;
  readonly unitTitle: string | null;
  readonly revision: string;
}

/** Call only after authorizing this run. Frozen Host origin identifies a question; the bootstrap supplies all displayed content. */
export function questionOriginsForRun(
  handle: RestartableOwnClassKernel, data: ReturnType<typeof readLearningQuestionSources>, actor: ActorContext, runId: string,
  spec: CompiledSpec, publicItems: readonly PublicContentItem[],
  origin: { readonly source_type: 'assignment' | 'course' | 'wrong'; readonly assignment_id: string | null; readonly unit_id: string | null; readonly unit_title: string | null } | undefined,
): ReadonlyMap<string, LearningQuestionOrigin> {
  const rows = data.assignmentsBySpec.get(specKey(spec.specId, spec.version)) ?? [];
  const sources = new Map<string, z.infer<typeof sourceSchema>>(rows.map(row => [row.node_id, row]));
  const wrongRows = origin?.source_type === 'wrong' ? data.wrongBySpec.get(spec.specId) ?? [] : [];
  const wrongSources = new Map(wrongRows.map(row => [row.node_id, row]));
  if (origin?.source_type === 'assignment' && origin.assignment_id && sources.size < spec.nodes.length) {
    // Legacy rows have frozen Markdown but no composition map. Reproduce only the original deterministic
    // node remap and require exact public-payload equality below. Never infer origin from q.id or live library rows.
    const units = data.unitsByAssignment.get(origin.assignment_id) ?? [];
    const revSlugMatch = /_(?:blind|instant|instant_h2)_(\d+_\d+_\d+)$/.exec(spec.specId);
    const revFromSpecId = revSlugMatch?.[1]?.replaceAll('_', '.');
    const compiler = handle.app.compilers.get('ownclass.md-dsl'); const preset = handle.app.presets.get('instant_practice');
    if (compiler.ok && preset.ok) for (const unit of units) {
      const assignmentRevision = unit.assignment_spec_version ?? revFromSpecId ?? spec.version;
      const revSlug = assignmentRevision.replaceAll('.', '_');
      const compiled = compiler.value.compile({ namespaceId: actor.namespaceId, ownerPrincipalId: actor.principalId,
        specId: `assignment_${origin.assignment_id}_${revSlug}_${unit.sort_order}`, specVersion: spec.version, source: unit.markdown, preset: preset.value, nowIso: '1970-01-01T00:00:00.000Z' });
      if (!compiled.ok) continue;
      for (const node of compiled.value.spec.nodes) {
        const ref = node.slots.find(slot => slot.itemRef)?.itemRef;
        const item = ref && compiled.value.items.find(item => item.itemId === ref.itemId && item.version === ref.version);
        if (!item?.kind.startsWith('ownclass.question.')) continue;
        const parsed = questionPublicSchema.safeParse(item.publicPayload); if (!parsed.success) continue;
        const candidateNodeIds = new Set<string>([
          `an_${digest(`${origin.assignment_id}:${assignmentRevision}:${unit.sort_order}:${node.nodeId}`)}`,
          `an_${digest(`${origin.assignment_id}:${spec.version}:${unit.sort_order}:${node.nodeId}`)}`,
          `an_${digest(`${spec.specId}:${unit.sort_order}:${node.nodeId}`)}`,
        ]);
        const publicDigest = computeJcsDigest(item.publicPayload);
        const sourceRevision = digest(unit.markdown);
        for (const mapped of candidateNodeIds) {
          if (sources.has(mapped)) continue;
          sources.set(mapped, { node_id: mapped, unit_id: unit.unit_id, unit_title: unit.title, question_id: parsed.data.id,
            source_spec_id: null, source_spec_version: null, source_revision: sourceRevision, public_digest: publicDigest });
        }
      }
    }
  }
  const result = new Map<string, LearningQuestionOrigin>();
  for (const node of spec.nodes) {
    const ref = node.slots.find(slot => slot.itemRef)?.itemRef;
    const item = ref && publicItems.find(item => item.itemId === ref.itemId && item.version === ref.version);
    if (!item?.kind.startsWith('ownclass.question.')) continue;
    const question = questionPublicSchema.safeParse(item.publicPayload); if (!question.success) continue;
    const frozenWrong = wrongSources.get(node.nodeId);
    if (frozenWrong && frozenWrong.public_digest === computeJcsDigest(item.publicPayload)) {
      result.set(node.nodeId, { questionKey: frozenWrong.question_key, unitId: frozenWrong.unit_id,
        unitTitle: frozenWrong.unit_title, revision: frozenWrong.source_revision });
      continue;
    }
    const source = sources.get(node.nodeId);
    const proven = source?.question_id === question.data.id && source.public_digest === computeJcsDigest(item.publicPayload) ? source : undefined;
    const unitId = proven?.unit_id ?? (origin?.source_type === 'course' ? origin.unit_id : null);
    const identity = unitId ? ['unit', unitId, question.data.id]
      : origin?.source_type === 'assignment' ? ['unknown-run', runId, node.nodeId] : ['spec', spec.specId, node.nodeId];
    result.set(node.nodeId, {
      questionKey: `source_${digest(JSON.stringify([actor.namespaceId, ...identity]))}`,
      unitId, unitTitle: proven?.unit_title ?? (origin?.source_type === 'course' ? origin.unit_title : null),
      revision: proven ? `${proven.source_spec_id ?? 'frozen'}@${proven.source_spec_version ?? proven.source_revision}:${proven.public_digest}`
        : `${spec.specId}@${spec.version}:${item.itemId}@${item.version}`,
    });
  }
  return result;
}


/** Run-scoped public identity used by authorized reviews and memo references. */
export function frozenQuestionRevision(runId: string, nodeId: string, itemId: string, itemVersion: string): string {
  return `${runId}:${nodeId}:${itemId}@${itemVersion}`;
}
