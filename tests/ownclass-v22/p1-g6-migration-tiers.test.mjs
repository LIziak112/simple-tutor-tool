import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listen, restoreWithAuthority } from '../../apps/server/v22/server.mjs';
import { cutoverLegacyAuthority, openStores } from '../../packages/authority-store/v22/storage.mjs';
import { migrateV3ToV22 } from '../../scripts/migrate-v3-to-v2_2.mjs';
import { checkpointAndCleanSqliteDir, materializeTierAGoldenV3Fixture } from './fixtures/v3-golden-fixtures.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../..');
const MIGRATOR_CLI = path.join(REPO_ROOT, 'scripts', 'migrate-v3-to-v2_2.mjs');

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function snapshotDirectoryDigests(rootDir) {
  const map = new Map();
  const walk = (cur, relPrefix = '') => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) map.set(rel, sha256File(full));
    }
  };
  walk(rootDir);
  return map;
}

function createV22CookieJar(baseUrl) {
  let cookie = '';
  return {
    async post(route, body, headers = {}) {
      const res = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(cookie ? { cookie } : {}),
          ...headers,
        },
        body: JSON.stringify(body),
      });
      const setCookies = res.headers.getSetCookie?.() ?? [];
      if (setCookies.length > 0) cookie = setCookies.map((c) => c.split(';')[0]).join('; ');
      const text = await res.text();
      return { status: res.status, data: text ? JSON.parse(text) : null };
    },
    async getRaw(route, headers = {}) {
      const res = await fetch(`${baseUrl}${route}`, {
        method: 'GET',
        headers: { ...(cookie ? { cookie } : {}), ...headers },
      });
      return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
    },
  };
}

/**
 * Builds the comprehensive Tier A V3 Golden Source Directory by driving the untouched
 * `in-process-v3-server.mjs` HTTP routes + real `samples/{qm,v2}` Markdown corpora,
 * plus sidecar annotation/cognitive/KV records matching the 4-DB V3 schema.
 */
async function buildTierAGoldenV3Fixture(sourceDir) {
  return materializeTierAGoldenV3Fixture(sourceDir);
}

test('G6 (P1-2) Guardrail: in-process-v3-server.mjs and legacy V3 server routes remain 100% untouched during G6', () => {
  const diff = execFileSync('git', ['diff', '--name-only', 'origin/v3', '--', 'tests/harness/in-process-v3-server.mjs', 'apps/server/src/'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
  assert.equal(diff, '', `Frozen V3 golden baseline files were modified:\n${diff}`);
});

test('G6 (P1-2) Tier A: Real V3 + samples/{qm,v2} Golden Snapshot vs v2.2 9-item black-box diff = 0, 2x deterministic rebuild, restoreWithAuthority replay & source SHA-256 zero diff', async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v22-g6-tiera-'));
  try {
    const sourceDir = path.join(rootTmp, 'v3-source');
    const fx = await buildTierAGoldenV3Fixture(sourceDir);
    const beforeSourceDigests = snapshotDirectoryDigests(sourceDir);
    assert.ok(beforeSourceDigests.size >= 10, 'Expected 4 SQLite DBs + secret.key + blobs + shared files');

    const targetDir1 = path.join(rootTmp, 'v22-target-1');
    const dryReportFile = path.join(rootTmp, 'dry-report.json');
    const dryRes = migrateV3ToV22({ sourceDir, targetDir: targetDir1, dryRun: true, reportPath: dryReportFile });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(fs.existsSync(targetDir1), false, '--dry-run must NOT create or touch --target');
    assert.equal(dryRes.integrity.bidirectionalDiffCount, 0);
    assert.equal(Object.keys(dryRes.kvPrefsCoverage).length, 16);

    const nonEmptyDir = path.join(rootTmp, 'non-empty-target');
    fs.mkdirSync(nonEmptyDir, { recursive: true });
    fs.writeFileSync(path.join(nonEmptyDir, 'sentinel.txt'), 'keep');
    assert.throws(
      () => migrateV3ToV22({ sourceDir, targetDir: nonEmptyDir }),
      (err) => err?.code === 'TARGET_DIR_NOT_EMPTY',
    );
    assert.equal(fs.readFileSync(path.join(nonEmptyDir, 'sentinel.txt'), 'utf8'), 'keep');

    const report1Path = path.join(rootTmp, 'report-1.json');
    const rep1 = migrateV3ToV22({ sourceDir, targetDir: targetDir1, reportPath: report1Path });
    assert.equal(rep1.ok, true);
    assert.equal(rep1.integrity.bidirectionalDiffCount, 0);
    assert.equal(rep1.integrity.pragmaIntegrityCheck, 'ok');
    assert.equal(rep1.integrity.pragmaForeignKeyCheckCount, 0);
    assert.equal(rep1.authorityPreservedInPlace.legacyReadOnly, true);
    assert.equal(rep1.authorityPreservedInPlace.erasureLedgerEnumUntouched, true);

    const targetDir2 = path.join(rootTmp, 'v22-target-2');
    const report2Path = path.join(rootTmp, 'report-2.json');
    const cliRun = spawnSync(
      process.execPath,
      [MIGRATOR_CLI, '--source', sourceDir, '--target', targetDir2, '--report', report2Path],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(cliRun.status, 0, `CLI failed: ${cliRun.stderr}`);
    const rep2 = JSON.parse(fs.readFileSync(report2Path, 'utf8'));
    assert.deepEqual(rep2.tables, rep1.tables, 'Two independent rebuilds must produce identical per-table migration counts');
    assert.deepEqual(rep2.chatTranscriptSplit, rep1.chatTranscriptSplit);
    assert.deepEqual(rep2.personalMerges, rep1.personalMerges);

    const afterSourceDigests = snapshotDirectoryDigests(sourceDir);
    assert.deepEqual(
      [...afterSourceDigests.entries()],
      [...beforeSourceDigests.entries()],
      'Source 4 DBs, blobs/, and shared/ SHA-256 digests MUST remain 100% untouched',
    );

    const authProbe = new DatabaseSync(path.join(targetDir1, 'authority.db'), { readOnly: true });
    const authLedgerSql = authProbe.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='erasure_ledger'").get().sql;
    assert.equal(authLedgerSql.includes("'entity'"), false, 'Pre-cutover authority.db erasure_ledger enum must stay untouched');
    authProbe.close();

    const svc = await listen(targetDir1, { allowLegacyReadOnly: true });
    try {
      const teacherJar = createV22CookieJar(svc.url);
      const tLogin = await teacherJar.post('/session', {
        space: fx.classANamespace,
        id: fx.teacherLin.id,
        password: fx.teacherLin.password,
        credential: fx.teacherLin.password,
      });
      assert.equal(tLogin.status, 200);

      const stuTokenJar = createV22CookieJar(svc.url);
      const sTokLogin = await stuTokenJar.post('/session', {
        space: fx.classANamespace,
        id: fx.stuA.id,
        linkToken: fx.stuA.linkToken,
      });
      assert.equal(sTokLogin.status, 200);

      const stuPwJar = createV22CookieJar(svc.url);
      const sPwLogin = await stuPwJar.post('/space/session', {
        space: fx.classANamespace,
        loginName: fx.stuA.loginName,
        credential: fx.stuA.spacePassword,
      });
      assert.equal(sPwLogin.status, 200);
      assert.equal(sPwLogin.data.id, fx.stuA.id);

      const personalJar = createV22CookieJar(svc.url);
      const pLogin = await personalJar.post('/personal/session', {
        loginName: 'p_self',
        password: fx.personalSelf.password,
      });
      assert.equal(pLogin.status, 200);
      assert.equal(pLogin.data.id, fx.personalSelf.accountId);
      assert.equal(pLogin.data.singleSession, true);

      const mcpTeacherSnap = await fetch(`${svc.url}/portal/snapshot`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${fx.teacherLin.mcpToken}` },
        body: JSON.stringify({}),
      });
      assert.equal(mcpTeacherSnap.status, 200);

      const mcpStudentGaps = await fetch(`${svc.url}/facets/gaps`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${fx.stuA.mcpToken}` },
        body: JSON.stringify({ includeCleared: true }),
      });
      assert.equal(mcpStudentGaps.status, 200);

      const tSnap = (await teacherJar.post('/portal/snapshot', { nowMs: Date.parse('2026-12-10T10:00:00.000Z') })).data;
      const sSnap = (await stuPwJar.post('/portal/snapshot', { nowMs: Date.parse('2026-12-10T10:00:00.000Z') })).data;
      const pSnap = (await personalJar.post('/portal/snapshot', { nowMs: Date.parse('2026-12-10T10:00:00.000Z') })).data;

      const wangJar = createV22CookieJar(svc.url);
      await wangJar.post('/session', {
        space: fx.classBNamespace,
        id: fx.teacherWang.id,
        password: fx.teacherWang.password,
        credential: fx.teacherWang.password,
      });
      const wSnap = (await wangJar.post('/portal/snapshot', {})).data;

      const blackBoxDiffs = [];

      if (pSnap.entities.some((e) => e.id.includes('memo_deleted_ghost')) || tSnap.entities.some((e) => e.id.includes('memo_deleted_ghost'))) {
        blackBoxDiffs.push('item1:resurrected_deleted_memo');
      }
      if (wSnap.runs.some((r) => r.runId === fx.runs.erasedRunB)) {
        blackBoxDiffs.push('item1:resurrected_erased_run');
      }

      const stuARosterIds = tSnap.roster.filter((m) => m.displayName === '张小明').map((m) => m.principalId);
      const stuBRosterIds = wSnap.roster.filter((m) => m.displayName === '张小明').map((m) => m.principalId);
      if (stuARosterIds.length !== 1 || stuBRosterIds.length !== 1 || stuARosterIds[0] === stuBRosterIds[0]) {
        blackBoxDiffs.push('item2:homonym_merged_or_missing');
      }
      if (
        pSnap.prefs.inkProfiles.length !== 3 ||
        pSnap.prefs.inkProfiles.find((p) => p.id === 'pen_shared')?.revision !== 3 ||
        pSnap.prefs.registeredDevices.length !== 2 ||
        Object.keys(pSnap.prefs.aiPrompts).length !== 2
      ) {
        blackBoxDiffs.push('item2:personal_dual_prefs_union_mismatch');
      }

      const tCourse = tSnap.courses.find((c) => c.courseId === fx.courseAId);
      const sCourse = sSnap.courses.find((c) => c.courseId === fx.courseAId);
      const countTree = (nodes) => (nodes ?? []).reduce((acc, n) => acc + 1 + countTree(n.children), 0);
      const tFlatCount = countTree(tCourse?.tree);
      const sFlatCount = countTree(sCourse?.tree);
      if (tFlatCount !== fx.v3Golden.teacherCourse.items.length || sFlatCount !== fx.v3Golden.studentCourse.items.length) {
        blackBoxDiffs.push(`item3:course_catalog_count_diff(${tFlatCount}/${sFlatCount})`);
      }
      if (
        tSnap.spaceSettings.aiSettings?.defaultMode !== 'socratic' ||
        tSnap.systemSettings?.['__system__:__admin__']?.personalInviteCode !== 'INVITE22' ||
        sSnap.prefs.aiConnections.length !== 1
      ) {
        blackBoxDiffs.push('item3:kv_or_ai_connection_mismatch');
      }

      const liJar = createV22CookieJar(svc.url);
      await liJar.post('/session', { space: fx.classANamespace, id: fx.stuLi.id, linkToken: fx.stuLi.linkToken });
      const liViewBefore = (await liJar.post('/view/interaction', { run: fx.runs.liDraft })).data;
      if (
        liViewBefore.phase !== 'IN_PROGRESS' ||
        liViewBefore.slots[0].draftMeta.studentFlag !== 'unsure' ||
        liViewBefore.slots[0].draftMeta.answeredOnce !== 0
      ) {
        blackBoxDiffs.push('item4:draft_unsure_or_answered_once_mismatch');
      }
      const liFirstWrite = (
        await liJar.post('/draft/progress', {
          run: fx.runs.liDraft,
          slot: 0,
          answerText: 'first answer after migration',
          studentFlag: 'unsure',
          activeDeltaSec: 8,
        })
      ).data;
      if (liFirstWrite.answeredOnce !== 1 || liFirstWrite.changeCount !== 0) {
        blackBoxDiffs.push('item4:answered_once_0_first_write_incremented_change_count');
      }

      const ordRollup = (await stuPwJar.post('/exam/rollup', { run: fx.runs.ord, slot: 0, policy: 'first_attempt' })).data;
      if (ordRollup.scoreAuto !== null || ordRollup.scoreSelf !== 10000) {
        blackBoxDiffs.push(`item4:ordering_self_review_coerced_scoreAuto(${ordRollup.scoreAuto})`);
      }
      const pracRunSnap = sSnap.runs.find((r) => r.runId === fx.runs.prac);
      if (
        pracRunSnap?.exposureWatermark < 2 ||
        pracRunSnap?.slotRollups?.[0]?.reflections?.length !== 2 ||
        pracRunSnap?.slotRollups?.[0]?.redPenLayer?.text !== 'RED_PEN_STROKE_V1'
      ) {
        blackBoxDiffs.push('item4:hints_reflections_or_red_pen_missing');
      }

      const courseRunSnap = sSnap.runs.find((r) => r.runId === fx.runs.course);
      if (
        !pracRunSnap ||
        !courseRunSnap ||
        pracRunSnap.runId === courseRunSnap.runId ||
        !tSnap.knowledgeEdges.some((e) => e.src === fx.lectureAId && e.dst === fx.unitPracticeId && e.kind === 'Explains')
      ) {
        blackBoxDiffs.push('item5:origin_lineage_or_explains_edge_mismatch');
      }

      const secretAsset = tSnap.attachments.find((a) => a.visibilitySlot === 'restricted');
      const publicAsset = tSnap.attachments.find((a) => a.visibilitySlot === 'public' && a.filename.endsWith('.pdf'));
      const tReadSecret = await teacherJar.getRaw(`/media_public/${secretAsset.mediaKey}`);
      const sReadSecret = await stuPwJar.getRaw(`/media_public/${secretAsset.mediaKey}`);
      const sReadPublic = await stuPwJar.getRaw(`/media_public/${publicAsset.mediaKey}`);
      if (tReadSecret.status !== 200 || sReadSecret.status !== 403 || sReadPublic.status !== 200 || tSnap.sharedLibrary.length !== 1) {
        blackBoxDiffs.push('item6:dual_pool_acl_or_shared_library_mismatch');
      }
      const stuAPrivateKey = sSnap.privateFiles[0];
      const liIdorRes = await liJar.post('/artifacts_principal', { key: stuAPrivateKey });
      if (liIdorRes.status !== 403) {
        blackBoxDiffs.push('item6:private_pool_idor_not_blocked');
      }

      if (
        tSnap.cognitive.learningReports.length !== 1 ||
        tSnap.cognitive.attemptReviews.length !== 1 ||
        tSnap.cognitive.teacherRubricProposals.length !== 1 ||
        tSnap.cognitive.studentCompanions.length !== 1 ||
        sSnap.cognitive.teacherRubricProposals.length !== 0 ||
        sSnap.calibrations.length !== 2
      ) {
        blackBoxDiffs.push('item7:cognitive_4way_split_or_calibrate_mismatch');
      }

      const frzStudentView = sSnap.runs.find((r) => r.runId === fx.runs.frozen)?.interaction;
      if (frzStudentView?.phase !== 'SUBMITTED_FROZEN' || frzStudentView?.score !== undefined) {
        blackBoxDiffs.push('item7:unreleased_frozen_run_leaked_score');
      }

      assert.deepEqual(blackBoxDiffs, [], `Expected 0 Golden Snapshot black-box diffs, got: ${blackBoxDiffs.join(', ')}`);
    } finally {
      await svc.close();
    }

    const restoreDrillDir = path.join(rootTmp, 'restore-replay-drill');
    fs.cpSync(targetDir1, restoreDrillDir, { recursive: true });

    cutoverLegacyAuthority(path.join(restoreDrillDir, 'authority.db'), path.join(restoreDrillDir, 'workspace.db'));
    const drillStores = openStores(restoreDrillDir);
    drillStores.store.append({
      namespaceId: fx.personalNamespace,
      eraseOpId: 'erase_post_cutover_personal_shadow',
      scope: { kind: 'subject', learnerOpaqueId: fx.personalSelf.shadowStudentId, erasedThroughSeq: 999999 },
      participants: ['workspace'],
    });
    drillStores.store.append({
      namespaceId: fx.classANamespace,
      eraseOpId: 'erase_post_cutover_entity',
      scope: { kind: 'entity', entityId: fx.lectureAId },
      participants: ['workspace'],
    });
    drillStores.close();

    restoreWithAuthority(restoreDrillDir);
    restoreWithAuthority(restoreDrillDir);

    const postReplayDb = new DatabaseSync(path.join(restoreDrillDir, 'workspace.db'), { readOnly: true });
    const survivingPersonal = postReplayDb.prepare('SELECT 1 FROM principals WHERE id=?').get(fx.personalSelf.accountId);
    assert.equal(survivingPersonal, undefined, 'Merged /p principal MUST be erased via NUL tombstone_key_index when legacy shadow student_id is tombstoned');
    assert.equal(fs.existsSync(path.join(restoreDrillDir, 'artifacts_principal', fx.personalSelf.accountId)), false);
    const erasedLecture = postReplayDb.prepare('SELECT 1 FROM entities WHERE space_id=? AND id=?').get(fx.classANamespace, fx.lectureAId);
    assert.equal(erasedLecture, undefined);
    const gateRow = postReplayDb.prepare('SELECT opened, active_erase_op_id FROM _erasure_gate WHERE id=1').get();
    assert.equal(gateRow.opened, 0);
    assert.equal(gateRow.active_erase_op_id, null);
    postReplayDb.close();
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('G6 (P1-2) Tier B: Historical change_count=NULL preservation, orphan sidecar quarantine report & broken-FK / missing-file / dead-table Fail-fast rollback', async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v22-g6-tierb-'));
  try {
    const baseSource = path.join(rootTmp, 'base-v3');
    const fx = await buildTierAGoldenV3Fixture(baseSource);

    const b1Source = path.join(rootTmp, 'b1-source');
    fs.cpSync(baseSource, b1Source, { recursive: true });
    {
      const db = new DatabaseSync(path.join(b1Source, 'ownclass.db'));
      const ann = new DatabaseSync(path.join(b1Source, 'ownclass.annotation.db'));
      const cog = new DatabaseSync(path.join(b1Source, 'ownclass.cognitive.db'));
      db.prepare('UPDATE host_question_learning SET answered_once=1, change_count=NULL WHERE run_id=?').run(fx.runs.liDraft);
      db.prepare(
        "INSERT INTO host_question_learning(namespace_id,run_id,node_id,source,active_sec,change_count,student_flag,answered_once) VALUES(?,'run_ghost_999','n1','answer_draft',10,1,NULL,1)",
      ).run(fx.classANamespace);
      ann
        .prepare(
          "INSERT INTO node_annotations(scope_key,namespace_id,learner_opaque_id,run_id,node_id,origin_erasure_seq,revision,payload_schema_version,draft_json,updated_at_ms) VALUES('orphan_ann_1',?,'stu_ghost','run_ghost_999','n1',0,1,1,'{}',1000)",
        )
        .run(fx.classANamespace);
      cog
        .prepare("INSERT INTO asset_pin_ledger(namespace_id,artifact_id,revision,pinned_by_run_id,content_hash) VALUES(?,'art_ghost',1,'run_ghost_999','sha256:00')")
        .run(fx.classANamespace);
      db.close();
      ann.close();
      cog.close();
      checkpointAndCleanSqliteDir(b1Source);
    }

    const b1Target = path.join(rootTmp, 'b1-target');
    const b1Report = migrateV3ToV22({ sourceDir: b1Source, targetDir: b1Target });
    assert.equal(b1Report.ok, true);
    assert.ok(b1Report.quarantinedOrphans.length >= 3, `Expected >=3 quarantined orphans, got ${b1Report.quarantinedOrphans.length}`);

    const svcB1 = await listen(b1Target, { allowLegacyReadOnly: true });
    try {
      const liJar = createV22CookieJar(svcB1.url);
      await liJar.post('/session', { space: fx.classANamespace, id: fx.stuLi.id, linkToken: fx.stuLi.linkToken });
      const view = (await liJar.post('/view/interaction', { run: fx.runs.liDraft })).data;
      assert.equal(view.slots[0].draftMeta.answeredOnce, 1);
      assert.equal(view.slots[0].draftMeta.changeCount, null, 'Migrated historical change_count=NULL must stay null');
      const afterEdit = (
        await liJar.post('/draft/progress', {
          run: fx.runs.liDraft,
          slot: 0,
          answerText: 'edited answer on historical null change_count',
          studentFlag: 'unsure',
          activeDeltaSec: 6,
        })
      ).data;
      assert.equal(afterEdit.changeCount, null, 'Subsequent draft edits must NOT coerce historical NULL change_count to 0/1');
    } finally {
      await svcB1.close();
    }

    const b2Source = path.join(rootTmp, 'b2-dead-table');
    fs.cpSync(baseSource, b2Source, { recursive: true });
    {
      const cog = new DatabaseSync(path.join(b2Source, 'ownclass.cognitive.db'));
      cog
        .prepare(
          "INSERT INTO experiment_assignments(experiment_id,assignment_unit_id,namespace_id,learner_opaque_id,variant_group,policy_version,origin_erasure_seq,assigned_at_ms) VALUES('exp1','u1',?,'opq1','control','v1',0,1000)",
        )
        .run(fx.classANamespace);
      cog.close();
      checkpointAndCleanSqliteDir(b2Source);
    }
    const b2Target = path.join(rootTmp, 'b2-target');
    assert.throws(
      () => migrateV3ToV22({ sourceDir: b2Source, targetDir: b2Target }),
      (err) => err?.code === 'NON_EMPTY_DEAD_TABLE',
    );
    assert.equal(fs.existsSync(b2Target), false);

    const b3Source = path.join(rootTmp, 'b3-broken-fk');
    fs.cpSync(baseSource, b3Source, { recursive: true });
    {
      const db = new DatabaseSync(path.join(b3Source, 'ownclass.db'));
      db.prepare('PRAGMA foreign_keys = OFF').run();
      db.prepare(
        "INSERT INTO runs(run_id,namespace_id,schema_version,spec_id,spec_version,spec_integrity_digest,learner_id,learner_opaque_id,rollup_rule_version,status,run_json,created_at) VALUES('run_corrupt_fk',?,1,'missing_spec_999','1.0.0','sha256:0',?,'opq_bad',1,'active','{}','2026-12-10T00:00:00.000Z')",
      ).run(fx.classANamespace, fx.stuA.id);
      db.close();
      checkpointAndCleanSqliteDir(b3Source);
    }
    const b3Target = path.join(rootTmp, 'b3-target');
    assert.throws(
      () => migrateV3ToV22({ sourceDir: b3Source, targetDir: b3Target }),
      (err) => err?.code === 'BROKEN_CORE_FOREIGN_KEY',
    );
    assert.equal(fs.existsSync(b3Target), false);

    const b4Source = path.join(rootTmp, 'b4-missing-blob');
    fs.cpSync(baseSource, b4Source, { recursive: true });
    fs.rmSync(path.join(b4Source, 'blobs', 'attachments', 'teacher-key.pdf'));
    const b4Target = path.join(rootTmp, 'b4-target');
    assert.throws(
      () => migrateV3ToV22({ sourceDir: b4Source, targetDir: b4Target }),
      (err) => err?.code === 'MISSING_SOURCE_BLOB',
    );
    assert.equal(fs.existsSync(b4Target), false);

    const b5Source = path.join(rootTmp, 'b5-personal-cardinality');
    fs.cpSync(baseSource, b5Source, { recursive: true });
    {
      const db = new DatabaseSync(path.join(b5Source, 'ownclass.db'));
      db.prepare(
        "INSERT INTO host_students(student_id,namespace_id,display_name,login_token_hash,login_token_expires_at,created_at) VALUES('extra_shadow_stu',?,'影子二号','deadbeef_unique_hash','2027-01-01T00:00:00.000Z','2026-12-10T00:00:00.000Z')",
      ).run(fx.personalNamespace);
      db.close();
      checkpointAndCleanSqliteDir(b5Source);
    }
    const b5Target = path.join(rootTmp, 'b5-target');
    assert.throws(
      () => migrateV3ToV22({ sourceDir: b5Source, targetDir: b5Target }),
      (err) => err?.code === 'PERSONAL_CARDINALITY_VIOLATION',
    );
    assert.equal(fs.existsSync(b5Target), false);
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});

function cloneScaleV3Corpus(baseSourceDir, destSourceDir, targetRunCount) {
  fs.cpSync(baseSourceDir, destSourceDir, { recursive: true });
  const db = new DatabaseSync(path.join(destSourceDir, 'ownclass.db'));
  const cog = new DatabaseSync(path.join(destSourceDir, 'ownclass.cognitive.db'));

  const templateHla = db.prepare("SELECT * FROM host_learning_attempts WHERE source_type='course' LIMIT 1").get()
    ?? db.prepare('SELECT * FROM host_learning_attempts LIMIT 1').get();
  const templateRun = db.prepare('SELECT * FROM runs WHERE run_id=?').get(templateHla.run_id);
  const templateFacts = db.prepare('SELECT * FROM facts WHERE run_id=? ORDER BY run_seq ASC').all(templateRun.run_id);
  const templateTr = cog.prepare('SELECT * FROM chat_session_transcripts LIMIT 1').get();

  const insRun = db.prepare(
    `INSERT INTO runs(
      run_id,namespace_id,schema_version,spec_id,spec_version,spec_integrity_digest,
      learner_id,learner_opaque_id,cohort_id,rollup_rule_version,policy_revision,deadline_revision,
      status,run_json,next_run_seq,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const insHla = db.prepare(
    `INSERT INTO host_learning_attempts(
      namespace_id,run_id,student_id,source_type,assignment_id,course_id,unit_id,started_at,submitted_at,attempt_no,feedback_mode
    ) VALUES(?,?,?,'course',NULL,NULL,?,?,?,?,'after_attempt')`,
  );
  const insFact = db.prepare(
    `INSERT INTO facts(
      fact_id,run_id,run_seq,kind,node_id,attempt_id,operation_id,execution_id,fact_json,recorded_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
  );
  const insQl = db.prepare(
    `INSERT INTO host_question_learning(
      namespace_id,run_id,node_id,source,active_sec,change_count,student_flag,answered_once
    ) VALUES(?,?,?,'v2_response',30,1,'unsure',1)`,
  );
  const insTr = cog.prepare(
    `INSERT INTO chat_session_transcripts(
      transcript_id,namespace_id,learner_opaque_id,origin_erasure_seq,content_json,created_at
    ) VALUES(?,?,?,?,?,?)`,
  );

  db.exec('BEGIN IMMEDIATE');
  for (let i = 1; i <= targetRunCount; i += 1) {
    const rid = `scale_run_${String(i).padStart(6, '0')}`;
    insRun.run(
      rid,
      templateRun.namespace_id,
      templateRun.schema_version,
      templateRun.spec_id,
      templateRun.spec_version,
      templateRun.spec_integrity_digest,
      templateRun.learner_id,
      templateRun.learner_opaque_id,
      null,
      templateRun.rollup_rule_version,
      templateRun.policy_revision,
      templateRun.deadline_revision,
      'settled',
      templateRun.run_json,
      templateRun.next_run_seq,
      templateRun.created_at,
    );
    insHla.run(
      templateRun.namespace_id,
      rid,
      templateRun.learner_id,
      templateHla.unit_id,
      templateHla.started_at,
      templateHla.submitted_at ?? templateRun.created_at,
      i + 10,
    );
    const factIdRemap = new Map(templateFacts.map((tf) => [tf.fact_id, `${rid}_f_${tf.run_seq}`]));
    for (const tf of templateFacts) {
      const clonedJson = JSON.parse(tf.fact_json);
      clonedJson.factId = factIdRemap.get(tf.fact_id);
      clonedJson.runId = rid;
      if (clonedJson.target?.deliveryId && factIdRemap.has(clonedJson.target.deliveryId)) {
        clonedJson.target = { ...clonedJson.target, deliveryId: factIdRemap.get(clonedJson.target.deliveryId) };
      }
      insFact.run(
        factIdRemap.get(tf.fact_id),
        rid,
        tf.run_seq,
        tf.kind,
        tf.node_id,
        tf.attempt_id ? `${rid}_${tf.attempt_id}` : null,
        `${rid}_op_${tf.run_seq}`,
        tf.execution_id,
        JSON.stringify(clonedJson),
        tf.recorded_at,
      );
    }
    if (templateFacts[0]?.node_id) {
      insQl.run(templateRun.namespace_id, rid, templateFacts[0].node_id);
    }
  }
  db.exec('COMMIT');

  cog.exec('BEGIN IMMEDIATE');
  for (let i = 1; i <= targetRunCount; i += 1) {
    insTr.run(
      `v2-history:scale_tr_${String(i).padStart(6, '0')}`,
      templateTr.namespace_id,
      templateTr.learner_opaque_id,
      0,
      templateTr.content_json,
      templateTr.created_at,
    );
  }
  cog.exec('COMMIT');

  db.close();
  cog.close();
  checkpointAndCleanSqliteDir(destSourceDir);
}

test('G6 (P1-2) Tier C: 10x scale clone streaming migration keeps peak RSS < 512 MB with near-constant memory slope relative to 1x', async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v22-g6-tierc-'));
  try {
    const baseSource = path.join(rootTmp, 'base-v3');
    await buildTierAGoldenV3Fixture(baseSource);

    const src1x = path.join(rootTmp, 'src-1x');
    const dst1x = path.join(rootTmp, 'dst-1x');
    const rep1xPath = path.join(rootTmp, 'rep-1x.json');
    cloneScaleV3Corpus(baseSource, src1x, 150);

    const src10x = path.join(rootTmp, 'src-10x');
    const dst10x = path.join(rootTmp, 'dst-10x');
    const rep10xPath = path.join(rootTmp, 'rep-10x.json');
    cloneScaleV3Corpus(baseSource, src10x, 1500);

    const run1x = spawnSync(
      process.execPath,
      [MIGRATOR_CLI, '--source', src1x, '--target', dst1x, '--page-size', '128', '--report', rep1xPath],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000 },
    );
    assert.equal(run1x.status, 0, `1x CLI failed: ${run1x.stderr}`);
    const rep1x = JSON.parse(fs.readFileSync(rep1xPath, 'utf8'));

    const run10x = spawnSync(
      process.execPath,
      [MIGRATOR_CLI, '--source', src10x, '--target', dst10x, '--page-size', '128', '--report', rep10xPath],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 180_000 },
    );
    assert.equal(run10x.status, 0, `10x CLI failed: ${run10x.stderr}`);
    const rep10x = JSON.parse(fs.readFileSync(rep10xPath, 'utf8'));

    assert.equal(rep10x.integrity.pragmaIntegrityCheck, 'ok');
    assert.equal(rep10x.integrity.pragmaForeignKeyCheckCount, 0);
    assert.equal(rep10x.integrity.bidirectionalDiffCount, 0);
    assert.ok(rep10x.integrity.totalManifestRows >= 9000, `Expected >=9000 manifest rows at 10x scale, got ${rep10x.integrity.totalManifestRows}`);
    assert.ok(rep10x.peakRssMb < 512, `Expected 10x peak RSS < 512 MB, got ${rep10x.peakRssMb} MB`);

    const rssRatio = rep10x.peakRssMb / Math.max(1, rep1x.peakRssMb);
    const rssDeltaMb = rep10x.peakRssMb - rep1x.peakRssMb;
    assert.ok(
      rssRatio < 2.0 && rssDeltaMb < 160,
      `Expected near-constant streaming RSS slope (1x=${rep1x.peakRssMb} MB -> 10x=${rep10x.peakRssMb} MB, ratio=${rssRatio.toFixed(2)})`,
    );
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});
