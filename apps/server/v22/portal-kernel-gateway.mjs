import { writeKernelAnswerDraftSchema } from '@tutor/contract';
import { randomUUID } from 'node:crypto';
import { resolveIsoTimestamp, safeJsonParse } from './portal-readonly-util.mjs';
import { createKernelProjectionEngine, parseSlotIndex, renderMinimalInkPng, sha256Hex } from './portal-kernel-projection.mjs';

function verdictBasisPoints({ target, lane, expectedRevision, outcome, score, operationId, runId }) {
  if (score !== undefined && (!Number.isFinite(score) || score < 0 || score > 1)) return null;
  if (outcome === 'partial') {
    if (score === undefined) {
      // 旧版首批只有交付和局部槽，部分正确约定为半分。新批改须给出实际比例。
      const legacy = operationId && runId && lane === 'manual' && target?.scope === 'slot' &&
        target.deliveryId && target.slotId && target.unitId === undefined &&
        (expectedRevision === 'append_only' || expectedRevision === undefined);
      return legacy ? 5000 : null;
    }
    const bp = Math.round(score * 10000);
    return bp > 0 && bp < 10000 ? bp : null;
  }
  if (!['correct', 'incorrect', 'wrong'].includes(outcome)) return null;
  const ratio = outcome === 'correct' ? 1 : 0;
  return score === undefined || score === ratio ? ratio * 10000 : null;
}

export function createKernelGateway({ db, stores, core, uuidMapper }) {
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const kp = createKernelProjectionEngine({ db, stores, uuidMapper });
  const {
    readJsonPage,
    writeJsonPage,
    checkErasureTombstone,
    resolveRunRow,
    extractRunQuestions,
    readLedgerMeta,
    buildRunSpecAndView,
    toContractUuid,
  } = kp;

  function sendKernelOk(res, value) {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, value }));
  }

  function sendKernelError(res, status, code, message, retryable = false, extra = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: { code, message, retryable }, ...extra }));
  }

  async function readReqJson(req, maxBytes = 4 * 1024 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const b of req) {
      size += b.length;
      if (size > maxBytes) throw Object.assign(new Error('PAYLOAD_TOO_LARGE'), { status: 413 });
      chunks.push(b);
    }
    if (chunks.length === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  function authorizeRun(res, actor, rawRunId, portalRole) {
    const runRow = resolveRunRow(actor.space, rawRunId);
    if (!runRow) {
      const tomb = checkErasureTombstone(actor.space, String(rawRunId || ''), actor.id);
      if (tomb.erased) {
        sendKernelError(res, 404, 'STATE_NOT_ALLOWED', '作答记录已被擦除', false, { tombstone: tomb.tombstone });
        return null;
      }
      sendKernelError(res, 404, 'STATE_NOT_ALLOWED', '练习记录不存在', false);
      return null;
    }
    const isTeacher = actor.role === 'teacher' || (actor.role === 'personal' && portalRole === 'teacher');
    if (!isTeacher && runRow.student !== actor.id) {
      sendKernelError(res, 403, 'UNAUTHORIZED', '无权访问他人作答记录', false);
      return null;
    }
    const tomb = checkErasureTombstone(actor.space, runRow.id, runRow.student);
    if (tomb.erased) {
      sendKernelError(res, 404, 'STATE_NOT_ALLOWED', '作答记录已被擦除', false, { tombstone: tomb.tombstone });
      return null;
    }
    return { runRow, isTeacher, originErasureSeq: tomb.originErasureSeq };
  }

  function ensureRunStarted(runRow) {
    const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED', slots: [] });
    if (st.phase === 'NOT_STARTED') {
      extractRunQuestions(runRow);
      core.write({ space: runRow.space, id: runRow.student, role: 'student' }, runRow.id, `auto_begin:${runRow.id}`, { type: 'begin' });
      return resolveRunRow(runRow.space, runRow.id);
    }
    return runRow;
  }

  function parseInkDocObject(rawContent) {
    if (typeof rawContent === 'string') {
      const p = safeJsonParse(rawContent, null);
      if (p && typeof p === 'object') return p;
    }
    if (rawContent && typeof rawContent === 'object') return rawContent;
    return { engine: 'ink-kit', logicalWidth: 1000, strokes: [] };
  }

  function toAtramentRepresentation(doc) {
    if (doc?.engine === 'atrament' && Array.isArray(doc.strokes)) return doc;
    const rawStrokes = Array.isArray(doc?.strokes) ? doc.strokes : [];
    const active = rawStrokes.filter((s) => s && !s.deleted && Array.isArray(s.points) && s.points.length > 0);
    return {
      engine: 'atrament',
      strokeCount: active.length,
      strokes: active.map((s) => ({
        color: typeof s.color === 'string' ? s.color : '#14171F',
        weight: typeof s.width === 'number' ? s.width : (typeof s.weight === 'number' ? s.weight : 2.5),
        tool: s.tool === 'highlighter' ? 'highlighter' : 'pen',
        points: s.points.map((pt) => ({ x: Number(pt.x) || 0, y: Number(pt.y) || 0 })),
      })),
    };
  }

  function freezeInkArtifact(ownerId, spaceId, rawContent) {
    const doc = parseInkDocObject(rawContent);
    const canonical = JSON.stringify(doc);
    const digest = sha256Hex(canonical);
    const artifactId = `ink_${digest.slice(0, 24)}`;
    try {
      stores.put(ownerId, digest, Buffer.from(canonical, 'utf8'));
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
    }
    run('INSERT OR IGNORE INTO private_files(key, id, space, content) VALUES(?,?,?,?)', digest, ownerId, spaceId, canonical);
    return {
      schemaVersion: 1,
      artifactId,
      revision: 1,
      driverId: 'ownclass.ink',
      driverVersion: '1.0.0',
      contentHash: `sha256:jcs-v1:${digest}`,
      mimeType: 'application/vnd.ownclass.ink+json+gzip',
    };
  }

  function readArtifactById(spaceId, artifactId) {
    const prefix = String(artifactId || '').startsWith('ink_') ? String(artifactId).slice(4) : String(artifactId || '');
    const row = get(
      'SELECT key, id, content FROM private_files WHERE space=? AND key LIKE ? LIMIT 1',
      spaceId,
      `${prefix}%`,
    ) ?? get('SELECT key, id, content FROM private_files WHERE key LIKE ? LIMIT 1', `${prefix}%`);
    if (!row) return null;
    const text = row.content ?? stores.get(row.id, { actor: row.id, key: row.key }).toString('utf8');
    return safeJsonParse(text, { engine: 'ink-kit', logicalWidth: 1000, strokes: [] });
  }

  async function handleRestRoute(req, res, actor) {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    if (!pathname.startsWith('/api/kernel/') && !pathname.startsWith('/api/v3/')) return false;
    if (!actor) {
      sendKernelError(res, 401, 'UNAUTHORIZED', '请先登录', false);
      return true;
    }
    const portalHeader = String(req.headers['x-portal'] || (actor.role === 'teacher' ? 'teacher' : 'student'));

    if (req.method === 'POST' && pathname === '/api/kernel/telemetry') {
      const body = await readReqJson(req);
      const events = Array.isArray(body?.events) ? body.events : [];
      sendKernelOk(res, { acceptedCount: events.length });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/kernel/documents/publish') {
      const body = await readReqJson(req);
      sendKernelOk(res, {
        specId: String(body?.specId || `spec_${randomUUID().slice(0, 8)}`),
        specVersion: String(body?.specVersion || '1.0.0'),
        itemCount: 1,
      });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/kernel/artifacts/freeze') {
      const body = await readReqJson(req);
      let ownerId = actor.id;
      if (body?.runId) {
        const auth = authorizeRun(res, actor, body.runId, portalHeader);
        if (!auth) return true;
        ownerId = auth.runRow.student;
      }
      const ref = freezeInkArtifact(ownerId, actor.space, body?.rawContent);
      sendKernelOk(res, ref);
      return true;
    }

    const artMatch = /^\/api\/kernel\/artifacts\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(pathname);
    if ((req.method === 'GET' || req.method === 'HEAD') && artMatch) {
      const driverId = decodeURIComponent(artMatch[1]);
      const artifactId = decodeURIComponent(artMatch[2]);
      const runIdParam = parsedUrl.searchParams.get('runId');
      if (runIdParam) {
        const auth = authorizeRun(res, actor, runIdParam, portalHeader);
        if (!auth) return true;
      }
      const doc = readArtifactById(actor.space, artifactId);
      if (!doc) {
        sendKernelError(res, 404, 'STATE_NOT_ALLOWED', '手写证据不存在', false);
        return true;
      }
      const rep = toAtramentRepresentation(doc);
      if (parsedUrl.searchParams.get('format') === 'png') {
        const png = renderMinimalInkPng(rep.strokeCount > 0);
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': String(png.length),
          'Cache-Control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : png);
        return true;
      }
      sendKernelOk(res, {
        mimeType: driverId === 'ownclass.ink' ? 'application/vnd.ownclass.ink+json' : 'application/json',
        representation: rep,
        generatedFromRevision: 1,
      });
      return true;
    }

    const bootMatch = /^\/api\/kernel\/runs\/([^/]+)\/(bootstrap|view)$/.exec(pathname);
    if (req.method === 'GET' && bootMatch) {
      const rawRunId = decodeURIComponent(bootMatch[1]);
      const mode = bootMatch[2];
      const auth = authorizeRun(res, actor, rawRunId, portalHeader);
      if (!auth) return true;
      const questions = extractRunQuestions(auth.runRow);
      const activeRow = auth.runRow;
      const built = buildRunSpecAndView(actor, activeRow, auth.isTeacher ? 'teacher' : 'student', questions);
      if (mode === 'view') {
        sendKernelOk(res, built.view);
        return true;
      }
      sendKernelOk(res, {
        runId: activeRow.id,
        namespaceId: actor.space,
        principalId: actor.id,
        learnerOpaqueId: activeRow.student,
        originErasureSeq: auth.originErasureSeq,
        spec: built.spec,
        publicItems: built.publicItems,
        initialView: built.view,
        ...(auth.isTeacher ? { teacherReview: built.teacherReview } : {}),
        ...(built.answersReleased ? { historicalReview: built.historicalReview } : {}),
      });
      return true;
    }

    const draftMatch = /^\/api\/kernel\/runs\/([^/]+)\/answer-drafts\/([^/]+)\/([^/]+)$/.exec(pathname);
    if ((req.method === 'GET' || req.method === 'PUT') && draftMatch) {
      const body = req.method === 'PUT' ? await readReqJson(req) : null;
      const auth = authorizeRun(res, actor, decodeURIComponent(draftMatch[1]), portalHeader);
      if (!auth) return true;
      const slot = parseSlotIndex(decodeURIComponent(draftMatch[2]));
      const slotId = decodeURIComponent(draftMatch[3]);
      const row = auth.runRow;
      if (!safeJsonParse(row.state, {}).slots?.[slot]) {
        sendKernelError(res, 404, 'VALIDATION_FAILED', '题目槽位不存在');
        return true;
      }
      function draftReply(status, response) {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(response));
        return true;
      }
      if (req.method === 'GET') {
        const page = readJsonPage(row.id, slot, 'exam').data;
        return draftReply(200, { ok: true, data: { revision: page?.draftRevision ?? 0, value: page?.draftValue ?? null } });
      }
      if (auth.isTeacher || row.student !== actor.id) {
        sendKernelError(res, 403, 'UNAUTHORIZED', '无权代写作答草稿');
        return true;
      }
      const input = writeKernelAnswerDraftSchema.safeParse(body);
      if (!input.success) return draftReply(400, { ok: false, error: 'VALIDATION_FAILED' });
      try {
        const data = core.saveDraft({ space: actor.space, role: 'student', id: actor.id }, row.id, slot, slotId, input.data);
        return draftReply(200, { ok: true, data });
      } catch (error) {
        if (error.message === 'DRAFT_LOCKED') {
          return draftReply(409, { ok: false, error: 'DRAFT_LOCKED', message: '已交卷，草稿已锁定' });
        }
        if (error.code === 'WORKFLOW_MUTATION_CONFLICT') return draftReply(409, { ok: false, data: error.current });
        throw error;
      }
    }

    const cmdMatch = /^\/api\/kernel\/runs\/([^/]+)\/commands$/.exec(pathname);
    if (req.method === 'POST' && cmdMatch) {
      const command = await readReqJson(req);
      const rawRunId = decodeURIComponent(cmdMatch[1]);
      const auth = authorizeRun(res, actor, rawRunId, portalHeader);
      if (!auth) return true;
      const { runRow } = auth;
      const { id } = runRow;
      const kind = command?.kind;
      const token = command?.operationId ?? randomUUID();
      const allowed = {
        submit_delivery: ['nodeId', 'attemptIntent', 'entries', 'companionInk', 'clientElapsedMs'],
        record_observation: ['nodeId', 'observationType', 'meta'],
        record_verdict: command?.action === 'revoke' ? ['action', 'revokedFactId', 'expectedRevision', 'target']
          : ['action', 'lane', 'target', 'expectedRevision', 'outcome', 'score', 'rationale'],
        update_runtime_override: ['patch'],
      };
      const invalid = () => {
        sendKernelError(res, 400, 'VALIDATION_FAILED', '命令或题目参数无效');
        return true;
      };
      if (!Object.hasOwn(allowed, kind) || (command.runId !== undefined && ![id, rawRunId].includes(command.runId)) ||
          typeof token !== 'string' || !token.length ||
          !Object.keys(command).every(key => ['kind', 'runId', 'operationId', ...allowed[kind]].includes(key))) return invalid();
      const learner = kind === 'submit_delivery' || kind === 'record_observation';
      if (learner ? auth.isTeacher || runRow.student !== actor.id : !['teacher', 'personal'].includes(actor.role)) {
        sendKernelError(res, 403, 'UNAUTHORIZED', '当前身份无权执行此操作');
        return true;
      }
      const effective = { space: actor.space, role: learner ? 'student' : 'teacher', id: actor.id };
      const questions = extractRunQuestions(runRow);
      const slot = parseSlotIndex(command.nodeId);
      if (learner && !questions[slot]) return invalid();
      let fact;
      try {
        if (kind === 'submit_delivery') {
          const { entries, companionInk, clientElapsedMs, attemptIntent } = command;
          if (!Array.isArray(entries)) return invalid();
          const result = core.submit(effective, id, token, [{ slot, entries, companionInk, clientElapsedMs }], {
            source: 'portal', detail: { attemptIntent, clientElapsedMs },
          });
          fact = result.fact;
        } else if (kind === 'record_observation') {
          const { observationType, meta } = command;
          fact = core.observe(effective, id, token, { observationType, slot, meta }).fact;
        } else if (kind === 'record_verdict') {
          if (command.action === 'assert') {
            const { target, outcome, lane, expectedRevision, score } = command;
            const bp = verdictBasisPoints(command);
            if (bp === null || !target?.deliveryId || (lane !== undefined && lane !== 'manual') ||
                (command.rationale != null && typeof command.rationale !== 'string')) {
              return invalid();
            }
            const rationale = command.rationale?.trim() || null;
            fact = core.verdict(effective, id, token, { target, bp, rationale, expectedRevision,
              detail: { target, outcome, lane, expectedRevision, score, rationale },
            }).fact;
          } else if (command.action === 'revoke' && command.revokedFactId) {
            fact = core.revoke(effective, id, token, command.revokedFactId, command.expectedRevision, command.target).fact;
          } else return invalid();
        } else {
          if (command.patch?.reviewReleased !== true || !runRow.cohort_id) return invalid();
          const receipts = core.publishCohort(effective, runRow.cohort_id, token, command.patch);
          fact = { factId: 'ovr_' + receipts[0].seq };
        }
        const refreshed = resolveRunRow(actor.space, id);
        const { view } = buildRunSpecAndView(actor, refreshed, effective.role, questions);
        sendKernelOk(res, { fact, view });
      } catch (error) {
        if (error.code === 'WORKFLOW_MUTATION_CONFLICT') {
          sendKernelError(res, 409, error.code, '记录已更新或操作号已用于其他内容，请刷新后重试');
        } else if (error.message === 'MISSING_VERDICT') {
          sendKernelError(res, 404, 'STATE_NOT_ALLOWED', '未找到对应的作答或批改记录');
        } else if (['RUN_FROZEN', 'NOT_OPEN'].includes(error.message)) {
          sendKernelError(res, 409, 'STATE_NOT_ALLOWED', '当前练习不允许此操作');
        } else if (error.message === 'INVALID_OR_DENIED') return invalid();
        else throw error;
      }
      return true;
    }

    const annMatch = /^\/api\/v3\/annotations\/([^/]+)\/([^/]+)$/.exec(pathname);
    if ((req.method === 'GET' || req.method === 'POST') && annMatch) {
      const rawRunId = decodeURIComponent(annMatch[1]);
      const nodeId = decodeURIComponent(annMatch[2]);
      const auth = authorizeRun(res, actor, rawRunId, portalHeader);
      if (!auth) return true;
      const slotIdx = parseSlotIndex(nodeId);
      if (!JSON.parse(auth.runRow.state).slots[slotIdx]) {
        sendKernelError(res, 404, 'STATE_NOT_ALLOWED', '作答节点不存在');
        return true;
      }
      const isCorrectionOrTeacher = parsedUrl.searchParams.get('phase') === 'correction' || auth.isTeacher;
      const layer = isCorrectionOrTeacher ? 'red' : 'round';
      const cur = readJsonPage(auth.runRow.id, slotIdx, layer);
      const curObj = cur.data && typeof cur.data === 'object' ? cur.data : {};
      const annState = curObj.annotation ?? { revision: 0, draft: null, lastMutationId: null };

      if (req.method === 'GET') {
        const studentRound = isCorrectionOrTeacher ? readJsonPage(auth.runRow.id, slotIdx, 'round').data?.annotation?.draft : undefined;
        sendKernelOk(res, {
          revision: Number(annState.revision) || 0,
          draft: annState.draft ?? (isCorrectionOrTeacher ? studentRound ?? null : null),
          ...(studentRound ? { historical: studentRound } : {}),
        });
        return true;
      }

      const body = await readReqJson(req);
      if (body?.mutationId && body.mutationId === annState.lastMutationId) {
        sendKernelOk(res, { status: 'saved', newRevision: annState.revision, replayed: true });
        return true;
      }
      const expectedRev = Number(body?.expectedRevision ?? 0);
      if (expectedRev !== (Number(annState.revision) || 0)) {
        sendKernelOk(res, { status: 'revision_conflict', latestRevision: Number(annState.revision) || 0 });
        return true;
      }
      const nextRev = (Number(annState.revision) || 0) + 1;
      writeJsonPage(auth.runRow.id, slotIdx, layer, cur.rev + 1, {
        ...curObj,
        annotation: {
          revision: nextRev,
          draft: body?.draft ?? null,
          lastMutationId: body?.mutationId ?? null,
          authorRole: auth.isTeacher ? 'teacher' : 'student',
          updatedAt: new Date().toISOString(),
        },
      });
      sendKernelOk(res, { status: 'saved', newRevision: nextRev, replayed: false });
      return true;
    }

    const scratchMatch = /^\/api\/v3\/scratch-drafts\/([^/]+)\/([^/]+)$/.exec(pathname);
    if ((req.method === 'GET' || req.method === 'PUT') && scratchMatch) {
      const rawRunId = decodeURIComponent(scratchMatch[1]);
      const nodeId = decodeURIComponent(scratchMatch[2]);
      const auth = authorizeRun(res, actor, rawRunId, portalHeader);
      if (!auth) return true;
      const slotIdx = parseSlotIndex(nodeId);
      if (!JSON.parse(auth.runRow.state).slots[slotIdx]) {
        sendKernelError(res, 404, 'STATE_NOT_ALLOWED', '作答节点不存在');
        return true;
      }
      const isCorrection = parsedUrl.searchParams.get('phase') === 'correction';
      const layer = isCorrection ? 'book' : 'round';
      const cur = readJsonPage(auth.runRow.id, slotIdx, layer);
      const curObj = cur.data && typeof cur.data === 'object' ? cur.data : {};
      const scratchState = curObj.scratch ?? { revision: 0, document: null, lastMutationId: null };

      if (req.method === 'GET') {
        sendKernelOk(res, { revision: Number(scratchState.revision) || 0, document: scratchState.document ?? null });
        return true;
      }

      const st = safeJsonParse(auth.runRow.state, { phase: 'NOT_STARTED', slots: [] });
      if (!isCorrection && ['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase)) {
        sendKernelError(res, 409, 'STATE_NOT_ALLOWED', '已交卷，演算草稿已封存', false);
        return true;
      }
      const body = await readReqJson(req);
      if (body?.mutationId && body.mutationId === scratchState.lastMutationId) {
        sendKernelOk(res, { status: 'saved', newRevision: scratchState.revision });
        return true;
      }
      const expectedRev = Number(body?.expectedRevision ?? 0);
      if (expectedRev !== (Number(scratchState.revision) || 0)) {
        res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, value: { status: 'revision_conflict', latestRevision: Number(scratchState.revision) || 0 } }));
        return true;
      }
      const nextRev = (Number(scratchState.revision) || 0) + 1;
      writeJsonPage(auth.runRow.id, slotIdx, layer, cur.rev + 1, {
        ...curObj,
        scratch: {
          revision: nextRev,
          document: body?.document ?? null,
          lastMutationId: body?.mutationId ?? null,
          updatedAt: new Date().toISOString(),
        },
      });
      sendKernelOk(res, { status: 'saved', newRevision: nextRev });
      return true;
    }

    const chatMatch = /^\/api\/v3\/cognitive\/chats\/([^/]+)$/.exec(pathname);
    if ((req.method === 'GET' || req.method === 'POST') && chatMatch) {
      const transcriptId = decodeURIComponent(chatMatch[1]);
      const recId = `chat_${transcriptId}`;
      if (req.method === 'GET') {
        const row = get(
          "SELECT body_json, created_at FROM cognitive_records_v22 WHERE space_id=? AND principal_id=? AND record_id=? AND category='student_companion'",
          actor.space,
          actor.id,
          recId,
        );
        if (!row) {
          sendKernelError(res, 404, 'NOT_FOUND', '对话不存在', false);
          return true;
        }
        sendKernelOk(res, {
          transcriptId,
          content: safeJsonParse(row.body_json, {})?.content ?? null,
          createdAt: resolveIsoTimestamp(row.created_at),
        });
        return true;
      }
      const body = await readReqJson(req);
      const now = new Date().toISOString();
      run(
        `INSERT OR REPLACE INTO cognitive_records_v22(record_id, space_id, principal_id, category, run_id, author_role, body_json, created_at)
         VALUES(?,?,?,'student_companion',NULL,?,?,?)`,
        recId,
        actor.space,
        actor.id,
        actor.role,
        JSON.stringify({ transcriptId, content: body?.content ?? null }),
        now,
      );
      sendKernelOk(res, { transcriptId, learnerOpaqueId: actor.id });
      return true;
    }

    return false;
  }

  return {
    handleRestRoute,
    resolveRunRow,
    extractRunQuestions,
    readLedgerMeta,
    buildRunSpecAndView,
    ensureRunStarted,
    toContractUuid,
  };
}
