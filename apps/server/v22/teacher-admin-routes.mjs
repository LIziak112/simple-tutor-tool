import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { linkEdge, lock, save, transaction } from '../../../packages/ownclass-l1/assets.mjs';
import { loadOrCreateInstanceSecret } from './auth-security.mjs';
import { buildActorProfile } from './portal-readonly-util.mjs';

const ok = (cond) => {
  if (!cond) throw new Error('denied');
};
const validId = (x) => typeof x === 'string' && /^[\w-]{1,96}$/.test(x);

export function createTeacherAdminRoutes({ dir, db, stores, core, projections, restoreWithAuthority }) {
  const backupSecret = loadOrCreateInstanceSecret(dir);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  return async function handleTeacherAdminPost(req, res, actor, body, only) {
    const asStudent = actor.role === 'personal' ? { ...actor, role: 'student' } : actor;
    const asTeacher = actor.role === 'personal' ? { ...actor, role: 'teacher' } : actor;

    if (req.url === '/session/current') {
      only();
      const profile = buildActorProfile(db, actor);
      res.end(
        JSON.stringify({
          authenticated: true,
          actor: profile,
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
      ok(body.seal === undefined || typeof body.seal === 'boolean');
      const answers = body.answers.map(item => {
        ok(item && typeof item === 'object' && Number.isInteger(item.slot) && item.slot >= 0);
        ok(Object.keys(item).every(key => ['answer', 'response', 'slot'].includes(key)));
        ok(Object.hasOwn(item, 'answer') !== Object.hasOwn(item, 'response'));
        return { slot: item.slot, answer: Object.hasOwn(item, 'answer') ? item.answer : item.response };
      });
      const { autoGraded = [] } = core.submit(asStudent, body.run, body.nonce, answers, {
        source: 'exam', seal: body.seal !== false,
      });
      const view = projections.assembleInteractionView(asStudent, body.run);
      res.end(JSON.stringify({
        runId: body.run,
        autoGraded: view.effectiveReleased ? autoGraded : autoGraded.map(({ slot }) => ({ slot })),
        view,
      }));
      return true;
    }

    if (req.url === '/teacher/reopen-expired') {
      ok(actor.role === 'teacher' || actor.role === 'personal');
      only('run', 'nonce', 'newDeadlineMs');
      ok(validId(body.run) && typeof body.nonce === 'string' && body.nonce.length > 0);
      const out = core.atomically(() => {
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
      const grades = body.grades ?? [];
      ok(Array.isArray(grades) && (body.release === undefined || typeof body.release === 'boolean'));
      const out = core.atomically(() => {
        const seen = new Set();
        for (const g of grades) {
          ok(g && Number.isInteger(g.slot) && Number.isInteger(g.bp) && !seen.has(g.slot));
          ok(Object.keys(g).every(key => ['slot', 'epoch', 'bp', 'confirm'].includes(key)));
          seen.add(g.slot);
          const epoch = g.epoch ?? core.inspect(asTeacher, body.run).slots[g.slot]?.epoch;
          const stepToken = body.nonce + ':g:' + g.slot + ':e' + epoch;
          core.verdict(asTeacher, body.run, grades.length === 1 ? body.nonce : stepToken, { ...g, stepToken });
        }
        const ack = body.release !== false ? core.write(asTeacher, body.run, body.nonce + ':pub', { type: 'publish' }) : null;
        return { ok: true, runId: body.run, phase: ack?.phase ?? core.inspect(asTeacher, body.run).phase };
      });
      res.end(JSON.stringify(out));
      return true;
    }

    if (req.url === '/teacher/errata') {
      ok(actor.role === 'teacher');
      only('entityId', 'descriptor', 'newDescriptor', 'runs', 'affectedRuns', 'slot', 'nonce', 'newAutoBp');
      const targetRuns = body.runs ?? body.affectedRuns;
      const nextDescriptor = body.descriptor ?? body.newDescriptor;
      ok(validId(body.entityId) && Array.isArray(targetRuns) && Number.isInteger(body.slot) && typeof body.nonce === 'string');
      if (body.newAutoBp !== undefined && body.newAutoBp !== null) {
        ok(Number.isInteger(body.newAutoBp) && body.newAutoBp >= 0 && body.newAutoBp <= 10000);
      }
      const startedNs = process.hrtime.bigint();
      const results = core.atomically(() => {
        if (nextDescriptor && typeof nextDescriptor === 'object') {
          save(db, actor.space, body.entityId, nextDescriptor);
        }
        return targetRuns.map((runId) => {
          ok(validId(runId));
          const ack = core.write(actor, runId, `${body.nonce}:errata:${runId}`, { type: 'errata', i: body.slot });
          if (typeof body.newAutoBp === 'number') {
            const ep = core.inspect(actor, runId).slots[body.slot]?.epoch ?? 1;
            core.write(actor, runId, `${body.nonce}:regrade:${runId}:e${ep}`, {
              type: 'grade',
              i: body.slot,
              epoch: ep,
              bp: body.newAutoBp,
            });
          }
          return { runId, phaseAfterErrata: core.inspect(actor, runId).phase, immediateAckPhase: ack.phase };
        });
      });
      res.end(JSON.stringify({ ok: true, results, elapsedMs: Number(process.hrtime.bigint() - startedNs) / 1e6 }));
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
      restoreWithAuthority(drillDir, { allowLegacyReadOnly: stores.legacyReadOnly });
      res.end(JSON.stringify({ restored: true, backupId: mf.backupId, verifiedReplayDir: drillDir }));
      return true;
    }

    return false;
  };
}
