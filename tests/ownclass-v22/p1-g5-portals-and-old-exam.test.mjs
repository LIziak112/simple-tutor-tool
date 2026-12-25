import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { linkEdge, lock, save } from '../../packages/ownclass-l1/assets.mjs';
import { listen } from '../../apps/server/v22/server.mjs';

/**
 * Stateful RFC 6265 shared-host (`127.0.0.1` / `www.ownclass.top`) multi-port cookie jar
 * simulating a browser holding both `:443` V2 (`Path=/`) and `:8787` `v2.2` cookies.
 */
function createSharedHostCookieJar() {
  const cookies = new Map();

  function ingestSetCookieHeader(rawHeaders) {
    const list = Array.isArray(rawHeaders) ? rawHeaders : rawHeaders ? [rawHeaders] : [];
    for (const raw of list) {
      const parts = raw.split(/;\s*/);
      const [nv, ...attrs] = parts;
      const eq = nv.indexOf('=');
      if (eq <= 0) continue;
      const name = nv.slice(0, eq);
      const value = nv.slice(eq + 1);
      const maxAgeAttr = attrs.find((a) => /^max-age=/i.test(a));
      const maxAge = maxAgeAttr ? Number(maxAgeAttr.split('=')[1]) : null;
      if (maxAge !== null && maxAge <= 0) {
        cookies.delete(name);
      } else {
        cookies.set(name, { value, raw });
      }
    }
  }

  function serializeCookieHeader() {
    return [...cookies.entries()].map(([k, v]) => `${k}=${v.value}`).join('; ');
  }

  async function postJson(baseUrl, path, body, extraHeaders = {}) {
    const cookieHeader = serializeCookieHeader();
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    ingestSetCookieHeader(setCookies);
    const text = await res.text();
    return {
      status: res.status,
      setCookies,
      data: text.length > 0 ? JSON.parse(text) : null,
    };
  }

  return {
    cookies,
    ingestSetCookieHeader,
    serializeCookieHeader,
    postJson,
  };
}

test('G5 (P1-1): Old-Exam full lifecycle (4 migration sections, answered_once/NULL change_count, rollup policies, scoreAuto=null self-review, <500ms Stepped-Consumer errata, red-pen reflection & parent-Entity redo)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-v22-g5-exam-'));
  const svc = await listen(dir, { trustProxy: true });
  try {
    const space = 'cls_math_g5';
    await svc.enroll('t_lin', space, 'teacher', 'global_pw_lin', 'space_pw_lin');
    await svc.enroll('s_chen', space, 'student', 'global_pw_chen', 'space_pw_chen');
    await svc.issueMcpToken('s_chen', space, 'mcp_chen_token_abcdef123456');

    const teacherActor = { space, id: 't_lin', role: 'teacher' };
    const studentActor = { space, id: 's_chen', role: 'student' };
    const db = svc.stores.workspace;

    // 1. Author course catalog + parent exam Entity (slot 0: auto 6000bp, slot 1: manual/ordering 4000bp) + unrelated Entity
    save(db, space, 'concept_linear_eq', { type: 'lecture', title: '一元一次方程', stemMd: '移项与化一' });
    save(db, space, 'concept_like_terms', { type: 'lecture', title: '合并同类项', stemMd: '系数相加' });

    save(db, space, 'q_old_exam_1', {
      type: 'memo',
      title: '方程综合练习',
      stemMd: '解方程 2x - 6 = 0 并排列移项步骤',
      answerKey: 'x = 3',
      rubricNote: '移项变号 -> 系数化一',
    });
    linkEdge(db, space, 'q_old_exam_1', 'concept_linear_eq', 'Assesses');
    lock(db, space, 'q_old_exam_1', space, 'lock_exam_v1', [6000, 4000], svc.stores);
    svc.core.createCohort(teacherActor, 'cohort_exam_1', 'lock_exam_v1', 'q_old_exam_1', {
      rollupPolicy: 'first_pre_reveal',
      disclosure: 'on_cohort_release',
    });

    save(db, space, 'q_other_1', {
      type: 'memo',
      title: '同类项练习',
      stemMd: '合并同类项 3a + 2a',
      answerKey: '5a',
    });
    linkEdge(db, space, 'q_other_1', 'concept_like_terms', 'Assesses');
    lock(db, space, 'q_other_1', space, 'lock_other_v1', [10000], svc.stores);

    save(db, space, 'course_alg1', {
      type: 'course',
      title: '初一数学代数核心课',
      stemMd: '初一上册代数',
      teacherNotes: '内部教案',
      manifest: {
        items: [
          { id: 'ch_1', entityId: null, parentId: null, order: 1 },
          { id: 'unit_eq1', entityId: 'q_old_exam_1', parentId: 'ch_1', order: 1, weightBp: 10000, publishAtMs: 1_700_000_000_000 },
          { id: 'unit_future', entityId: 'q_other_1', parentId: 'ch_1', order: 2, publishAtMs: 9_999_999_999_999 },
        ],
      },
    });

    // 2. Four migration/runtime sections:
    // (a) NOT_STARTED
    svc.core.create(teacherActor, 'run_sec_not_started', 's_chen', 'lock_exam_v1', 'q_old_exam_1', ['auto', 'manual'], {
      cohortId: 'cohort_exam_1',
    });
    const notStartedView = svc.projections.assembleInteractionView(studentActor, 'run_sec_not_started');
    assert.equal(notStartedView.phase, 'NOT_STARTED');
    assert.equal(notStartedView.question, null);

    // (b1) IN_PROGRESS sub-section 1: marked 'unsure' ONLY, answered_once = 0 -> first answer keeps changeCount = 0!
    svc.core.create(teacherActor, 'run_sec_unsure_0', 's_chen', 'lock_exam_v1', 'q_old_exam_1', ['auto', 'manual'], {
      cohortId: 'cohort_exam_1',
    });
    svc.core.write(studentActor, 'run_sec_unsure_0', 'b_u0', { type: 'begin' });
    svc.core.seedDraftMeta(teacherActor, 'run_sec_unsure_0', 0, {
      answeredOnce: 0,
      changeCount: 0,
      studentFlag: 'unsure',
      activeSec: 18,
    });
    const firstLanding = svc.core.recordDraftProgress(studentActor, 'run_sec_unsure_0', 0, {
      answerText: 'x = 2',
      activeDeltaSec: 12,
    });
    assert.deepEqual(firstLanding, {
      answeredOnce: 1,
      changeCount: 0,
      studentFlag: 'unsure',
      activeSec: 30,
    });
    const secondEdit = svc.core.recordDraftProgress(studentActor, 'run_sec_unsure_0', 0, {
      answerText: 'x = 3',
      activeDeltaSec: 5,
    });
    assert.equal(secondEdit.changeCount, 1);

    // (b2) IN_PROGRESS sub-section 2: answered_once = 1 with pre-collection historical change_count = NULL -> stays null!
    svc.core.create(teacherActor, 'run_sec_null_cc', 's_chen', 'lock_exam_v1', 'q_old_exam_1', ['auto', 'manual'], {
      cohortId: 'cohort_exam_1',
    });
    svc.core.write(studentActor, 'run_sec_null_cc', 'b_ncc', { type: 'begin' });
    svc.core.seedDraftMeta(teacherActor, 'run_sec_null_cc', 0, {
      answeredOnce: 1,
      changeCount: null,
      studentFlag: null,
      activeSec: 40,
      lastAnswerText: 'x = 1',
    });
    const resumedNullCc = svc.core.recordDraftProgress(studentActor, 'run_sec_null_cc', 0, {
      answerText: 'x = 3',
      studentFlag: 'unsure',
      activeDeltaSec: 10,
    });
    assert.equal(resumedNullCc.answeredOnce, 1);
    assert.equal(resumedNullCc.changeCount, null, 'NULL historical change_count must NEVER be coerced to 0');
    assert.equal(resumedNullCc.studentFlag, 'unsure');
    assert.equal(resumedNullCc.activeSec, 50);

    // (c) SUBMITTED_FROZEN (sealed, awaiting release: restricted answerKey & score hidden from student)
    svc.core.create(teacherActor, 'run_sec_frozen', 's_chen', 'lock_exam_v1', 'q_old_exam_1', ['auto', 'manual'], {
      cohortId: 'cohort_exam_1',
    });
    svc.core.write(studentActor, 'run_sec_frozen', 'b_frz', { type: 'begin' });
    svc.core.write(studentActor, 'run_sec_frozen', 'att_frz_0', { type: 'attempt', i: 0, answer: 'x=3' });
    // 保留仅交第一槽的对照，封卷后第二槽不得补判，原作答和已判结果也不能变动。
    db.exec('SAVEPOINT unanswered_slot');
    try {
      svc.core.write(studentActor, 'run_sec_frozen', 'seal_frz', { type: 'seal' });
      svc.core.write(teacherActor, 'run_sec_frozen', 'g_frz_0', { type: 'grade', i: 0, epoch: 0, bp: 10000 });
      const marks = () => db.prepare('SELECT * FROM oc_marks WHERE run=? ORDER BY seq').all('run_sec_frozen');
      const original = marks();
      assert.deepEqual(original.map(m => [m.slot, m.attempt]), [[0, null], [0, original[0].seq]]);
      const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
      const before = changes();
      assert.throws(() => svc.core.write(teacherActor, 'run_sec_frozen', 'g_frz_1',
        { type: 'grade', i: 1, epoch: 0, bp: 8000 }), /INVALID_OR_DENIED/);
      assert.equal(changes(), before);
      assert.deepEqual(marks(), original);
    } finally {
      db.exec('ROLLBACK TO unanswered_slot; RELEASE unanswered_slot');
    }
    svc.core.write(studentActor, 'run_sec_frozen', 'att_frz_1', { type: 'attempt', i: 1, answer: 'step1,step2' });
    svc.core.write(studentActor, 'run_sec_frozen', 'seal_frz', { type: 'seal' });
    svc.core.write(teacherActor, 'run_sec_frozen', 'g_frz_0', { type: 'grade', i: 0, epoch: 0, bp: 10000 });
    svc.core.write(teacherActor, 'run_sec_frozen', 'g_frz_1', { type: 'grade', i: 1, epoch: 0, bp: 8000 });
    assert.deepEqual(svc.core.inspect(teacherActor, 'run_sec_frozen').slots.map(slot => slot.bp), [10000, 8000]);
    const frozenStudentView = svc.projections.assembleInteractionView(studentActor, 'run_sec_frozen');
    assert.equal(frozenStudentView.phase, 'SUBMITTED_FROZEN');
    assert.equal(frozenStudentView.score, undefined);
    assert.equal(Object.hasOwn(frozenStudentView.question, 'answerKey'), false);

    // (d) Full HTTP lifecycle on run_err_A + run_err_B + run_unrelated
    const studentJar = createSharedHostCookieJar();
    const teacherJar = createSharedHostCookieJar();
    const loginStu = await studentJar.postJson(
      svc.url,
      '/session',
      { space, id: 's_chen', password: 'global_pw_chen', credential: 'space_pw_chen' },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(loginStu.status, 200);
    assert.ok(loginStu.setCookies.some((c) => c.startsWith('__Host-ownclass_v22_sid=') && c.includes('SameSite=Lax')));

    const loginTch = await teacherJar.postJson(
      svc.url,
      '/session',
      { space, id: 't_lin', password: 'global_pw_lin', credential: 'space_pw_lin' },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(loginTch.status, 200);

    // Student course catalog hides future item `unit_future`
    const stuCatalog = await studentJar.postJson(
      svc.url,
      '/course/catalog',
      { course: 'course_alg1', nowMs: 1_800_000_000_000 },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(stuCatalog.data.tree[0].children.length, 1);
    assert.equal(stuCatalog.data.tree[0].children[0].id, 'unit_eq1');

    // Create run_err_A: offline ink CAS, unsure flag, pre-reveal attempt (4000bp), hint (exposure=2), post-reveal attempt (10000bp),
    // slot 1 post-reveal-only attempt + ordering self-review (`scoreAuto=null`!), expire -> extend -> seal!
    svc.core.create(teacherActor, 'run_err_A', 's_chen', 'lock_exam_v1', 'q_old_exam_1', ['auto', 'manual']);
    await studentJar.postJson(svc.url, '/write', { run: 'run_err_A', nonce: 'beg_A', command: { type: 'begin' } }, { 'x-forwarded-proto': 'https' });
    await studentJar.postJson(
      svc.url,
      '/draft/progress',
      { run: 'run_err_A', slot: 0, answerText: '2x = 6', studentFlag: 'unsure', activeDeltaSec: 25 },
      { 'x-forwarded-proto': 'https' },
    );

    const draftRev1 = await studentJar.postJson(
      svc.url,
      '/write',
      { run: 'run_err_A', nonce: 'ink_1', command: { type: 'draft', i: 0, layer: 'exam', rev: 0, text: 'stroke:v1' } },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(draftRev1.data.rev, 1);
    // Idempotent retry returns exact same { rev: 1 }
    const draftRetry = await studentJar.postJson(
      svc.url,
      '/write',
      { run: 'run_err_A', nonce: 'ink_1', command: { type: 'draft', i: 0, layer: 'exam', rev: 0, text: 'stroke:v1' } },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(draftRetry.data.rev, 1);
    // Stale CAS rev=0 with new nonce MUST fail 403
    const staleCas = await studentJar.postJson(
      svc.url,
      '/write',
      { run: 'run_err_A', nonce: 'ink_stale', command: { type: 'draft', i: 0, layer: 'exam', rev: 0, text: 'stroke:stale' } },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(staleCas.status, 403);

    // Slot 0 pre-reveal attempt #1 -> graded 4000bp
    await studentJar.postJson(
      svc.url,
      '/write',
      { run: 'run_err_A', nonce: 'att0_1', command: { type: 'attempt', i: 0, answer: 'x=2' } },
      { 'x-forwarded-proto': 'https' },
    );
    await teacherJar.postJson(
      svc.url,
      '/write',
      { run: 'run_err_A', nonce: 'grd0_1', command: { type: 'grade', i: 0, epoch: 0, bp: 4000 } },
      { 'x-forwarded-proto': 'https' },
    );

    // Use hint -> exposure advances to 2 -> slot 0 attempt #2 -> graded 10000bp; slot 1 attempt #1 (post-reveal only!)
    await studentJar.postJson(svc.url, '/write', { run: 'run_err_A', nonce: 'hint_A', command: { type: 'hint' } }, { 'x-forwarded-proto': 'https' });
    await studentJar.postJson(
      svc.url,
      '/write',
      { run: 'run_err_A', nonce: 'att0_2', command: { type: 'attempt', i: 0, answer: 'x=3' } },
      { 'x-forwarded-proto': 'https' },
    );
    await teacherJar.postJson(
      svc.url,
      '/write',
      { run: 'run_err_A', nonce: 'grd0_2', command: { type: 'grade', i: 0, epoch: 1, bp: 10000 } },
      { 'x-forwarded-proto': 'https' },
    );

    // Deadline expires -> attempt blocked -> teacher extends -> student submits slot 1 & seals
    await teacherJar.postJson(svc.url, '/write', { run: 'run_err_A', nonce: 'exp_A', command: { type: 'expire' } }, { 'x-forwarded-proto': 'https' });
    const blockedWhileExpired = await studentJar.postJson(
      svc.url,
      '/write',
      { run: 'run_err_A', nonce: 'att1_blocked', command: { type: 'attempt', i: 1, answer: 'step2,step1' } },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(blockedWhileExpired.status, 403);
    await teacherJar.postJson(svc.url, '/write', { run: 'run_err_A', nonce: 'ext_A', command: { type: 'extend' } }, { 'x-forwarded-proto': 'https' });
    await studentJar.postJson(
      svc.url,
      '/write',
      { run: 'run_err_A', nonce: 'att1_1', command: { type: 'attempt', i: 1, answer: 'step1,step2' } },
      { 'x-forwarded-proto': 'https' },
    );

    // While IN_PROGRESS, MCP search is frozen against answer leakage
    const mcpDuringExam = await fetch(`${svc.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer mcp_chen_token_abcdef123456',
      },
      body: JSON.stringify({ q: '方程' }),
    });
    assert.deepEqual(await mcpDuringExam.json(), []);

    await studentJar.postJson(svc.url, '/write', { run: 'run_err_A', nonce: 'seal_A', command: { type: 'seal' } }, { 'x-forwarded-proto': 'https' });
    // Duplicate seal is idempotent
    const dupSeal = await studentJar.postJson(svc.url, '/write', { run: 'run_err_A', nonce: 'seal_A', command: { type: 'seal' } }, { 'x-forwarded-proto': 'https' });
    assert.equal(dupSeal.status, 200);

    // Ordering self-review BEFORE teacher rubric: scoreAuto MUST remain null (never coerced to 0), scoreSelf = 7500!
    const selfRev = await studentJar.postJson(
      svc.url,
      '/exam/self-review',
      { run: 'run_err_A', slot: 1, bp: 7500 },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(selfRev.status, 200);
    assert.equal(selfRev.data.scoreAuto, null);
    assert.equal(selfRev.data.scoreSelf, 7500);

    const teacherRollupBeforeManual = await teacherJar.postJson(
      svc.url,
      '/exam/rollup',
      { run: 'run_err_A', slot: 1, policy: 'first_pre_reveal' },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(teacherRollupBeforeManual.data.scoreAuto, null);
    assert.equal(teacherRollupBeforeManual.data.scoreSelf, 7500);
    assert.equal(teacherRollupBeforeManual.data.isSelfAuthoredWin, true);
    assert.equal(teacherRollupBeforeManual.data.hadPostRevealOnly, true);
    assert.equal(teacherRollupBeforeManual.data.effectiveBp, 0);
    assert.equal(teacherRollupBeforeManual.data.postRevealLatestBp, 7500);

    // Teacher manual rubric grades slot 1 (5000bp) and releases run_err_A -> overall score = 0.6*10000 + 0.4*5000 = 8000bp
    await teacherJar.postJson(
      svc.url,
      '/write',
      { run: 'run_err_A', nonce: 'grd1_1', command: { type: 'grade', i: 1, epoch: 0, bp: 5000 } },
      { 'x-forwarded-proto': 'https' },
    );
    await teacherJar.postJson(svc.url, '/write', { run: 'run_err_A', nonce: 'pub_A', command: { type: 'publish' } }, { 'x-forwarded-proto': 'https' });

    // Verify all 4 rollup policies on slot 0 (pre-reveal 4000, post-reveal 10000)
    const rFirst = (await studentJar.postJson(svc.url, '/exam/rollup', { run: 'run_err_A', slot: 0, policy: 'first_attempt' }, { 'x-forwarded-proto': 'https' })).data;
    const rPre = (await studentJar.postJson(svc.url, '/exam/rollup', { run: 'run_err_A', slot: 0, policy: 'first_pre_reveal' }, { 'x-forwarded-proto': 'https' })).data;
    const rBest = (await studentJar.postJson(svc.url, '/exam/rollup', { run: 'run_err_A', slot: 0, policy: 'best_attempt' }, { 'x-forwarded-proto': 'https' })).data;
    const rLatest = (await studentJar.postJson(svc.url, '/exam/rollup', { run: 'run_err_A', slot: 0, policy: 'latest_attempt' }, { 'x-forwarded-proto': 'https' })).data;
    assert.equal(rFirst.effectiveBp, 4000);
    assert.equal(rPre.effectiveBp, 4000);
    assert.equal(rPre.hadPostRevealOnly, false);
    assert.equal(rBest.effectiveBp, 10000);
    assert.equal(rLatest.effectiveBp, 10000);

    // Prepare second released run `run_err_B` (score = 6000bp) on `q_old_exam_1` + unrelated released `run_unrelated` (score = 5000bp) on `q_other_1`
    svc.core.create(teacherActor, 'run_err_B', 's_chen', 'lock_exam_v1', 'q_old_exam_1', ['auto', 'manual']);
    svc.core.write(studentActor, 'run_err_B', 'b_B', { type: 'begin' });
    svc.core.write(studentActor, 'run_err_B', 'a_B0', { type: 'attempt', i: 0, answer: 'x=3' });
    svc.core.write(studentActor, 'run_err_B', 'a_B1', { type: 'attempt', i: 1, answer: 'step' });
    svc.core.write(studentActor, 'run_err_B', 's_B', { type: 'seal' });
    svc.core.write(teacherActor, 'run_err_B', 'g_B0', { type: 'grade', i: 0, epoch: 0, bp: 10000 });
    svc.core.write(teacherActor, 'run_err_B', 'g_B1', { type: 'grade', i: 1, epoch: 0, bp: 0 });
    svc.core.write(teacherActor, 'run_err_B', 'p_B', { type: 'publish' });

    svc.core.create(teacherActor, 'run_unrelated', 's_chen', 'lock_other_v1', 'q_other_1', ['auto']);
    svc.core.write(studentActor, 'run_unrelated', 'b_U', { type: 'begin' });
    svc.core.write(studentActor, 'run_unrelated', 'a_U0', { type: 'attempt', i: 0, answer: '4a' });
    svc.core.write(studentActor, 'run_unrelated', 's_U', { type: 'seal' });
    svc.core.write(teacherActor, 'run_unrelated', 'g_U0', { type: 'grade', i: 0, epoch: 0, bp: 0 });
    svc.core.write(teacherActor, 'run_unrelated', 'p_U', { type: 'publish' });

    // Warm caches & open an in-flight streaming output before errata
    assert.deepEqual(svc.core.read(studentActor, 'q_old_exam_1'), [8000, 6000]);
    const inFlightStream = svc.core.output(studentActor, 'q_old_exam_1', 'api');

    // 3. Stepped Consumer Errata Withdrawal Test (`撤榜`)
    svc.core.pause(true);
    svc.core.write(teacherActor, 'run_err_A', 'err_A_auto', { type: 'errata', i: 0 });

    // Before consumer drains:
    // - In-flight response aborts when re-verifying version before send
    let staleReads = 0;
    await assert.rejects(async () => {
      await inFlightStream(() => {
        staleReads += 1;
      });
    });
    // - Every outlet (api, cache, mcp, ai, zip, L4 mistake gaps, learning-pack zip) rejects stale reads (`0` stale values!)
    for (const outlet of ['api', 'cache', 'mcp', 'ai', 'zip']) {
      assert.throws(() => svc.core.output(studentActor, 'q_old_exam_1', outlet));
    }
    const staleGapRes = await studentJar.postJson(
      svc.url,
      '/facets/gaps',
      { includeCleared: true, targetKey: 'q_old_exam_1' },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(staleGapRes.status, 403);
    const stalePackRes = await studentJar.postJson(
      svc.url,
      '/pack/export',
      { course: 'course_alg1', cohort: null },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(stalePackRes.status, 403);
    assert.equal(staleReads, 0, 'Zero stale reads permitted across any outlet after errata commit');

    // - Unaffected target `q_other_1` remains 100% readable!
    assert.deepEqual(svc.core.read(studentActor, 'q_other_1'), [0]);
    const unaffectedGapRes = await studentJar.postJson(
      svc.url,
      '/facets/gaps',
      { includeCleared: true, targetKey: 'q_other_1' },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(unaffectedGapRes.status, 200);
    assert.equal(unaffectedGapRes.data[0].targetKey, 'q_other_1');

    // Single-step consumer drain -> equals full replay of ONLY `run_err_B` ([6000])
    svc.core.drain();
    assert.deepEqual(svc.core.read(studentActor, 'q_old_exam_1'), [6000]);

    // Resume synchronous consumer & measure monotonic commit-to-safe-read latency (< 500ms, zero sleep/polling)
    svc.core.pause(false);
    const samplesMs = [];
    const t0 = performance.now();
    svc.core.write(teacherActor, 'run_err_A', 'regrade_A0', { type: 'grade', i: 0, epoch: 2, bp: 5000 });
    const immediateScores = svc.core.read(studentActor, 'q_old_exam_1');
    const immediateGaps = svc.projections.readMistakeGaps(studentActor, { includeCleared: true, targetKey: 'q_old_exam_1' });
    samplesMs.push(performance.now() - t0);
    assert.deepEqual(immediateScores, [5000, 6000]);
    assert.equal(immediateGaps[0].releasedRunCount, 2);

    // Manual-only errata on `run_err_A` slot 1 does NOT unpublish, marks `needsHumanRecheck = true`
    const t1 = performance.now();
    svc.core.write(teacherActor, 'run_err_A', 'err_A_manual', { type: 'errata', i: 1 });
    const viewAfterManualErrata = svc.projections.assembleInteractionView(studentActor, 'run_err_A');
    samplesMs.push(performance.now() - t1);
    assert.equal(viewAfterManualErrata.phase, 'RELEASED');
    assert.equal(viewAfterManualErrata.needsHumanRecheck, true);

    // Direct post-release manual re-grade (`confirm`) bumps version and refolds synchronously
    const t2 = performance.now();
    svc.core.write(teacherActor, 'run_err_A', 'confirm_A1', { type: 'confirm', i: 1, epoch: 1, bp: 10000 });
    const afterConfirmScores = svc.core.read(studentActor, 'q_old_exam_1');
    samplesMs.push(performance.now() - t2);
    assert.deepEqual(afterConfirmScores, [7000, 6000]); // 0.6*5000 + 0.4*10000 = 7000
    const maxCatchupMs = Math.max(...samplesMs);
    assert.ok(maxCatchupMs < 500, `Synchronous commit-to-safe-read max latency ${maxCatchupMs.toFixed(2)}ms must be < 500ms`);

    // 4. Red-pen reflection + Wrong-practice redo anchored to updated parent Entity without merging historical attempts
    const reflectRes = await studentJar.postJson(
      svc.url,
      '/exam/reflect',
      {
        run: 'run_err_A',
        slot: 0,
        stuckAt: '移项变号',
        errorCause: '漏改负号',
        noteText: '等号两边同加 6',
        redPenInk: 'red_stroke:circle_minus_6',
      },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(reflectRes.status, 200);
    assert.equal(reflectRes.data.redLayer.rev, 1);

    // Teacher updates parent Entity `q_old_exam_1` stem; old run snapshot stays unchanged, redo run binds latest revision!
    save(db, space, 'q_old_exam_1', {
      type: 'memo',
      title: '方程综合练习',
      stemMd: '【修订版】解方程 2x - 6 = 0 并写出检验',
      answerKey: 'x = 3',
      rubricNote: '移项 -> 化一 -> 检验',
    });
    const redoRes = await studentJar.postJson(
      svc.url,
      '/exam/redo',
      { sourceRun: 'run_err_A', newRun: 'run_redo_1', useLatestRevision: true },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(redoRes.status, 200);
    assert.equal(redoRes.data.parentEntityId, 'q_old_exam_1');
    assert.ok(redoRes.data.distinctRunCountForEntity >= 3, 'Redo must create a distinct run anchored to parent Entity without merging attempts');

    const oldRunView = svc.projections.assembleInteractionView(studentActor, 'run_err_A');
    const redoRunView = svc.projections.assembleInteractionView(studentActor, 'run_redo_1');
    assert.match(oldRunView.question.stemMd, /^解方程/);
    assert.match(redoRunView.question.stemMd, /^【修订版】/);
  } finally {
    await svc.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('G5 (P1-1): Personal single-session /p, Admin backup/restore /a, and dual-port :443 V2 vs :8787 v2.2 Cookie non-interference', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-v22-g5-portals-'));
  const svc = await listen(dir, { trustProxy: true });
  try {
    await svc.enrollPersonal('p_learner', 'personal_pw_123456');
    await svc.enroll('admin_ops', 'ops_space', 'teacher', 'admin_global_pw', 'admin_space_pw');
    await svc.grantAdmin('admin_ops');

    // Shared browser cookie jar already logged into `:443` V2 (`tutor_session` + `tutor_student_session` with `Path=/`)
    const sharedBrowserJar = createSharedHostCookieJar();
    sharedBrowserJar.ingestSetCookieHeader([
      'tutor_session=v2_prod_teacher_cookie_alive; Path=/; Secure; HttpOnly; SameSite=Lax',
      'tutor_student_session=v2_prod_student_cookie_alive; Path=/; Secure; HttpOnly; SameSite=Lax',
    ]);

    // 1. `/p` single-session login over HTTPS proxy -> sets ONLY `__Host-ownclass_v22_sid`, zero shadow cookies, zero V2 mutation
    const pLogin = await sharedBrowserJar.postJson(
      svc.url,
      '/personal/session',
      { id: 'p_learner', password: 'personal_pw_123456' },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(pLogin.status, 200);
    assert.equal(pLogin.data.singleSession, true);
    assert.equal(pLogin.setCookies.length, 1);
    assert.match(pLogin.setCookies[0], /^__Host-ownclass_v22_sid=/);
    assert.equal(sharedBrowserJar.cookies.get('tutor_session')?.value, 'v2_prod_teacher_cookie_alive');
    assert.equal(sharedBrowserJar.cookies.get('tutor_student_session')?.value, 'v2_prod_student_cookie_alive');

    // Personal self-study flow works with the single `/p` Principal session (while V2 cookies ride along in `Cookie:` header!)
    const started = await sharedBrowserJar.postJson(
      svc.url,
      '/personal/self-study',
      {
        action: 'author_and_start',
        payload: {
          runId: 'prun_01',
          entityId: 'p_item_1',
          question: { type: 'memo', title: '自习', stemMd: '自习：x + 5 = 12', answerKey: '7' },
          weights: [10000],
          concepts: ['c_self_eq'],
        },
      },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(started.status, 200);
    assert.equal(started.data.view.phase, 'IN_PROGRESS');

    const finished = await sharedBrowserJar.postJson(
      svc.url,
      '/personal/self-study',
      {
        action: 'submit_and_release',
        payload: { runId: 'prun_01', slot: 0, answer: '7', bp: 0 },
      },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(finished.status, 200);
    assert.equal(finished.data.view.phase, 'RELEASED');
    assert.equal(finished.data.gaps[0].status, 'open_gap');

    // Non-admin `/p` user attempting `/admin/backup` is denied 403
    const deniedAdmin = await sharedBrowserJar.postJson(
      svc.url,
      '/admin/backup',
      { label: 'unauth' },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(deniedAdmin.status, 403);

    // Logout on `:8787` clears ONLY `__Host-ownclass_v22_sid`, leaving `:443` `tutor_session` & `tutor_student_session` 100% intact!
    const pLogout = await sharedBrowserJar.postJson(svc.url, '/logout', {}, { 'x-forwarded-proto': 'https' });
    assert.equal(pLogout.status, 200);
    assert.equal(sharedBrowserJar.cookies.has('__Host-ownclass_v22_sid'), false);
    assert.equal(sharedBrowserJar.cookies.get('tutor_session')?.value, 'v2_prod_teacher_cookie_alive');
    assert.equal(sharedBrowserJar.cookies.get('tutor_student_session')?.value, 'v2_prod_student_cookie_alive');

    // 2. `/a` Admin hot-backup (`VACUUM INTO` + HMAC manifest) & `restoreWithAuthority` replay drill
    const adminJar = createSharedHostCookieJar();
    await adminJar.postJson(
      svc.url,
      '/session',
      { space: 'ops_space', id: 'admin_ops', password: 'admin_global_pw', credential: 'admin_space_pw' },
      { 'x-forwarded-proto': 'https' },
    );
    const savedPrivate = await adminJar.postJson(
      svc.url,
      '/save',
      { text: 'admin_drill_artifact' },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(savedPrivate.status, 200);

    const bkp = await adminJar.postJson(
      svc.url,
      '/admin/backup',
      { label: 'pre-cutover-drill' },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(bkp.status, 200);
    assert.match(bkp.data.backupId, /^bkp_/);

    const restored = await adminJar.postJson(
      svc.url,
      '/admin/restore',
      { backupId: bkp.data.backupId },
      { 'x-forwarded-proto': 'https' },
    );
    assert.equal(restored.status, 200);
    assert.equal(restored.data.restored, true);
  } finally {
    await svc.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
