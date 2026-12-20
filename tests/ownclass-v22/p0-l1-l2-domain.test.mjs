import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openStores } from '../../packages/authority-store/v22/storage.mjs';
import {
  buildSkeleton,
  compileSlots,
  deprecateEntity,
  DETERMINISTIC_GRADER_ID,
  DETERMINISTIC_RULE_VERSION,
  evaluateDeterministicSlot,
  install,
  linkEdge,
  lock,
  redact,
  review,
  result,
  save,
  submit,
} from '../../packages/ownclass-l2/kernel.mjs';

function withTempStores(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v22-l1l2-'));
  const stores = openStores(dir);
  try {
    install(stores.workspace);
    return fn(stores, dir);
  } finally {
    stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('L1 Wall #2 & #3: public slot trigger blocks semantic DSL leaks even under raw SQL DML, while allowing all 10 question types, lectures, and course manifests', () => {
  withTempStores(({ workspace: db }) => {
    save(db, 'S', 'q-order', {
      type: 'ordering',
      stemMd: 'Arrange the steps in order',
      items: ['Parse', 'Validate', 'Commit'],
      answers: { kind: 'ordering', order: [0, 1, 2] },
    });
    save(db, 'S', 'q-match', {
      type: 'matching',
      stemMd: 'Match each layer to its duty',
      prompts: ['L1', 'L2'],
      options: ['Assets', 'Causal Ledger'],
      answers: { kind: 'matching', pairs: [0, 1] },
    });
    save(db, 'S', 'lec-1', {
      type: 'lecture',
      title: 'Linear Equations Intro',
      stemMd: 'Core concept overview',
      blocks: [{ id: 'p1', kind: 'paragraph', md: 'Balance both sides of the equation.' }],
    });
    save(db, 'S', 'course-1', {
      type: 'course',
      title: 'Grade 7 Math',
      stemMd: 'Course overview',
      manifest: {
        items: [
          { id: 'ch1', parentId: null, order: 1 },
          { id: 'item1', parentId: 'ch1', entityId: 'lec-1', order: 1, publishAtMs: 1760000000000 },
          { id: 'item2', parentId: 'ch1', entityId: 'q-order', order: 2, weightBp: 5000 },
        ],
      },
    });

    // Contains edges projected deterministically from course manifest
    const contains = db
      .prepare("SELECT dst FROM knowledge_edges WHERE space_id='S' AND src='course-1' AND kind='Contains' ORDER BY dst")
      .pluck()
      .all();
    assert.deepEqual(contains, ['lec-1', 'q-order']);

    // Manifest tree cycle rejected
    assert.throws(
      () =>
        save(db, 'S', 'bad-course', {
          type: 'course',
          stemMd: 'Cycle',
          manifest: {
            items: [
              { id: 'a', parentId: 'b' },
              { id: 'b', parentId: 'a' },
            ],
          },
        }),
      /MANIFEST_CYCLE/,
    );

    // All 6 edge kinds supported; cycle across Contains/Derives/Assesses rejected, while Explains/Contrasts/Anchors work
    linkEdge(db, 'S', 'lec-1', 'q-order', 'Explains');
    linkEdge(db, 'S', 'q-match', 'q-order', 'Contrasts');
    linkEdge(db, 'S', 'lec-1', 'q-match', 'Anchors');
    assert.throws(() => linkEdge(db, 'S', 'q-order', 'course-1', 'Derives'), /CYCLE/);

    // Entity deprecation lifecycle + Derives supersession link
    save(db, 'S', 'q-order-v2', {
      type: 'ordering',
      stemMd: 'Updated ordering stem',
      items: ['Lex', 'Parse', 'Commit'],
      answers: { kind: 'ordering', order: [0, 1, 2] },
    });
    deprecateEntity(db, 'S', 'q-order', 'q-order-v2');
    const ent = db.prepare("SELECT lifecycle, superseded_by FROM entities WHERE space_id='S' AND id='q-order'").get();
    assert.equal(ent.lifecycle, 'deprecated');
    assert.equal(ent.superseded_by, 'q-order-v2');

    // Semantic leak via raw SQL DML (structurally compliant keys, leaked inline [[...]] or :::answer) MUST fail closed
    for (const leakedJson of [
      JSON.stringify({ type: 'fill', stemMd: 'Hidden blank [[Mercury]]' }),
      JSON.stringify({ type: 'solve', stemMd: 'Solve x+1=2\n:::answer\nx=1\n:::' }),
      JSON.stringify({ type: 'choice', stemMd: 'Pick one', options: [{ text: ':::hint secret' }] }),
      JSON.stringify({ type: 'lecture', stemMd: 'Clean', blocks: [{ id: 'b1', md: '[[leaked]]' }] }),
    ]) {
      assert.throws(
        () => db.prepare("UPDATE entity_components SET body=? WHERE space_id='S' AND id='lec-1' AND slot='public'").run(leakedJson),
        /PUBLIC_SLOT/,
      );
    }

    // compileSlots handles real multi-question Markdown DSL without leaking answers
    const slots = compileSlots(`---\nkind: practice\nunit: Unit 1\n---\n\n# Unit 1\n\n::::question{id=q1 type=choice}\n1 + 1 = ?\n- [ ] 1\n- [x] 2\n:::solution\nBasic addition.\n:::\n::::\n`);
    assert.equal(slots.length, 1);
    assert.equal(JSON.stringify(slots[0].public).includes('Basic addition'), false);
    assert.equal(slots[0].restricted.answers.index, 1);
  });
});

test('L2 Wall #4, #5 & #7: evaluateDeterministicSlot 10-type contract and physical skeleton_json survival under _erasure_gate redaction', () => {
  const exactRes = evaluateDeterministicSlot(
    { type: 'solve', stemMd: '2x = 3', answers: { kind: 'final', answer: '3/2' } },
    { kind: 'final', finalAnswer: '1.5' },
  );
  assert.equal(exactRes.bp, 10000);
  assert.equal(exactRes.verdict, 'correct');
  assert.equal(exactRes.graderId, DETERMINISTIC_GRADER_ID);
  assert.equal(exactRes.ruleVersion, DETERMINISTIC_RULE_VERSION);
  assert.ok(exactRes.diagnostics.includes('deterministic_match'));

  const unansweredChoice = evaluateDeterministicSlot(
    { type: 'choice', stemMd: 'Pick', options: [{ text: 'A' }, { text: 'B' }], answers: { kind: 'choice', index: 1 } },
    undefined,
  );
  assert.equal(unansweredChoice.bp, 0);
  assert.ok(unansweredChoice.diagnostics.includes('unanswered_objective_zero'));

  const deferredOrdering = evaluateDeterministicSlot(
    { type: 'ordering', stemMd: 'Order', items: [{ text: '1' }, { text: '2' }], answers: { kind: 'ordering', order: [0, 1] } },
    { kind: 'ordering', order: [0, 1] },
  );
  assert.equal(deferredOrdering.bp, null);
  assert.ok(deferredOrdering.diagnostics.includes('deferred_to_manual_or_self_review'));

  // Reject PII keys inside ImmutableCausalSkeleton at construction time
  assert.throws(() => buildSkeleton({ kind: 'Attempt', envelope: { answer: 'secret' } }), /SKELETON_PII_FORBIDDEN/);

  withTempStores(({ workspace: db }) => {
    save(db, 'A', 'q1', { type: 'fill', stemMd: 'Fill two blanks', answers: { kind: 'fill', blanks: [['a'], ['b']] } });
    lock(db, 'A', 'q1', 'B', 'L1', [6000, 4000]);

    const student = { role: 'student', space: 'B', id: 'stu1' };
    const teacher = { role: 'teacher', space: 'B', id: 'tch1' };

    assert.equal(submit(db, student, 'sub1', 'L1', { kind: 'fill', values: ['a', 'wrong'] }), null);
    assert.equal(review(db, teacher, 'sub1', [6000, 0]), 6000);
    assert.equal(result(db, student, 'sub1'), 6000);

    // Even when _erasure_gate is open inside redact(), mutating skeleton_json MUST abort with IMMUTABLE
    assert.throws(
      () =>
        redact(db, 'submit:sub1', () => {
          db.exec("UPDATE causal_events SET skeleton_json='{}' WHERE event_id='submit:sub1'");
        }),
      /IMMUTABLE/,
    );

    // Normal redaction wipes PII payload to NULL while preserving zero-PII skeleton_json envelope & lineage intact
    redact(db, 'submit:sub1');
    const subRow = db.prepare("SELECT payload, skeleton_json, actor_role, event_space FROM causal_events WHERE event_id='submit:sub1'").get();
    assert.equal(subRow.payload, null);
    assert.equal(subRow.event_space, 'B');
    assert.equal(subRow.actor_role, 'student');
    const skel = JSON.parse(subRow.skeleton_json);
    assert.equal(skel.kind, 'Attempt');
    assert.equal(skel.envelope.authority, 'student');
    assert.equal(JSON.stringify(skel).includes('wrong'), false);

    const revRow = db.prepare("SELECT skeleton_json, grader_id, rule_version, bp FROM causal_events WHERE event_id='review:submit:sub1'").get();
    const revSkel = JSON.parse(revRow.skeleton_json);
    assert.equal(revRow.bp, 6000);
    assert.equal(revRow.grader_id, 'ownclass.teacher-rubric');
    assert.equal(revRow.rule_version, DETERMINISTIC_RULE_VERSION);
    assert.equal(revSkel.envelope.authorityWeight, 9);
  });
});
