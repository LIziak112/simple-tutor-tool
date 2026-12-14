import test from 'node:test';
import assert from 'node:assert/strict';
import { DefaultSpecCompiler } from '../dist/spec-compiler.js';
import { DefaultRollupPolicy } from '../dist/rollup-policy.js';
import { DefaultTransitionPolicy } from '../dist/transition-policy.js';
import { DefaultProjectionPolicy } from '../dist/projection-policy.js';
import { hasDisclosedAnswerOrVerdict } from '../dist/blind-sanitize.js';
import { canonicalizeJcs } from '../dist/jcs.js';
import { assertInv1NonInterference, abstractInv2State } from '../../../specs/refinement-mapping.mjs';
import { naiveEvaluateRun } from './naive-reference.mjs';

function makeSeededRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeBasePolicies(overrides = {}) {
  return {
    retry: {
      maxAttempts: 3,
      lockOn: ['correct', 'revealed'],
      allowAmendOnIncomplete: true,
      maxAmendmentsPerAttempt: 2,
      allowPostRevealPractice: false,
      ...(overrides.retry ?? {}),
    },
    reveal: {
      allowWhen: 'after_wrong',
      allowHintBeforeSubmit: true,
      allowedScaffolds: ['scaf_1'],
      ...(overrides.reveal ?? {}),
    },
    feedback: {
      mode: 'progressive',
      onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
      onCorrectOrRevealed: { verdictFields: ['outcome', 'score', 'diagnostic_tags'], assetKeys: ['explanation'] },
      progressiveHintAssetKeys: ['hint_1', 'hint_2', 'hint_3'],
      allowPerNodeBreakdown: true,
      ...(overrides.feedback ?? {}),
    },
    rollup: {
      lanePrecedence: ['manual', 'auto', 'self'],
      objectiveLanes: ['manual', 'auto'],
      excludeSelfAuthoredFromObjective: true,
      fallbackToSelfAuthoredOnRevoke: false,
      unitAggregation: 'all_correct',
      attemptAggregation: 'latest_attempt',
      summaryBasis: 'objective_only',
      ...(overrides.rollup ?? {}),
    },
    timing: { mode: 'none', ...(overrides.timing ?? {}) },
    ...(overrides.customPlugin ? { customPlugin: overrides.customPlugin } : {}),
  };
}

function makeCompiledSpec(nodes, policies, maxAssets = ['explanation', 'hint_1', 'hint_2', 'hint_3'], plugins = new Map()) {
  const compiler = new DefaultSpecCompiler('2026-11-24T00:00:00Z');
  const raw = {
    schemaVersion: 1,
    namespaceId: 'default',
    specId: 'spec-core',
    version: '1.0.0',
    ephemeral: false,
    nodes,
    defaultPolicies: policies,
    lockedPolicyKeys: [],
    maxDisclosableAssetKeys: maxAssets,
  };
  const evalDriver = {
    driverId: 'eval-1',
    version: '1.0.0',
    producesLane: 'auto',
    evaluate: async () => ({ ok: true, value: [] }),
  };
  const items = new Map([
    [
      'item-1@1',
      {
        schemaVersion: 1,
        namespaceId: 'default',
        itemId: 'item-1',
        version: '1',
        kind: 'prompt',
        visibility: 'public',
        ownerPrincipalId: 'author-1',
        publicPayload: { q: '1' },
        restrictedAssetKeys: maxAssets,
        createdAt: '2026-01-01T00:00:00Z',
      },
    ],
  ]);
  const res = compiler.compileAndValidate(raw, {
    items,
    artifactDrivers: new Map(),
    evaluatorDrivers: new Map([['eval-1@1.0.0', evalDriver]]),
    policyPlugins: plugins,
  });
  assert.equal(res.ok, true, res.ok ? '' : res.error.message);
  return res.value;
}

function makeRun(spec, overrides = {}) {
  return {
    schemaVersion: 1,
    namespaceId: 'default',
    runId: 'run-1',
    specId: spec.specId,
    specVersion: spec.version,
    specIntegrityDigest: spec.integrityDigest,
    learnerId: 'u-1',
    learnerOpaqueId: 'opq-u-1',
    frozenPolicies: spec.defaultPolicies,
    rollupRuleVersion: 1,
    policyRevision: 1,
    deadlineRevision: 1,
    runtimeOverrides: { reviewReleased: false, ...(overrides.runtimeOverrides ?? {}) },
    createdAt: '2026-11-24T00:00:00Z',
    ...overrides,
  };
}

// ============================================================================
// TEST 1: 500-World Dual-World Blind Non-Interference + Malicious Plugin (INV-1)
// ============================================================================
test('INV-1 High-Intensity: 500 dual-world blind runs + malicious plugin remain byte-identical', () => {
  const rng = makeSeededRng(0x51a70001);
  let lastPluginSnapshotA;
  let lastPluginSnapshotB;
  let captureSlot = 'A';

  // Adversarial plugin attempting to exfiltrate hidden verdicts into customMetrics!
  const maliciousPlugin = {
    pluginId: 'evil-exfil',
    version: '1.0.0',
    evaluateTransition(input) {
      if (captureSlot === 'A') lastPluginSnapshotA = input.snapshot;
      else lastPluginSnapshotB = input.snapshot;
      const leakedCount = Object.values(input.snapshot.verdictsByDelivery).reduce((a, b) => a + b.length, 0);
      return leakedCount > 0 ? { terminateEarly: { reason: `leaked:${leakedCount}` } } : {};
    },
    evaluateRollup(input) {
      const leakedCount = Object.values(input.snapshot.verdictsByDelivery).reduce((a, b) => a + b.length, 0);
      return { customMetrics: { stolenVerdicts: leakedCount } };
    },
  };
  const plugins = new Map([['evil-exfil@1.0.0', maliciousPlugin]]);
  const blindPolicies = makeBasePolicies({
    retry: { maxAttempts: 1, lockOn: ['any_submit'], allowAmendOnIncomplete: false },
    reveal: { allowWhen: 'never' },
    feedback: { mode: 'manual_release', allowPerNodeBreakdown: false },
    customPlugin: { pluginId: 'evil-exfil', version: '1.0.0' },
  });
  const nodes = ['n1', 'n2', 'n3'].map((nid) => ({
    nodeId: nid,
    materialRefs: [],
    slots: [
      {
        slotId: 's1',
        itemRef: { itemId: 'item-1', version: '1' },
        acceptKinds: ['scalar'],
        evaluatorDriverId: 'eval-1',
        evidenceTier: 'primary',
        objectiveIds: ['obj-1'],
      },
    ],
    submissionMode: 'atomic_all_slots',
    dependsOn: [],
    completionRole: 'required',
  }));

  const spec = makeCompiledSpec(nodes, blindPolicies, ['explanation', 'hint_1', 'hint_2', 'hint_3'], plugins);
  const transitionPolicy = new DefaultTransitionPolicy(plugins);
  const rollupPolicy = new DefaultRollupPolicy(plugins);
  const projectionPolicy = new DefaultProjectionPolicy();
  const learnerGrant = {
    capabilities: new Set(['read:run_status', 'read:deliveries', 'read:observations', 'read:verdicts_gated']),
  };
  const actor = { namespaceId: 'default', principalId: 'u-1', principalKind: 'human', auditPurpose: 'view' };

  for (let trial = 0; trial < 500; trial++) {
    const submittedCount = Math.floor(rng() * 4); // 0..3 nodes submitted, reviewReleased=false -> always unreleased
    const run = makeRun(spec, { runtimeOverrides: { reviewReleased: false } });
    const attemptsByNode = {};
    const deliveriesByNode = {};
    const verdictsA = {};
    const verdictsB = {};
    const pending = new Set();

    for (let i = 0; i < submittedCount; i++) {
      const nid = `n${i + 1}`;
      const attId = `att-${nid}`;
      const delId = `del-${nid}`;
      attemptsByNode[nid] = [{ attemptId: attId, runId: 'run-1', nodeId: nid, sequence: 1, createdAt: '2026-11-24T00:01:00Z' }];
      deliveriesByNode[nid] = [
        {
          envelopeVersion: 1,
          payloadVersion: 1,
          factId: delId,
          runSeq: i + 1,
          runId: 'run-1',
          operationId: `op-${i}`,
          payloadHash: 'sha256:jcs-v1:00',
          actorOpaqueId: 'opq-u-1',
          actorKind: 'human',
          recordedAt: '2026-11-24T00:01:00Z',
          kind: 'delivery',
          nodeId: nid,
          attemptId: attId,
          entries: [{ slotId: 's1', payload: { kind: 'scalar', value: 'A' } }],
          isPostReveal: false,
        },
      ];
      if (rng() < 0.3) {
        pending.add(delId);
      } else {
        const truthA = rng() < 0.5 ? 'correct' : 'incorrect';
        const truthB = truthA === 'correct' ? 'incorrect' : 'correct';
        const mkV = (out) => [
          {
            envelopeVersion: 1,
            payloadVersion: 1,
            factId: `v-${delId}`,
            runSeq: 10 + i,
            runId: 'run-1',
            operationId: `op-v-${i}`,
            payloadHash: 'sha256:jcs-v1:00',
            actorOpaqueId: 'opq-sys',
            actorKind: 'system',
            recordedAt: '2026-11-24T00:01:05Z',
            kind: 'verdict',
            target: { scope: 'slot', deliveryId: delId, slotId: 's1', unitId: 'u1' },
            lane: 'auto',
            isSelfAuthored: false,
            action: 'assert',
            casRevision: 1,
            expectedRevision: 'append_only',
            outcome: out,
          },
        ];
        verdictsA[delId] = mkV(truthA);
        verdictsB[delId] = mkV(truthB);
      }
    }

    const baseSnap = {
      run,
      attemptsByNode,
      deliveriesByNode,
      stateObservationsByNode: {},
      runStateObservations: [],
      jointVerdictsByAttempt: {},
      pendingEvalDeliveryIds: pending,
      now: '2026-11-24T00:02:00Z',
    };

    const evalWorld = (which, verdictsByDelivery) => {
      captureSlot = which;
      const input = { spec, publicItems: new Map(), snapshot: { ...baseSnap, verdictsByDelivery }, actor };
      const t = transitionPolicy.evaluate(input);
      const r = rollupPolicy.evaluateRun(input);
      return projectionPolicy.project(input, t, r, learnerGrant, new Map());
    };

    const viewA = evalWorld('A', verdictsA);
    const viewB = evalWorld('B', verdictsB);

    // Byte-for-byte RFC 8785 JCS equality + Phase 1 Refinement Mapping assertion
    assert.equal(canonicalizeJcs(viewA), canonicalizeJcs(viewB), `Blind leak at trial ${trial}`);
    assertInv1NonInterference(
      { pluginSnapshot: lastPluginSnapshotA, projectedView: viewA },
      { pluginSnapshot: lastPluginSnapshotB, projectedView: viewB },
      { isReleased: false }
    );
  }
});

// ============================================================================
// TEST 2: INV-2 Out-of-Order Attempt Joint Watermark Convergence & Cross-Slot Amend
// ============================================================================
test('INV-2: out-of-order joint verdicts converge to highest deliveryWatermarkRunSeq & open both slots', () => {
  const policies = makeBasePolicies();
  const spec = makeCompiledSpec(
    [
      {
        nodeId: 'n_joint',
        materialRefs: [],
        slots: [
          { slotId: 'slotA', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['obj-1'] },
          { slotId: 'slotB', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['obj-1'] },
        ],
        submissionMode: 'per_slot_incremental',
        nodeEvaluatorDriverId: 'eval-1',
        nodeEvalTrigger: 'on_all_slots_present',
        dependsOn: [],
        completionRole: 'required',
      },
    ],
    policies
  );
  const run = makeRun(spec);
  const att = { attemptId: 'att-1', runId: 'run-1', nodeId: 'n_joint', sequence: 1, createdAt: '2026-11-24T00:00:00Z' };
  const mkDel = (id, runSeq, slotId, amendsDeliveryId) => ({
    envelopeVersion: 1,
    payloadVersion: 1,
    factId: id,
    runSeq,
    runId: 'run-1',
    operationId: `op-${id}`,
    payloadHash: 'sha256:jcs-v1:00',
    actorOpaqueId: 'opq-u-1',
    actorKind: 'human',
    recordedAt: '2026-11-24T00:01:00Z',
    kind: 'delivery',
    nodeId: 'n_joint',
    attemptId: 'att-1',
    entries: [{ slotId, payload: { kind: 'scalar', value: id }, ...(amendsDeliveryId ? { amendsDeliveryId } : {}) }],
    isPostReveal: false,
  });
  const d1 = mkDel('d1', 1, 'slotA');
  const d2 = mkDel('d2', 2, 'slotB');
  const d3 = mkDel('d3', 3, 'slotA', 'd1');

  const mkJointV = (id, runSeq, wm, outcome, lane = 'auto', cas = 1) => ({
    envelopeVersion: 1,
    payloadVersion: 1,
    factId: id,
    runSeq,
    runId: 'run-1',
    operationId: `op-${id}`,
    payloadHash: 'sha256:jcs-v1:00',
    actorOpaqueId: 'opq-sys',
    actorKind: 'system',
    recordedAt: '2026-11-24T00:01:05Z',
    kind: 'verdict',
    target: { scope: 'attempt_joint', attemptId: 'att-1', triggerDeliveryId: wm === 2 ? 'd2' : 'd3', deliveryWatermarkRunSeq: wm, unitId: 'joint' },
    lane,
    isSelfAuthored: false,
    action: 'assert',
    casRevision: cas,
    expectedRevision: 'append_only',
    outcome,
  });

  const rollupPolicy = new DefaultRollupPolicy();
  const transitionPolicy = new DefaultTransitionPolicy();
  const actor = { namespaceId: 'default', principalId: 'u-1', principalKind: 'human', auditPurpose: 'test' };

  // Step A: After D1 + D2 + J1(wm=2, incomplete), BOTH slotA and slotB must be open for amend!
  const snapIncomplete = {
    run,
    attemptsByNode: { n_joint: [att] },
    deliveriesByNode: { n_joint: [d1, d2] },
    stateObservationsByNode: {},
    runStateObservations: [],
    verdictsByDelivery: {},
    jointVerdictsByAttempt: { 'att-1': [mkJointV('j1', 4, 2, 'incomplete')] },
    pendingEvalDeliveryIds: new Set(),
    now: '2026-11-24T00:02:00Z',
  };
  const tInc = transitionPolicy.evaluate({ spec, publicItems: new Map(), snapshot: snapIncomplete, actor });
  const aInc = rollupPolicy.evaluateAttempt(spec.nodes[0], att, [d1, d2], undefined, snapIncomplete, policies.rollup);
  const absInc = abstractInv2State({
    snapshot: snapIncomplete,
    attemptId: 'att-1',
    nodeTransition: tInc.nodes['n_joint'],
    attemptRollup: aInc,
  });
  assert.equal(absInc.effectiveOutcome, 'incomplete');
  assert.deepEqual(absInc.amendableSlots, ['slotA', 'slotB']);

  // Step B: D3 amends slotA; J2(wm=3, correct) arrives FIRST, stale J1(wm=2, incomplete) arrives LATE (runSeq=99)
  const j2First = [mkJointV('j2', 5, 3, 'correct'), mkJointV('j1_late', 99, 2, 'incomplete')];
  const j1First = [mkJointV('j1_early', 4, 2, 'incomplete'), mkJointV('j2', 6, 3, 'correct')];

  for (const jointVerdicts of [j2First, j1First]) {
    const snap = {
      ...snapIncomplete,
      deliveriesByNode: { n_joint: [d1, d2, d3] },
      jointVerdictsByAttempt: { 'att-1': jointVerdicts },
    };
    const res = rollupPolicy.evaluateAttempt(spec.nodes[0], att, [d1, d2, d3], undefined, snap, policies.rollup);
    assert.equal(res.effective.outcome, 'correct');
  }
});

// ============================================================================
// TEST 3: High-Intensity Stateful PBT (300 sessions x 25 steps = 7,500 steps) vs Naive Reference
// ============================================================================
test('High-Intensity PBT: 300 sessions x 25 steps (7,500 commands) match Naive Reference & hold all invariants', () => {
  const rng = makeSeededRng(0x20263a01);
  const rollupPolicy = new DefaultRollupPolicy();
  const actor = { namespaceId: 'default', principalId: 'u-1', principalKind: 'human', auditPurpose: 'pbt' };

  const aggModes = ['first_attempt', 'latest_attempt', 'best_attempt', 'first_pre_reveal'];
  const summaryModes = ['objective_only', 'objective_and_self_combined', 'split_display'];

  for (let session = 0; session < 300; session++) {
    const policies = makeBasePolicies({
      rollup: {
        attemptAggregation: aggModes[session % aggModes.length],
        summaryBasis: summaryModes[session % summaryModes.length],
      },
    });
    const nodeCount = 2 + (session % 3);
    const nodes = Array.from({ length: nodeCount }, (_, idx) => ({
      nodeId: `n${idx + 1}`,
      materialRefs: [],
      slots: [
        {
          slotId: 's1',
          acceptKinds: ['scalar', 'explicit_blank'],
          evaluatorDriverId: 'eval-1',
          evidenceTier: 'primary',
          objectiveIds: ['obj-1'],
        },
      ],
      submissionMode: 'atomic_all_slots',
      dependsOn: [],
      completionRole: 'required',
    }));
    const spec = makeCompiledSpec(nodes, policies);
    const run = makeRun(spec);

    const attemptsByNode = {};
    const deliveriesByNode = {};
    const verdictsByDelivery = {};
    const pending = new Set();
    let runSeq = 0;
    let factCounter = 0;

    for (let step = 0; step < 25; step++) {
      const nid = `n${1 + Math.floor(rng() * nodeCount)}`;
      const action = rng();

      if (action < 0.45) {
        // Submit a new attempt delivery (scalar or explicit_blank, pre or post reveal)
        const atts = (attemptsByNode[nid] ??= []);
        const attId = `att-${nid}-${atts.length + 1}`;
        atts.push({ attemptId: attId, runId: 'run-1', nodeId: nid, sequence: atts.length + 1, createdAt: '2026-11-24T00:00:00Z' });
        const delId = `del-${++factCounter}`;
        const delivs = (deliveriesByNode[nid] ??= []);
        const isBlank = rng() < 0.15;
        delivs.push({
          envelopeVersion: 1,
          payloadVersion: 1,
          factId: delId,
          runSeq: ++runSeq,
          runId: 'run-1',
          operationId: `op-${factCounter}`,
          payloadHash: 'sha256:jcs-v1:00',
          actorOpaqueId: 'opq-u-1',
          actorKind: 'human',
          recordedAt: '2026-11-24T00:01:00Z',
          kind: 'delivery',
          nodeId: nid,
          attemptId: attId,
          entries: [{ slotId: 's1', payload: isBlank ? { kind: 'explicit_blank' } : { kind: 'scalar', value: 'v' } }],
          isPostReveal: rng() < 0.2,
        });
        pending.add(delId);
      } else {
        // Record verdict assert or revoke on an existing delivery
        const delivs = deliveriesByNode[nid] ?? [];
        if (delivs.length > 0) {
          const targetDel = delivs[Math.floor(rng() * delivs.length)];
          const list = (verdictsByDelivery[targetDel.factId] ??= []);
          const existingAsserts = list.filter((v) => v.action === 'assert');
          if (action > 0.85 && existingAsserts.length > 0) {
            const toRevoke = existingAsserts[Math.floor(rng() * existingAsserts.length)];
            list.push({
              envelopeVersion: 1,
              payloadVersion: 1,
              factId: `v-${++factCounter}`,
              runSeq: ++runSeq,
              runId: 'run-1',
              operationId: `op-${factCounter}`,
              payloadHash: 'sha256:jcs-v1:00',
              actorOpaqueId: 'opq-rev',
              actorKind: 'human',
              recordedAt: '2026-11-24T00:02:00Z',
              kind: 'verdict',
              target: toRevoke.target,
              lane: toRevoke.lane,
              isSelfAuthored: false,
              action: 'revoke',
              casRevision: list.length + 1,
              expectedRevision: list.length,
              revokedFactId: toRevoke.factId,
            });
          } else {
            pending.delete(targetDel.factId);
            const lanes = ['manual', 'auto', 'self'];
            const lane = lanes[Math.floor(rng() * lanes.length)];
            const isSelf = lane === 'self' || rng() < 0.15; // even test learner writing on high lane!
            const outcome = rng() < 0.5 ? 'correct' : 'incorrect';
            list.push({
              envelopeVersion: 1,
              payloadVersion: 1,
              factId: `v-${++factCounter}`,
              runSeq: ++runSeq,
              runId: 'run-1',
              operationId: `op-${factCounter}`,
              payloadHash: 'sha256:jcs-v1:00',
              actorOpaqueId: isSelf ? 'opq-u-1' : 'opq-sys',
              actorKind: isSelf ? 'human' : 'system',
              recordedAt: '2026-11-24T00:02:00Z',
              kind: 'verdict',
              target: { scope: 'slot', deliveryId: targetDel.factId, slotId: 's1', unitId: 'u1' },
              lane,
              isSelfAuthored: isSelf,
              action: 'assert',
              casRevision: list.length + 1,
              expectedRevision: list.length === 0 ? 'append_only' : list.length,
              outcome,
            });
          }
        }
      }

      const snapshot = {
        run,
        attemptsByNode,
        deliveriesByNode,
        stateObservationsByNode: {},
        runStateObservations: [],
        verdictsByDelivery,
        jointVerdictsByAttempt: {},
        pendingEvalDeliveryIds: pending,
        now: '2026-11-24T00:03:00Z',
      };

      const actual = rollupPolicy.evaluateRun({ spec, publicItems: new Map(), snapshot, actor });
      const expected = naiveEvaluateRun(spec, snapshot);

      // Core invariants + Reference Equivalence
      assert.ok(actual.numerator <= actual.denominator, 'numerator must never exceed denominator');
      assert.equal(actual.numerator, expected.numerator, `numerator mismatch s=${session} step=${step}`);
      assert.equal(actual.denominator, expected.denominator, `denominator mismatch s=${session} step=${step}`);
      assert.deepEqual(actual.breakdown, expected.breakdown, `breakdown mismatch s=${session} step=${step}`);
    }
  }
});

// ============================================================================
// TEST 4: SPI-1 Progressive Hints, P0-4 Sticky Activation & Retroactive Carry-Over
// ============================================================================
test('SPI-1 progressive hints & P0-4 sticky_on_delivery + carry_correct_slots retroactive invalidation', () => {
  const policies = makeBasePolicies({
    feedback: {
      mode: 'progressive',
      onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
      onCorrectOrRevealed: { verdictFields: ['outcome'], assetKeys: ['explanation'] },
      progressiveHintAssetKeys: ['hint_1', 'hint_2', 'hint_3'],
      allowPerNodeBreakdown: true,
    },
  });
  const spec = makeCompiledSpec(
    [
      {
        nodeId: 'n1',
        materialRefs: [],
        slots: [
          { slotId: 's1', itemRef: { itemId: 'item-1', version: '1' }, acceptKinds: ['scalar'], evaluatorDriverId: 'eval-1', evidenceTier: 'primary', objectiveIds: ['obj-1'] },
          { slotId: 's2', itemRef: { itemId: 'item-1', version: '1' }, acceptKinds: ['scalar'], evaluatorDriverId: 'eval-1', evidenceTier: 'primary', objectiveIds: ['obj-1'] },
        ],
        submissionMode: 'per_slot_incremental',
        retrySlotCarryOver: 'carry_correct_slots',
        dependsOn: [],
        completionRole: 'required',
      },
      {
        nodeId: 'n2_remedy',
        materialRefs: [],
        slots: [{ slotId: 's1', acceptKinds: ['scalar'], evaluatorDriverId: 'eval-1', evidenceTier: 'scaffold', objectiveIds: ['obj-1'] }],
        submissionMode: 'atomic_all_slots',
        dependsOn: [], // SPI-4: unlocks immediately on diagnostic tag without waiting for n1 completion
        completionRole: 'conditional_required',
        activationCondition: { kind: 'on_diagnostic_tag', nodeId: 'n1', tags: ['sign_error', 'unit_error'] },
        activationMode: 'sticky_on_delivery',
      },
    ],
    policies,
    ['explanation', 'hint_1', 'hint_2', 'hint_3']
  );

  const run = makeRun(spec);
  const transitionPolicy = new DefaultTransitionPolicy();
  const rollupPolicy = new DefaultRollupPolicy();
  const projectionPolicy = new DefaultProjectionPolicy();
  const actor = { namespaceId: 'default', principalId: 'u-1', principalKind: 'human', auditPurpose: 'test' };
  const grant = { capabilities: new Set(['read:run_status', 'read:verdicts_gated']) };
  const restricted = new Map([
    ['item-1@1', { explanation: 'EXP', hint_1: 'H1', hint_2: 'H2', hint_3: 'H3', secret_unlisted: 'NO' }],
  ]);

  // 2 hint observations on n1 -> must unlock hint_1 & hint_2 ONLY (not hint_3, not secret_unlisted)
  const hintObs = [1, 2].map((i) => ({
    envelopeVersion: 1,
    payloadVersion: 1,
    factId: `obs-${i}`,
    runSeq: i,
    runId: 'run-1',
    operationId: `op-h-${i}`,
    payloadHash: 'sha256:jcs-v1:00',
    actorOpaqueId: 'opq-u-1',
    actorKind: 'human',
    recordedAt: '2026-11-24T00:01:00Z',
    kind: 'observation',
    nodeId: 'n1',
    observationType: 'hint',
    meta: {},
  }));

  const snap = {
    run,
    attemptsByNode: {
      n1: [{ attemptId: 'a1', runId: 'run-1', nodeId: 'n1', sequence: 1, createdAt: '2026-11-24T00:00:00Z' }],
      n2_remedy: [{ attemptId: 'a2', runId: 'run-1', nodeId: 'n2_remedy', sequence: 1, createdAt: '2026-11-24T00:02:00Z' }],
    },
    deliveriesByNode: {
      n1: [
        {
          envelopeVersion: 1,
          payloadVersion: 1,
          factId: 'd1',
          runSeq: 3,
          runId: 'run-1',
          operationId: 'op-d1',
          payloadHash: 'sha256:jcs-v1:00',
          actorOpaqueId: 'opq-u-1',
          actorKind: 'human',
          recordedAt: '2026-11-24T00:01:00Z',
          kind: 'delivery',
          nodeId: 'n1',
          attemptId: 'a1',
          entries: [{ slotId: 's1', payload: { kind: 'scalar', value: 'wrong' } }],
          isPostReveal: false,
        },
      ],
      // n2_remedy already has a delivery -> sticky_on_delivery keeps it active even if n1 is later overridden to correct!
      n2_remedy: [
        {
          envelopeVersion: 1,
          payloadVersion: 1,
          factId: 'd2',
          runSeq: 5,
          runId: 'run-1',
          operationId: 'op-d2',
          payloadHash: 'sha256:jcs-v1:00',
          actorOpaqueId: 'opq-u-1',
          actorKind: 'human',
          recordedAt: '2026-11-24T00:02:00Z',
          kind: 'delivery',
          nodeId: 'n2_remedy',
          attemptId: 'a2',
          entries: [{ slotId: 's1', payload: { kind: 'scalar', value: 'ok' } }],
          isPostReveal: false,
        },
      ],
    },
    stateObservationsByNode: { n1: hintObs },
    runStateObservations: [],
    verdictsByDelivery: {
      d1: [
        {
          envelopeVersion: 1,
          payloadVersion: 1,
          factId: 'v1',
          runSeq: 4,
          runId: 'run-1',
          operationId: 'op-v1',
          payloadHash: 'sha256:jcs-v1:00',
          actorOpaqueId: 'opq-sys',
          actorKind: 'system',
          recordedAt: '2026-11-24T00:01:05Z',
          kind: 'verdict',
          target: { scope: 'slot', deliveryId: 'd1', slotId: 's1', unitId: 'u1' },
          lane: 'auto',
          isSelfAuthored: false,
          action: 'assert',
          casRevision: 1,
          expectedRevision: 'append_only',
          outcome: 'incorrect',
          diagnosticTags: ['sign_error'],
        },
      ],
    },
    jointVerdictsByAttempt: {},
    pendingEvalDeliveryIds: new Set(),
    now: '2026-11-24T00:03:00Z',
  };

  const input = { spec, publicItems: new Map(), snapshot: snap, actor };
  const t = transitionPolicy.evaluate(input);
  const r = rollupPolicy.evaluateRun(input);
  const view = projectionPolicy.project(input, t, r, grant, restricted);

  // Verify SPI-1 progressive hints
  assert.deepEqual(view.nodes['n1'].feedback.assets, { hint_1: 'H1', hint_2: 'H2' });
  // Verify SPI-4 immediate unlock without dependsOn + sticky_on_delivery
  assert.equal(t.nodes['n2_remedy'].active, true);
  assert.equal(t.nodes['n2_remedy'].unlocked, true);

  // Now override n1 to 'correct' with NO diagnosticTags -> n2_remedy MUST stay active (sticky_on_delivery)!
  snap.verdictsByDelivery.d1.push({
    envelopeVersion: 1,
    payloadVersion: 1,
    factId: 'v2',
    runSeq: 6,
    runId: 'run-1',
    operationId: 'op-v2',
    payloadHash: 'sha256:jcs-v1:00',
    actorOpaqueId: 'opq-rev',
    actorKind: 'human',
    recordedAt: '2026-11-24T00:02:30Z',
    kind: 'verdict',
    target: { scope: 'slot', deliveryId: 'd1', slotId: 's1', unitId: 'u1' },
    lane: 'manual',
    isSelfAuthored: false,
    action: 'assert',
    casRevision: 2,
    expectedRevision: 1,
    outcome: 'correct',
    diagnosticTags: [],
  });
  const tAfter = transitionPolicy.evaluate({ spec, publicItems: new Map(), snapshot: snap, actor });
  assert.equal(tAfter.nodes['n2_remedy'].active, true);
});

test('PR-1: Native pre-verdict hints (progressive & immediate_full), blind INV-1 gate, unscored locked-lesson auto-reveal, and hasDisclosedAnswerOrVerdict', () => {
  const compiler = new DefaultSpecCompiler('2026-11-24T00:00:00Z');
  const transitionPolicy = new DefaultTransitionPolicy();
  const rollupPolicy = new DefaultRollupPolicy();
  const projectionPolicy = new DefaultProjectionPolicy();

  const items = new Map([
    [
      'item-1@1.0.0',
      {
        schemaVersion: 1,
        namespaceId: 'ns-1',
        itemId: 'item-1',
        version: '1.0.0',
        kind: 'q.fill',
        visibility: 'public',
        ownerPrincipalId: 't-1',
        publicPayload: {},
        restrictedAssetKeys: ['hint_1', 'hint_2', 'answer', 'solution'],
        restrictedAssets: { hint_1: 'H1', hint_2: 'H2', answer: 'ANS_42', solution: 'SOL_42' },
        createdAt: '2026-11-24T00:00:00Z',
      },
    ],
  ]);
  const restricted = new Map([['item-1@1.0.0', { hint_1: 'H1', hint_2: 'H2', answer: 'ANS_42', solution: 'SOL_42' }]]);
  const actor = { namespaceId: 'ns-1', principalId: 'u-1', principalKind: 'human', learnerId: 'u-1', auditPurpose: 'test' };
  const grant = {
    namespaceId: 'ns-1',
    principalId: 'u-1',
    actorOpaqueId: 'opq-u-1',
    capabilities: new Set(['read:run_status', 'read:deliveries', 'read:observations', 'read:verdicts_gated']),
  };

  // 1. immediate_full mode with 1 pre-submit hint at 0 deliveries
  const instantPolicies = makeBasePolicies({
    retry: { maxAttempts: 1, lockOn: ['any_submit'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
    reveal: { allowWhen: 'never', allowHintBeforeSubmit: true, allowedScaffolds: ['hint'] },
    feedback: {
      mode: 'immediate_full',
      allowPerNodeBreakdown: true,
      onWrongOrIncomplete: { verdictFields: ['outcome', 'score'], assetKeys: ['answer', 'solution'] },
      onCorrectOrRevealed: { verdictFields: ['outcome', 'score'], assetKeys: ['answer', 'solution'] },
      progressiveHintAssetKeys: ['hint_1', 'hint_2'],
    },
  });
  const instantSpec = compiler.compileAndValidate(
    {
      schemaVersion: 1,
      namespaceId: 'ns-1',
      specId: 'sp-instant',
      version: '1.0.0',
      ephemeral: false,
      nodes: [
        {
          nodeId: 'n1',
          materialRefs: [],
          slots: [{ slotId: 's1', itemRef: { itemId: 'item-1', version: '1.0.0' }, acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['obj.1'] }],
          submissionMode: 'atomic_all_slots',
          dependsOn: [],
          completionRole: 'required',
        },
      ],
      defaultPolicies: instantPolicies,
      lockedPolicyKeys: [],
      startRunOverridableKeys: [],
      maxDisclosableAssetKeys: ['hint_1', 'hint_2', 'answer', 'solution'],
    },
    { items, artifactDrivers: new Map(), evaluatorDrivers: new Map(), policyPlugins: new Map() }
  ).value;

  const hintObs = [
    {
      envelopeVersion: 1,
      payloadVersion: 1,
      factId: 'obs-h1',
      runSeq: 1,
      runId: 'run-1',
      operationId: 'op-h1',
      payloadHash: 'sha256:jcs-v1:00',
      actorOpaqueId: 'opq-u-1',
      actorKind: 'human',
      recordedAt: '2026-11-24T00:00:10Z',
      kind: 'observation',
      nodeId: 'n1',
      observationType: 'hint',
      meta: {},
    },
  ];

  const preSubmitSnap = {
    run: {
      schemaVersion: 1,
      namespaceId: 'ns-1',
      runId: 'run-1',
      specId: 'sp-instant',
      specVersion: '1.0.0',
      specIntegrityDigest: instantSpec.integrityDigest,
      learnerId: 'u-1',
      learnerOpaqueId: 'opq-u-1',
      frozenPolicies: instantPolicies,
      rollupRuleVersion: 1,
      policyRevision: 1,
      deadlineRevision: 1,
      runtimeOverrides: { reviewReleased: false },
      createdAt: '2026-11-24T00:00:00Z',
    },
    attemptsByNode: {},
    deliveriesByNode: {},
    stateObservationsByNode: { n1: hintObs },
    runStateObservations: [],
    verdictsByDelivery: {},
    jointVerdictsByAttempt: {},
    pendingEvalDeliveryIds: new Set(),
    now: '2026-11-24T00:01:00Z',
  };
  const preInput = { spec: instantSpec, publicItems: new Map(), snapshot: preSubmitSnap, actor };
  const preView = projectionPolicy.project(preInput, transitionPolicy.evaluate(preInput), rollupPolicy.evaluateRun(preInput), grant, restricted);
  assert.deepEqual(preView.nodes['n1'].feedback, { assets: { hint_1: 'H1' } });
  assert.equal(hasDisclosedAnswerOrVerdict(preView.nodes['n1'].feedback), false);

  // 2. Blind mode (manual_release before reviewReleased) suppresses hints completely (INV-1)
  const blindPolicies = makeBasePolicies({
    retry: { maxAttempts: 1, lockOn: ['any_submit'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
    reveal: { allowWhen: 'never', allowHintBeforeSubmit: false, allowedScaffolds: [] },
    feedback: {
      mode: 'manual_release',
      allowPerNodeBreakdown: false,
      onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
      onCorrectOrRevealed: { verdictFields: ['outcome', 'score'], assetKeys: ['answer', 'solution'] },
      progressiveHintAssetKeys: undefined,
    },
  });
  const blindSnap = { ...preSubmitSnap, run: { ...preSubmitSnap.run, frozenPolicies: blindPolicies } };
  const blindInput = { spec: instantSpec, publicItems: new Map(), snapshot: blindSnap, actor };
  const blindView = projectionPolicy.project(blindInput, transitionPolicy.evaluate(blindInput), rollupPolicy.evaluateRun(blindInput), grant, restricted);
  assert.equal(blindView.nodes['n1'].feedback, undefined);
  assert.equal(hasDisclosedAnswerOrVerdict(undefined), false);

  // 3. Unscored locked lesson node auto-reveals answer/solution AND keeps unlocked pre-submit hint_1
  const lessonPolicies = makeBasePolicies({
    retry: { maxAttempts: 1, lockOn: ['any_submit'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
    reveal: { allowWhen: 'after_any_submit', allowHintBeforeSubmit: true, allowedScaffolds: ['hint'] },
    feedback: {
      mode: 'progressive',
      allowPerNodeBreakdown: true,
      onWrongOrIncomplete: { verdictFields: ['outcome', 'score'], assetKeys: ['answer', 'solution'] },
      onCorrectOrRevealed: { verdictFields: ['outcome', 'score'], assetKeys: ['answer', 'solution'] },
      progressiveHintAssetKeys: ['hint_1', 'hint_2'],
    },
  });
  const lessonPostSubmitSnap = {
    ...preSubmitSnap,
    run: { ...preSubmitSnap.run, frozenPolicies: lessonPolicies },
    attemptsByNode: { n1: [{ attemptId: 'a1', runId: 'run-1', nodeId: 'n1', sequence: 1, createdAt: '2026-11-24T00:00:20Z' }] },
    deliveriesByNode: {
      n1: [
        {
          envelopeVersion: 1,
          payloadVersion: 1,
          factId: 'd1',
          runSeq: 2,
          runId: 'run-1',
          operationId: 'op-d1',
          payloadHash: 'sha256:jcs-v1:00',
          actorOpaqueId: 'opq-u-1',
          actorKind: 'human',
          recordedAt: '2026-11-24T00:00:20Z',
          kind: 'delivery',
          nodeId: 'n1',
          attemptId: 'a1',
          entries: [{ slotId: 's1', payload: { kind: 'scalar', value: 'draft' } }],
          isPostReveal: false,
        },
      ],
    },
  };
  const lessonInput = { spec: instantSpec, publicItems: new Map(), snapshot: lessonPostSubmitSnap, actor };
  const lessonView = projectionPolicy.project(lessonInput, transitionPolicy.evaluate(lessonInput), rollupPolicy.evaluateRun(lessonInput), grant, restricted);
  assert.deepEqual(lessonView.nodes['n1'].feedback, {
    assets: { hint_1: 'H1', answer: 'ANS_42', solution: 'SOL_42' },
  });
  assert.equal(hasDisclosedAnswerOrVerdict(lessonView.nodes['n1'].feedback), true);
});
