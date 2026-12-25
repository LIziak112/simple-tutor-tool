import { readPage } from './delivery.mjs';
import { conflict } from './receipts.mjs';

const missing = () => { throw new Error('MISSING_VERDICT'); };
const invalid = () => { throw new Error('INVALID_OR_DENIED'); };

export function verdictId(runId, slot, revision) {
  return ('vrd_' + runId + '_' + slot + '_' + revision).replace(/[^A-Za-z0-9_.:-]/g, '_');
}

export function checkRevision(expected, previous, first) {
  if (first && (expected === undefined || expected === 'append_only')) return;
  if (!Number.isSafeInteger(expected) || expected < 0) invalid();
  if (expected !== previous) conflict();
}

export function targetSlot(get, row, target) {
  if (target?.scope !== 'slot' || !target.deliveryId || !target.slotId ||
      !Object.keys(target).every(k => ['scope', 'deliveryId', 'slotId', 'nodeId', 'unitId'].includes(k))) invalid();
  let slot;
  for (const i of row.state.slots.keys()) {
    const { deliveries = [] } = readPage(get, row.id, i).data;
    for (const delivery of deliveries) {
      if (delivery.factId !== target.deliveryId) continue;
      if (slot !== undefined || delivery.runId !== row.id || delivery.nodeId !== 'node_' + i ||
          delivery.entries?.length !== 1 || delivery.entries[0].slotId !== target.slotId ||
          (target.nodeId !== undefined && target.nodeId !== delivery.nodeId) ||
          (target.unitId !== undefined && target.unitId !== 'auto_' + target.slotId)) missing();
      slot = i;
    }
  }
  return slot ?? missing();
}

export function checkDelivery(item, previous, intent) {
  if (item.entries.length !== 1 || item.entries[0].slotId !== 'slot_0') invalid();
  const { amendsDeliveryId } = item.entries[0];
  const current = previous.at(-1);
  if (amendsDeliveryId !== undefined || intent?.mode === 'continue') {
    if (!current || amendsDeliveryId !== current.factId || intent?.mode !== 'continue' ||
        intent.attemptId !== current.attemptId) conflict();
  } else if (intent?.mode === 'start_new' && intent.expectedAttemptCount !== (current ? 1 : 0)) {
    conflict();
  }
}

export function resolveRevocation(get, row, revokedFactId, expectedRevision, target) {
  const matches = [];
  for (const i of row.state.slots.keys()) {
    const page = readPage(get, row.id, i);
    const manual = page.data.manualVerdict;
    if (manual && !manual.revoked && manual.factId === revokedFactId) matches.push({ i, page, manual });
  }
  if (matches.length !== 1) missing();
  const { i, page, manual } = matches[0];
  const delivery = page.data.deliveries?.at(-1);
  if (!delivery || delivery.entries?.length !== 1 || delivery.runId !== row.id || delivery.nodeId !== 'node_' + i ||
      (manual.deliveryId !== undefined && manual.deliveryId !== delivery.factId)) missing();
  if (target !== undefined && (targetSlot(get, row, target) !== i || delivery.factId !== target.deliveryId)) missing();
  if (expectedRevision === undefined) {
    if (!Number.isSafeInteger(manual.casRevision) || manual.casRevision < 1 ||
        verdictId(row.id, i, manual.casRevision) !== revokedFactId) missing();
  } else checkRevision(expectedRevision, manual.casRevision, false);
  return { i, page, manual };
}
