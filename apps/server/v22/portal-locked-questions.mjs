import { readLockedPaper } from '../../../packages/ownclass-l1/assets.mjs';
import { safeJsonParse } from './portal-readonly-util.mjs';

function normalizeKernelType(type) {
  switch (type) {
    case 'judge': case 'choice': case 'multi': case 'fill': case 'solve':
    case 'apply': case 'find-error': case 'response': case 'matching': case 'ordering':
      return type;
    case 'short': return 'response';
    default: return 'solve';
  }
}

const publicFields = ['materialRefs', 'groups', 'materials', 'matchingOptions', 'orderingItems',
  'wordMin', 'wordMax', 'prompts', 'items', 'blankCount'];

export function lockedQuestions(db, runRow) {
  const state = JSON.parse(runRow.state);
  const versions = state.slots.map(slot => slot.versionId ?? null);
  const paper = readLockedPaper(db, runRow.space, runRow.lock, { versions });
  if (!paper || paper.items.length !== state.slots.length) throw new Error('EVENT_CONFLICT');
  const target = safeJsonParse(runRow.target, [])[2] || runRow.cohort_entity_id;
  return paper.items.map(({ entityId, slotId, revision, public: pub, restricted: q }, index) => {
    const publicStemMd = pub.stemMd || `第 ${index + 1} 题`;
    return {
      id: String(q.questionLocalId || q.id || entityId || target || `q_${index + 1}`),
      unitId: String(q.unitId || paper.restricted.unitIds?.[0] || target || 'unit_default'),
      type: normalizeKernelType(q.type || pub.type),
      stemMd: String(q.stemMd || publicStemMd),
      publicStemMd,
      options: pub.options?.map((o) => o.text),
      difficulty: q.difficulty ?? 1,
      knowledge: q.knowledge ?? [],
      answers: q.answers ?? null,
      solutionMd: q.solutionMd ?? null,
      slotKind: state.slots?.[index]?.kind || 'manual',
      slotId,
      revision,
      publicFields: Object.fromEntries(publicFields.filter((name) => Object.hasOwn(pub, name)).map((name) => [name, pub[name]])),
    };
  });
}
