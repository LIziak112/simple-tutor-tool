import { randomUUID } from 'node:crypto';
import { createV3TestServer } from '../../harness/in-process-v3-server.mjs';
import { createReferences, normalizeInkUrls, requireReference } from './source-v3-ids.mjs';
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
  return scenes;
}

function nodeDictionary(value, nodes, field) {
  const entries = [];
  for (const [id, alias] of nodes) {
    if (Object.hasOwn(value, id)) entries.push([alias, value[id]]);
  }
  requireReference(entries.length === Object.keys(value).length, field);
  return Object.fromEntries(entries);
}

function normalizeNodeView(view, runId, nodeId, nodeAlias, ids) {
  requireReference(view?.nodeId === nodeId, 'view.nodes.nodeId');
  view.nodeId = nodeAlias;
  for (const attempt of view.attempts) {
    for (const delivery of attempt.deliveries) {
      requireReference(delivery.runId === runId, 'deliveries.runId');
      requireReference(delivery.nodeId === nodeId, 'deliveries.nodeId');
      requireReference(delivery.attemptId === attempt.attemptId, 'deliveries.attemptId');
      delivery.nodeId = nodeAlias;
      delivery.operationId = ids.define('operation', delivery.operationId, 'deliveries.operationId');
      delivery.payloadHash = ids.shared('payload', delivery.payloadHash, 'deliveries.payloadHash');
    }
  }
}

function normalizeExamInk(fact, row, ids, runId, nodeId) {
  requireReference(fact.ink?.inkId === row.ink?.inkId, 'teacher.paper.questions.ink.inkId');
  if (!fact.ink) return;
  requireReference(fact.ink.documentUrl === row.ink.documentUrl, 'teacher.paper.questions.ink.documentUrl');
  const inkId = ids.define('ink', fact.ink.inkId, 'ink.inkId');
  for (const ink of [fact.ink, row.ink]) {
    ink.inkId = inkId;
    normalizeInkUrls(ink, runId, nodeId, fact.nodeId, id => ids.shared('artifact', id, 'ink.documentUrl'));
  }
}

function normalizePaper(student, paper, ids) {
  const { runId, spec, questionFacts, reviewFacts } = student;
  const items = new Map();
  for (const item of student.publicItems) {
    items.set(item.itemId, item);
    item.namespaceId = ids.resolve('namespace', item.namespaceId, 'publicItems.namespaceId', student.namespaceId);
    item.itemId = ids.define('item', item.itemId, 'publicItems.itemId');
  }
  const count = spec.nodes.length;
  requireReference([paper.questions, questionFacts, reviewFacts].every(rows => rows.length === count), 'spec.nodes');
  const nodes = new Map();
  for (const [i, node] of spec.nodes.entries()) {
    const nodeId = node.nodeId;
    const fact = questionFacts[i];
    const review = reviewFacts[i];
    const row = paper.questions[i];
    requireReference(fact.nodeId === nodeId && review.nodeId === nodeId && row.questionId === nodeId, 'questionFacts.nodeId');
    node.nodeId = ids.define('node', nodeId, 'spec.nodes.nodeId');
    nodes.set(nodeId, node.nodeId);
    fact.nodeId = review.nodeId = row.questionId = node.nodeId;
    fact.questionKey = ids.shared('source', fact.questionKey, 'questionFacts.questionKey');
    review.questionKey = ids.resolve('source', review.questionKey, 'reviewFacts.questionKey', fact.questionKey);
    if (row.responseId !== null) row.responseId = ids.define('response', row.responseId, 'questions.responseId');
    requireReference(fact.scratchEvidence?.versionId === row.scratchEvidence?.versionId, 'scratchEvidence.versionId');
    if (fact.scratchEvidence?.versionId) {
      const alias = ids.shared('scratch', fact.scratchEvidence.versionId, 'scratchEvidence.versionId');
      fact.scratchEvidence.versionId = row.scratchEvidence.versionId = alias;
    }

    const ref = node.slots[0].itemRef;
    requireReference(items.get(ref.itemId)?.publicPayload.id === fact.questionId, 'spec.nodes.itemRef.itemId');
    const rawRevision = `${runId}:${nodeId}:${ref.itemId}@${ref.version}`;
    requireReference(fact.questionRevisionId === rawRevision && row.publicQuestion.questionRevisionId === rawRevision,
      'questionRevisionId');
    for (const target of [...node.materialRefs, ...node.slots.map(slot => slot.itemRef)]) {
      const item = items.get(target.itemId);
      requireReference(item && item.version === target.version, 'spec.nodes.itemRef');
      target.itemId = item.itemId;
    }
    const revision = `${runId}:${node.nodeId}:${ref.itemId}@${ref.version}`;
    fact.questionRevisionId = row.publicQuestion.questionRevisionId = revision;
    normalizeExamInk(fact, row, ids, runId, nodeId);
    normalizeNodeView(student.view.nodes[nodeId], runId, nodeId, node.nodeId, ids);
  }
  student.view.nodes = nodeDictionary(student.view.nodes, nodes, 'view.nodes');
  for (const field of ['historicalReview', 'orderingReferences']) {
    if (student[field]) student[field] = nodeDictionary(student[field], nodes, field);
  }
}

export function normalizeExamScenes(raw) {
  const scenes = structuredClone(raw);
  const ids = createReferences();
  for (const { student, teacher } of Object.values(scenes)) {
    const original = student.assignment.id;
    const assignment = ids.define('assignment', original, 'student.assignment.id');
    student.assignment.id = assignment;
    teacher.assignment.id = ids.resolve('assignment', teacher.assignment.id, 'teacher.assignment.id', assignment);
    const { units, roster } = teacher.assignment;
    requireReference(units.length === student.assignment.units.length, 'assignment.units');
    for (const [i, unit] of student.assignment.units.entries()) {
      unit.id = ids.shared('unit', unit.id, 'assignment.units.id');
      units[i].unitId = ids.resolve('unit', units[i].unitId, 'assignment.units.unitId', unit.id);
    }
    for (const member of roster) {
      member.studentId = ids.shared('student', member.studentId, 'roster.studentId');
    }
    if (!student.record) continue;
    const { record, spec } = student;
    const { paper } = teacher;
    const member = roster.find(row => row.attemptId === record.attemptId);
    requireReference(member && student.runId === record.runId && paper.runId === record.runId, 'roster.attemptId');
    record.assignmentId = ids.resolve('assignment', record.assignmentId, 'record.assignmentId', assignment);
    paper.assignmentId = ids.resolve('assignment', paper.assignmentId, 'paper.assignmentId', assignment);
    record.attemptId = ids.define('attempt', record.attemptId, 'record.attemptId');
    member.attemptId = record.attemptId;
    paper.attemptId = ids.resolve('attempt', paper.attemptId, 'paper.attemptId', record.attemptId);
    paper.studentId = ids.resolve('student', paper.studentId, 'paper.studentId', member.studentId);
    student.principalId = ids.resolve('student', student.principalId, 'student.principalId', member.studentId);
    student.namespaceId = ids.shared('namespace', student.namespaceId, 'student.namespaceId');
    requireReference(spec.specId.startsWith(`assignment_${original}_`), 'spec.specId');
    spec.specId = spec.specId.replace(`assignment_${original}_`, `assignment_${assignment}_`);
    let offset = 0;
    for (const unit of units) {
      const end = offset + unit.questionCount;
      requireReference(Number.isSafeInteger(end) && end >= offset && end <= paper.questions.length, 'assignment.units.questionCount');
      for (const row of paper.questions.slice(offset, end)) {
        row.unitId = ids.resolve('unit', row.unitId, 'paper.questions.unitId', unit.unitId);
      }
      offset = end;
    }
    requireReference(offset === paper.questions.length, 'paper.questions.unitId');
    normalizePaper(student, paper, ids);
  }
  return scenes;
}

export async function captureRawExamScenes() {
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

export async function captureExamScenes() {
  return normalizeExamScenes(await captureRawExamScenes());
}
