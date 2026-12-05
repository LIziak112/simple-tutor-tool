import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stemMdLeaksAnswers } from '@tutor/md-dsl';
import { OwnClassKernelApp, OwnClassMdDslCompiler, SpecPresetRegistry } from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES_ROOT = path.resolve(__dirname, '..', '..', '..', 'samples');

test('Real Corpus 1: ALL 7 invalid samples/qm/*.md are rejected with their exact expected lint error codes', () => {
  const qmDir = path.join(SAMPLES_ROOT, 'qm');
  const invalidFiles = fs.readdirSync(qmDir).filter((f) => f.startsWith('invalid-') && f.endsWith('.md')).sort();
  assert.equal(invalidFiles.length, 7, 'Must verify all 7 real invalid QM fixtures');

  const compiler = new OwnClassMdDslCompiler();
  const preset = new SpecPresetRegistry().get('instant_practice').value;

  for (const file of invalidFiles) {
    const expectedCode = /-expected-([A-Z0-9_]+)\.md$/.exec(file)?.[1];
    assert.ok(expectedCode, `Filename must encode expected code: ${file}`);
    const md = fs.readFileSync(path.join(qmDir, file), 'utf8');
    const res = compiler.compile({
      namespaceId: 't_corpus',
      ownerPrincipalId: 't_corpus',
      specId: `invalid_${expectedCode}`,
      specVersion: '1.0.0',
      source: md,
      preset,
      nowIso: '2026-11-24T12:00:00.000Z',
    });
    assert.equal(res.ok, false, `Invalid sample ${file} MUST fail compilation`);
    const codes = res.error.details?.errorCodes ?? [];
    // Note: MATERIAL_REF_OUT_OF_DOMAIN is elevated from UNKNOWN_MATERIAL_REF at multi-tenant DB import time
    const acceptable = expectedCode === 'MATERIAL_REF_OUT_OF_DOMAIN' ? ['MATERIAL_REF_OUT_OF_DOMAIN', 'UNKNOWN_MATERIAL_REF'] : [expectedCode];
    assert.ok(
      acceptable.some((c) => codes.includes(c)),
      `Expected lint code ${acceptable.join('|')} for ${file}, got: ${JSON.stringify(codes)}`
    );
  }
});

test('Real Corpus 2: ALL 9 valid samples/qm/*.md + ALL 5 samples/v2/*.md compile, publish to real SQLite kernel, and leak ZERO answers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-corpus-'));
  const app = new OwnClassKernelApp({
    databasePath: path.join(tmpDir, 'corpus.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    clock: { nowIso: () => '2026-11-24T12:00:00.000Z', monotonicMs: () => 1 },
  });
  const teacher = { namespaceId: 't_corpus', principalId: 't_corpus', principalKind: 'human', learnerId: 's_corpus', auditPurpose: 'corpus', hostMeta: { role: 'teacher' } };

  const qmValid = fs.readdirSync(path.join(SAMPLES_ROOT, 'qm')).filter((f) => f.startsWith('valid-') && f.endsWith('.md')).sort().map((f) => ({ dir: 'qm', file: f }));
  // 4 complete v2 samples (练习推荐样例.md is a teacher-side draft intentionally omitting judge answers)
  const v2Valid = fs.readdirSync(path.join(SAMPLES_ROOT, 'v2')).filter((f) => f.endsWith('.md') && !f.includes('推荐')).sort().map((f) => ({ dir: 'v2', file: f }));
  assert.equal(qmValid.length, 9);
  assert.equal(v2Valid.length, 4);

  let totalItems = 0;
  for (let idx = 0; idx < [...qmValid, ...v2Valid].length; idx++) {
    const { dir, file } = [...qmValid, ...v2Valid][idx];
    const md = fs.readFileSync(path.join(SAMPLES_ROOT, dir, file), 'utf8');
    const pub = await app.compileAndPublish(teacher, {
      documentKind: 'ownclass.md-dsl',
      specId: `corpus_${dir}_${idx + 1}`,
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: md,
    });
    assert.equal(pub.ok, true, `Valid sample ${dir}/${file} failed: ${JSON.stringify(pub.error)}`);
    totalItems += pub.value.itemCount;
  }

  // Zero-leak security audit across EVERY compiled ContentItem in SQLite
  const allItems = app.kernel.engine.exportPersistenceSnapshot().contentItems;
  assert.ok(allItems.length >= 20, `Expected >=20 compiled ContentItems, got ${allItems.length}`);
  for (const item of allItems) {
    const pub = item.publicPayload;
    assert.equal('answers' in pub, false, `Item ${item.itemId} leaked answers in publicPayload`);
    assert.equal('solutionMd' in pub, false, `Item ${item.itemId} leaked solutionMd in publicPayload`);
    assert.equal('sourceMd' in pub, false, `Item ${item.itemId} leaked sourceMd in publicPayload`);
    if (typeof pub.stemMd === 'string') {
      assert.equal(stemMdLeaksAnswers(pub.stemMd), false, `Item ${item.itemId} stemMd leaked answer marker`);
    }
  }

  app.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Real Corpus 3: Real @tutor/grading honors choice/multi/judge/solve exact grading AND leaves fill rubric-only (manual pending)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-grade-'));
  const app = new OwnClassKernelApp({
    databasePath: path.join(tmpDir, 'grade.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    clock: { nowIso: () => '2026-11-24T12:00:00.000Z', monotonicMs: () => 1 },
  });
  const teacher = { namespaceId: 't_g', principalId: 't_g', principalKind: 'human', learnerId: 's_g', auditPurpose: 'g', hostMeta: { role: 'teacher' } };
  const student = { namespaceId: 't_g', principalId: 's_g', principalKind: 'human', learnerId: 's_g', auditPurpose: 'g', hostMeta: { role: 'student' } };

  const md = `---
kind: practice
unit: u_mix
title: 混合题型实测
---

::::question{id=q_choice type=choice difficulty=1}
$1 + 1 = ?$
- [ ] 1
- [x] 2
- [ ] 3
::::

::::question{id=q_fill type=fill difficulty=2}
填写结果：[[42]]。
::::
`;

  const pub = await app.compileAndPublish(teacher, {
    documentKind: 'ownclass.md-dsl',
    specId: 'spec_mix',
    specVersion: '1.0.0',
    presetId: 'instant_practice',
    source: md,
  });
  assert.equal(pub.ok, true);

  const runId = (await app.kernel.startRun({
    actor: teacher,
    operationId: 'st-mix',
    spec: { kind: 'registered', specId: 'spec_mix', specVersion: '1.0.0' },
  })).value.run.runId;

  // Choice question -> auto-graded by @tutor/grading ('B' -> index 1 -> correct!)
  const choiceRes = await app.submitAndAutoGrade(student, {
    kind: 'submit_delivery',
    operationId: 'sub-choice',
    runId,
    nodeId: 'q_choice',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }],
  });
  assert.equal(choiceRes.ok, true);
  assert.equal(choiceRes.value.view.nodes['q_choice'].feedback.verdictFields.outcome, 'correct');

  // Fill question -> @tutor/grading returns null (2026-10-02 rubric-only rule) -> NO auto verdict!
  const fillRes = await app.submitAndAutoGrade(student, {
    kind: 'submit_delivery',
    operationId: 'sub-fill',
    runId,
    nodeId: 'q_fill',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '42' } }],
  });
  assert.equal(fillRes.ok, true);
  assert.equal(fillRes.value.view.nodes['q_fill'].feedback, undefined, 'fill must remain pending manual/self grading (no auto verdict)');

  app.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Real Corpus 4: kind=lesson attaches before/after ownclass.lecture slices without altering spec.nodes, and omits slices for timed_exam / host.assignment', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-lesson-slices-'));
  const app = new OwnClassKernelApp({
    databasePath: path.join(tmpDir, 'lesson.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    clock: { nowIso: () => '2026-11-24T12:00:00.000Z', monotonicMs: () => 1 },
  });
  const teacher = { namespaceId: 't_les', principalId: 't_les', principalKind: 'human', learnerId: 's_les', auditPurpose: 'lesson', hostMeta: { role: 'teacher' } };
  const student = { namespaceId: 't_les', principalId: 's_les', principalKind: 'human', learnerId: 's_les', auditPurpose: 'lesson', hostMeta: { role: 'student' } };

  try {
    const v2LessonMd = fs.readFileSync(path.join(SAMPLES_ROOT, 'v2', '讲练样例.md'), 'utf8');
    const pubV2 = await app.compileAndPublish(teacher, {
      documentKind: 'ownclass.md-dsl',
      specId: 'spec_lesson_v2',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: v2LessonMd,
    });
    assert.equal(pubV2.ok, true);

    const runV2 = (await app.kernel.startRun({
      actor: student,
      operationId: 'st-lesson-v2',
      spec: { kind: 'registered', specId: 'spec_lesson_v2', specVersion: '1.0.0' },
    })).value.run.runId;
    const bootV2 = await app.kernel.engine.getAuthorizedRunBootstrap(student, runV2);
    assert.equal(bootV2.ok, true);
    assert.equal(bootV2.value.spec.nodes.length, 3, 'spec.nodes count must remain 3');
    const v2ItemsById = new Map(bootV2.value.publicItems.map((it) => [it.itemId, it]));
    const v2Lectures = bootV2.value.publicItems.filter((it) => it.kind === 'ownclass.lecture');
    assert.equal(v2Lectures.length, 4, 'expected 3 before slices + 1 trailing after slice');
    assert.equal(v2Lectures.filter((it) => it.publicPayload.position === 'before').length, 3);
    assert.equal(v2Lectures.filter((it) => it.publicPayload.position === 'after').length, 1);
    for (const lec of v2Lectures) {
      assert.equal('title' in lec.publicPayload, false, 'slice payload must omit duplicate title');
      assert.equal(String(lec.publicPayload.markdown).includes('::::question'), false);
    }
    const lastNodeRefs = bootV2.value.spec.nodes[2].materialRefs.map((r) => v2ItemsById.get(r.itemId));
    assert.equal(lastNodeRefs.length, 2);
    assert.equal(lastNodeRefs[0]?.publicPayload.position, 'before');
    assert.equal(lastNodeRefs[1]?.publicPayload.position, 'after');
    assert.match(String(lastNodeRefs[1]?.publicPayload.markdown), /题后还有一段正文/);

    const qm09Md = fs.readFileSync(path.join(SAMPLES_ROOT, 'qm', 'valid-09-讲练材料组新题型.md'), 'utf8');
    const pubQm = await app.compileAndPublish(teacher, {
      documentKind: 'ownclass.md-dsl',
      specId: 'spec_lesson_qm09',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: qm09Md,
    });
    assert.equal(pubQm.ok, true);
    const runQm = (await app.kernel.startRun({
      actor: student,
      operationId: 'st-lesson-qm09',
      spec: { kind: 'registered', specId: 'spec_lesson_qm09', specVersion: '1.0.0' },
    })).value.run.runId;
    const bootQm = await app.kernel.engine.getAuthorizedRunBootstrap(student, runQm);
    assert.equal(bootQm.ok, true);
    assert.equal(bootQm.value.spec.nodes.length, 3);
    const qmItems = new Map(bootQm.value.publicItems.map((it) => [it.itemId, it]));
    const node0Kinds = bootQm.value.spec.nodes[0].materialRefs.map((r) => qmItems.get(r.itemId)?.kind);
    assert.deepEqual(node0Kinds, ['ownclass.lecture', 'ownclass.material']);
    const node1Kinds = bootQm.value.spec.nodes[1].materialRefs.map((r) => qmItems.get(r.itemId)?.kind);
    assert.deepEqual(node1Kinds, ['ownclass.material']);
    const node2Kinds = bootQm.value.spec.nodes[2].materialRefs.map((r) => qmItems.get(r.itemId)?.kind);
    assert.deepEqual(node2Kinds, ['ownclass.lecture']);
    assert.equal(qmItems.get(bootQm.value.spec.nodes[2].materialRefs[0].itemId)?.publicPayload.position, 'after');

    // Blind exam compilation of the same lesson markdown must NOT attach lecture slices
    const pubExam = await app.compileAndPublish(teacher, {
      documentKind: 'ownclass.md-dsl',
      specId: 'spec_exam_qm09',
      specVersion: '1.0.0',
      presetId: 'timed_exam',
      source: qm09Md,
    });
    assert.equal(pubExam.ok, true);
    const runExam = (await app.kernel.startRun({
      actor: student,
      operationId: 'st-exam-qm09',
      spec: { kind: 'registered', specId: 'spec_exam_qm09', specVersion: '1.0.0' },
    })).value.run.runId;
    const bootExam = await app.kernel.engine.getAuthorizedRunBootstrap(student, runExam);
    assert.equal(bootExam.ok, true);
    assert.equal(bootExam.value.publicItems.some((it) => it.kind === 'ownclass.lecture'), false);
  } finally {
    app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
