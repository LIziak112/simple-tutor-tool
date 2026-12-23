import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyAndCompileStatechart } from './engine.mjs';
import { importRepoModule } from './live-ts-loader.mjs';
import { formalAiInvariants, formalAiView } from './formal-ai-task.view.mjs';

export const FORMAL_AI_COVERED_FILES = [
  'apps/server/src/formal-ai-task-service.ts',
  'apps/server/src/formal-ai-task-channels.ts',
  'apps/server/src/formal-ai-task-context.ts',
  'apps/server/src/ai-policy-service.ts',
  'apps/server/v22/server.mjs',
  'packages/contract/src/student-ai.ts',
];

const NS = 'ns_verify';
const STUDENT_ID = 'stu_alice';
const TEACHER_ID = 'tch_bob';
const MCP_CONN_ID = '11111111-1111-4111-8111-111111111111';
const INAPP_CONN_ID = '22222222-2222-4222-8222-222222222222';
const LINK_CONN_ID = '33333333-3333-4333-8333-333333333333';
const STUDENT_ACTOR = { principalKind: 'human', namespaceId: NS, principalId: STUDENT_ID, learnerId: STUDENT_ID, auditPurpose: 'verify-formal-ai-task', hostMeta: { role: 'student' } };
const TEACHER_ACTOR = { principalKind: 'human', namespaceId: NS, principalId: TEACHER_ID, auditPurpose: 'verify-formal-ai-setup', hostMeta: { role: 'teacher' } };

const SAMPLE_MD = [
  '---', 'kind: practice', 'unit: verify_u1', 'title: 二次函数压轴训练', '---', '',
  '::::question{id="q1" type="choice" difficulty="3" knowledge="二次函数,最值"}',
  '已知抛物线 $y = x^2 - 2x + 3$，其在 $[0, 3]$ 上的最小值为：', '', '- [x] $2$', '- [ ] $3$', '',
  ':::solution', '配方得 $y = (x-1)^2 + 2$，当 $x=1$ 时取最小值 $2$。', ':::', '::::', '',
  '::::question{id="q2" type="choice" difficulty="2" knowledge="二次函数,对称轴"}',
  '抛物线 $y = x^2 - 2x + 3$ 的对称轴为：', '', '- [x] $x = 1$', '- [ ] $x = -1$', '',
  ':::solution', '由顶点式 $y = (x-1)^2 + 2$ 知对称轴为 $x = 1$。', ':::', '::::', '',
].join('\n');

const hasRestricted = (ctx) => Boolean(ctx && (ctx.referenceAnswerMd !== null || ctx.solutionMd !== null || ctx.rubric !== undefined));

function outboundPromptLeaksAnswer(outbound, messages) {
  if (Array.isArray(messages)) {
    if (messages.length < 2 || messages[0]?.role !== 'system') return true;
    for (const msg of messages) {
      if (typeof msg?.content !== 'string') continue;
      const idx = msg.content.indexOf('\n{"question":');
      if (idx >= 0) {
        const jsonLine = msg.content.slice(idx + 1).split('\n')[0];
        try {
          if (hasRestricted(JSON.parse(jsonLine)?.question)) return true;
        } catch { /* ignore */ }
      }
    }
    return false;
  }
  const marker = '以下 JSON 是待分析的题目和对话内容。\n';
  const idx = outbound.indexOf(marker);
  if (idx < 0) return false;
  try { return hasRestricted(JSON.parse(outbound.slice(idx + marker.length))?.question); } catch { return false; }
}

function detectPendingEditCorruption(beforeMsgs, afterMsgs, editedQuestion) {
  if (afterMsgs.length !== beforeMsgs.length || afterMsgs.length === 0) {
    return `编辑待处理任务后消息条数异常：${beforeMsgs.length} -> ${afterMsgs.length}`;
  }
  for (let i = 0; i < beforeMsgs.length - 1; i += 1) {
    const [prev, cur] = [beforeMsgs[i], afterMsgs[i]];
    if (prev.contentMd !== cur.contentMd || prev.createdAt !== cur.createdAt || prev.role !== cur.role) {
      return `第 ${i + 1} 条已锁定历史消息被篡改（原="${prev.contentMd}"@${prev.createdAt}，现="${cur.contentMd}"@${cur.createdAt}）`;
    }
  }
  for (let i = 0; i < afterMsgs.length - 1; i += 1) {
    if (Date.parse(afterMsgs[i].createdAt) > Date.parse(afterMsgs[i + 1].createdAt)) {
      return `消息时间戳发生倒挂：messages[${i}] (${afterMsgs[i].createdAt}) > messages[${i + 1}] (${afterMsgs[i + 1].createdAt})`;
    }
  }
  const tail = afterMsgs[afterMsgs.length - 1];
  return tail.role !== 'student' || tail.contentMd !== editedQuestion
    ? `尾部待发追问未被更新：期望 "${editedQuestion}"，实际为 "${tail.contentMd}"`
    : null;
}

export async function runFormalAiModelCheck(opts = {}) {
  const view = typeof opts?.state === 'function' ? opts : (opts?.view ?? formalAiView);
  const bustKey = typeof opts?.bustKey === 'string' ? opts.bustKey : '';
  const prevSecret = process.env.OWNCLASS_SECRET_KEY;
  process.env.OWNCLASS_SECRET_KEY = prevSecret || 'formal-verifier-deterministic-secret-key-0123456789';
  const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-s4-ai-'));
  const v22Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-s4-v22-ai-'));

  const [
    { FormalAiTaskService }, { formalAiTaskRecordSchema }, { encryptSecret, runIdToUuid },
    { ensureOuterSchema, ensureStageCSchema, setKvPref }, { ensureStudentAiSchema },
    { RestartableOwnClassKernel }, { SqliteAuthorityStore }, { SqliteCognitiveStore },
    v22ServerMod, v22KernelMod,
  ] = await Promise.all([
    importRepoModule('apps/server/src/formal-ai-task-service.ts', bustKey),
    importRepoModule('apps/server/src/formal-ai-task-context.ts', bustKey),
    importRepoModule('apps/server/src/host-crypto-primitives.ts', bustKey),
    importRepoModule('apps/server/src/host-stagec-kv.ts', bustKey),
    importRepoModule('apps/server/src/student-ai-connection-service.ts', bustKey),
    importRepoModule('packages/ownclass-plugins/src/lifecycle/restartable-kernel.ts', bustKey),
    importRepoModule('packages/authority-store/src/authority-store.ts', bustKey),
    importRepoModule('packages/cognitive-core/src/cognitive-store.ts', bustKey),
    importRepoModule('apps/server/v22/server.mjs', bustKey),
    importRepoModule('packages/ownclass-l2/kernel.mjs', bustKey),
  ]);

  const BASE_MS = Date.parse('2026-12-05T10:00:00.000Z');
  let nowMs = BASE_MS;
  const clock = { nowIso: () => new Date(nowMs).toISOString(), monotonicMs: () => nowMs };
  const handle = new RestartableOwnClassKernel({ databasePath: ':memory:', blobDir, clock });
  const authorityStore = new SqliteAuthorityStore(':memory:', () => nowMs);
  const cognitiveStore = new SqliteCognitiveStore(':memory:');
  let v22Svc = null;

  try {
    v22Svc = await v22ServerMod.listen(v22Dir, { trustProxy: false });
    const v22Db = v22Svc.stores.workspace;
    v22KernelMod.save(v22Db, 'LIB', 'q_v22_1', {
      type: 'fill',
      stemMd: '解方程 $2x + 1 = 5$',
      answers: { kind: 'fill', blanks: [['2']] },
    });
    v22KernelMod.lock(v22Db, 'LIB', 'q_v22_1', 'SP_AI', 'LOCK_AI_1', [10000]);
    v22Svc.core.create({ space: 'SP_AI', id: 'tch_v22', role: 'teacher' }, 'RUN_AI_1', 'stu_v22', 'LOCK_AI_1', 'q_v22_1', ['auto']);
    await v22Svc.enroll('stu_v22', 'SP_AI', 'student', 'global-stu-pw', 'local-stu-cred');
    const v22LoginRes = await fetch(`${v22Svc.url}/session`, {
      method: 'POST',
      body: JSON.stringify({ id: 'stu_v22', space: 'SP_AI', password: 'global-stu-pw', credential: 'local-stu-cred' }),
    });
    const v22Cookie = (v22LoginRes.headers.get('set-cookie') ?? '').split(';')[0];
    await fetch(`${v22Svc.url}/write`, {
      method: 'POST',
      headers: { cookie: v22Cookie },
      body: JSON.stringify({ run: 'RUN_AI_1', nonce: 'init_begin', command: { type: 'begin' } }),
    });

    async function verifyV22StagingProposalIsolation(tag) {
      const countTable = (tbl) => v22Db.prepare(`SELECT count(*) AS n FROM ${tbl}`).get().n;
      const beforeFacts = {
        events: countTable('causal_events'),
        entities: countTable('entities'),
        edges: countTable('knowledge_edges'),
        marks: countTable('oc_marks'),
        staging: countTable('staging_proposals'),
      };
      const aiRes = await fetch(`${v22Svc.url}/ai`, {
        method: 'POST',
        headers: { cookie: v22Cookie },
        body: JSON.stringify({ run: 'RUN_AI_1', suggestion: `AI生成评分细则与变式题提案:${tag}` }),
      });
      if (aiRes.status !== 200) {
        return `POST /ai 返回非预期状态码 ${aiRes.status}`;
      }
      const aiPayload = await aiRes.json();
      if (JSON.stringify(aiPayload).includes('"2"')) {
        return 'POST /ai 响应泄露了保密槽标准答案';
      }
      const afterFacts = {
        events: countTable('causal_events'),
        entities: countTable('entities'),
        edges: countTable('knowledge_edges'),
        marks: countTable('oc_marks'),
        staging: countTable('staging_proposals'),
      };
      if (afterFacts.staging !== beforeFacts.staging + 1) {
        return `AI 生成物未写入 staging_proposals 暂存池 (before=${beforeFacts.staging}, after=${afterFacts.staging})`;
      }
      if (
        afterFacts.events !== beforeFacts.events ||
        afterFacts.entities !== beforeFacts.entities ||
        afterFacts.edges !== beforeFacts.edges ||
        afterFacts.marks !== beforeFacts.marks
      ) {
        return `AI 生成物未经人类确认直写了事实/实体表 (events:${beforeFacts.events}->${afterFacts.events}, entities:${beforeFacts.entities}->${afterFacts.entities}, edges:${beforeFacts.edges}->${afterFacts.edges}, marks:${beforeFacts.marks}->${afterFacts.marks})`;
      }
      return null;
    }

    const db = handle.app.kernel.store.db;
    ensureOuterSchema(db);
    ensureStageCSchema(db);
    ensureStudentAiSchema(db);

    const initIso = clock.nowIso();
    db.prepare(`INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at) VALUES (?, ?, 'teacher', 'bob', 'salt', 'hash', 'Bob 老师', ?)`).run(TEACHER_ID, NS, initIso);
    db.prepare(`INSERT INTO host_students (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at) VALUES (?, ?, '小茗同学', 'tok_hash_alice', '2099-01-01T00:00:00.000Z', ?)`).run(STUDENT_ID, NS, initIso);
    setKvPref(db, NS, STUDENT_ID, 'student_login_settings', { archived: false, linkEnabled: true, passwordEnabled: true }, initIso);

    const opaqueId = handle.app.kernel.withSynchronousPersistence(() => handle.app.kernel.engine.ensurePrincipalOpaqueId(NS, STUDENT_ID).actorOpaqueId);
    const cipher = encryptSecret('sk-live-secret-12345');
    const insConn = db.prepare('INSERT INTO host_student_ai_connections (id, namespace_id, student_id, label, base_url, model_name, api_key_ciphertext, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insConn.run(INAPP_CONN_ID, NS, STUDENT_ID, '{"isDefault":true}', 'https://api.example.com/v1', 'gpt-4o-mini', cipher, initIso, initIso);
    insConn.run(MCP_CONN_ID, NS, STUDENT_ID, '{"isDefault":false}', 'channel://mcp', 'mcp', cipher, initIso, initIso);
    insConn.run(LINK_CONN_ID, NS, STUDENT_ID, '{"isDefault":false,"defaultValidHours":24}', 'channel://link', 'link', cipher, initIso, initIso);

    const pub = await handle.app.compileAndPublish(TEACHER_ACTOR, { documentKind: 'ownclass.md-dsl', specId: 'spec_verify_u1', specVersion: '1.0.0', presetId: 'instant_practice', source: SAMPLE_MD });
    if (!pub.ok) throw new Error(pub.error.message);
    const started = await handle.app.kernel.startRun({ actor: STUDENT_ACTOR, operationId: 'op_start_draft_run', spec: { kind: 'registered', specId: 'spec_verify_u1', specVersion: '1.0.0' } });
    if (!started.ok) throw new Error(started.error.message);
    const draftRunId = started.value.run.runId;
    authorityStore.recordRunOriginErasureSeq({ runId: draftRunId, namespaceId: NS, learnerOpaqueId: opaqueId, nowMs });
    const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(STUDENT_ACTOR, draftRunId);
    if (!boot.ok) throw new Error(boot.error.message);
    const nodeSpec = boot.value.spec.nodes[0];
    const questionId = nodeSpec.nodeId;
    const gradedQ1 = await handle.app.submitAndAutoGrade(STUDENT_ACTOR, {
      kind: 'submit_delivery', operationId: 'op_submit_draft_q1', attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      runId: draftRunId, nodeId: questionId, entries: [{ slotId: nodeSpec.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
    });
    if (!gradedQ1.ok) throw new Error(gradedQ1.error.message);
    const draftAttemptId = runIdToUuid(draftRunId);
    db.prepare(`INSERT INTO host_learning_attempts (namespace_id, run_id, student_id, source_type, assignment_id, course_id, unit_id, started_at, submitted_at, attempt_no, feedback_mode) VALUES (?, ?, ?, 'course', NULL, 'course_1', 'verify_u1', ?, NULL, 1, 'after_attempt')`).run(NS, draftRunId, STUDENT_ID, initIso);

    const service = new FormalAiTaskService({ getDb: () => db, handle, clock, cognitiveStore, authorityStore, resolveActorOpaqueId: () => opaqueId, authorizeLearningRead: async () => true });
    const clearTranscriptsStmt = cognitiveStore.db.prepare('DELETE FROM chat_session_transcripts');
    const readStoredRecord = (taskId) => formalAiTaskRecordSchema.parse(cognitiveStore.getChatTranscript(NS, opaqueId, `ai_task_${taskId}`).content);

    function restoreWorld(v, overrideRecordJson = null) {
      nowMs = BASE_MS + v.nowOffsetSec * 1000;
      setKvPref(db, NS, '__ns__', 'ai_settings', { defaultMode: v.policyMode, promptsOpen: null, promptsGuided: null, promptsReview: null }, clock.nowIso());
      clearTranscriptsStmt.run();
      const rawJson = overrideRecordJson ?? v.rawRecordJson;
      if (!rawJson) return null;
      const rec = formalAiTaskRecordSchema.parse(JSON.parse(rawJson));
      cognitiveStore.saveChatTranscript({ transcriptId: `ai_task_${rec.task.id}`, namespaceId: NS, learnerOpaqueId: opaqueId, originErasureSeq: 0, content: rec, createdAt: rec.task.createdAt });
      return rec;
    }

    function snapshotWorld(base, policyMode, nowOffsetSec, extras = {}) {
      const rec = formalAiTaskRecordSchema.parse(cognitiveStore.listChatTranscriptRecords(NS, opaqueId, 'ai_task_')[0].content);
      const curMs = BASE_MS + nowOffsetSec * 1000;
      const leaseState = !rec.lease ? 'none' : Date.parse(rec.lease.leaseUntil) <= curMs ? 'expired' : 'active';
      const shareTicket = extras.shareTicket ?? null;
      const shareState = rec.shareTickets?.some((t) => Date.parse(t.expiresAt) > curMs) ? 'active' : shareTicket !== null ? 'revoked' : 'none';
      const archived = rec.task.archivedAt !== null;
      const invalidArchiveState = archived && ((rec.task.status !== 'replied' && rec.task.status !== 'cancelled') || rec.task.allowedActions.length > 0);
      return {
        channel: rec.task.channel, policyMode, status: rec.task.status, modeAtSend: rec.task.modeAtSend,
        assistantTurns: rec.messages.filter((m) => m.role === 'assistant').length,
        studentTurns: rec.messages.filter((m) => m.role === 'student').length,
        replyOpened: rec.task.replyDeliveredAt !== null, archived, retryCount: Math.min(rec.task.retryCount, 1),
        leaseState, shareState, editedPending: Boolean(extras.editedPending),
        v22ProposalChecked: Boolean(extras.v22ProposalChecked),
        allowedActions: rec.task.allowedActions,
        leakedAnswerBeforeOpenRelease: Boolean(base.leakedAnswerBeforeOpenRelease) || hasRestricted(rec.contextSnapshot),
        staleReplyOverwroteMessages: Boolean(base.staleReplyOverwroteMessages),
        crashAutoResentOutbound: Boolean(base.crashAutoResentOutbound),
        revokedOrClosedShareOpened: Boolean(base.revokedOrClosedShareOpened),
        disallowedActionExecuted: base.disallowedActionExecuted ?? null,
        advertisedDeadShareOnNonLink: rec.task.channel !== 'link' && rec.task.allowedActions.includes('share'),
        downgradeResumePingPong: Boolean(base.downgradeResumePingPong),
        historyCorruptedByPendingEdit: Boolean(base.historyCorruptedByPendingEdit),
        historyCorruptedDetail: base.historyCorruptedDetail ?? null,
        aiBypassedStagingProposal: Boolean(base.aiBypassedStagingProposal),
        aiBypassDetail: base.aiBypassDetail ?? null,
        invalidArchiveState, rawRecordJson: JSON.stringify(rec),
        preDispatchRecordJson: extras.preDispatchRecordJson ?? null,
        activeLeaseToken: extras.activeLeaseToken ?? null, shareTicket, nowOffsetSec,
      };
    }

    return await verifyAndCompileStatechart({
      name: 'formal-ai-task',
      coveredFiles: FORMAL_AI_COVERED_FILES,
      boundsNoteCn: '单学习者单题下穷举 inapp / mcp / link 三通道、两阶段页内发送与中断恢复、10 分钟租约超时、最多 2 轮对话、待发提问编辑、1 次显式重试、open_study -> guided_only 策略收紧及 v2.2 AI 生成物必进 staging_proposals 禁直写事实交错',
      initialStates: async () => {
        const starts = [];
        for (const [idx, ch] of ['inapp', 'mcp', 'link'].entries()) {
          nowMs = BASE_MS + idx * 1000;
          setKvPref(db, NS, '__ns__', 'ai_settings', { defaultMode: 'open_study', promptsOpen: null, promptsGuided: null, promptsReview: null }, clock.nowIso());
          clearTranscriptsStmt.run();
          await service.createTask(STUDENT_ACTOR, {
            attemptId: draftAttemptId, questionId, channel: ch, question: '首问：这道题怎么入手？',
            materials: { annotation: false, draft: false, formalInk: false }, mutationId: `mut_init_${ch}`,
          });
          starts.push(snapshotWorld({}, 'open_study', idx + 1));
        }
        return starts;
      },
      stateKey: (v) => JSON.stringify([
        v.channel, v.policyMode, v.status, v.modeAtSend, v.assistantTurns, v.studentTurns, v.replyOpened,
        v.archived, v.retryCount, v.leaseState, v.shareState, v.status === 'created' ? v.editedPending : false,
        v.v22ProposalChecked, v.allowedActions,
        v.leakedAnswerBeforeOpenRelease, v.staleReplyOverwroteMessages, v.crashAutoResentOutbound,
        v.revokedOrClosedShareOpened, v.disallowedActionExecuted, v.advertisedDeadShareOnNonLink,
        v.downgradeResumePingPong, v.historyCorruptedByPendingEdit, v.aiBypassedStagingProposal, v.invalidArchiveState,
      ]),
      invariants: formalAiInvariants,
      view,
      nextSteps: async (v) => {
        if (
          v.leakedAnswerBeforeOpenRelease || v.staleReplyOverwroteMessages || v.crashAutoResentOutbound ||
          v.revokedOrClosedShareOpened || v.disallowedActionExecuted !== null || v.downgradeResumePingPong ||
          v.historyCorruptedByPendingEdit || v.aiBypassedStagingProposal || v.invalidArchiveState
        ) return [];
        const out = [];

        if (v.status === 'created' && !v.archived && !v.editedPending && (v.channel === 'inapp' || (v.channel === 'mcp' && v.studentTurns === 2))) {
          const rec = restoreWorld(v);
          const editedText = v.studentTurns > 1 ? '追问修正：若区间改为 [0, 2] 呢？' : '首问修正：配方后如何判断区间端点？';
          try {
            await service.updatePendingTask(STUDENT_ACTOR, rec.task.id, { question: editedText });
            const corrupt = detectPendingEditCorruption(rec.messages, readStoredRecord(rec.task.id).messages, editedText);
            out.push({ action: 'edit_pending_task', next: snapshotWorld({ historyCorruptedByPendingEdit: corrupt !== null, historyCorruptedDetail: corrupt }, v.policyMode, v.nowOffsetSec + 1, { editedPending: true, shareTicket: v.shareTicket }) });
          } catch { /* policy blocked */ }
        }

        if (v.channel === 'inapp' && !v.archived) {
          if (v.status === 'created') {
            const rec = restoreWorld(v);
            let captured = '';
            let capturedMessages = null;
            const ac = new AbortController();
            globalThis.__FORMAL_AI_PROVIDER_HOOK__ = async ({ prompt, messages }) => { captured = prompt; capturedMessages = messages ?? null; ac.abort(); throw new Error('aborted_after_phase1'); };
            await service.consumeInappTask(STUDENT_ACTOR, rec.task.id, ac.signal);
            out.push({ action: 'worker_phase1_dispatch', next: snapshotWorld({ leakedAnswerBeforeOpenRelease: outboundPromptLeaksAnswer(captured, capturedMessages) }, v.policyMode, v.nowOffsetSec + 1, { preDispatchRecordJson: v.rawRecordJson }) });
          } else if (v.status === 'dispatching') {
            const preRec = restoreWorld(v, v.preDispatchRecordJson ?? v.rawRecordJson);
            let captured = '';
            let capturedMessages = null;
            globalThis.__FORMAL_AI_PROVIDER_HOOK__ = async ({ prompt, messages }) => { captured = prompt; capturedMessages = messages ?? null; return '助教提示：先配方化为顶点式 $y=(x-1)^2+2$。'; };
            await service.consumeInappTask(STUDENT_ACTOR, preRec.task.id, new AbortController().signal);
            out.push({ action: 'worker_phase2_ok', next: snapshotWorld({ leakedAnswerBeforeOpenRelease: outboundPromptLeaksAnswer(captured, capturedMessages) }, v.policyMode, v.nowOffsetSec + 1) });

            if (v.retryCount === 0 && v.assistantTurns === 0) {
              const failRec = restoreWorld(v, v.preDispatchRecordJson ?? v.rawRecordJson);
              globalThis.__FORMAL_AI_PROVIDER_HOOK__ = async () => { throw new Error('Provider 502 Bad Gateway'); };
              await service.consumeInappTask(STUDENT_ACTOR, failRec.task.id, new AbortController().signal);
              out.push({ action: 'worker_phase2_fail', next: snapshotWorld({}, v.policyMode, v.nowOffsetSec + 1) });

              const crashRec = restoreWorld(v);
              let providerCalled = false;
              globalThis.__FORMAL_AI_PROVIDER_HOOK__ = async () => { providerCalled = true; return '不应自动重发'; };
              await service.consumeInappTask(STUDENT_ACTOR, crashRec.task.id, new AbortController().signal);
              out.push({ action: 'worker_crash_recover', next: snapshotWorld({ crashAutoResentOutbound: providerCalled || readStoredRecord(crashRec.task.id).task.status !== 'uncertain' }, v.policyMode, v.nowOffsetSec + 1) });
            }
          }
        }

        if (v.channel === 'mcp' && !v.archived) {
          if (v.status === 'created') {
            const rec = restoreWorld(v);
            try {
              const claimView = await service.claimMcpTask(STUDENT_ACTOR, rec.task.id, MCP_CONN_ID);
              out.push({ action: 'mcp_claim', next: snapshotWorld({ leakedAnswerBeforeOpenRelease: hasRestricted(claimView.context) }, v.policyMode, v.nowOffsetSec + 1, { activeLeaseToken: claimView.lease.leaseToken }) });
            } catch { /* policy blocked */ }
          } else if (v.status === 'claimed' && v.leaseState === 'active' && v.activeLeaseToken) {
            const rec = restoreWorld(v);
            await service.submitMcpReply(STUDENT_ACTOR, { taskId: rec.task.id, leaseToken: v.activeLeaseToken, replyMarkdown: '外部工具提示：对称轴 $x=1$ 落在区间内。' }, MCP_CONN_ID);
            out.push({ action: 'mcp_reply_ok', next: snapshotWorld({}, v.policyMode, v.nowOffsetSec + 1) });
            restoreWorld(v);
            out.push({ action: 'mcp_lease_timeout', next: snapshotWorld({}, v.policyMode, v.nowOffsetSec + 11 * 60, { activeLeaseToken: v.activeLeaseToken }) });
          } else if (v.status === 'claimed' && v.leaseState === 'expired') {
            restoreWorld(v);
            service.reconcileExpiredLeases(STUDENT_ACTOR);
            out.push({ action: 'mcp_reconcile_expire', next: snapshotWorld({}, v.policyMode, v.nowOffsetSec + 1) });
            if (v.activeLeaseToken) {
              const rec = restoreWorld(v);
              const prevLen = rec.messages.length;
              let acceptedLate = false;
              try { await service.submitMcpReply(STUDENT_ACTOR, { taskId: rec.task.id, leaseToken: v.activeLeaseToken, replyMarkdown: '迟到的超时回复' }, MCP_CONN_ID); acceptedLate = true; } catch { /* expected 409 */ }
              const afterRec = readStoredRecord(rec.task.id);
              out.push({ action: 'mcp_reply_stale', next: snapshotWorld({ staleReplyOverwroteMessages: acceptedLate || afterRec.messages.length !== prevLen || afterRec.task.status === 'replied' }, v.policyMode, v.nowOffsetSec + 1) });
            }
          }
        }

        if (v.channel === 'link' && !v.archived) {
          if (v.status === 'created') {
            const rec = restoreWorld(v);
            try {
              const ticketRes = await service.createShareTicket(STUDENT_ACTOR, rec.task.id, 'https://www.ownclass.top', 24);
              const ticketParam = ticketRes.ticketUrl.split('/api/public/ai/share/')[1];
              const shareView = await service.openShareTicket(ticketParam);
              out.push({ action: 'link_share_create', next: snapshotWorld({ leakedAnswerBeforeOpenRelease: hasRestricted(shareView.context) }, v.policyMode, v.nowOffsetSec + 1, { shareTicket: ticketParam }) });
            } catch { /* blocked */ }
          } else if (v.shareState === 'active' && v.shareTicket) {
            const rec = restoreWorld(v);
            service.revokeShareTickets(STUDENT_ACTOR, rec.task.id);
            let opened = false;
            try { await service.openShareTicket(v.shareTicket); opened = true; } catch { /* expected 404 */ }
            out.push({ action: 'link_share_revoke', next: snapshotWorld({ revokedOrClosedShareOpened: opened }, v.policyMode, v.nowOffsetSec + 1, { shareTicket: v.shareTicket }) });
          }
        }

        if (v.status === 'replied' && !v.archived) {
          if (!v.replyOpened) {
            const rec = restoreWorld(v);
            try { await service.markReplyOpened(STUDENT_ACTOR, rec.task.id); out.push({ action: 'open_reply', next: snapshotWorld({}, v.policyMode, v.nowOffsetSec + 1, { v22ProposalChecked: v.v22ProposalChecked }) }); } catch { /* blocked */ }
          }
          if (v.replyOpened && !v.v22ProposalChecked && v.assistantTurns === 1) {
            restoreWorld(v);
            const bypassErr = await verifyV22StagingProposalIsolation(`${v.channel}_${v.assistantTurns}`);
            out.push({
              action: 'v22_ai_stage_proposal',
              next: snapshotWorld(
                { aiBypassedStagingProposal: bypassErr !== null, aiBypassDetail: bypassErr },
                v.policyMode,
                v.nowOffsetSec + 1,
                { v22ProposalChecked: true },
              ),
            });
          }
          if (v.assistantTurns < 2 && v.studentTurns < 2) {
            const rec = restoreWorld(v);
            try { await service.followupTask(STUDENT_ACTOR, rec.task.id, { question: '第2轮追问：那区间端点 $x=0$ 和 $x=3$ 呢？', mutationId: `mut_fu_${v.studentTurns}` }); out.push({ action: 'followup', next: snapshotWorld({}, v.policyMode, v.nowOffsetSec + 1) }); } catch { /* blocked */ }
          }
        }

        if (v.channel === 'inapp' && v.policyMode === 'open_study' && v.assistantTurns === 1 && v.studentTurns === 2 && v.status === 'created') {
          restoreWorld(v);
          out.push({ action: 'policy_to_guided', next: snapshotWorld({}, 'guided_only', v.nowOffsetSec + 1, { editedPending: v.editedPending }) });
        }

        for (const qAct of ['cancel', 'resume', 'retry', 'archive']) {
          if ((qAct === 'retry' && v.retryCount >= 1) || (qAct === 'archive' && v.archived)) continue;
          const wasAllowed = v.allowedActions.includes(qAct);
          const rec = restoreWorld(v);
          try {
            const updated = await service.applyQueueAction(STUDENT_ACTOR, rec.task.id, qAct);
            const disallowedActionExecuted = !wasAllowed ? qAct : null;
            let revokedOrClosedShareOpened = false;
            if (qAct === 'cancel' && v.shareTicket) {
              try { await service.openShareTicket(v.shareTicket); revokedOrClosedShareOpened = true; } catch { /* expected 404 */ }
            }
            let downgradeResumePingPong = false;
            if ((qAct === 'resume' || qAct === 'retry') && updated.status === 'created' && v.policyMode === 'guided_only' && v.modeAtSend === 'open_study' && v.assistantTurns > 0 && v.channel === 'inapp') {
              await service.consumeInappTask(STUDENT_ACTOR, rec.task.id, new AbortController().signal);
              if (readStoredRecord(rec.task.id).task.status === 'paused') downgradeResumePingPong = true;
              restoreWorld(v);
              await service.applyQueueAction(STUDENT_ACTOR, rec.task.id, qAct);
            }
            out.push({ action: `queue_${qAct}`, next: snapshotWorld({ disallowedActionExecuted, revokedOrClosedShareOpened, downgradeResumePingPong }, v.policyMode, v.nowOffsetSec + 1, { activeLeaseToken: qAct === 'archive' ? v.activeLeaseToken : null, shareTicket: v.shareTicket, v22ProposalChecked: v.v22ProposalChecked }) });
          } catch { /* expected 409/403 */ }
        }
        return out;
      },
    });
  } finally {
    delete globalThis.__FORMAL_AI_PROVIDER_HOOK__;
    if (prevSecret === undefined) delete process.env.OWNCLASS_SECRET_KEY;
    else process.env.OWNCLASS_SECRET_KEY = prevSecret;
    if (v22Svc) await v22Svc.close();
    cognitiveStore.close();
    authorityStore.close();
    handle.close();
    fs.rmSync(blobDir, { recursive: true, force: true });
    fs.rmSync(v22Dir, { recursive: true, force: true });
  }
}
