import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openStores } from '../../../packages/authority-store/v22/storage.mjs';
import { linkEdge, lock, save, transaction } from '../../../packages/ownclass-l1/assets.mjs';
import { DETERMINISTIC_GRADER_ID, DETERMINISTIC_RULE_VERSION, evaluateDeterministicSlot } from '../../../packages/ownclass-l2/kernel.mjs';
import { exportBackupAsZip, runHotBackup, verifyBackupIntegrity } from '../../../ops/hot-backup.mjs';
import { replay } from './replay.mjs';

const ok = (cond) => {
  if (!cond) throw new Error('denied');
};
const validId = (x) => typeof x === 'string' && /^[\w-]{1,96}$/.test(x);

function choiceTokenToIndex(val) {
  if (Number.isInteger(val) && val >= 0) return val;
  if (typeof val === 'string' && /^[A-Za-z]$/.test(val.trim())) {
    return val.trim().toUpperCase().charCodeAt(0) - 65;
  }
  return -1;
}

function evaluateSlotOrShorthand(qDesc, rawAns) {
  if (!qDesc || typeof qDesc !== 'object') {
    return evaluateDeterministicSlot(qDesc, rawAns);
  }
  if (typeof qDesc.type === 'string') {
    return evaluateDeterministicSlot(qDesc, rawAns);
  }
  if (typeof qDesc.kind === 'string' && Object.hasOwn(qDesc, 'answer')) {
    if (qDesc.kind === 'choice') {
      const expIdx = choiceTokenToIndex(qDesc.answer);
      const stuIdx = rawAns && typeof rawAns === 'object' && Number.isInteger(rawAns.index)
        ? rawAns.index
        : choiceTokenToIndex(rawAns);
      if (expIdx >= 0) {
        return evaluateDeterministicSlot(
          { type: 'choice', answers: { kind: 'choice', index: expIdx } },
          stuIdx >= 0 ? { kind: 'choice', index: stuIdx } : undefined,
        );
      }
    }
    if (qDesc.kind === 'multi' && Array.isArray(qDesc.answer)) {
      const expIdxs = qDesc.answer.map(choiceTokenToIndex).filter((n) => n >= 0);
      const rawArr = Array.isArray(rawAns) ? rawAns : Array.isArray(rawAns?.indexes) ? rawAns.indexes : [];
      const stuIdxs = rawArr.map(choiceTokenToIndex);
      return evaluateDeterministicSlot(
        { type: 'multi', answers: { kind: 'multi', indexes: expIdxs } },
        { kind: 'multi', indexes: stuIdxs },
      );
    }
    if (qDesc.kind === 'judge') {
      return evaluateDeterministicSlot(
        { type: 'judge', answers: { kind: 'judge', value: Boolean(qDesc.answer) } },
        rawAns && typeof rawAns === 'object' && rawAns.kind === 'judge'
          ? rawAns
          : { kind: 'judge', value: rawAns },
      );
    }
    if (qDesc.kind === 'numeric') {
      const tol = Number(qDesc.tolerance ?? 0);
      if (tol > 0) {
        const expNum = Number(qDesc.answer);
        const stuNum = Number(rawAns);
        if (Number.isFinite(expNum) && Number.isFinite(stuNum) && String(rawAns ?? '').trim() !== '') {
          const hit = Math.abs(stuNum - expNum) <= tol;
          return {
            bp: hit ? 10000 : 0,
            verdict: hit ? 'correct' : 'incorrect',
            diagnostics: [hit ? 'deterministic_match' : 'deterministic_mismatch'],
            graderId: DETERMINISTIC_GRADER_ID,
            ruleVersion: DETERMINISTIC_RULE_VERSION,
          };
        }
      }
      return evaluateDeterministicSlot(
        { type: 'solve', answers: { kind: 'final', answer: String(qDesc.answer) } },
        rawAns === undefined || rawAns === null
          ? undefined
          : { kind: 'final', finalAnswer: String(rawAns) },
      );
    }
  }
  return evaluateDeterministicSlot(qDesc, rawAns);
}

function resolveSlotQuestionDescriptor(restrictedObj, slotIdx) {
  if (!restrictedObj || typeof restrictedObj !== 'object') return null;
  if (Array.isArray(restrictedObj.questions) && restrictedObj.questions[slotIdx]) {
    return restrictedObj.questions[slotIdx];
  }
  if (Array.isArray(restrictedObj.items) && restrictedObj.items[slotIdx]) {
    return restrictedObj.items[slotIdx];
  }
  if (slotIdx === 0) return restrictedObj;
  return null;
}

function inspectRecoveredDir(drillRoot, allowLegacyReadOnly) {
  const s = openStores(drillRoot, { allowLegacyReadOnly });
  try {
    const ws = s.workspace;
    const hasTbl = (t) => Boolean(ws.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t));
    const cnt = (t, where = '') =>
      hasTbl(t) ? Number(ws.prepare(`SELECT COUNT(*) AS c FROM ${t}${where ? ` WHERE ${where}` : ''}`).get()?.c ?? 0) : 0;
    const poolDir = join(drillRoot, 'artifacts_principal');
    const privatePoolPrincipals = existsSync(poolDir)
      ? readdirSync(poolDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()
      : [];
    const privatePoolFiles = [];
    for (const pid of privatePoolPrincipals) {
      const pSub = join(poolDir, pid);
      for (const f of readdirSync(pSub, { withFileTypes: true })) {
        if (f.isFile()) privatePoolFiles.push(`${pid}/${f.name}`);
      }
    }
    const spaceIds = hasTbl('spaces') ? ws.prepare('SELECT id FROM spaces ORDER BY id').all().map((r) => r.id) : [];
    const runIds = hasTbl('oc_runs') ? ws.prepare('SELECT id FROM oc_runs ORDER BY id').all().map((r) => r.id) : [];
    const slotRuns = hasTbl('oc_slots') ? ws.prepare('SELECT DISTINCT run_id FROM oc_slots ORDER BY run_id').all().map((r) => r.run_id) : [];
    const entityIds = hasTbl('entities')
      ? ws.prepare('SELECT space_id, id FROM entities ORDER BY space_id, id').all().map((r) => `${r.space_id}:${r.id}`)
      : [];
    const gapPrincipals = hasTbl('mistake_gaps')
      ? ws.prepare('SELECT DISTINCT space_id, principal_id FROM mistake_gaps ORDER BY space_id, principal_id').all().map((r) => `${r.space_id}:${r.principal_id}`)
      : [];
    const readyFacets = hasTbl('entity_facets')
      ? ws
          .prepare("SELECT space_id, principal_id, target_key, status, facet_json FROM entity_facets ORDER BY space_id, principal_id, target_key")
          .all()
      : [];
    return {
      erasureCount: s.store.listAllErasures().length,
      gateOpen: s.gateOpen(),
      foreignKeyViolations: ws.prepare('PRAGMA foreign_key_check').all().length,
      spaceIds,
      runIds,
      slotRuns,
      entityIds,
      gapPrincipals,
      readyFacets,
      nonNullEventPayloads: cnt('causal_events', 'payload IS NOT NULL'),
      calibrationsCount: cnt('learner_calibrations'),
      privateFilesCount: cnt('private_files'),
      stagingProposalsCount: cnt('staging_proposals_v22'),
      privatePoolPrincipals,
      privatePoolFiles: privatePoolFiles.sort(),
    };
  } finally {
    s.close();
  }
}

export function createTeacherAdminRoutes({ dir, db, stores, core, projections, restoreWithAuthority }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS errata_staged_regrades_v22(
      run_id TEXT NOT NULL,
      slot INTEGER NOT NULL,
      epoch INTEGER NOT NULL,
      staged_bp INTEGER NOT NULL CHECK(staged_bp >= 0 AND staged_bp <= 10000),
      PRIMARY KEY(run_id, slot)
    ) STRICT;
  `);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  return async function handleTeacherAdminPost(req, res, actor, body, only) {
    const asStudent = actor.role === 'personal' ? { ...actor, role: 'student' } : actor;
    const asTeacher = actor.role === 'personal' ? { ...actor, role: 'teacher' } : actor;

    if (req.url === '/session/current') {
      only();
      const isAdmin = Boolean(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id));
      res.end(
        JSON.stringify({
          authenticated: true,
          actor: { id: actor.id, space: actor.space, role: actor.role, isAdmin },
          legacyReadOnly: Boolean(stores.legacyReadOnly),
        }),
      );
      return true;
    }

    if (req.url === '/teacher/author') {
      ok(actor.role === 'teacher' || actor.role === 'personal');
      only('concepts', 'entities', 'edges', 'locks', 'cohorts', 'runs');
      const out = transaction(db, () => {
        const createdRuns = [];
        for (const c of body.concepts ?? []) {
          ok(validId(c.id));
          save(db, actor.space, c.id, {
            type: 'lecture',
            title: String(c.title ?? c.id),
            stemMd: String(c.stemMd ?? c.title ?? c.id),
            ...(c.teacherNotes ? { teacherNotes: String(c.teacherNotes) } : {}),
          });
        }
        for (const ent of body.entities ?? []) {
          ok(validId(ent.id) && ent.descriptor && typeof ent.descriptor === 'object');
          save(db, actor.space, ent.id, ent.descriptor);
        }
        for (const edge of body.edges ?? []) {
          ok(validId(edge.src) && validId(edge.dst));
          linkEdge(db, actor.space, edge.src, edge.dst, edge.kind ?? 'Assesses');
        }
        for (const lk of body.locks ?? []) {
          ok(validId(lk.entityId) && validId(lk.lockId) && Array.isArray(lk.weights));
          lock(db, lk.sourceSpace ?? actor.space, lk.entityId, actor.space, lk.lockId, lk.weights, stores);
        }
        for (const coh of body.cohorts ?? []) {
          ok(validId(coh.cohortId) && validId(coh.lockId) && validId(coh.entityId));
          core.createCohort(asTeacher, coh.cohortId, coh.lockId, coh.entityId, coh.policy ?? {}, coh.deadlineMs ?? null);
        }
        for (const rn of body.runs ?? []) {
          ok(validId(rn.runId) && validId(rn.studentId) && validId(rn.lockId) && validId(rn.entityId) && Array.isArray(rn.kinds));
          core.create(asTeacher, rn.runId, rn.studentId, rn.lockId, rn.entityId, rn.kinds, {
            cohortId: rn.cohortId ?? null,
            deadlineOverrideMs: rn.deadlineOverrideMs ?? null,
          });
          if (rn.rollupPolicy) {
            run(
              'INSERT OR REPLACE INTO run_lineage(run_id,space_id,principal_id,parent_entity_id,source_run_id,attempt_ordinal,rollup_policy) VALUES(?,?,?,?,?,?,?)',
              rn.runId,
              actor.space,
              rn.studentId,
              rn.entityId,
              rn.sourceRunId ?? null,
              rn.attemptOrdinal ?? 1,
              rn.rollupPolicy,
            );
          }
          createdRuns.push(rn.runId);
        }
        return { ok: true, createdRuns };
      });
      res.end(JSON.stringify(out));
      return true;
    }

    if (req.url === '/exam/submit') {
      ok(['student', 'personal'].includes(actor.role));
      only('run', 'nonce', 'answers', 'seal');
      ok(validId(body.run) && typeof body.nonce === 'string' && body.nonce.length > 0 && Array.isArray(body.answers));
      const out = transaction(db, () => {
        const runRow = get(
          'SELECT r.*, l.restricted FROM oc_runs r JOIN snapshot_locks l ON r.lock=l.lock_id AND r.space=l.space_id WHERE r.id=? AND r.space=? AND r.student=?',
          body.run,
          actor.space,
          actor.id,
        );
        ok(runRow);
        const curState = JSON.parse(runRow.state);
        if (curState.phase === 'NOT_STARTED') {
          core.write(asStudent, body.run, `${body.nonce}:begin`, { type: 'begin' });
        }
        const restrictedObj = JSON.parse(runRow.restricted);
        const autoGraded = [];
        for (const item of body.answers) {
          ok(item && typeof item === 'object' && Number.isInteger(item.slot) && item.slot >= 0);
          const ansVal = Object.hasOwn(item, 'answer') ? item.answer : item.response;
          ok(ansVal !== undefined);
          core.write(asStudent, body.run, `${body.nonce}:att:${item.slot}`, {
            type: 'attempt',
            i: item.slot,
            answer: ansVal,
          });
        }
        if (body.seal !== false) {
          core.write(asStudent, body.run, `${body.nonce}:seal`, { type: 'seal' });
        }
        const afterSealState = JSON.parse(get('SELECT state FROM oc_runs WHERE id=?', body.run).state);
        const sysTeacher = { space: actor.space, id: `auto_grader_${actor.space}`, role: 'teacher' };
        for (const item of body.answers) {
          const slotState = afterSealState.slots[item.slot];
          if (!slotState || slotState.kind !== 'auto' || slotState.bp !== null) continue;
          const ansVal = Object.hasOwn(item, 'answer') ? item.answer : item.response;
          const qDesc = resolveSlotQuestionDescriptor(restrictedObj, item.slot);
          const evalRes = evaluateSlotOrShorthand(qDesc, ansVal);
          if (evalRes.bp !== null) {
            core.write(sysTeacher, body.run, `${body.nonce}:autograde:${item.slot}:e${slotState.epoch}`, {
              type: 'grade',
              i: item.slot,
              epoch: slotState.epoch,
              bp: evalRes.bp,
            });
            autoGraded.push({ slot: item.slot, bp: evalRes.bp, verdict: evalRes.verdict });
          }
        }
        const view = projections.assembleInteractionView(asStudent, body.run);
        return {
          runId: body.run,
          autoGraded: view.effectiveReleased ? autoGraded : autoGraded.map(({ slot }) => ({ slot })),
          view,
        };
      });
      res.end(JSON.stringify(out));
      return true;
    }

    if (req.url === '/teacher/reopen-expired') {
      ok(actor.role === 'teacher' || actor.role === 'personal');
      only('run', 'nonce', 'newDeadlineMs');
      ok(validId(body.run) && typeof body.nonce === 'string' && body.nonce.length > 0);
      const out = transaction(db, () => {
        if (body.newDeadlineMs !== undefined && body.newDeadlineMs !== null) {
          ok(Number.isInteger(body.newDeadlineMs) && body.newDeadlineMs > 0);
          run('UPDATE oc_runs SET deadline_override_ms=? WHERE id=? AND space=?', body.newDeadlineMs, body.run, actor.space);
        }
        const ack = core.write(asTeacher, body.run, body.nonce, { type: 'extend' });
        return { ok: true, runId: body.run, phase: ack.phase, seq: ack.seq };
      });
      res.end(JSON.stringify(out));
      return true;
    }

    if (req.url === '/teacher/grade-and-release') {
      ok(actor.role === 'teacher' || actor.role === 'personal');
      only('run', 'nonce', 'grades', 'release');
      ok(validId(body.run) && typeof body.nonce === 'string' && body.nonce.length > 0);
      const out = transaction(db, () => {
        const stBefore = core.inspect(asTeacher, body.run);
        const explicitSlots = new Set((body.grades ?? []).map((g) => g?.slot));
        const stagedRows = all('SELECT slot, epoch, staged_bp FROM errata_staged_regrades_v22 WHERE run_id=? ORDER BY slot', body.run);
        const mergedGrades = [
          ...stagedRows
            .filter((sr) => !explicitSlots.has(sr.slot))
            .map((sr) => ({ slot: sr.slot, epoch: sr.epoch, bp: sr.staged_bp })),
          ...(body.grades ?? []),
        ];
        for (const g of mergedGrades) {
          ok(g && typeof g === 'object' && Number.isInteger(g.slot) && Number.isInteger(g.bp));
          const slotObj = stBefore.slots[g.slot];
          ok(slotObj);
          const ep = Number.isInteger(g.epoch) ? g.epoch : slotObj.epoch;
          const cmdType = g.confirm === true || (slotObj.kind === 'manual' && slotObj.bp !== null) ? 'confirm' : 'grade';
          core.write(asTeacher, body.run, `${body.nonce}:g:${g.slot}:e${ep}`, {
            type: cmdType,
            i: g.slot,
            epoch: ep,
            bp: g.bp,
          });
          run('DELETE FROM errata_staged_regrades_v22 WHERE run_id=? AND slot=?', body.run, g.slot);
        }
        let ack = null;
        if (body.release !== false) {
          ack = core.write(asTeacher, body.run, `${body.nonce}:pub`, { type: 'publish' });
        }
        const stAfter = core.inspect(asTeacher, body.run);
        return { ok: true, runId: body.run, phase: ack?.phase ?? stAfter.phase };
      });
      res.end(JSON.stringify(out));
      return true;
    }

    if (req.url === '/teacher/ai-rubric') {
      ok(actor.role === 'teacher');
      only('run', 'slot', 'proposalText', 'suggestedBp');
      ok(validId(body.run) && Number.isInteger(body.slot) && typeof body.proposalText === 'string');
      if (body.suggestedBp !== undefined && body.suggestedBp !== null) {
        ok(Number.isInteger(body.suggestedBp) && body.suggestedBp >= 0 && body.suggestedBp <= 10000);
      }
      const context = core.view(actor, body.run);
      const runRow = get('SELECT student FROM oc_runs WHERE id=? AND space=?', body.run, actor.space);
      ok(runRow);
      const propKey = randomBytes(32).toString('hex');
      const suggestionPayload = JSON.stringify({
        kind: 'teacher_rubric_proposal',
        slot: body.slot,
        suggestedBp: body.suggestedBp ?? null,
        proposalText: body.proposalText,
      });
      transaction(db, () => {
        run('INSERT INTO staging_proposals_v22 VALUES(?,?,?,?,?)', propKey, actor.id, actor.space, body.run, suggestionPayload);
        run(
          'INSERT INTO cognitive_records_v22 VALUES(?,?,?,?,?,?,?,?)',
          `rubric_${propKey.slice(0, 16)}`,
          actor.space,
          runRow.student,
          'teacher_rubric_proposal',
          body.run,
          'teacher',
          suggestionPayload,
          new Date().toISOString(),
        );
      });
      res.end(JSON.stringify({ proposalKey: propKey, isolatedInStaging: true, context }));
      return true;
    }

    if (req.url === '/teacher/errata') {
      ok(actor.role === 'teacher');
      only('entityId', 'descriptor', 'newDescriptor', 'runs', 'affectedRuns', 'slot', 'nonce', 'newAutoBp', 'autoRepublish');
      const targetRuns = body.runs ?? body.affectedRuns;
      const nextDescriptor = body.descriptor ?? body.newDescriptor;
      ok(validId(body.entityId) && Array.isArray(targetRuns) && Number.isInteger(body.slot) && typeof body.nonce === 'string');
      if (body.newAutoBp !== undefined && body.newAutoBp !== null) {
        ok(Number.isInteger(body.newAutoBp) && body.newAutoBp >= 0 && body.newAutoBp <= 10000);
      }
      const startedNs = process.hrtime.bigint();
      const results = transaction(db, () => {
        if (nextDescriptor && typeof nextDescriptor === 'object') {
          save(db, actor.space, body.entityId, nextDescriptor);
        }
        const perRun = [];
        for (const runId of targetRuns) {
          ok(validId(runId));
          const ack = core.write(actor, runId, `${body.nonce}:errata:${runId}`, {
            type: 'errata',
            i: body.slot,
          });
          const st = core.inspect(actor, runId);
          const ep = st.slots[body.slot]?.epoch ?? 1;
          if (typeof body.newAutoBp === 'number') {
            if (body.autoRepublish === true) {
              core.write(actor, runId, `${body.nonce}:regrade:${runId}:e${ep}`, {
                type: 'grade',
                i: body.slot,
                epoch: ep,
                bp: body.newAutoBp,
              });
              run('DELETE FROM errata_staged_regrades_v22 WHERE run_id=? AND slot=?', runId, body.slot);
            } else {
              run(
                'INSERT OR REPLACE INTO errata_staged_regrades_v22(run_id, slot, epoch, staged_bp) VALUES(?,?,?,?)',
                runId,
                body.slot,
                ep,
                body.newAutoBp,
              );
            }
          }
          const finalPhase = core.inspect(actor, runId).phase;
          perRun.push({ runId, phaseAfterErrata: finalPhase, immediateAckPhase: ack.phase });
        }
        return perRun;
      });
      const elapsedMs = Number(process.hrtime.bigint() - startedNs) / 1e6;
      res.end(JSON.stringify({ ok: true, results, elapsedMs }));
      return true;
    }

    if (req.url === '/admin/hot-backup-zip') {
      only('note');
      ok(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id));
      const projectRoot = join(dir, '_ops_runtime');
      mkdirSync(join(projectRoot, 'ops-data'), { recursive: true });
      const secretPath = join(dir, 'secret.key');
      if (!existsSync(secretPath)) {
        writeFileSync(secretPath, randomBytes(32).toString('hex'), { mode: 0o600 });
      }
      const cfg = { dataDir: dir, autoBackup: { keepCount: 14 } };
      const manifest = await runHotBackup(projectRoot, cfg, {
        trigger: 'manual',
        note: String(body.note ?? 'admin-http-hot-backup'),
      });
      const integrity = verifyBackupIntegrity(projectRoot, manifest.backupId);
      ok(integrity.ok);
      const zipBuffer = await exportBackupAsZip(projectRoot, manifest.backupId);
      const zipSha256 = createHash('sha256').update(zipBuffer).digest('hex');
      res.end(
        JSON.stringify({
          backupId: manifest.backupId,
          format: manifest.format,
          sqliteSnapshotMethod: manifest.sqliteSnapshotMethod,
          hmacSha256: manifest.hmacSha256,
          fileCount: manifest.fileCount,
          zipBytes: zipBuffer.length,
          zipSha256,
        }),
      );
      return true;
    }

    if (req.url === '/admin/erase') {
      only('namespaceId', 'eraseOpId', 'scope', 'participants', 'aliasBind');
      ok(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id));
      ok(typeof body.namespaceId === 'string' && typeof body.eraseOpId === 'string' && body.scope && typeof body.scope === 'object');
      if (body.aliasBind && typeof body.aliasBind === 'object') {
        stores.store.bindAlias(body.aliasBind.ns, body.aliasBind.oldId, body.aliasBind.currentId);
      }
      const erasureSeq = Number(
        stores.store.append({
          namespaceId: body.namespaceId,
          eraseOpId: body.eraseOpId,
          scope: body.scope,
          participants: Array.isArray(body.participants) ? body.participants : [],
        }),
      );
      replay(stores);
      projections.drainFacets();
      res.end(
        JSON.stringify({
          ok: true,
          erasureSeq,
          totalErasures: stores.store.listAllErasures().length,
        }),
      );
      return true;
    }

    if (req.url === '/admin/restore-ops-backup') {
      only('backupId');
      ok(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id));
      ok(typeof body.backupId === 'string' && /^backup-[\w-]+$/.test(body.backupId));
      const projectRoot = join(dir, '_ops_runtime');
      const integrity = verifyBackupIntegrity(projectRoot, body.backupId);
      ok(integrity.ok);
      const bkpFolder = join(projectRoot, 'ops-data', 'backups', body.backupId);
      const drillRoot = join(dirname(dir), `.v22-ops-restore-${randomUUID().slice(0, 8)}`);
      mkdirSync(drillRoot, { recursive: true });
      try {
        const wsBackupBytes = readFileSync(join(bkpFolder, 'workspace' + '.db'));
        writeFileSync(join(drillRoot, 'workspace' + '.db'), wsBackupBytes);
        const authLiveOut = join(drillRoot, 'authority.snapshot.bin');
        stores.authority.exec(`VACUUM INTO '${authLiveOut.replaceAll("'", "''")}'`);
        writeFileSync(join(drillRoot, 'authority.db'), readFileSync(authLiveOut));
        rmSync(authLiveOut, { force: true });
        for (const pool of ['media_public', 'artifacts_principal']) {
          const srcPool = join(bkpFolder, pool);
          if (existsSync(srcPool)) cpSync(srcPool, join(drillRoot, pool), { recursive: true });
        }
        restoreWithAuthority(drillRoot, { allowLegacyReadOnly: stores.legacyReadOnly });
        const audit = inspectRecoveredDir(drillRoot, stores.legacyReadOnly);
        res.end(JSON.stringify({ restored: true, backupId: body.backupId, audit }));
      } finally {
        rmSync(drillRoot, { recursive: true, force: true });
      }
      return true;
    }

    return false;
  };
}
