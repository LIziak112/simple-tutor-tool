import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import {
  buildHostAssignmentPreset,
} from '@ownclass/plugins';
import {
  reviewOfDelivery,
} from '../dist/learning-review-projection.js';
import {
  projectLearningAttempt,
} from '../dist/learning-attempt-projector.js';
import {
  AttemptSettlementCoordinator,
  countViewDeliveryProgress,
} from '../dist/attempt-settlement-coordinator.js';
import { ensureAssignmentSchema } from '../dist/assignment-schema.js';

function makeSlotFact({
  factId,
  deliveryId = 'del_1',
  slotId = 's1',
  unitId = `auto_${slotId}`,
  lane = 'auto',
  isSelfAuthored = false,
  action = 'assert',
  revokedFactId,
  casRevision = 1,
  runSeq = 1,
  outcome = 'correct',
  score,
  rationale,
}) {
  return {
    envelopeVersion: 1,
    payloadVersion: 1,
    factId,
    runSeq,
    runId: 'run_1',
    operationId: `op_${factId}`,
    payloadHash: 'sha256:jcs-v1:00',
    actorOpaqueId: isSelfAuthored ? 'opq_student' : 'opq_teacher',
    actorKind: 'human',
    recordedAt: '2026-12-19T12:00:00.000Z',
    kind: 'verdict',
    target: { scope: 'slot', deliveryId, slotId, unitId },
    lane,
    isSelfAuthored,
    action,
    casRevision,
    expectedRevision: casRevision <= 1 ? 'append_only' : casRevision - 1,
    ...(action === 'assert'
      ? {
          outcome,
          ...(score !== undefined ? { score } : {}),
          ...(rationale !== undefined ? { rationale } : {}),
        }
      : { revokedFactId }),
  };
}

test('TLA-ts audit #8a/8b: reviewOfDelivery orders by (casRevision, runSeq) and reduces multi-slot deliveries without false autoCorrect/teacherMark', () => {
  const twoSlotDelivery = {
    envelopeVersion: 1,
    payloadVersion: 1,
    factId: 'del_multi',
    runSeq: 1,
    runId: 'run_1',
    operationId: 'op_del_multi',
    payloadHash: 'sha256:jcs-v1:00',
    actorOpaqueId: 'opq_student',
    actorKind: 'human',
    recordedAt: '2026-12-19T12:00:00.000Z',
    kind: 'delivery',
    nodeId: 'q_fill2',
    attemptId: 'att_1',
    entries: [
      { slotId: 's1', payload: { kind: 'scalar', value: 'wrong_val' } },
      { slotId: 's2', payload: { kind: 'scalar', value: '42' } },
    ],
    isPostReveal: false,
  };

  // 1. Out-of-order casRevision array on single slot: casRevision=2 ('incorrect') placed BEFORE casRevision=1 ('correct')
  const singleSlotDelivery = {
    ...twoSlotDelivery,
    factId: 'del_single',
    entries: [{ slotId: 's1', payload: { kind: 'scalar', value: 'x' } }],
  };
  const outOfOrderReview = reviewOfDelivery(
    [
      makeSlotFact({ factId: 'v_newer', deliveryId: 'del_single', slotId: 's1', casRevision: 2, runSeq: 5, outcome: 'incorrect' }),
      makeSlotFact({ factId: 'v_older', deliveryId: 'del_single', slotId: 's1', casRevision: 1, runSeq: 2, outcome: 'correct' }),
    ],
    singleSlotDelivery,
  );
  assert.equal(outOfOrderReview.autoCorrect, false);

  // 2. Multi-slot mixed auto verdicts (s1=incorrect, s2=correct) MUST yield autoCorrect: false, never true
  const mixedAuto = reviewOfDelivery(
    [
      makeSlotFact({ factId: 'v_s1', deliveryId: 'del_multi', slotId: 's1', runSeq: 2, outcome: 'incorrect' }),
      makeSlotFact({ factId: 'v_s2', deliveryId: 'del_multi', slotId: 's2', runSeq: 3, outcome: 'correct' }),
    ],
    twoSlotDelivery,
  );
  assert.equal(mixedAuto.autoCorrect, false);

  // 3. Teacher overrides s1 -> correct while s2 is already auto=correct -> composed manual result is 'correct'
  const composedAllRight = reviewOfDelivery(
    [
      makeSlotFact({ factId: 'v_s1', deliveryId: 'del_multi', slotId: 's1', runSeq: 2, outcome: 'incorrect' }),
      makeSlotFact({ factId: 'v_s2', deliveryId: 'del_multi', slotId: 's2', runSeq: 3, outcome: 'correct' }),
      makeSlotFact({ factId: 'm_s1', deliveryId: 'del_multi', slotId: 's1', lane: 'manual', casRevision: 2, runSeq: 4, outcome: 'correct', rationale: '等价写法判对' }),
    ],
    twoSlotDelivery,
  );
  assert.equal(composedAllRight.autoCorrect, false);
  assert.equal(composedAllRight.teacherMark, 'correct');
  assert.equal(composedAllRight.hasAuthoritativeManualVerdict, true);
  assert.equal(composedAllRight.teacherComment, '等价写法判对');

  // 4. Teacher overrides s1 -> correct while s2 is STILL auto=incorrect -> must NOT claim whole question is teacherMark='correct'
  const composedStillWrong = reviewOfDelivery(
    [
      makeSlotFact({ factId: 'v_s1', deliveryId: 'del_multi', slotId: 's1', runSeq: 2, outcome: 'incorrect' }),
      makeSlotFact({ factId: 'v_s2', deliveryId: 'del_multi', slotId: 's2', runSeq: 3, outcome: 'incorrect' }),
      makeSlotFact({ factId: 'm_s1', deliveryId: 'del_multi', slotId: 's1', lane: 'manual', casRevision: 2, runSeq: 4, outcome: 'correct' }),
    ],
    twoSlotDelivery,
  );
  assert.equal(composedStillWrong.teacherMark, 'wrong');
  assert.equal(composedStillWrong.hasAuthoritativeManualVerdict, true);
});

test('TLA-ts audit #8c: teacher manual partial verdict finalizes reference_self attempt to graded instead of stranding in awaitsAuthority', () => {
  const preset = buildHostAssignmentPreset(true);
  const spec = {
    schemaVersion: 1,
    namespaceId: 'default',
    specId: 'spec_ref_self',
    version: '1.0.0',
    ephemeral: false,
    defaultPolicies: preset.buildPolicies(),
    lockedPolicyKeys: [],
    resolvedMaxDisclosableAssetKeys: ['answer', 'solution'],
    topologicalOrder: ['q_resp'],
    nodes: [
      {
        nodeId: 'q_resp',
        completionRole: 'required',
        dependsOn: [],
        materialRefs: [],
        slots: [
          {
            slotId: 's1',
            evidenceTier: 'primary',
            itemRef: { itemId: 'item_q_resp', version: '1.0.0' },
          },
        ],
      },
    ],
  };

  const publicItems = [
    {
      namespaceId: 'default',
      itemId: 'item_q_resp',
      version: '1.0.0',
      kind: 'ownclass.question.response',
      contentHash: 'sha256:jcs-v1:00',
      publicPayload: {
        id: 'q_resp',
        type: 'response',
        difficulty: 3,
        knowledge: ['简答'],
        stemMd: '请简述理由。',
        hints: [],
        gradingPolicy: 'reference_self',
      },
      createdAt: '2026-12-19T12:00:00.000Z',
    },
  ];

  const delivery = {
    envelopeVersion: 1,
    payloadVersion: 1,
    factId: 'del_resp',
    runSeq: 2,
    runId: 'run_resp',
    operationId: 'op_del_resp',
    payloadHash: 'sha256:jcs-v1:00',
    actorOpaqueId: 'opq_student',
    actorKind: 'human',
    recordedAt: '2026-12-19T12:01:00.000Z',
    kind: 'delivery',
    nodeId: 'q_resp',
    attemptId: 'att_resp',
    entries: [{ slotId: 's1', payload: { kind: 'scalar', value: '答对一半要点' } }],
    isPostReveal: false,
  };

  const view = {
    runId: 'run_resp',
    policyRevision: 1,
    deadlineRevision: 0,
    runCompleted: true,
    progress: {
      totalRequiredNodes: 1,
      completedRequiredNodes: 1,
      submittedNodes: 1,
      unansweredNodes: 0,
      explicitBlankNodes: 0,
    },
    summary: {
      numerator: 0,
      denominator: 1,
      summaryBasis: 'objective_only',
      rollupRuleVersion: 1,
      breakdown: {
        objectiveCorrect: 0,
        selfAuthoredPassed: 0,
        pendingEval: 0,
        postRevealOnly: 0,
        explicitBlank: 0,
        unanswered: 0,
      },
    },
    nodes: {
      q_resp: {
        nodeId: 'q_resp',
        active: true,
        completed: true,
        hasPendingEval: false,
        allowedCommands: [],
        attempts: [{ attemptId: 'att_resp', sequence: 1, deliveries: [delivery] }],
        feedback: {
          verdictFields: { outcome: 'partial', score: 0.5 },
          assets: {},
        },
      },
    },
  };

  const partialManualFact = makeSlotFact({
    factId: 'v_manual_partial',
    deliveryId: 'del_resp',
    slotId: 's1',
    lane: 'manual',
    isSelfAuthored: false,
    casRevision: 1,
    runSeq: 3,
    outcome: 'partial',
    score: 0.5,
    rationale: '核心机制答出，边界条件缺失',
  });

  const projected = projectLearningAttempt({
    spec,
    publicItems,
    view,
    anchor: undefined,
    settled: true,
    perspective: 'student',
    verdicts: [partialManualFact],
  });

  assert.equal(projected.awaitsAuthority, false);
  assert.equal(projected.hasFinal, true);
  assert.equal(projected.status, 'graded');
  assert.equal(projected.requiredNodes[0]?.review?.hasAuthoritativeManualVerdict, true);
  assert.equal(projected.requiredNodes[0]?.review?.manualOutcome, 'partial');
  assert.equal(projected.requiredNodes[0]?.review?.teacherComment, '核心机制答出，边界条件缺失');
});

test('TLA-ts audit #9a/9b: AttemptSettlementCoordinator retries CONCURRENCY_CONFLICT on policyRevision bump and countViewDeliveryProgress ignores answered optional_scaffold without spec', async (t) => {
  // 9b: countViewDeliveryProgress without spec when optional_scaffold is answered and required node is unanswered
  const progressView = {
    runId: 'run_prog',
    policyRevision: 0,
    deadlineRevision: 0,
    runCompleted: false,
    progress: {
      totalRequiredNodes: 1,
      completedRequiredNodes: 0,
      submittedNodes: 0,
      unansweredNodes: 1,
      explicitBlankNodes: 0,
    },
    nodes: {
      req_unanswered: {
        nodeId: 'req_unanswered',
        active: true,
        completed: false,
        hasPendingEval: false,
        allowedCommands: ['submit_delivery'],
        attempts: [],
      },
      opt_scaffold_answered: {
        nodeId: 'opt_scaffold_answered',
        active: true,
        completed: true,
        hasPendingEval: false,
        allowedCommands: [],
        attempts: [
          {
            attemptId: 'att_scaf',
            sequence: 1,
            deliveries: [
              {
                factId: 'del_scaf',
                entries: [{ slotId: 's_scaf', payload: { kind: 'scalar', value: '草稿推导' } }],
              },
            ],
          },
        ],
      },
    },
  };
  assert.deepEqual(countViewDeliveryProgress(progressView, undefined), {
    answeredCount: 0,
    requiredCount: 1,
  });

  // 9a: AttemptSettlementCoordinator converges cleanly across concurrent policyRevision bump
  const db = new Database(':memory:');
  t.after(() => db.close());
  ensureAssignmentSchema(db);
  db.prepare(
    `INSERT INTO host_learning_attempts
      (namespace_id, run_id, student_id, source_type, assignment_id, started_at, submitted_at, attempt_no, feedback_mode)
     VALUES ('default', 'run_cas_1', 'stu_1', 'assignment', 'asgn_1', '2026-12-19T12:00:00.000Z', NULL, 1, 'per_question')`,
  ).run();

  let currentAnchor = {
    namespaceId: 'default',
    runId: 'run_cas_1',
    policyRevision: 1,
    deadlineRevision: 0,
    runtimeOverrides: { reviewReleased: false },
  };
  const executedRevisions = [];
  let injectedConcurrentBump = false;

  const mockHandle = {
    app: {
      kernel: {
        engine: {
          getRunAnchor: () => currentAnchor,
          getView: async () => ({
            ok: true,
            value: { policyRevision: currentAnchor.policyRevision },
          }),
          _withWriteLock: async (_key, fn) => fn(),
        },
        executeCommand: async (_actor, cmd) => {
          executedRevisions.push(cmd.expectedPolicyRevision);
          if (!injectedConcurrentBump) {
            injectedConcurrentBump = true;
            // Simulate concurrent deadline extension bumping policyRevision 1 -> 2 before our CAS lands
            currentAnchor = {
              ...currentAnchor,
              policyRevision: currentAnchor.policyRevision + 1,
            };
            return {
              ok: false,
              error: {
                code: 'CONCURRENCY_CONFLICT',
                message: 'Stale expectedPolicyRevision.',
                retryable: true,
              },
            };
          }
          assert.equal(cmd.expectedPolicyRevision, currentAnchor.policyRevision);
          currentAnchor = {
            ...currentAnchor,
            policyRevision: currentAnchor.policyRevision + 1,
            runtimeOverrides: {
              ...currentAnchor.runtimeOverrides,
              reviewReleased: Boolean(cmd.patch.reviewReleased),
            },
          };
          return { ok: true, value: {} };
        },
      },
    },
  };

  const coordinator = new AttemptSettlementCoordinator(
    () => db,
    mockHandle,
    { nowIso: () => '2026-12-19T12:05:00.000Z', nowMs: () => Date.parse('2026-12-19T12:05:00.000Z') },
  );

  const settled = await coordinator.settleAttempt({
    namespaceId: 'default',
    runId: 'run_cas_1',
    studentId: 'stu_1',
    sourceType: 'assignment',
    releasePolicy: 'on_submit',
    answeredCount: 1,
    requiredCount: 1,
    policyActor: {
      namespaceId: 'default',
      principalId: 'host.settlement',
      principalKind: 'system',
      auditPurpose: 'test settlement',
    },
    operationPrefix: 'settle_rel',
    shouldRelease: () => true,
    requestId: 'req_cas_1',
  });

  assert.equal(settled.submittedAt, '2026-12-19T12:05:00.000Z');
  assert.deepEqual(executedRevisions, [1, 2]);
  assert.equal(currentAnchor.runtimeOverrides.reviewReleased, true);
  const row = db
    .prepare('SELECT submitted_at FROM host_learning_attempts WHERE namespace_id = ? AND run_id = ?')
    .get('default', 'run_cas_1');
  assert.equal(row.submitted_at, '2026-12-19T12:05:00.000Z');
});
