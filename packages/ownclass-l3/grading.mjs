import { conflict } from './receipts.mjs';

function prepareGrades(state, grades) {
  const seen = new Set();
  return grades.map(grade => {
    const { slot, bp, epoch, confirm } = grade;
    if (!Number.isInteger(slot) || !state.slots[slot] || seen.has(slot) ||
        !Number.isInteger(bp) || bp < 0 || bp > 10000 ||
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

export function createGradeBatch(once, commitVerdict, commitPublication) {
  return function gradeBatch(actor, row, token, { grades, release, portal = false }) {
    const { id, state } = row;
    const items = prepareGrades(state, grades);
    const first = items[0];
    const request = batchRequest(items, release);
    const stepToken = item => token + ':g:' + item.slot + ':e' + item.epoch;
    const publicationToken = token + ':pub';
    const commit = item => commitVerdict(actor, id, items.length === 1 ? token : stepToken(item), item);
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
      return { ...primary, epochs: items.map(item => item.epoch), phase: last.phase };
    }, {
      body: first ? command(first) : request,
      token: portal ? token : first ? stepToken(first) : publicationToken,
      detail: first?.detail,
      ...(portal ? {} : { group: 'grade-and-release', alternateKind: first ? 'publish' : 'grade' }),
    });
    // 门户不传纪元。专用入口如指定纪元，只能重放首次提交实际使用的那一版。
    const epochs = result.epochs ?? [result.epoch];
    for (const [index, grade] of grades.entries()) {
      if (grade.epoch !== undefined && epochs[index] !== undefined && grade.epoch !== epochs[index]) conflict();
    }
    return result;
  };
}
