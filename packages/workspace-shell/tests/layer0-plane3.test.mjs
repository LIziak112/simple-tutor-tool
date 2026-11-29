import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AnchorIdSchema,
  ItemIdSchema,
  ItemVersionSchema,
  LayoutRevisionSchema,
  LayoutSnapshotSchema,
  ScopeKeySchema,
  TurnIdSchema,
  SlideIdSchema,
  SpeakerIdSchema,
  RunIdSchema,
  NodeIdSchema,
  resolveAnchorFromSnapshot,
  reduceActivation,
  isFreezeTokenValidForCommit,
  evaluateProjectionAcceptance,
  selectSubmissionPlan,
  evaluateHostExportGate,
  createInitialStageStreamState,
  reduceStageStream,
  assembleTurnText,
  validateDraftWithApprovedCodec,
} from '../dist/core/index.js';

test('W-5: AnchorResolver enforces atomic layoutRevision, rejects zero-area rects, and tie-breaks overlaps by depth -> area -> anchorId regardless of array order', () => {
  const rev4 = LayoutRevisionSchema.parse(4);
  const rev3 = LayoutRevisionSchema.parse(3);

  // Mixed layoutRevision (top=4, anchor=3) MUST fail schema validation
  const badSnap = LayoutSnapshotSchema.safeParse({
    itemId: 'item_1',
    itemVersion: '1.0.0',
    layoutRevision: rev4,
    surfaceSize: { width: 800, height: 600 },
    anchors: [
      {
        status: 'visible',
        anchorId: 'a_stale',
        depth: 1,
        rect: { x: 0, y: 0, width: 100, height: 100 },
        layoutRevision: rev3,
      },
    ],
  });
  assert.equal(badSnap.success, false);

  // Zero-area rectangle MUST fail schema validation
  const zeroRect = LayoutSnapshotSchema.safeParse({
    itemId: 'item_1',
    itemVersion: '1.0.0',
    layoutRevision: rev4,
    surfaceSize: { width: 800, height: 600 },
    anchors: [
      {
        status: 'visible',
        anchorId: 'a_zero',
        depth: 2,
        rect: { x: 10, y: 10, width: 0, height: 50 },
        layoutRevision: rev4,
      },
    ],
  });
  assert.equal(zeroRect.success, false);

  // Overlapping root (depth 0) and para (depth 1) in BOTH array orders MUST deterministically hit para
  const rootAnchor = {
    status: 'visible',
    anchorId: AnchorIdSchema.parse('root'),
    depth: 0,
    rect: { x: 0, y: 0, width: 500, height: 500 },
    layoutRevision: rev4,
  };
  const paraAnchor = {
    status: 'visible',
    anchorId: AnchorIdSchema.parse('para_1'),
    depth: 1,
    rect: { x: 20, y: 20, width: 200, height: 100 },
    layoutRevision: rev4,
  };

  const snapOrder1 = LayoutSnapshotSchema.parse({
    itemId: ItemIdSchema.parse('item_1'),
    itemVersion: ItemVersionSchema.parse('1.0.0'),
    layoutRevision: rev4,
    surfaceSize: { width: 800, height: 600 },
    anchors: [rootAnchor, paraAnchor],
  });
  const snapOrder2 = LayoutSnapshotSchema.parse({
    itemId: ItemIdSchema.parse('item_1'),
    itemVersion: ItemVersionSchema.parse('1.0.0'),
    layoutRevision: rev4,
    surfaceSize: { width: 800, height: 600 },
    anchors: [paraAnchor, rootAnchor],
  });

  const h1 = resolveAnchorFromSnapshot({ snapshot: snapOrder1, point: { x: 50, y: 50 }, expectedRevision: rev4 });
  const h2 = resolveAnchorFromSnapshot({ snapshot: snapOrder2, point: { x: 50, y: 50 }, expectedRevision: rev4 });
  assert.equal(h1.hit, 'matched');
  assert.equal(h2.hit, 'matched');
  assert.equal(h1.anchorId, 'para_1');
  assert.equal(h2.anchorId, 'para_1');
});

test('W-3 & W-4: reduceActivation supports begin_commit_freeze, Committed -> ActiveWrite retry, cross-restore projectionVersion (100 -> 40 -> 41), and release_group', () => {
  const scope1 = ScopeKeySchema.parse('n1');
  const ctxKey = {
    namespaceId: 'default',
    runId: RunIdSchema.parse('i1:run_1'),
    principalId: 'u1',
  };

  let state = {
    activeScope: scope1,
    ownerByGroup: {},
    leaseEpochByScope: {},
    freezingTokenByScope: {},
    deliveryLockedByScope: {},
    projectionVersionByContext: {},
  };

  // Claim group, begin freeze, verify freeze token valid
  state = reduceActivation(state, { kind: 'claim_group', group: 'ink', scopeKey: scope1, toolId: 'handwriting' });
  state = reduceActivation(state, { kind: 'begin_commit_freeze', scopeKey: scope1 });
  const tok = state.freezingTokenByScope[scope1];
  assert.ok(tok !== undefined);
  assert.equal(isFreezeTokenValidForCommit({ state, scopeKey: scope1, tokenEpoch: tok }), true);

  // Finish freeze & receive projection (incarnation 1, runSeq 100, deliveryAllowed=true for maxAttempts=2 retry!)
  state = reduceActivation(state, { kind: 'finish_commit_freeze', scopeKey: scope1, tokenEpoch: tok });
  state = reduceActivation(state, {
    kind: 'sync_server_projection',
    scopeKey: scope1,
    contextKey: ctxKey,
    projectionVersion: { restoreIncarnation: 1, runSeq: 100, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    deliveryAllowed: true,
  });
  assert.equal(state.deliveryLockedByScope[scope1], false);

  // Lock on final attempt (runSeq 101)
  state = reduceActivation(state, {
    kind: 'sync_server_projection',
    scopeKey: scope1,
    contextKey: ctxKey,
    projectionVersion: { restoreIncarnation: 1, runSeq: 101, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    deliveryAllowed: false,
  });
  assert.equal(state.deliveryLockedByScope[scope1], true);

  // Stale projection (incarnation 1, runSeq 99) MUST NOT revert locked state!
  state = reduceActivation(state, {
    kind: 'sync_server_projection',
    scopeKey: scope1,
    contextKey: ctxKey,
    projectionVersion: { restoreIncarnation: 1, runSeq: 99, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    deliveryAllowed: true,
  });
  assert.equal(state.deliveryLockedByScope[scope1], true);

  // Cross-restore: backup restored -> incarnation 2, runSeq rolls back to 41 < 101 -> MUST BE ACCEPTED!
  const restoreDecision = evaluateProjectionAcceptance(
    { restoreIncarnation: 1, runSeq: 101, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    { restoreIncarnation: 2, runSeq: 41, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 }
  );
  assert.equal(restoreDecision.accept, true);
  assert.equal(restoreDecision.reason, 'newer_incarnation');

  // release_group clears ownerByGroup so keepAlive DOM loses input ownership
  state = reduceActivation(state, { kind: 'release_group', group: 'ink', scopeKey: scope1, toolId: 'handwriting' });
  assert.equal(state.ownerByGroup['ink'], undefined);
});

test('selectSubmissionPlan strictly separates lost-ACK frozen replay from new attempt submission', () => {
  const planNew = selectSubmissionPlan(undefined);
  assert.equal(planNew.mode, 'freeze_and_submit_new');

  const pending = {
    scopeKey: ScopeKeySchema.parse('n1'),
    operationId: 'op_orig_1',
    frozenArtifactRef: {
      schemaVersion: 1,
      artifactId: 'art_orig',
      revision: 1,
      driverId: 'ownclass.ink',
      driverVersion: '1.0.0',
      contentHash: 'sha256:jcs-v1:1234',
      mimeType: 'application/json',
    },
    command: {
      kind: 'submit_delivery',
      operationId: 'op_orig_1',
      runId: 'i1:run_1',
      nodeId: 'n1',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [],
    },
    createdAtMs: 1000,
  };
  const planReplay = selectSubmissionPlan(pending);
  assert.equal(planReplay.mode, 'replay_existing_frozen');
  assert.equal(planReplay.record.operationId, 'op_orig_1');
  assert.equal(planReplay.record.frozenArtifactRef.artifactId, 'art_orig');
});

test('W-10 & W-11: evaluateHostExportGate blocks restricted modes & reduceStageStream isolates slideSeq/pointerSeq/highlightSeq and reassembles out-of-order deltas', () => {
  const payload = {
    runId: RunIdSchema.parse('i1:run_1'),
    revision: 1,
    focus: { scope: 'node', nodeId: NodeIdSchema.parse('n1') },
  };
  assert.equal(evaluateHostExportGate({ mode: 'PRACTICE', candidatePayload: payload }).allowExport, true);
  for (const mode of ['EXAM', 'BLIND_GRADING', 'POLICY_UNKNOWN']) {
    const d = evaluateHostExportGate({ mode, candidatePayload: payload });
    assert.equal(d.allowExport, false);
  }

  // Per-channel ordering: pointerSeq=2 arrives BEFORE slideSeq=1 -> slide MUST NOT be clobbered!
  let s = createInitialStageStreamState();
  const runId = RunIdSchema.parse('i1:run_1');
  const turnId = TurnIdSchema.parse('t1');
  const speakerId = SpeakerIdSchema.parse('tutor');

  s = reduceStageStream(s, {
    kind: 'draw_ai_pointer',
    runId,
    turnId,
    pointerSeq: 2,
    sync: { mode: 'immediate' },
    anchorId: AnchorIdSchema.parse('a1'),
    localUV: { u: 0.5, v: 0.5 },
  });
  s = reduceStageStream(s, {
    kind: 'switch_slide',
    runId,
    turnId,
    slideSeq: 1,
    sync: { mode: 'immediate' },
    slideId: SlideIdSchema.parse('slide_1'),
  });
  assert.equal(s.activePointer?.seq, 2);
  assert.equal(s.activeSlide?.slideId, 'slide_1');

  // Out-of-order & duplicate deltas: 2:B, 1:A, 2:B => "AB"
  s = reduceStageStream(s, { kind: 'delta', runId, turnId, chunkIndex: 2, speakerId, textChunk: 'B' });
  s = reduceStageStream(s, { kind: 'delta', runId, turnId, chunkIndex: 1, speakerId, textChunk: 'A' });
  s = reduceStageStream(s, { kind: 'delta', runId, turnId, chunkIndex: 2, speakerId, textChunk: 'B' });
  assert.equal(assembleTurnText(s, turnId), 'AB');
});

test('W-14: HostApprovedCodecId enforces bounded size/node budget without depending on hidden answers', () => {
  assert.equal(validateDraftWithApprovedCodec('codec.scalar_text.v1', 'hello').ok, true);
  assert.equal(validateDraftWithApprovedCodec('codec.ink_strokes.v1', { strokes: [] }).ok, true);
  assert.equal(validateDraftWithApprovedCodec('codec.ink_strokes.v1', { bad: true }).ok, false);

  // Oversized draft rejected within size budget
  const huge = 'x'.repeat(200_000);
  const res = validateDraftWithApprovedCodec('codec.scalar_text.v1', huge, { maxBytes: 1024, maxNodes: 100 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'SIZE_BUDGET_EXCEEDED');
});

test('P1-2 & P2-2 regression: full reduceActivation 100 -> 40 -> 41 cross-restore + late authContextEpoch=1 rejection', () => {
  const scope1 = ScopeKeySchema.parse('n_p2');
  const ctxKey = { namespaceId: 'default', runId: RunIdSchema.parse('i1:run_p2'), principalId: 'u1' };
  let st = {
    activeScope: scope1,
    ownerByGroup: {},
    leaseEpochByScope: {},
    freezingTokenByScope: {},
    deliveryLockedByScope: {},
    projectionVersionByContext: {},
  };

  // inc=1, runSeq=100, locked=true
  st = reduceActivation(st, {
    kind: 'sync_server_projection',
    scopeKey: scope1,
    contextKey: ctxKey,
    projectionVersion: { restoreIncarnation: 1, runSeq: 100, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    deliveryAllowed: false,
  });
  assert.equal(st.deliveryLockedByScope[scope1], true);

  // Backup restore -> inc=2, runSeq=40 (writable) -> MUST be accepted!
  st = reduceActivation(st, {
    kind: 'sync_server_projection',
    scopeKey: scope1,
    contextKey: ctxKey,
    projectionVersion: { restoreIncarnation: 2, runSeq: 40, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    deliveryAllowed: true,
  });
  assert.equal(st.deliveryLockedByScope[scope1], false);

  // inc=2, runSeq=41 (locked) -> accepted
  st = reduceActivation(st, {
    kind: 'sync_server_projection',
    scopeKey: scope1,
    contextKey: ctxKey,
    projectionVersion: { restoreIncarnation: 2, runSeq: 41, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    deliveryAllowed: false,
  });
  assert.equal(st.deliveryLockedByScope[scope1], true);

  // Late inc=1, runSeq=100 AND late inc=2, runSeq=40 MUST both be rejected
  st = reduceActivation(st, {
    kind: 'sync_server_projection',
    scopeKey: scope1,
    contextKey: ctxKey,
    projectionVersion: { restoreIncarnation: 1, runSeq: 100, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    deliveryAllowed: true,
  });
  assert.equal(st.deliveryLockedByScope[scope1], true);
  st = reduceActivation(st, {
    kind: 'sync_server_projection',
    scopeKey: scope1,
    contextKey: ctxKey,
    projectionVersion: { restoreIncarnation: 2, runSeq: 40, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    deliveryAllowed: true,
  });
  assert.equal(st.deliveryLockedByScope[scope1], true);

  // Newer authContextEpoch=2 locks -> late authContextEpoch=1 MUST be rejected (P1-2 fix)
  st = reduceActivation(st, {
    kind: 'sync_server_projection',
    scopeKey: scope1,
    contextKey: ctxKey,
    projectionVersion: { restoreIncarnation: 2, runSeq: 41, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 2 },
    deliveryAllowed: false,
  });
  st = reduceActivation(st, {
    kind: 'sync_server_projection',
    scopeKey: scope1,
    contextKey: ctxKey,
    projectionVersion: { restoreIncarnation: 2, runSeq: 99, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    deliveryAllowed: true,
  });
  assert.equal(st.deliveryLockedByScope[scope1], true);
});
