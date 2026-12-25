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
    case 'LOCKED_EXPIRED': return ['seal'];
    case 'SUBMITTED_FROZEN':
    case 'RELEASED': return ['draft_red', 'draft_book'];
    default: return deny();
  }
}

function validMode(mode) {
  return ['open_study', 'guided_only', 'post_submit_only'].includes(mode);
}

function resolveCompanion(row, get) {
  const { policy, state, space, student } = row;
  if (state.phase !== 'IN_PROGRESS' || !['open', 'guided_only', 'socratic_only'].includes(policy.aiAssistance)) {
    return { usable: false, reason: 'assignment_closed' };
  }
  const has = table => get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", table);
  const preference = has('space_member_profiles') &&
    get('SELECT ai_policy_override FROM space_member_profiles WHERE space_id=? AND principal_id=?', space, student);
  const defaults = has('space_settings_v22') &&
    get('SELECT ai_settings_json FROM space_settings_v22 WHERE space_id=?', space);
  const raw = preference?.ai_policy_override ?? null;
  const parsed = validMode(raw) || raw === 'inherit' ? raw : JSON.parse(raw);
  const individual = typeof parsed === 'string' ? parsed : parsed?.mode;
  const teacher = JSON.parse(defaults?.ai_settings_json ?? '{}')?.defaultMode ?? 'open_study';
  const [mode, reason] = validMode(policy.aiPolicyMode) ? [policy.aiPolicyMode, 'assignment_override']
    : validMode(individual) ? [individual, 'student_override'] : [teacher, 'teacher_default'];
  if (!validMode(mode) || mode === 'post_submit_only') {
    return { usable: false, reason: reason === 'teacher_default' ? 'teacher_default_closed' : reason.replace('_override', '_closed') };
  }
  return { usable: true, mode: policy.aiAssistance === 'open' ? mode : 'guided_only', reason };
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
    const ai = {
      companion: resolveCompanion(row, (sql, ...args) => prepare(db, sql).get(...args)),
      canGrade: actor.role === 'teacher' && (phase === 'SUBMITTED_FROZEN' || effectiveReleased),
      canReview: effectiveReleased,
    };
    return {
      phase, effectiveReleased, deadlineMs, deadlinePassed, deadlineRevision: state.deadlineRevision ?? 1,
      policyRevision: state.policyRevision ?? 1, allowedCommands: commands(row, actor.role), slots, ai,
    };
  }

  return { readRunRow, readRunAccess };
}
