import { createHash } from 'node:crypto';
import { computeJcsDigest } from '@learning-kernel/core';
import { gradingPolicySchema, questionPublicSchema } from '@tutor/contract';
import { toKernelSafeId } from '@ownclass/plugins';
import { hasExplicitQuestionId, studentStemMd, withQuestionId, wrapSingleQuestionMd } from '@tutor/md-dsl';

const hash = value => createHash('sha256').update(value).digest('hex');

export class HistoricalPaperError extends Error {
  constructor(issues) {
    super('Historical paper needs review');
    this.issues = issues;
  }
}

function addToGroup(groups, key, row) {
  const group = groups.get(key);
  if (group) group.push(row);
  else groups.set(key, [row]);
}

function identityIssues(responses, defaultUnitId) {
  const responsesById = new Map();
  const responsesByQuestion = new Map();
  const issues = new Map();
  for (const row of responses) {
    if (typeof row.id !== 'string' || !row.id || typeof row.question_id !== 'string' || !row.question_id) {
      issues.set(row, ['Invalid response or question identity']);
      continue;
    }
    const identity = JSON.stringify([row.unit_id ?? defaultUnitId, toKernelSafeId(row.question_id, 'q')]);
    addToGroup(responsesById, row.id, row);
    addToGroup(responsesByQuestion, identity, row);
  }
  for (const [groups, reason] of [
    [responsesById, 'Repeated response identity'],
    [responsesByQuestion, 'Repeated or colliding normalized question identity'],
  ]) {
    for (const [identity, rows] of groups) {
      if (rows.length < 2) continue;
      for (const row of rows) addToGroup(issues, row, `${reason}: ${identity}`);
    }
  }
  return issues;
}

const comparableStem = stem => stem.replace(/\r\n/g, '\n').trim();

export async function publishHistoricalPaper(kernelApp, actor, attemptId, responses, preset, defaultUnitId, handwritingSlots = new Set()) {
  const specId = `v2_frozen_${hash(JSON.stringify([actor.namespaceId, attemptId]))}`;
  const specVersion = '1.0.0';
  const compiler = kernelApp.compilers.get('ownclass.md-dsl');
  if (!compiler.ok) throw new Error(compiler.error.message);
  const issues = identityIssues(responses, defaultUnitId);
  const bindings = new Map();
  const nodes = [];
  const items = [];

  for (const response of responses) {
    if (issues.has(response)) continue;
    const invalid = message => { addToGroup(issues, response, message); };
    const grading = gradingPolicySchema.nullish().safeParse(response.grading_policy);
    if (!grading.success) {
      invalid('Invalid frozen grading policy');
      continue;
    }
    const gradingPolicy = grading.data;
    const unitId = response.unit_id ?? defaultUnitId;

    let snapshot;
    try { snapshot = JSON.parse(response.question_snapshot_json); }
    catch {
      invalid('Invalid frozen question JSON');
      continue;
    }
    if (!snapshot || (snapshot.id !== undefined && snapshot.id !== response.question_id)
      || typeof snapshot.sourceMd !== 'string' || !snapshot.sourceMd.trim()) {
      invalid('Missing frozen question source or it belongs to a different question');
      continue;
    }

    const source = snapshot.sourceMd.trim();
    if (snapshot.id !== response.question_id && !hasExplicitQuestionId(source)) {
      invalid('A snapshot without an explicit DSL question ID must carry the original question identity');
      continue;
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
    if (!compiled.ok) {
      invalid(compiled.error.message);
      continue;
    }
    const node = compiled.value.spec.nodes[0];
    const slot = node?.slots[0];
    const ref = slot?.itemRef;
    const item = compiled.value.items.find(i => ref && i.itemId === ref.itemId && i.version === ref.version);
    const question = questionPublicSchema.safeParse(item?.publicPayload);
    if (compiled.value.spec.nodes.length !== 1 || !question.success || question.data.id !== response.question_id || !ref) {
      invalid('Frozen question source did not resolve one node with the exact source identity');
      continue;
    }
    const options = Array.isArray(snapshot.options)
      ? snapshot.options.map(option => typeof option === 'string' ? option : option?.text)
      : snapshot.options;
    if ((snapshot.type !== undefined && snapshot.type !== question.data.type)
      || (options !== undefined && JSON.stringify(options) !== JSON.stringify(question.data.options))) {
      invalid('Frozen public question type or options did not match its DSL source');
      continue;
    }
    if (snapshot.stemMd !== undefined && (typeof snapshot.stemMd !== 'string'
      || comparableStem(studentStemMd({ stemMd: snapshot.stemMd, options: question.data.options })) !== comparableStem(question.data.stemMd))) {
      invalid('Frozen public stemMd did not match its DSL source');
      continue;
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
        ...(s.slotId !== slot.slotId || !handwritingSlots.has(response.id) || s.acceptKinds.includes('artifact_ref') ? {}
          : { acceptKinds: [...s.acceptKinds, 'artifact_ref'], artifactDriverId: 'ownclass.ink' }),
        ...(evaluatorDriverId && gradingPolicy !== 'manual_only' && gradingPolicy !== 'reference_self' ? { evaluatorDriverId } : {}),
        ...(s.itemRef ? { itemRef: { ...s.itemRef, itemId: remap(s.itemRef.itemId) } } : {}),
      })),
    });
    bindings.set(response.id, { nodeId, slotId: slot.slotId, questionId: question.data.id, unitId,
      itemId: remap(ref.itemId), itemVersion: ref.version, questionNo: nodes.length,
      publicDigest: computeJcsDigest(publicPayload), sourceRevision: hash(JSON.stringify([response.question_version ?? 0, snapshot.sourceMd])) });
  }

  if (issues.size > 0) {
    throw new HistoricalPaperError(responses.filter(row => issues.has(row)).map(row => ({
      responseId: row.id, questionId: row.question_id, reason: issues.get(row).join(' | '),
    })));
  }

  const hintKeys = [
    ...new Set(items.flatMap(it => (it.restrictedAssetKeys ?? []).filter(k => /^hint_\d+$/.test(k)))),
  ].sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));
  const probePolicies = preset.buildPolicies();
  const supportsHints = Boolean(
    probePolicies.reveal.allowHintBeforeSubmit || probePolicies.reveal.allowedScaffolds.includes('hint'),
  );
  const policies = preset.buildPolicies(supportsHints ? { progressiveHintAssetKeys: hintKeys } : undefined);
  const baseMaxAssets = preset.maxDisclosableAssetKeys.filter(k => !/^hint_\d+$/.test(k));
  const maxDisclosableAssetKeys = supportsHints
    ? [...new Set([...baseMaxAssets, ...hintKeys])]
    : baseMaxAssets;
  const releaseFeedback = rule => ({ ...rule, verdictFields: [...new Set([...rule.verdictFields, 'grade'])] });
  const published = await kernelApp.publishCompiledBatch(actor, {
    items,
    specs: [
      {
        schemaVersion: 1, namespaceId: actor.namespaceId, specId, version: specVersion, ephemeral: false, nodes,
        defaultPolicies: {
          ...policies,
          feedback: { ...policies.feedback, onWrongOrIncomplete: releaseFeedback(policies.feedback.onWrongOrIncomplete),
            onCorrectOrRevealed: releaseFeedback(policies.feedback.onCorrectOrRevealed) },
          rollup: { ...policies.rollup, lanePrecedence: ['manual', 'ta', 'self', 'auto'] },
        },
        lockedPolicyKeys: preset.lockedPolicyKeys,
        startRunOverridableKeys: preset.startRunOverridableKeys, maxDisclosableAssetKeys,
      },
    ],
  });
  if (!published.ok) throw new Error(published.error.message);
  return { specId, specVersion, bindings, nodes };
}
