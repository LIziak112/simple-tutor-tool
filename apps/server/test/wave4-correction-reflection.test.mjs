import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import Database from 'better-sqlite3';
import {
  studentNotebookDataSchema,
  studentQuestionReviewFactsSchema,
} from '@tutor/contract';
import {
  ensureQuestionLearningSchema,
  hasQuestionCorrection,
  readQuestionCorrection,
  saveQuestionCorrection,
} from '../dist/host-question-learning.js';
import { createV3TestServer } from '../../../tests/harness/in-process-v3-server.mjs';

const INITIAL_ISO = '2026-12-13T09:00:00.000Z';

const SAMPLE_UNIT_MD = `---
kind: practice
unit: wave4_reflection_unit
title: Wave 4 结构化订正反思契约测试卷
---

::::question{id=w4_q1 type=choice difficulty=2 knowledge="一元一次方程"}
解方程 $2x - 4 = 0$，得 $x =$
- [x] 2
- [ ] -2

:::solution
移项得 $2x = 4$，两边同除以 $2$ 得 $x = 2$。
:::
::::
`;

test('B-D6 SQLite migration: upgrades pre-existing 6-column host_question_corrections idempotently and preserves legacy plain-text rows cleanly', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());

  // 模拟旧版 6 列快照表并写入历史纯文本订正笔记
  db.exec(`
    CREATE TABLE host_question_corrections (
      namespace_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      text TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(namespace_id, run_id, node_id)
    );
  `);
  db.prepare(
    'INSERT INTO host_question_corrections(namespace_id, run_id, node_id, text, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('ns_1', 'run_legacy', 'node_1', '旧版纯文本错因记录', 2, '2026-12-12T10:00:00.000Z');

  // 连续执行两次 schema 初始化验证列迁移完全幂等
  ensureQuestionLearningSchema(db);
  ensureQuestionLearningSchema(db);

  const cols = db.pragma('table_info(host_question_corrections)').map((c) => c.name);
  assert.ok(cols.includes('stuck_at'), 'must migrate stuck_at column');
  assert.ok(cols.includes('error_cause'), 'must migrate error_cause column');
  assert.ok(cols.includes('note_body'), 'must migrate note_body column');

  const scope = { namespaceId: 'ns_1', runId: 'run_legacy', nodeId: 'node_1' };
  assert.equal(hasQuestionCorrection(db, scope), true);
  assert.deepEqual(readQuestionCorrection(db, scope), {
    text: '旧版纯文本错因记录',
    revision: 2,
    updatedAt: '2026-12-12T10:00:00.000Z',
  });

  // 结构化写入 -> 连续原样重存不重复前缀 -> 清空后保留递增 revision 且 hasQuestionCorrection 为 false
  assert.equal(
    saveQuestionCorrection(
      db,
      scope,
      { text: '下次先标符号', stuckAt: '移项变号', errorCause: '计算跳步出错' },
      2,
      '2026-12-13T09:05:00.000Z',
    ),
    true,
  );
  const afterStructured = readQuestionCorrection(db, scope);
  assert.deepEqual(afterStructured, {
    text: '【卡点】移项变号\n【错因】计算跳步出错\n【笔记】下次先标符号',
    stuckAt: '移项变号',
    errorCause: '计算跳步出错',
    note: '下次先标符号',
    revision: 3,
    updatedAt: '2026-12-13T09:05:00.000Z',
  });

  assert.equal(
    saveQuestionCorrection(
      db,
      scope,
      {
        text: afterStructured.text,
        stuckAt: afterStructured.stuckAt,
        errorCause: afterStructured.errorCause,
      },
      3,
      '2026-12-13T09:06:00.000Z',
    ),
    true,
  );
  const afterResave = readQuestionCorrection(db, scope);
  assert.equal(afterResave?.revision, 4);
  assert.equal(afterResave?.text, '【卡点】移项变号\n【错因】计算跳步出错\n【笔记】下次先标符号');

  assert.equal(
    saveQuestionCorrection(
      db,
      scope,
      { text: '', stuckAt: '', errorCause: '' },
      4,
      '2026-12-13T09:07:00.000Z',
    ),
    true,
  );
  assert.equal(hasQuestionCorrection(db, scope), false);
  assert.deepEqual(readQuestionCorrection(db, scope), {
    text: '',
    stuckAt: '',
    errorCause: '',
    note: '',
    revision: 5,
    updatedAt: '2026-12-13T09:07:00.000Z',
  });

  // [F1 & R2-F3] 直接调用 saveQuestionCorrection 若结构化或非结构化单栏超出读契约上限必须在写库前抛错，严禁污染已有 revision=5 行
  assert.throws(() =>
    saveQuestionCorrection(
      db,
      scope,
      { text: '笔'.repeat(8500), stuckAt: '卡'.repeat(2000), errorCause: '错'.repeat(2000) },
      5,
      '2026-12-13T09:08:00.000Z',
    ),
  );
  assert.throws(() =>
    saveQuestionCorrection(db, scope, '笔'.repeat(9000), 5, '2026-12-13T09:08:30.000Z'),
  );
  assert.equal(readQuestionCorrection(db, scope)?.revision, 5);

  // [R2-F4] 直接传入 Number.MAX_SAFE_INTEGER 时先走 CAS 版本比对返回 false，绝不触发 expectedRevision + 1 抛未捕获 ZodError
  assert.equal(
    saveQuestionCorrection(db, scope, { text: '测试溢出保护' }, Number.MAX_SAFE_INTEGER, '2026-12-13T09:09:00.000Z'),
    false,
  );
  assert.equal(readQuestionCorrection(db, scope)?.revision, 5);

  // [R2-F2] 已存卡点内含 \n【笔记】 时，通过省略 note 的 3 字段载荷把 stuckAt 改为「新卡点」，必须保留原 note 绝不混入旧【卡点】块
  assert.equal(
    saveQuestionCorrection(
      db,
      scope,
      { text: '', stuckAt: '旧卡点\n【笔记】卡点附注', errorCause: '旧错因', note: '原补充笔记' },
      5,
      '2026-12-13T09:10:00.000Z',
    ),
    true,
  );
  const rev6 = readQuestionCorrection(db, scope);
  assert.equal(rev6?.revision, 6);
  assert.equal(
    saveQuestionCorrection(
      db,
      scope,
      { text: rev6.text, stuckAt: '新卡点', errorCause: rev6.errorCause },
      6,
      '2026-12-13T09:11:00.000Z',
    ),
    true,
  );
  assert.deepEqual(readQuestionCorrection(db, scope), {
    text: '【卡点】新卡点\n【错因】旧错因\n【笔记】原补充笔记',
    stuckAt: '新卡点',
    errorCause: '旧错因',
    note: '原补充笔记',
    revision: 7,
    updatedAt: '2026-12-13T09:11:00.000Z',
  });

  // [R4-F4] 4 字段纯笔记保存后：expectedRevision=0 幂等重试返回 true（不论 1 字段或 4 字段），且 1 字段未改动保存不额外递增 revision
  const r4Scope = { namespaceId: 'ns_1', runId: 'run_r4_f4', nodeId: 'node_r4' };
  const teacherNote = '老师讲评：\n【卡点】辅助线没画';
  assert.equal(
    saveQuestionCorrection(
      db,
      r4Scope,
      { text: teacherNote, stuckAt: '', errorCause: '', note: teacherNote },
      0,
      '2026-12-13T09:12:00.000Z',
    ),
    true,
  );
  assert.equal(readQuestionCorrection(db, r4Scope)?.text, teacherNote);
  assert.equal(readQuestionCorrection(db, r4Scope)?.revision, 1);
  assert.equal(
    saveQuestionCorrection(db, r4Scope, { text: teacherNote }, 0, '2026-12-13T09:12:05.000Z'),
    true,
  );
  assert.equal(
    saveQuestionCorrection(db, r4Scope, { text: teacherNote }, 1, '2026-12-13T09:12:10.000Z'),
    true,
  );
  assert.equal(readQuestionCorrection(db, r4Scope)?.revision, 1);
  assert.equal(readQuestionCorrection(db, r4Scope)?.note, teacherNote);
});

test('B-D6 HTTP E2E: PUT/GET review-facts & student notebook round-trip structured stuckAt/errorCause idempotently, enforce anti-leakage before release, and clear cleanly', async (t) => {
  let nowMs = Date.parse(INITIAL_ISO);
  const clock = {
    nowIso: () => new Date(nowMs).toISOString(),
    monotonicMs: () => nowMs,
  };
  const srv = createV3TestServer({ prefix: 'wave4-reflection-', clock });
  await srv.restart();
  t.after(() => srv.dispose());

  async function rawFetch(cookie, url, { method = 'GET', body, portal } = {}) {
    const inferredPortal = portal ?? (cookie.includes('student') ? 'student' : 'teacher');
    return srv.fetch(url, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        'x-portal': inferredPortal,
      },
      ...(body !== undefined ? { body } : {}),
    });
  }

  async function jsonReq(cookie, url, data, expectedStatus = 200, method) {
    const res = await rawFetch(cookie, url, {
      method: method ?? (data === undefined ? 'GET' : 'POST'),
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    const text = await res.text();
    const parsed = JSON.parse(text);
    assert.equal(res.status, expectedStatus, `${url} -> ${res.status}: ${text}`);
    return parsed.data ?? parsed.value;
  }

  const setupRes = await rawFetch('', '/api/public/teacher/setup', {
    method: 'POST',
    body: JSON.stringify({
      loginName: 'teacher_w4',
      password: 'Synthetic-Only-Password-123!',
    }),
  });
  assert.equal(setupRes.status, 201);
  const teacherCookie = setupRes.headers.get('set-cookie').split(';')[0];

  const createdStu = await jsonReq(
    teacherCookie,
    '/api/teacher/students',
    { displayName: '学生小周' },
    201,
  );
  const stuLoginRes = await rawFetch('', `/api/public/s/${encodeURIComponent(createdStu.linkToken)}`, {
    portal: 'student',
  });
  assert.equal(stuLoginRes.status, 200);
  const studentCookie = stuLoginRes.headers.get('set-cookie').split(';')[0];

  const imported = await jsonReq(teacherCookie, '/api/teacher/import/commit', {
    markdown: SAMPLE_UNIT_MD,
  });

  // 创建截止后公布（after_due）作业，验证未到截止时间前防泄露与 canCorrect=false 门禁
  const dueAtIso = '2026-12-13T12:00:00.000Z';
  const createdAsgs = await jsonReq(
    teacherCookie,
    '/api/teacher/assignments',
    {
      operationId: randomUUID(),
      title: 'Wave4 截止后公布作业',
      unitIds: [imported.unitId],
      studentIds: [createdStu.student.id],
      unitGrouping: 'merged',
      allowPerQuestionFeedback: false,
      allowRedo: false,
      answerRelease: 'after_due',
      dueAt: dueAtIso,
    },
    201,
  );
  const assignment = createdAsgs.assignments[0];

  const startedAttempt = await jsonReq(
    studentCookie,
    `/api/student/assignments/${assignment.id}/attempt`,
    {},
  );
  const started = {
    runId: startedAttempt.runId,
    attemptId: startedAttempt.attempt?.id ?? (await jsonReq(studentCookie, '/api/student/records')).records[0].attemptId,
  };
  const boot = await jsonReq(studentCookie, `/api/kernel/runs/${started.runId}/bootstrap`);
  const qNode = boot.spec.nodes[0];
  const slotId = qNode.slots[0].slotId;

  // 提交错误答案 'B' 并交卷（此时尚在 dueAt 之前）
  await jsonReq(studentCookie, `/api/kernel/runs/${started.runId}/commands`, {
    kind: 'submit_delivery',
    runId: started.runId,
    nodeId: qNode.nodeId,
    operationId: 'op_w4_sub_1',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId, payload: { kind: 'scalar', value: JSON.stringify({ kind: 'choice', index: 1 }) } }],
  });
  await jsonReq(studentCookie, `/api/student/assignments/${assignment.id}/submit`, {
    runId: started.runId,
  });

  // 防泄露断言：截止前 GET /bootstrap、/review-facts 与 /notebook 均严禁泄露答案/详解，且拒绝订正写入
  const unreleasedBoot = await jsonReq(studentCookie, `/api/kernel/runs/${started.runId}/bootstrap`);
  assert.equal(unreleasedBoot.initialView.nodes[qNode.nodeId].feedback, undefined);
  assert.equal(JSON.stringify(unreleasedBoot).includes('两边同除以'), false);

  const unreleasedFacts = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  );
  assert.equal(unreleasedFacts.questions[0]?.canCorrect, false);
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    { kind: 'correction', text: '提前试写', stuckAt: '移项', expectedRevision: 0 },
    409,
    'PUT',
  );

  // 推进时钟跨过 dueAt 公布成绩
  nowMs = Date.parse('2026-12-13T12:05:00.000Z');
  const releasedFacts0 = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  );
  assert.equal(releasedFacts0.questions[0]?.canCorrect, true);
  const questionKey = releasedFacts0.questions[0]?.questionKey ?? 'w4_q1';

  // 1) 结构化保存卡点 + 错因 + 补充笔记
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      text: '移项时先圈出前面的负号',
      stuckAt: '移项变号步骤',
      errorCause: '审题漏条件、计算跳步出错',
      expectedRevision: 0,
    },
    200,
    'PUT',
  );

  // 2) 连续 3 次用已合成 text 编辑/重存，验证零重复前缀且 revision 严格递增 1 -> 2 -> 3 -> 4
  for (let rev = 1; rev <= 3; rev += 1) {
    const cur = studentQuestionReviewFactsSchema.parse(
      await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
    ).questions[0]?.correction;
    assert.ok(cur);
    assert.equal(cur.revision, rev);
    assert.equal(
      cur.text,
      '【卡点】移项变号步骤\n【错因】审题漏条件、计算跳步出错\n【笔记】移项时先圈出前面的负号',
    );
    await jsonReq(
      studentCookie,
      `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
      {
        kind: 'correction',
        text: cur.text,
        stuckAt: cur.stuckAt,
        errorCause: cur.errorCause,
        expectedRevision: cur.revision,
      },
      200,
      'PUT',
    );
  }

  // 3) 校验题目笔记本跨卷接口原样携带合成 text 及结构化 stuckAt / errorCause
  const notebook1 = studentNotebookDataSchema.parse(
    await jsonReq(studentCookie, `/api/student/notebook/questions/${encodeURIComponent(questionKey)}`),
  );
  assert.equal(notebook1.rounds.length, 1);
  assert.equal(
    notebook1.rounds[0]?.correctionNote?.text,
    '【卡点】移项变号步骤\n【错因】审题漏条件、计算跳步出错\n【笔记】移项时先圈出前面的负号',
  );
  assert.equal(notebook1.rounds[0]?.correctionNote?.stuckAt, '移项变号步骤');
  assert.equal(notebook1.rounds[0]?.correctionNote?.errorCause, '审题漏条件、计算跳步出错');
  assert.equal(notebook1.rounds[0]?.correctionNote?.revision, 4);

  // 4) 旧版纯文本调用（不带 stuckAt/errorCause 键）自动清空旧结构化列并保存纯文本
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      text: '旧方式纯文本覆盖',
      expectedRevision: 4,
    },
    200,
    'PUT',
  );
  const legacyFacts = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  );
  assert.equal(legacyFacts.questions[0]?.correction?.text, '旧方式纯文本覆盖');
  assert.equal(legacyFacts.questions[0]?.correction?.stuckAt, undefined);
  assert.equal(legacyFacts.questions[0]?.correction?.errorCause, undefined);
  assert.equal(legacyFacts.questions[0]?.correction?.revision, 5);

  // 5) 三栏全清空：递增 revision 到 6，且题目笔记本回退为 correctionNote: null
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      text: '',
      stuckAt: '',
      errorCause: '',
      expectedRevision: 5,
    },
    200,
    'PUT',
  );
  const clearedFacts = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  );
  assert.equal(clearedFacts.questions[0]?.correction?.text, '');
  assert.equal(clearedFacts.questions[0]?.correction?.revision, 6);

  const notebookCleared = studentNotebookDataSchema.parse(
    await jsonReq(studentCookie, `/api/student/notebook/questions/${encodeURIComponent(questionKey)}`),
  );
  assert.equal(notebookCleared.rounds[0]?.correctionNote, null);

  // 6) [F1] 2000 + 2000 + 4100（合成 8114 > 8100）正常写入、读回非 null 且后续 expectedRevision: 7 不锁死 409
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      stuckAt: '卡'.repeat(2000),
      errorCause: '错'.repeat(2000),
      text: '笔'.repeat(4100),
      expectedRevision: 6,
    },
    200,
    'PUT',
  );
  const f1Facts = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  );
  assert.equal(f1Facts.questions[0]?.correction?.revision, 7);
  assert.equal(f1Facts.questions[0]?.correction?.text.length, 8114);

  // 超上限合成载荷在 HTTP 入口返回 400 VALIDATION_ERROR，绝不污染第 7 版记录
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      stuckAt: '卡'.repeat(2000),
      errorCause: '错'.repeat(2000),
      text: '笔'.repeat(8500),
      expectedRevision: 7,
    },
    400,
    'PUT',
  );

  // 7) [F2] 内含 \n【笔记】 / \n【卡点】 / \n【错因】 的结构化记录连续保存 + 清空单栏零复制、零串栏、零复活
  const stuckWithMarker = '第一步去分母\n【笔记】常数项漏乘';
  for (const rev of [7, 8]) {
    await jsonReq(
      studentCookie,
      `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
      {
        kind: 'correction',
        text: '',
        stuckAt: stuckWithMarker,
        errorCause: '计算跳步出错',
        note: '下次全打括号',
        expectedRevision: rev,
      },
      200,
      'PUT',
    );
  }
  const f2AfterTwoSaves = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  ).questions[0]?.correction;
  assert.equal(f2AfterTwoSaves?.revision, 9);
  assert.equal(f2AfterTwoSaves?.stuckAt, stuckWithMarker);
  assert.equal(f2AfterTwoSaves?.note, '下次全打括号');

  const noteWithHeaders = '老师讲评：\n【卡点】辅助线没画\n【错因】漏看直角条件';
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      text: '',
      stuckAt: '',
      errorCause: '',
      note: noteWithHeaders,
      expectedRevision: 9,
    },
    200,
    'PUT',
  );
  const f2NoteOnly = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  ).questions[0]?.correction;
  assert.equal(f2NoteOnly?.revision, 10);
  assert.equal(f2NoteOnly?.stuckAt, '');
  assert.equal(f2NoteOnly?.errorCause, '');
  assert.equal(f2NoteOnly?.note, noteWithHeaders);

  // 8) [R2-F2] HTTP 3 字段载荷（不传 note，传 text: rev.text）修改 stuckAt/errorCause：绝不把旧【卡点】/【错因】重复拼入 note
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      text: '原补充笔记',
      stuckAt: '旧卡点',
      errorCause: '旧错因',
      expectedRevision: 10,
    },
    200,
    'PUT',
  );
  const r2Rev11 = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  ).questions[0]?.correction;
  assert.equal(r2Rev11?.revision, 11);
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      text: r2Rev11.text,
      stuckAt: '新卡点',
      errorCause: r2Rev11.errorCause,
      expectedRevision: 11,
    },
    200,
    'PUT',
  );
  const r2Rev12 = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  ).questions[0]?.correction;
  assert.equal(r2Rev12?.revision, 12);
  assert.equal(r2Rev12?.stuckAt, '新卡点');
  assert.equal(r2Rev12?.errorCause, '旧错因');
  assert.equal(r2Rev12?.note, '原补充笔记');
  assert.equal(r2Rev12?.text, '【卡点】新卡点\n【错因】旧错因\n【笔记】原补充笔记');

  // 9) [R2-F3] 非结构化 9000 字纯文本 PUT 在入口即返回 400 VALIDATION_ERROR（防后续 UI 回填重存锁死），8000 字纯文本正常 200
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      text: '笔'.repeat(9000),
      expectedRevision: 12,
    },
    400,
    'PUT',
  );
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      text: '笔'.repeat(8000),
      expectedRevision: 12,
    },
    200,
    'PUT',
  );

  // 10) [R2-F4] expectedRevision: Number.MAX_SAFE_INTEGER 返回 400 VALIDATION_ERROR，绝不触发 500 Internal Server Error
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      text: '测试安全整数边界',
      expectedRevision: Number.MAX_SAFE_INTEGER,
    },
    400,
    'PUT',
  );
  const afterR2Checks = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  ).questions[0]?.correction;
  assert.equal(afterR2Checks?.revision, 13);

  // 11) [R3-F1] 卡点内含 \n【笔记】 + 大载荷（1508 + 1500 + 6000）：
  //     (a) 省略 note 的 3 字段改卡点请求在 DB 读取前先通过无状态契约校验（200 OK）；
  //     (b) AttemptReviewFacts 1 字段请求修改结构化全文不会抹空 SQLite stuck_at / error_cause / note_body。
  const r3Stuck = `${'卡'.repeat(1500)}\n【笔记】附注`;
  const r3Cause = '错'.repeat(1500);
  const r3Note = '笔'.repeat(6000);
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      text: '',
      stuckAt: r3Stuck,
      errorCause: r3Cause,
      note: r3Note,
      expectedRevision: 13,
    },
    200,
    'PUT',
  );
  const r3Rev14 = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  ).questions[0]?.correction;
  assert.equal(r3Rev14?.revision, 14);

  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      text: r3Rev14.text,
      stuckAt: '新卡点\n【笔记】仍带附注',
      errorCause: r3Rev14.errorCause,
      expectedRevision: 14,
    },
    200,
    'PUT',
  );
  const r3Rev15 = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  ).questions[0]?.correction;
  assert.equal(r3Rev15?.revision, 15);
  assert.equal(r3Rev15?.stuckAt, '新卡点\n【笔记】仍带附注');
  assert.equal(r3Rev15?.errorCause, r3Cause);
  assert.equal(r3Rev15?.note, r3Note);

  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    {
      kind: 'correction',
      text: r3Rev15.text.replace('新卡点', '顶部摘要栏改卡点'),
      expectedRevision: 15,
    },
    200,
    'PUT',
  );
  const r3Rev16 = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  ).questions[0]?.correction;
  assert.equal(r3Rev16?.revision, 16);
  assert.equal(r3Rev16?.stuckAt, '顶部摘要栏改卡点\n【笔记】仍带附注');
  assert.equal(r3Rev16?.errorCause, r3Cause);
  assert.equal(r3Rev16?.note, r3Note);

  // 12) [R4-F3] 最坏转义长度 (2000 + 2000 + 8000 -> 14411 <= 15000) HTTP 端到端写入与读回完全无损
  const worstS = `a${'\n【卡点】'.repeat(399)}bbbb`;
  const worstE = `a${'\n【错因】'.repeat(399)}bbbb`;
  const worstN = `a${'\n【笔记】'.repeat(1599)}bbbb`;
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    { kind: 'correction', text: '', stuckAt: worstS, errorCause: worstE, note: worstN, expectedRevision: 16 },
    200,
    'PUT',
  );
  const r4Rev17 = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  ).questions[0]?.correction;
  assert.equal(r4Rev17?.revision, 17);
  assert.equal(r4Rev17?.text.length, 14411);
  assert.equal(r4Rev17?.stuckAt, worstS);
  assert.equal(r4Rev17?.errorCause, worstE);
  assert.equal(r4Rev17?.note, worstN);

  // 13) [R4-F4] HTTP 4 字段纯笔记零多余转义空格 + 1 字段 AttemptReviewFacts 旧版本号幂等重试(200) + 未改动 1 字段保存不升 revision + 缩进纯文本无损
  const indentedPlain = '错题小结：\n 【卡点】移项变号\n  【错因】漏乘常数项';
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    { kind: 'correction', text: indentedPlain, stuckAt: '', errorCause: '', note: indentedPlain, expectedRevision: 17 },
    200,
    'PUT',
  );
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    { kind: 'correction', text: indentedPlain, expectedRevision: 17 },
    200,
    'PUT',
  );
  await jsonReq(
    studentCookie,
    `/api/student/attempts/${started.attemptId}/review-facts/${qNode.nodeId}`,
    { kind: 'correction', text: indentedPlain, expectedRevision: 18 },
    200,
    'PUT',
  );
  const r4Rev18 = studentQuestionReviewFactsSchema.parse(
    await jsonReq(studentCookie, `/api/student/attempts/${started.attemptId}/review-facts`),
  ).questions[0]?.correction;
  assert.equal(r4Rev18?.revision, 18);
  assert.equal(r4Rev18?.text, indentedPlain);
  assert.equal(r4Rev18?.note, indentedPlain);
});
