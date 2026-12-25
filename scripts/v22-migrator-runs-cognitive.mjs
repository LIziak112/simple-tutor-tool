import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertComponent, lock, readLockSource, save, transaction } from '../packages/ownclass-l1/assets.mjs';
import { appendImported, buildSkeleton, decodeEventJson, DETERMINISTIC_GRADER_ID, DETERMINISTIC_RULE_VERSION } from '../packages/ownclass-l2/kernel.mjs';
import { reduce } from '../packages/ownclass-l3/flow.mjs';
import {
  buildQuestionEntityFromDslOrPayload,
  classifyChatTranscript,
  failMigration,
  paginateByPk,
  resolveRunQuestionOrigin,
  sanitizePublicMarkdown,
  sha256Hex,
} from './v22-migrator-protocols.mjs';

const STMT_CACHE = new WeakMap();
function prep(db, sql) {
  let map = STMT_CACHE.get(db);
  if (!map) {
    map = new Map();
    STMT_CACHE.set(db, map);
  }
  let s = map.get(sql);
  if (!s) {
    s = db.prepare(sql);
    map.set(sql, s);
  }
  return s;
}

function importedEventId(prefix, sourceDb, table, ...primaryKey) {
  return `${prefix}:${sha256Hex(JSON.stringify([sourceDb, table, ...primaryKey]))}`;
}

function readSourceFact(row, origin) {
  const body = decodeEventJson(row.fact_json);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('EVENT_SHAPE');
  if (body.envelopeVersion !== 1 || body.payloadVersion !== 1) throw new Error('SCHEMA_VERSION');
  if (body.factId !== row.fact_id || body.runId !== row.run_id || body.runSeq !== row.run_seq ||
      body.kind !== row.kind || (body.nodeId ?? null) !== row.node_id || body.recordedAt !== row.recorded_at ||
      (row.execution_id !== null && row.execution_id !== body.executionId)) {
    throw new Error('EVENT_CONFLICT');
  }
  if (!origin || origin.kind !== row.kind || origin.node_id !== row.node_id || origin.recorded_at !== row.recorded_at ||
      body.operationId !== origin.operation_id || (body.attemptId ?? null) !== origin.attempt_id) {
    throw new Error('EVENT_CONFLICT');
  }
  if (!['delivery', 'verdict', 'observation'].includes(body.kind)) throw new Error('EVENT_KIND');
  return body;
}

function fastLockSnapshot(wsDb, spaceId, entityId, lockId, weights) {
  const { revision, public: pub, restricted } = readLockSource(wsDb, spaceId, entityId);
  prep(
    wsDb,
    'INSERT INTO snapshot_locks(lock_id,space_id,rev,errata_epoch,weights,public,restricted) VALUES(?,?,?,0,?,?,?)',
  ).run(lockId, spaceId, revision, JSON.stringify(weights), pub, restricted);
  prep(
    wsDb,
    `WITH RECURSIVE deps(id) AS (
      SELECT dst FROM knowledge_edges WHERE space_id=? AND src=? AND kind='Assesses'
      UNION
      SELECT e.dst FROM knowledge_edges e JOIN deps d ON e.src=d.id WHERE e.space_id=? AND e.kind='Derives'
    )
    INSERT OR IGNORE INTO lock_concepts(lock_id,concept) SELECT ?,id FROM deps`,
  ).run(spaceId, entityId, spaceId, lockId);
}

function distributeEqualWeights(slotCount) {
  const n = Math.max(1, slotCount);
  const base = Math.floor(10000 / n);
  const rem = 10000 - base * n;
  return Array.from({ length: n }, (_, idx) => (idx < rem ? base + 1 : base));
}

export function migrateRunsAndEvidence(ctx, idState, assetState) {
  const { resolvedSource, mainRo, annRo, wsDb, stores, projections, tombstones, pageSize, recordMapped, recordTombstoned, recordQuarantined } = ctx;
  const { nsToSpaceId, legacySubjectToPrincipal } = idState;
  const { mediaMap, putPrincipalArtifact } = assetState;

  for (const sp of paginateByPk(mainRo, 'compiled_specs', ['namespace_id', 'spec_id', 'version'], pageSize)) {
    recordMapped('ownclass.db', 'compiled_specs', `${sp.namespace_id}:${sp.spec_id}:${sp.version}`, 'snapshot_locks', `${sp.spec_id}@${sp.version}`, 'COMPILED_SPEC');
  }
  for (const ci of paginateByPk(mainRo, 'content_items', ['namespace_id', 'item_id', 'version'], pageSize)) {
    recordMapped('ownclass.db', 'content_items', `${ci.namespace_id}:${ci.item_id}:${ci.version}`, 'entity_revisions', `${ci.item_id}@${ci.version}`, 'CONTENT_ITEM');
  }

  const specStmt = prep(mainRo, 'SELECT spec_json FROM compiled_specs WHERE namespace_id=? AND spec_id=? AND version=?');
  const specCache = new Map();
  const specsByKey = {
    has(keyStr) {
      const [ns, sid, ver] = keyStr.split('\0');
      return Boolean(specCache.has(keyStr) || specStmt.get(ns, sid, ver));
    },
    get(keyStr) {
      if (specCache.has(keyStr)) return specCache.get(keyStr);
      const [ns, sid, ver] = keyStr.split('\0');
      const row = specStmt.get(ns, sid, ver);
      if (!row) return undefined;
      const parsed = JSON.parse(row.spec_json);
      if (specCache.size >= 32) specCache.delete(specCache.keys().next().value);
      specCache.set(keyStr, parsed);
      return parsed;
    },
  };

  const ciStmt = prep(mainRo, 'SELECT payload_json FROM content_items WHERE namespace_id=? AND item_id=? AND version=?');
  const ciCache = new Map();
  const contentItemsByKey = {
    get(keyStr) {
      if (ciCache.has(keyStr)) return ciCache.get(keyStr);
      const [ns, iid, ver] = keyStr.split('\0');
      const row = ciStmt.get(ns, iid, ver);
      if (!row) return undefined;
      const parsed = JSON.parse(row.payload_json);
      if (ciCache.size >= 64) ciCache.delete(ciCache.keys().next().value);
      ciCache.set(keyStr, parsed);
      return parsed;
    },
  };

  const assignmentPolicies = new Map();
  for (const pol of paginateByPk(mainRo, 'host_assignment_policies', ['assignment_id'], pageSize)) {
    assignmentPolicies.set(`${pol.namespace_id}\0${pol.assignment_id}`, pol);
    recordMapped('ownclass.db', 'host_assignment_policies', pol.assignment_id, 'cohort_sessions', pol.assignment_id, 'ASSIGNMENT_POLICY');
  }

  const assignmentsById = new Map();
  for (const asg of paginateByPk(mainRo, 'host_assignments', ['id'], pageSize)) {
    if (!asg.deleted_at && !specsByKey.has(`${asg.namespace_id}\0${asg.spec_id}\0${asg.spec_version}`)) {
      const altSpec = prep(mainRo, 'SELECT spec_id FROM host_assignment_specs WHERE namespace_id=? AND assignment_id=? LIMIT 1').get(asg.namespace_id, asg.id);
      if (!altSpec || !specsByKey.has(`${asg.namespace_id}\0${altSpec.spec_id}\0${asg.spec_version}`)) {
        failMigration('BROKEN_CORE_FOREIGN_KEY', `host_assignments ${asg.id} -> missing compiled_spec ${asg.spec_id}@${asg.spec_version}`);
      }
    }
    assignmentsById.set(`${asg.namespace_id}\0${asg.id}`, asg);
    recordMapped('ownclass.db', 'host_assignments', asg.id, 'cohort_sessions', asg.id, 'ASSIGNMENT_COHORT');
  }

  const assignmentOriginsBySpecNode = new Map();
  for (const ao of paginateByPk(mainRo, 'host_assignment_question_origins', ['namespace_id', 'spec_id', 'spec_version', 'node_id'], pageSize)) {
    assignmentOriginsBySpecNode.set(`${ao.namespace_id}\0${ao.spec_id}\0${ao.spec_version}\0${ao.node_id}`, ao);
    recordMapped('ownclass.db', 'host_assignment_question_origins', `${ao.namespace_id}:${ao.spec_id}:${ao.node_id}`, 'run_lineage', ao.question_id, 'QUESTION_ORIGIN');
  }

  const wrongSourcesBySpecNode = new Map();
  for (const ws of paginateByPk(mainRo, 'host_wrong_practice_sources', ['namespace_id', 'spec_id', 'node_id'], pageSize)) {
    wrongSourcesBySpecNode.set(`${ws.namespace_id}\0${ws.spec_id}\0${ws.node_id}`, ws);
    recordMapped('ownclass.db', 'host_wrong_practice_sources', `${ws.namespace_id}:${ws.spec_id}:${ws.node_id}`, 'run_lineage', ws.question_key, 'WRONG_PRACTICE_ORIGIN');
  }

  const assignmentUnitsByAssignment = new Map();
  for (const au of paginateByPk(mainRo, 'host_assignment_units', ['namespace_id', 'assignment_id', 'unit_id'], pageSize)) {
    const ak = `${au.namespace_id}\0${au.assignment_id}`;
    if (!assignmentUnitsByAssignment.has(ak)) assignmentUnitsByAssignment.set(ak, []);
    const asg = assignmentsById.get(ak);
    assignmentUnitsByAssignment.get(ak).push({ ...au, assignment_spec_version: asg?.spec_version ?? null });
    recordMapped('ownclass.db', 'host_assignment_units', `${au.namespace_id}:${au.assignment_id}:${au.unit_id}`, 'entity_revisions', au.unit_id, 'ASSIGNMENT_FROZEN_UNIT');
  }

  // Per-run streaming queries on read-only source DBs (zero full-table JS Map accumulation!)
  const hlaForRun = prep(mainRo, 'SELECT * FROM host_learning_attempts WHERE run_id = ?');
  const factsForRun = prep(mainRo, 'SELECT * FROM facts WHERE run_id = ? ORDER BY run_seq ASC');
  const qlForRun = prep(mainRo, 'SELECT * FROM host_question_learning WHERE namespace_id = ? AND run_id = ?');
  const lmForRun = prep(mainRo, 'SELECT * FROM host_legacy_response_metadata WHERE namespace_id = ? AND run_id = ?');
  const lfForRun = prep(mainRo, 'SELECT * FROM host_legacy_run_focus WHERE namespace_id = ? AND run_id = ?');
  const draftsForRun = prep(mainRo, 'SELECT * FROM host_learning_answer_drafts WHERE namespace_id = ? AND run_id = ?');
  const corrForRun = prep(mainRo, 'SELECT * FROM host_question_corrections WHERE namespace_id = ? AND run_id = ?');
  const rubForRun = prep(mainRo, 'SELECT * FROM host_question_rubric_reviews WHERE namespace_id = ? AND run_id = ?');
  const subEvForRun = prep(mainRo, 'SELECT * FROM host_submitted_evidence WHERE namespace_id = ? AND run_id = ?');
  const frzInkForRun = prep(mainRo, 'SELECT * FROM host_frozen_draft_ink WHERE namespace_id = ? AND run_id = ?');
  const hasNativeScratchTbl = Boolean(prep(mainRo, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_native_submission_scratch'").get());
  const nativeScratchForRun = hasNativeScratchTbl ? prep(mainRo, 'SELECT * FROM host_native_submission_scratch WHERE namespace_id = ? AND run_id = ?') : null;
  const subAudForRun = prep(mainRo, 'SELECT * FROM host_submission_audit WHERE namespace_id = ? AND run_id = ?');
  const runExistsInSource = prep(mainRo, 'SELECT 1 FROM runs WHERE run_id = ?');
  const nodeAnnForRun = prep(annRo, 'SELECT * FROM node_annotations WHERE run_id = ?');
  const histAnnForRun = prep(annRo, 'SELECT * FROM historical_node_annotations WHERE run_id = ?');

  const tombstonedRunIds = new Set();

  function readRunFacts(run, anchor) {
    const rows = factsForRun.all(run.run_id);
    if (!rows.length || anchor.runId === run.run_id) return rows.map(row => readSourceFact(row, row));

    // 复制场次会重编索引中的操作号和尝试号。只用同一主体、同一原始场次和同序号的来源列核对这两项。
    if (typeof anchor.runId !== 'string' ||
        tombstones.isRunTombstoned(run.namespace_id, anchor.runId, run.learner_id, run.learner_opaque_id)) {
      throw new Error('EVENT_CONFLICT');
    }
    const source = prep(mainRo, `SELECT f.run_seq, f.kind, f.node_id, f.recorded_at, f.operation_id, f.attempt_id
      FROM runs r JOIN facts f ON f.run_id = r.run_id
      WHERE r.run_id=? AND r.run_json=? AND r.namespace_id=? AND r.learner_id=? AND r.learner_opaque_id=?
        AND r.spec_id=? AND r.spec_version=?`).all(
      anchor.runId, run.run_json, run.namespace_id, run.learner_id, run.learner_opaque_id, run.spec_id, run.spec_version,
    );
    const bySeq = new Map(source.map(row => [row.run_seq, row]));
    return rows.map(row => readSourceFact(row, bySeq.get(row.run_seq)));
  }

  let runBatch = [];
  const flushRunBatch = (batch) => {
    if (batch.length === 0) return;
    transaction(wsDb, () => {
      for (const runRow of batch) {
        migrateSingleRun(runRow);
      }
    });
  };

  function migrateSingleRun(runRow) {
    if (tombstones.isRunTombstoned(runRow.namespace_id, runRow.run_id, runRow.learner_id, runRow.learner_opaque_id)) {
      tombstonedRunIds.add(runRow.run_id);
      recordTombstoned('ownclass.db', 'runs', runRow.run_id);
      return;
    }
    const spec = specsByKey.get(`${runRow.namespace_id}\0${runRow.spec_id}\0${runRow.spec_version}`);
    if (!spec) failMigration('BROKEN_CORE_FOREIGN_KEY', `runs ${runRow.run_id} -> missing compiled_spec ${runRow.spec_id}@${runRow.spec_version}`);
    const studentPid = legacySubjectToPrincipal.get(`${runRow.namespace_id}\0${runRow.learner_id}`);
    if (!studentPid) failMigration('BROKEN_CORE_FOREIGN_KEY', `runs ${runRow.run_id} -> missing learner principal ${runRow.learner_id}`);

    const spId = nsToSpaceId.get(runRow.namespace_id) ?? runRow.namespace_id;
    const hla = hlaForRun.get(runRow.run_id) ?? null;
    const runJson = decodeEventJson(runRow.run_json);
    const facts = readRunFacts(runRow, runJson);

    const questionNodes = [];
    for (const node of spec.nodes ?? []) {
      const ref = (node.slots ?? []).find((s) => s.itemRef)?.itemRef;
      if (!ref) continue;
      const ci = contentItemsByKey.get(`${runRow.namespace_id}\0${ref.itemId}\0${ref.version}`);
      if (!ci || !String(ci.kind ?? '').startsWith('ownclass.question.')) continue;
      const origin = resolveRunQuestionOrigin({
        namespaceId: runRow.namespace_id,
        runId: runRow.run_id,
        spec,
        node,
        contentItem: ci,
        hlaRow: hla,
        assignmentOriginsBySpecNode,
        wrongSourcesBySpecNode,
        assignmentUnitsByAssignment,
      });
      const rawQ = ci.restrictedAssets?.question ?? ci.publicPayload;
      questionNodes.push({
        nodeId: node.nodeId,
        origin,
        questionObj: buildQuestionEntityFromDslOrPayload(rawQ, mediaMap),
        gradingKind: ['choice', 'multi', 'judge'].includes(ci.publicPayload?.type) ? 'auto' : 'manual',
      });
    }
    if (questionNodes.length === 0) {
      questionNodes.push({
        nodeId: 'slot_0',
        origin: { parentUnitId: hla?.unit_id ?? null, questionId: 'q0', parentEntityId: hla?.unit_id ?? `entity_${runRow.spec_id}`, questionKey: `source_${runRow.spec_id}`, sourceRevision: `${runRow.spec_id}@${runRow.spec_version}` },
        questionObj: { type: 'memo', title: runRow.spec_id, stemMd: runRow.spec_id },
        gradingKind: 'manual',
      });
    }

    for (const qn of questionNodes) {
      if (!prep(wsDb, 'SELECT 1 FROM entities WHERE space_id=? AND id=?').get(spId, qn.origin.parentEntityId)) {
        save(wsDb, spId, qn.origin.parentEntityId, qn.questionObj);
      } else {
        const frozenBody = JSON.stringify(assertComponent('restricted', qn.questionObj));
        const revision = sha256Hex(frozenBody);
        const id = qn.origin.parentEntityId;
        const saved = prep(wsDb, `INSERT INTO entity_revisions(space_id,id,rev,body,parent_rev)
          VALUES(?,?,?,?,NULL) ON CONFLICT(space_id,id,rev) DO NOTHING`).run(spId, id, revision, frozenBody);
        if (!saved.changes && prep(wsDb, 'SELECT body FROM entity_revisions WHERE space_id=? AND id=? AND rev=?').get(spId, id, revision)?.body !== frozenBody) {
          throw new Error('REVISION_COLLISION');
        }
      }
    }

    const primaryParentEntity =
      questionNodes.length === 1
        ? questionNodes[0].origin.parentEntityId
        : hla?.unit_id && prep(wsDb, 'SELECT 1 FROM entities WHERE space_id=? AND id=?').get(spId, hla.unit_id)
          ? hla.unit_id
          : (() => {
              const compositeId = `exam_${sha256Hex(`${spId}:${questionNodes.map((q) => q.origin.parentEntityId).join(',')}`).slice(0, 16)}`;
              if (!prep(wsDb, 'SELECT 1 FROM entities WHERE space_id=? AND id=?').get(spId, compositeId)) {
                save(wsDb, spId, compositeId, {
                  type: 'course',
                  title: `复合题卷 ${runRow.spec_id}`,
                  stemMd: questionNodes.map((q) => q.questionObj.stemMd).join('\n\n'),
                  manifest: { items: questionNodes.map((q, idx) => ({ id: `slot_${idx}`, entityId: q.origin.parentEntityId, order: idx + 1 })) },
                });
              }
              return compositeId;
            })();

    const lockId = `lock_${runRow.run_id}`;
    const weights = distributeEqualWeights(questionNodes.length);
    fastLockSnapshot(wsDb, spId, primaryParentEntity, lockId, weights);
    const conceptIds = prep(wsDb, 'SELECT concept FROM lock_concepts WHERE lock_id=? ORDER BY concept')
      .all(lockId).map(({ concept }) => concept);

    let cohortId = null;
    let cohortReleased = true;
    let rollupPolicy = 'latest_attempt';
    const rawPolicyMode = runJson?.policy?.rollupMode ?? runJson?.rollupPolicy;
    if (['first_attempt', 'latest_attempt', 'best_attempt', 'first_pre_reveal'].includes(rawPolicyMode)) rollupPolicy = rawPolicyMode;
    else if (hla?.source_type === 'course' && hla?.feedback_mode === 'per_question') rollupPolicy = 'first_pre_reveal';

    if (hla?.source_type === 'assignment' && hla.assignment_id) {
      cohortId = `cohort_${hla.assignment_id}`;
      const asg = assignmentsById.get(`${runRow.namespace_id}\0${hla.assignment_id}`);
      const pol = assignmentPolicies.get(`${runRow.namespace_id}\0${hla.assignment_id}`);
      cohortReleased = pol ? pol.answer_release === 'on_submit' : true;
      const dueMs = asg?.due_at && Number.isFinite(Date.parse(asg.due_at)) ? Date.parse(asg.due_at) : null;
      if (!prep(wsDb, 'SELECT 1 FROM cohort_sessions WHERE cohort_id=?').get(cohortId)) {
        prep(wsDb, 'INSERT INTO cohort_sessions(cohort_id,space_id,lock_id,entity_id,policy_json,released,deadline_ms) VALUES(?,?,?,?,?,?,?)').run(
          cohortId,
          spId,
          lockId,
          primaryParentEntity,
          JSON.stringify({ versionBinding: 'snapshot_lock', disclosure: pol?.answer_release === 'after_due' ? 'on_cohort_release' : 'on_submit', aiAssistance: 'closed_book_disabled', rollupPolicy, ...(asg?.title ? { title: asg.title } : {}) }),
          cohortReleased ? 1 : 0,
          dueMs,
        );
      }
    }

    const nodeIdxMap = new Map(questionNodes.map((q, idx) => [q.nodeId, idx]));
    const subAudit = subAudForRun.get(runRow.namespace_id, runRow.run_id) ?? null;
    const isSubmitted = Boolean(hla?.submitted_at || subAudit || runRow.status === 'settled');

    let reviewReleasedByObs = false;
    let runExposure = 0;
    for (const fj of facts) {
      if (fj.kind === 'observation') {
        if (fj.observationType === 'review_toggle' && fj.meta?.reviewReleased === true) reviewReleasedByObs = true;
        if (['hint_viewed', 'answer_revealed', 'reference_revealed'].includes(fj.observationType)) runExposure = Math.max(runExposure, 2);
      }
    }

    const hintsBySlot = new Map();
    const reflectionsBySlot = new Map();
    for (const lm of lmForRun.all(runRow.namespace_id, runRow.run_id)) {
      const slotIdx = nodeIdxMap.get(lm.node_id) ?? 0;
      const mj = decodeEventJson(lm.metadata_json);
      const hUsed = Array.isArray(mj.hints_used) ? mj.hints_used.length : Number(mj.hints_used ?? mj.hintsUsed ?? 0);
      if (hUsed > 0) {
        hintsBySlot.set(slotIdx, hUsed);
        runExposure = Math.max(runExposure, 2);
      }
      if (Array.isArray(mj.reflections) && mj.reflections.length > 0) reflectionsBySlot.set(slotIdx, mj.reflections);
      recordMapped('ownclass.db', 'host_legacy_response_metadata', `${lm.namespace_id}:${lm.run_id}:${lm.node_id}`, 'causal_events', `${runRow.run_id}:slot:${slotIdx}`, 'HINTS_AND_REFLECTIONS');
    }

    const qLearningList = qlForRun.all(runRow.namespace_id, runRow.run_id);
    const qLearnBySlot = new Map();
    for (const ql of qLearningList) {
      const slotIdx = nodeIdxMap.get(ql.node_id) ?? 0;
      qLearnBySlot.set(slotIdx, ql);
      recordMapped('ownclass.db', 'host_question_learning', `${ql.namespace_id}:${ql.run_id}:${ql.node_id}`, 'participant_draft_meta', `${runRow.run_id}:${slotIdx}`, 'DRAFT_LEARNING_META');
    }

    let runFocusSec = 0;
    for (const fr of lfForRun.all(runRow.namespace_id, runRow.run_id)) {
      runFocusSec += Number(fr.active_sec ?? 0);
      recordMapped('ownclass.db', 'host_legacy_run_focus', `${fr.namespace_id}:${fr.run_id}`, 'participant_draft_meta', runRow.run_id, 'LEGACY_RUN_FOCUS');
    }

    const draftRows = draftsForRun.all(runRow.namespace_id, runRow.run_id);
    const hasAnyWork = facts.length > 0 || draftRows.length > 0 || qLearningList.length > 0 || Boolean(hla?.started_at);
    const effectivePublished = cohortReleased || reviewReleasedByObs;
    const slotsState = questionNodes.map((qn) => ({ kind: qn.gradingKind, epoch: 0, bp: null, unlocked: false, submitted: false, needs_human_recheck: false }));
    const targetKey = JSON.stringify([spId, studentPid, primaryParentEntity]);

    prep(wsDb, 'INSERT INTO run_order(rid) VALUES(?)').run(runRow.run_id);
    prep(wsDb, 'INSERT INTO oc_runs(id,space,student,lock,target,state,score,cohort_id,deadline_override_ms) VALUES(?,?,?,?,?,?,NULL,?,NULL)').run(
      runRow.run_id,
      spId,
      studentPid,
      lockId,
      targetKey,
      JSON.stringify({ phase: 'NOT_STARTED', published: effectivePublished, exposure: runExposure, slots: slotsState }),
      cohortId,
    );
    for (const qn of questionNodes) {
      const depTarget = JSON.stringify([spId, studentPid, qn.origin.parentEntityId]);
      prep(wsDb, 'INSERT OR IGNORE INTO oc_deps(run,target) VALUES(?,?)').run(runRow.run_id, depTarget);
      prep(wsDb, "INSERT OR IGNORE INTO oc_views(target,v,applied,body) VALUES(?,0,0,'[]')").run(depTarget);
    }
    prep(wsDb, 'INSERT OR IGNORE INTO oc_deps(run,target) VALUES(?,?)').run(runRow.run_id, targetKey);
    prep(wsDb, "INSERT OR IGNORE INTO oc_views(target,v,applied,body) VALUES(?,0,0,'[]')").run(targetKey);
    prep(wsDb, 'INSERT OR REPLACE INTO run_lineage(run_id,space_id,principal_id,parent_entity_id,source_run_id,attempt_ordinal,rollup_policy) VALUES(?,?,?,?,?,?,?)').run(
      runRow.run_id,
      spId,
      studentPid,
      primaryParentEntity,
      null,
      Number(hla?.attempt_no ?? 1),
      rollupPolicy,
    );

    for (let slotIdx = 0; slotIdx < questionNodes.length; slotIdx += 1) {
      const ql = qLearnBySlot.get(slotIdx);
      const slotDrafts = draftRows.filter((d) => (nodeIdxMap.get(d.node_id) ?? 0) === slotIdx);
      const draftText = slotDrafts.length > 0 ? slotDrafts[0].value_json : null;
      const answeredOnce = ql ? Number(ql.answered_once ?? 0) : slotDrafts.length > 0 ? 1 : 0;
      const changeCount = ql ? (ql.change_count === null ? null : Number(ql.change_count)) : 0;
      const studentFlag = ql?.student_flag === 'unsure' || ql?.student_flag === 'confident' ? ql.student_flag : null;
      const activeSec = Number(ql?.active_sec ?? 0) + (slotIdx === 0 ? runFocusSec : 0);
      prep(wsDb, 'INSERT OR REPLACE INTO participant_draft_meta(run,slot,answered_once,change_count,student_flag,active_sec,last_answer_hash) VALUES(?,?,?,?,?,?,?)').run(
        runRow.run_id,
        slotIdx,
        answeredOnce ? 1 : 0,
        changeCount,
        studentFlag,
        activeSec,
        draftText ? sha256Hex(draftText) : null,
      );
      if (slotDrafts.length > 0) {
        prep(wsDb, 'INSERT OR REPLACE INTO oc_pages(run,slot,layer,rev,content) VALUES(?,?,?,?,?)').run(runRow.run_id, slotIdx, 'exam', slotDrafts[0].revision, draftText);
        for (const sd of slotDrafts) recordMapped('ownclass.db', 'host_learning_answer_drafts', `${sd.namespace_id}:${sd.run_id}:${sd.node_id}:${sd.slot_id}`, 'oc_pages', `${runRow.run_id}:${slotIdx}:exam`, 'ANSWER_DRAFT');
      }
    }

    const hasScratchAnnSlot = new Set();
    for (const na of nodeAnnForRun.all(runRow.run_id)) {
      const slotIdx = nodeIdxMap.get(na.node_id) ?? 0;
      const isScratch = String(na.scope_key ?? '').endsWith('|scratch');
      const targetLayer = isScratch ? 'round' : 'exam';
      if (isScratch) hasScratchAnnSlot.add(slotIdx);
      prep(wsDb, 'INSERT OR REPLACE INTO oc_pages(run,slot,layer,rev,content) VALUES(?,?,?,?,?)').run(runRow.run_id, slotIdx, targetLayer, Math.max(1, Number(na.revision ?? 1)), na.draft_json);
      recordMapped('ownclass.annotation.db', 'node_annotations', na.scope_key, 'oc_pages', `${runRow.run_id}:${slotIdx}:${targetLayer}`, isScratch ? 'ANNOTATION_SCRATCH' : 'ANNOTATION_FORMAL');
    }
    if (nativeScratchForRun) {
      for (const nsRow of nativeScratchForRun.all(runRow.namespace_id, runRow.run_id)) {
        const slotIdx = nodeIdxMap.get(nsRow.node_id) ?? 0;
        const pkStr = `${nsRow.namespace_id}:${nsRow.run_id}:${nsRow.node_id}:${nsRow.operation_id}:${nsRow.command_hash}`;
        let parsedScratch = null;
        try { parsedScratch = JSON.parse(nsRow.scratch_json); } catch { parsedScratch = null; }
        if (parsedScratch?.state === 'frozen' && parsedScratch.document && !hasScratchAnnSlot.has(slotIdx)) {
          prep(wsDb, 'INSERT OR REPLACE INTO oc_pages(run,slot,layer,rev,content) VALUES(?,?,?,?,?)').run(
            runRow.run_id,
            slotIdx,
            'round',
            Math.max(1, Number(parsedScratch.revision ?? 1)),
            JSON.stringify(parsedScratch.document),
          );
          hasScratchAnnSlot.add(slotIdx);
        }
        recordMapped('ownclass.db', 'host_native_submission_scratch', pkStr, 'oc_pages', `${runRow.run_id}:${slotIdx}:round`, 'NATIVE_SUBMISSION_SCRATCH');
      }
    }
    for (const ha of histAnnForRun.all(runRow.run_id)) {
      const layer = ha.phase === 'correction' ? 'red' : 'exam';
      prep(wsDb, 'INSERT OR REPLACE INTO oc_pages(run,slot,layer,rev,content) VALUES(?,?,?,?,?)').run(runRow.run_id, 0, layer, 1, ha.evidence_json);
      recordMapped('ownclass.annotation.db', 'historical_node_annotations', `${ha.scope_key}:${ha.phase}`, 'oc_pages', `${runRow.run_id}:0:${layer}`, 'HISTORICAL_ANNOTATION');
    }
    const copyInkPair = (artifactId, rev, tag) => {
      putPrincipalArtifact(studentPid, spId, `${tag}:${artifactId}:r${rev}`, join(resolvedSource, 'blobs', `${artifactId}.r${rev}.json.gz`));
      const pngPath = join(resolvedSource, 'blobs', `${artifactId}.r${rev}.png`);
      if (existsSync(pngPath)) putPrincipalArtifact(studentPid, spId, `${tag}_png:${artifactId}:r${rev}`, pngPath);
    };
    for (const fi of frzInkForRun.all(runRow.namespace_id, runRow.run_id)) {
      copyInkPair(fi.artifact_id, fi.revision, 'frozen_ink');
      recordMapped('ownclass.db', 'host_frozen_draft_ink', `${fi.namespace_id}:${fi.run_id}:${fi.artifact_id}:${fi.revision}`, 'private_files', studentPid, 'FROZEN_DRAFT_INK');
    }
    for (const se of subEvForRun.all(runRow.namespace_id, runRow.run_id)) {
      const ref = se.ink_ref_json ? JSON.parse(se.ink_ref_json) : null;
      if (ref?.artifactId && ref?.revision) copyInkPair(ref.artifactId, ref.revision, 'sub_ev');
      recordMapped('ownclass.db', 'host_submitted_evidence', `${se.namespace_id}:${se.run_id}:${se.node_id}:${se.delivery_id}`, 'private_files', studentPid, 'SUBMITTED_EVIDENCE');
    }

    const deliverySeqByFactId = new Map();
    const latestAttemptSeqBySlot = new Map();
    const attemptEpochCounterBySlot = new Map();

    for (const fj of facts) {
      const occurredMs = Date.parse(fj.recordedAt);
      const slotIdx = nodeIdxMap.get(fj.nodeId) ?? 0;

      if (fj.kind === 'delivery') {
        const curEpoch = attemptEpochCounterBySlot.get(slotIdx) ?? 0;
        attemptEpochCounterBySlot.set(slotIdx, curEpoch + 1);
        slotsState[slotIdx].submitted = true;
        slotsState[slotIdx].epoch = curEpoch;
        const ql = qLearnBySlot.get(slotIdx);
        const flag = ql?.student_flag === 'unsure' || ql?.student_flag === 'confident' ? ql.student_flag : null;
        const expLevel = fj.isPostReveal === true || (hintsBySlot.get(slotIdx) ?? 0) > 0 ? 2 : 0;
        runExposure = Math.max(runExposure, expLevel);

        if (!Array.isArray(fj.entries)) throw new Error('EVENT_SHAPE');
        for (const entry of fj.entries) {
          const artRef = entry?.payload?.kind === 'artifact_ref' ? entry.payload.ref ?? entry.payload.artifactRef : null;
          if (artRef?.artifactId && artRef?.revision) copyInkPair(artRef.artifactId, artRef.revision, 'fact_ink');
        }

        const skel = buildSkeleton({ kind: 'Attempt', spaceId: spId, slot: slotIdx, errataEpoch: curEpoch, envelope: { authority: 'student', exposure: expLevel, ai: 0, container: hla?.source_type ?? 'assignment', studentFlag: flag } });
        const seq = appendImported(wsDb, {
          eventId: `mig_att:${fj.factId}`,
          lockId,
          conceptIds,
          spaceId: spId,
          actorRole: 'student',
          errataEpoch: curEpoch,
          occurred: occurredMs,
          bp: null,
          skeleton: skel,
          payload: JSON.stringify({ entries: fj.entries, activeSec: ql?.active_sec ?? null, changeCount: ql ? ql.change_count : null }),
        });
        prep(wsDb, 'INSERT INTO event_links(seq,run,actor) VALUES(?,?,?)').run(seq, runRow.run_id, studentPid);
        prep(wsDb, 'INSERT INTO oc_marks(run,seq,slot,attempt,epoch,human) VALUES(?,?,?,NULL,?,0)').run(runRow.run_id, seq, slotIdx, curEpoch);
        deliverySeqByFactId.set(fj.factId, { seq, slotIdx, epoch: curEpoch, nodeId: fj.nodeId, entries: fj.entries });
        latestAttemptSeqBySlot.set(slotIdx, { seq, epoch: curEpoch });
        recordMapped('ownclass.db', 'facts', fj.factId, 'causal_events', String(seq), 'FACT_ATTEMPT');
      } else if (fj.kind === 'verdict') {
        const delivInfo = deliverySeqByFactId.get(fj.target?.deliveryId);
        if (fj.target?.scope === 'slot' && (
          !delivInfo || (fj.nodeId !== undefined && fj.nodeId !== delivInfo.nodeId) ||
          !delivInfo.entries.some((entry) => entry.slotId === fj.target.slotId)
        )) throw new Error('EVENT_CONFLICT');
        const rawRatio = typeof fj.score === 'number' ? fj.score : fj.outcome === 'correct' ? 1 : fj.outcome === 'incorrect' ? 0 : null;
        const bp = rawRatio !== null ? Math.max(0, Math.min(10000, Math.round(rawRatio * 10000))) : null;
        const isSelf = fj.isSelfAuthored === true || fj.lane === 'self';
        const isManual = !isSelf && (fj.lane === 'manual' || fj.actorKind === 'human');

        if (delivInfo && slotsState[delivInfo.slotIdx] && bp !== null) {
          if (isSelf) {
            const skel = buildSkeleton({ kind: 'EvaluateSelf', spaceId: spId, slot: delivInfo.slotIdx, errataEpoch: delivInfo.epoch, graderId: 'ownclass.student-self-review', ruleVersion: DETERMINISTIC_RULE_VERSION, parentSeqs: [delivInfo.seq], envelope: { authority: 'student', exposure: 2, ai: 0, container: hla?.source_type ?? 'assignment' } });
            const seq = appendImported(wsDb, {
              eventId: `mig_self:${fj.factId}`, lockId, spaceId: spId, conceptIds, actorRole: 'student',
              errataEpoch: delivInfo.epoch, graderId: skel.graderId, ruleVersion: skel.ruleVersion, occurred: occurredMs, bp, skeleton: skel,
              payload: JSON.stringify({ selfReviewBp: bp }),
            });
            prep(wsDb, 'INSERT INTO event_links(seq,run,actor) VALUES(?,?,?)').run(seq, runRow.run_id, studentPid);
            prep(wsDb, 'INSERT INTO slot_self_reviews(event_seq,run_id,slot,attempt_seq,bp) VALUES(?,?,?,?,?)').run(seq, runRow.run_id, delivInfo.slotIdx, delivInfo.seq, bp);
            recordMapped('ownclass.db', 'facts', fj.factId, 'slot_self_reviews', String(seq), 'FACT_SELF_VERDICT');
          } else {
            slotsState[delivInfo.slotIdx].bp = bp;
            if (!isSubmitted) slotsState[delivInfo.slotIdx].unlocked = true;
            const skel = buildSkeleton({ kind: 'Evaluate', spaceId: spId, slot: delivInfo.slotIdx, errataEpoch: delivInfo.epoch, graderId: isManual ? 'ownclass.teacher-rubric' : DETERMINISTIC_GRADER_ID, ruleVersion: DETERMINISTIC_RULE_VERSION, parentSeqs: [delivInfo.seq], envelope: { authority: isManual ? 'teacher' : 'system', authorityWeight: isManual ? 9 : 5, exposure: runExposure, ai: 0, container: hla?.source_type ?? 'assignment' } });
            const seq = appendImported(wsDb, {
              eventId: `mig_eval:${fj.factId}`, lockId, spaceId: spId, conceptIds, actorRole: isManual ? 'teacher' : 'system',
              errataEpoch: delivInfo.epoch, graderId: skel.graderId, ruleVersion: skel.ruleVersion, occurred: occurredMs, bp, skeleton: skel,
              payload: JSON.stringify({ outcome: fj.outcome, diagnostics: fj.diagnosticTags ?? [] }),
            });
            prep(wsDb, 'INSERT INTO event_links(seq,run,actor) VALUES(?,?,?)').run(seq, runRow.run_id, studentPid);
            prep(wsDb, 'INSERT INTO oc_marks(run,seq,slot,attempt,epoch,human) VALUES(?,?,?,?,?,?)').run(runRow.run_id, seq, delivInfo.slotIdx, delivInfo.seq, delivInfo.epoch, isManual ? 1 : 0);
            recordMapped('ownclass.db', 'facts', fj.factId, 'causal_events', String(seq), 'FACT_VERDICT');
          }
        } else {
          recordMapped('ownclass.db', 'facts', fj.factId, 'causal_events', runRow.run_id, 'FACT_PENDING_VERDICT');
        }
      } else {
        const skel = buildSkeleton({ kind: fj.observationType === 'review_toggle' ? 'Govern' : 'ObserveAid', spaceId: spId, envelope: { authority: 'system', exposure: runExposure, ai: 0, container: hla?.source_type ?? 'assignment' } });
        const seq = appendImported(wsDb, {
          eventId: `mig_obs:${fj.factId}`, lockId, spaceId: spId, conceptIds, actorRole: 'system', occurred: occurredMs, bp: null, skeleton: skel,
          payload: JSON.stringify({ observationType: fj.observationType }),
        });
        prep(wsDb, 'INSERT INTO event_links(seq,run,actor) VALUES(?,?,?)').run(seq, runRow.run_id, studentPid);
        recordMapped('ownclass.db', 'facts', fj.factId, 'causal_events', String(seq), 'FACT_OBSERVATION');
      }
    }

    for (const rr of rubForRun.all(runRow.namespace_id, runRow.run_id)) {
      const slotIdx = nodeIdxMap.get(rr.node_id) ?? 0;
      const occurred = Date.parse(rr.updated_at);
      let attInfo = latestAttemptSeqBySlot.get(slotIdx);
      if (!attInfo) {
        const aSeq = appendImported(wsDb, {
          eventId: `mig_rub_att:${runRow.run_id}:${slotIdx}`, lockId, spaceId: spId, conceptIds, actorRole: 'student', occurred, bp: null,
          skeleton: buildSkeleton({ kind: 'Attempt', spaceId: spId, slot: slotIdx, errataEpoch: 0 }),
          payload: JSON.stringify({ syntheticForRubric: true }),
        });
        prep(wsDb, 'INSERT INTO event_links(seq,run,actor) VALUES(?,?,?)').run(aSeq, runRow.run_id, studentPid);
        prep(wsDb, 'INSERT INTO oc_marks(run,seq,slot,attempt,epoch,human) VALUES(?,?,?,NULL,0,0)').run(runRow.run_id, aSeq, slotIdx);
        attInfo = { seq: aSeq, epoch: 0 };
        latestAttemptSeqBySlot.set(slotIdx, attInfo);
        slotsState[slotIdx].submitted = true;
      }
      if (rr.final_json) {
        const fj = decodeEventJson(rr.final_json);
        const ratio = typeof fj.scoreRatio === 'number' ? fj.scoreRatio : typeof fj.maxScore === 'number' && fj.maxScore > 0 && typeof fj.score === 'number' ? fj.score / fj.maxScore : typeof fj.score === 'number' && fj.score <= 1 ? fj.score : 1;
        const bp = Math.max(0, Math.min(10000, Math.round(ratio * 10000)));
        slotsState[slotIdx].bp = bp;
        const skelE = buildSkeleton({ kind: 'Evaluate', spaceId: spId, slot: slotIdx, errataEpoch: attInfo.epoch, graderId: 'ownclass.teacher-rubric', ruleVersion: DETERMINISTIC_RULE_VERSION, parentSeqs: [attInfo.seq], envelope: { authority: 'teacher', authorityWeight: 9, exposure: runExposure, ai: 0, container: 'assignment' } });
        const eSeq = appendImported(wsDb, {
          eventId: `mig_rub_final:${runRow.run_id}:${rr.node_id}`, lockId, spaceId: spId, conceptIds, actorRole: 'teacher',
          errataEpoch: attInfo.epoch, graderId: skelE.graderId, ruleVersion: skelE.ruleVersion, occurred, bp, skeleton: skelE,
          payload: rr.final_json,
        });
        prep(wsDb, 'INSERT INTO event_links(seq,run,actor) VALUES(?,?,?)').run(eSeq, runRow.run_id, studentPid);
        prep(wsDb, 'INSERT INTO oc_marks(run,seq,slot,attempt,epoch,human) VALUES(?,?,?,?,?,1)').run(runRow.run_id, eSeq, slotIdx, attInfo.seq, attInfo.epoch);
      }
      if (rr.self_json) {
        const sj = decodeEventJson(rr.self_json);
        const sBp = Math.max(0, Math.min(10000, Math.round((typeof sj.scoreRatio === 'number' ? sj.scoreRatio : sj.correct === true ? 1 : 0) * 10000)));
        const skeleton = buildSkeleton({
          kind: 'EvaluateSelf', spaceId: spId, slot: slotIdx, errataEpoch: attInfo.epoch,
          graderId: 'ownclass.student-self-review', ruleVersion: DETERMINISTIC_RULE_VERSION, parentSeqs: [attInfo.seq],
        });
        const sSeq = appendImported(wsDb, {
          eventId: `mig_rub_self:${runRow.run_id}:${rr.node_id}`, lockId, spaceId: spId, conceptIds, actorRole: 'student',
          errataEpoch: attInfo.epoch, graderId: skeleton.graderId, ruleVersion: skeleton.ruleVersion, occurred, bp: sBp, skeleton,
          payload: rr.self_json,
        });
        prep(wsDb, 'INSERT INTO event_links(seq,run,actor) VALUES(?,?,?)').run(sSeq, runRow.run_id, studentPid);
        prep(wsDb, 'INSERT INTO slot_self_reviews(event_seq,run_id,slot,attempt_seq,bp) VALUES(?,?,?,?,?)').run(sSeq, runRow.run_id, slotIdx, attInfo.seq, sBp);
      }
      recordMapped('ownclass.db', 'host_question_rubric_reviews', `${rr.namespace_id}:${rr.run_id}:${rr.node_id}`, 'causal_events', `${runRow.run_id}:${slotIdx}`, 'RUBRIC_REVIEW');
    }

    for (const [slotIdx, refs] of reflectionsBySlot.entries()) {
      for (const [rIdx, refObj] of refs.entries()) {
        // 旧反思表没有时间列。未封存时沿用迁入观察时间，不借用其他行的时间。
        const occurred = refObj?.sealedAt == null ? Date.now() : Date.parse(refObj.sealedAt);
        const seq = appendImported(wsDb, {
          eventId: `mig_ref:${runRow.run_id}:${slotIdx}:${rIdx}`, lockId, spaceId: spId, conceptIds, actorRole: 'student', occurred, bp: null,
          skeleton: buildSkeleton({ kind: 'Synthesize', spaceId: spId, slot: slotIdx, envelope: { authority: 'student', exposure: 2, ai: 0, container: 'reflection' } }),
          payload: JSON.stringify(refObj),
        });
        prep(wsDb, 'INSERT INTO event_links(seq,run,actor) VALUES(?,?,?)').run(seq, runRow.run_id, studentPid);
        prep(wsDb, 'INSERT INTO slot_reflections(event_seq,run_id,slot,stuck_at,error_cause,note_text) VALUES(?,?,?,?,?,?)').run(seq, runRow.run_id, slotIdx, String(refObj?.stuckAt ?? ''), String(refObj?.errorCause ?? ''), String(refObj?.note ?? refObj?.text ?? ''));
      }
    }

    for (const corr of corrForRun.all(runRow.namespace_id, runRow.run_id)) {
      const slotIdx = nodeIdxMap.get(corr.node_id) ?? 0;
      prep(wsDb, 'INSERT OR REPLACE INTO oc_pages(run,slot,layer,rev,content) VALUES(?,?,?,?,?)').run(runRow.run_id, slotIdx, 'red', Math.max(1, Number(corr.revision ?? 1)), corr.text);
      const seq = appendImported(wsDb, {
        eventId: `mig_corr:${runRow.run_id}:${corr.node_id}`, lockId, spaceId: spId, conceptIds, actorRole: 'student', occurred: Date.parse(corr.updated_at), bp: null,
        skeleton: buildSkeleton({ kind: 'Synthesize', spaceId: spId, slot: slotIdx, envelope: { authority: 'student', exposure: 2, ai: 0, container: 'reflection' } }),
        payload: JSON.stringify({ text: corr.text, stuckAt: corr.stuck_at, errorCause: corr.error_cause, noteBody: corr.note_body }),
      });
      prep(wsDb, 'INSERT INTO event_links(seq,run,actor) VALUES(?,?,?)').run(seq, runRow.run_id, studentPid);
      prep(wsDb, 'INSERT INTO slot_reflections(event_seq,run_id,slot,stuck_at,error_cause,note_text) VALUES(?,?,?,?,?,?)').run(seq, runRow.run_id, slotIdx, corr.stuck_at || '', corr.error_cause || '', corr.note_body ?? corr.text ?? '');
      recordMapped('ownclass.db', 'host_question_corrections', `${corr.namespace_id}:${corr.run_id}:${corr.node_id}`, 'slot_reflections', `${runRow.run_id}:${slotIdx}`, 'RED_PEN_CORRECTION');
    }

    if (isSubmitted) {
      const ts = Date.parse(hla?.submitted_at ?? runRow.created_at);
      for (let sIdx = 0; sIdx < slotsState.length; sIdx += 1) {
        if (!slotsState[sIdx].submitted) {
          const bSeq = appendImported(wsDb, {
            eventId: `mig_blank:${runRow.run_id}:${sIdx}`, lockId, spaceId: spId, conceptIds, actorRole: 'student', occurred: ts, bp: 0,
            skeleton: buildSkeleton({ kind: 'Attempt', spaceId: spId, slot: sIdx, errataEpoch: 0 }),
            payload: JSON.stringify({ blankSealed: true }),
          });
          prep(wsDb, 'INSERT INTO event_links(seq,run,actor) VALUES(?,?,?)').run(bSeq, runRow.run_id, studentPid);
          prep(wsDb, 'INSERT INTO oc_marks(run,seq,slot,attempt,epoch,human) VALUES(?,?,?,NULL,0,0)').run(runRow.run_id, bSeq, sIdx);
          const zSeq = appendImported(wsDb, {
            eventId: `mig_blank_eval:${runRow.run_id}:${sIdx}`, lockId, spaceId: spId, conceptIds, actorRole: 'system', occurred: ts, bp: 0,
            skeleton: buildSkeleton({ kind: 'Evaluate', spaceId: spId, slot: sIdx, errataEpoch: 0, parentSeqs: [bSeq] }),
            payload: JSON.stringify({ blankZero: true }),
          });
          prep(wsDb, 'INSERT INTO event_links(seq,run,actor) VALUES(?,?,?)').run(zSeq, runRow.run_id, studentPid);
          prep(wsDb, 'INSERT INTO oc_marks(run,seq,slot,attempt,epoch,human) VALUES(?,?,?,?,0,0)').run(runRow.run_id, zSeq, sIdx, bSeq);
          slotsState[sIdx].submitted = true;
          slotsState[sIdx].bp = 0;
        }
      }
    }

    const evalMarks = prep(wsDb, 'SELECT m.*, e.bp FROM oc_marks m JOIN causal_events e USING(seq) WHERE run=?').all(runRow.run_id).map((m) =>
      m.attempt === null ? { i: m.slot, seq: m.seq } : { i: m.slot, seq: m.seq, attempt: m.attempt, epoch: m.epoch, human: !!m.human, weight: m.human ? 9 : 1, bp: m.bp },
    );
    const selfReviewedSlots = new Set(
      prep(wsDb, 'SELECT DISTINCT slot FROM slot_self_reviews WHERE run_id=?').all(runRow.run_id).map((r) => r.slot),
    );
    const arb = reduce(weights, slotsState.map((s) => s.epoch), evalMarks, isSubmitted);
    const allSlotsResolved = slotsState.every(
      (s, idx) => s.bp !== null || selfReviewedSlots.has(idx) || questionNodes[idx]?.questionObj?.type === 'ordering',
    );
    const finalPhase = isSubmitted
      ? effectivePublished && allSlotsResolved
        ? 'RELEASED'
        : 'SUBMITTED_FROZEN'
      : hasAnyWork
        ? 'IN_PROGRESS'
        : 'NOT_STARTED';
    const finalScore = finalPhase === 'RELEASED' ? arb.score : null;

    prep(wsDb, 'UPDATE oc_runs SET state=?, score=? WHERE id=?').run(JSON.stringify({ phase: finalPhase, published: effectivePublished, exposure: runExposure, slots: slotsState }), finalScore, runRow.run_id);
    const depTargets = prep(wsDb, 'SELECT target FROM oc_deps WHERE run=?').all(runRow.run_id).map((r) => r.target);
    if (finalPhase === 'RELEASED') {
      if (cohortId) prep(wsDb, 'UPDATE cohort_sessions SET released=1 WHERE cohort_id=?').run(cohortId);
      for (const dt of depTargets) prep(wsDb, "INSERT INTO oc_views VALUES(?,1,0,'[]') ON CONFLICT(target) DO UPDATE SET v=v+1").run(dt);
      projections.bumpGapTargets(spId, studentPid, depTargets.map((dt) => JSON.parse(dt)[2]));
    } else {
      for (const dt of depTargets) prep(wsDb, 'INSERT OR IGNORE INTO pending_release_keys(run_id,space_id,principal_id,target_key) VALUES(?,?,?,?)').run(runRow.run_id, spId, studentPid, JSON.parse(dt)[2]);
    }

    recordMapped('ownclass.db', 'runs', runRow.run_id, 'oc_runs', runRow.run_id, `RUN_${finalPhase}`);
    if (hla) recordMapped('ownclass.db', 'host_learning_attempts', hla.run_id, 'run_lineage', runRow.run_id, 'DERIVED_ATTEMPT_LINEAGE');
    if (subAudit) recordMapped('ownclass.db', 'host_submission_audit', `${subAudit.namespace_id}:${subAudit.run_id}`, 'oc_runs', runRow.run_id, 'SUBMISSION_AUDIT');
  }

  for (const runRow of paginateByPk(mainRo, 'runs', ['run_id'], pageSize)) {
    runBatch.push(runRow);
    if (runBatch.length >= pageSize) {
      flushRunBatch(runBatch);
      runBatch = [];
    }
  }
  flushRunBatch(runBatch);

  // Streaming FK & orphan verification without full-table JS Maps
  transaction(wsDb, () => {
    for (const attRow of paginateByPk(mainRo, 'attempts', ['attempt_id'], pageSize)) {
      if (tombstonedRunIds.has(attRow.run_id)) recordTombstoned('ownclass.db', 'attempts', attRow.attempt_id);
      else if (!runExistsInSource.get(attRow.run_id)) failMigration('BROKEN_CORE_FOREIGN_KEY', `attempts ${attRow.attempt_id} -> missing run ${attRow.run_id}`);
      else recordMapped('ownclass.db', 'attempts', attRow.attempt_id, 'oc_marks', attRow.run_id, 'ATTEMPT_ENVELOPE');
    }
    for (const fRow of paginateByPk(mainRo, 'facts', ['fact_id'], pageSize)) {
      if (tombstonedRunIds.has(fRow.run_id)) recordTombstoned('ownclass.db', 'facts', fRow.fact_id);
      else if (!runExistsInSource.get(fRow.run_id)) failMigration('BROKEN_CORE_FOREIGN_KEY', `facts ${fRow.fact_id} -> missing run ${fRow.run_id}`);
    }

    const scanSidecarOrphans = (dbRef, dbLabel, tbl, pkCols, pkFn) => {
      for (const r of paginateByPk(dbRef, tbl, pkCols, pageSize)) {
        if (runExistsInSource.get(r.run_id)) continue;
        if (tombstones.erasedRuns.has(`${r.namespace_id}\0${r.run_id}`)) recordTombstoned(dbLabel, tbl, pkFn(r));
        else recordQuarantined(dbLabel, tbl, pkFn(r), 'ORPHAN_CACHE_MISSING_PARENT_RUN', r);
      }
    };
    scanSidecarOrphans(mainRo, 'ownclass.db', 'host_question_learning', ['namespace_id', 'run_id', 'node_id'], (r) => `${r.namespace_id}:${r.run_id}:${r.node_id}`);
    scanSidecarOrphans(mainRo, 'ownclass.db', 'host_legacy_response_metadata', ['namespace_id', 'run_id', 'node_id'], (r) => `${r.namespace_id}:${r.run_id}:${r.node_id}`);
    scanSidecarOrphans(mainRo, 'ownclass.db', 'host_legacy_run_focus', ['namespace_id', 'run_id'], (r) => `${r.namespace_id}:${r.run_id}`);
    scanSidecarOrphans(mainRo, 'ownclass.db', 'host_learning_answer_drafts', ['namespace_id', 'run_id', 'node_id', 'slot_id'], (r) => `${r.namespace_id}:${r.run_id}:${r.node_id}:${r.slot_id}`);
    scanSidecarOrphans(mainRo, 'ownclass.db', 'host_question_corrections', ['namespace_id', 'run_id', 'node_id'], (r) => `${r.namespace_id}:${r.run_id}:${r.node_id}`);
    scanSidecarOrphans(mainRo, 'ownclass.db', 'host_question_rubric_reviews', ['namespace_id', 'run_id', 'node_id'], (r) => `${r.namespace_id}:${r.run_id}:${r.node_id}`);
    scanSidecarOrphans(mainRo, 'ownclass.db', 'host_frozen_draft_ink', ['namespace_id', 'run_id', 'node_id', 'artifact_id', 'revision'], (r) => `${r.namespace_id}:${r.run_id}:${r.artifact_id}:${r.revision}`);
    scanSidecarOrphans(mainRo, 'ownclass.db', 'host_native_submission_scratch', ['namespace_id', 'run_id', 'node_id', 'operation_id', 'command_hash'], (r) => `${r.namespace_id}:${r.run_id}:${r.node_id}:${r.operation_id}:${r.command_hash}`);
    for (const asStu of paginateByPk(mainRo, 'host_assignment_students', ['namespace_id', 'assignment_id', 'student_id'], pageSize)) {
      const pk = `${asStu.namespace_id}:${asStu.assignment_id}:${asStu.student_id}`;
      if (tombstones.isSubjectRecordTombstoned(asStu.namespace_id, asStu.student_id, 0)) recordTombstoned('ownclass.db', 'host_assignment_students', pk);
      else recordMapped('ownclass.db', 'host_assignment_students', pk, 'cohort_sessions', `cohort_${asStu.assignment_id}`, 'ASSIGNMENT_ROSTER_STUDENT');
    }
    for (const cas of paginateByPk(mainRo, 'host_course_attempt_sources', ['run_id'], pageSize)) {
      if (tombstonedRunIds.has(cas.run_id)) recordTombstoned('ownclass.db', 'host_course_attempt_sources', cas.run_id);
      else if (runExistsInSource.get(cas.run_id)) recordMapped('ownclass.db', 'host_course_attempt_sources', cas.run_id, 'run_lineage', cas.run_id, 'COURSE_ATTEMPT_SOURCE');
      else recordQuarantined('ownclass.db', 'host_course_attempt_sources', cas.run_id, 'ORPHAN_COURSE_ATTEMPT_SOURCE', cas);
    }
    scanSidecarOrphans(annRo, 'ownclass.annotation.db', 'node_annotations', ['scope_key'], (r) => r.scope_key);
    scanSidecarOrphans(annRo, 'ownclass.annotation.db', 'historical_node_annotations', ['scope_key', 'phase'], (r) => `${r.scope_key}:${r.phase}`);

    for (const op of paginateByPk(mainRo, 'host_lesson_redo_operations', ['namespace_id', 'student_id', 'operation_id'], pageSize)) {
      if (prep(wsDb, 'SELECT 1 FROM oc_runs WHERE id=?').get(op.next_run_id)) {
        prep(wsDb, 'UPDATE run_lineage SET source_run_id=? WHERE run_id=?').run(op.previous_run_id, op.next_run_id);
        recordMapped('ownclass.db', 'host_lesson_redo_operations', `${op.namespace_id}:${op.operation_id}`, 'run_lineage', op.next_run_id, 'REDO_LINEAGE');
      } else {
        recordQuarantined('ownclass.db', 'host_lesson_redo_operations', `${op.namespace_id}:${op.operation_id}`, 'ORPHAN_REDO_OP', op);
      }
    }

    for (const le of paginateByPk(mainRo, 'host_lecture_events', ['namespace_id', 'student_id', 'lecture_id', 'event_id'], pageSize)) {
      const pid = legacySubjectToPrincipal.get(`${le.namespace_id}\0${le.student_id}`);
      const spId = nsToSpaceId.get(le.namespace_id) ?? le.namespace_id;
      if (!pid) {
        recordTombstoned('ownclass.db', 'host_lecture_events', `${le.namespace_id}:${le.student_id}:${le.event_id}`);
        continue;
      }
      let lockForEvent = prep(wsDb, 'SELECT lock_id FROM snapshot_locks WHERE space_id=? LIMIT 1').get(spId)?.lock_id;
      if (!lockForEvent && prep(wsDb, 'SELECT 1 FROM entities WHERE space_id=? AND id=?').get(spId, le.lecture_id)) {
        lockForEvent = `lock_lec_${le.lecture_id}`;
        lock(wsDb, spId, le.lecture_id, spId, lockForEvent, [10000], stores);
      }
      if (lockForEvent) {
        const payload = decodeEventJson(le.payload_json);
        if (payload?.lectureId !== undefined && payload.lectureId !== le.lecture_id) throw new Error('EVENT_CONFLICT');
        const seq = appendImported(wsDb, {
          eventId: importedEventId('mig_lec', 'ownclass.db', 'host_lecture_events', le.namespace_id, le.student_id, le.lecture_id, le.event_id),
          lockId: lockForEvent, spaceId: spId, conceptIds: [], actorRole: 'student', occurred: Date.parse(le.recorded_at), bp: null,
          skeleton: buildSkeleton({ kind: 'Consume', spaceId: spId, envelope: { authority: 'student', exposure: 0, ai: 0, container: 'lecture' } }),
          payload: le.payload_json,
        });
        recordMapped('ownclass.db', 'host_lecture_events', `${le.namespace_id}:${le.student_id}:${le.lecture_id}:${le.event_id}`, 'causal_events', String(seq), 'LECTURE_CONSUME');
      } else {
        recordQuarantined('ownclass.db', 'host_lecture_events', `${le.namespace_id}:${le.student_id}:${le.event_id}`, 'ORPHAN_LECTURE_EVENT', le);
      }
    }
  });
}

export function migrateCognitiveAndCalibrations(ctx, idState, assetState) {
  const { resolvedSource, cogRo, wsDb, stores, tombstones, pageSize, recordMapped, recordTombstoned, recordQuarantined } = ctx;
  const { nsToSpaceId, legacySubjectToPrincipal } = idState;
  const { mediaMap, putPrincipalArtifact } = assetState;

  const transcriptSplitCounts = { learning_report: 0, attempt_review: 0, teacher_rubric_proposal: 0, student_companion: 0 };
  const resolveCognitivePrincipal = (ns, opaqueOrStudentId) =>
    legacySubjectToPrincipal.get(`${ns}\0${opaqueOrStudentId}`) ??
    (tombstones.opaqueToStudent.has(`${ns}\0${opaqueOrStudentId}`) ? legacySubjectToPrincipal.get(`${ns}\0${tombstones.opaqueToStudent.get(`${ns}\0${opaqueOrStudentId}`)}`) : null);

  const ensureSpaceLockForPrincipal = (spId, pid) => {
    const existing =
      prep(wsDb, 'SELECT lock FROM oc_runs WHERE space=? AND student=? ORDER BY id LIMIT 1').get(spId, pid)?.lock ??
      prep(wsDb, 'SELECT lock_id FROM snapshot_locks WHERE space_id=? ORDER BY lock_id LIMIT 1').get(spId)?.lock_id;
    if (existing) return existing;
    const anchorEnt = `cog_anchor_${spId}`;
    if (!prep(wsDb, 'SELECT 1 FROM entities WHERE space_id=? AND id=?').get(spId, anchorEnt)) {
      save(wsDb, spId, anchorEnt, { type: 'memo', title: '认知校准锚点', stemMd: '认知校准锚点' });
    }
    const lid = `lock_cog_${spId}`;
    lock(wsDb, spId, anchorEnt, spId, lid, [10000], stores);
    return lid;
  };

  transaction(wsDb, () => {
    for (const tr of paginateByPk(cogRo, 'chat_session_transcripts', ['namespace_id', 'learner_opaque_id', 'transcript_id'], pageSize)) {
      if (tombstones.isSubjectRecordTombstoned(tr.namespace_id, tr.learner_opaque_id, tr.origin_erasure_seq)) {
        recordTombstoned('ownclass.cognitive.db', 'chat_session_transcripts', `${tr.namespace_id}:${tr.learner_opaque_id}:${tr.transcript_id}`);
        continue;
      }
      const pid = resolveCognitivePrincipal(tr.namespace_id, tr.learner_opaque_id);
      const spId = nsToSpaceId.get(tr.namespace_id) ?? tr.namespace_id;
      if (!pid) {
        recordQuarantined('ownclass.cognitive.db', 'chat_session_transcripts', `${tr.namespace_id}:${tr.learner_opaque_id}:${tr.transcript_id}`, 'ORPHAN_TRANSCRIPT_SUBJECT', tr);
        continue;
      }

      const parsed = decodeEventJson(tr.content_json);
      const category = classifyChatTranscript(tr.transcript_id, parsed);
      transcriptSplitCounts[category] += 1;
      const linkedRunId = parsed?.runId ?? parsed?.task?.runId ?? null;
      const authorRole = category === 'learning_report' || category === 'teacher_rubric_proposal' ? 'teacher' : 'student';

      const taskId = tr.transcript_id.startsWith('ai_task_') ? tr.transcript_id.slice('ai_task_'.length) : parsed?.taskId ?? null;
      if (taskId) {
        const matDir = join(resolvedSource, 'blobs', 'ai-task-materials', tr.namespace_id, taskId);
        const declaredMats = Array.isArray(parsed?.materials) ? parsed.materials : Array.isArray(parsed?.task?.materials) ? parsed.task.materials : [];
        for (const mat of declaredMats) {
          const fname = mat?.filename ?? (mat?.id ? `${mat.id}.png` : null);
          if (fname) putPrincipalArtifact(pid, spId, `ai_mat:${taskId}:${fname}`, join(matDir, fname));
        }
        if (declaredMats.length === 0 && existsSync(matDir)) {
          for (const fname of readdirSync(matDir).sort()) {
            const full = join(matDir, fname);
            if (lstatSync(full).isFile()) putPrincipalArtifact(pid, spId, `ai_mat:${taskId}:${fname}`, full);
          }
        }
      }

      const recId = `${spId}:${pid}:${tr.transcript_id}`;
      const source = { namespaceId: tr.namespace_id, learnerOpaqueId: tr.learner_opaque_id, transcriptId: tr.transcript_id };
      prep(wsDb, 'INSERT OR REPLACE INTO cognitive_records_v22(record_id,space_id,principal_id,category,run_id,author_role,body_json,created_at) VALUES(?,?,?,?,?,?,?,?)').run(recId, spId, pid, category, linkedRunId, authorRole, tr.content_json, tr.created_at);

      const lockForCog = ensureSpaceLockForPrincipal(spId, pid);
      if (category === 'learning_report') {
        const repEntId = `report_${sha256Hex(recId).slice(0, 16)}`;
        save(wsDb, spId, repEntId, { type: 'lecture', title: sanitizePublicMarkdown(parsed?.title ?? '教师签发学情报告', mediaMap), stemMd: sanitizePublicMarkdown(parsed?.markdown ?? parsed?.summary ?? '学情报告', mediaMap), reportPayload: parsed });
        appendImported(wsDb, {
          eventId: importedEventId('mig_rep', 'ownclass.cognitive.db', 'chat_session_transcripts', tr.namespace_id, tr.learner_opaque_id, tr.transcript_id),
          lockId: lockForCog, spaceId: spId, conceptIds: [], actorRole: 'teacher', occurred: Date.parse(tr.created_at), bp: null,
          skeleton: buildSkeleton({ kind: 'Synthesize', spaceId: spId, envelope: { authority: 'teacher', authorityWeight: 9, exposure: 0, ai: 0, container: 'report' } }),
          payload: tr.content_json,
        }, source);
      } else if (category === 'teacher_rubric_proposal') {
        prep(wsDb, 'INSERT OR REPLACE INTO staging_proposals_v22(key,id,space,run,suggestion) VALUES(?,?,?,?,?)').run(`prop_${sha256Hex(recId).slice(0, 24)}`, pid, spId, linkedRunId ?? '', tr.content_json);
      } else if (category === 'student_companion') {
        appendImported(wsDb, {
          eventId: importedEventId('mig_comp', 'ownclass.cognitive.db', 'chat_session_transcripts', tr.namespace_id, tr.learner_opaque_id, tr.transcript_id),
          lockId: lockForCog, spaceId: spId, conceptIds: [], actorRole: 'student', occurred: Date.parse(tr.created_at), bp: null,
          skeleton: buildSkeleton({ kind: 'ObserveAid', spaceId: spId, envelope: { authority: 'student', exposure: 1, ai: 1, container: 'ai_companion' } }),
          payload: tr.content_json,
        }, source);
      }
      recordMapped('ownclass.cognitive.db', 'chat_session_transcripts', `${tr.namespace_id}:${tr.learner_opaque_id}:${tr.transcript_id}`, 'cognitive_records_v22', recId, `CHAT_${category.toUpperCase()}`);
    }

    for (const mo of paginateByPk(cogRo, 'memory_user_overrides', ['namespace_id', 'learner_opaque_id', 'memory_id'], pageSize)) {
      if (tombstones.isSubjectRecordTombstoned(mo.namespace_id, mo.learner_opaque_id, mo.origin_erasure_seq)) {
        recordTombstoned('ownclass.cognitive.db', 'memory_user_overrides', `${mo.namespace_id}:${mo.learner_opaque_id}:${mo.memory_id}`);
        continue;
      }
      const pid = resolveCognitivePrincipal(mo.namespace_id, mo.learner_opaque_id);
      const spId = nsToSpaceId.get(mo.namespace_id) ?? mo.namespace_id;
      if (!pid) {
        recordQuarantined('ownclass.cognitive.db', 'memory_user_overrides', `${mo.namespace_id}:${mo.learner_opaque_id}:${mo.memory_id}`, 'ORPHAN_MEMORY_OVERRIDE', mo);
        continue;
      }
      const lockForCal = ensureSpaceLockForPrincipal(spId, pid);
      const action = mo.kind === 'user_delete_tombstone' ? 'shelved' : 'reactivate';
      const occ = Date.parse(mo.updated_at);
      const seq = appendImported(wsDb, {
        eventId: importedEventId('mig_mem_cal', 'ownclass.cognitive.db', 'memory_user_overrides', mo.namespace_id, mo.learner_opaque_id, mo.memory_id),
        lockId: lockForCal, spaceId: spId, conceptIds: [], actorRole: 'student', occurred: occ, bp: null,
        skeleton: buildSkeleton({ kind: 'Calibrate', spaceId: spId, envelope: { authority: 'student', exposure: 0, ai: 0, container: 'calibration' } }),
        payload: JSON.stringify({ memoryId: mo.memory_id, kind: mo.kind, editedContent: mo.edited_content }),
      });
      prep(wsDb, 'INSERT INTO learner_calibrations(event_seq,space_id,principal_id,target_key,target_event_seq,effective_occurred_at,action) VALUES(?,?,?,?,NULL,?,?)').run(seq, spId, pid, `memory:${mo.memory_id}`, occ, action);
      recordMapped('ownclass.cognitive.db', 'memory_user_overrides', `${mo.namespace_id}:${mo.learner_opaque_id}:${mo.memory_id}`, 'learner_calibrations', String(seq), 'CALIBRATE_MEMORY_OVERRIDE');
    }

    for (const sr of paginateByPk(cogRo, 'study_schedule_records', ['namespace_id', 'learner_opaque_id', 'schedule_id'], pageSize)) {
      if (tombstones.isSubjectRecordTombstoned(sr.namespace_id, sr.learner_opaque_id, sr.origin_erasure_seq)) {
        recordTombstoned('ownclass.cognitive.db', 'study_schedule_records', `${sr.namespace_id}:${sr.learner_opaque_id}:${sr.schedule_id}`);
        continue;
      }
      const pid = resolveCognitivePrincipal(sr.namespace_id, sr.learner_opaque_id);
      const spId = nsToSpaceId.get(sr.namespace_id) ?? sr.namespace_id;
      if (!pid) {
        recordQuarantined('ownclass.cognitive.db', 'study_schedule_records', `${sr.namespace_id}:${sr.learner_opaque_id}:${sr.schedule_id}`, 'ORPHAN_SCHEDULE_RECORD', sr);
        continue;
      }
      const lockForCal = ensureSpaceLockForPrincipal(spId, pid);
      const action = sr.status === 'skipped' ? 'shelved' : 'reactivate';
      const occ = Date.parse(`${sr.study_day_key}T00:00:00.000Z`);
      const seq = appendImported(wsDb, {
        eventId: importedEventId('mig_sched_cal', 'ownclass.cognitive.db', 'study_schedule_records', sr.namespace_id, sr.learner_opaque_id, sr.schedule_id),
        lockId: lockForCal, spaceId: spId, conceptIds: [], actorRole: 'student', occurred: occ, bp: null,
        skeleton: buildSkeleton({ kind: 'Calibrate', spaceId: spId, envelope: { authority: 'student', exposure: 0, ai: 0, container: 'calibration' } }),
        payload: JSON.stringify({ scheduleId: sr.schedule_id, itemId: sr.item_id, status: sr.status, studyDayKey: sr.study_day_key }),
      });
      prep(wsDb, 'INSERT INTO learner_calibrations(event_seq,space_id,principal_id,target_key,target_event_seq,effective_occurred_at,action) VALUES(?,?,?,?,NULL,?,?)').run(seq, spId, pid, sr.item_id, occ, action);
      recordMapped('ownclass.cognitive.db', 'study_schedule_records', `${sr.namespace_id}:${sr.learner_opaque_id}:${sr.schedule_id}`, 'learner_calibrations', String(seq), `CALIBRATE_SCHEDULE_${sr.status.toUpperCase()}`);
    }

    for (const et of paginateByPk(cogRo, 'exploration_trails', ['namespace_id', 'learner_opaque_id', 'trail_id'], pageSize)) {
      if (tombstones.isSubjectRecordTombstoned(et.namespace_id, et.learner_opaque_id, et.origin_erasure_seq)) {
        recordTombstoned('ownclass.cognitive.db', 'exploration_trails', `${et.namespace_id}:${et.learner_opaque_id}:${et.trail_id}`);
        continue;
      }
      const pid = resolveCognitivePrincipal(et.namespace_id, et.learner_opaque_id);
      const spId = nsToSpaceId.get(et.namespace_id) ?? et.namespace_id;
      if (!pid) {
        recordQuarantined('ownclass.cognitive.db', 'exploration_trails', `${et.namespace_id}:${et.learner_opaque_id}:${et.trail_id}`, 'ORPHAN_EXPLORATION_TRAIL', et);
        continue;
      }
      const trail = decodeEventJson(et.trail_json);
      if (trail?.trailId !== undefined && trail.trailId !== et.trail_id) throw new Error('EVENT_CONFLICT');
      const lockForTr = ensureSpaceLockForPrincipal(spId, pid);
      const seq = appendImported(wsDb, {
        eventId: importedEventId('mig_trail', 'ownclass.cognitive.db', 'exploration_trails', et.namespace_id, et.learner_opaque_id, et.trail_id),
        lockId: lockForTr, spaceId: spId, conceptIds: [], actorRole: 'student', occurred: Date.parse(et.updated_at), bp: null,
        skeleton: buildSkeleton({ kind: 'Consume', spaceId: spId, envelope: { authority: 'student', exposure: 0, ai: 0, container: 'exploration' } }),
        payload: et.trail_json,
      });
      recordMapped('ownclass.cognitive.db', 'exploration_trails', `${et.namespace_id}:${et.learner_opaque_id}:${et.trail_id}`, 'causal_events', String(seq), 'EXPLORATION_CONSUME');
    }

    for (const pin of paginateByPk(cogRo, 'asset_pin_ledger', ['namespace_id', 'artifact_id', 'revision', 'pinned_by_run_id'], pageSize)) {
      const runRow = prep(wsDb, 'SELECT space, student FROM oc_runs WHERE id=?').get(pin.pinned_by_run_id);
      if (!runRow) {
        recordQuarantined('ownclass.cognitive.db', 'asset_pin_ledger', `${pin.namespace_id}:${pin.artifact_id}:${pin.revision}:${pin.pinned_by_run_id}`, 'ORPHAN_ASSET_PIN', pin);
        continue;
      }
      const gz = join(resolvedSource, 'blobs', `${pin.artifact_id}.r${pin.revision}.json.gz`);
      if (existsSync(gz)) {
        const pArt = putPrincipalArtifact(runRow.student, runRow.space, `pin:${pin.artifact_id}:r${pin.revision}`, gz);
        recordMapped('ownclass.cognitive.db', 'asset_pin_ledger', `${pin.namespace_id}:${pin.artifact_id}:${pin.revision}:${pin.pinned_by_run_id}`, 'private_files', pArt.fileKey, 'PINNED_ARTIFACT');
      } else {
        failMigration('MISSING_SOURCE_ARTIFACT', gz);
      }
    }
  });

  return { transcriptSplitCounts };
}
