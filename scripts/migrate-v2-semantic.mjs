import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ATTEMPT_TIME_UP_GRACE_SEC, parseFrozenKernelInkDraft } from '@tutor/contract';
import { studentStemMd } from '@tutor/md-dsl';
import { makeLegacyInkEvidenceReaders } from './migrate-v2-ink-evidence.mjs';
import { collectEvidence, matchesOriginalHandwriting, reconcileEvidence } from './migrate-v2-semantic-evidence.mjs';
import {
  decodeLegacyResponseAnswer, hasHandwritingOnlyAnswer, legacyResponseMetadata, readLegacyAssignmentIds,
} from './migrate-v2-legacy-codecs.mjs';
import { frozenQuestionRevision } from '../apps/server/dist/learning-question-origin.js';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const stem = value => value.replaceAll('\r\n', '\n').trim();
const nonnegative = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const legacyFocus = value => ({ metric: 'legacy_focus', version: null, activeSec: nonnegative(value) });

function json(raw) {
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); }
  catch { return undefined; }
}

function deliveryExpectation(row, attemptClosed, individuallySubmitted) {
  // Legacy finalization stamps either the response or its whole-paper settlement.
  // The answered bit can be set while the paper is still editable.
  const answer = decodeLegacyResponseAnswer(row.answer_json);
  const responseSubmitted = row.submitted_at != null || attemptClosed && !individuallySubmitted;
  const handwritingOnly = responseSubmitted && hasHandwritingOnlyAnswer(row, answer);
  return {
    kind: handwritingOnly || responseSubmitted && answer.kind === 'text' ? 'submitted' : attemptClosed ? 'explicit_blank' : 'draft',
    answer: answer.answer,
    value: answer.value,
    revision: nonnegative(row.answer_revision) || 1,
    handwritingOnly,
    invalid: answer.kind === 'unreadable' || responseSubmitted && answer.kind === 'empty' && Number(row.answered) === 1 && !handwritingOnly,
  };
}

function deadlineExpectation(attempt) {
  if (attempt.deadline_at == null && attempt.time_limit_sec == null) return null;
  const time = attempt.deadline_at != null ? Date.parse(attempt.deadline_at)
    : Number.isSafeInteger(attempt.time_limit_sec) && attempt.time_limit_sec > 0
      ? Date.parse(attempt.started_at) + attempt.time_limit_sec * 1000 : NaN;
  const grace = attempt.grace_period_sec ?? ATTEMPT_TIME_UP_GRACE_SEC;
  return Number.isFinite(time) && Number.isSafeInteger(grace) && grace >= 0
    ? { at: new Date(time).toISOString(), grace } : { unknown: true };
}

/** Source inputs only. Migrated node IDs are read coordinates and never test expectations. */
export function collectLegacyExpectations(db, source, coordinates, hasTable) {
  const ink = makeLegacyInkEvidenceReaders(db, source, hasTable);
  const assignmentIds = readLegacyAssignmentIds(db);
  const readResponses = db.prepare('SELECT * FROM responses WHERE attempt_id=? ORDER BY rowid');
  const readLearner = db.prepare('SELECT * FROM students WHERE id=?');
  const readTeacher = db.prepare('SELECT * FROM teachers WHERE id=?');
  const readAssignment = db.prepare('SELECT * FROM assignments WHERE id=?');
  const readAssignmentStudent = db.prepare('SELECT * FROM assignment_students WHERE assignment_id=? AND student_id=?');
  const readCourse = db.prepare('SELECT * FROM courses WHERE id=?');
  const readCourseStudent = db.prepare('SELECT * FROM course_students WHERE course_id=? AND student_id=?');
  return db.prepare('SELECT * FROM attempts ORDER BY started_at,id').all().map(attempt => {
    const mapped = coordinates[attempt.id];
    const learner = readLearner.get(attempt.student_id);
    const closed = ['submitted', 'graded'].includes(attempt.status) || attempt.submitted_at != null;
    const teacher = learner?.teacher_id == null ? undefined : readTeacher.get(learner.teacher_id);
    const teacherDisabled = Boolean(teacher?.disabled_at);
    const loginDisabled = teacher?.account_kind === 'personal' ? teacherDisabled
      : !learner?.link_enabled && !(learner?.password_enabled && learner?.login_name && learner?.password_hash);
    const assignment = attempt.source_type === 'assignment' && attempt.assignment_id != null;
    const course = ['course', 'lesson'].includes(attempt.source_type) && attempt.course_id != null;
    const assignmentStudent = assignment ? readAssignmentStudent.get(attempt.assignment_id, attempt.student_id) : null;
    const courseStudent = course ? readCourseStudent.get(attempt.course_id, attempt.student_id) : null;
    const learnerRestricted = learner?.archived_at != null || loginDisabled
      || !closed && (assignment && (readAssignment.get(attempt.assignment_id)?.deleted_at != null || !assignmentStudent || assignmentStudent.removed_at != null)
        || course && (readCourse.get(attempt.course_id)?.archived_at != null || !courseStudent || courseStudent.removed_at != null));
    const responses = readResponses.all(attempt.id);
    const originals = ink.annotationRows(attempt.id);
    const questions = responses.map((row, index) => {
      const snapshot = json(row.question_snapshot_json);
      const options = Array.isArray(snapshot?.options) ? snapshot.options.map(option => typeof option === 'string' ? option : option?.text) : undefined;
      const publicStem = typeof snapshot?.stemMd === 'string' ? stem(studentStemMd({ stemMd: snapshot.stemMd, options })) : undefined;
      const delivery = deliveryExpectation(row, closed, attempt.feedback_mode === 'per_question');
      const hasVerdict = row.auto_correct != null || row.teacher_mark != null || row.final_correct != null || row.self_review_verdict != null;
      const verdict = hasVerdict ? { auto: row.auto_correct == null ? undefined : Boolean(row.auto_correct),
        teacher: row.teacher_mark ?? undefined, final: row.final_correct == null ? undefined : Boolean(row.final_correct),
        self: row.self_review_verdict ?? undefined, comment: row.teacher_comment ?? undefined } : null;
      const evidence = collectEvidence(source, ink, attempt, row, delivery.kind, originals);
      const learning = { time: legacyFocus(row.active_sec), changeCount: nonnegative(row.change_count),
        studentFlag: row.student_flag === 'unsure' ? 'unsure' : null };
      const versionDigest = typeof snapshot?.sourceMd === 'string'
        ? sha256(JSON.stringify([row.question_version ?? 0, snapshot.sourceMd])) : undefined;
      return { id: row.id, questionId: row.question_id, nodeId: mapped?.nodes?.[row.id], index, type: snapshot?.type, publicStem, options, versionDigest,
        delivery, verdict, evidence, learning, legacyMetadata: legacyResponseMetadata(row, ink),
        draftSavedAt: attempt.last_activity_at || attempt.started_at };
    });
    return { attemptId: attempt.id, runId: mapped?.runId, namespaceId: mapped?.namespaceId,
      teacherId: learner?.teacher_id, studentId: attempt.student_id, closed, learnerRestricted, teacherDisabled, questions,
      assignmentId: attempt.source_type === 'assignment' ? assignmentIds.get(attempt.assignment_id) : null, courseId: attempt.course_id ?? null,
      time: legacyFocus(attempt.active_sec), deadline: deadlineExpectation(attempt), orphanAnnotations: originals.filter(original => !responses.some(row => row.id === original.question_revision_id)).map(row => row.id) };
  });
}

const categories = ['frozen_question', 'delivery', 'answer_draft', 'scratch_draft', 'verdict', 'annotation', 'scratch', 'submitted_ink', 'learning_facts', 'deadline'];
const statuses = ['verified', 'not_applicable', 'insufficient_evidence', 'failed'];
const isApplicable = (value, when = true) => when && value !== undefined;

export async function reconcileLegacyExpectations(papers, http, toPublicId, probe) {
  const counts = Object.fromEntries(categories.map(category => [category, Object.fromEntries(statuses.map(name => [name, 0]))]));
  const differences = [];
  const claimedInk = new Map();
  const add = (paper, category, status, reason, question, entityId, blocking = true) => {
    counts[category][status] += 1;
    if (status === 'failed' || status === 'insufficient_evidence') {
      differences.push({ attemptId: paper.attemptId, runId: paper.runId ?? null, responseId: question?.id ?? null,
        questionId: question?.questionId ?? null, entityId: entityId ?? null, category, status, reason, blocking });
    }
  };
  const compare = (paper, category, matches, reason, question, entityId) =>
    add(paper, category, matches ? 'verified' : 'failed', reason, question, entityId);

  for (const paper of papers) {
    const { runId, questions } = paper;
    if (!runId || !paper.studentId || !paper.teacherId) {
      add(paper, 'frozen_question', 'insufficient_evidence', 'Legacy attempt has no known authorized destination run');
      continue;
    }
    const runPath = `/api/kernel/runs/${encodeURIComponent(runId)}`;
    const publicId = toPublicId(runId);
    const read = async (paper, role, route, options) => {
      const result = await http(paper, role, route, options);
      if ((role === 'student' ? paper.learnerRestricted : paper.teacherDisabled) && [401, 403, 404].includes(result.status)) {
        return { ...await probe(paper, role, route, options), denied: true };
      }
      return result;
    };
    const [bootstrap, view, teacher, student] = await Promise.all([
      read(paper, 'student', runPath + '/bootstrap'),
      read(paper, 'student', runPath + '/view'),
      read(paper, 'teacher', '/api/teacher/attempts/' + publicId),
      read(paper, 'student', '/api/student/attempts/' + publicId + '/context'),
    ]);
    const error = bootstrap.error ?? view.error ?? teacher.error ?? student.error;
    if (error) {
      add(paper, 'frozen_question', 'failed', error);
      continue;
    }
    if (paper.learnerRestricted && !bootstrap.denied) {
      add(paper, 'frozen_question', 'failed', 'Student bootstrap grants access to a run whose source authorization was withdrawn');
    }
    if (paper.teacherDisabled && !teacher.denied) {
      add(paper, 'frozen_question', 'failed', 'Teacher portal grants access to a disabled source account');
    }
    const release = teacher.data;
    const boot = bootstrap.data;
    const projected = view.data;
    if (!paper.deadline) add(paper, 'deadline', 'not_applicable');
    else if (paper.deadline.unknown) add(paper, 'deadline', 'insufficient_evidence', 'Source timing policy is not valid');
    else compare(paper, 'deadline',
      paper.deadline.at === projected.effectiveDeadline && boot.historicalDeadline?.at === paper.deadline.at
        && boot.historicalDeadline.graceSeconds === paper.deadline.grace,
      'Authorized effective deadline or grace differs from source evidence');
    for (const id of paper.orphanAnnotations) add(paper, 'annotation', 'insufficient_evidence', 'Source annotation cannot be mapped to a frozen response', undefined, id);
    if (questions.length === 0) {
      add(paper, 'frozen_question', paper.closed ? 'insufficient_evidence' : 'not_applicable', 'Source attempt has no frozen responses');
      continue;
    }
    const owners = [release, student.data];
    const studentFacts = student.data.questionFacts ?? [];
    compare(paper, 'frozen_question', student.data.runId === runId && boot.spec.nodes.length === questions.length
      && release.questions.length === questions.length && studentFacts.length === questions.length
      && owners.every(owner => owner.attemptId === publicId && (paper.assignmentId === null || owner.assignmentId === paper.assignmentId)
        && (paper.courseId === null || owner.courseId === paper.courseId)),
    'Authorized run has a different frozen question count or course/assignment identity');
    compare(paper, 'learning_facts', owners.every(owner => same(owner.time, paper.time)),
      'Authorized student or teacher attempt focus differs from the original run evidence');
    const used = new Set();
    for (const q of questions) {
      const node = boot.spec.nodes.find(candidate => candidate.nodeId === q.nodeId);
      const ref = node?.slots[0]?.itemRef;
      const publicQuestion = ref && boot.publicItems.find(item => item.itemId === ref.itemId && item.version === ref.version)?.publicPayload;
      const row = release.questions.find(question => question.questionId === q.nodeId);
      const fact = studentFacts.find(question => question.nodeId === q.nodeId);
      if (!q.nodeId || !ref || !publicQuestion || !row || !fact || used.has(q.nodeId)) {
        add(paper, 'frozen_question', 'insufficient_evidence', 'Source response has no unique authorized frozen question', q);
        continue;
      }
      used.add(q.nodeId);
      const revision = frozenQuestionRevision(runId, q.nodeId, ref.itemId, ref.version);
      compare(paper, 'frozen_question', publicQuestion.id === q.questionId && row.no === q.index + 1
        && (!isApplicable(q.type) || q.type === publicQuestion.type)
        && (!isApplicable(q.publicStem) || q.publicStem === stem(publicQuestion.stemMd))
        && (!isApplicable(q.options) || same(q.options, publicQuestion.options))
        && fact.questionId === q.questionId && fact.questionRevisionId === revision
        && row.publicQuestion?.id === publicQuestion.id && row.publicQuestion.questionRevisionId === revision
        && (!q.versionDigest || row.frozenSourceRevision?.split(/[@:]/).includes(q.versionDigest)),
      'Frozen source identity, order or public revision content differs between original and authorized bootstrap', q);

      const actual = projected.nodes?.[q.nodeId]?.attempts?.flatMap(attempt => attempt.deliveries) ?? [];
      const kind = actual.length === 0 ? 'draft' : actual.length === 1
        ? actual[0].entries.every(entry => entry.payload.kind === 'explicit_blank') ? 'explicit_blank' : 'submitted'
        : 'multiple';
      const responseId = paper.closed && actual.length === 1 ? toPublicId(actual[0].factId) : null;
      const expectedAnswer = q.delivery.handwritingOnly || q.delivery.kind === 'explicit_blank' ? null : q.delivery.answer;
      const inkOnlyPayload = actual[0]?.entries.length === 1 && actual[0].entries[0].payload.kind === 'artifact_ref'
        && actual[0].entries[0].payload.ref.driverId === 'ownclass.ink';
      if (q.delivery.invalid) add(paper, 'delivery', 'insufficient_evidence', 'Stored source answer is inconsistent or unreadable', q);
      else compare(paper, 'delivery', kind === q.delivery.kind && row.responseId === responseId
        && (expectedAnswer === undefined || q.delivery.kind === 'draft' || same(expectedAnswer, row.answer))
        && (!q.delivery.handwritingOnly || row.answered === true && inkOnlyPayload)
        && (q.delivery.kind !== 'explicit_blank' || row.answered === false),
      `Expected ${q.delivery.kind} from source settlement evidence, authorized read returned ${kind} or a different delivery identity or answer`, q);

      if (!q.verdict || q.delivery.kind !== 'submitted') add(paper, 'verdict', 'not_applicable');
      else if (!paper.closed) {
        const expected = q.verdict.final ?? (q.verdict.teacher ? q.verdict.teacher === 'correct' : undefined)
          ?? (q.verdict.self ? q.verdict.self === 'correct' : undefined) ?? q.verdict.auto;
        const observed = projected.nodes?.[q.nodeId]?.feedback?.verdictFields?.outcome;
        compare(paper, 'verdict', expected !== undefined && observed === (expected ? 'correct' : 'incorrect'),
          'Per-question settlement differs from the original verdict on the still-open paper', q);
      } else compare(paper, 'verdict',
        (!isApplicable(q.verdict.auto, paper.closed) || row.autoCorrect === q.verdict.auto)
        && (!isApplicable(q.verdict.teacher, paper.closed) || row.teacherMark === q.verdict.teacher)
        && (!isApplicable(q.verdict.final, paper.closed) || row.finalCorrect === q.verdict.final)
        && (!isApplicable(q.verdict.comment, paper.closed) || row.teacherComment === q.verdict.comment)
        && (!isApplicable(q.verdict.self) || row.selfReview?.verdict === q.verdict.self || row.selfReview?.record?.verdict === q.verdict.self),
      'Authorized verdict or attribution differs from source evidence', q);

      const surfaces = { teacher: row, student: fact };
      compare(paper, 'learning_facts', Object.values(surfaces).every(observed => same(observed.time, q.learning.time)
        && observed.studentFlag === q.learning.studentFlag && observed.changeCount === q.learning.changeCount),
      'Authorized student or teacher focus, flag, or answer-change count differs from the original response', q);
      if (q.legacyMetadata) {
        const observed = await probe(paper, 'student', `/internal/learning/${encodeURIComponent(q.nodeId)}`);
        compare(paper, 'learning_facts', same(observed.data?.legacyMetadata, q.legacyMetadata)
          && (nonnegative(q.legacyMetadata.fields.hints_used) === null || row.hintsUsed === q.legacyMetadata.fields.hints_used),
        'Original response metadata or projected hint count differs from the imported learning facts', q);
      }
      if (q.delivery.kind === 'draft') {
        const target = `${runPath}/answer-drafts/${encodeURIComponent(q.nodeId)}/`;
        const scalarSlot = node.slots.find(slot => slot.acceptKinds.includes('scalar'));
        if (!q.delivery.invalid && scalarSlot) {
          const route = target + encodeURIComponent(scalarSlot.slotId);
          const scalar = await read(paper, 'student', route);
          const original = q.delivery.value ?? null;
          const saved = original === null ? undefined : await probe(paper, 'student',
            `/internal/answer-draft/${encodeURIComponent(q.nodeId)}/${encodeURIComponent(scalarSlot.slotId)}`);
          const matches = original === null ? scalar.data?.value === null && scalar.data.revision === 0
            : same(original, scalar.data?.value) && scalar.data?.revision === q.delivery.revision
              && (!q.draftSavedAt || saved?.savedAt === q.draftSavedAt);
          if (original === null && matches) add(paper, 'answer_draft', 'not_applicable');
          else compare(paper, 'answer_draft', matches, scalar.error ?? 'Scalar draft value, revision or saved time differs from the source', q);
        }
        const handwriting = q.evidence.handwriting;
        const inkSlot = node.slots.find(slot => slot.artifactDriverId === 'ownclass.ink' && slot.acceptKinds.includes('artifact_ref'));
        if (handwriting.kind === 'draft') {
          const slotId = inkSlot && (inkSlot.acceptKinds.includes('scalar') ? inkSlot.slotId + '__ink' : inkSlot.slotId);
          const draft = slotId ? await read(paper, 'student', target + encodeURIComponent(slotId)) : {};
          const original = parseFrozenKernelInkDraft(draft.data?.value);
          const validated = original && await probe(paper, 'student', `/internal/answer-ink/${encodeURIComponent(q.nodeId)}/${encodeURIComponent(slotId)}`);
          compare(paper, 'answer_draft', Boolean(draft.data?.revision === handwriting.revision
            && validated?.savedAt === handwriting.savedAt && same(original, validated?.ref)
            && matchesOriginalHandwriting(validated?.data?.representation, validated?.bytes, handwriting)),
          draft.error ?? 'Handwriting draft reference, save time, revision, vector or PNG differs from the source', q, handwriting.id);
        } else if (inkSlot && handwriting.kind === 'absent') {
          const slotId = inkSlot.acceptKinds.includes('scalar') ? inkSlot.slotId + '__ink' : inkSlot.slotId;
          const draft = await read(paper, 'student', target + encodeURIComponent(slotId));
          if (draft.data?.revision === 0 && draft.data.value === null) add(paper, 'answer_draft', 'not_applicable');
          else add(paper, 'answer_draft', 'failed', draft.error ?? 'No original handwriting draft exists for this response', q);
        }
        const scratch = q.evidence.scratchDraft;
        if (scratch && !scratch.ok) add(paper, 'scratch_draft', 'insufficient_evidence', scratch.reason, q);
        else {
          const observed = await read(paper, 'student', `/api/v3/scratch-drafts/${encodeURIComponent(runId)}/${encodeURIComponent(q.nodeId)}`);
          const matches = same(scratch?.value ?? { revision: 0, document: null }, observed.data);
          if (!scratch && matches) add(paper, 'scratch_draft', 'not_applicable');
          else compare(paper, 'scratch_draft', matches, observed.error ?? 'Scratch draft document or revision differs from the original current version', q);
        }
      }
      await reconcileEvidence(paper, q, surfaces, read,
        (category, status, reason, entityId, blocking) => add(paper, category, status, reason, q, entityId, blocking), claimedInk);
    }
  }
  return { consistent: differences.every(issue => !issue.blocking), categories: counts, differences };
}

export async function runSemanticAudit(directory, expected, now) {
  const script = fileURLToPath(new URL('./migrate-v2-semantic-read.mjs', import.meta.url));
  const child = fork(script, [], { execArgv: [], env: { ...process.env, OWNCLASS_DATA_DIR: directory }, serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  return await new Promise((resolve, reject) => {
    let message;
    child.once('message', value => { message = value; });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0 && message?.results) resolve(message.results);
      else reject(new Error(message?.error ?? `Independent semantic audit process ended with ${signal ?? code}`));
    });
    child.send({ directory, expected, now });
  });
}

let cachedSemanticAuditInProcess = null;
export async function runSemanticAuditInProcess(directory, expected, now) {
  if (!cachedSemanticAuditInProcess) {
    ({ runSemanticAuditInProcess: cachedSemanticAuditInProcess } = await import('./migrate-v2-semantic-read.mjs'));
  }
  return await cachedSemanticAuditInProcess(directory, expected, now);
}
