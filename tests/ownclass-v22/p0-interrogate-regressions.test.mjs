import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { replay } from '../../apps/server/v22/replay.mjs';
import {
  computeLegacyOwnerKeyHash,
  cutoverLegacyAuthority,
  openStores,
} from '../../packages/authority-store/v22/storage.mjs';
import { append, install, lock, save, submit } from '../../packages/ownclass-l2/kernel.mjs';
import { connect } from '../../packages/ownclass-l3/flow.mjs';
import { attachProjections } from '../../packages/ownclass-l4/projections.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('Interrogate Track A #1 & #2: replay(space) purges orphaned artifacts_principal + submission_owner + payloads, and resolveSubjectAliases spans tombstone_key_index -> alias_history multi-hop', () => {
  // #1: replay(space)
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-int-a1-'));
  try {
    const stores = openStores(dir1);
    const db = stores.workspace;
    install(db);
    connect(db);
    db.exec(`
      CREATE TABLE principals(id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE memberships(space TEXT, id TEXT, PRIMARY KEY(space, id)) STRICT;
      CREATE TABLE principal_credentials(principal_id TEXT, space_id TEXT, PRIMARY KEY(principal_id, space_id)) STRICT;
    `);
    save(db, 'sp1', 'q1', { type: 'fill', stemMd: '2+2=?', blankCount: 1, answers: { kind: 'fill', blanks: [['4']] } });
    lock(db, 'sp1', 'q1', 'sp1', 'lk-sp1', [10000], stores);
    submit(db, { role: 'student', space: 'sp1', id: 'stu1' }, 'sub1', 'lk-sp1', { kind: 'fill', values: ['4'] });
    db.prepare("INSERT INTO principals(id) VALUES('stu1')").run();
    db.prepare("INSERT INTO memberships(space,id) VALUES('sp1','stu1')").run();
    db.prepare("INSERT INTO principal_credentials(principal_id,space_id) VALUES('stu1','sp1')").run();
    stores.put('stu1', 'handwriting1', Buffer.from('PRIVATE_INK_DATA'));
    stores.store.append({ namespaceId: 'sp1', eraseOpId: 'op-space-1', scope: { kind: 'space', spaceId: 'sp1' } });
    replay(stores);

    assert.equal(db.prepare("SELECT count(*) AS c FROM principals WHERE id='stu1'").get().c, 0);
    assert.equal(fs.existsSync(path.join(dir1, 'artifacts_principal', 'stu1', 'handwriting1')), false);
    assert.equal(db.prepare("SELECT count(*) AS c FROM submission_owner WHERE principal='stu1'").get().c, 0);
    assert.equal(db.prepare("SELECT payload FROM causal_events WHERE event_id='submit:sub1'").get().payload, null);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    stores.close();
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  // #2: tombstone_key_index -> alias_history multi-hop
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-int-a2-'));
  try {
    const stores = openStores(dir2);
    const db = stores.workspace;
    install(db);
    connect(db);
    db.exec(`
      CREATE TABLE principals(id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE memberships(space TEXT, id TEXT, PRIMARY KEY(space, id)) STRICT;
    `);
    save(db, 'ns1', 'q1', { type: 'fill', stemMd: '2+2=?', blankCount: 1, answers: { kind: 'fill', blanks: [['4']] } });
    lock(db, 'ns1', 'q1', 'ns1', 'lk-ns1', [10000], stores);
    submit(db, { role: 'student', space: 'ns1', id: 'current_id' }, 'sub-cur', 'lk-ns1', { kind: 'fill', values: ['4'] });
    db.prepare("INSERT INTO principals(id) VALUES('current_id')").run();
    db.prepare("INSERT INTO memberships(space,id) VALUES('ns1','current_id')").run();

    stores.store.bindTombstoneKey('ns1', 'ns1', 'legacy_id', 'mid_id');
    stores.store.bindAlias('ns1', 'mid_id', 'current_id');
    stores.store.append({
      namespaceId: 'ns1',
      eraseOpId: 'op-hop-1',
      scope: { kind: 'subject', learnerOpaqueId: 'legacy_id', erasedThroughSeq: 999 },
    });
    replay(stores);

    assert.equal(db.prepare("SELECT payload FROM causal_events WHERE event_id='submit:sub-cur'").get().payload, null);
    assert.equal(db.prepare("SELECT count(*) AS c FROM submission_owner WHERE event_id='submit:sub-cur'").get().c, 0);
    assert.equal(db.prepare("SELECT count(*) AS c FROM principals WHERE id='current_id'").get().c, 0);
    stores.close();
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('Interrogate Track A #3, #4, #5, #7, #8, #9: SQLite public_shape whitespace/nested leaks, immutable snapshot_locks, strict zero-PII skeleton, sqlite_sequence watermark, private media ref, and NUL collision', () => {
  assert.throws(() => computeLegacyOwnerKeyHash('a\0b', 'c'), { code: 'INVALID_SCOPE' });
  assert.throws(() => computeLegacyOwnerKeyHash('a', 'b\0c'), { code: 'INVALID_SCOPE' });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-int-a3-'));
  try {
    // #7: cutoverLegacyAuthority preserves sqlite_sequence high-water mark even when max rows were deleted
    const authPath = path.join(dir, 'authority.db');
    const leg = new DatabaseSync(authPath);
    leg.exec(`
      CREATE TABLE erasure_ledger (
        erasure_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        erase_op_id TEXT UNIQUE NOT NULL,
        namespace_id TEXT NOT NULL,
        scope_kind TEXT NOT NULL CHECK (scope_kind IN ('run', 'subject')),
        run_id TEXT,
        learner_opaque_id TEXT,
        erased_through_seq INTEGER,
        required_participants_json TEXT NOT NULL,
        accepted_at_ms INTEGER NOT NULL
      );
      INSERT INTO erasure_ledger(erasure_seq, erase_op_id, namespace_id, scope_kind, run_id, required_participants_json, accepted_at_ms)
        VALUES (2, 'op2', 's1', 'run', 'r2', '[]', 1), (10, 'op10', 's1', 'run', 'r10', '[]', 2);
      DELETE FROM erasure_ledger WHERE erasure_seq = 10;
    `);
    leg.close();

    cutoverLegacyAuthority(authPath);
    const stores = openStores(dir);
    const db = stores.workspace;
    install(db);
    const nextSeq = stores.store.append({ namespaceId: 's1', eraseOpId: 'op-next', scope: { kind: 'entity', entityId: 'e1' } });
    assert.ok(Number(nextSeq) > 10, `Expected next erasure_seq > 10, got ${nextSeq}`);

    // #3 & #8: public_shape_* blocks whitespace-separated "::: solution", nested secret keys in prompts/items/blocks, and same-space artifacts_principal/
    save(db, 's1', 'lec1', { type: 'lecture', stemMd: 'Clean intro' });
    for (const badBody of [
      JSON.stringify({ type: 'lecture', stemMd: 'Look here\n::: solution\nSECRET 42\n:::' }),
      JSON.stringify({ type: 'lecture', stemMd: 'intro\n:::\n solution\nSECRET\n:::' }),
      JSON.stringify({ type: 'choice', stemMd: 'clean', prompts: [{ text: 'p1', answer_key: 'SECRET' }] }),
      JSON.stringify({ type: 'choice', stemMd: 'clean', items: [{ text: 'i1', is_correct: true }] }),
      JSON.stringify({ type: 'lecture', stemMd: 'clean', blocks: [{ id: 'b1', kind: 'text', md: 'clean', rubric_md: 'secret' }] }),
      JSON.stringify({ type: 'lecture', stemMd: 'See ![fig](artifacts_principal/u1/secret.png)' }),
    ]) {
      assert.throws(
        () => db.prepare("UPDATE entity_components SET body=? WHERE space_id='s1' AND id='lec1' AND slot='public'").run(badBody),
        /PUBLIC_SLOT/,
      );
    }

    assert.throws(
      () => save(db, 's1', 'q-priv', { type: 'choice', stemMd: 'See ![fig](artifacts_principal/u1/secret.png)', options: ['A'] }),
      /ANSWER_LEAK/,
    );

    // #4: snapshot_locks UPDATE is strictly immutable even when bumping errata_epoch
    lock(db, 's1', 'lec1', 's1', 'lock-1', [10000], stores);
    assert.throws(
      () =>
        db
          .prepare("UPDATE snapshot_locks SET errata_epoch=1, rev='forged', public=? WHERE lock_id='lock-1'")
          .run(JSON.stringify({ type: 'choice', stemMd: 'LEAK', answer: '4' })),
      /LOCKED/,
    );

    // #5: assertZeroPiiSkeleton rejects student/actor/teacher/principal and case-variant Answer/Suggestion
    for (const badSkeleton of [
      { schemaVersion: 1, kind: 'Attempt', student: 'alice@example.com' },
      { schemaVersion: 1, kind: 'Attempt', actor: 'u_alice' },
      { schemaVersion: 1, kind: 'Attempt', teacher: 't_bob' },
      { schemaVersion: 1, kind: 'Attempt', principal: 'p_123' },
      { schemaVersion: 1, kind: 'Attempt', Answer: 'secret' },
      { schemaVersion: 1, kind: 'Attempt', Suggestion: 'hint' },
    ]) {
      assert.throws(
        () =>
          append(db, {
            eventId: 'ev-bad',
            lockId: 'lock-1',
            spaceId: 's1',
            conceptIds: ['c1'],
            occurred: 1000,
            bp: 10000,
            skeleton: badSkeleton,
            payload: '{}',
          }),
        /SKELETON_PII_FORBIDDEN/,
      );
    }
    stores.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Interrogate Track A #6: both Node and Go guards block backtick/concat dynamic imports, apps/* imports, and dynamic import("node:fs") in L0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-int-a6-'));
  try {
    const goBin = path.join(dir, 'oc-guard-probe');
    execFileSync('go', ['build', '-o', goBin, '.'], { cwd: path.join(REPO_ROOT, 'tools/oc-guard') });
    const l0Dir = path.join(dir, 'packages/ownclass-l0');
    fs.mkdirSync(l0Dir, { recursive: true });

    for (const [src, expectedReason] of [
      ['export const load = () => import(`../ownclass-l3/flow.mjs`);\n', 'REVERSE'],
      ["export const load = () => import('../ownclass-' + 'l3/flow.mjs');\n", 'REVERSE'],
      ['export const load = () => import(`@ownclass/l2`);\n', 'REVERSE'],
      ['export const load = () => import(`@learning-kernel/core`);\n', 'LEGACY'],
      ["import 'apps/server/v22/server.mjs';\n", 'REVERSE'],
    ]) {
      fs.writeFileSync(path.join(l0Dir, 'probe.mjs'), src);
      const nodeRes = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/v22-guard.mjs'), dir], { encoding: 'utf8' });
      const goRes = spawnSync(goBin, ['--v22', dir], { encoding: 'utf8' });
      assert.equal(nodeRes.status, 1, `Node v22-guard missed: ${src}`);
      assert.equal(goRes.status, 1, `Go v22-guard missed: ${src}`);
      assert.equal(JSON.parse(nodeRes.stdout).reason, expectedReason);
      assert.equal(JSON.parse(goRes.stdout).reason, expectedReason);
    }

    // Dynamic import('node:fs') and import(`node:fs`) in ownclass-l0 caught by both check-purity.mjs and Go oc-guard
    for (const pureBypass of ["export const read = () => import('node:fs');\n", 'export const read = () => import(`node:fs`);\n']) {
      fs.writeFileSync(path.join(l0Dir, 'probe.mjs'), pureBypass);
      const pNode = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/check-purity.mjs'), '--root', dir], {
        encoding: 'utf8',
      });
      const pGo = spawnSync(goBin, ['--root', dir], { encoding: 'utf8' });
      assert.notEqual(pNode.status, 0);
      assert.notEqual(pGo.status, 0);
      assert.match(pNode.stderr, /CORE_ZERO_IO/);
      assert.match(pGo.stderr, /CORE_ZERO_IO/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Interrogate Track B #1, #2, #3, #4: 4.2 slip_exempt on Evaluate seq + post-confirm stability, Attempt-anchored warm/cold recency, post-eval AI proposal immunity, and run-level studentFlag propagation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-int-b-'));
  const origNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  try {
    const stores = openStores(dir);
    const db = stores.workspace;
    install(db);
    db.exec('CREATE TABLE IF NOT EXISTS staging_proposals_v22(key TEXT PRIMARY KEY,id TEXT,space TEXT,run TEXT,suggestion TEXT) STRICT;');
    const core = connect(db);
    const projections = attachProjections(db, core);

    save(db, 's1', 'q1', { type: 'fill', stemMd: 'Q1', answers: { kind: 'fill', blanks: [['42']] } });
    lock(db, 's1', 'q1', 's1', 'lock1', [5000, 5000]);
    const t = { space: 's1', id: 't1', role: 'teacher' };
    const s = { space: 's1', id: 'stu1', role: 'student' };

    // Finding #1 & #4: slip_exempt targeting Evaluate seq remains slip_exempt even after subsequent teacher confirm, and studentFlag propagates to Govern.RunReleased
    core.create(t, 'rM', 'stu1', 'lock1', 'q1', ['auto', 'manual']);
    core.write(s, 'rM', 'k1', { type: 'begin' });
    core.recordDraftProgress(s, 'rM', 0, { answerText: 'guess', studentFlag: 'unsure', activeDeltaSec: 5 });
    core.write(s, 'rM', 'k2', { type: 'attempt', i: 0, answer: 'wrong' });
    core.write(s, 'rM', 'k3', { type: 'attempt', i: 1, answer: 'part2' });
    core.write(s, 'rM', 'k4', { type: 'seal' });
    core.write(t, 'rM', 'k5', { type: 'grade', i: 0, epoch: 0, bp: 0 });
    core.write(t, 'rM', 'k6', { type: 'grade', i: 1, epoch: 0, bp: 4000 });
    core.write(t, 'rM', 'k7', { type: 'publish' });

    const releasedEvent = db
      .prepare("SELECT skeleton_json FROM causal_events e JOIN event_links el USING(seq) WHERE el.run='rM' AND json_extract(e.skeleton_json,'$.kind')='Govern.RunReleased'")
      .get();
    assert.equal(JSON.parse(releasedEvent.skeleton_json).envelope.studentFlag, 'unsure');

    const evalEv = db
      .prepare("SELECT e.seq FROM causal_events e JOIN event_links el USING(seq) WHERE el.run='rM' AND json_extract(e.skeleton_json,'$.kind')='Evaluate' ORDER BY e.seq ASC LIMIT 1")
      .get();
    projections.recordCalibration(s, { targetKey: 'q1', action: 'slip_exempt', targetEventSeq: evalEv.seq, occurredAtMs: fakeNow + 100 });
    assert.equal(projections.readMistakeGaps(s).find((g) => g.targetKey === 'q1').status, 'slip_exempt');

    // Teacher later confirms manual slot 1 -> rM remains slip_exempt!
    core.write(t, 'rM', 'k8', { type: 'confirm', i: 1, epoch: 0, bp: 5000 });
    assert.equal(projections.readMistakeGaps(s).find((g) => g.targetKey === 'q1').status, 'slip_exempt');

    // Finding #2 & #3: Expose a fresh gap on q2 at t0, attempt warm drill r2 at t0 + 5m (published 26h later -> MUST stay assisted_fragile warm_follow_up, NOT cold_transfer!), then unassisted cold pass r3 at t0 + 48h with post-seal teacher AI proposal -> MUST clear gap as cold_transfer!
    save(db, 's1', 'q2', { type: 'fill', stemMd: 'Q2', answers: { kind: 'fill', blanks: [['7']] } });
    lock(db, 's1', 'q2', 's1', 'lock2', [10000]);

    core.create(t, 'r2_fail', 'stu1', 'lock2', 'q2', ['auto']);
    core.write(s, 'r2_fail', 'f1', { type: 'begin' });
    core.write(s, 'r2_fail', 'f2', { type: 'attempt', i: 0, answer: '0' });
    core.write(s, 'r2_fail', 'f3', { type: 'seal' });
    core.write(t, 'r2_fail', 'f4', { type: 'grade', i: 0, epoch: 0, bp: 0 });
    core.write(t, 'r2_fail', 'f5', { type: 'publish' });
    assert.equal(projections.readMistakeGaps(s).find((g) => g.targetKey === 'q2').status, 'open_gap');

    // 5 minutes later (within 30m warm window): learner attempts & seals r2_warm, but teacher publishes 26h later
    fakeNow += 5 * 60 * 1000;
    core.create(t, 'r2_warm', 'stu1', 'lock2', 'q2', ['auto']);
    core.write(s, 'r2_warm', 'w1', { type: 'begin' });
    core.write(s, 'r2_warm', 'w2', { type: 'attempt', i: 0, answer: '7' });
    core.write(s, 'r2_warm', 'w3', { type: 'seal' });
    fakeNow += 26 * 60 * 60 * 1000;
    core.write(t, 'r2_warm', 'w4', { type: 'grade', i: 0, epoch: 0, bp: 10000 });
    core.write(t, 'r2_warm', 'w5', { type: 'publish' });

    const warmGap = projections.readMistakeGaps(s).find((g) => g.targetKey === 'q2');
    assert.equal(warmGap.status, 'assisted_fragile');
    assert.equal(warmGap.whyTrace.at(-1).context, 'warm_follow_up');

    // 48 hours later: learner completes unassisted cold pass r2_cold; teacher generates post-seal AI rubric proposal before publishing -> MUST still clear gap!
    fakeNow += 48 * 60 * 60 * 1000;
    core.create(t, 'r2_cold', 'stu1', 'lock2', 'q2', ['auto']);
    core.write(s, 'r2_cold', 'c1', { type: 'begin' });
    core.write(s, 'r2_cold', 'c2', { type: 'attempt', i: 0, answer: '7' });
    core.write(s, 'r2_cold', 'c3', { type: 'seal' });
    db.prepare("INSERT INTO staging_proposals_v22 VALUES('prop1','t1','s1','r2_cold','teacher rubric draft')").run();
    core.write(t, 'r2_cold', 'c4', { type: 'grade', i: 0, epoch: 0, bp: 10000 });
    core.write(t, 'r2_cold', 'c5', { type: 'publish' });

    const clearedGap = projections.readMistakeGaps(s).find((g) => g.targetKey === 'q2');
    assert.equal(clearedGap.status, 'cleared');
    assert.equal(clearedGap.whyTrace.at(-1).context, 'cold_transfer');

    stores.close();
  } finally {
    Date.now = origNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
