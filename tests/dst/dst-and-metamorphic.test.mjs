import test from 'node:test';
import assert from 'node:assert/strict';
import { DefaultGuard } from '../../packages/kernel-runtime/dist/guard.js';
import { TransactionalKernelEngine } from '../../packages/kernel-runtime/dist/kernel-engine.js';
import { V2RuntimeSubsystems } from '../../packages/kernel-runtime/dist/v2a-subsystems.js';
import { canonicalizeJcs } from '../../packages/kernel-core/dist/jcs.js';

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeVirtualClock(startSec = 0) {
  let sec = startSec;
  const base = Date.parse('2026-11-24T00:00:00Z');
  return {
    tick(deltaSec) {
      sec += deltaSec;
    },
    setSec(s) {
      sec = s;
    },
    nowIso: () => new Date(base + sec * 1000).toISOString(),
    monotonicMs: () => sec * 1000,
  };
}

// V2-B Test 1: 200-Seed Protocol-Aware Deterministic Simulation (DST)
test('V2-B DST: 200 random seeds across deadline/review/extend/zombie-worker/erase chaos hold all invariants', async () => {
  const resolver = {
    async resolveGrant() {
      return {
        capabilities: new Set([
          'spec:publish',
          'run:start',
          'delivery:write',
          'observation:write',
          'verdict:assert',
          'verdict:revoke',
          'run:toggle_review',
          'run:extend_deadline',
          'read:run_status',
          'read:deliveries',
          'read:verdicts_gated',
          'read:verdicts_raw',
          'read:outbox',
        ]),
        readableNamespaces: ['default'],
        assertableVerdictLanes: ['manual', 'auto', 'self'],
        revocableVerdictLanes: ['manual', 'auto', 'self'],
      };
    },
  };

  for (let seed = 1; seed <= 200; seed++) {
    const rng = makeRng(seed * 7919);
    const clock = makeVirtualClock(0);
    const eng = new TransactionalKernelEngine({ clock, guard: new DefaultGuard(resolver) });
    const sub = new V2RuntimeSubsystems(eng);

    const sys = { namespaceId: 'default', principalId: 'sys', principalKind: 'system', learnerId: 'u1', auditPurpose: 'dst' };
    const learner = { namespaceId: 'default', principalId: 'u1', principalKind: 'human', learnerId: 'u1', auditPurpose: 'dst' };

    await eng.registerSpec(sys, {
      schemaVersion: 1,
      namespaceId: 'default',
      specId: 'spec-dst',
      version: '1.0.0',
      ephemeral: false,
      nodes: [
        {
          nodeId: 'n1',
          materialRefs: [],
          slots: [{ slotId: 's1', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['obj-1'] }],
          submissionMode: 'atomic_all_slots',
          dependsOn: [],
          completionRole: 'required',
        },
      ],
      defaultPolicies: {
        retry: { maxAttempts: 3, lockOn: ['correct'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
        reveal: { allowWhen: 'never', allowHintBeforeSubmit: false, allowedScaffolds: [] },
        feedback: {
          mode: 'progressive',
          onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
          onCorrectOrRevealed: { verdictFields: ['outcome'], assetKeys: [] },
          allowPerNodeBreakdown: true,
        },
        rollup: {
          lanePrecedence: ['manual', 'auto', 'self'],
          objectiveLanes: ['manual', 'auto'],
          excludeSelfAuthoredFromObjective: true,
          fallbackToSelfAuthoredOnRevoke: false,
          unitAggregation: 'all_correct',
          attemptAggregation: 'latest_attempt',
          summaryBasis: 'objective_only',
          denominatorPolicy: 'all_required_nodes',
        },
        timing: { mode: 'hard_deadline', limitSeconds: 480 },
      },
      lockedPolicyKeys: [],
      startRunOverridableKeys: [],
      maxDisclosableAssetKeys: [],
    });

    const runId = (await eng.startRun({ actor: sys, operationId: `st_${seed}`, spec: { kind: 'registered', specId: 'spec-dst', specVersion: '1.0.0' } })).value.run.runId;

    // Step 1: submit before deadline
    clock.setSec(100);
    const d1 = (await eng.executeCommand(learner, {
      kind: 'submit_delivery',
      operationId: `d1_${seed}`,
      runId,
      nodeId: 'n1',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 's1', payload: { kind: 'scalar', value: 'A' } }],
    })).value.fact;

    const job = sub.enqueueEvalJob({
      runId,
      nodeId: 'n1',
      attemptId: d1.attemptId,
      triggerDeliveryId: d1.factId,
      deliveryWatermarkRunSeq: d1.runSeq,
      producesLane: 'auto',
      driverId: 'd',
      driverVersion: '1.0.0',
    });
    const leaseA = sub.leaseJob(job.jobId);
    const leaseB = rng() < 0.5 ? sub.reclaimTimedOutLease(job.jobId) : null;

    // Step 2: Advance across critical window t=479..495 with randomized chaos actions
    clock.setSec(480 + Math.floor(rng() * 10));
    const exp1 = await sub.scanExpiredDeadlines();
    assert.equal(exp1.length, 1, `seed=${seed}: first deadline expiry must fire once`);

    // Toggle reviewReleased -> MUST NEVER trigger second deadline_expired!
    await eng.executeCommand(sys, { kind: 'update_runtime_override', operationId: `tog_${seed}`, runId, expectedPolicyRevision: 1, patch: { reviewReleased: true } });
    assert.equal((await sub.scanExpiredDeadlines()).length, 0, `seed=${seed}: review toggle misfired deadline_expired`);

    // Randomly either extend deadline OR erase run in-flight before worker returns
    const doErase = rng() < 0.35;
    if (doErase) {
      await sub.eraseRun('default', runId, 'dst_chaos');
      const wRes = await sub.commitJobResult(job.jobId, (leaseB ?? leaseA).executionId, [{ slotId: 's1', unitId: 'u1', outcome: 'correct' }]);
      assert.equal(wRes.ok, true);
      assert.equal(wRes.value.status, 'terminal_discarded', `seed=${seed}: worker after erase must terminal_discard`);
      await sub.runBackgroundErasureBatch(500);

      // Verify Outbox replay has 0 leaked facts for erased runId and 0 cursor stalls
      let cursor = 'seq:0';
      let sawEraseEvent = false;
      for (let g = 0; g < 50; g++) {
        const page = await eng.pollOutboxSince(sys, { cursor, limit: 2 });
        if (page.value.entries.length === 0) break;
        assert.notEqual(page.value.nextCursor, cursor);
        cursor = page.value.nextCursor;
        for (const e of page.value.entries) {
          if (e.kind === 'fact') assert.notEqual(e.fact.runId, runId, `seed=${seed}: erased run fact leaked!`);
          if (e.kind === 'lifecycle' && e.event.eventType === 'run_erased' && e.event.runId === runId) sawEraseEvent = true;
        }
      }
      assert.equal(sawEraseEvent, true, `seed=${seed}: missing run_erased lifecycle event`);
    } else {
      // Extend deadline -> verify zombie Worker A rejected if reclaimed -> valid Worker commits -> second deadline fires cleanly!
      await eng.executeCommand(sys, {
        kind: 'update_runtime_override',
        operationId: `ext_${seed}`,
        runId,
        expectedPolicyRevision: 2,
        expectedDeadlineRevision: 1,
        patch: { deadlineExtendedTo: '2026-11-24T00:10:00Z' }, // t=600
      });
      if (leaseB) {
        const z = await sub.commitJobResult(job.jobId, leaseA.executionId, [{ slotId: 's1', unitId: 'u1', outcome: 'incorrect' }]);
        assert.equal(z.ok, false, `seed=${seed}: zombie worker must be rejected`);
        const okB = await sub.commitJobResult(job.jobId, leaseB.executionId, [{ slotId: 's1', unitId: 'u1', outcome: 'correct' }]);
        assert.equal(okB.ok, true);
      } else {
        const okA = await sub.commitJobResult(job.jobId, leaseA.executionId, [{ slotId: 's1', unitId: 'u1', outcome: 'correct' }]);
        assert.equal(okA.ok, true);
      }
      clock.setSec(605);
      const exp2 = await sub.scanExpiredDeadlines();
      assert.equal(exp2.length, 1, `seed=${seed}: second deadline expiry must fire once`);
      assert.equal(exp2[0].deadlineRevision, 2);
    }
  }
});

// V2-B Test 2: Metamorphic Invariance (telemetry noise + idempotent replay = 0 view drift)
test('V2-B Metamorphic: telemetry noise injection & idempotent replays produce byte-identical ProjectedView', async () => {
  const resolver = {
    async resolveGrant() {
      return {
        capabilities: new Set(['spec:publish', 'run:start', 'delivery:write', 'observation:write', 'verdict:assert', 'read:run_status', 'read:deliveries', 'read:verdicts_gated']),
        assertableVerdictLanes: ['auto'],
      };
    },
  };
  const runScenario = async (injectNoise) => {
    const clock = makeVirtualClock(0);
    const eng = new TransactionalKernelEngine({ clock, guard: new DefaultGuard(resolver) });
    const u = { namespaceId: 'default', principalId: 'u1', principalKind: 'human', learnerId: 'u1', auditPurpose: 'meta' };
    const sys = { namespaceId: 'default', principalId: 'sys', principalKind: 'system', learnerId: 'u1', auditPurpose: 'meta' };
    await eng.registerSpec(sys, {
      schemaVersion: 1,
      namespaceId: 'default',
      specId: 'spec-m',
      version: '1.0.0',
      ephemeral: false,
      nodes: [{ nodeId: 'n1', materialRefs: [], slots: [{ slotId: 's1', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['obj-1'] }], submissionMode: 'atomic_all_slots', dependsOn: [], completionRole: 'required' }],
      defaultPolicies: {
        retry: { maxAttempts: 2, lockOn: ['correct'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
        reveal: { allowWhen: 'never', allowHintBeforeSubmit: false, allowedScaffolds: [] },
        feedback: { mode: 'progressive', onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] }, onCorrectOrRevealed: { verdictFields: ['outcome'], assetKeys: [] }, allowPerNodeBreakdown: true },
        rollup: { lanePrecedence: ['auto'], objectiveLanes: ['auto'], excludeSelfAuthoredFromObjective: true, fallbackToSelfAuthoredOnRevoke: false, unitAggregation: 'all_correct', attemptAggregation: 'latest_attempt', summaryBasis: 'objective_only' },
        timing: { mode: 'none' },
      },
      lockedPolicyKeys: [],
    });
    const runId = (await eng.startRun({ actor: sys, operationId: 's1', spec: { kind: 'registered', specId: 'spec-m', specVersion: '1.0.0' } })).value.run.runId;
    const subCmd = { kind: 'submit_delivery', operationId: 'sub1', runId, nodeId: 'n1', attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: 's1', payload: { kind: 'scalar', value: 'X' } }] };
    const d = (await eng.executeCommand(u, subCmd)).value.fact;
    if (injectNoise) {
      // Replay identical command 5 times + inject 200 telemetry events
      for (let i = 0; i < 5; i++) await eng.executeCommand(u, subCmd);
      await eng.recordTelemetry(u, Array.from({ length: 200 }, (_, i) => ({ runId, nodeId: 'n1', eventType: 'mouse', clientAt: '2026-11-24T00:00:00Z', payload: { i } })));
    }
    await eng.executeCommand(sys, { kind: 'record_verdict', action: 'assert', operationId: 'v1', runId, target: { scope: 'slot', deliveryId: d.factId, slotId: 's1', unitId: 'u1' }, lane: 'auto', expectedRevision: 'append_only', outcome: 'correct' });
    return (await eng.getView(u, runId)).value;
  };

  const cleanView = await runScenario(false);
  const noisyView = await runScenario(true);
  assert.equal(canonicalizeJcs(cleanView), canonicalizeJcs(noisyView));
});
