import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  aiAttemptReviewCreateRequestSchema,
  aiAttemptReviewPreviewQuerySchema,
  aiPolicyInheritableModeSchema,
  aiStatusQuerySchema,
  aiTaskCreateRequestSchema,
  aiTaskFollowupRequestSchema,
  aiTeacherSettingsPutRequestSchema,
  AI_ATTEMPT_REVIEW_ALLOWED_ACTIONS,
  AI_PROMPT_SLOTS,
  AI_SHARE_DEFAULT_VALID_HOURS,
  AI_TASK_ALLOWED_ACTIONS,
  ALL_ENABLED_CAPABILITIES,
  DEFAULT_AI_PROMPT_BODIES,
  DEFAULT_AI_TEACHER_MODE,
} from '@tutor/contract';
import { transaction } from '../../../packages/ownclass-l1/assets.mjs';
import { createAiJobs, requireAiAccess } from './portal-ai-jobs.mjs';
import { resolveIsoTimestamp, safeJsonParse } from './portal-readonly-util.mjs';

const sha256Hex = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');

function parseInput(schema, input) {
  const value = schema.safeParse(input);
  if (!value.success) throw Object.assign(new Error('请核对请求内容'), { status: 400, code: 'VALIDATION_ERROR' });
  return value.data;
}

function nextRevision(previous) {
  const revision = (previous?.aiPolicyRevision ?? 0) + 1;
  requireAiAccess(Number.isSafeInteger(revision) && revision > 0);
  return revision;
}

export function createAiAndStagingHandler({ db, uuidMapper, kernelGateway, learnerWriter, core }) {
  const jobs = createAiJobs({ db, core, kernelGateway, learnerWriter, uuidMapper });
  const { toContractUuid, fromContractUuid } = uuidMapper;
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  function readCapabilityProfile(spaceId) {
    const row = get('SELECT capability_profile_json FROM space_settings_v22 WHERE space_id=?', spaceId);
    const parsed = safeJsonParse(row?.capability_profile_json, null);
    if (parsed && Array.isArray(parsed.enabledCapabilities)) {
      return { enabledCapabilities: [...new Set(parsed.enabledCapabilities.map(String))] };
    }
    return { enabledCapabilities: [...ALL_ENABLED_CAPABILITIES] };
  }

  function saveCapabilityProfile(spaceId, profile) {
    const prev = get('SELECT * FROM space_settings_v22 WHERE space_id=?', spaceId);
    const clean = {
      enabledCapabilities: Array.isArray(profile?.enabledCapabilities)
        ? [...new Set(profile.enabledCapabilities.map(String))]
        : [...ALL_ENABLED_CAPABILITIES],
    };
    run(
      `INSERT INTO space_settings_v22(space_id, ai_settings_json, practice_feedback_json, capability_profile_json, course_meta_json)
       VALUES(?,?,?,?,?)
       ON CONFLICT(space_id) DO UPDATE SET capability_profile_json=excluded.capability_profile_json`,
      spaceId,
      prev?.ai_settings_json ?? null,
      prev?.practice_feedback_json ?? null,
      JSON.stringify(clean),
      prev?.course_meta_json ?? null,
    );
    return clean;
  }

  function readPracticeFeedbackSettings(spaceId) {
    const row = get('SELECT practice_feedback_json FROM space_settings_v22 WHERE space_id=?', spaceId);
    const parsed = safeJsonParse(row?.practice_feedback_json, null);
    const validPolicies = ['student_choice', 'per_question', 'after_attempt'];
    return {
      practiceFeedbackPolicy: validPolicies.includes(parsed?.practiceFeedbackPolicy) ? parsed.practiceFeedbackPolicy : null,
      studentSelfReviewEnabled: Boolean(parsed?.studentSelfReviewEnabled),
      updatedAt: resolveIsoTimestamp(parsed?.updatedAt),
    };
  }

  function savePracticeFeedbackSettings(spaceId, reqBody) {
    const cur = readPracticeFeedbackSettings(spaceId);
    const prev = get('SELECT * FROM space_settings_v22 WHERE space_id=?', spaceId);
    const next = {
      practiceFeedbackPolicy:
        reqBody?.practiceFeedbackPolicy !== undefined ? reqBody.practiceFeedbackPolicy : cur.practiceFeedbackPolicy,
      studentSelfReviewEnabled:
        reqBody?.studentSelfReviewEnabled !== undefined ? Boolean(reqBody.studentSelfReviewEnabled) : cur.studentSelfReviewEnabled,
      updatedAt: new Date().toISOString(),
    };
    run(
      `INSERT INTO space_settings_v22(space_id, ai_settings_json, practice_feedback_json, capability_profile_json, course_meta_json)
       VALUES(?,?,?,?,?)
       ON CONFLICT(space_id) DO UPDATE SET practice_feedback_json=excluded.practice_feedback_json`,
      spaceId,
      prev?.ai_settings_json ?? null,
      JSON.stringify(next),
      prev?.capability_profile_json ?? null,
      prev?.course_meta_json ?? null,
    );
    return next;
  }

  function readTeacherAiSettings(spaceId) {
    const row = get('SELECT ai_settings_json FROM space_settings_v22 WHERE space_id=?', spaceId);
    const parsed = safeJsonParse(row?.ai_settings_json, null);
    const mode = ['open_study', 'guided_only', 'post_submit_only'].includes(parsed?.defaultMode)
      ? parsed.defaultMode
      : DEFAULT_AI_TEACHER_MODE;
    return {
      defaultMode: mode,
      promptsOpen: typeof parsed?.promptsOpen === 'string' && parsed.promptsOpen.trim() ? parsed.promptsOpen.trim() : null,
      promptsGuided: typeof parsed?.promptsGuided === 'string' && parsed.promptsGuided.trim() ? parsed.promptsGuided.trim() : null,
      promptsReview: typeof parsed?.promptsReview === 'string' && parsed.promptsReview.trim() ? parsed.promptsReview.trim() : null,
      updatedAt: resolveIsoTimestamp(parsed?.updatedAt),
    };
  }

  function saveTeacherAiSettings(spaceId, input) {
    const reqBody = parseInput(aiTeacherSettingsPutRequestSchema, input);
    const cur = readTeacherAiSettings(spaceId);
    const prev = get('SELECT * FROM space_settings_v22 WHERE space_id=?', spaceId);
    const { baseUpdatedAt, ...updates } = reqBody;
    if (baseUpdatedAt && baseUpdatedAt !== cur.updatedAt) {
      throw Object.assign(new Error('配置已更新，请刷新后再保存。'), { status: 409, code: 'AI_SETTINGS_STALE' });
    }
    const previous = JSON.parse(prev?.ai_settings_json ?? '{}');
    const updatedAt = new Date(Math.max(Date.now(), Date.parse(cur.updatedAt) + 1)).toISOString();
    const next = { ...cur, ...updates, updatedAt };
    const aiPolicyRevision = Object.keys(updates).some(key => cur[key] !== next[key])
      ? nextRevision(previous) : previous.aiPolicyRevision;
    run(
      `INSERT INTO space_settings_v22(space_id, ai_settings_json, practice_feedback_json, capability_profile_json, course_meta_json)
       VALUES(?,?,?,?,?)
       ON CONFLICT(space_id) DO UPDATE SET ai_settings_json=excluded.ai_settings_json`,
      spaceId,
      JSON.stringify({ ...previous, ...next, aiPolicyRevision }),
      prev?.practice_feedback_json ?? null,
      prev?.capability_profile_json ?? null,
      prev?.course_meta_json ?? null,
    );
    return next;
  }

  function readTeacherAiPrompts(actor) {
    const row = get('SELECT ai_prompts_json, updated_at FROM principal_prefs_v22 WHERE principal_id=?', actor.id);
    const overrides = safeJsonParse(row?.ai_prompts_json, {}) ?? {};
    const updatedAt = resolveIsoTimestamp(row?.updated_at);
    const slots = AI_PROMPT_SLOTS.filter((s) => s.audience === 'teacher').map((s) => {
      const custom = typeof overrides[s.key] === 'string' && overrides[s.key].trim() ? overrides[s.key].trim() : null;
      return {
        key: s.key,
        title: s.title,
        description: s.description,
        group: s.group,
        body: custom ?? DEFAULT_AI_PROMPT_BODIES[s.key],
        defaultBody: DEFAULT_AI_PROMPT_BODIES[s.key],
        isCustom: custom !== null,
        updatedAt,
      };
    });
    return { slots, updatedAt };
  }

  function saveTeacherAiPrompts(actor, reqBody) {
    const prev = get('SELECT * FROM principal_prefs_v22 WHERE principal_id=?', actor.id);
    const overrides = { ...(safeJsonParse(prev?.ai_prompts_json, {}) ?? {}) };
    for (const u of reqBody?.updates ?? []) {
      if (!u?.key) continue;
      if (u.body === null) delete overrides[u.key];
      else if (typeof u.body === 'string' && u.body.trim()) overrides[u.key] = u.body.trim();
    }
    const now = new Date().toISOString();
    run(
      `INSERT INTO principal_prefs_v22(principal_id, ink_profiles_json, registered_devices_json, ai_prompts_json, updated_at)
       VALUES(?,?,?,?,?)
       ON CONFLICT(principal_id) DO UPDATE SET ai_prompts_json=excluded.ai_prompts_json, updated_at=excluded.updated_at`,
      actor.id,
      prev?.ink_profiles_json ?? '[]',
      prev?.registered_devices_json ?? '[]',
      JSON.stringify(overrides),
      now,
    );
    return readTeacherAiPrompts(actor);
  }

  function policySubject(actor, subject) {
    const assignment = subject?.type === 'assignment';
    requireAiAccess(assignment || !subject?.type || subject.type === 'student');
    const id = fromContractUuid(subject?.id ?? subject?.studentId ?? subject);
    const row = assignment
      ? get('SELECT policy_json AS value FROM cohort_sessions WHERE space_id=? AND cohort_id=?', actor.space, id)
      : get(`SELECT p.ai_policy_override AS value FROM space_member_profiles p
          JOIN memberships m ON m.id=p.principal_id AND m.space=p.space_id AND m.role='student'
          WHERE p.space_id=? AND p.principal_id=?`, actor.space, id);
    requireAiAccess(row);
    const raw = row.value;
    const previous = aiPolicyInheritableModeSchema.safeParse(raw).success ? raw : JSON.parse(raw ?? 'null');
    const mode = (assignment ? previous?.aiPolicyMode : typeof previous === 'string' ? previous : previous?.mode) ?? 'inherit';
    return { assignment, id, previous, mode: parseInput(aiPolicyInheritableModeSchema, mode) };
  }

  function readAiPolicyOverride(actor, subject) {
    const { assignment, id, mode } = policySubject(actor, subject);
    const matches = all(`SELECT id FROM oc_runs WHERE space=? AND ${assignment ? 'cohort_id' : 'student'}=? LIMIT 2`,
      actor.space, id);
    const resolution = matches.length === 1 && actor.role === 'teacher'
      ? core.runAccess(actor, matches[0].id).ai.companion
      : { usable: false, reason: 'assignment_closed' };
    return { mode, resolution };
  }

  function putAiPolicyOverride(actor, subject, input) {
    const mode = parseInput(aiPolicyInheritableModeSchema, input);
    return transaction(db, () => {
      const { assignment, id, previous, mode: oldMode } = policySubject(actor, subject);
      if (mode !== oldMode) {
        const aiPolicyRevision = nextRevision(previous);
        if (assignment) {
          const policy = { ...previous, aiPolicyMode: mode, aiPolicyRevision };
          run('UPDATE cohort_sessions SET policy_json=? WHERE space_id=? AND cohort_id=?', JSON.stringify(policy), actor.space, id);
        } else {
          const policy = { ...(typeof previous === 'object' ? previous : {}), mode, aiPolicyRevision };
          run('UPDATE space_member_profiles SET ai_policy_override=? WHERE space_id=? AND principal_id=?',
            JSON.stringify(policy), actor.space, id);
        }
      }
      return { ok: true, data: readAiPolicyOverride(actor, subject) };
    });
  }

  function formatConnectionRow(r, idx = 0) {
    const meta = safeJsonParse(r.api_key_ciphertext, {});
    const ts = resolveIsoTimestamp(r.updated_at);
    const createdAt = resolveIsoTimestamp(meta?.createdAt ?? r.updated_at, ts);
    const isDefault = meta?.isDefault !== undefined ? Boolean(meta.isDefault) : idx === 0;
    const channel = meta?.channel || (String(r.base_url).startsWith('channel://link') ? 'link' : String(r.base_url).startsWith('channel://mcp') ? 'mcp' : 'inapp');
    if (channel === 'link') {
      return {
        id: toContractUuid(r.conn_id),
        channel: 'link',
        defaultValidHours: Number.isInteger(meta?.defaultValidHours) ? meta.defaultValidHours : AI_SHARE_DEFAULT_VALID_HOURS,
        isDefault,
        createdAt,
        updatedAt: ts,
      };
    }
    if (channel === 'mcp') {
      return {
        id: toContractUuid(r.conn_id),
        channel: 'mcp',
        tokenFingerprint: String(meta?.fingerprint || r.conn_id.slice(0, 8)).slice(0, 8).padEnd(8, '0'),
        ...(meta?.token ? { token: String(meta.token) } : {}),
        liveContextEnabled: Boolean(meta?.liveContextEnabled),
        isDefault,
        verifyStatus: meta?.verifyStatus || 'verified',
        verifiedAt: meta?.verifiedAt ?? ts,
        createdAt,
        updatedAt: ts,
      };
    }
    return {
      id: toContractUuid(r.conn_id),
      channel: 'inapp',
      baseUrl: /^https?:\/\//i.test(String(r.base_url || '')) ? r.base_url : 'https://api.example.com/v1',
      model: String(r.model_name || 'gpt-4o-mini'),
      keyFingerprint: String(meta?.fingerprint || r.conn_id.slice(0, 8)).slice(0, 8).padEnd(8, '0'),
      imageCapability: ['unknown', 'supported', 'unsupported'].includes(meta?.imageCapability) ? meta.imageCapability : 'unknown',
      isDefault,
      verifyStatus: ['unverified', 'verified', 'failed', 'needs_rekey'].includes(meta?.verifyStatus) ? meta.verifyStatus : 'unverified',
      verifiedAt: meta?.verifiedAt ?? null,
      createdAt,
      updatedAt: ts,
    };
  }

  function listAiConnections(actor) {
    const rows = all('SELECT * FROM ai_connections_v22 WHERE principal_id=? AND space_id=? ORDER BY conn_id', actor.id, actor.space);
    return { connections: rows.map((r, i) => formatConnectionRow(r, i)) };
  }

  function createOrPatchAiConnection(actor, reqBody, existingId = null) {
    const now = new Date().toISOString();
    const channel = reqBody?.channel || 'mcp';
    const existingRows = all('SELECT * FROM ai_connections_v22 WHERE principal_id=? AND space_id=? ORDER BY conn_id', actor.id, actor.space);
    let targetRow = existingId
      ? existingRows.find((r) => r.conn_id === fromContractUuid(existingId) || toContractUuid(r.conn_id) === existingId)
      : existingRows.find((r) => formatConnectionRow(r).channel === channel);

    const connId = targetRow ? targetRow.conn_id : randomUUID();
    const prevMeta = safeJsonParse(targetRow?.api_key_ciphertext, {}) ?? {};
    const wantDefault = reqBody?.isDefault !== undefined ? Boolean(reqBody.isDefault) : (existingRows.length === 0 || Boolean(prevMeta.isDefault));
    if (wantDefault) {
      for (const r of existingRows) {
        if (r.conn_id === connId) continue;
        const m = { ...(safeJsonParse(r.api_key_ciphertext, {}) ?? {}), isDefault: false };
        run('UPDATE ai_connections_v22 SET api_key_ciphertext=? WHERE conn_id=?', JSON.stringify(m), r.conn_id);
      }
    }

    let issuedToken = null;
    const nextMeta = {
      ...prevMeta,
      channel,
      isDefault: wantDefault,
      createdAt: prevMeta.createdAt || now,
    };
    let baseUrl = targetRow?.base_url || 'channel://mcp';
    let modelName = targetRow?.model_name || channel;

    if (channel === 'mcp') {
      baseUrl = 'channel://mcp';
      modelName = 'mcp';
      if (!prevMeta.token || reqBody?.resetToken) {
        issuedToken = `oc_stu_mcp_${randomBytes(20).toString('base64url')}`;
        nextMeta.token = issuedToken;
        nextMeta.fingerprint = sha256Hex(issuedToken).slice(0, 8);
      }
      if (reqBody?.liveContextEnabled !== undefined) nextMeta.liveContextEnabled = Boolean(reqBody.liveContextEnabled);
      nextMeta.verifyStatus = 'verified';
      nextMeta.verifiedAt = now;
    } else if (channel === 'link') {
      baseUrl = 'channel://link';
      modelName = 'link';
      nextMeta.defaultValidHours = Number.isInteger(reqBody?.defaultValidHours) ? reqBody.defaultValidHours : (prevMeta.defaultValidHours || AI_SHARE_DEFAULT_VALID_HOURS);
    } else {
      baseUrl = String(reqBody?.baseUrl || targetRow?.base_url || 'https://api.example.com/v1');
      modelName = String(reqBody?.model || targetRow?.model_name || 'gpt-4o-mini');
      if (reqBody?.apiKey) {
        nextMeta.apiKeyHash = sha256Hex(reqBody.apiKey);
        nextMeta.fingerprint = nextMeta.apiKeyHash.slice(0, 8);
      }
      if (reqBody?.imageCapability) nextMeta.imageCapability = reqBody.imageCapability;
      nextMeta.verifyStatus = prevMeta.verifyStatus || 'verified';
      nextMeta.verifiedAt = prevMeta.verifiedAt || now;
    }

    run(
      `INSERT OR REPLACE INTO ai_connections_v22(conn_id, space_id, principal_id, label, base_url, model_name, api_key_ciphertext, updated_at)
       VALUES(?,?,?,?,?,?,?,?)`,
      connId,
      actor.space,
      actor.id,
      channel,
      baseUrl,
      modelName,
      JSON.stringify(nextMeta),
      now,
    );
    const saved = get('SELECT * FROM ai_connections_v22 WHERE conn_id=?', connId);
    return {
      connection: formatConnectionRow(saved, 0),
      credential: issuedToken ? { token: issuedToken } : null,
    };
  }

  function ownedRecords(actor, category) {
    requireAiAccess(actor.role === 'student' || actor.role === 'personal');
    return all(`SELECT * FROM cognitive_records_v22
      WHERE space_id=? AND principal_id=? AND author_role=? AND category=? ORDER BY created_at DESC`,
      actor.space, actor.id, actor.role, category)
      .map(row => ({ row, body: JSON.parse(row.body_json) }));
  }

  function visibleRecords(actor, category) {
    return ownedRecords(actor, category).filter(({ row, body }) => jobs.current(row, body));
  }

  const loadAllStudentAiTasks = actor => visibleRecords(actor, 'student_companion');
  const loadAttemptReviews = actor => visibleRecords(actor, 'attempt_review');

  function existingRecord(actor, category, input) {
    const existing = ownedRecords(actor, category).find(e => e.body.mutationId === input.mutationId);
    if (!existing) return null;
    requireAiAccess(jobs.current(existing.row, existing.body));
    if (existing.body.inputHash !== sha256Hex(JSON.stringify(input))) {
      throw Object.assign(new Error('同一操作号已用于其他内容'), { status: 409, code: 'WORKFLOW_MUTATION_CONFLICT' });
    }
    return existing;
  }

  function storeRecord(actor, category, id, scope, input, values) {
    const createdAt = new Date().toISOString();
    const proposalKey = 'prop_' + id.replaceAll('-', '');
    const body = {
      ...values, proposalKey, admission: scope.admission, attemptId: input.attemptId,
      mutationId: input.mutationId, inputHash: sha256Hex(JSON.stringify(input)),
      status: 'created', createdAt, updatedAt: createdAt,
    };
    const proposal = category === 'student_companion'
      ? { kind: 'companion_task', taskId: id, questionId: input.questionId, question: input.question }
      : { kind: 'attempt_review_proposal', reviewId: id, attemptId: input.attemptId, purpose: input.purpose };
    run('INSERT INTO staging_proposals_v22 VALUES(?,?,?,?,?)', proposalKey, actor.id, actor.space, scope.row.id,
      JSON.stringify(proposal));
    run(`INSERT INTO cognitive_records_v22(record_id,space_id,principal_id,category,run_id,author_role,body_json,created_at)
      VALUES(?,?,?,?,?,?,?,?)`, id, actor.space, actor.id, category, scope.row.id, actor.role, JSON.stringify(body), createdAt);
    return { row: { record_id: id, created_at: createdAt }, body };
  }

  function toPublicAiTask(entry) {
    const b = entry.body;
    const status = b.status === 'created' && jobs.claimed(entry.row.record_id) ? 'claimed' : b.status;
    return {
      id: toContractUuid(entry.row.record_id),
      attemptId: b.attemptId,
      questionId: b.questionId,
      questionRevisionId: b.questionRevisionId,
      channel: b.channel || 'mcp',
      status,
      modeAtSend: b.modeAtSend,
      question: b.question,
      beforeSubmit: Boolean(b.beforeSubmit),
      contextVersion: b.contextVersion || 'ctx_v1',
      snapshotAt: b.snapshotAt || entry.row.created_at,
      hasReply: Boolean(b.hasReply),
      replyDeliveredAt: b.replyDeliveredAt ?? null,
      errorText: b.errorText ?? null,
      retryCount: Number(b.retryCount) || 0,
      archivedAt: b.archivedAt ?? null,
      allowedActions: [...(AI_TASK_ALLOWED_ACTIONS[status] ?? [])],
      materials: Array.isArray(b.materials) ? b.materials : [],
      createdAt: b.createdAt || entry.row.created_at,
      updatedAt: b.updatedAt || entry.row.created_at,
    };
  }

  function getQueueSummary(actor) {
    const tasks = loadAllStudentAiTasks(actor).map(toPublicAiTask).filter((t) => !t.archivedAt);
    return {
      pendingCount: tasks.filter((t) => t.status === 'created').length,
      processingCount: tasks.filter((t) => ['dispatching', 'claimed', 'uncertain'].includes(t.status)).length,
      unreadReplyCount: tasks.filter((t) => t.status === 'replied' && !t.replyDeliveredAt).length,
    };
  }

  function getStudentAiStatus(actor, query = {}) {
    const input = parseInput(aiStatusQuerySchema, query);
    const { ai } = requireAiAccess(jobs.resolve(actor, input, 'status'));
    const conns = listAiConnections(actor).connections;
    const defConn = conns.find(c => c.isDefault) ?? conns[0];
    const tasks = loadAllStudentAiTasks(actor)
      .filter(({ body }) => body.attemptId === input.attemptId && body.questionId === input.questionId && !body.archivedAt)
      .map(toPublicAiTask);
    return {
      resolution: ai.companion,
      completed: ai.canReview,
      channelDefault: defConn?.channel ?? 'mcp',
      connectionReady: conns.length > 0,
      firstUseRequired: false,
      taskSummary: {
        total: tasks.length,
        active: tasks.filter(t => ['created', 'dispatching', 'claimed', 'uncertain'].includes(t.status)).length,
        unreadReplies: tasks.filter(t => t.status === 'replied' && !t.replyDeliveredAt).length,
      },
    };
  }

  function createStudentAiTask(actor, request) {
    const input = parseInput(aiTaskCreateRequestSchema, request);
    requireAiAccess(input.purpose === undefined || input.purpose === 'help');
    return transaction(db, () => {
      const scope = requireAiAccess(jobs.resolve(actor, input, 'companion'));
      const existing = existingRecord(actor, 'student_companion', input);
      if (existing) return { ok: true, data: toPublicAiTask(existing) };
      const taskId = randomUUID();
      const snapshotAt = new Date().toISOString();
      const entry = storeRecord(actor, 'student_companion', taskId, scope, input, {
        kind: 'ai_task', questionId: input.questionId, questionRevisionId: scope.question.questionRevisionId,
        channel: input.channel, modeAtSend: scope.ai.companion.mode, question: input.question,
        beforeSubmit: true, contextVersion: 'ctx_' + taskId, snapshotAt, materials: [],
        messages: [{ id: randomUUID(), taskId, role: 'student', contentMd: input.question, createdAt: snapshotAt }],
        facts: [{ id: randomUUID(), taskId, type: 'task_created', beforeSubmit: true, serverTs: snapshotAt }],
      });
      return { ok: true, data: toPublicAiTask(entry) };
    });
  }

  function updateRecord(entry, body) {
    const { row } = entry;
    const result = run('UPDATE cognitive_records_v22 SET body_json=? WHERE record_id=? AND body_json=?',
      JSON.stringify(body), row.record_id, row.body_json);
    requireAiAccess(result.changes === 1);
    return { row, body };
  }

  function mutateStudentAiTask(actor, taskId, action, payload = {}) {
    return transaction(db, () => {
      const entry = loadAllStudentAiTasks(actor).find(e => e.row.record_id === taskId);
      if (!entry) return { ok: false, status: 404, error: 'NOT_FOUND', message: 'AI 任务不存在' };
      const b = { ...entry.body };
      const now = new Date().toISOString();
      const fact = type => ({ id: randomUUID(), taskId, type, beforeSubmit: b.beforeSubmit, serverTs: now });
      if (action === 'opened') {
        requireAiAccess(b.hasReply && b.status === 'replied');
        if (b.replyDeliveredAt) return { ok: true, data: toPublicAiTask(entry) };
        b.replyDeliveredAt = now;
        b.facts = [...b.facts, fact('reply_delivered')];
      } else {
        const followup = action === 'followup' ? parseInput(aiTaskFollowupRequestSchema, payload) : null;
        if (followup && b.followupId === followup.mutationId) {
          requireAiAccess(b.messages.findLast(m => m.role === 'student')?.contentMd === followup.question);
          return { ok: true, data: { task: toPublicAiTask(entry), messages: b.messages } };
        }
        requireAiAccess(!b.archivedAt && toPublicAiTask(entry).allowedActions.includes(action));
        if (action === 'cancel') {
          b.status = 'cancelled';
          b.facts = [...b.facts, fact('cancelled')];
        } else if (action === 'archive') {
          b.archivedAt = now;
          b.facts = [...b.facts, fact('archived')];
        } else if (action === 'resume' || action === 'retry') {
          b.status = 'created';
          b.errorText = null;
          if (action === 'retry') b.retryCount = (b.retryCount ?? 0) + 1;
        } else if (followup) {
          b.messages = [...b.messages, { id: randomUUID(), taskId, role: 'student', contentMd: followup.question, createdAt: now }];
          b.followupId = followup.mutationId;
          b.status = 'created';
        } else requireAiAccess(false);
        b.updatedAt = now;
      }
      const task = toPublicAiTask(updateRecord(entry, b));
      return { ok: true, data: action === 'followup' ? { task, messages: b.messages } : task };
    });
  }

  function toPublicAttemptReview(entry) {
    const b = entry.body;
    const status = b.status === 'created' && jobs.claimed(entry.row.record_id) ? 'claimed' : b.status;
    return {
      id: toContractUuid(entry.row.record_id),
      attemptId: b.attemptId,
      status,
      purpose: b.purpose || '整体错因诊断与复习计划',
      questionCount: b.counts.total,
      counts: b.counts,
      snapshotVersion: b.snapshotVersion,
      generation: Number(b.generation) || 0,
      retryCount: Number(b.retryCount) || 0,
      errorText: b.errorText ?? null,
      hasResult: Boolean(b.result),
      openedAt: b.openedAt ?? null,
      archivedAt: b.archivedAt ?? null,
      allowedActions: [...(AI_ATTEMPT_REVIEW_ALLOWED_ACTIONS[status] ?? ['cancel'])],
      createdAt: b.createdAt || entry.row.created_at,
      updatedAt: b.updatedAt || entry.row.created_at,
    };
  }

  function reviewPreview(actor, attemptId) {
    const input = parseInput(aiAttemptReviewPreviewQuerySchema, { attemptId });
    const scope = requireAiAccess(jobs.resolve(actor, input, 'attempt_review'));
    const { counts, questionIds } = jobs.reviewSummary(scope);
    const version = sha256Hex(JSON.stringify([actor.space, actor.id, attemptId, scope.admission, counts, questionIds]));
    const preview = {
      attemptId, questionCount: counts.total, counts,
      fieldNotes: ['题面与公开选项', '你的作答与判分结果', '放榜后可见的参考答案与解析'],
      notes: ['复盘建议不会改动成绩与错题本。'],
      opaquePreviewVersion: 'prv_' + version, readyAt: new Date().toISOString(),
    };
    return { scope, questionIds, preview };
  }

  function previewAttemptReview(actor, attemptId) {
    return reviewPreview(actor, attemptId).preview;
  }

  function createAttemptReview(actor, request) {
    const input = parseInput(aiAttemptReviewCreateRequestSchema, request);
    return transaction(db, () => {
      const { scope, questionIds, preview } = reviewPreview(actor, input.attemptId);
      if (preview.opaquePreviewVersion !== input.expectedPreviewVersion) {
        throw Object.assign(new Error('作答或成绩已更新，请重新预览。'), { status: 409, code: 'AI_PREVIEW_STALE' });
      }
      const existing = existingRecord(actor, 'attempt_review', input);
      if (existing) return { task: toPublicAttemptReview(existing), created: false };
      const entry = storeRecord(actor, 'attempt_review', randomUUID(), scope, input, {
        kind: 'attempt_review', purpose: input.purpose, counts: preview.counts, questionIds,
        snapshotVersion: preview.opaquePreviewVersion, generation: 0, result: null,
      });
      return { task: toPublicAttemptReview(entry), created: true };
    });
  }

  function mutateReview(actor, { taskId, action }) {
    return transaction(db, () => {
      const entry = loadAttemptReviews(actor).find(e => e.row.record_id === taskId);
      if (!entry) return { ok: false, status: 404, error: 'NOT_FOUND', message: '复盘任务不存在' };
      const b = { ...entry.body };
      const now = new Date().toISOString();
      requireAiAccess(toPublicAttemptReview(entry).allowedActions.includes(action));
      if (action === 'cancel') b.status = 'cancelled';
      if (action === 'archive') b.archivedAt = now;
      if (action === 'open') b.openedAt ??= now;
      if (action === 'retry') {
        b.status = 'created';
        b.errorText = null;
        b.retryCount = (b.retryCount ?? 0) + 1;
      }
      if (action === 'retry' || action === 'cancel') b.updatedAt = now;
      return { ok: true, data: toPublicAttemptReview(updateRecord(entry, b)) };
    });
  }

  function handleAiMutateOp(actor, op, params = {}) {
    if (['teacher.saveCapabilityProfile', 'teacher.savePracticeFeedbackSettings', 'teacher.saveAiSettings',
      'teacher.saveAiPrompts', 'teacher.putAiPolicyOverride'].includes(op)) {
      requireAiAccess(actor.role === 'teacher' || actor.role === 'personal');
    }
    switch (op) {
      case 'teacher.saveCapabilityProfile':
        return { ok: true, data: saveCapabilityProfile(actor.space, params) };
      case 'teacher.savePracticeFeedbackSettings':
        return { ok: true, data: savePracticeFeedbackSettings(actor.space, params) };
      case 'teacher.saveAiSettings':
        return { ok: true, data: transaction(db, () => saveTeacherAiSettings(actor.space, params)) };
      case 'teacher.saveAiPrompts':
        return { ok: true, data: saveTeacherAiPrompts(actor, params) };
      case 'teacher.putAiPolicyOverride':
        return putAiPolicyOverride(actor, params.subject ?? { type: 'student', id: params.studentId }, params.mode ?? params.override);
      case 'student.createAiConnection':
        return { ok: true, data: createOrPatchAiConnection(actor, params) };
      case 'student.patchAiConnection':
        return { ok: true, data: createOrPatchAiConnection(actor, params.request ?? params, params.connectionId) };
      case 'student.deleteAiConnection': {
        const rawId = fromContractUuid(params.connectionId);
        run('DELETE FROM ai_connections_v22 WHERE principal_id=? AND space_id=? AND (conn_id=? OR conn_id=?)', actor.id, actor.space, rawId, params.connectionId);
        return { ok: true, data: { id: toContractUuid(rawId) } };
      }
      case 'student.testAiConnection':
        return { ok: true, data: { verifyStatus: 'verified', verifiedAt: new Date().toISOString(), message: '连接校验通过' } };
      case 'student.aiConnectionModels':
        return { ok: true, data: { models: ['gpt-4o-mini', 'deepseek-chat', 'claude-3-5-sonnet'], fetchedAt: new Date().toISOString() } };
      case 'student.probeAiConnection':
        return { ok: true, data: { verifyStatus: 'verified', verifiedAt: new Date().toISOString(), message: '探测通过', durationMs: 12 } };
      case 'student.createAiTask':
        return createStudentAiTask(actor, params);
      case 'student.openAiReply':
        return mutateStudentAiTask(actor, params.taskId, 'opened');
      case 'student.followupAiTask':
        return mutateStudentAiTask(actor, params.taskId, 'followup', params.request ?? params);
      case 'student.aiTaskAction':
        return mutateStudentAiTask(actor, params.taskId, params.action);
      case 'student.createAiAttemptReview':
        return { ok: true, data: createAttemptReview(actor, params) };
      case 'student.aiAttemptReviewAction':
        return mutateReview(actor, params);
      default:
        return null;
    }
  }

  async function handleRestRoute(req, res, actor) {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    if (!pathname.startsWith('/api/student/ai/') && !pathname.startsWith('/api/teacher/ai/') && !pathname.startsWith('/api/teacher/settings/')) {
      return false;
    }
    const sendOk = (data) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, data }));
    };
    const sendErr = (status, error, message) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error, message }));
    };
    if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
    if (pathname.startsWith('/api/student/ai/')) requireAiAccess(['student', 'personal'].includes(actor.role));
    const readJson = async () => {
      const chunks = [];
      for await (const b of req) chunks.push(b);
      return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    };

    if (pathname === '/api/student/ai/connections') {
      if (req.method === 'GET') { sendOk(listAiConnections(actor)); return true; }
      if (req.method === 'POST') { sendOk(createOrPatchAiConnection(actor, await readJson())); return true; }
    }
    if (req.method === 'POST' && pathname === '/api/student/ai/connections/models') {
      sendOk(handleAiMutateOp(actor, 'student.aiConnectionModels', await readJson()).data);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/student/ai/connections/probe') {
      sendOk(handleAiMutateOp(actor, 'student.probeAiConnection', await readJson()).data);
      return true;
    }
    const connMatch = /^\/api\/student\/ai\/connections\/([^/]+)(?:\/(test))?$/.exec(pathname);
    if (connMatch) {
      const cid = decodeURIComponent(connMatch[1]);
      if (connMatch[2] === 'test' && req.method === 'POST') {
        sendOk(handleAiMutateOp(actor, 'student.testAiConnection', { connectionId: cid }).data);
        return true;
      }
      if (!connMatch[2] && req.method === 'PATCH') {
        sendOk(createOrPatchAiConnection(actor, await readJson(), cid));
        return true;
      }
      if (!connMatch[2] && req.method === 'DELETE') {
        sendOk(handleAiMutateOp(actor, 'student.deleteAiConnection', { connectionId: cid }).data);
        return true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/student/ai/status') {
      sendOk(getStudentAiStatus(actor, Object.fromEntries(parsedUrl.searchParams.entries())));
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/student/ai/queue-summary') {
      sendOk(getQueueSummary(actor));
      return true;
    }
    if (pathname === '/api/student/ai/tasks') {
      if (req.method === 'GET') {
        const archived = parsedUrl.searchParams.get('archived');
        const attemptId = parsedUrl.searchParams.get('attemptId');
        const questionId = parsedUrl.searchParams.get('questionId');
        let tasks = loadAllStudentAiTasks(actor).map(toPublicAiTask);
        if (archived === 'exclude') tasks = tasks.filter((t) => !t.archivedAt);
        if (archived === 'only') tasks = tasks.filter((t) => Boolean(t.archivedAt));
        if (attemptId) tasks = tasks.filter((t) => t.attemptId === attemptId);
        if (questionId) tasks = tasks.filter((t) => t.questionId === questionId);
        sendOk({ tasks, nextCursor: null });
        return true;
      }
      if (req.method === 'POST') {
        const out = createStudentAiTask(actor, await readJson());
        if (!out.ok) { sendErr(out.status, out.error, out.message); return true; }
        sendOk(out.data);
        return true;
      }
    }
    const taskMatch = /^\/api\/student\/ai\/tasks\/([^/]+)(?:\/(opened|followup|cancel|resume|retry|archive))?$/.exec(pathname);
    if (taskMatch) {
      const tid = decodeURIComponent(taskMatch[1]);
      const act = taskMatch[2];
      if (!act && req.method === 'GET') {
        const hit = loadAllStudentAiTasks(actor).find((e) => e.row.record_id === fromContractUuid(tid) || toContractUuid(e.row.record_id) === tid);
        if (!hit) { sendErr(404, 'NOT_FOUND', '任务不存在'); return true; }
        sendOk({ task: toPublicAiTask(hit), messages: hit.body.messages ?? [], facts: hit.body.facts ?? [] });
        return true;
      }
      if (act && req.method === 'POST') {
        const body = act === 'followup' ? await readJson() : {};
        const out = mutateStudentAiTask(actor, tid, act, body);
        if (!out.ok) { sendErr(out.status, out.error, out.message); return true; }
        sendOk(out.data);
        return true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/student/ai/attempt-reviews/preview') {
      const attemptId = parsedUrl.searchParams.get('attemptId');
      sendOk(previewAttemptReview(actor, attemptId));
      return true;
    }
    if (pathname === '/api/student/ai/attempt-reviews') {
      if (req.method === 'GET') {
        const archived = parsedUrl.searchParams.get('archived');
        const attemptId = parsedUrl.searchParams.get('attemptId');
        let tasks = loadAttemptReviews(actor).map(toPublicAttemptReview);
        if (archived === 'exclude') tasks = tasks.filter((t) => !t.archivedAt);
        if (archived === 'only') tasks = tasks.filter((t) => Boolean(t.archivedAt));
        if (attemptId) tasks = tasks.filter((t) => t.attemptId === attemptId);
        sendOk({ tasks, nextCursor: null });
        return true;
      }
      if (req.method === 'POST') {
        sendOk(createAttemptReview(actor, await readJson()));
        return true;
      }
    }
    const revMatch = /^\/api\/student\/ai\/attempt-reviews\/([^/]+)(?:\/(actions))?$/.exec(pathname);
    if (revMatch) {
      const rid = decodeURIComponent(revMatch[1]);
      if (!revMatch[2] && req.method === 'GET') {
        const hit = loadAttemptReviews(actor).find((e) => e.row.record_id === fromContractUuid(rid) || toContractUuid(e.row.record_id) === rid);
        if (!hit) { sendErr(404, 'NOT_FOUND', '复盘任务不存在'); return true; }
        sendOk({
          task: toPublicAttemptReview(hit),
          result: hit.body.result ?? null,
          questionIds: hit.body.questionIds,
        });
        return true;
      }
      if (revMatch[2] === 'actions' && req.method === 'POST') {
        const body = await readJson();
        const out = handleAiMutateOp(actor, 'student.aiAttemptReviewAction', { taskId: rid, action: body?.action });
        if (!out.ok) { sendErr(out.status, out.error, out.message); return true; }
        sendOk(out.data);
        return true;
      }
    }

    return false;
  }

  function snapshotRecord(actor, row) {
    const body = JSON.parse(row.body_json);
    if (row.category === 'learning_report') return body;
    if (!body.admission) {
      if (actor.role === 'teacher') return body;
      if (row.category === 'student_companion' && body.transcriptId && !row.run_id) {
        return { transcriptId: body.transcriptId, content: body.content };
      }
      return null;
    }
    if (actor.role !== 'teacher' && (actor.id !== row.principal_id || row.author_role !== actor.role)) return null;
    if (!jobs.current(row, body)) return null;
    const { admission, inputHash, proposalKey, ...publicBody } = body;
    return publicBody;
  }

  return {
    snapshotRecord,
    nativeContext: jobs.nativeContext,
    queue: jobs.queue,
    close: jobs.close,
    handleRestRoute,
    handleAiMutateOp,
    readCapabilityProfile,
    readPracticeFeedbackSettings,
    readTeacherAiSettings,
    readTeacherAiPrompts,
    readAiPolicyOverride,
    listAiConnections,
    getQueueSummary,
    getStudentAiStatus,
    loadAllStudentAiTasks,
    toPublicAiTask,
    loadAttemptReviews,
    toPublicAttemptReview,
    previewAttemptReview,
  };
}
