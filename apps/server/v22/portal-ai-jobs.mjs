import { createHash, randomUUID } from 'node:crypto';
import {
  aiAttemptReviewReportSchema,
  aiMessageSchema,
  aiRunAdmissionSchema,
  studentAnswerFromScalar,
} from '@tutor/contract';
import { transaction } from '../../../packages/ownclass-l1/assets.mjs';
import { readRunSettlement } from '../../../packages/ownclass-l3/flow.mjs';

const purposes = new Map([
  ['student_companion', 'companion'],
  ['attempt_review', 'attempt_review'],
  ['teacher_rubric_proposal', 'rubric_opinion'],
]);

export function requireAiAccess(value) {
  if (!value) throw Object.assign(new Error('当前场次未授权此操作'), { status: 403, code: 'AI_POLICY_DISABLED' });
  return value;
}

function reviewReport(output, count) {
  const result = aiAttemptReviewReportSchema.parse(typeof output === 'string' ? {
    schemaVersion: 1, overview: output.trim(), knowledgeFindings: [], errorPatterns: [],
    performanceNotes: [], trainingPlan: [], limitations: ['仅依据本次已放榜的作答和判分。'],
  } : output);
  for (const group of [result.knowledgeFindings, result.errorPatterns, result.performanceNotes, result.trainingPlan]) {
    for (const item of group) requireAiAccess((item.evidenceQuestionNos ?? item.relatedQuestionNos).every(n => n <= count));
  }
  return result;
}

function guidedQuestion(material) {
  if (material.type === 'choice' || material.type === 'multi') {
    return '你能先选一项，逐条核对它是否满足题目给出的条件吗？';
  }
  return material.answer ? '你刚才这一步用到了哪个已知条件？' : '题目给出了哪些条件，你想先用哪一个？';
}

function replyTo(entry, output, materials) {
  const { row, body } = entry;
  const at = new Date().toISOString();
  const next = { ...body, status: 'replied', updatedAt: at, generation: (body.generation ?? 0) + 1, errorText: null };
  if (row.category === 'attempt_review') return { ...next, result: reviewReport(output, materials.length) };
  requireAiAccess(typeof output === 'string' && output.trim());
  if (row.category === 'teacher_rubric_proposal') return { ...next, result: output.trim() };
  // 仅引导时，模型自由文本不能成为给学生的答案。由受限题面选择反问。
  const contentMd = body.modeAtSend === 'guided_only' ? guidedQuestion(materials[0]) : output.trim();
  const taskId = row.record_id;
  const reply = aiMessageSchema.parse({ id: randomUUID(), taskId, role: 'assistant', contentMd, createdAt: at });
  const fact = { id: randomUUID(), taskId, type: 'reply_received', beforeSubmit: body.beforeSubmit, serverTs: at };
  return {
    ...next, hasReply: true, replyDeliveredAt: null, messages: [...body.messages, reply], facts: [...body.facts, fact],
  };
}

export function createAiJobs({ db, core, kernelGateway, learnerWriter, uuidMapper }) {
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const { toContractUuid } = uuidMapper;
  const queued = new Map();
  const running = new Set();
  let stopped = false;

  function activeActor(actor) {
    return get(`SELECT 1 FROM memberships m WHERE m.id=? AND m.space=? AND m.role=?
      AND NOT EXISTS (SELECT 1 FROM disabled_principals WHERE principal_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM space_member_profiles
        WHERE space_id=m.space AND principal_id=m.id AND archived=1)`, actor.id, actor.space, actor.role);
  }

  function resolve(actor, request, purpose) {
    if (!activeActor(actor)) return null;
    const teacher = actor.role === 'teacher';
    const reader = actor.role === 'personal' ? { ...actor, role: 'student' } : actor;
    const row = kernelGateway.resolveRunRow(actor.space, request.run ?? request.attemptId);
    if (!row || (request.run !== undefined ? row.id !== request.run : toContractUuid(row.id) !== request.attemptId)) return null;
    if (reader.role !== 'teacher' && (reader.role !== 'student' || row.student !== reader.id)) return null;
    const { ai } = core.runAccess(reader, row.id);
    if (purpose === 'suggestion') return teacher || ai.companion.usable ? { reader, row, ai } : null;
    if (purpose === 'rubric_opinion') {
      if (!teacher || !ai.canGrade) return null;
    } else if (teacher) return null;
    else if (purpose === 'attempt_review') {
      if (!ai.canReview) return null;
    } else if (purpose !== 'status' && (purpose !== 'companion' || !ai.companion.usable)) return null;
    let question;
    if (purpose === 'status' || purpose === 'companion') {
      const context = learnerWriter.buildStudentContext(reader, row.id, { includeQuestionFacts: true });
      const matches = context?.questionFacts.filter(q => q.questionId === request.questionId &&
        (!request.questionRevisionId || q.questionRevisionId === request.questionRevisionId));
      if (matches?.length !== 1) return null;
      question = matches[0];
    }
    const admission = purpose === 'status' ? null : aiRunAdmissionSchema.parse({
      purpose, policyVersion: ai.policyVersion, resultVersion: ai.resultVersion,
    });
    return { reader, row, ai, admission, question };
  }

  function current(row, body) {
    const purpose = purposes.get(row.category);
    const saved = aiRunAdmissionSchema.safeParse(body?.admission);
    if (!saved.success || saved.data.purpose !== purpose || !row.run_id) return null;
    const actor = { id: row.principal_id, space: row.space_id, role: row.author_role };
    const access = resolve(actor, {
      run: row.run_id, questionId: body.questionId, questionRevisionId: body.questionRevisionId,
    }, purpose);
    if (!access || saved.data.policyVersion !== access.ai.policyVersion ||
        saved.data.resultVersion !== access.ai.resultVersion || body.attemptId !== toContractUuid(row.run_id)) return null;
    if (purpose === 'companion' && (body.modeAtSend !== access.ai.companion.mode ||
        body.questionRevisionId !== access.question.questionRevisionId)) return null;
    return access;
  }

  function materialsFor({ reader, row, question }) {
    const { publicItems, view, answersReleased } = kernelGateway.buildRunSpecAndView(reader, row, reader.role);
    const items = [];
    for (const [index, item] of publicItems.entries()) {
      const nodeId = 'node_' + index;
      if (question && nodeId !== question.nodeId) continue;
      const { id: questionId, stemMd, type, options } = item.publicPayload;
      const node = view.nodes[nodeId];
      const payload = node.attempts.at(-1)?.deliveries.at(-1)?.entries[0]?.payload;
      const answer = payload?.kind === 'scalar' ? studentAnswerFromScalar(type, payload.value) : null;
      const material = { questionId, stemMd, type, ...(options ? { options } : {}), answer };
      if (!question) {
        requireAiAccess(answersReleased);
        Object.assign(material, {
          answers: node.feedback?.assets?.referenceAnswer ?? null,
          solutionMd: node.feedback?.assets?.solutionMd ?? null,
          score: node.feedback?.verdictFields?.score ?? null,
        });
      }
      items.push(material);
    }
    requireAiAccess(items.length && (!question || (items.length === 1 && items[0].questionId === question.questionId)));
    return items;
  }

  function reviewSummary({ reader, row }) {
    const { slots, effectiveReleased } = readRunSettlement(db, reader, row.id);
    requireAiAccess(effectiveReleased);
    const questionIds = kernelGateway.extractRunQuestions(row).map(q => q.id);
    const total = slots.length;
    const correctCount = slots.filter(s => s.submitted && s.bp === 10000).length;
    const incorrectCount = slots.filter(s => s.submitted && s.bp !== null && s.bp < 10000).length;
    const unansweredCount = slots.filter(s => !s.submitted).length;
    const gradedCount = correctCount + incorrectCount;
    return {
      questionIds,
      counts: {
        total, correctCount, incorrectCount, unansweredCount, pendingCount: total - unansweredCount - gradedCount,
        unknownAnswerCount: 0, hasAnswerCount: total - unansweredCount, missingAnswerCount: unansweredCount,
        gradedCount, accuracyAmongGraded: gradedCount ? Number((correctCount / gradedCount).toFixed(4)) : null,
      },
    };
  }

  function nativeContext(actor, request, key) {
    const purpose = request.purpose ?? 'suggestion';
    const { reader, row, admission } = requireAiAccess(resolve(actor, request, purpose));
    if (purpose === 'rubric_opinion') {
      const body = {
        kind: 'rubric_opinion', proposalKey: key, admission, status: 'created',
        attemptId: toContractUuid(row.id), question: request.suggestion, result: null,
      };
      db.prepare(`INSERT INTO cognitive_records_v22
        (record_id,space_id,principal_id,category,run_id,author_role,body_json,created_at)
        VALUES(?,?,?,'teacher_rubric_proposal',?,?,?,?)`)
        .run(key, actor.space, actor.id, row.id, actor.role, JSON.stringify(body), new Date().toISOString());
    }
    if (reader.role === 'student') return core.view(reader, row.id);
    return { runId: row.id };
  }

  function pending(id) {
    const row = get('SELECT * FROM cognitive_records_v22 WHERE record_id=?', id);
    if (!row || !purposes.has(row.category)) return null;
    const body = JSON.parse(row.body_json);
    if (body.status !== 'created' || body.archivedAt) return null;
    const access = current(row, body);
    if (!access) return null;
    const fingerprint = createHash('sha256').update(row.body_json).digest('hex');
    return { row, body, access, fingerprint };
  }

  function enqueue(id) {
    if (stopped || running.has(id) || typeof id !== 'string') return false;
    const entry = pending(id);
    if (!entry) return false;
    queued.set(id, entry.fingerprint);
    return true;
  }

  async function run(id, provider) {
    if (stopped || !queued.has(id) || running.has(id) || typeof provider !== 'function') return false;
    const fingerprint = queued.get(id);
    queued.delete(id);
    const entry = pending(id);
    if (!entry || entry.fingerprint !== fingerprint) return false;
    running.add(id);
    try {
      const { body, access, row } = entry;
      const materials = materialsFor(access);
      const purpose = access.admission.purpose;
      const input = {
        purpose, mode: body.modeAtSend ?? null, materials,
        question: body.messages?.findLast(m => m.role === 'student')?.contentMd ?? body.question ?? body.purpose,
      };
      let next;
      try {
        const output = await provider(input);
        next = replyTo(entry, output, materials);
      } catch {
        next = { ...body, status: 'failed', errorText: '本次处理失败，请重试。', updatedAt: new Date().toISOString() };
      }
      if (stopped) return false;
      return transaction(db, () => {
        if (pending(id)?.fingerprint !== fingerprint) return false;
        const result = db.prepare('UPDATE cognitive_records_v22 SET body_json=? WHERE record_id=? AND body_json=?')
          .run(JSON.stringify(next), id, row.body_json);
        return result.changes === 1 && next.status === 'replied';
      });
    } finally {
      running.delete(id);
    }
  }

  return {
    resolve, current, nativeContext, reviewSummary,
    claimed: id => running.has(id),
    queue: { enqueue, run },
    close() { stopped = true; queued.clear(); running.clear(); },
  };
}
