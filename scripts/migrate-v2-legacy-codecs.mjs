import crypto from 'node:crypto';
import { dispatchIsAnswered, studentAnswerSchema, teacherAssignmentSchema } from '@tutor/contract';

const assignmentIdSchema = teacherAssignmentSchema.shape.id;

const historicalResponseColumns = [
  'hints_used', 'hints_opened_json', 'rubric_self_json', 'rubric_agent_json', 'rubric_final_json',
  'answer_mutation_id', 'settlement_seq', 'practice_mutation_id', 'practice_request_digest',
  'self_review_verdict', 'self_review_at', 'self_review_revision', 'self_review_mutation_id',
  'review_policy', 'review_eligible', 'self_correct', 'review_revision', 'review_mutation_id', 'review_mutation_hash', 'reviewed_at',
];

export function legacyResponseMetadata(response, ink) {
  const fields = Object.fromEntries(historicalResponseColumns.flatMap(column =>
    Object.hasOwn(response, column) ? [[column, response[column]]] : []));
  const reflections = ink.readReflections(response);
  return Object.keys(fields).length || reflections.length ? { fields, reflections } : undefined;
}

export function decodeLegacyResponseAnswer(raw) {
  if (raw == null) return { kind: 'empty', value: null };
  if (typeof raw !== 'string') return { kind: 'unreadable' };
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { return { kind: 'unreadable' }; }
  if (parsed === null) return { kind: 'empty', value: null };

  const known = studentAnswerSchema.safeParse(parsed);
  if (known.success) {
    return { kind: dispatchIsAnswered(known.data) ? 'text' : 'empty', value: JSON.stringify(known.data), answer: known.data };
  }

  let value;
  if (Array.isArray(parsed)) value = parsed.map(String);
  else if (typeof parsed !== 'object') value = String(parsed);
  else if (typeof parsed.finalAnswer === 'string') value = parsed.finalAnswer;
  else if (typeof parsed.value === 'string' || typeof parsed.value === 'boolean' || typeof parsed.value === 'number') value = String(parsed.value);
  else value = JSON.stringify(parsed);
  const kind = (Array.isArray(value) ? value.length > 0 : value.trim().length > 0) ? 'text' : 'empty';
  return { kind, value };
}

export function hasHandwritingOnlyAnswer(response, answer) {
  return answer.kind === 'empty' && Number(response.answered) === 1 && response.ink_id != null;
}

function legacyAssignmentUuid(teacherId, sourceId, attempt) {
  const digest = crypto.createHash('sha256').update(JSON.stringify(['ownclass:v2:assignment', teacherId, sourceId, attempt])).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export function planLegacyAssignmentIds(assignments) {
  const source = new Map();
  const targets = new Map();
  const reserved = new Set();
  for (const { id, teacher_id: teacherId } of assignments) {
    if (typeof id !== 'string' || !id || source.has(id)) {
      throw new Error(`Legacy assignment identity is missing or ambiguous: ${JSON.stringify(id)}`);
    }
    source.set(id, teacherId);
    if (assignmentIdSchema.safeParse(id).success) {
      targets.set(id, id);
      reserved.add(id.toLowerCase());
    }
  }

  for (const id of [...source.keys()].sort()) {
    if (targets.has(id)) continue;
    let attempt = 0;
    let target = legacyAssignmentUuid(source.get(id), id, attempt);
    while (reserved.has(target)) target = legacyAssignmentUuid(source.get(id), id, ++attempt);
    reserved.add(target);
    targets.set(id, target);
  }
  return targets;
}

export function readLegacyAssignmentIds(db) {
  return planLegacyAssignmentIds(db.prepare('SELECT id, teacher_id FROM assignments').all());
}
