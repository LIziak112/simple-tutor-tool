import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { linkEdge, lock, save, transaction } from '../../../packages/ownclass-l1/assets.mjs';
import { append, buildSkeleton } from '../../../packages/ownclass-l2/kernel.mjs';
import { evaluateSlotRollupPolicy, SUPPORTED_ROLLUP_POLICIES } from '../../../packages/ownclass-l3/rollup.mjs';
import { renderInkBenchHtml } from './ink-bench-page.mjs';

const ok = (cond) => {
  if (!cond) throw new Error('denied');
};
const validId = (x) => typeof x === 'string' && /^[\w-]{1,96}$/.test(x);

export function ensurePortalV22Schema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS spaces_v22(
      space_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('personal','class','shared_library')),
      owner_principal_id TEXT REFERENCES principals(id),
      title TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS admin_principals(
      principal_id TEXT PRIMARY KEY REFERENCES principals(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS run_lineage(
      run_id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      parent_entity_id TEXT NOT NULL,
      source_run_id TEXT,
      attempt_ordinal INTEGER NOT NULL CHECK(attempt_ordinal >= 1),
      rollup_policy TEXT NOT NULL DEFAULT 'latest_attempt'
    ) STRICT;
    CREATE TABLE IF NOT EXISTS slot_self_reviews(
      review_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_seq INTEGER NOT NULL REFERENCES causal_events(seq),
      run_id TEXT NOT NULL,
      slot INTEGER NOT NULL,
      attempt_seq INTEGER NOT NULL REFERENCES causal_events(seq),
      bp INTEGER NOT NULL CHECK(bp >= 0 AND bp <= 10000)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS slot_reflections(
      reflection_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_seq INTEGER NOT NULL REFERENCES causal_events(seq),
      run_id TEXT NOT NULL,
      slot INTEGER NOT NULL,
      stuck_at TEXT NOT NULL,
      error_cause TEXT NOT NULL,
      note_text TEXT NOT NULL
    ) STRICT;
  `);
}

export function mountPortalV22Routes({
  dir,
  db,
  stores,
  core,
  projections,
  sessions,
  hash,
  verify,
  restoreWithAuthority,
}) {
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const benchState = { formal: [], memo: [], correction: [], scratch: [] };
  const backupSecret = randomBytes(32).toString('hex');

  async function provisionPersonal(id, password) {
    ok(validId(id) && typeof password === 'string' && password.length >= 6);
    const spaceId = `personal_${id}`;
    const digest = await hash(password);
    transaction(db, () => {
      run('INSERT OR IGNORE INTO principals VALUES(?,?)', id, digest);
      run('INSERT OR REPLACE INTO spaces_v22 VALUES(?,?,?,?)', spaceId, 'personal', id, `${id} 的个人书房`);
      run('INSERT OR REPLACE INTO memberships VALUES(?,?,?,?)', id, spaceId, 'personal', digest);
      run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `global:${id}`, id, null, 'global_password', digest);
    });
    return { id, space: spaceId };
  }

  function grantAdmin(id) {
    ok(validId(id) && get('SELECT 1 FROM principals WHERE id=?', id));
    run('INSERT OR IGNORE INTO admin_principals VALUES(?)', id);
  }

  function handleGet(req, res) {
    if (req.url === '/v22/ink-bench') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(renderInkBenchHtml());
      return true;
    }
    if (req.url === '/v22/bench-state') {
      res.end(JSON.stringify(benchState));
      return true;
    }
    if (req.url === '/v22/cookie-echo') {
      res.end(JSON.stringify({ cookieHeader: req.headers.cookie ?? '' }));
      return true;
    }
    return false;
  }

  async function handleUnauthenticatedPost(req, res, body, only, transportInfo) {
    if (req.url === '/v22/bench-state') {
      for (const k of ['formal', 'memo', 'correction', 'scratch']) {
        if (Array.isArray(body[k])) benchState[k] = body[k];
      }
      res.end(JSON.stringify({ ok: true }));
      return true;
    }
    if (req.url === '/personal/session') {
      only('id', 'password');
      ok(validId(body.id) && typeof body.password === 'string');
      const spaceId = `personal_${body.id}`;
      const member = get(
        `SELECT p.password, m.role, s.kind
         FROM principals p
         JOIN memberships m ON m.id = p.id
         JOIN spaces_v22 s ON s.space_id = m.space
         WHERE p.id = ? AND m.space = ? AND s.kind = 'personal'`,
        body.id,
        spaceId,
      );
      ok(member && (await verify(body.password, member.password)));
      const sid = randomBytes(32).toString('hex');
      sessions.set(sid, {
        actor: { id: body.id, space: spaceId, role: 'personal' },
        tls: transportInfo.tls,
        until: Date.now() + 3600000,
      });
      res.setHeader('Set-Cookie', `${transportInfo.name}=${sid}${transportInfo.attrs}; Max-Age=3600`);
      res.end(JSON.stringify({ id: body.id, space: spaceId, role: 'personal', singleSession: true }));
      return true;
    }
    return false;
  }

  async function handleAuthenticatedPost(req, res, actor, body, only) {
    const asStudent = actor.role === 'personal' ? { ...actor, role: 'student' } : actor;
    const asTeacher = actor.role === 'personal' ? { ...actor, role: 'teacher' } : actor;

    if (req.url === '/personal/self-study') {
      ok(actor.role === 'personal');
      only('action', 'payload');
      const p = body.payload ?? {};
      if (body.action === 'author_and_start') {
        const runId = p.runId ?? `prun_${randomUUID().slice(0, 8)}`;
        for (const cId of p.concepts ?? []) {
          save(db, actor.space, cId, { type: 'lecture', title: cId, stemMd: cId });
        }
        save(db, actor.space, p.entityId, p.question);
        for (const cId of p.concepts ?? []) {
          linkEdge(db, actor.space, p.entityId, cId, 'Assesses');
        }
        lock(db, actor.space, p.entityId, actor.space, runId, p.weights ?? [10000], stores);
        core.create(asTeacher, runId, actor.id, runId, p.entityId, p.kinds ?? ['auto']);
        core.write(asStudent, runId, `begin:${runId}`, { type: 'begin' });
        res.end(JSON.stringify({ runId, view: projections.assembleInteractionView(asStudent, runId) }));
        return true;
      }
      if (body.action === 'submit_and_release') {
        core.write(asStudent, p.runId, p.nonce ?? randomUUID(), { type: 'attempt', i: p.slot ?? 0, answer: p.answer });
        core.write(asStudent, p.runId, `seal:${p.runId}`, { type: 'seal' });
        if (typeof p.bp === 'number') {
          core.write(asTeacher, p.runId, `grade:${p.runId}`, { type: 'grade', i: p.slot ?? 0, epoch: 0, bp: p.bp });
        }
        core.write(asTeacher, p.runId, `pub:${p.runId}`, { type: 'publish' });
        res.end(
          JSON.stringify({
            view: projections.assembleInteractionView(asStudent, p.runId),
            gaps: projections.readMistakeGaps(asStudent, { includeCleared: true }),
          }),
        );
        return true;
      }
      throw new Error('denied');
    }

    if (req.url === '/exam/self-review') {
      only('run', 'slot', 'bp');
      ok(['student', 'personal'].includes(actor.role));
      ok(Number.isInteger(body.slot) && Number.isInteger(body.bp) && body.bp >= 0 && body.bp <= 10000);
      const out = transaction(db, () => {
        const r = get('SELECT * FROM oc_runs WHERE id=? AND space=? AND student=?', body.run, actor.space, actor.id);
        ok(r);
        const st = JSON.parse(r.state);
        ok(['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase) && st.slots[body.slot]);
        const latestAtt = get(
          'SELECT seq FROM oc_marks WHERE run=? AND slot=? AND attempt IS NULL ORDER BY seq DESC LIMIT 1',
          body.run,
          body.slot,
        );
        ok(latestAtt);
        const skel = buildSkeleton({
          kind: 'EvaluateSelf',
          spaceId: actor.space,
          slot: body.slot,
          errataEpoch: st.slots[body.slot].epoch,
          graderId: 'ownclass.student-self-review',
          ruleVersion: 'v2.2.0',
          parentSeqs: [latestAtt.seq],
          envelope: { authority: 'student', exposure: st.exposure ?? 2, ai: st.ai ?? 0, container: 'assignment' },
        });
        const evSeq = append(db, {
          eventId: `self:${randomUUID()}`,
          lockId: r.lock,
          spaceId: actor.space,
          actorRole: 'student',
          errataEpoch: st.slots[body.slot].epoch,
          graderId: skel.graderId,
          ruleVersion: skel.ruleVersion,
          conceptIds: [],
          occurred: Date.now(),
          bp: body.bp,
          skeleton: skel,
          payload: JSON.stringify({ selfReviewBp: body.bp, slot: body.slot }),
        });
        run('INSERT INTO event_links VALUES(?,?,?)', evSeq, body.run, actor.id);
        run('INSERT INTO slot_self_reviews(event_seq,run_id,slot,attempt_seq,bp) VALUES(?,?,?,?,?)', evSeq, body.run, body.slot, latestAtt.seq, body.bp);
        return { eventSeq: evSeq, attemptSeq: latestAtt.seq, scoreSelf: body.bp, scoreAuto: st.slots[body.slot].kind === 'manual' ? null : st.slots[body.slot].bp };
      });
      res.end(JSON.stringify(out));
      return true;
    }

    if (req.url === '/exam/reflect') {
      only('run', 'slot', 'stuckAt', 'errorCause', 'noteText', 'redPenInk');
      ok(['student', 'personal'].includes(actor.role));
      ok(typeof body.stuckAt === 'string' && typeof body.errorCause === 'string' && typeof body.noteText === 'string');
      const out = transaction(db, () => {
        const r = get('SELECT * FROM oc_runs WHERE id=? AND space=? AND student=?', body.run, actor.space, actor.id);
        ok(r && ['SUBMITTED_FROZEN', 'RELEASED'].includes(JSON.parse(r.state).phase));
        if (typeof body.redPenInk === 'string' && body.redPenInk.length > 0) {
          const curRed = core.page(asStudent, body.run, body.slot, 'red');
          core.write(asStudent, body.run, `red:${randomUUID()}`, {
            type: 'draft',
            i: body.slot,
            layer: 'red',
            rev: curRed.rev,
            text: body.redPenInk,
          });
        }
        const skel = buildSkeleton({
          kind: 'Synthesize',
          spaceId: actor.space,
          slot: body.slot,
          envelope: { authority: 'student', exposure: 2, ai: 0, container: 'reflection' },
        });
        const evSeq = append(db, {
          eventId: `syn:${randomUUID()}`,
          lockId: r.lock,
          spaceId: actor.space,
          actorRole: 'student',
          conceptIds: [],
          occurred: Date.now(),
          bp: null,
          skeleton: skel,
          payload: JSON.stringify({ stuckAt: body.stuckAt, errorCause: body.errorCause, noteText: body.noteText }),
        });
        run('INSERT INTO event_links VALUES(?,?,?)', evSeq, body.run, actor.id);
        run('INSERT INTO slot_reflections(event_seq,run_id,slot,stuck_at,error_cause,note_text) VALUES(?,?,?,?,?,?)', evSeq, body.run, body.slot, body.stuckAt, body.errorCause, body.noteText);
        return { eventSeq: evSeq, redLayer: core.page(asStudent, body.run, body.slot, 'red') };
      });
      res.end(JSON.stringify(out));
      return true;
    }

    if (req.url === '/exam/redo') {
      only('sourceRun', 'newRun', 'useLatestRevision');
      ok(['student', 'personal'].includes(actor.role) && validId(body.newRun));
      const out = transaction(db, () => {
        const src = get('SELECT * FROM oc_runs WHERE id=? AND space=? AND student=?', body.sourceRun, actor.space, actor.id);
        ok(src && JSON.parse(src.state).phase === 'RELEASED');
        const parentEntity = JSON.parse(src.target)[2];
        const srcState = JSON.parse(src.state);
        const kinds = srcState.slots.map((s) => s.kind);
        let lockId = src.lock;
        if (body.useLatestRevision) {
          const lockInfo = get('SELECT weights FROM snapshot_locks WHERE lock_id=? AND space_id=?', src.lock, actor.space);
          ok(lockInfo);
          lockId = `redo_lock_${body.newRun}`;
          // Re-lock against current parent Entity revision without merging historical attempts
          lock(db, actor.space, parentEntity, actor.space, lockId, JSON.parse(lockInfo.weights), stores);
        }
        const prevCount = get(
          'SELECT count(*) AS n FROM oc_runs WHERE space=? AND student=? AND target=?',
          actor.space,
          actor.id,
          src.target,
        ).n;
        core.create({ space: actor.space, id: 'system_redo', role: 'teacher' }, body.newRun, actor.id, lockId, parentEntity, kinds);
        run(
          'INSERT OR REPLACE INTO run_lineage(run_id,space_id,principal_id,parent_entity_id,source_run_id,attempt_ordinal,rollup_policy) VALUES(?,?,?,?,?,?,?)',
          body.newRun,
          actor.space,
          actor.id,
          parentEntity,
          body.sourceRun,
          prevCount + 1,
          'latest_attempt',
        );
        core.write(asStudent, body.newRun, `redo_begin:${body.newRun}`, { type: 'begin' });
        return {
          newRunId: body.newRun,
          parentEntityId: parentEntity,
          sourceRunId: body.sourceRun,
          attemptOrdinal: prevCount + 1,
          distinctRunCountForEntity: prevCount + 1,
        };
      });
      res.end(JSON.stringify(out));
      return true;
    }

    if (req.url === '/exam/rollup') {
      only('run', 'slot', 'policy');
      const policy = body.policy ?? 'latest_attempt';
      ok(SUPPORTED_ROLLUP_POLICIES.includes(policy) && Number.isInteger(body.slot));
      const r = get('SELECT * FROM oc_runs WHERE id=? AND space=?', body.run, actor.space);
      ok(r && (actor.role === 'teacher' || actor.role === 'personal' || r.student === actor.id));
      const st = JSON.parse(r.state);
      const slotState = st.slots[body.slot];
      ok(slotState);
      if (actor.role === 'student' && st.phase !== 'RELEASED') throw new Error('denied');

      const attempts = all(
        `SELECT m.seq, m.epoch, e.skeleton_json
         FROM oc_marks m JOIN causal_events e USING(seq)
         WHERE m.run=? AND m.slot=? AND m.attempt IS NULL
         ORDER BY m.seq ASC`,
        body.run,
        body.slot,
      ).map((row) => {
        const skel = JSON.parse(row.skeleton_json);
        return { seq: row.seq, epoch: row.epoch, exposureWatermark: skel.envelope?.exposure ?? 0 };
      });

      const markEvals = all(
        `SELECT m.seq, m.attempt AS attemptSeq, m.epoch, m.human, e.bp
         FROM oc_marks m JOIN causal_events e USING(seq)
         WHERE m.run=? AND m.slot=? AND m.attempt IS NOT NULL
         ORDER BY m.seq ASC`,
        body.run,
        body.slot,
      ).map((m) => ({
        seq: m.seq,
        attemptSeq: m.attemptSeq,
        epoch: m.epoch,
        bp: m.bp,
        channel: m.human ? 'human' : 'auto',
      }));

      const selfEvals = all(
        'SELECT event_seq AS seq, attempt_seq AS attemptSeq, bp FROM slot_self_reviews WHERE run_id=? AND slot=? ORDER BY review_seq ASC',
        body.run,
        body.slot,
      ).map((sr) => ({
        seq: sr.seq,
        attemptSeq: sr.attemptSeq,
        epoch: slotState.epoch,
        bp: sr.bp,
        channel: 'self',
      }));

      const rolled = evaluateSlotRollupPolicy({
        policy,
        currentSlotEpoch: slotState.epoch,
        attempts,
        evaluations: [...markEvals, ...selfEvals],
      });
      const reflections = all(
        'SELECT stuck_at AS stuckAt, error_cause AS errorCause, note_text AS noteText FROM slot_reflections WHERE run_id=? AND slot=? ORDER BY reflection_seq ASC',
        body.run,
        body.slot,
      );
      const draftMeta = core.readDraftMeta(actor.role === 'personal' ? asTeacher : actor, body.run, body.slot);
      res.end(JSON.stringify({ ...rolled, draftMeta, reflections }));
      return true;
    }

    if (req.url === '/admin/backup') {
      only('label');
      ok(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id));
      const backupId = `bkp_${Date.now()}_${randomUUID().slice(0, 8)}`;
      const snapDir = join(dir, 'backups_v22', backupId);
      mkdirSync(snapDir, { recursive: true });
      const snapWsFile = join(snapDir, 'workspace.snapshot.bin');
      const escaped = snapWsFile.replaceAll("'", "''");
      db.exec(`VACUUM INTO '${escaped}'`);
      for (const pool of ['media_public', 'artifacts_principal']) {
        const srcPool = join(dir, pool);
        if (existsSync(srcPool)) cpSync(srcPool, join(snapDir, pool), { recursive: true });
      }
      const wsDigest = createHash('sha256').update(readFileSync(snapWsFile)).digest('hex');
      const sig = createHmac('sha256', backupSecret).update(`${backupId}:${wsDigest}`).digest('hex');
      const manifest = { backupId, label: String(body.label ?? ''), wsDigest, sig };
      writeFileSync(join(snapDir, 'manifest.json'), JSON.stringify(manifest));
      res.end(JSON.stringify(manifest));
      return true;
    }

    if (req.url === '/admin/restore') {
      only('backupId');
      ok(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id));
      ok(typeof body.backupId === 'string' && /^bkp_[\w-]+$/.test(body.backupId));
      const snapDir = join(dir, 'backups_v22', body.backupId);
      const mfPath = join(snapDir, 'manifest.json');
      ok(existsSync(mfPath));
      const mf = JSON.parse(readFileSync(mfPath, 'utf8'));
      const snapWsFile = join(snapDir, 'workspace.snapshot.bin');
      const actualDigest = createHash('sha256').update(readFileSync(snapWsFile)).digest('hex');
      const expectedSig = createHmac('sha256', backupSecret).update(`${mf.backupId}:${actualDigest}`).digest('hex');
      ok(
        actualDigest === mf.wsDigest &&
          mf.sig.length === expectedSig.length &&
          timingSafeEqual(Buffer.from(mf.sig), Buffer.from(expectedSig)),
      );
      // Isolated restore drill directory preserving live authority.db monotonic ratchet
      const drillDir = join(dir, 'restore_staging_v22');
      rmSync(drillDir, { recursive: true, force: true });
      mkdirSync(drillDir, { recursive: true });
      writeFileSync(join(drillDir, 'workspace.db'), readFileSync(snapWsFile));
      const authSnap = join(drillDir, 'authority.snapshot.bin');
      stores.authority.exec(`VACUUM INTO '${authSnap.replaceAll("'", "''")}'`);
      writeFileSync(join(drillDir, 'authority.db'), readFileSync(authSnap));
      rmSync(authSnap, { force: true });
      for (const pool of ['media_public', 'artifacts_principal']) {
        const srcPool = join(snapDir, pool);
        if (existsSync(srcPool)) cpSync(srcPool, join(drillDir, pool), { recursive: true });
      }
      restoreWithAuthority(drillDir);
      res.end(JSON.stringify({ restored: true, backupId: mf.backupId, verifiedReplayDir: drillDir }));
      return true;
    }

    return false;
  }

  return {
    provisionPersonal,
    grantAdmin,
    handleGet,
    handleUnauthenticatedPost,
    handleAuthenticatedPost,
  };
}
