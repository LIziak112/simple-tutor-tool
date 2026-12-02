import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ATTEMPT_TIME_UP_GRACE_SEC, dispatchIsAnswered, studentAnswerSchema } from '@tutor/contract';
import { studentStemMd } from '@tutor/md-dsl';
import { makeLegacyInkEvidenceReaders, readLegacyAnnotation } from './migrate-v2-ink-evidence.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const stem = value => value.replaceAll('\r\n', '\n').trim();

function json(raw) {
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); }
  catch { return undefined; }
}

function deliveryExpectation(row, attemptClosed, individuallySubmitted) {
  // Legacy finalization stamps either the response or its whole-paper settlement.
  // The answered bit can be set while the paper is still editable.
  const answer = json(row.answer_json);
  const known = studentAnswerSchema.safeParse(answer);
  const hasAnswer = known.success ? dispatchIsAnswered(known.data) : answer != null
    ? typeof answer === 'string' ? answer.trim().length > 0 : !Array.isArray(answer) || answer.length > 0
    : row.answered === 1;
  const responseSubmitted = row.submitted_at != null || attemptClosed && !individuallySubmitted;
  return { kind: responseSubmitted && hasAnswer ? 'submitted' : attemptClosed ? 'explicit_blank' : 'draft', answer: known.data,
    invalid: answer === undefined || Number(row.answered) === 1 && known.success && !hasAnswer };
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
  const readResponses = db.prepare('SELECT * FROM responses WHERE attempt_id=? ORDER BY rowid');
  const readTeacher = db.prepare('SELECT teacher_id FROM students WHERE id=?');
  return db.prepare('SELECT * FROM attempts ORDER BY started_at,id').all().map(attempt => {
    const mapped = coordinates[attempt.id];
    const learner = readTeacher.get(attempt.student_id);
    const closed = ['submitted', 'graded'].includes(attempt.status) || attempt.submitted_at != null;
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
      const annotation = originals.filter(original => original.question_revision_id === row.id).map(original => {
        const decoded = readLegacyAnnotation(source, row, original);
        if (!decoded.ok) return { id: original.id, unknown: decoded.reason, phase: original.phase };
        const a = decoded.value;
        return { id: original.id, phase: a.phase, resolution: a.sourceRevision, bodyHash: a.bodySha256, baseHash: a.base.sha256,
          width: a.base.width, height: a.base.height, document: a.document, access: a.access, sealedAt: a.sealedAt, layout: a.layout };
      });
      const scratch = delivery.kind !== 'draft' ? ink.readScratch(row) : null;
      const inkExpected = row.ink_id != null && delivery.kind === 'submitted'
        ? ink.readHandwriting(row, row.submitted_at ?? attempt.submitted_at ?? attempt.frozen_at ?? attempt.last_activity_at ?? attempt.started_at) : null;
      const versionDigest = typeof snapshot?.sourceMd === 'string'
        ? sha256(JSON.stringify([row.question_version ?? 0, snapshot.sourceMd])) : undefined;
      return { id: row.id, questionId: row.question_id, nodeId: mapped?.nodes?.[row.id], index, type: snapshot?.type, publicStem, options, versionDigest,
        delivery, verdict, annotation, scratch,
        submittedInk: inkExpected?.ok ? {
          id: row.ink_id, payload: inkExpected.value.engine === 'atrament' ? inkExpected.value.strokes : inkExpected.value.elements,
          sha256: sha256(Buffer.from(inkExpected.value.snapshotPngBase64, 'base64')),
        } : inkExpected ? { id: row.ink_id, unknown: inkExpected.reason } : null };
    });
    return { attemptId: attempt.id, runId: mapped?.runId, namespaceId: mapped?.namespaceId,
      teacherId: learner?.teacher_id, studentId: attempt.student_id, closed, questions,
      assignmentId: attempt.source_type === 'assignment' ? attempt.assignment_id : null, courseId: attempt.course_id ?? null,
      deadline: deadlineExpectation(attempt), orphanAnnotations: originals.filter(original => !responses.some(row => row.id === original.question_revision_id)).map(row => row.id) };
  });
}

const categories = ['frozen_question', 'delivery', 'verdict', 'annotation', 'scratch', 'submitted_ink', 'deadline'];
const statuses = ['verified', 'not_applicable', 'insufficient_evidence', 'failed'];
const isApplicable = (value, when = true) => when && value !== undefined;

export async function reconcileLegacyExpectations(papers, http, toPublicId) {
  const counts = Object.fromEntries(categories.map(category => [category, Object.fromEntries(statuses.map(name => [name, 0]))]));
  const differences = [];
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
    const [bootstrap, view, teacher] = await Promise.all([
      http(paper, 'student', runPath + '/bootstrap'),
      http(paper, 'student', runPath + '/view'),
      http(paper, 'teacher', `/api/teacher/attempts/${toPublicId(runId)}`),
    ]);
    const error = bootstrap.error ?? view.error ?? teacher.error;
    if (error) {
      add(paper, 'frozen_question', 'failed', error);
      continue;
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
    compare(paper, 'frozen_question', boot.spec.nodes.length === questions.length
      && (paper.assignmentId === null || release.assignmentId === paper.assignmentId)
      && (paper.courseId === null || release.courseId === paper.courseId),
    'Authorized run has a different frozen question count or course/assignment identity');
    const used = new Set();
    for (const q of questions) {
      const node = boot.spec.nodes.find(candidate => candidate.nodeId === q.nodeId);
      const ref = node?.slots[0]?.itemRef;
      const publicQuestion = ref && boot.publicItems.find(item => item.itemId === ref.itemId && item.version === ref.version)?.publicPayload;
      const row = release.questions.find(question => question.questionId === q.nodeId);
      if (!q.nodeId || !publicQuestion || !row || used.has(q.nodeId)) {
        add(paper, 'frozen_question', 'insufficient_evidence', 'Source response has no unique authorized frozen question', q);
        continue;
      }
      used.add(q.nodeId);
      compare(paper, 'frozen_question', publicQuestion.id === q.questionId && row.no === q.index + 1
        && (!isApplicable(q.type) || q.type === publicQuestion.type)
        && (!isApplicable(q.publicStem) || q.publicStem === stem(publicQuestion.stemMd))
        && (!isApplicable(q.options) || same(q.options, publicQuestion.options))
        && row.publicQuestion?.id === publicQuestion.id
        && (!q.versionDigest || row.frozenSourceRevision?.split(/[@:]/).includes(q.versionDigest)),
      'Frozen source identity, order or public revision content differs between original and authorized bootstrap', q);

      const actual = projected.nodes?.[q.nodeId]?.attempts?.flatMap(attempt => attempt.deliveries) ?? [];
      const kind = actual.length === 0 ? 'draft' : actual.length === 1
        ? actual[0].entries.every(entry => entry.payload.kind === 'explicit_blank') ? 'explicit_blank' : 'submitted'
        : 'multiple';
      if (q.delivery.invalid) add(paper, 'delivery', 'insufficient_evidence', 'Stored source answer is inconsistent or unreadable', q);
      else compare(paper, 'delivery', kind === q.delivery.kind
        && (!q.delivery.answer || q.delivery.kind !== 'submitted' || same(q.delivery.answer, row.answer)),
      `Expected ${q.delivery.kind} from source settlement evidence, authorized read returned ${kind} or a different answer`, q);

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

      if (q.annotation.length === 0) add(paper, 'annotation', 'not_applicable');
      for (const expected of q.annotation) {
        if (expected.unknown) {
          add(paper, 'annotation', 'insufficient_evidence', expected.unknown, q, expected.id);
          continue;
        }
        const got = await http(paper, 'student', `/api/v3/annotations/${runId}/${q.nodeId}?phase=${expected.phase}`);
        const hist = got.data?.historical;
        const wrongLayout = hist && (!same(hist.layout, expected.layout)
          || hist.layout != null && hist.layout.questionRevisionId !== q.id);
        compare(paper, 'annotation', hist?.sourceRevision === expected.resolution && hist.sourceResponseId === q.id
          && hist.phase === expected.phase && hist.sealedAt === expected.sealedAt && !wrongLayout
          && hist.bodySha256 === expected.bodyHash && hist.base?.sha256 === expected.baseHash
          && hist.base.width === expected.width && hist.base.height === expected.height
          && typeof hist.base.pngBase64 === 'string' && sha256(Buffer.from(hist.base.pngBase64, 'base64')) === expected.baseHash
          && same(hist.document, expected.document) && hist.access === expected.access,
        got.error ?? got.data?.historicalIssue ?? (wrongLayout
          ? 'Authorized annotation layout differs from the original frozen response revision or geometry'
          : 'Copied original annotation is unreadable or differs for the authorized frozen node'), q, expected.id);
      }
      if (!q.scratch) add(paper, 'scratch', 'not_applicable');
      else if (q.scratch.state === 'legacy_unverified') add(paper, 'scratch', 'insufficient_evidence', 'No verified original scratch version', q, undefined, false);
      else if (q.scratch.state === 'missing' && q.scratch.reason) add(paper, 'scratch', 'insufficient_evidence', q.scratch.reason, q);
      else compare(paper, 'scratch', row.scratchEvidence?.state === q.scratch.state && (q.scratch.state !== 'frozen'
        || row.scratchEvidence.versionId === q.scratch.versionId && row.scratchEvidence.bodySha256 === q.scratch.bodySha256
        && same(row.scratchEvidence.document, q.scratch.document)), 'Authorized original scratch does not match the sealed version', q);
      if (!q.submittedInk) add(paper, 'submitted_ink', 'not_applicable');
      else if (q.submittedInk.unknown) add(paper, 'submitted_ink', 'insufficient_evidence', q.submittedInk.unknown, q, q.submittedInk.id);
      else {
        const vector = row.ink?.documentUrl && await http(paper, 'student', row.ink.documentUrl);
        const png = row.ink?.pngUrl && await http(paper, 'student', row.ink.pngUrl, { binary: true });
        const representation = vector?.data?.representation;
        compare(paper, 'submitted_ink', row.inkState === 'frozen' && png?.bytes && sha256(png.bytes) === q.submittedInk.sha256
          && same(representation?.strokes ?? representation?.elements, q.submittedInk.payload),
        'Submitted handwriting is not readable as its original vector and PNG at the authorized delivery', q, q.submittedInk.id);
      }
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
