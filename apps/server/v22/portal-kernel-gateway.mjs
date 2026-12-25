import { studentAnswerFromScalar } from '@tutor/contract';
import { randomUUID } from 'node:crypto';
import { transaction } from '../../../packages/ownclass-l1/assets.mjs';
import { assertDeliveryEntries, evaluateDeterministicSlot } from '../../../packages/ownclass-l2/kernel.mjs';
import { resolveIsoTimestamp, safeJsonParse } from './portal-readonly-util.mjs';
import { createKernelProjectionEngine, parseSlotIndex, renderMinimalInkPng, sha256Hex } from './portal-kernel-projection.mjs';

export function createKernelGateway({ db, stores, core, projections, uuidMapper }) {
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const kp = createKernelProjectionEngine({ db, stores, core, projections, uuidMapper });
  const {
    readJsonPage,
    writeJsonPage,
    checkErasureTombstone,
    resolveRunRow,
    extractRunQuestions,
    readLedgerMeta,
    buildRunSpecAndView,
    applyTeacherSlotVerdict,
    revokeTeacherSlotVerdict,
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

  function ensureRunStarted(runRow, questions) {
    const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED', slots: [] });
    if (st.phase === 'NOT_STARTED') {
      if (!questions) extractRunQuestions(runRow);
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
      const activeRow = !auth.isTeacher ? ensureRunStarted(auth.runRow, questions) : auth.runRow;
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
      const rawRunId = decodeURIComponent(draftMatch[1]);
      const nodeId = decodeURIComponent(draftMatch[2]);
      const auth = authorizeRun(res, actor, rawRunId, portalHeader);
      if (!auth) return true;
      const activeRow = !auth.isTeacher ? ensureRunStarted(auth.runRow) : auth.runRow;
      const st = safeJsonParse(activeRow.state, { phase: 'NOT_STARTED', slots: [] });
      const slotIdx = parseSlotIndex(nodeId);
      if (slotIdx < 0 || !st.slots[slotIdx]) {
        sendKernelError(res, 404, 'VALIDATION_FAILED', '题目槽位不存在', false);
        return true;
      }
      const curPage = readJsonPage(activeRow.id, slotIdx, 'exam');
      const curObj = curPage.data && typeof curPage.data === 'object' ? curPage.data : {};
      const curDraftRev = Number.isInteger(curObj.draftRevision) ? curObj.draftRevision : 0;
      const curDraftVal = curObj.draftValue !== undefined ? curObj.draftValue : null;

      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, data: { revision: curDraftRev, value: curDraftVal } }));
        return true;
      }

      if (['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase)) {
        res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'DRAFT_LOCKED', message: '已交卷，草稿已锁定' }));
        return true;
      }
      const body = await readReqJson(req);
      const expectedRev = Number(body?.expectedRevision ?? 0);
      if (expectedRev !== curDraftRev && body?.clientMutationId !== curObj.lastDraftMutationId) {
        res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, data: { revision: curDraftRev, value: curDraftVal } }));
        return true;
      }
      const nextRev = body?.clientMutationId && body.clientMutationId === curObj.lastDraftMutationId ? curDraftRev : curDraftRev + 1;
      const nextVal = body?.value !== undefined ? body.value : null;
      transaction(db, () => {
        writeJsonPage(activeRow.id, slotIdx, 'exam', curPage.rev + 1, {
          ...curObj,
          draftRevision: nextRev,
          draftValue: nextVal,
          lastDraftMutationId: body?.clientMutationId ?? null,
          updatedAt: new Date().toISOString(),
        });
        if (!st.slots[slotIdx].submitted && activeRow.student === actor.id) {
          try {
            core.recordDraftProgress(
              { space: actor.space, id: activeRow.student, role: 'student' },
              activeRow.id,
              slotIdx,
              {
                answerText: typeof nextVal === 'string' ? nextVal : (nextVal !== null ? JSON.stringify(nextVal) : ''),
                ...(body?.studentFlag !== undefined ? { studentFlag: body.studentFlag } : {}),
                activeDeltaSec: 1,
              },
            );
          } catch {
            // Keep draft persistence resilient even after per-slot delivery
          }
        }
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, data: { revision: nextRev, value: nextVal } }));
      return true;
    }

    const cmdMatch = /^\/api\/kernel\/runs\/([^/]+)\/commands$/.exec(pathname);
    if (req.method === 'POST' && cmdMatch) {
      const rawRunId = decodeURIComponent(cmdMatch[1]);
      const auth = authorizeRun(res, actor, rawRunId, portalHeader);
      if (!auth) return true;
      const command = await readReqJson(req);
      const kind = command?.kind;

      if (kind === 'submit_delivery') {
        if (auth.isTeacher && auth.runRow.student !== actor.id) {
          sendKernelError(res, 403, 'UNAUTHORIZED', '教师视角不能代交学生作答', false);
          return true;
        }
        const st = safeJsonParse(auth.runRow.state, { phase: 'NOT_STARTED', slots: [] });
        // 自动开场会先落一条事实。已开场的请求沿用原封卷和收据检查顺序。
        const openingEntries = st.phase === 'NOT_STARTED' ? assertDeliveryEntries(command.entries, command.companionInk) : null;
        if (['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase)) {
          sendKernelError(res, 409, 'STATE_NOT_ALLOWED', '该练习已交卷封存', false);
          return true;
        }
        const slotIdx = parseSlotIndex(command.nodeId);
        const questions = extractRunQuestions(auth.runRow);
        if (slotIdx < 0 || slotIdx >= questions.length) {
          sendKernelError(res, 400, 'VALIDATION_FAILED', '无效的题目节点', false);
          return true;
        }
        const activeRow = ensureRunStarted(auth.runRow, questions);
        const opId = String(command.operationId || `op_${randomUUID()}`);
        const curPage = readJsonPage(activeRow.id, slotIdx, 'exam');
        const curObj = curPage.data && typeof curPage.data === 'object' ? curPage.data : {};
        const prevDeliveries = Array.isArray(curObj.deliveries) ? curObj.deliveries : [];
        const existingDel = prevDeliveries.find((d) => d.operationId === opId);
        if (existingDel) {
          const built = buildRunSpecAndView(actor, resolveRunRow(actor.space, activeRow.id), 'student', questions);
          sendKernelOk(res, { fact: existingDel, view: built.view });
          return true;
        }

        const entries = openingEntries ?? assertDeliveryEntries(command.entries, command.companionInk);
        const firstPayload = entries[0]?.payload ?? { kind: 'explicit_blank' };
        let answerForEval = null;
        if (firstPayload.kind === 'scalar') answerForEval = firstPayload.value;
        else if (firstPayload.kind === 'artifact_ref') answerForEval = `[ink:${firstPayload.ref.artifactId}]`;

        const deliveryFact = {
          envelopeVersion: 1,
          payloadVersion: 1,
          factId: `del_${activeRow.id}_${slotIdx}_${prevDeliveries.length + 1}`.replace(/[^A-Za-z0-9_.:-]/g, '_'),
          runSeq: prevDeliveries.length + 1,
          runId: activeRow.id,
          operationId: opId,
          payloadHash: `sha256:jcs-v1:${sha256Hex(JSON.stringify(entries))}`,
          actorOpaqueId: activeRow.student,
          actorKind: 'learner',
          recordedAt: new Date().toISOString(),
          kind: 'delivery',
          nodeId: command.nodeId,
          attemptId: `att_${command.nodeId}_1`,
          entries,
          ...(typeof command.clientElapsedMs === 'number' ? { clientElapsedMs: command.clientElapsedMs } : {}),
          isPostReveal: false,
        };

        transaction(db, () => {
          writeJsonPage(activeRow.id, slotIdx, 'exam', curPage.rev + 1, {
            ...curObj,
            deliveries: [...prevDeliveries, deliveryFact],
            ...(command.companionInk ? { companionInk: command.companionInk } : {}),
            submittedAt: deliveryFact.recordedAt,
          });
          core.write(
            { space: actor.space, id: activeRow.student, role: 'student' },
            activeRow.id,
            `sub:${opId}`,
            { type: 'attempt', i: slotIdx, answer: answerForEval ?? '' },
          );
          const qDesc = questions[slotIdx];
          if (qDesc.slotKind === 'auto' && qDesc.answers !== null) {
            const evalRes = evaluateDeterministicSlot(qDesc, studentAnswerFromScalar(qDesc.type, answerForEval) ?? undefined);
            if (evalRes.bp !== null) {
              const latestRun = resolveRunRow(actor.space, activeRow.id);
              const latestSt = safeJsonParse(latestRun.state, { slots: [] });
              core.write(
                { space: actor.space, id: 'system_auto_grader', role: 'teacher' },
                activeRow.id,
                `autograde:${opId}`,
                { type: 'grade', i: slotIdx, epoch: latestSt.slots[slotIdx]?.epoch ?? 0, bp: evalRes.bp },
              );
            }
          }
        });
        projections.drainFacets();
        const refreshedRow = resolveRunRow(actor.space, activeRow.id);
        const built = buildRunSpecAndView(actor, refreshedRow, 'student', questions);
        sendKernelOk(res, { fact: deliveryFact, view: built.view });
        return true;
      }

      if (kind === 'record_observation') {
        const questions = extractRunQuestions(auth.runRow);
        const activeRow = !auth.isTeacher ? ensureRunStarted(auth.runRow, questions) : auth.runRow;
        const st = safeJsonParse(activeRow.state, { phase: 'NOT_STARTED', slots: [] });
        if (st.phase === 'IN_PROGRESS' && (command.observationType === 'hint' || command.observationType === 'reveal')) {
          core.write(
            { space: actor.space, id: activeRow.student, role: 'student' },
            activeRow.id,
            `obs:${command.operationId || randomUUID()}`,
            { type: 'hint' },
          );
        }
        const fact = {
          factId: `obs_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
          kind: 'observation',
          observationType: command.observationType || 'hint',
          recordedAt: new Date().toISOString(),
        };
        const built = buildRunSpecAndView(actor, resolveRunRow(actor.space, activeRow.id), auth.isTeacher ? 'teacher' : 'student', questions);
        sendKernelOk(res, { fact, view: built.view });
        return true;
      }

      if (kind === 'record_verdict') {
        if (actor.role !== 'teacher' && actor.role !== 'personal') {
          sendKernelError(res, 403, 'UNAUTHORIZED', '仅教师可录入人工批改结论', false);
          return true;
        }
        const runRow = auth.runRow;
        const questions = extractRunQuestions(runRow);
        const asTeacher = { space: actor.space, id: actor.id, role: 'teacher' };

        if (command.action === 'assert') {
          const deliveryId = String(command.target?.deliveryId || '');
          let slotIdx = -1;
          for (let i = 0; i < questions.length; i += 1) {
            const p = readJsonPage(runRow.id, i, 'exam').data;
            if (Array.isArray(p?.deliveries) && p.deliveries.some((d) => d.factId === deliveryId)) {
              slotIdx = i;
              break;
            }
            if (`del_${runRow.id}_${i}_1`.replace(/[^A-Za-z0-9_.:-]/g, '_') === deliveryId) {
              slotIdx = i;
              break;
            }
          }
          if (slotIdx < 0) slotIdx = 0;
          const bp = command.outcome === 'correct' ? 10000 : command.outcome === 'partial' ? 5000 : 0;
          const rationale = typeof command.rationale === 'string' && command.rationale.trim() ? command.rationale.trim() : null;
          const opId = String(command.operationId || `mark_${randomUUID()}`);

          const receipt = applyTeacherSlotVerdict({ runRow, asTeacher, slotIdx, bp, rationale, opId, questions });
          const refreshed = resolveRunRow(actor.space, runRow.id);
          const built = buildRunSpecAndView(actor, refreshed, 'teacher', questions);
          sendKernelOk(res, { fact: receipt, view: built.view });
          return true;
        }

        if (command.action === 'revoke') {
          const revokedFactId = String(command.revokedFactId || '');
          let hitSlot = -1;
          for (let i = 0; i < questions.length; i += 1) {
            const p = readJsonPage(runRow.id, i, 'exam').data;
            if (p?.manualVerdict?.factId === revokedFactId) {
              hitSlot = i;
              break;
            }
          }
          if (hitSlot < 0) {
            sendKernelError(res, 404, 'STATE_NOT_ALLOWED', '未找到待撤回的批改记录', false);
            return true;
          }
          const receipt = revokeTeacherSlotVerdict({ runRow, hitSlot, questions });
          const refreshed = resolveRunRow(actor.space, runRow.id);
          const built = buildRunSpecAndView(actor, refreshed, 'teacher', questions);
          sendKernelOk(res, { fact: receipt, view: built.view });
          return true;
        }
      }

      if (kind === 'update_runtime_override') {
        if (actor.role !== 'teacher' && actor.role !== 'personal') {
          sendKernelError(res, 403, 'UNAUTHORIZED', '仅教师可调整发布控制', false);
          return true;
        }
        const questions = extractRunQuestions(auth.runRow);
        if (command.patch?.reviewReleased && auth.runRow.cohort_id) {
          core.publishCohort({ space: actor.space, id: actor.id, role: 'teacher' }, auth.runRow.cohort_id, String(command.operationId || randomUUID()));
        }
        projections.drainFacets();
        const built = buildRunSpecAndView(actor, resolveRunRow(actor.space, auth.runRow.id), 'teacher', questions);
        sendKernelOk(res, { fact: { factId: `ovr_${randomUUID().slice(0, 12)}` }, view: built.view });
        return true;
      }

      sendKernelError(res, 400, 'VALIDATION_FAILED', '不支持的内核命令', false);
      return true;
    }

    const annMatch = /^\/api\/v3\/annotations\/([^/]+)\/([^/]+)$/.exec(pathname);
    if ((req.method === 'GET' || req.method === 'POST') && annMatch) {
      const rawRunId = decodeURIComponent(annMatch[1]);
      const nodeId = decodeURIComponent(annMatch[2]);
      const auth = authorizeRun(res, actor, rawRunId, portalHeader);
      if (!auth) return true;
      const slotIdx = Math.max(0, parseSlotIndex(nodeId));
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
      const slotIdx = Math.max(0, parseSlotIndex(nodeId));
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
    applyTeacherSlotVerdict,
    ensureRunStarted,
    toContractUuid,
  };
}
