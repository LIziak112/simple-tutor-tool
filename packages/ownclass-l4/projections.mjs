import { randomUUID } from 'node:crypto';
import { transaction } from '../ownclass-l1/assets.mjs';
import { createDeterministicZipAsync } from '../ownclass-l1/zip.mjs';
import { append, buildSkeleton } from '../ownclass-l2/kernel.mjs';
import { reduce } from '../ownclass-l3/flow.mjs';
import { classifyRetrievalContext } from './classifier.mjs';

const ok = (x, code = 'INVALID_OR_DENIED') => {
  if (!x) throw new Error(code);
};
const _STMT_CACHE = new WeakMap();
function _prep(db, sql) {
  let m = _STMT_CACHE.get(db);
  if (!m) { m = new Map(); _STMT_CACHE.set(db, m); }
  let st = m.get(sql);
  if (!st) { st = db.prepare(sql); m.set(sql, st); }
  return st;
}


function parseEntityTarget(targetJson) {
  const [spaceId, principalId, targetKey] = JSON.parse(targetJson);
  return { spaceId, principalId, targetKey };
}

function computeRunArbitration(db, runRow) {
  const state = JSON.parse(runRow.state);
  const weights = JSON.parse(runRow.weights);
  const sealed = ['SUBMITTED_FROZEN', 'RELEASED'].includes(state.phase);
  const evaluations = _prep(db, 'SELECT m.*, e.bp FROM oc_marks m JOIN causal_events e USING(seq) WHERE run=?')
    .all(runRow.id)
    .map((m) =>
      m.attempt === null
        ? { i: m.slot, seq: m.seq }
        : {
            i: m.slot,
            seq: m.seq,
            attempt: m.attempt,
            epoch: m.epoch,
            human: !!m.human,
            weight: m.human ? 9 : 1,
            bp: m.bp,
          },
    );
  const summary = reduce(
    weights,
    state.slots.map((s) => s.epoch),
    evaluations,
    sealed,
  );
  return { state, weights, summary };
}

export function attachProjections(db, core) {
  const run = (sql, ...args) => _prep(db, sql).run(...args);
  const get = (sql, ...args) => _prep(db, sql).get(...args);
  const all = (sql, ...args) => _prep(db, sql).all(...args);

  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_release_keys(
      run_id TEXT NOT NULL,
      space_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      target_key TEXT NOT NULL,
      PRIMARY KEY(run_id, target_key)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS learner_calibrations(
      cal_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_seq INTEGER NOT NULL REFERENCES causal_events(seq),
      space_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      target_key TEXT NOT NULL,
      target_event_seq INTEGER REFERENCES causal_events(seq),
      effective_occurred_at INTEGER NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('slip_exempt','shelved','reactivate'))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS entity_facets(
      space_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      target_key TEXT NOT NULL,
      projector TEXT NOT NULL,
      target_version INTEGER NOT NULL,
      applied_version INTEGER NOT NULL,
      status TEXT NOT NULL,
      facet_json TEXT NOT NULL,
      PRIMARY KEY(space_id, principal_id, target_key, projector)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS facet_outbox(
      watermark INTEGER PRIMARY KEY AUTOINCREMENT,
      space_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      dirty_facet_keys_json TEXT NOT NULL
    ) STRICT;
  `);

  function bumpGapTargets(spaceId, principalId, targetKeys) {
    for (const targetKey of new Set(targetKeys)) {
      run(
        `INSERT INTO entity_facets(space_id, principal_id, target_key, projector, target_version, applied_version, status, facet_json)
         VALUES(?,?,?,'gap_v22',1,0,'pending','{}')
         ON CONFLICT(space_id, principal_id, target_key, projector)
         DO UPDATE SET target_version = entity_facets.target_version + 1`,
        spaceId,
        principalId,
        targetKey,
      );
    }
  }

  function refoldSingleGapTarget(spaceId, principalId, targetKey, targetVersion) {
    const depTarget = JSON.stringify([spaceId, principalId, targetKey]);
    const releasedRuns = all(
      `SELECT r.*, l.weights
       FROM oc_runs r
       JOIN oc_deps d ON d.run = r.id
       JOIN snapshot_locks l ON l.lock_id = r.lock
       WHERE d.target = ? AND r.space = ? AND r.student = ?
         AND json_extract(r.state, '$.phase') = 'RELEASED'`,
      depTarget,
      spaceId,
      principalId,
    );

    const timeline = [];
    for (const r of releasedRuns) {
      const { summary } = computeRunArbitration(db, r);
      if (summary.status !== 'EVALUATED' || summary.score === null) continue;
      const attemptAnchor =
        get(
          `SELECT e.seq, e.occurred_at, e.skeleton_json
           FROM oc_marks m JOIN causal_events e USING(seq)
           WHERE m.run = ? AND m.attempt IS NULL
           ORDER BY e.seq DESC LIMIT 1`,
          r.id,
        ) ??
        get(
          `SELECT e.seq, e.occurred_at, e.skeleton_json
           FROM event_links el JOIN causal_events e USING(seq)
           WHERE el.run = ?
           ORDER BY e.seq ASC LIMIT 1`,
          r.id,
        );
      const runEventSeqs = all('SELECT seq FROM event_links WHERE run=? ORDER BY seq', r.id).map((x) => x.seq);
      const skel = attemptAnchor?.skeleton_json ? JSON.parse(attemptAnchor.skeleton_json) : {};
      const env = skel.envelope ?? {};
      timeline.push({
        kind: 'verdict',
        occurredAt: attemptAnchor?.occurred_at ?? 0,
        seq: attemptAnchor?.seq ?? 0,
        runEventSeqs,
        runId: r.id,
        bp: summary.score,
        needsHumanRecheck: summary.needs_human_recheck,
        exposureWatermark: env.exposure ?? 0,
        aiLevel: env.ai ?? 0,
        containerKind: env.container ?? 'assignment',
        studentFlag: env.studentFlag ?? null,
      });
    }

    const calibrations = all(
      `SELECT cal_seq, event_seq, action, target_event_seq, effective_occurred_at
       FROM learner_calibrations
       WHERE space_id = ? AND principal_id = ? AND target_key = ?`,
      spaceId,
      principalId,
      targetKey,
    );
    for (const c of calibrations) {
      timeline.push({
        kind: 'calibrate',
        occurredAt: c.effective_occurred_at,
        seq: c.event_seq,
        action: c.action,
        targetEventSeq: c.target_event_seq,
      });
    }

    timeline.sort((a, b) => a.occurredAt - b.occurredAt || a.seq - b.seq);

    let status = 'no_gap';
    let lastContactAtMs = null;
    let shelved = false;
    const exemptedSeqs = new Set(
      calibrations.filter((c) => c.action === 'slip_exempt' && c.target_event_seq !== null).map((c) => c.target_event_seq),
    );
    const whyTrace = [];

    for (const item of timeline) {
      if (item.kind === 'calibrate') {
        if (item.action === 'shelved') {
          shelved = true;
          whyTrace.push({ seq: item.seq, type: 'calibrate', action: 'shelved', reason: 'learner_strategic_shelve' });
        } else if (item.action === 'reactivate') {
          shelved = false;
          whyTrace.push({ seq: item.seq, type: 'calibrate', action: 'reactivate', reason: 'learner_reactivated' });
        } else if (item.action === 'slip_exempt') {
          whyTrace.push({
            seq: item.seq,
            type: 'calibrate',
            action: 'slip_exempt',
            targetEventSeq: item.targetEventSeq,
            reason: 'learner_non_cognitive_slip_exemption',
          });
        }
        continue;
      }

      if (exemptedSeqs.has(item.seq) || (item.runEventSeqs && item.runEventSeqs.some((s) => exemptedSeqs.has(s)))) {
        whyTrace.push({
          seq: item.seq,
          type: 'verdict_exempted',
          runId: item.runId,
          bp: item.bp,
          reason: 'exempted_by_learner_slip_calibration',
        });
        lastContactAtMs = item.occurredAt;
        continue;
      }

      const classified = classifyRetrievalContext({
        occurredAtMs: item.occurredAt,
        lastContactAtMs,
        exposureWatermark: item.exposureWatermark,
        aiLevel: item.aiLevel,
        containerKind: item.containerKind,
      });

      if (item.bp < 10000) {
        status = 'open_gap';
        whyTrace.push({
          seq: item.seq,
          type: 'gap_exposed',
          runId: item.runId,
          bp: item.bp,
          context: classified.context,
          reason: item.bp === 0 ? 'incorrect_verdict_exposed_gap' : 'partial_verdict_exposed_gap',
        });
      } else if (status === 'open_gap' || status === 'assisted_fragile') {
        if (classified.clearsGap) {
          status = 'cleared';
          whyTrace.push({
            seq: item.seq,
            type: 'gap_cleared',
            runId: item.runId,
            bp: item.bp,
            context: classified.context,
            reason: classified.reason,
          });
        } else {
          status = 'assisted_fragile';
          whyTrace.push({
            seq: item.seq,
            type: 'assisted_or_warm_pass',
            runId: item.runId,
            bp: item.bp,
            context: classified.context,
            reason: classified.reason,
          });
        }
      } else {
        whyTrace.push({
          seq: item.seq,
          type: 'mastery_confirmed',
          runId: item.runId,
          bp: item.bp,
          context: classified.context,
          reason: classified.reason,
        });
      }
      lastContactAtMs = item.occurredAt;
    }

    const finalStatus = shelved ? 'shelved' : status === 'no_gap' && exemptedSeqs.size > 0 ? 'slip_exempt' : status;
    const facetPayload = {
      projector: 'gap_v22',
      spaceId,
      principalId,
      targetKey,
      version: targetVersion,
      status: finalStatus,
      releasedRunCount: releasedRuns.length,
      whyTrace,
    };
    run(
      `UPDATE entity_facets
       SET applied_version = ?, status = ?, facet_json = ?
       WHERE space_id = ? AND principal_id = ? AND target_key = ? AND projector = 'gap_v22' AND target_version = ?`,
      targetVersion,
      finalStatus,
      JSON.stringify(facetPayload),
      spaceId,
      principalId,
      targetKey,
      targetVersion,
    );
  }

  function drainFacets() {
    const dirtyByPrincipal = new Map();
    const staleRows = all(
      "SELECT space_id, principal_id, target_key, target_version FROM entity_facets WHERE projector='gap_v22' AND applied_version < target_version",
    );
    for (const row of staleRows) {
      refoldSingleGapTarget(row.space_id, row.principal_id, row.target_key, row.target_version);
      const groupKey = `${row.space_id}\0${row.principal_id}`;
      if (!dirtyByPrincipal.has(groupKey)) dirtyByPrincipal.set(groupKey, []);
      dirtyByPrincipal.get(groupKey).push(row.target_key);
    }
    for (const [groupKey, dirtyKeys] of dirtyByPrincipal.entries()) {
      const [spaceId, principalId] = groupKey.split('\0');
      run(
        'INSERT INTO facet_outbox(space_id, principal_id, dirty_facet_keys_json) VALUES(?,?,?)',
        spaceId,
        principalId,
        JSON.stringify([...new Set(dirtyKeys)].sort()),
      );
    }
  }

  core.onTxCommit(({ runId, spaceId, studentId, cmdType, nextPhase, events, affectedTargets }) => {
    const targetKeys = affectedTargets.map((t) => parseEntityTarget(t).targetKey);
    if (nextPhase !== 'RELEASED' && !events.includes('Govern.RunUnpublished')) {
      for (const tk of targetKeys) {
        run(
          'INSERT OR IGNORE INTO pending_release_keys(run_id, space_id, principal_id, target_key) VALUES(?,?,?,?)',
          runId,
          spaceId,
          studentId,
          tk,
        );
      }
    }
    if (events.includes('Govern.RunReleased')) {
      const pendingKeys = all('SELECT target_key FROM pending_release_keys WHERE run_id=?', runId).map(
        (r) => r.target_key,
      );
      run('DELETE FROM pending_release_keys WHERE run_id=?', runId);
      bumpGapTargets(spaceId, studentId, [...targetKeys, ...pendingKeys]);
    } else if (events.includes('Govern.RunUnpublished')) {
      for (const tk of targetKeys) {
        run(
          'INSERT OR IGNORE INTO pending_release_keys(run_id, space_id, principal_id, target_key) VALUES(?,?,?,?)',
          runId,
          spaceId,
          studentId,
          tk,
        );
      }
      bumpGapTargets(spaceId, studentId, targetKeys);
    } else if (nextPhase === 'RELEASED' && cmdType === 'confirm') {
      bumpGapTargets(spaceId, studentId, targetKeys);
    }
  });

  core.onDrain(drainFacets);
  drainFacets();

  function assembleInteractionView(actor, runId) {
    ok(actor && typeof actor.space === 'string' && typeof actor.id === 'string');
    const isTeacher = actor.role === 'teacher';
    ok(isTeacher || actor.role === 'student');
    const row = get(
      `SELECT r.*, l.weights, l.errata_epoch, l.public AS public_body, l.restricted AS restricted_body
       FROM oc_runs r
       JOIN snapshot_locks l ON l.lock_id = r.lock AND l.space_id = r.space
       WHERE r.space = ? AND r.id = ?`,
      actor.space,
      runId,
    );
    ok(row && (isTeacher || row.student === actor.id));
    const { state, weights, summary } = computeRunArbitration(db, row);
    const effectiveReleased = state.phase === 'RELEASED';
    const allowedCommands = isTeacher
      ? ['expire', 'extend', 'grade', 'confirm', 'publish', 'errata']
      : state.phase === 'NOT_STARTED'
        ? ['begin']
        : state.phase === 'IN_PROGRESS'
          ? ['draft', 'attempt', 'hint', 'seal']
          : state.phase === 'LOCKED_EXPIRED'
            ? ['seal']
            : ['draft_red', 'draft_book'];

    const questionPayload =
      isTeacher || effectiveReleased ? JSON.parse(row.restricted_body) : JSON.parse(row.public_body);
    if (!isTeacher && state.phase === 'NOT_STARTED') {
      return {
        runId: row.id,
        phase: state.phase,
        effectiveReleased: false,
        allowedCommands,
        question: null,
        slots: [],
      };
    }

    const slots = state.slots.map((s, slotIdx) => {
      const meta = core.readDraftMeta(actor, runId, slotIdx);
      const layers = {};
      if (!isTeacher && row.student === actor.id) {
        for (const layer of ['exam', 'round', 'red', 'book']) {
          layers[layer] = core.page(actor, runId, slotIdx, layer);
        }
      }
      return {
        slot: slotIdx,
        kind: s.kind,
        weightBp: weights[slotIdx],
        unlocked: s.unlocked,
        submitted: Boolean(s.submitted),
        draftMeta: meta,
        ...(isTeacher || effectiveReleased
          ? { bp: s.bp, epoch: s.epoch, needsHumanRecheck: s.needs_human_recheck }
          : {}),
        ...(!isTeacher ? { workspaceLayers: layers } : {}),
      };
    });

    const concepts =
      isTeacher || effectiveReleased
        ? all('SELECT concept FROM lock_concepts WHERE lock_id=? ORDER BY concept', row.lock).map((x) => x.concept)
        : [];

    return {
      runId: row.id,
      cohortId: row.cohort_id ?? null,
      phase: state.phase,
      effectiveReleased,
      allowedCommands,
      question: questionPayload,
      slots,
      ...(isTeacher || effectiveReleased
        ? {
            evaluationStatus: summary.status,
            score: summary.score,
            needsHumanRecheck: summary.needs_human_recheck,
            concepts,
          }
        : {}),
    };
  }

  function projectCourseCatalog(actor, courseId, nowMs = Date.now()) {
    ok(actor && ['teacher', 'student'].includes(actor.role));
    const ent = get(
      'SELECT lifecycle FROM entities WHERE space_id=? AND id=?',
      actor.space,
      courseId,
    );
    ok(ent && (actor.role === 'teacher' || ent.lifecycle !== 'deprecated'));
    const pubRow = get(
      "SELECT body FROM entity_components WHERE space_id=? AND id=? AND slot='public'",
      actor.space,
      courseId,
    );
    const manRow = get(
      "SELECT body FROM entity_components WHERE space_id=? AND id=? AND slot='manifest'",
      actor.space,
      courseId,
    );
    ok(pubRow);
    const pub = JSON.parse(pubRow.body);
    const manifest = manRow ? JSON.parse(manRow.body) : { items: [] };

    const visibleItems = manifest.items.filter((item) => {
      if (actor.role === 'teacher') return true;
      if (item.visible === false) return false;
      if (item.publishAtMs !== undefined && item.publishAtMs !== null && item.publishAtMs > nowMs) return false;
      if (item.entityId) {
        const targetEnt = get('SELECT lifecycle FROM entities WHERE space_id=? AND id=?', actor.space, item.entityId);
        if (targetEnt?.lifecycle === 'deprecated') return false;
      }
      return true;
    });

    const visibleIds = new Set(visibleItems.map((i) => i.id));
    const byParent = new Map();
    for (const item of visibleItems) {
      if (item.parentId && !visibleIds.has(item.parentId)) continue;
      const pKey = item.parentId ?? null;
      if (!byParent.has(pKey)) byParent.set(pKey, []);
      byParent.get(pKey).push(item);
    }
    for (const list of byParent.values()) {
      list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.id).localeCompare(String(b.id)));
    }

    function buildTree(parentId) {
      return (byParent.get(parentId) ?? []).map((item) => ({
        id: item.id,
        entityId: item.entityId ?? null,
        order: item.order ?? 0,
        weightBp: item.weightBp ?? null,
        ...(item.title !== undefined ? { title: item.title } : {}),
        ...(item.itemType !== undefined ? { itemType: item.itemType } : {}),
        ...(actor.role === 'teacher'
          ? {
              publishAtMs: item.publishAtMs ?? null,
              ...(item.visible !== undefined ? { visible: item.visible } : {}),
            }
          : {}),
        children: buildTree(item.id),
      }));
    }

    return {
      courseId,
      title: pub.title ?? courseId,
      lifecycle: ent.lifecycle,
      tree: buildTree(null),
    };
  }

  function projectCohortRoster(actor, cohortId) {
    ok(actor?.role === 'teacher');
    const cohort = get('SELECT * FROM cohort_sessions WHERE cohort_id=? AND space_id=?', cohortId, actor.space);
    ok(cohort);
    const runs = all(
      `SELECT r.*, l.weights
       FROM oc_runs r JOIN snapshot_locks l ON l.lock_id = r.lock
       WHERE r.cohort_id = ? AND r.space = ?
       ORDER BY r.student, r.id`,
      cohortId,
      actor.space,
    );

    const counts = {
      notStarted: 0,
      inProgress: 0,
      lockedExpired: 0,
      pendingManualReview: 0,
      awaitingRelease: 0,
      released: 0,
      needsHumanRecheck: 0,
    };

    const entries = runs.map((r) => {
      const { state, summary } = computeRunArbitration(db, r);
      if (state.phase === 'NOT_STARTED') counts.notStarted += 1;
      else if (state.phase === 'IN_PROGRESS') counts.inProgress += 1;
      else if (state.phase === 'LOCKED_EXPIRED') counts.lockedExpired += 1;
      else if (state.phase === 'SUBMITTED_FROZEN') {
        if (summary.status === 'PENDING_EVAL') counts.pendingManualReview += 1;
        else counts.awaitingRelease += 1;
      } else if (state.phase === 'RELEASED') {
        counts.released += 1;
      }
      if (summary.needs_human_recheck) counts.needsHumanRecheck += 1;
      return {
        runId: r.id,
        studentId: r.student,
        phase: state.phase,
        evaluationStatus: summary.status,
        score: summary.score,
        needsHumanRecheck: summary.needs_human_recheck,
      };
    });

    return {
      cohortId,
      entityId: cohort.entity_id,
      lockId: cohort.lock_id,
      cohortReleased: cohort.released === 1,
      policy: JSON.parse(cohort.policy_json),
      counts,
      entries,
    };
  }

  function readMistakeGaps(actor, { includeCleared = true, targetKey = null } = {}) {
    ok(actor && actor.role === 'student');
    ok(targetKey === null || (typeof targetKey === 'string' && targetKey.length > 0));
    const pending = targetKey
      ? get(
          "SELECT 1 FROM entity_facets WHERE space_id=? AND principal_id=? AND target_key=? AND projector='gap_v22' AND applied_version < target_version LIMIT 1",
          actor.space,
          actor.id,
          targetKey,
        )
      : get(
          "SELECT 1 FROM entity_facets WHERE space_id=? AND principal_id=? AND projector='gap_v22' AND applied_version < target_version LIMIT 1",
          actor.space,
          actor.id,
        );
    if (pending) throw new Error('PROJECTION_CATCHUP_PENDING');

    const rows = targetKey
      ? all(
          "SELECT facet_json, status FROM entity_facets WHERE space_id=? AND principal_id=? AND target_key=? AND projector='gap_v22' ORDER BY target_key",
          actor.space,
          actor.id,
          targetKey,
        )
      : all(
          "SELECT facet_json, status FROM entity_facets WHERE space_id=? AND principal_id=? AND projector='gap_v22' ORDER BY target_key",
          actor.space,
          actor.id,
        );
    return rows
      .filter((r) => r.status !== 'no_gap' && (includeCleared || !['cleared', 'shelved', 'slip_exempt'].includes(r.status)))
      .map((r) => JSON.parse(r.facet_json));
  }

  function recordCalibration(actor, { targetKey, action, targetEventSeq = null, occurredAtMs = Date.now() }) {
    ok(actor?.role === 'student' && typeof targetKey === 'string' && targetKey.trim().length > 0);
    ok(['slip_exempt', 'shelved', 'reactivate'].includes(action));
    const ack = transaction(db, () => {
      let effectiveOccurredAt = occurredAtMs;
      let lockId = null;
      if (targetEventSeq !== null) {
        const targetEv = get(
          `SELECT e.seq, e.occurred_at, e.lock_id, r.student, r.space
           FROM causal_events e
           JOIN event_links el USING(seq)
           JOIN oc_runs r ON r.id = el.run
           WHERE e.seq = ? AND r.space = ? AND r.student = ?`,
          targetEventSeq,
          actor.space,
          actor.id,
        );
        ok(targetEv);
        effectiveOccurredAt = targetEv.occurred_at;
        lockId = targetEv.lock_id;
      } else {
        const anyRun = get('SELECT lock FROM oc_runs WHERE space=? AND student=? ORDER BY id LIMIT 1', actor.space, actor.id);
        ok(anyRun);
        lockId = anyRun.lock;
      }

      const skel = buildSkeleton({
        kind: 'Calibrate',
        spaceId: actor.space,
        parentSeqs: targetEventSeq !== null ? [targetEventSeq] : [],
        envelope: { authority: 'student', exposure: 0, ai: 0, container: 'calibration' },
      });
      const eventSeq = append(db, {
        eventId: 'cal:' + randomUUID(),
        lockId,
        spaceId: actor.space,
        actorRole: 'student',
        conceptIds: [],
        occurred: occurredAtMs,
        bp: null,
        skeleton: skel,
        payload: JSON.stringify({ targetKey, action, targetEventSeq }),
      });
      run(
        `INSERT INTO learner_calibrations(event_seq, space_id, principal_id, target_key, target_event_seq, effective_occurred_at, action)
         VALUES(?,?,?,?,?,?,?)`,
        eventSeq,
        actor.space,
        actor.id,
        targetKey,
        targetEventSeq,
        effectiveOccurredAt,
        action,
      );
      bumpGapTargets(actor.space, actor.id, [targetKey]);
      return { eventSeq, effectiveOccurredAt };
    });
    if (!core.isPaused()) core.drain();
    return ack;
  }

  async function exportLearningPackZip(actor, { courseId = null, cohortId = null } = {}) {
    ok(actor && ['teacher', 'student'].includes(actor.role));
    const checkFresh = () => {
      if (actor.role === 'student') {
        const stale = get(
          "SELECT 1 FROM entity_facets WHERE space_id=? AND principal_id=? AND applied_version < target_version LIMIT 1",
          actor.space,
          actor.id,
        );
        const staleView = get(
          "SELECT 1 FROM oc_views WHERE json_extract(target,'$[0]')=? AND json_extract(target,'$[1]')=? AND applied < v LIMIT 1",
          actor.space,
          actor.id,
        );
        if (stale || staleView) throw new Error('PROJECTION_CATCHUP_PENDING');
      }
    };
    checkFresh();
    const entries = [];
    if (courseId) {
      const catalog = projectCourseCatalog(actor, courseId);
      entries.push({ path: 'catalog.json', bytes: Buffer.from(JSON.stringify(catalog, null, 2)) });
    }
    if (cohortId && actor.role === 'teacher') {
      const roster = projectCohortRoster(actor, cohortId);
      entries.push({ path: 'roster.json', bytes: Buffer.from(JSON.stringify(roster, null, 2)) });
    }
    if (actor.role === 'student') {
      const gaps = readMistakeGaps(actor, { includeCleared: true });
      entries.push({ path: 'mistake-gaps.json', bytes: Buffer.from(JSON.stringify(gaps, null, 2)) });
    }
    if (entries.length === 0) {
      entries.push({ path: 'pack-meta.json', bytes: Buffer.from(JSON.stringify({ space: actor.space, role: actor.role })) });
    }
    const zipBytes = await createDeterministicZipAsync(entries, '2026-01-01T00:00:00.000Z');
    checkFresh();
    return zipBytes;
  }

  function readFacetOutbox(actor) {
    ok(actor?.role === 'student');
    return all(
      'SELECT watermark, dirty_facet_keys_json FROM facet_outbox WHERE space_id=? AND principal_id=? ORDER BY watermark',
      actor.space,
      actor.id,
    ).map((r) => ({
      watermark: r.watermark,
      dirtyFacetKeys: JSON.parse(r.dirty_facet_keys_json),
    }));
  }

  return {
    assembleInteractionView,
    projectCourseCatalog,
    projectCohortRoster,
    readMistakeGaps,
    recordCalibration,
    exportLearningPackZip,
    readFacetOutbox,
    bumpGapTargets,
    drainFacets,
  };
}
