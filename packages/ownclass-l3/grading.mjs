import { readPage, writePage } from './delivery.mjs';
import { conflict } from './receipts.mjs';
import { checkRevision, verdictId, writeVerdictComment } from './verdict-targets.mjs';

function prepareGrades(state, grades, origin) {
  const seen = new Set();
  return grades.map(grade => {
    const { slot, bp, epoch, confirm } = grade;
    // 原生命令先核对重放收据，再由状态机在落账前校验分值并返回 BP。
    if (!Number.isInteger(slot) || !state.slots[slot] || seen.has(slot) ||
        (origin !== 'write' && (!Number.isInteger(bp) || bp < 0 || bp > 10000)) ||
        (epoch !== undefined && (!Number.isInteger(epoch) || epoch < 0)) ||
        (confirm !== undefined && typeof confirm !== 'boolean')) throw new Error('INVALID_OR_DENIED');
    seen.add(slot);
    return { ...grade, epoch: epoch ?? state.slots[slot].epoch };
  });
}

const command = grade => ({ type: 'grade', i: grade.slot, epoch: grade.epoch, bp: grade.bp });
const publish = { type: 'publish' };

function batchRequest(grades, release) {
  if (!grades.length) return release ? publish : { type: 'publish', release: false };
  const items = grades.map(({ slot, bp, confirm }) => ({ i: slot, bp, ...(confirm ? { confirm } : {}) }));
  // 门户手批与单题专用入口兼容已有摘要。放榜和多题批改必须绑定整批意图。
  if (items.length === 1 && !release) return { type: 'grade', ...items[0] };
  return { type: 'grade', grades: items, release };
}

// 没有目标字段的入口只能代替对当时唯一交付项的无批语裁定。重放时不再从现有页面猜目标。
function sameVerdict(input, basis) {
  const { target, expectedRevision, rationale, detail, bp } = input;
  if (!basis || !target || rationale || target.scope !== 'slot') return false;
  return target.deliveryId === basis.deliveryId && target.slotId === basis.slotId &&
    (target.nodeId === undefined || target.nodeId === basis.nodeId) &&
    (target.unitId === undefined || target.unitId === 'auto_' + basis.slotId) &&
    Object.keys(target).every(k => ['scope', 'deliveryId', 'slotId', 'unitId', 'nodeId'].includes(k)) &&
    (expectedRevision === undefined || expectedRevision === 'append_only' || expectedRevision === basis.previous) &&
    (detail?.score === undefined || detail.score === bp / 10000);
}

// 只要上一笔手批属于这次交付，原生确认也要更新展示。旧原生页面只记了来源。
export function followsManualGrade(verdict, delivery, id, i) {
  if (!verdict || verdict.revoked) return false;
  if (verdict.deliveryId === undefined || id === undefined) return Boolean(verdict.initial || verdict.source === 'write');
  return delivery?.runId === id && delivery.nodeId === 'node_' + i &&
    delivery.entries?.length === 1 && delivery.factId === verdict.deliveryId;
}

export function createVerdictWriter(get, run) {
  return function writeVerdict(actor, row, token, input, origin, occurred) {
    const { id, state } = row;
    const { slot: i, target, bp, epoch, rationale = null } = input;
    const slot = state.slots[i];
    const page = readPage(get, id, i);
    const delivery = page.data.deliveries?.at(-1);
    if (origin === 'confirm' && !followsManualGrade(page.data.manualVerdict, delivery, id, i)) return null;
    const previous = page.data.manualVerdict?.casRevision ?? 0;
    const basis = delivery?.entries?.length === 1
      ? { deliveryId: delivery.factId, nodeId: delivery.nodeId, slotId: delivery.entries[0].slotId, previous } : null;
    const initial = Boolean(origin !== 'batch' && basis && previous === 0 && slot.kind === 'manual' && slot.submitted &&
      slot.bp === null && slot.epoch === epoch && state.phase !== 'NOT_STARTED' && (!target || sameVerdict(input, basis)));
    // 原生命令的迟到回包和重复批改仍交由状态机处理，不能生成手批事实。
    if (origin === 'write' && !initial) return null;
    if (slot.epoch !== epoch) throw new Error('INVALID_OR_DENIED');
    if (target) {
      if (delivery?.factId !== target.deliveryId) conflict();
      checkRevision(input.expectedRevision, previous, previous === 0);
    }
    const casRevision = (page.data.lastManualRevision ?? previous) + 1;
    const factId = verdictId(id, i, casRevision);
    const fact = { factId, casRevision, runSeq: casRevision };
    const evaluationSeq = ['write', 'confirm'].includes(origin) ? input.evaluationSeq : undefined;
    const gradedAt = new Date(occurred).toISOString();
    const outcome = bp === 10000 ? 'correct' : bp ? 'partial' : 'incorrect';
    const manualVerdict = {
      factId, operationId: token, casRevision, bp, outcome, rationale, revoked: false, gradedBy: actor.id, gradedAt,
      deliveryId: delivery?.factId,
      ...(initial ? { initial } : {}),
      ...(evaluationSeq === undefined ? {} : { source: 'write', evaluationSeq }),
    };
    writePage(run, id, i, 'exam', page, { lastManualRevision: undefined, manualVerdict });
    writeVerdictComment(get, run, id, i, manualVerdict);
    return { payload: { factId, rationale, bp }, receipt: { fact, basis, initial, evaluationSeq } };
  };
}

export function createGradeBatch(once, commitVerdict, commitPublication) {
  return function gradeBatch(actor, row, token, { grades, release, origin = 'teacher' }) {
    const { id, state } = row;
    const gradeOrigin = grades.length === 1 && !release && !grades[0].confirm ? origin : 'batch';
    const items = prepareGrades(state, grades, gradeOrigin);
    const first = items[0];
    const request = batchRequest(items, release);
    const stepToken = item => token + ':g:' + item.slot + ':e' + item.epoch;
    const publicationToken = token + ':pub';
    const commit = item => commitVerdict(actor, id, items.length === 1 ? token : stepToken(item), item, gradeOrigin);
    const result = once(actor, id, request.type, token, request, () => {
      if (!first) {
        return { ack: release ? commitPublication(actor, id) : { phase: state.phase } };
      }
      const primary = commit(first);
      let last = primary.ack;
      for (const item of items.slice(1)) {
        last = once(actor, id, 'grade:' + item.slot, token, command(item), () => commit(item), {
          token: stepToken(item),
        }).ack;
      }
      if (release) {
        last = once(actor, id, 'grade:publish', token, publish, () => ({ ack: commitPublication(actor, id) }), {
          token: publicationToken,
        }).ack;
      }
      return { ...primary, origin, epochs: items.map(item => item.epoch), phase: last.phase };
    }, {
      body: first ? command(first) : request,
      token: origin !== 'teacher' ? token : first ? stepToken(first) : publicationToken,
      detail: first?.detail,
      ...(origin === 'teacher' ? { group: 'grade-and-release', alternateKind: first ? 'publish' : 'grade' } : {}),
      ...(origin === 'write' ? { previousRequest: command(first) } : {}),
    });
    if (first && !result.historical && result.origin !== origin) {
      if ((origin === 'write' || result.origin === 'write') && !result.initial) conflict();
      if (origin === 'portal' && !sameVerdict(first, result.basis)) conflict();
    }
    // 门户不传纪元。专用入口如指定纪元，只能重放首次提交实际使用的那一版。
    const epochs = result.epochs ?? [result.epoch];
    for (const [index, grade] of grades.entries()) {
      if (grade.epoch !== undefined && epochs[index] !== undefined && grade.epoch !== epochs[index]) conflict();
    }
    return result;
  };
}
