import { digest } from './receipts.mjs';

const deny = () => { throw new Error('INVALID_OR_DENIED'); };

export function publicationAllowed(row) {
  return row.state.published || row.cohort_released === 1 ||
    ['immediate_after_seal', 'on_submit'].includes(row.policy.disclosure);
}

export function canReadFeedback(row, role, submitted) {
  return role === 'teacher' || row.state.phase === 'RELEASED' ||
    (submitted && (row.policy.allowPerQuestionFeedback === true || row.policy.isLesson === true));
}

export function canExtend(row) {
  return row.state.phase === 'LOCKED_EXPIRED' && !row.state.published && row.cohort_released !== 1;
}

export function checkWriteFields(cmd) {
  const { type } = cmd;
  const allowed =
    type === 'draft' ? ['type', 'i', 'layer', 'rev', 'text']
      : type === 'attempt' ? ['type', 'i', 'answer']
        : ['grade', 'confirm'].includes(type) ? ['type', 'i', 'epoch', 'bp']
          : type === 'extend' && Object.hasOwn(cmd, 'newDeadlineMs') ? ['type', 'newDeadlineMs']
            : type === 'errata' ? ['type', 'i'] : ['type'];
  if (!Object.keys(cmd).every(k => allowed.includes(k)) || !allowed.every(k => Object.hasOwn(cmd, k))) deny();
}

// 只校验新命令。已经交卷的同号重试由 once 返回当时的回执。
export function checkDeadlineAccess(actor, row, type) {
  const phase = row.state.phase;
  if (type === 'begin' && phase === 'LOCKED_EXPIRED') throw new Error('NOT_OPEN');
  if (type === 'extend' && !canExtend(row)) throw new Error('NOT_OPEN');
  if (type === 'seal' && !(actor.role === 'system' && phase === 'LOCKED_EXPIRED') &&
      !(actor.role === 'student' && phase === 'IN_PROGRESS')) {
    throw Object.assign(new Error('NOT_OPEN'), { code: 'SEAL_NOT_OPEN' });
  }
}

function commands(row, role) {
  const phase = row.state.phase;
  if (role === 'teacher') {
    const result = ['publish', 'errata'];
    if (['NOT_STARTED', 'IN_PROGRESS'].includes(phase)) result.push('expire');
    if (canExtend(row)) result.push('extend');
    if (row.state.slots.some(s => s.submitted)) result.push('grade', 'confirm');
    return result;
  }
  switch (phase) {
    case 'NOT_STARTED': return ['begin'];
    case 'IN_PROGRESS': return ['draft', 'attempt', 'hint', 'seal'];
    case 'LOCKED_EXPIRED': return [];
    case 'SUBMITTED_FROZEN':
    case 'RELEASED': return ['draft_red', 'draft_book'];
    default: return deny();
  }
}

function validMode(mode) {
  return ['open_study', 'guided_only', 'post_submit_only'].includes(mode);
}

function policyValue(raw) {
  if (raw == null || raw === 'inherit' || validMode(raw)) return raw;
  try { return JSON.parse(raw); } catch { return false; }
}

function companionDecision(row, settings, preference) {
  const { policy, state } = row;
  if (state.phase !== 'IN_PROGRESS' || !['open', 'guided_only', 'socratic_only'].includes(policy.aiAssistance)) {
    return { usable: false, reason: 'assignment_closed' };
  }
  const choices = [
    [policy.aiPolicyMode, 'assignment_override', 'assignment_closed'],
    [typeof preference === 'object' && preference !== null ? preference.mode ?? false : preference,
      'student_override', 'student_closed'],
    [settings == null ? 'open_study' : settings.defaultMode, 'teacher_default', 'teacher_default_closed'],
  ];
  for (const [mode, reason, closed] of choices) {
    if (reason !== 'teacher_default' && (mode === undefined || mode === null || mode === 'inherit')) continue;
    if (!validMode(mode) || mode === 'post_submit_only') return { usable: false, reason: closed };
    return { usable: true, mode: policy.aiAssistance === 'open' ? mode : 'guided_only', reason };
  }
  return { usable: false, reason: 'teacher_default_closed' };
}

function resolveAi(row, get, role) {
  const { space, student, policy, state, deadlineMs, deadlinePassed } = row;
  const has = table => get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", table);
  const preference = has('space_member_profiles') &&
    get('SELECT ai_policy_override FROM space_member_profiles WHERE space_id=? AND principal_id=?', space, student);
  const defaults = has('space_settings_v22') &&
    get('SELECT ai_settings_json FROM space_settings_v22 WHERE space_id=?', space);
  const individual = policyValue(preference?.ai_policy_override);
  const settings = policyValue(defaults?.ai_settings_json);
  const companion = companionDecision(row, settings, individual);
  const policyVersion = digest([
    space, student, row.id, row.cohort_id, policy.aiAssistance, policy.aiPolicyMode, policy.aiPolicyRevision,
    individual, settings?.defaultMode, settings?.aiPolicyRevision, companion, state.phase, state.policyRevision,
    deadlineMs, deadlinePassed, state.deadlineRevision,
  ]);
  const { seq } = get(`SELECT coalesce(max(l.seq),0) AS seq FROM event_links l JOIN causal_events e ON e.seq=l.seq
    WHERE l.run=? AND json_extract(e.skeleton_json,'$.kind') IN ('Attempt','Evaluate','EvaluateSelf',
      'Govern.RunReleased','Govern.RunUnpublished','Govern.Errata','Govern.VerdictRevoked')`, row.id);
  const resultVersion = digest([space, student, row.id, seq, state.slots.map(s => [s.epoch, s.errataEpoch, s.versionId])]);
  return {
    companion, policyVersion, resultVersion,
    canGrade: role === 'teacher' && ['SUBMITTED_FROZEN', 'RELEASED'].includes(state.phase) && state.slots.some(s => s.submitted),
    canReview: state.phase === 'RELEASED',
  };
}

export function createAccessReader(prepare) {
  function readRunRow(db, actor, id, role = actor?.role) {
    if (!['teacher', 'student'].includes(role) || actor?.role !== role ||
        ![actor.id, actor.space, id].every(x => typeof x === 'string' && x.length)) deny();
    const row = prepare(db, `SELECT r.*, l.weights, c.policy_json, c.released AS cohort_released, c.deadline_ms
      FROM oc_runs r JOIN snapshot_locks l ON r.lock=l.lock_id AND l.space_id=r.space
      LEFT JOIN cohort_sessions c ON c.cohort_id=r.cohort_id AND c.space_id=r.space
      WHERE r.id=? AND r.space=?`).get(id, actor.space);
    if (!row || (role !== 'teacher' && row.student !== actor.id)) deny();
    const deadlineMs = row.deadline_override_ms ?? row.deadline_ms ?? null;
    const now = Date.now();
    const deadlinePassed = deadlineMs !== null && now >= deadlineMs;
    const state = JSON.parse(row.state);
    if (deadlinePassed && ['NOT_STARTED', 'IN_PROGRESS'].includes(state.phase)) state.phase = 'LOCKED_EXPIRED';
    return { ...row, state, now, deadlineMs, deadlinePassed, policy: JSON.parse(row.policy_json ?? '{}') };
  }

  function readRunAccess(db, actor, runId) {
    const row = readRunRow(db, actor, runId);
    const { state, deadlineMs, deadlinePassed } = row;
    const { phase } = state;
    const effectiveReleased = phase === 'RELEASED';
    const active = actor.role === 'student' && phase === 'IN_PROGRESS';
    const slots = state.slots.map((s, slot) => ({
      slot,
      canSubmit: active && !s.submitted,
      canAmend: active && Boolean(s.submitted),
      canHint: active,
      canWriteExam: active && !s.submitted,
      canReadFeedback: canReadFeedback(row, actor.role, Boolean(s.submitted)),
    }));
    const ai = resolveAi(row, (sql, ...args) => prepare(db, sql).get(...args), actor.role);
    return {
      phase, effectiveReleased, deadlineMs, deadlinePassed, deadlineRevision: state.deadlineRevision ?? 1,
      policyRevision: state.policyRevision ?? 1, allowedCommands: commands(row, actor.role), slots, ai,
    };
  }

  return { readRunRow, readRunAccess };
}
