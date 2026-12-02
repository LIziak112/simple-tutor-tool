import { createHash } from 'node:crypto';
import { computeJcsDigest } from '@learning-kernel/core';
import { gradingPolicySchema, questionPublicSchema } from '@tutor/contract';
import { toKernelSafeId } from '@ownclass/plugins';
import { hasExplicitQuestionId, withQuestionId, wrapSingleQuestionMd } from '@tutor/md-dsl';

const hash = value => createHash('sha256').update(value).digest('hex');

export class HistoricalQuestionError extends Error {
  constructor(response, message) {
    super(message);
    this.responseId = response.id;
    this.questionId = response.question_id;
  }
}

export async function publishHistoricalPaper(kernelApp, actor, attemptId, responses, preset, defaultUnitId) {
  const specId = `v2_frozen_${hash(JSON.stringify([actor.namespaceId, attemptId]))}`;
  const specVersion = '1.0.0';
  const compiler = kernelApp.compilers.get('ownclass.md-dsl');
  if (!compiler.ok) throw new Error(compiler.error.message);
  const seen = new Set();
  const bindings = new Map();
  const nodes = [];
  const items = [];

  for (const response of responses) {
    const invalid = message => { throw new HistoricalQuestionError(response, message); };
    if (typeof response.id !== 'string' || !response.id || bindings.has(response.id)
      || typeof response.question_id !== 'string' || !response.question_id) {
      invalid('Invalid or repeated response identity');
    }
    const grading = gradingPolicySchema.nullish().safeParse(response.grading_policy);
    if (!grading.success) invalid('Invalid frozen grading policy');
    const gradingPolicy = grading.data;
    const unitId = response.unit_id ?? defaultUnitId;
    const identity = JSON.stringify([unitId, toKernelSafeId(response.question_id, 'q')]);
    if (seen.has(identity)) invalid('Repeated or colliding normalized question identity');
    seen.add(identity);

    let snapshot;
    try { snapshot = JSON.parse(response.question_snapshot_json); }
    catch { invalid('Invalid frozen question JSON'); }
    if (!snapshot || (snapshot.id !== undefined && snapshot.id !== response.question_id)
      || typeof snapshot.sourceMd !== 'string' || !snapshot.sourceMd.trim()) {
      invalid('Missing frozen question source or it belongs to a different question');
    }

    const source = snapshot.sourceMd.trim();
    if (snapshot.id !== response.question_id && !hasExplicitQuestionId(source)) {
      invalid('A snapshot without an explicit DSL question ID must carry the original question identity');
    }
    const prefix = `legacy_${hash(JSON.stringify([specId, unitId, response.question_id]))}`;
    const compiled = compiler.value.compile({
      namespaceId: actor.namespaceId,
      ownerPrincipalId: actor.principalId,
      specId: prefix,
      specVersion,
      source: wrapSingleQuestionMd(unitId ?? 'Frozen question', withQuestionId(source, response.question_id)),
      preset,
      nowIso: new Date().toISOString(),
    });
    if (!compiled.ok) invalid(compiled.error.message);
    const node = compiled.value.spec.nodes[0];
    const slot = node?.slots[0];
    const ref = slot?.itemRef;
    const item = compiled.value.items.find(i => ref && i.itemId === ref.itemId && i.version === ref.version);
    const question = questionPublicSchema.safeParse(item?.publicPayload);
    if (compiled.value.spec.nodes.length !== 1 || !question.success || question.data.id !== response.question_id || !ref) {
      invalid('Frozen question source did not resolve one node with the exact source identity');
    }
    const options = Array.isArray(snapshot.options)
      ? snapshot.options.map(option => typeof option === 'string' ? option : option?.text)
      : snapshot.options;
    if ((snapshot.type !== undefined && snapshot.type !== question.data.type)
      || (options !== undefined && JSON.stringify(options) !== JSON.stringify(question.data.options))) {
      invalid('Frozen public question data did not match its source');
    }
    const remap = id => `frozen_${hash(JSON.stringify([prefix, id]))}`;
    const nodeId = remap(node.nodeId);
    const publicPayload = gradingPolicy ? { ...item.publicPayload, gradingPolicy } : item.publicPayload;
    for (const entry of compiled.value.items) {
      items.push({ ...entry, itemId: remap(entry.itemId), ...(entry === item ? { publicPayload } : {}) });
    }
    nodes.push({
      ...node,
      nodeId,
      materialRefs: node.materialRefs.map(r => ({ ...r, itemId: remap(r.itemId) })),
      slots: node.slots.map(({ evaluatorDriverId, ...s }) => ({
        ...s,
        ...(evaluatorDriverId && gradingPolicy !== 'manual_only' && gradingPolicy !== 'reference_self' ? { evaluatorDriverId } : {}),
        ...(s.itemRef ? { itemRef: { ...s.itemRef, itemId: remap(s.itemRef.itemId) } } : {}),
      })),
    });
    bindings.set(response.id, { nodeId, slotId: slot.slotId, questionId: question.data.id, unitId,
      publicDigest: computeJcsDigest(publicPayload), sourceRevision: hash(JSON.stringify([response.question_version ?? 0, snapshot.sourceMd])) });
  }

  for (const item of items) {
    const put = await kernelApp.kernel.putContentItem(actor, item);
    if (!put.ok) throw new Error(put.error.message);
  }
  const policies = preset.buildPolicies();
  const releaseFeedback = rule => ({ ...rule, verdictFields: [...new Set([...rule.verdictFields, 'grade'])] });
  const spec = await kernelApp.kernel.registerSpec(actor, {
    schemaVersion: 1, namespaceId: actor.namespaceId, specId, version: specVersion, ephemeral: false, nodes,
    defaultPolicies: {
      ...policies,
      feedback: { ...policies.feedback, onWrongOrIncomplete: releaseFeedback(policies.feedback.onWrongOrIncomplete),
        onCorrectOrRevealed: releaseFeedback(policies.feedback.onCorrectOrRevealed) },
      rollup: { ...policies.rollup, lanePrecedence: ['manual', 'ta', 'self', 'auto'] },
    },
    lockedPolicyKeys: preset.lockedPolicyKeys,
    startRunOverridableKeys: preset.startRunOverridableKeys, maxDisclosableAssetKeys: preset.maxDisclosableAssetKeys,
  });
  if (!spec.ok) throw new Error(spec.error.message);
  return { specId, specVersion, bindings, nodes };
}
