import { randomUUID } from 'node:crypto';
import { readLockedPaper } from '../ownclass-l1/assets.mjs';
import { append, buildSkeleton, DETERMINISTIC_GRADER_ID, DETERMINISTIC_RULE_VERSION } from '../ownclass-l2/kernel.mjs';

export function runPaper(db, row) {
  let paper;
  try {
    paper = readLockedPaper(db, row.space, row.lock, { versions: row.state.slots.map(s => s.versionId ?? null) });
  } catch (error) {
    if (['LOCK_SOURCE_MISSING', 'COMPONENT_SHAPE', 'SCHEMA_VERSION', 'REVISION_MISMATCH', 'MANIFEST_REVISION'].includes(error.message)) {
      error.code = 'LOCKED_PAPER_UNAVAILABLE';
    }
    throw error;
  }
  if (!paper || paper.items.length !== row.state.slots.length) {
    throw Object.assign(new Error('EVENT_CONFLICT'), { code: 'LOCKED_PAPER_UNAVAILABLE' });
  }
  return paper;
}

export function lockedQuestions(db, row) {
  // 事件保留整卷修订和槽下标。每题正文只取该下标绑定的冻结子修订。
  return runPaper(db, row).items.map(item => item.restricted);
}

export function questionKeys(db, row) {
  const parent = JSON.parse(row.target)[2];
  const { restricted, items } = runPaper(db, row);
  return items.map((item, i) => {
    const { originEntityId } = row.state.slots[i];
    if (originEntityId) return originEntityId;
    if (restricted.manifest?.items?.length) return item.entityId ?? parent;
    if (!restricted.questions?.[i]) return parent;
    const local = item.entityId ?? item.slotId;
    const duplicate = items.some((other, index) => index !== i && other.entityId === local);
    return JSON.stringify(duplicate ? [parent, local, item.slotId] : [parent, local]);
  });
}

export function exposureFor(state, slot) {
  return state.slots[slot]?.exposure ?? state.exposure ?? 0;
}

export function recordObservation(previous, state, slot, observationType) {
  if (observationType === 'reveal') state.exposure = 3;
  if (state.slots.length === 1) return;
  // 旧场次只有全卷水位，保留既有暴露。新提示只提升所指题目，无题号的原生命令仍作用于全卷。
  const level = observationType === 'reveal' ? 3 : 2;
  for (const [i, item] of state.slots.entries()) {
    const before = exposureFor(previous, i);
    item.exposure = slot === null || slot === i ? Math.max(before, level) : before;
  }
}

function outputForm(question) {
  const type = question?.type ?? question?.kind;
  if (['choice', 'multi', 'judge', 'matching', 'ordering'].includes(type)) return 'recognition';
  return type === 'fill' ? 'cued' : 'constructed';
}

function studentFlag(all, runId, slot) {
  const flags = slot === null
    ? all('SELECT student_flag FROM participant_draft_meta WHERE run=? AND student_flag IS NOT NULL', runId)
    : all('SELECT student_flag FROM participant_draft_meta WHERE run=? AND slot=?', runId, slot);
  if (flags.some(row => row.student_flag === 'unsure')) return 'unsure';
  return flags.some(row => row.student_flag === 'confident') ? 'confident' : null;
}

export function evidenceWriter(db, { get, all, run, concepts }) {
  function updateAi(row, state) {
    if (get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='staging_proposals_v22'") &&
        get('SELECT 1 FROM staging_proposals_v22 WHERE space=? AND run=? AND id=? LIMIT 1', row.space, row.id, row.student)) {
      state.ai = Math.max(state.ai ?? 0, 1);
    }
  }

  function record(actor, row, state, kind, {
    slot = null, epoch = 0, bp = null, parent = null, body, payload,
    authority = actor.role, occurred = Date.now(), question, eventId = 'evt:' + randomUUID(),
  }) {
    const prior = parent?.envelope;
    const currentExposure = exposureFor(state, slot);
    const envelope = {
      authority,
      // 作答后仍可看提示。只给新裁定签发本题的最新水位，原作答的信封保持不变。
      exposure: kind === 'Evaluate' ? Math.max(prior?.exposure ?? 0, currentExposure) : prior?.exposure ?? currentExposure,
      ai: prior?.ai ?? state.ai ?? 0,
      container: prior?.container ?? row.policy.containerKind ?? 'assignment',
    };
    const graderId = kind === 'EvaluateSelf' ? 'ownclass.student-self-review'
      : kind === 'Evaluate' ? (authority === 'teacher' ? 'ownclass.teacher-rubric' : DETERMINISTIC_GRADER_ID) : null;
    const ruleVersion = kind === 'EvaluateSelf' ? 'v2.2.0' : graderId ? DETERMINISTIC_RULE_VERSION : null;
    const skeleton = buildSkeleton({
      kind, spaceId: row.space, slot, errataEpoch: epoch, graderId, ruleVersion,
      parentSeqs: parent ? [parent.seq] : [],
      envelope: {
        ...envelope,
        outputForm: prior?.outputForm ?? outputForm(question),
        studentFlag: prior ? prior.studentFlag : studentFlag(all, row.id, slot),
      },
    });
    const n = append(db, {
      eventId, lockId: row.lock, spaceId: row.space, actorRole: authority, errataEpoch: epoch,
      graderId, ruleVersion, conceptIds: parent?.conceptIds ?? concepts(row.lock),
      occurred, bp, skeleton, payload: JSON.stringify(payload ?? { body, envelope }),
    });
    run('INSERT INTO event_links VALUES(?,?,?)', n, row.id, actor.id);
    return n;
  }

  return { updateAi, record };
}
