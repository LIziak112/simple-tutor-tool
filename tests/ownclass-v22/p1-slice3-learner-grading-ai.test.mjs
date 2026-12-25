import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { listen } from '../../apps/server/v22/server.mjs';
import { differences, saved } from './fixtures/p09-ai.mjs';

function cookieOf(res) {
  const raw = res.headers.get('set-cookie') || '';
  return raw.split(';')[0];
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!text) throw new Error(`EMPTY_JSON ${res.status} on ${url}`);
  return { status: res.status, headers: res.headers, json: JSON.parse(text) };
}

test('Slice 3: learner answering kernel, 4-layer ink + eraser tombstones, teacher red-pen grading, personal memos, outbox isolation & AI staging_proposals isolation', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'oc-v22-slice3-'));
  const app = await listen(dataDir, { port: 0 });
  try {
    // 1. Setup teacher & create student + 2-question assignment (Q1 auto choice, Q2 manual solution)
    const setupRes = await postJson(`${app.url}/portal/mutate`, {
      op: 'public.setupTeacher',
      params: { loginName: 'teacher_s3', password: 'TeacherPass#2026' },
    });
    assert.equal(setupRes.status, 200);
    const tCookie = cookieOf(setupRes);
    const tHeaders = { cookie: tCookie, 'x-portal': 'teacher' };

    const stuCreate = await postJson(
      `${app.url}/portal/mutate`,
      { op: 'teacher.createStudent', params: { displayName: '林知夏', loginName: 'zhixia_s3' } },
      tHeaders,
    );
    assert.equal(stuCreate.status, 200);
    const studentUuid = stuCreate.json.data.student.id;
    const linkToken = stuCreate.json.data.student.linkToken;

    const dslMd = [
      '---',
      'kind: practice',
      'unit: 导数综合单元',
      'topic: 导数',
      '---',
      '',
      '::::question{id=s3-q1 type=choice difficulty=2 knowledge="导数运算"}',
      '函数 $f(x)=x^2$ 在 $x=1$ 处的导数为？',
      '',
      '- [ ] 1',
      '- [x] 2',
      '- [ ] 3',
      '- [ ] 4',
      '',
      ':::solution',
      '$f\'(x)=2x$，代入得 $2$。',
      ':::',
      '::::',
      '',
      '::::question{id=s3-q2 type=solve difficulty=3 knowledge="单调性证明"}',
      '求证：$g(x)=x-\\sin x$ 在 $[0,+\\infty)$ 上单调递增。',
      '',
      ':::solution',
      '求导得 $g\'(x)=1-\\cos x \\ge 0$ 且不恒为零。',
      ':::',
      '::::',
    ].join('\n');

    const impRes = await postJson(
      `${app.url}/portal/mutate`,
      { op: 'teacher.commitImport', params: { markdown: dslMd, filename: 'deriv.md' } },
      tHeaders,
    );
    assert.equal(impRes.status, 200);
    const unitId = impRes.json.data.units[0].id;

    const asgRes = await postJson(
      `${app.url}/portal/mutate`,
      {
        op: 'teacher.createAssignment',
        params: {
          title: '导数随堂测',
          unitIds: [unitId],
          studentIds: [studentUuid],
          answerRelease: 'on_submit',
          allowPerQuestionFeedback: false,
          allowRedo: true,
        },
      },
      tHeaders,
    );
    assert.equal(asgRes.status, 200);
    const assignmentId = asgRes.json.data.assignments[0].id;

    // 2. Student logs in via passwordless link, starts assignment, writes stem annotation + scratchpad (with eraser tombstone) + formal ink
    const stuLogin = await postJson(`${app.url}/space/session`, { linkToken });
    assert.equal(stuLogin.status, 200);
    const sCookie = cookieOf(stuLogin);
    const sHeaders = { cookie: sCookie, 'x-portal': 'student' };

    const sessBefore = await fetch(`${app.url}/api/student/assignments/${assignmentId}/session`, { headers: sHeaders });
    assert.equal(sessBefore.status, 200);
    const sessBeforeJson = await sessBefore.json();
    assert.equal(sessBeforeJson.data.attempt, null);

    const startRes = await postJson(
      `${app.url}/api/student/assignments/${assignmentId}/attempt`,
      { workflowVersion: 1, feedbackMode: 'after_attempt', redo: false },
      sHeaders,
    );
    assert.equal(startRes.status, 200);
    const runId = startRes.json.data.runId;
    const attemptUuid = startRes.json.data.attemptId;
    assert.ok(runId.startsWith('run_'));

    const bootRes = await fetch(`${app.url}/api/kernel/runs/${runId}/bootstrap`, { headers: sHeaders });
    assert.equal(bootRes.status, 200);
    const bootJson = await bootRes.json();
    assert.equal(bootJson.ok, true);
    assert.equal(bootJson.value.spec.nodes.length, 2);

    // Stem annotation on node_1
    const annSave = await postJson(
      `${app.url}/api/v3/annotations/${runId}/node_1`,
      {
        expectedRevision: 0,
        mutationId: 'mut_ann_1',
        draft: { version: 1, strokes: [{ id: 'st_ann_1', color: '#1d4ed8', points: [{ x: 12, y: 18 }] }] },
      },
      sHeaders,
    );
    assert.equal(annSave.status, 200);
    assert.equal(annSave.json.value.status, 'saved');
    assert.equal(annSave.json.value.newRevision, 1);

    // Scratchpad on node_1 with active stroke AND eraser tombstone (`deleted`)
    const scratchDoc = {
      version: 1,
      markdown: '先求一阶导数 $g\'(x)$',
      ink: {
        strokes: [
          {
            id: 'scr_stroke_keep',
            tool: 'pen',
            color: 'black',
            size: 'medium',
            points: [[10, 20, 0.5], [40, 60, 0.6]],
          },
        ],
        deleted: ['scr_stroke_erased_tombstone_1'],
      },
    };
    const scrPut = await fetch(`${app.url}/api/v3/scratch-drafts/${runId}/node_1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...sHeaders },
      body: JSON.stringify({ expectedRevision: 0, mutationId: 'mut_scr_1', document: scratchDoc }),
    });
    assert.equal(scrPut.status, 200);
    const scrPutJson = await scrPut.json();
    assert.equal(scrPutJson.value.newRevision, 1);

    // Formal ink freeze on node_1
    const formalInkDoc = {
      engine: 'ink-kit',
      logicalWidth: 1000,
      strokes: [
        {
          strokeId: 'formal_keep_1',
          tool: 'pen',
          color: '#14171F',
          width: 2.5,
          points: [
            { x: 100, y: 120, pressure: 0.5, timestampMs: 1 },
            { x: 220, y: 180, pressure: 0.6, timestampMs: 12 },
          ],
        },
        {
          strokeId: 'formal_erased_1',
          tool: 'pen',
          color: '#14171F',
          width: 2.5,
          deleted: true,
          points: [{ x: 10, y: 10, pressure: 0.5, timestampMs: 2 }],
        },
      ],
    };
    const freezeRes = await postJson(
      `${app.url}/api/kernel/artifacts/freeze`,
      { driverKey: 'ownclass.ink@1.0.0', rawContent: JSON.stringify(formalInkDoc), runId, nodeId: 'node_1' },
      sHeaders,
    );
    assert.equal(freezeRes.status, 200);
    const frozenRef = freezeRes.json.value;
    assert.equal(frozenRef.driverId, 'ownclass.ink');

    // Answer draft on node_0 (choice index "1" -> correct option "2")
    const draftPut = await fetch(`${app.url}/api/kernel/runs/${runId}/answer-drafts/node_0/slot_0`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...sHeaders },
      body: JSON.stringify({ expectedRevision: 0, value: '1', clientMutationId: 'draft_m1' }),
    });
    assert.equal(draftPut.status, 200);

    // Reload recovery verification: stem annotation, scratchpad + eraser tombstone, answer draft, and formal ink PNG/JSON all intact
    const [annReload, scrReload, draftReload, pngReload, jsonArtReload] = await Promise.all([
      fetch(`${app.url}/api/v3/annotations/${runId}/node_1`, { headers: sHeaders }).then((r) => r.json()),
      fetch(`${app.url}/api/v3/scratch-drafts/${runId}/node_1`, { headers: sHeaders }).then((r) => r.json()),
      fetch(`${app.url}/api/kernel/runs/${runId}/answer-drafts/node_0/slot_0`, { headers: sHeaders }).then((r) => r.json()),
      fetch(`${app.url}/api/kernel/artifacts/ownclass.ink/${frozenRef.artifactId}/1?runId=${runId}&nodeId=node_1&format=png`, { headers: sHeaders }),
      fetch(`${app.url}/api/kernel/artifacts/ownclass.ink/${frozenRef.artifactId}/1?runId=${runId}&nodeId=node_1`, { headers: sHeaders }).then((r) => r.json()),
    ]);
    assert.equal(annReload.value.revision, 1);
    assert.equal(scrReload.value.document.ink.strokes.length, 1);
    assert.deepEqual(scrReload.value.document.ink.deleted, ['scr_stroke_erased_tombstone_1']);
    assert.equal(draftReload.data.value, '1');
    assert.equal(pngReload.status, 200);
    assert.equal(pngReload.headers.get('content-type'), 'image/png');
    assert.equal(jsonArtReload.value.representation.strokeCount, 1); // deleted stroke excluded from active strokeCount!

    // 3. Student delivers node_0 (choice '1' -> option '2') and node_1 (formal ink artifact_ref), then seals assignment
    const sub0 = await postJson(
      `${app.url}/api/kernel/runs/${runId}/commands`,
      {
        kind: 'submit_delivery',
        runId,
        nodeId: 'node_0',
        operationId: 'sub_op_0',
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: 'slot_0', payload: { kind: 'scalar', value: '1' } }],
      },
      sHeaders,
    );
    assert.equal(sub0.status, 200, JSON.stringify(sub0.json));

    const sub1 = await postJson(
      `${app.url}/api/kernel/runs/${runId}/commands`,
      {
        kind: 'submit_delivery',
        runId,
        nodeId: 'node_1',
        operationId: 'sub_op_1',
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: 'slot_0', payload: { kind: 'artifact_ref', ref: frozenRef } }],
      },
      sHeaders,
    );
    assert.equal(sub1.status, 200);

    const sealRes = await postJson(`${app.url}/api/student/assignments/${assignmentId}/submit`, { runId }, sHeaders);
    assert.equal(sealRes.status, 200);
    assert.ok(sealRes.json.data.submittedAt);

    // 4. Teacher opens /t/data/pending, sees Q2 with ink & scratchpad, adds red-pen annotation & marks Q2 incorrect
    const pendingRes = await postJson(`${app.url}/portal/query`, { op: 'teacher.pendingMarks', params: {} }, tHeaders);
    assert.equal(pendingRes.status, 200);
    assert.equal(pendingRes.json.data.marks.length, 1);
    const markCard = pendingRes.json.data.marks[0];
    assert.equal(markCard.questionId, 's3-q2');
    assert.ok(markCard.ink?.pngUrl.includes(frozenRef.artifactId));
    assert.equal(markCard.hasScratch, true);

    const redPenRes = await postJson(
      `${app.url}/api/v3/annotations/${runId}/node_1`,
      {
        expectedRevision: 0,
        mutationId: 'mut_redpen_1',
        draft: { version: 1, strokes: [{ id: 'red_1', color: '#dc2626', points: [{ x: 55, y: 65 }] }] },
      },
      tHeaders,
    );
    assert.equal(redPenRes.status, 200);

    const gradeCmd = await postJson(
      `${app.url}/api/kernel/runs/${runId}/commands`,
      {
        kind: 'record_verdict',
        action: 'assert',
        operationId: 'grade_op_1',
        runId,
        target: {
          scope: 'slot',
          deliveryId: markCard.deliveryId,
          slotId: markCard.slotId,
          unitId: markCard.targetUnitId,
        },
        lane: 'manual',
        expectedRevision: 'append_only',
        outcome: 'incorrect',
        score: 0,
        rationale: '需补充说明等号仅在孤立点成立',
      },
      tHeaders,
    );
    assert.equal(gradeCmd.status, 200);
    assert.ok(gradeCmd.json.value.fact.factId);

    const pendingAfter = await postJson(`${app.url}/portal/query`, { op: 'teacher.pendingMarks', params: {} }, tHeaders);
    assert.equal(pendingAfter.json.data.marks.length, 0);

    // 5. Student immediately sees graded score=50 in /s/records and s3-q2 in /s/wrong + teacher red-pen in phase=correction
    const stuRecs = await postJson(`${app.url}/portal/query`, { op: 'student.records', params: {} }, sHeaders);
    assert.equal(stuRecs.json.data.records.length, 1);
    assert.equal(stuRecs.json.data.records[0].status, 'graded');
    assert.equal(stuRecs.json.data.records[0].score, 50);

    const stuWrong = await postJson(`${app.url}/portal/query`, { op: 'student.wrongQuestions', params: { includeResolved: true } }, sHeaders);
    assert.equal(stuWrong.json.data.questions.length, 1);
    assert.equal(stuWrong.json.data.questions[0].questionId, 's3-q2');
    assert.equal(stuWrong.json.data.questions[0].wrongCount, 1);

    const stuRedView = await fetch(`${app.url}/api/v3/annotations/${runId}/node_1?phase=correction`, { headers: sHeaders }).then((r) => r.json());
    assert.equal(stuRedView.value.draft.strokes[0].id, 'red_1');
    assert.equal(stuRedView.value.historical.strokes[0].id, 'st_ann_1');

    // 6. Personal-space memos CRUD, media upload/download, sharing to teacher & stale upload tombstone protection
    const memoClientId = randomUUID();
    const memoCreate = await postJson(
      `${app.url}/portal/mutate`,
      {
        op: 'student.createTextMemo',
        params: {
          account: studentUuid,
          input: { clientId: memoClientId, text: '记住单调性驻点不恒为零的写法', tags: ['易错', '复习'] },
        },
      },
      sHeaders,
    );
    assert.equal(memoCreate.status, 200);
    const memoId = memoCreate.json.data.id;

    // Cross-account outbox header must be rejected with 409 MEMO_OUTBOX_ACCOUNT_CHANGED
    const badAccMemo = await postJson(
      `${app.url}/portal/mutate`,
      {
        op: 'student.createTextMemo',
        params: {
          account: randomUUID(),
          input: { clientId: randomUUID(), text: '跨账号残留队列' },
        },
      },
      sHeaders,
    );
    assert.equal(badAccMemo.status, 409);
    assert.equal(badAccMemo.json.error, 'MEMO_OUTBOX_ACCOUNT_CHANGED');

    // Share memo with teacher -> teacher sees it in teacher.sharedMemos
    const shareState = await postJson(`${app.url}/portal/query`, { op: 'student.memoShareState', params: { memoId } }, sHeaders);
    const teacherUuid = shareState.json.data.availableTeacherId;
    assert.ok(teacherUuid);
    const doShare = await postJson(
      `${app.url}/portal/mutate`,
      { op: 'student.shareMemo', params: { id: memoId, teacherId: teacherUuid } },
      sHeaders,
    );
    assert.equal(doShare.status, 200);
    const tSharedMemos = await postJson(
      `${app.url}/portal/query`,
      { op: 'teacher.sharedMemos', params: { studentId: studentUuid } },
      tHeaders,
    );
    assert.equal(tSharedMemos.json.data.memos.length, 1);
    assert.equal(tSharedMemos.json.data.memos[0].text, '记住单调性驻点不恒为零的写法');

    // Delete memo -> stale offline re-upload with same clientId must return 409 MEMO_STALE_UPLOAD
    const delMemo = await postJson(`${app.url}/portal/mutate`, { op: 'student.deleteMemo', params: { id: memoId } }, sHeaders);
    assert.equal(delMemo.status, 200);
    const staleReplay = await postJson(
      `${app.url}/portal/mutate`,
      {
        op: 'student.createTextMemo',
        params: { account: studentUuid, input: { clientId: memoClientId, text: '离线重放旧随笔' } },
      },
      sHeaders,
    );
    assert.equal(staleReplay.status, 409);
    assert.equal(staleReplay.json.error, 'MEMO_STALE_UPLOAD');

    // 7. Scoped Event Outbox (INV-OUTBOX-4): valid owner accepted, mismatched owner rejected 403
    const evId = randomUUID();
    const outboxOk = await postJson(
      `${app.url}/api/student/events/deliver`,
      {
        events: [{ type: 'lecture_open', clientTs: Date.now(), payload: {} }],
        delivery: { ownerId: studentUuid, lectureId: 'lec_1', eventIds: [evId] },
      },
      sHeaders,
    );
    assert.equal(outboxOk.status, 200);
    assert.deepEqual(outboxOk.json.data.acknowledgedIds, [evId]);

    const outboxCross = await postJson(
      `${app.url}/api/student/events/deliver`,
      {
        events: [{ type: 'lecture_open', clientTs: Date.now(), payload: {} }],
        delivery: { ownerId: randomUUID(), lectureId: 'lec_1', eventIds: [randomUUID()] },
      },
      sHeaders,
    );
    assert.equal(outboxCross.status, 403);

    // 8. AI Companion & staging_proposals_v22 strict isolation (INV-AI-8)
    // 同一学生的另一场开放练习，题号沿用原题。先明确开场，再记录业务表基线。
    const practice = { cohortId: randomUUID(), lockId: 'lock_s3_open', entityId: 'entity_s3_open' };
    const practiceRun = 'run_s3_open';
    const opened = await postJson(`${app.url}/teacher/author`, {
      entities: [{ id: practice.entityId, descriptor: {
        type: 'lecture', title: '单调性练习', stemMd: '导数练习',
        questions: [{ id: 's3-q2', type: 'response', stemMd: '证明函数 g 在指定区间上单调递增。' }],
      } }],
      locks: [{ lockId: practice.lockId, entityId: practice.entityId, weights: [10000] }],
      cohorts: [{ ...practice, policy: { disclosure: 'on_cohort_release', aiAssistance: 'open' } }],
      runs: [{ ...practice, studentId: studentUuid, runId: practiceRun, kinds: ['manual'] }],
    }, tHeaders);
    assert.equal(opened.status, 200);
    assert.deepEqual(opened.json.createdRuns, [practiceRun]);
    const started = await postJson(`${app.url}/api/student/assignments/${practice.cohortId}/attempt`,
      { feedbackMode: 'after_attempt' }, sHeaders);
    assert.equal(started.status, 200);
    assert.equal(started.json.data.runId, practiceRun);
    const practiceAttempt = started.json.data.attemptId;
    assert.ok(practiceAttempt);
    assert.notEqual(practiceAttempt, attemptUuid);
    const practiceBoot = await fetch(`${app.url}/api/kernel/runs/${practiceRun}/bootstrap`, { headers: sHeaders });
    assert.equal(practiceBoot.status, 200);
    const questionId = (await practiceBoot.json()).value.publicItems[0].publicPayload.id;
    assert.equal(questionId, 's3-q2');
    const countTable = (tbl) => app.db.prepare(`SELECT COUNT(*) AS c FROM ${tbl}`).get().c;
    const beforeCounts = {
      proposals: countTable('staging_proposals_v22'),
      events: countTable('causal_events'),
      marks: countTable('oc_marks'),
      entities: countTable('entities'),
      edges: countTable('knowledge_edges'),
    };

    const connRes = await postJson(
      `${app.url}/portal/mutate`,
      { op: 'student.createAiConnection', params: { channel: 'mcp', isDefault: true } },
      sHeaders,
    );
    assert.equal(connRes.status, 200);
    assert.ok(connRes.json.data.credential.token.startsWith('oc_stu_mcp_'));

    const ask = attemptId => postJson(
      `${app.url}/portal/mutate`,
      {
        op: 'student.createAiTask',
        params: {
          attemptId,
          questionId,
          question: '为什么 g\'(x) >= 0 还需要说明不恒等于 0？',
          channel: 'mcp',
          materials: { annotation: true, draft: true, formalInk: true },
          mutationId: 'ai_mut_1',
        },
      },
      sHeaders,
    );
    // 已交卷且未授权伴学，拒绝后连同任务、提案和作答事实均保持不变。
    const beforeDenied = saved(app);
    assert.equal((await ask(attemptUuid)).status, 403);
    assert.deepEqual(differences(app, beforeDenied), []);
    const aiTaskRes = await ask(practiceAttempt);
    assert.equal(aiTaskRes.status, 200);
    assert.equal(aiTaskRes.json.data.status, 'created');
    assert.equal(aiTaskRes.json.data.attemptId, practiceAttempt);
    assert.equal(aiTaskRes.json.data.questionId, questionId);
    assert.equal(aiTaskRes.json.data.beforeSubmit, true);
    assert.equal(aiTaskRes.json.data.modeAtSend, 'open_study');
    assert.equal(countTable('staging_proposals_v22'), beforeCounts.proposals + 1);

    const prevRev = await postJson(
      `${app.url}/portal/query`,
      { op: 'student.aiAttemptReviewPreview', params: { attemptId: attemptUuid } },
      sHeaders,
    );
    assert.equal(prevRev.status, 200);
    const revCreate = await postJson(
      `${app.url}/portal/mutate`,
      {
        op: 'student.createAiAttemptReview',
        params: {
          attemptId: attemptUuid,
          mutationId: 'rev_mut_1',
          expectedPreviewVersion: prevRev.json.data.opaquePreviewVersion,
          purpose: '帮我总结本次导数测验的薄弱环节',
          channel: 'mcp',
        },
      },
      sHeaders,
    );
    assert.equal(revCreate.status, 200);
    assert.equal(revCreate.json.data.created, true);
    assert.equal(revCreate.json.data.task.attemptId, attemptUuid);

    assert.equal(countTable('staging_proposals_v22'), beforeCounts.proposals + 2);
    assert.equal(countTable('causal_events'), beforeCounts.events);
    assert.equal(countTable('oc_marks'), beforeCounts.marks);
    assert.equal(countTable('entities'), beforeCounts.entities);
    assert.equal(countTable('knowledge_edges'), beforeCounts.edges);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Slice 4 regression: student.lectures projects migrated/imported lecture entities with publicSlot topic without error', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'oc-v22-s4-lec-'));
  const app = await listen(dataDir, { port: 0 });
  try {
    const setupRes = await postJson(`${app.url}/portal/mutate`, {
      op: 'public.setupTeacher',
      params: { loginName: 'teacher_lec', password: 'TeacherPass#2026' },
    });
    assert.equal(setupRes.status, 200);
    const tHeaders = { cookie: cookieOf(setupRes), 'x-portal': 'teacher' };

    const stuCreate = await postJson(
      `${app.url}/portal/mutate`,
      { op: 'teacher.createStudent', params: { displayName: '陈默', loginName: 'chenmo_lec' } },
      tHeaders,
    );
    assert.equal(stuCreate.status, 200);

    const lecMd = [
      '---',
      'kind: lecture',
      'title: 一元二次不等式精讲',
      'topic: 不等式',
      '---',
      '',
      '# 一元二次不等式',
      '',
      '判别式 $\\Delta = b^2 - 4ac$。',
    ].join('\n');
    const impLec = await postJson(
      `${app.url}/portal/mutate`,
      { op: 'teacher.commitImport', params: { markdown: lecMd, filename: 'ineq-lecture.md' } },
      tHeaders,
    );
    assert.equal(impLec.status, 200);

    const stuLogin = await postJson(`${app.url}/space/session`, {
      linkToken: stuCreate.json.data.student.linkToken,
    });
    assert.equal(stuLogin.status, 200);
    const sHeaders = { cookie: cookieOf(stuLogin), 'x-portal': 'student' };

    const lecQuery = await postJson(
      `${app.url}/portal/query`,
      { op: 'student.lectures', params: {} },
      sHeaders,
    );
    assert.equal(lecQuery.status, 200);
    assert.equal(lecQuery.json.ok, true);
    assert.equal(lecQuery.json.data.lectures.length, 1);
    assert.equal(lecQuery.json.data.lectures[0].title, '一元二次不等式精讲');
    assert.equal(lecQuery.json.data.lectures[0].topic, '不等式');
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
