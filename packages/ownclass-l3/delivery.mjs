import { studentAnswerFromScalar } from '@tutor/contract';
import { assertDeliveryEntries, assertSubmissionAnswer, evaluateSlotOrShorthand } from '../ownclass-l2/kernel.mjs';
import { digest } from './receipts.mjs';

const questionTypes = new Set(['judge', 'choice', 'multi', 'fill', 'solve', 'apply', 'find-error', 'response', 'matching', 'ordering']);

function scalarPayload(answer) {
  if (answer === null) return { kind: 'explicit_blank' };
  if (answer?.kind === 'choice') return { kind: 'scalar', value: String(answer.index) };
  if (answer?.kind === 'response' && !answer.title) return { kind: 'scalar', value: answer.body };
  return { kind: 'scalar', value: answer?.kind ? JSON.stringify(answer) : answer };
}

export function prepareDelivery(question, item) {
  const { slot, companionInk } = item;
  const entries = item.entries === undefined
    ? [{ slotId: 'slot_0', payload: scalarPayload(item.answer) }]
    : assertDeliveryEntries(item.entries, companionInk);
  const payload = entries[0]?.payload;
  let answer = item.answer;
  if (item.entries !== undefined) {
    if (!payload) throw new Error('INVALID_OR_DENIED');
    answer = payload.kind === 'scalar' ? payload.value : payload.kind === 'artifact_ref' ? '[ink:' + payload.ref.artifactId + ']' : null;
  }
  if (answer === undefined) throw new Error('INVALID_OR_DENIED');
  assertSubmissionAnswer(answer);
  const type = question?.type ?? question?.kind;
  const parsed = questionTypes.has(type) ? studentAnswerFromScalar(type, answer) : null;
  const normalized = parsed ?? answer;
  const intent = {
    slot,
    entries: entries.map((entry, i) => i === 0 && entry.payload.kind === 'scalar'
      ? { ...entry, payload: { kind: 'scalar', value: normalized } } : entry),
    companionInk,
  };
  return { ...item, entries, answer, intent, question, parsed };
}

export function gradeDelivery({ question, parsed, answer }) {
  if (!question || (!question.answers && !Object.hasOwn(question, 'answer'))) return null;
  const result = evaluateSlotOrShorthand(question, question.type ? parsed ?? undefined : answer);
  return result.bp === null ? null : result;
}

export function* frozenDrafts(slots, readPages) {
  for (const [slot, { submitted, epoch }] of slots.entries()) {
    if (submitted) continue;
    const { snapshot, round } = readPages(slot);
    if (!snapshot.rev && !round.rev) continue;
    const cmd = { type: 'freeze_draft', i: slot, epoch };
    yield { slot, epoch, body: { cmd, snapshot, round } };
  }
}

export function deliveryFact(row, item, operationId, sequence, exposure) {
  const { slot, entries, clientElapsedMs } = item;
  const nodeId = 'node_' + slot;
  return {
    envelopeVersion: 1,
    payloadVersion: 1,
    factId: ('del_' + row.id + '_' + slot + '_' + sequence).replace(/[^A-Za-z0-9_.:-]/g, '_'),
    runSeq: sequence,
    runId: row.id,
    operationId,
    payloadHash: 'sha256:jcs-v1:' + digest(entries),
    actorOpaqueId: row.student,
    actorKind: 'learner',
    recordedAt: new Date().toISOString(),
    kind: 'delivery',
    nodeId,
    attemptId: 'att_' + nodeId + '_1',
    entries,
    ...(typeof clientElapsedMs === 'number' ? { clientElapsedMs } : {}),
    isPostReveal: exposure >= 2,
  };
}

export function readPage(get, id, slot, layer = 'exam') {
  const row = get('SELECT rev, content FROM oc_pages WHERE run=? AND slot=? AND layer=?', id, slot, layer);
  if (!row) return { rev: 0, data: {} };
  let data;
  try {
    data = JSON.parse(row.content);
  } catch {
    // 原生四图层接口也允许直接保存文本。
    data = null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) data = { draftValue: row.content };
  return { rev: row.rev, data };
}

export function writePage(run, id, slot, layer, current, patch) {
  run(`INSERT INTO oc_pages(run, slot, layer, rev, content) VALUES(?,?,?,?,?)
    ON CONFLICT(run, slot, layer) DO UPDATE SET rev=excluded.rev, content=excluded.content`,
  id, slot, layer, current.rev + 1, JSON.stringify({ ...current.data, ...patch }));
}
