/**
 * V2-D Zero-Kernel-Edit Cleanroom SPI Walkthrough (Acceptance Check #14)
 *
 * Implements a completely different learning domain (Stoichiometry Balancing Lab)
 * purely via public v2.7 SPIs (ArtifactDriver + Node EvaluatorDriver + CustomPolicyPlugin + HostAuthResolver)
 * without modifying a single line of packages/kernel-core or packages/kernel-runtime.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeJcsDigest } from '../../packages/kernel-core/dist/jcs.js';
import { DefaultGuard } from '../../packages/kernel-runtime/dist/guard.js';
import { TransactionalKernelEngine } from '../../packages/kernel-runtime/dist/kernel-engine.js';
import { V2RuntimeSubsystems } from '../../packages/kernel-runtime/dist/v2a-subsystems.js';
import { runArtifactDriverTck, runEvaluatorDriverTck } from '../../tests/tck/driver-plugin-tck.test.mjs';

const moleculeGraphDriver = {
  driverId: 'molecule-graph',
  version: '1.0.0',
  validateBinding: () => ({ ok: true, value: undefined }),
  async freezeAndVerify({ rawContent }) {
    return {
      ok: true,
      value: {
        schemaVersion: 1,
        artifactId: 'art_mol_1',
        revision: 1,
        driverId: 'molecule-graph',
        driverVersion: '1.0.0',
        contentHash: computeJcsDigest(rawContent),
        mimeType: 'application/vnd.molecule+json',
      },
    };
  },
  async renderReadOnly(ref) {
    return { ok: true, value: { mimeType: ref.mimeType, representation: { svg: '<svg/>' }, generatedFromRevision: ref.revision } };
  },
};

const stoichJointEvaluator = {
  driverId: 'stoich-joint',
  version: '1.0.0',
  producesLane: 'auto',
  validateBinding(target, _itemsBySlot, materialItems) {
    if (!materialItems || materialItems.length === 0) {
      return { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Requires equation material item', retryable: false } };
    }
    return { ok: true, value: undefined };
  },
  async evaluate(job) {
    const coeffs = job.deliveryChainBySlot['coeff']?.at(-1)?.entries?.[0]?.payload?.value;
    const expected = job.restrictedAssetsByMaterial['eq-water@1']?.expectedCoeffs;
    const ok = JSON.stringify(coeffs) === JSON.stringify(expected);
    return {
      ok: true,
      value: [
        {
          unitId: 'balance_check',
          outcome: ok ? 'correct' : 'incorrect',
          score: ok ? 1 : 0,
          diagnosticTags: ok ? [] : ['unbalanced_oxygen'],
        },
      ],
    };
  },
};

const labSafetyPlugin = {
  pluginId: 'lab-safety',
  version: '1.0.0',
  subscribedCustomObservations: ['custom:safety_ack'],
  validateParams: () => ({ ok: true, value: undefined }),
  evaluateRollup(input) {
    const acks = (input.snapshot.runStateObservations ?? []).filter((o) => o.observationType === 'custom:safety_ack').length;
    return { customMetrics: { safetyAcknowledged: acks > 0 } };
  },
};

test('V2-D Cleanroom Walkthrough: Stoichiometry Lab runs end-to-end with 0 kernel edits & passes official TCK', async () => {
  // 1. Pass official Driver TCK
  await runArtifactDriverTck(moleculeGraphDriver, {
    actor: { namespaceId: 'chem', principalId: 'stu1', principalKind: 'human', auditPurpose: 'lab' },
    rawContent: { formula: '2H2 + O2 -> 2H2O' },
  });
  await runEvaluatorDriverTck(stoichJointEvaluator, {
    schemaVersion: 1,
    jobId: 'j1',
    executionId: 'e1',
    runId: 'r1',
    nodeId: 'n1',
    attemptId: 'a1',
    triggerDeliveryId: 'd1',
    deliveryWatermarkRunSeq: 1,
    deliveryChainBySlot: { coeff: [{ entries: [{ payload: { kind: 'scalar', value: ['2', '1', '2'] } }] }] },
    restrictedAssetsBySlot: {},
    restrictedAssetsByMaterial: { 'eq-water@1': { expectedCoeffs: ['2', '1', '2'] } },
    ruleVersion: '1.0.0',
  });

  // 2. End-to-end run with custom roles (lab_instructor, lab_student) & 3-tier progressive hints
  const clock = { nowIso: () => '2026-11-24T12:00:00Z', monotonicMs: () => 1 };
  const resolver = {
    async resolveGrant({ actor }) {
      if (actor.hostMeta?.role === 'lab_instructor') {
        return {
          capabilities: new Set(['content:write', 'spec:publish', 'run:start', 'read:run_status', 'read:verdicts_raw']),
          allowAssetDisclosure: true,
        };
      }
      return {
        capabilities: new Set(['delivery:write', 'observation:write', 'read:run_status', 'read:verdicts_gated']),
      };
    },
  };

  const eng = new TransactionalKernelEngine({
    clock,
    guard: new DefaultGuard(resolver),
    artifactDrivers: new Map([['molecule-graph@1.0.0', moleculeGraphDriver]]),
    evaluatorDrivers: new Map([['stoich-joint@1.0.0', stoichJointEvaluator]]),
    policyPlugins: new Map([['lab-safety@1.0.0', labSafetyPlugin]]),
  });
  const sub = new V2RuntimeSubsystems(eng);

  const instructor = { namespaceId: 'chem', principalId: 'prof1', principalKind: 'human', learnerId: 'stu1', auditPurpose: 'lab', hostMeta: { role: 'lab_instructor' } };
  const stu = { namespaceId: 'chem', principalId: 'stu1', principalKind: 'human', learnerId: 'stu1', auditPurpose: 'lab', hostMeta: { role: 'lab_student' } };

  await eng.putContentItem(instructor, {
    schemaVersion: 1,
    namespaceId: 'chem',
    itemId: 'eq-water',
    version: '1',
    kind: 'equation',
    visibility: 'public',
    ownerPrincipalId: 'prof1',
    publicPayload: { reaction: 'H2 + O2 -> H2O' },
    restrictedAssetKeys: ['expectedCoeffs', 'hint_1', 'hint_2', 'hint_3'],
    restrictedAssets: { expectedCoeffs: ['2', '1', '2'], hint_1: 'Count O atoms', hint_2: 'Double H2O', hint_3: 'Balance H2 to 2' },
    createdAt: clock.nowIso(),
  });

  const reg = await eng.registerSpec(instructor, {
    schemaVersion: 1,
    namespaceId: 'chem',
    specId: 'lab-stoich',
    version: '1.0.0',
    ephemeral: false,
    nodes: [
      {
        nodeId: 'balance_water',
        materialRefs: [{ itemId: 'eq-water', version: '1' }],
        slots: [
          { slotId: 'coeff', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['chem.stoich'] },
          { slotId: 'diagram', acceptKinds: ['artifact_ref'], artifactDriverId: 'molecule-graph', evidenceTier: 'primary', objectiveIds: ['chem.stoich'] },
        ],
        submissionMode: 'atomic_all_slots',
        nodeEvaluatorDriverId: 'stoich-joint',
        nodeEvalTrigger: 'on_all_slots_present',
        dependsOn: [],
        completionRole: 'required',
      },
    ],
    defaultPolicies: {
      retry: { maxAttempts: 3, lockOn: ['correct'], allowAmendOnIncomplete: true, maxAmendmentsPerAttempt: 2, allowPostRevealPractice: false },
      reveal: { allowWhen: 'after_wrong', allowHintBeforeSubmit: true, allowedScaffolds: [] },
      feedback: {
        mode: 'progressive',
        onWrongOrIncomplete: { verdictFields: ['outcome', 'diagnostic_tags'], assetKeys: [] },
        onCorrectOrRevealed: { verdictFields: ['outcome', 'score'], assetKeys: [] },
        progressiveHintAssetKeys: ['hint_1', 'hint_2', 'hint_3'],
        allowPerNodeBreakdown: true,
      },
      rollup: {
        lanePrecedence: ['auto'],
        objectiveLanes: ['auto'],
        excludeSelfAuthoredFromObjective: true,
        fallbackToSelfAuthoredOnRevoke: false,
        unitAggregation: 'all_correct',
        attemptAggregation: 'latest_attempt',
        summaryBasis: 'objective_only',
        denominatorPolicy: 'all_required_nodes',
      },
      timing: { mode: 'none' },
      customPlugin: { pluginId: 'lab-safety', version: '1.0.0' },
    },
    lockedPolicyKeys: [],
    maxDisclosableAssetKeys: ['hint_1', 'hint_2', 'hint_3'],
  });
  assert.equal(reg.ok, true);

  const runId = (await eng.startRun({ actor: instructor, operationId: 'st-lab', spec: { kind: 'registered', specId: 'lab-stoich', specVersion: '1.0.0' } })).value.run.runId;
  await eng.executeCommand(stu, { kind: 'record_observation', operationId: 'ack', runId, observationType: 'custom:safety_ack', meta: {} });
  await eng.executeCommand(stu, { kind: 'record_observation', operationId: 'h1', runId, nodeId: 'balance_water', observationType: 'hint', meta: {} });
  await eng.executeCommand(stu, { kind: 'record_observation', operationId: 'h2', runId, nodeId: 'balance_water', observationType: 'hint', meta: {} });

  const frozenArt = (await moleculeGraphDriver.freezeAndVerify({ actor: stu, rawContent: { formula: '2H2 + O2 -> 2H2O' } })).value;
  const del = (await eng.executeCommand(stu, {
    kind: 'submit_delivery',
    operationId: 'sub-lab',
    runId,
    nodeId: 'balance_water',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [
      { slotId: 'coeff', payload: { kind: 'scalar', value: ['2', '1', '2'] } },
      { slotId: 'diagram', payload: { kind: 'artifact_ref', ref: frozenArt } },
    ],
  })).value.fact;

  const job = sub.enqueueEvalJob({ runId, nodeId: 'balance_water', attemptId: del.attemptId, triggerDeliveryId: del.factId, deliveryWatermarkRunSeq: del.runSeq, producesLane: 'auto', driverId: 'stoich-joint', driverVersion: '1.0.0' });
  const lease = sub.leaseJob(job.jobId);
  const drafts = (await stoichJointEvaluator.evaluate({
    schemaVersion: 1,
    jobId: job.jobId,
    executionId: lease.executionId,
    runId,
    nodeId: 'balance_water',
    attemptId: del.attemptId,
    triggerDeliveryId: del.factId,
    deliveryWatermarkRunSeq: del.runSeq,
    deliveryChainBySlot: { coeff: [del] },
    restrictedAssetsBySlot: {},
    restrictedAssetsByMaterial: { 'eq-water@1': { expectedCoeffs: ['2', '1', '2'] } },
    ruleVersion: '1.0.0',
  })).value;
  await sub.commitJobResult(job.jobId, lease.executionId, drafts);

  const view = (await eng.getView(stu, runId)).value;
  assert.equal(view.runCompleted, true);
  assert.equal(view.summary.numerator, 1);
  assert.equal(view.summary.customMetrics.safetyAcknowledged, true);
  assert.deepEqual(view.nodes['balance_water'].feedback.assets, { hint_1: 'Count O atoms', hint_2: 'Double H2O' });
});
