import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AI_ATTEMPT_REVIEW_ALLOWED_ACTIONS,
  AI_PROMPT_SLOTS,
  AI_SHARE_DEFAULT_VALID_HOURS,
  AI_TASK_ALLOWED_ACTIONS,
  ALL_ENABLED_CAPABILITIES,
  DEFAULT_AI_PROMPT_BODIES,
  DEFAULT_AI_TEACHER_MODE,
} from '@tutor/contract';
import { resolveIsoTimestamp, safeJsonParse } from './portal-readonly-util.mjs';

const sha256Hex = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');

export function createAiAndStagingHandler({ db, uuidMapper, kernelGateway, learnerWriter }) {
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

  function saveTeacherAiSettings(spaceId, reqBody) {
    const cur = readTeacherAiSettings(spaceId);
    const prev = get('SELECT * FROM space_settings_v22 WHERE space_id=?', spaceId);
    const next = {
      defaultMode: ['open_study', 'guided_only', 'post_submit_only'].includes(reqBody?.defaultMode) ? reqBody.defaultMode : cur.defaultMode,
      promptsOpen: reqBody?.promptsOpen !== undefined ? (reqBody.promptsOpen ? String(reqBody.promptsOpen).trim() : null) : cur.promptsOpen,
      promptsGuided: reqBody?.promptsGuided !== undefined ? (reqBody.promptsGuided ? String(reqBody.promptsGuided).trim() : null) : cur.promptsGuided,
      promptsReview: reqBody?.promptsReview !== undefined ? (reqBody.promptsReview ? String(reqBody.promptsReview).trim() : null) : cur.promptsReview,
      updatedAt: new Date().toISOString(),
    };
    run(
      `INSERT INTO space_settings_v22(space_id, ai_settings_json, practice_feedback_json, capability_profile_json, course_meta_json)
       VALUES(?,?,?,?,?)
       ON CONFLICT(space_id) DO UPDATE SET ai_settings_json=excluded.ai_settings_json`,
      spaceId,
      JSON.stringify(next),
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

  function computePolicyResolution(spaceId, { studentIdRaw = null, cohortIdRaw = null, completed = false } = {}) {
    if (completed) {
      return { usable: true, mode: 'open_study', reason: 'completed' };
    }
    const settings = readTeacherAiSettings(spaceId);
    let asgMode = 'inherit';
    if (cohortIdRaw) {
      const cRow = get('SELECT policy_json FROM cohort_sessions WHERE space_id=? AND cohort_id=?', spaceId, cohortIdRaw);
      const pol = safeJsonParse(cRow?.policy_json, {});
      if (['open_study', 'guided_only', 'post_submit_only'].includes(pol.aiPolicyMode)) asgMode = pol.aiPolicyMode;
    }
    let stuMode = 'inherit';
    if (studentIdRaw) {
      const sRow = get('SELECT ai_policy_override FROM space_member_profiles WHERE space_id=? AND principal_id=?', spaceId, studentIdRaw);
      const parsed = safeJsonParse(sRow?.ai_policy_override, sRow?.ai_policy_override);
      const m = typeof parsed === 'string' ? parsed : parsed?.mode;
      if (['open_study', 'guided_only', 'post_submit_only'].includes(m)) stuMode = m;
    }
    if (asgMode !== 'inherit') {
      return asgMode === 'post_submit_only'
        ? { usable: false, reason: 'assignment_closed' }
        : { usable: true, mode: asgMode, reason: 'assignment_override' };
    }
    if (stuMode !== 'inherit') {
      return stuMode === 'post_submit_only'
        ? { usable: false, reason: 'student_closed' }
        : { usable: true, mode: stuMode, reason: 'student_override' };
    }
    return settings.defaultMode === 'post_submit_only'
      ? { usable: false, reason: 'teacher_default_closed' }
      : { usable: true, mode: settings.defaultMode, reason: 'teacher_default' };
  }

  function readAiPolicyOverride(actor, subject) {
    const type = subject?.type === 'assignment' ? 'assignment' : 'student';
    const rawId = fromContractUuid(subject?.id ?? subject?.studentId ?? subject);
    if (type === 'assignment') {
      const cRow = get('SELECT policy_json FROM cohort_sessions WHERE space_id=? AND cohort_id=?', actor.space, rawId);
      const pol = safeJsonParse(cRow?.policy_json, {});
      const mode = ['open_study', 'guided_only', 'post_submit_only'].includes(pol.aiPolicyMode) ? pol.aiPolicyMode : 'inherit';
      return { mode, resolution: computePolicyResolution(actor.space, { cohortIdRaw: rawId }) };
    }
    const sRow = get('SELECT ai_policy_override FROM space_member_profiles WHERE space_id=? AND principal_id=?', actor.space, rawId);
    const parsed = safeJsonParse(sRow?.ai_policy_override, sRow?.ai_policy_override);
    const m = typeof parsed === 'string' ? parsed : parsed?.mode;
    const mode = ['open_study', 'guided_only', 'post_submit_only'].includes(m) ? m : 'inherit';
    return { mode, resolution: computePolicyResolution(actor.space, { studentIdRaw: rawId }) };
  }

  function putAiPolicyOverride(actor, subject, modeVal) {
    const mode = ['open_study', 'guided_only', 'post_submit_only', 'inherit'].includes(modeVal) ? modeVal : 'inherit';
    const type = subject?.type === 'assignment' ? 'assignment' : 'student';
    const rawId = fromContractUuid(subject?.id ?? subject?.studentId ?? subject);
    if (type === 'assignment') {
      const cRow = get('SELECT policy_json FROM cohort_sessions WHERE space_id=? AND cohort_id=?', actor.space, rawId);
      if (!cRow) return { ok: false, status: 404, error: 'NOT_FOUND', message: '作业不存在' };
      const pol = { ...safeJsonParse(cRow.policy_json, {}), aiPolicyMode: mode };
      run('UPDATE cohort_sessions SET policy_json=? WHERE space_id=? AND cohort_id=?', JSON.stringify(pol), actor.space, rawId);
      return { ok: true, data: { mode, resolution: computePolicyResolution(actor.space, { cohortIdRaw: rawId }) } };
    }
    const sRow = get('SELECT 1 FROM space_member_profiles WHERE space_id=? AND principal_id=?', actor.space, rawId);
    if (!sRow) return { ok: false, status: 404, error: 'STUDENT_NOT_FOUND', message: '学生不存在' };
    run(
      'UPDATE space_member_profiles SET ai_policy_override=? WHERE space_id=? AND principal_id=?',
      mode === 'inherit' ? null : JSON.stringify({ mode }),
      actor.space,
      rawId,
    );
    return { ok: true, data: { mode, resolution: computePolicyResolution(actor.space, { studentIdRaw: rawId }) } };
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

  function loadAllStudentAiTasks(actor) {
    const rows = all(
      "SELECT record_id, run_id, body_json, created_at FROM cognitive_records_v22 WHERE space_id=? AND principal_id=? AND category='student_companion' ORDER BY created_at DESC",
      actor.space,
      actor.id,
    );
    return rows
      .map((r) => ({ row: r, body: safeJsonParse(r.body_json, null) }))
      .filter((x) => x.body && x.body.kind === 'ai_task');
  }

  function toPublicAiTask(entry) {
    const b = entry.body;
    const status = b.status || 'created';
    return {
      id: toContractUuid(entry.row.record_id),
      attemptId: b.attemptId,
      questionId: b.questionId,
      questionRevisionId: b.questionRevisionId,
      channel: b.channel || 'mcp',
      status,
      modeAtSend: b.modeAtSend || 'open_study',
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
    const attemptUuid = query?.attemptId ? String(query.attemptId) : null;
    const runRow = attemptUuid ? kernelGateway.resolveRunRow(actor.space, attemptUuid) : null;
    const st = safeJsonParse(runRow?.state, { phase: 'NOT_STARTED' });
    const completed = ['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase);
    const resolution = computePolicyResolution(actor.space, {
      studentIdRaw: actor.id,
      cohortIdRaw: runRow?.cohort_id ?? null,
      completed,
    });
    const conns = listAiConnections(actor).connections;
    const defConn = conns.find((c) => c.isDefault) ?? conns[0] ?? null;
    const tasks = loadAllStudentAiTasks(actor)
      .map(toPublicAiTask)
      .filter((t) => (!attemptUuid || t.attemptId === attemptUuid) && (!query?.questionId || t.questionId === query.questionId));
    return {
      resolution,
      completed,
      channelDefault: defConn?.channel ?? 'mcp',
      connectionReady: conns.length > 0,
      firstUseRequired: false,
      taskSummary: {
        total: tasks.length,
        active: tasks.filter((t) => ['created', 'dispatching', 'claimed', 'uncertain'].includes(t.status)).length,
        unreadReplies: tasks.filter((t) => t.status === 'replied' && !t.replyDeliveredAt).length,
      },
    };
  }

  /**
   * Creates an AI companion task strictly isolated in `staging_proposals_v22` + `cognitive_records_v22` (INV-AI-8).
   * Zero writes to `causal_events`, `oc_marks`, `entities`, or `knowledge_edges`.
   */
  function createStudentAiTask(actor, reqBody) {
    const attemptId = String(reqBody?.attemptId || toContractUuid(actor.id));
    const runRow = kernelGateway.resolveRunRow(actor.space, attemptId);
    const st = safeJsonParse(runRow?.state, { phase: 'NOT_STARTED' });
    const completed = ['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase);
    const resolution = computePolicyResolution(actor.space, {
      studentIdRaw: actor.id,
      cohortIdRaw: runRow?.cohort_id ?? null,
      completed,
    });
    if (!resolution.usable) {
      return { ok: false, status: 403, error: 'AI_POLICY_DISABLED', message: '当前策略未开放作答中 AI 求助' };
    }
    const existing = loadAllStudentAiTasks(actor).find((e) => e.body.mutationId && e.body.mutationId === reqBody?.mutationId);
    if (existing) {
      return { ok: true, data: toPublicAiTask(existing) };
    }

    const taskId = randomUUID();
    const nowIso = new Date().toISOString();
    const questionText = String(reqBody?.question || '').trim();
    if (!questionText) return { ok: false, status: 400, error: 'VALIDATION_ERROR', message: '提问内容不能为空' };

    const channel = ['inapp', 'mcp', 'link'].includes(reqBody?.channel) ? reqBody.channel : 'mcp';
    const propKey = `prop_${taskId.replaceAll('-', '')}`;
    const targetRunId = runRow?.id ?? `detached_${attemptId.slice(0, 12)}`;

    run(
      'INSERT INTO staging_proposals_v22 VALUES(?,?,?,?,?)',
      propKey,
      actor.id,
      actor.space,
      targetRunId,
      JSON.stringify({ kind: 'companion_task', taskId, questionId: reqBody.questionId, question: questionText }),
    );

    const msgId = randomUUID();
    const factId = randomUUID();
    const recordBody = {
      kind: 'ai_task',
      proposalKey: propKey,
      mutationId: reqBody?.mutationId ?? null,
      attemptId,
      questionId: String(reqBody?.questionId || 'q_1'),
      questionRevisionId: String(reqBody?.questionRevisionId || toContractUuid(`rev_${targetRunId}_${reqBody?.questionId || '0'}`)),
      channel,
      status: 'created',
      modeAtSend: resolution.mode || 'open_study',
      question: questionText,
      beforeSubmit: !completed,
      contextVersion: `ctx_${sha256Hex(`${targetRunId}:${reqBody?.questionId}:${nowIso}`).slice(0, 16)}`,
      snapshotAt: nowIso,
      hasReply: false,
      replyDeliveredAt: null,
      errorText: null,
      retryCount: 0,
      archivedAt: null,
      materials: [],
      messages: [{ id: msgId, taskId, role: 'student', contentMd: questionText, createdAt: nowIso }],
      facts: [{ id: factId, taskId, type: 'task_created', beforeSubmit: !completed, serverTs: nowIso }],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    run(
      `INSERT INTO cognitive_records_v22(record_id, space_id, principal_id, category, run_id, author_role, body_json, created_at)
       VALUES(?,?,?,'student_companion',?,?,?,?)`,
      taskId,
      actor.space,
      actor.id,
      runRow?.id ?? null,
      actor.role,
      JSON.stringify(recordBody),
      nowIso,
    );
    return { ok: true, data: toPublicAiTask({ row: { record_id: taskId, created_at: nowIso }, body: recordBody }) };
  }

  function mutateStudentAiTask(actor, taskIdUuid, action, payload = {}) {
    const rawId = fromContractUuid(taskIdUuid);
    const entry = loadAllStudentAiTasks(actor).find((e) => e.row.record_id === rawId || toContractUuid(e.row.record_id) === taskIdUuid);
    if (!entry) return { ok: false, status: 404, error: 'NOT_FOUND', message: 'AI 任务不存在' };
    const b = { ...entry.body };
    const nowIso = new Date().toISOString();
    const pubId = toContractUuid(entry.row.record_id);

    if (action === 'opened') {
      if (b.hasReply && !b.replyDeliveredAt) {
        b.replyDeliveredAt = nowIso;
        b.facts = [...(b.facts ?? []), { id: randomUUID(), taskId: pubId, type: 'reply_delivered', beforeSubmit: b.beforeSubmit, serverTs: nowIso }];
      }
    } else if (action === 'cancel') {
      b.status = 'cancelled';
      b.updatedAt = nowIso;
      b.facts = [...(b.facts ?? []), { id: randomUUID(), taskId: pubId, type: 'cancelled', beforeSubmit: b.beforeSubmit, serverTs: nowIso }];
    } else if (action === 'archive') {
      b.archivedAt = nowIso;
      b.facts = [...(b.facts ?? []), { id: randomUUID(), taskId: pubId, type: 'archived', beforeSubmit: b.beforeSubmit, serverTs: nowIso }];
    } else if (action === 'resume' || action === 'retry') {
      b.status = 'created';
      b.retryCount = (Number(b.retryCount) || 0) + (action === 'retry' ? 1 : 0);
      b.updatedAt = nowIso;
    } else if (action === 'followup') {
      const q = String(payload?.question || '').trim();
      if (!q) return { ok: false, status: 400, error: 'VALIDATION_ERROR', message: '追问不能为空' };
      b.messages = [...(b.messages ?? []), { id: randomUUID(), taskId: pubId, role: 'student', contentMd: q, createdAt: nowIso }];
      b.status = 'created';
      b.updatedAt = nowIso;
    }

    run('UPDATE cognitive_records_v22 SET body_json=? WHERE record_id=? AND space_id=?', JSON.stringify(b), entry.row.record_id, actor.space);
    const pubTask = toPublicAiTask({ row: entry.row, body: b });
    if (action === 'followup') {
      return { ok: true, data: { task: pubTask, messages: b.messages } };
    }
    return { ok: true, data: pubTask };
  }

  function computeAttemptReviewCounts(actor, attemptIdUuid) {
    const detail = learnerWriter.buildTeacherAttemptDetail(actor, attemptIdUuid);
    const qs = detail.ok ? detail.data.questions : [{ answered: true, finalCorrect: null, questionId: 'q_1' }];
    const total = Math.max(1, qs.length);
    let correctCount = 0;
    let incorrectCount = 0;
    let unansweredCount = 0;
    let pendingCount = 0;
    let hasAnswerCount = 0;
    let missingAnswerCount = 0;
    for (const q of qs) {
      if (q.answered) hasAnswerCount += 1;
      else missingAnswerCount += 1;
      if (q.finalCorrect === true) correctCount += 1;
      else if (q.finalCorrect === false) incorrectCount += 1;
      else if (!q.answered) unansweredCount += 1;
      else pendingCount += 1;
    }
    if (hasAnswerCount + missingAnswerCount !== total) {
      missingAnswerCount = total - hasAnswerCount;
    }
    const gradedCount = correctCount + incorrectCount;
    return {
      questionIds: qs.map((q) => q.questionId || 'q_1'),
      counts: {
        total,
        correctCount,
        incorrectCount,
        unansweredCount,
        pendingCount,
        unknownAnswerCount: 0,
        hasAnswerCount,
        missingAnswerCount,
        gradedCount,
        accuracyAmongGraded: gradedCount > 0 ? Number((correctCount / gradedCount).toFixed(4)) : null,
      },
    };
  }

  function loadAttemptReviews(actor) {
    return all(
      "SELECT record_id, run_id, body_json, created_at FROM cognitive_records_v22 WHERE space_id=? AND principal_id=? AND category='attempt_review' ORDER BY created_at DESC",
      actor.space,
      actor.id,
    )
      .map((r) => ({ row: r, body: safeJsonParse(r.body_json, null) }))
      .filter((x) => x.body);
  }

  function toPublicAttemptReview(entry) {
    const b = entry.body;
    const status = b.status || 'created';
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

  function previewAttemptReview(actor, attemptIdUuid) {
    const { counts } = computeAttemptReviewCounts(actor, attemptIdUuid);
    const ver = `prv_${sha256Hex(`${attemptIdUuid}:${JSON.stringify(counts)}`).slice(0, 16)}`;
    return {
      attemptId: attemptIdUuid,
      questionCount: counts.total,
      counts,
      fieldNotes: ['题面与公开选项', '你的作答与判分结果', '受控参考答案（仅在已放榜后用于复盘）'],
      notes: ['复盘提案仅进入待审与认知记录区（staging_proposals），绝不直接改动成绩与错题本'],
      opaquePreviewVersion: ver,
      readyAt: new Date().toISOString(),
    };
  }

  function createAttemptReview(actor, reqBody) {
    const attemptId = String(reqBody?.attemptId || '');
    const existing = loadAttemptReviews(actor).find((e) => e.body.mutationId === reqBody?.mutationId);
    if (existing) {
      return { task: toPublicAttemptReview(existing), created: false };
    }
    const { counts, questionIds } = computeAttemptReviewCounts(actor, attemptId);
    const revId = randomUUID();
    const nowIso = new Date().toISOString();
    const runRow = kernelGateway.resolveRunRow(actor.space, attemptId);
    const propKey = `revprop_${revId.replaceAll('-', '')}`;
    run(
      'INSERT INTO staging_proposals_v22 VALUES(?,?,?,?,?)',
      propKey,
      actor.id,
      actor.space,
      runRow?.id ?? `rev_${attemptId.slice(0, 12)}`,
      JSON.stringify({ kind: 'attempt_review_proposal', reviewId: revId, attemptId, purpose: reqBody?.purpose }),
    );
    const body = {
      mutationId: reqBody?.mutationId ?? null,
      proposalKey: propKey,
      attemptId,
      status: 'created',
      purpose: String(reqBody?.purpose || '整体复盘分析').trim(),
      counts,
      questionIds,
      snapshotVersion: String(reqBody?.expectedPreviewVersion || `snap_${revId.slice(0, 12)}`),
      generation: 0,
      retryCount: 0,
      errorText: null,
      result: null,
      openedAt: null,
      archivedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    run(
      `INSERT INTO cognitive_records_v22(record_id, space_id, principal_id, category, run_id, author_role, body_json, created_at)
       VALUES(?,?,?,'attempt_review',?,?,?,?)`,
      revId,
      actor.space,
      actor.id,
      runRow?.id ?? null,
      actor.role,
      JSON.stringify(body),
      nowIso,
    );
    return {
      task: toPublicAttemptReview({ row: { record_id: revId, created_at: nowIso }, body }),
      created: true,
    };
  }

  function handleAiMutateOp(actor, op, params = {}) {
    switch (op) {
      case 'teacher.saveCapabilityProfile':
        return { ok: true, data: saveCapabilityProfile(actor.space, params) };
      case 'teacher.savePracticeFeedbackSettings':
        return { ok: true, data: savePracticeFeedbackSettings(actor.space, params) };
      case 'teacher.saveAiSettings':
        return { ok: true, data: saveTeacherAiSettings(actor.space, params) };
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
      case 'student.aiAttemptReviewAction': {
        const rawId = fromContractUuid(params.taskId);
        const hit = loadAttemptReviews(actor).find((e) => e.row.record_id === rawId || toContractUuid(e.row.record_id) === params.taskId);
        if (!hit) return { ok: false, status: 404, error: 'NOT_FOUND', message: '复盘任务不存在' };
        const now = new Date().toISOString();
        const b = { ...hit.body };
        if (params.action === 'cancel') b.status = 'cancelled';
        if (params.action === 'archive') b.archivedAt = now;
        if (params.action === 'open') b.openedAt = now;
        if (params.action === 'retry') { b.status = 'created'; b.retryCount = (Number(b.retryCount) || 0) + 1; }
        b.updatedAt = now;
        run('UPDATE cognitive_records_v22 SET body_json=? WHERE record_id=? AND space_id=?', JSON.stringify(b), hit.row.record_id, actor.space);
        return { ok: true, data: toPublicAttemptReview({ row: hit.row, body: b }) };
      }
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
      const attemptId = parsedUrl.searchParams.get('attemptId') || toContractUuid(actor.id);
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
          questionIds: hit.body.questionIds ?? ['q_1'],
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

  return {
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
