import { isDeepStrictEqual } from 'node:util';
import { gradingPolicyOf, questionTypeSchema } from '@tutor/contract';

export const lockItemsSchema = `
CREATE TABLE IF NOT EXISTS snapshot_lock_items(
  lock_id TEXT NOT NULL REFERENCES snapshot_locks(lock_id),
  position INTEGER NOT NULL CHECK(position>=-1),
  slot_id TEXT,
  entity_id TEXT NOT NULL,
  rev TEXT NOT NULL,
  source_version INTEGER NOT NULL CHECK(source_version IN (0,2)),
  public TEXT NOT NULL,
  PRIMARY KEY(lock_id, position),
  UNIQUE(lock_id, slot_id),
  CHECK((position=-1 AND slot_id IS NULL) OR (position>=0 AND slot_id IS NOT NULL))
) STRICT;
CREATE TRIGGER IF NOT EXISTS locked_item_delete BEFORE DELETE ON snapshot_lock_items
BEGIN SELECT RAISE(ABORT,'LOCKED');END;
CREATE TRIGGER IF NOT EXISTS locked_item_update BEFORE UPDATE ON snapshot_lock_items
BEGIN SELECT RAISE(ABORT,'LOCKED');END;
CREATE TRIGGER IF NOT EXISTS locked_item_replace BEFORE INSERT ON snapshot_lock_items
WHEN EXISTS(SELECT 1 FROM snapshot_lock_items WHERE lock_id=NEW.lock_id AND (position=NEW.position OR slot_id=NEW.slot_id))
BEGIN SELECT RAISE(ABORT,'LOCKED');END;`;

export function assertWeights(weights, message = 'WEIGHTS') {
  if (!Array.isArray(weights) || !weights.length) throw new Error(message);
  let sum = 0;
  for (const weight of weights) {
    if (!Number.isInteger(weight) || weight < 1 || weight > 10000) throw new Error(message);
    sum += weight;
  }
  if (sum !== 10000) throw new Error(message);
}

function assertRubric(question) {
  const items = question.rubric?.items;
  if (!items) return;
  const ids = new Set(items.map((item) => item.id.trim()));
  if (ids.has('') || ids.size !== items.length) throw new Error('RUBRIC_WEIGHTS');
  assertWeights(items.map((item) => item.weightBp), 'RUBRIC_WEIGHTS');
}

// 课程目录可以只有章节。正式卷面才要求题序、引用和配分逐项一致。
export function paperManifest(body, weights) {
  assertWeights(weights);
  assertRubric(body);
  if (body.questions) {
    if (body.questions.length !== weights.length) throw new Error('WEIGHTS');
    for (const question of body.questions) assertRubric(question);
  }
  const items = body.manifest?.items;
  if (!items) return [];
  if (body.type === 'course') return items.length === weights.length ? items : [];
  if (items.length !== weights.length) throw new Error('MANIFEST_WEIGHTS');
  const previous = new Map();
  for (const [i, item] of items.entries()) {
    const parent = item.parentId ?? null;
    if (!item.entityId?.trim() || !Number.isSafeInteger(item.order) || item.order <= (previous.get(parent) ?? -1)) {
      throw new Error('INVALID_MANIFEST');
    }
    previous.set(parent, item.order);
    if (item.weightBp !== weights[i]) throw new Error('MANIFEST_WEIGHTS');
  }
  return items;
}

export function assertPaperChild(body, question, index) {
  if (body.type === 'course') return;
  // 允许只有解题过程、没有标准答案的手批题。讲义和目录不能充当试题。
  if (!questionTypeSchema.safeParse(question.type).success ||
      (question.answers === undefined && gradingPolicyOf(question) !== 'manual_only')) {
    throw new Error('INVALID_MANIFEST_QUESTION');
  }
  assertRubric(question);
  const embedded = body.questions?.[index];
  if (embedded) {
    // 旧入口在内嵌题上额外填写题号和单元号。其余字段必须与同一修订相符。
    const normalized = { id: question.questionLocalId ?? body.manifest.items[index].entityId, unitId: body.unitIds?.[0], ...question };
    if (!isDeepStrictEqual(embedded, question) && !isDeepStrictEqual(embedded, normalized)) throw new Error('MANIFEST_REVISION');
  }
}
