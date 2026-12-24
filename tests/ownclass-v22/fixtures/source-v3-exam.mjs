import { randomUUID } from 'node:crypto';
import { createV3TestServer } from '../../harness/in-process-v3-server.mjs';
import { createClassroom, sampleMarkdown } from './source-v3-http.mjs';

const initialTime = '2026-11-27T12:00:00.000Z';
const partial = JSON.stringify({ kind: 'ordering', sequence: ['it-2', 'it-4'] });
const ordered = JSON.stringify({ kind: 'ordering', sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'] });
const withDistractor = JSON.stringify({ kind: 'ordering', sequence: ['it-3', 'it-2', 'it-1', 'it-5'] });
const mixedAnswers = [
  JSON.stringify({
    kind: 'matching',
    pairs: { 'slot-1': 'opt-2', 'slot-2': 'opt-1', 'slot-3': 'opt-3', 'slot-4': 'opt-4', 'slot-5': 'opt-6' },
  }),
  '正确', 'A', 'A,C',
  JSON.stringify({ kind: 'fill', values: ['4', '-7', '1/2'] }),
  JSON.stringify({ kind: 'fill', values: ['-3'] }),
  '-3', '1.4', '',
];
const scratchDocument = {
  version: 1, paperHeightLogical: 400, background: 'grid',
  ink: {
    width: 1000,
    strokes: [{
      id: 'exam_scratch_1', tool: 'pen', color: '#222222', weight: 2,
      points: [{ x: 15, y: 25, p: 0.5, t: 0 }, { x: 45, y: 65, p: 0.75, t: 20 }],
    }],
  },
};
const formalInk = {
  engine: 'atrament', logicalWidth: 1000, deleted: [],
  strokes: [{
    id: 'exam_formal_1', tool: 'pen', color: '#0f4c81', weight: 3,
    points: [{ x: 100, y: 90, p: 0.5, t: 0 }, { x: 260, y: 210, p: 0.6, t: 30 }],
  }],
};

const runPath = runId => `/api/kernel/runs/${runId}`;
const draftPath = (runId, node) => `${runPath(runId)}/answer-drafts/${node.nodeId}/${node.slots[0].slotId}`;
const scratchPath = (runId, node) => `/api/v3/scratch-drafts/${runId}/${node.nodeId}`;

async function submitPaper(student, assignmentId, boot, answers) {
  const { runId, spec, publicItems } = boot;
  for (const [index, node] of spec.nodes.entries()) {
    const { slotId, itemRef } = node.slots[0];
    const question = publicItems.find(item => item.itemId === itemRef.itemId).publicPayload;
    const command = {
      kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId: node.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId, payload: { kind: 'scalar', value: answers[index] } }],
    };
    if (question.id === 'p4-q7') {
      command.companionInk = await student.data('/api/kernel/artifacts/freeze', 'POST', {
        driverKey: 'ownclass.ink@1.0.0', runId, nodeId: node.nodeId, rawContent: formalInk,
      });
    }
    await student.data(`${runPath(runId)}/commands`, 'POST', command);
  }
  await student.data(`/api/student/assignments/${assignmentId}/submit`, 'POST', { runId });
}

async function review(actor, boot, lane, outcomes) {
  const { runId, spec } = boot;
  const view = await actor.data(`${runPath(runId)}/view`);
  for (const [index, outcome] of outcomes.entries()) {
    const node = view.nodes[spec.nodes[index].nodeId];
    const delivery = node.attempts.at(-1).deliveries.at(-1);
    const slotId = delivery.entries[0].slotId;
    const target = {
      scope: 'slot', deliveryId: delivery.factId, slotId,
      unitId: lane === 'self' ? `auto_${slotId}` : 'teacher_manual',
    };
    await actor.data(`${runPath(runId)}/commands`, 'POST', {
      kind: 'record_verdict', action: 'assert', operationId: randomUUID(), runId, lane, outcome,
      target: lane === 'manual' ? node.feedback?.unitVerdicts?.[0]?.target ?? target : target,
      ...(lane === 'self' ? { expectedRevision: 0 } : { expectedRevision: 'append_only', score: 0 }),
    });
  }
}

// 每种状态单独留一份作业。重启后仍能从同一批旧库同时读取未开、在答、待放和已放。
export async function seedExamScenes(srv, { teacher, student, studentId }) {
  const upload = async path => (await teacher.data('/api/teacher/import/commit', 'POST', {
    markdown: await sampleMarkdown(path),
  })).unitId;
  const ordering = await upload('samples/qm/valid-05-固定项排序.md');
  const matching = await upload('samples/qm/valid-04-七选五.md');
  const practice = await upload('samples/v2/练习样例.md');
  const assignments = {};
  const cases = [
    ['unopened', '未开卷'],
    ['unsure', '仅标存疑'],
    ['answered', '首答待续'],
    ['changed', '改答待续'],
    ['sealed', '已交未放', '2026-11-27T13:00:00.000Z'],
    ['released', '截止已放', '2026-11-27T12:30:00.000Z'],
    ['selfReviewed', '学生自评'],
    ['manualGraded', '教师批改'],
    ['multiSlot', '配对与填空'],
  ];
  for (const [name, title, dueAt] of cases) {
    srv.tick(10);
    await teacher.data('/api/teacher/settings/practice-feedback', 'PUT', {
      studentSelfReviewEnabled: name !== 'manualGraded',
    });
    const { assignments: [assignment] } = await teacher.data('/api/teacher/assignments', 'POST', {
      title, operationId: randomUUID(), studentIds: [studentId], unitGrouping: 'merged',
      unitIds: name === 'multiSlot' ? [matching, practice] : [ordering],
      allowPerQuestionFeedback: false, allowRedo: false,
      ...(dueAt ? { answerRelease: 'after_due', dueAt } : { answerRelease: 'on_submit' }),
    });
    assignments[name] = assignment.id;
    if (name === 'unopened') continue;
    const { runId } = await student.data(`/api/student/assignments/${assignment.id}/attempt`, 'POST', {});
    const boot = await student.data(`${runPath(runId)}/bootstrap`);
    if (name === 'multiSlot') {
      await submitPaper(student, assignment.id, boot, mixedAnswers);
      continue;
    }
    const first = boot.spec.nodes[0];
    const { attemptId } = await student.data(`/api/student/attempts/${runId}/context`);
    await student.data(`/api/student/attempts/${attemptId}/review-facts/${first.nodeId}`, 'PUT', {
      kind: 'flag', flag: 'unsure',
    });
    if (name === 'unsure') continue;
    await student.data(scratchPath(runId, first), 'PUT', {
      expectedRevision: 0, mutationId: 'exam_scratch', document: scratchDocument,
    });
    const draft = draftPath(runId, first);
    await student.data(draft, 'PUT', { expectedRevision: 0, value: partial });
    if (name === 'answered') continue;
    if (name === 'manualGraded') {
      await submitPaper(student, assignment.id, boot, [partial, '']);
      await review(teacher, boot, 'manual', ['incorrect']);
      continue;
    }
    await student.data(draft, 'PUT', { expectedRevision: 1, value: ordered });
    if (name === 'changed') continue;
    await submitPaper(student, assignment.id, boot, [ordered, withDistractor]);
    if (name === 'selfReviewed') await review(student, boot, 'self', ['correct', 'incorrect']);
  }
  srv.move('2026-11-27T12:31:00.000Z');
  return assignments;
}

async function readExamScenes({ student, teacher }, assignments) {
  const { assignments: cards } = await student.data('/api/student/assignments');
  const { records } = await student.data('/api/student/records');
  const scenes = {};
  for (const [name, id] of Object.entries(assignments)) {
    const assignment = cards.find(card => card.id === id);
    const record = records.find(row => row.assignmentId === id);
    if (!assignment || (!record && name !== 'unopened')) throw new Error(`旧端作业或学习记录缺失：${name}`);
    const detail = await teacher.data(`/api/teacher/assignments/${id}`);
    const scene = { student: { assignment }, teacher: { assignment: detail } };
    scenes[name] = scene;
    if (!record) continue;
    const { runId, attemptId } = record;
    const { initialView, ...boot } = await student.data(`${runPath(runId)}/bootstrap`);
    const [first] = boot.spec.nodes;
    const route = `/api/student/attempts/${attemptId}`;
    const { questionFacts } = await student.data(`${route}/context`);
    const { questions: reviewFacts } = await student.data(`${route}/review-facts`);
    const draft = await student.data(draftPath(runId, first));
    const scratch = await student.data(scratchPath(runId, first));
    scene.student = { assignment, record, questionFacts, reviewFacts, draft, scratch, ...boot, view: initialView };
    scene.teacher.paper = await teacher.data(`/api/teacher/attempts/${attemptId}`);
    const ink = questionFacts.find(fact => fact.ink)?.ink;
    if (ink) {
      scene.student.ink = await student.data(ink.documentUrl);
      const teacherInk = scene.teacher.paper.questions.find(row => row.ink)?.ink;
      scene.teacher.ink = await teacher.data(teacherInk.documentUrl);
    }
  }
  return normalizeExamScenes(scenes);
}

// 所有作业共用一张别名表。相同母题、同一交付及同一张笔迹必须在师生两端继续指向同一值。
function normalizeExamScenes(scenes) {
  const aliases = new Map();
  const counts = new Map();
  function remember(kind, id) {
    if (!id || aliases.has(id)) return;
    const index = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, index);
    aliases.set(id, `${kind}-${index}`);
  }
  const nodeOrder = new Map();
  for (const { student, teacher } of Object.values(scenes)) {
    remember('assignment', student.assignment.id);
    for (const unit of student.assignment.units) remember('unit', unit.id);
    for (const member of teacher.assignment.roster) remember('student', member.studentId);
    if (!student.record) continue;
    remember('namespace', student.namespaceId);
    remember('attempt', student.record.attemptId);
    for (const item of student.publicItems) remember('item', item.itemId);
    for (const fact of student.questionFacts) {
      remember('source', fact.questionKey);
      remember('scratch', fact.scratchEvidence?.versionId);
      if (fact.ink) {
        remember('ink', fact.ink.inkId);
        remember('artifact', fact.ink.documentUrl.split('/')[5]);
      }
    }
    for (const row of teacher.paper.questions) remember('response', row.responseId);
    for (const { nodeId } of student.spec.nodes) {
      nodeOrder.set(nodeId, nodeOrder.size);
      remember('node', nodeId);
      for (const attempt of student.view.nodes[nodeId].attempts ?? []) {
        for (const delivery of attempt.deliveries) {
          remember('operation', delivery.operationId);
          remember('payload', delivery.payloadHash);
        }
      }
    }
  }

  const resolve = id => aliases.get(id) ?? id;
  const compound = new Set(['specId', 'questionRevisionId', 'documentUrl', 'pngUrl']);
  function visit(value, field) {
    if (typeof value === 'string' && compound.has(field)) {
      return value.replace(/(?:an|aq|ink)_[a-f0-9]+|[a-f0-9-]{36}/g, resolve);
    }
    if (Array.isArray(value)) return value.map(entry => visit(entry));
    if (!value || typeof value !== 'object') return resolve(value);
    const entries = Object.entries(value);
    // 旧端字典按含随机作业标识的节点键排序。仅字典按原卷题序恢复，作答、交付与笔迹数组不排序。
    if (entries.every(([key]) => nodeOrder.has(key))) {
      entries.sort(([left], [right]) => nodeOrder.get(left) - nodeOrder.get(right));
    }
    return Object.fromEntries(entries.map(([key, item]) => [resolve(key), visit(item, key)]));
  }
  return visit(scenes);
}

export async function captureExamScenes() {
  const srv = createV3TestServer({ prefix: 'ownclass-v3-exam-', initialTime, useBlankTemplate: false });
  try {
    await srv.restart();
    const classroom = await createClassroom(srv);
    const assignments = await seedExamScenes(srv, classroom);
    await srv.restart();
    return await readExamScenes(classroom, assignments);
  } finally {
    await srv.dispose();
  }
}
