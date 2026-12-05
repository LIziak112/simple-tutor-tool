import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AnnotationArtifactDriver,
  InkArtifactDriver,
  OwnClassKernelApp,
  OwnClassObjectiveGradingDriver,
  readableInkPngSize,
} from '../dist/index.js';
import { runArtifactDriverTck, runEvaluatorDriverTck } from '../../../tests/tck/driver-plugin-tck.test.mjs';

const SAMPLE_MD = `---
kind: practice
unit: u_slope
title: 一次函数练习
---

::::material{id=mat_slope title="一次函数背景"}
已知直线 $y = kx + b$ 过点 $(0, 0)$ 与 $(2, 1)$。
::::

::::question{id=q_solve type=solve difficulty=2}
::ref{material=mat_slope}
求斜率 $k$ 的值。

:::hint
用纵坐标差除以横坐标差。
:::

:::hint
$k = (1 - 0) / (2 - 0)$。
:::

:::answer
0.5
:::

:::solution
代入两点得 $k = 1/2 = 0.5$。
:::
::::

::::question{id=q_proof type=fill difficulty=2}
::ref{material=mat_slope}
填空写出斜率公式：[[(y2-y1)/(x2-x1)]]。

:::hint
先写出斜率公式。
:::

:::solution
完整推导见板书。
:::
::::
`;

function makeClock(iso = '2026-11-24T12:00:00.000Z') {
  let ms = Date.parse(iso);
  return { nowIso: () => new Date(ms).toISOString(), monotonicMs: () => ++ms };
}

test('1. Official TCK: InkArtifactDriver, AnnotationArtifactDriver & ObjectiveGradingDriver all pass kernel TCK', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-tck-'));
  const ink = new InkArtifactDriver(tmpDir);
  const ann = new AnnotationArtifactDriver();
  const grader = new OwnClassObjectiveGradingDriver();

  await runArtifactDriverTck(ink, {
    actor: { namespaceId: 't1', principalId: 's1', principalKind: 'human', auditPurpose: 'tck' },
    rawContent: {
      engine: 'atrament',
      logicalWidth: 1000,
      strokes: [{ id: 'stk_000001', tool: 'pen', color: '#111', weight: 2, points: [{ x: 10, y: 20, p: 0.5, t: 0 }] }],
      deleted: [{ id: 'stk_000002', tool: 'pen', color: '#111', weight: 2, points: [{ x: 5, y: 5, p: 0.5, t: 0 }], deletedAt: 1700000000000, deletedBy: 'eraser' }],
    },
  });

  await runArtifactDriverTck(ann, {
    actor: { namespaceId: 't1', principalId: 's1', principalKind: 'human', auditPurpose: 'tck' },
    rawContent: {
      anchorTargetId: 'mat_slope',
      marks: [{ id: 'm1', kind: 'highlight', range: [0, 8], note: '重点条件' }],
    },
  });

  await runEvaluatorDriverTck(grader, {
    schemaVersion: 1,
    jobId: 'j1',
    executionId: 'e1',
    runId: 'r1',
    nodeId: 'q_solve',
    attemptId: 'a1',
    triggerDeliveryId: 'd1',
    deliveryWatermarkRunSeq: 1,
    deliveryChainBySlot: { response: [{ entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '\\frac{1}{2}' } }] }] },
    restrictedAssetsBySlot: { response: { question: { id: 'q_solve', type: 'solve', difficulty: 2, knowledge: [], stemMd: 'k?', answers: { kind: 'final', answer: '0.5' }, hints: [], sourceMd: '' } } },
    restrictedAssetsByMaterial: {},
    ruleVersion: '1.0.0',
  });

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('2. Same Markdown DSL document runs across 4 SpecPresets with zero backend code changes & strict blind non-interference', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-presets-'));
  const app = new OwnClassKernelApp({
    databasePath: path.join(tmpDir, 'oc.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    clock: makeClock(),
  });

  const teacher = { namespaceId: 'teacher_1', principalId: 'teacher_1', principalKind: 'human', learnerId: 'stu_1', auditPurpose: 'pub', hostMeta: { role: 'teacher' } };
  const student = { namespaceId: 'teacher_1', principalId: 'stu_1', principalKind: 'human', learnerId: 'stu_1', auditPurpose: 'do', hostMeta: { role: 'student' } };

  for (const presetId of ['instant_practice', 'timed_exam', 'lesson_live_step', 'wrong_book_drill']) {
    const pub = await app.compileAndPublish(teacher, {
      documentKind: 'ownclass.md-dsl',
      specId: `spec_${presetId}`,
      specVersion: '1.0.0',
      presetId,
      ...(presetId === 'timed_exam' ? { presetOptions: { dueAt: '2026-11-24T13:00:00.000Z', gracePeriodSeconds: 120 } } : {}),
      source: SAMPLE_MD,
    });
    assert.equal(pub.ok, true, `Preset ${presetId} must compile & publish cleanly`);
    assert.equal(pub.value.itemCount, 3);
  }

  const examRun = (await app.kernel.startRun({
    actor: teacher,
    operationId: 'st-exam',
    spec: { kind: 'registered', specId: 'spec_timed_exam', specVersion: '1.0.0' },
  })).value.run.runId;

  const examCommand = {
    kind: 'submit_delivery',
    operationId: 'sub-exam-1',
    runId: examRun,
    nodeId: 'q_solve',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '\\frac{1}{2}' } }],
  };
  const evaluator = app.evaluatorDrivers.get('ownclass.objective-grading@1.0.0');
  assert.ok(evaluator);
  const evaluate = evaluator.evaluate;
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  evaluator.evaluate = async () => {
    entered.resolve();
    await resume.promise;
    throw new Error('EVALUATOR_FAILED');
  };
  const failing = app.submitAndAutoGrade(student, examCommand);
  await Promise.race([entered.promise, failing.then(() => assert.fail('Expected evaluator to start'))]);
  let readFinished = false;
  const reader = app.kernel.engine.getView(student, examRun).then(result => {
    readFinished = true;
    return result;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(readFinished, false);
  assert.equal(app.kernel.engine.readOutboxSlice().length, 0);
  resume.resolve();
  await assert.rejects(failing, /EVALUATOR_FAILED/);
  assert.equal((await reader).value.projectionVersion.runSeq, 0);
  assert.equal(app.kernel.store.db.prepare('SELECT COUNT(*) FROM facts').pluck().get(), 0);
  assert.equal(app.kernel.subsystems.exportPersistenceSnapshot().jobs.length, 0);
  evaluator.evaluate = evaluate;
  const examSub = await app.submitAndAutoGrade(student, examCommand);
  assert.equal(examSub.ok, true);
  assert.equal(examSub.value.view.summary, undefined, 'Blind timed_exam must hide summary before release');
  assert.equal(examSub.value.view.nodes['q_solve'].feedback, undefined, 'Blind timed_exam must hide feedback before release');

  const lessonRun = (await app.kernel.startRun({
    actor: teacher,
    operationId: 'st-lesson',
    spec: { kind: 'registered', specId: 'spec_lesson_live_step', specVersion: '1.0.0' },
  })).value.run.runId;

  const wrongSub = await app.submitAndAutoGrade(student, {
    kind: 'submit_delivery',
    operationId: 'sub-lesson-wrong',
    runId: lessonRun,
    nodeId: 'q_solve',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '2' } }],
  });
  assert.equal(wrongSub.ok, true);
  assert.equal(wrongSub.value.view.nodes['q_solve'].feedback.verdictFields.outcome, 'incorrect');
  assert.equal(wrongSub.value.view.nodes['q_solve'].feedback.assets?.['answer'], undefined);

  await app.kernel.executeCommand(student, {
    kind: 'record_observation',
    operationId: 'obs-hint-1',
    runId: lessonRun,
    nodeId: 'q_solve',
    observationType: 'hint',
    meta: {},
  });
  const lessonView = (await app.kernel.engine.getView(student, lessonRun)).value;
  assert.deepEqual(lessonView.nodes['q_solve'].feedback.assets, { hint_1: '用纵坐标差除以横坐标差。' });

  const pracRun = (await app.kernel.startRun({
    actor: teacher,
    operationId: 'st-prac',
    spec: { kind: 'registered', specId: 'spec_instant_practice', specVersion: '1.0.0' },
  })).value.run.runId;
  const pracSub = await app.submitAndAutoGrade(student, {
    kind: 'submit_delivery',
    operationId: 'sub-prac-1',
    runId: pracRun,
    nodeId: 'q_solve',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '\\frac{1}{2}' } }],
  });
  assert.equal(pracSub.ok, true);
  assert.equal(pracSub.value.view.summary.numerator, 1);
  assert.deepEqual(pracSub.value.view.nodes['q_solve'].feedback.assets.answer, { kind: 'final', answer: '0.5' });

  app.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('3. Real HTTP API + Real SQLite Persistence + InkDoc Gzip Blob + Cold Restart + Dynamic New Document Kind', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-http-'));
  const dbPath = path.join(tmpDir, 'ownclass.db');
  const blobDir = path.join(tmpDir, 'blobs');

  const flashcardCompiler = {
    documentKind: 'ownclass.flashcard-deck',
    version: '1.0.0',
    compile(input) {
      const cards = input.source.cards;
      const items = cards.map((c) => ({
        schemaVersion: 1,
        namespaceId: input.namespaceId,
        itemId: c.id,
        version: input.specVersion,
        kind: 'ownclass.flashcard',
        visibility: 'public',
        ownerPrincipalId: input.ownerPrincipalId,
        publicPayload: { front: c.front },
        restrictedAssetKeys: ['answer'],
        restrictedAssets: { answer: c.back, question: { id: c.id, type: 'solve', difficulty: 1, knowledge: [], stemMd: c.front, answers: { kind: 'final', answer: c.back }, hints: [], sourceMd: '' } },
        createdAt: input.nowIso,
      }));
      const nodes = cards.map((c) => ({
        nodeId: c.id,
        materialRefs: [],
        slots: [{ slotId: 'response', itemRef: { itemId: c.id, version: input.specVersion }, acceptKinds: ['scalar'], evaluatorDriverId: 'ownclass.objective-grading', evidenceTier: 'primary', objectiveIds: [`card.${c.id}`] }],
        submissionMode: 'atomic_all_slots',
        dependsOn: [],
        completionRole: 'required',
      }));
      return {
        ok: true,
        value: {
          items,
          spec: {
            schemaVersion: 1,
            namespaceId: input.namespaceId,
            specId: input.specId,
            version: input.specVersion,
            ephemeral: false,
            nodes,
            defaultPolicies: input.preset.buildPolicies(input.presetOptions),
            lockedPolicyKeys: input.preset.lockedPolicyKeys,
            startRunOverridableKeys: input.preset.startRunOverridableKeys,
            maxDisclosableAssetKeys: input.preset.maxDisclosableAssetKeys,
          },
        },
      };
    },
  };

  let runId;
  let preRestartView;
  let frozenInkRef;

  {
    const app1 = new OwnClassKernelApp({ databasePath: dbPath, blobDir, clock: makeClock(), extraCompilers: [flashcardCompiler], allowInsecureDevHeaderAuth: true });
    const server = app1.createHttpServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    const post = async (p, headers, body) =>
      (await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })).json();
    const get = async (p, headers) =>
      (await fetch(`${base}${p}`, { headers })).json();

    const tHdr = { 'x-namespace-id': 't1', 'x-principal-id': 't1', 'x-learner-id': 's1', 'x-role': 'teacher' };
    const sHdr = { 'x-namespace-id': 't1', 'x-principal-id': 's1', 'x-learner-id': 's1', 'x-role': 'student' };

    assert.equal((await post('/api/kernel/documents/publish', tHdr, {
      documentKind: 'ownclass.md-dsl',
      specId: 'hw_1',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: SAMPLE_MD,
    })).ok, true);

    const runRes = await post('/api/kernel/runs', tHdr, {
      operationId: 'op-run-1',
      spec: { kind: 'registered', specId: 'hw_1', specVersion: '1.0.0' },
    });
    assert.equal(runRes.ok, true);
    runId = runRes.value.run.runId;

    const artRes = await post('/api/kernel/artifacts/freeze', sHdr, {
      driverKey: 'ownclass.ink@1.0.0',
      rawContent: {
        engine: 'atrament',
        logicalWidth: 1000,
        strokes: [{ id: 'stk_000010', tool: 'pen', color: '#000', weight: 3, points: [{ x: 100, y: 200, p: 0.6, t: 0 }] }],
        deleted: [],
      },
    });
    assert.equal(artRes.ok, true);
    frozenInkRef = artRes.value;

    const subInk = await post(`/api/kernel/runs/${runId}/commands`, sHdr, {
      kind: 'submit_delivery',
      operationId: 'op-ink-1',
      runId,
      nodeId: 'q_solve',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'artifact_ref', ref: frozenInkRef } }],
    });
    assert.equal(subInk.ok, true);

    const markRes = await post(`/api/kernel/runs/${runId}/commands`, tHdr, {
      kind: 'record_verdict',
      action: 'assert',
      operationId: 'op-mark-1',
      runId,
      target: { scope: 'slot', deliveryId: subInk.value.fact.factId, slotId: 'response', unitId: 'teacher_rubric' },
      lane: 'manual',
      expectedRevision: 'append_only',
      outcome: 'correct',
      score: 1,
    });
    assert.equal(markRes.ok, true);

    assert.equal((await post('/api/kernel/documents/publish', tHdr, {
      documentKind: 'ownclass.flashcard-deck',
      specId: 'deck_1',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: { cards: [{ id: 'c1', front: '1/4 as decimal?', back: '0.25' }] },
    })).ok, true);
    const deckRunId = (await post('/api/kernel/runs', tHdr, {
      operationId: 'op-deck-run',
      spec: { kind: 'registered', specId: 'deck_1', specVersion: '1.0.0' },
    })).value.run.runId;
    const deckSub = await post(`/api/kernel/runs/${deckRunId}/commands`, sHdr, {
      kind: 'submit_delivery',
      operationId: 'op-deck-sub',
      runId: deckRunId,
      nodeId: 'c1',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '1/4' } }],
    });
    assert.equal(deckSub.ok, true);
    assert.equal(deckSub.value.view.runCompleted, true);

    preRestartView = (await get(`/api/kernel/runs/${runId}/view`, sHdr)).value;
    assert.equal(preRestartView.summary.numerator, 1);

    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      app1.close();
    }
  }

  {
    const app2 = new OwnClassKernelApp({ databasePath: dbPath, blobDir, clock: makeClock('2026-11-24T12:30:00.000Z') });
    const student = { namespaceId: 't1', principalId: 's1', principalKind: 'human', learnerId: 's1', auditPurpose: 'read', hostMeta: { role: 'student' } };
    const postRestartView = (await app2.kernel.engine.getView(student, runId)).value;
    assert.deepEqual(postRestartView, preRestartView);

    const renderedInk = await app2.artifactDrivers.get('ownclass.ink@1.0.0').renderReadOnly(frozenInkRef);
    assert.equal(renderedInk.ok, true);
    assert.equal(renderedInk.value.representation.strokeCount, 1);
    assert.equal(renderedInk.value.representation.hasPng, true);
    assert.deepEqual(renderedInk.value.representation.pngSize, { width: 1000, height: 400 });
    app2.close();
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('4. InkArtifactDriver deterministically rasterizes atrament strokes to PNG, filters deleted strokes, and clamps bounds', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-raster-'));
  try {
    const actor = { namespaceId: 'ns_raster', principalId: 's1', principalKind: 'human', auditPurpose: 't4-u1' };
    const driver = new InkArtifactDriver(tmpDir);

    const keptStroke = {
      id: 'stk_keep',
      tool: 'pen',
      color: '#1c1b1a',
      weight: 4,
      points: [{ x: 200, y: 180, p: 0.6, t: 0 }, { x: 280, y: 220, p: 0.6, t: 16 }],
    };
    const erasedStroke = {
      id: 'stk_erased',
      tool: 'pen',
      color: '#1c1b1a',
      weight: 6,
      points: [{ x: 40, y: 40, p: 0.8, t: 0 }, { x: 100, y: 80, p: 0.8, t: 16 }],
    };

    const cleanRes = await driver.freezeAndVerify({
      actor,
      rawContent: {
        engine: 'atrament',
        logicalWidth: 1000,
        strokes: [keptStroke],
        deleted: [{ ...erasedStroke, deletedAt: 1700000000000, deletedBy: 'eraser' }],
      },
    });
    assert.equal(cleanRes.ok, true);
    const cleanRepeat = await driver.freezeAndVerify({
      actor,
      rawContent: {
        engine: 'atrament',
        logicalWidth: 1000,
        strokes: [keptStroke],
        deleted: [{ ...erasedStroke, deletedAt: 1700000000000, deletedBy: 'eraser' }],
      },
    });
    assert.equal(cleanRepeat.ok, true);
    assert.equal(cleanRepeat.value.contentHash, cleanRes.value.contentHash, 'Rasterization must be deterministic');

    const cleanRead = await driver.renderReadOnly(cleanRes.value);
    assert.equal(cleanRead.ok, true);
    assert.equal(cleanRead.value.representation.hasPng, true);
    assert.deepEqual(cleanRead.value.representation.pngSize, { width: 1000, height: 400 });
    const snapshotBytes = driver.readSnapshot(cleanRes.value, cleanRead.value.representation.pngSha256);
    assert.ok(snapshotBytes);
    assert.deepEqual(readableInkPngSize(snapshotBytes), { width: 1000, height: 400 });

    // Deleted stroke filtering: tombstone ID duplicate in strokes AND inline deleted:true must NOT draw ghost ink
    const dupTombstoneRes = await driver.freezeAndVerify({
      actor,
      rawContent: {
        engine: 'atrament',
        logicalWidth: 1000,
        strokes: [keptStroke, erasedStroke],
        deleted: [{ ...erasedStroke, deletedAt: 1700000000000, deletedBy: 'eraser' }],
      },
    });
    assert.equal(dupTombstoneRes.ok, true);
    const dupRead = await driver.renderReadOnly(dupTombstoneRes.value);
    assert.equal(dupRead.ok, true);
    assert.equal(dupRead.value.representation.pngSha256, cleanRead.value.representation.pngSha256, 'Tombstone stroke in strokes[] must be filtered before rasterizing');

    const inlineDeletedRes = await driver.freezeAndVerify({
      actor,
      rawContent: {
        engine: 'atrament',
        logicalWidth: 1000,
        strokes: [keptStroke, { ...erasedStroke, deleted: true }],
        deleted: [],
      },
    });
    assert.equal(inlineDeletedRes.ok, true);
    const inlineDeletedRead = await driver.renderReadOnly(inlineDeletedRes.value);
    assert.equal(inlineDeletedRead.ok, true);
    assert.equal(inlineDeletedRead.value.representation.pngSha256, cleanRead.value.representation.pngSha256, 'Inline deleted:true stroke must be filtered before rasterizing');

    // Empty canvas & out-of-bounds clamping
    const emptyRes = await driver.freezeAndVerify({
      actor,
      rawContent: { engine: 'atrament', logicalWidth: 1000, strokes: [], deleted: [] },
    });
    assert.equal(emptyRes.ok, true);
    const emptyRead = await driver.renderReadOnly(emptyRes.value);
    assert.equal(emptyRead.ok, true);
    assert.equal(emptyRead.value.representation.hasPng, true);
    assert.deepEqual(emptyRead.value.representation.pngSize, { width: 1000, height: 400 });

    const oobRes = await driver.freezeAndVerify({
      actor,
      rawContent: {
        engine: 'atrament',
        logicalWidth: 1000,
        strokes: [{
          id: 'stk_oob',
          tool: 'highlighter',
          color: 'rgba(255, 220, 80, 0.9)',
          weight: 18,
          points: [{ x: -200, y: -100, p: 0.5, t: 0 }, { x: 1500, y: 4800, p: 0.5, t: 32 }],
        }],
      },
    });
    assert.equal(oobRes.ok, true);
    const oobRead = await driver.renderReadOnly(oobRes.value);
    assert.equal(oobRead.ok, true);
    assert.equal(oobRead.value.representation.hasPng, true);
    assert.deepEqual(oobRead.value.representation.pngSize, { width: 1000, height: 3000 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
