import { ATTEMPT_TIME_UP_GRACE_SEC, selfReviewRecordSchema } from '@tutor/contract';
import { assignmentPreset } from '../apps/server/dist/assignment-service.js';
import { recoverAnswerDraft } from '../apps/server/dist/host-answer-drafts.js';
import {
  hostMemoOwnerKeyHash,
  nextHostMemoOriginErasureSeq,
  recordActiveHostMemoClientKey,
  recordHostMemoOwnerSequenceAtLeast,
} from '../apps/server/dist/host-memo-store.js';
import { restoreLegacyQuestionLearning, restoreLegacyRunFocus } from '../apps/server/dist/host-question-learning.js';
import { restoreSubmittedEvidence } from '../apps/server/dist/host-submitted-evidence.js';
import { restoreLegacyMemoSource } from './migrate-v2-assets.mjs';
import { HistoricalPaperError, publishHistoricalPaper } from './migrate-v2-history.mjs';
import { makeLegacyInkEvidenceReaders, readLegacyAnnotation } from './migrate-v2-ink-evidence.mjs';
import { decodeLegacyResponseAnswer, hasHandwritingOnlyAnswer, legacyResponseMetadata } from './migrate-v2-legacy-codecs.mjs';
import { hasTable, safeJsonParse, sha256Hex } from './migrate-v2-staging.mjs';

function historicalTiming(attempt) {
  const explicit = attempt.deadline_at;
  const limit = attempt.time_limit_sec;
  if (explicit == null && limit == null) return undefined;
  if (explicit == null && (!Number.isSafeInteger(limit) || limit <= 0)) throw new Error('Invalid historical time limit');
  const deadline = explicit == null ? Date.parse(attempt.started_at) + limit * 1000 : Date.parse(explicit);
  const grace = attempt.grace_period_sec ?? ATTEMPT_TIME_UP_GRACE_SEC;
  if (!Number.isFinite(deadline) || !Number.isSafeInteger(grace) || grace < 0) throw new Error('Invalid historical deadline or grace');
  return { mode: 'hard_deadline', fixedDeadlineAt: new Date(deadline).toISOString(), sharedClockScope: 'run', gracePeriodSeconds: grace };
}

export async function migrateLegacyAttempts({
  v2, v3db, server, source, nowIso, setSimIso, catalog, warnings, needsReview, quarantinedAttempts,
}) {
  const { studentNs, unitMeta, unitsByLecture, assignmentMeta } = catalog;
  const publishedCourseSpecs = new Set();
  const migratedPapers = new Map();
  const coordinates = Object.create(null);
  const legacyInk = makeLegacyInkEvidenceReaders(v2, source, hasTable);
  const v2Attempts = v2.prepare('SELECT * FROM attempts ORDER BY started_at ASC, id ASC').all();
  const getAttemptResponses = v2.prepare('SELECT * FROM responses WHERE attempt_id = ? ORDER BY rowid ASC');
  const insertAssignSpec = v3db.prepare('INSERT OR IGNORE INTO host_assignment_specs (namespace_id, spec_id, assignment_id) VALUES (?, ?, ?)');
  const insertAssignOrigin = v3db.prepare(
    `INSERT OR IGNORE INTO host_assignment_question_origins
     (namespace_id, spec_id, spec_version, node_id, unit_id, unit_title, question_id, source_spec_id, source_spec_version, source_revision, public_digest)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertLearningAttempt = v3db.prepare(
    `INSERT INTO host_learning_attempts (namespace_id, run_id, student_id, source_type, assignment_id, course_id, unit_id, started_at, submitted_at, attempt_no, feedback_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertCourseAttemptSrc = v3db.prepare(
    'INSERT OR IGNORE INTO host_course_attempt_sources (namespace_id, run_id, course_id, unit_id, lecture_id) VALUES (?, ?, ?, ?, ?)',
  );
  const insertWrongSource = v3db.prepare(
    `INSERT OR IGNORE INTO host_wrong_practice_sources
     (namespace_id, spec_id, node_id, question_key, unit_id, unit_title, source_revision, public_digest)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const usedAttemptNos = new Map();
  let migratedRuns = 0;
  let migratedAnsweredResponses = 0;
  let migratedManualVerdicts = 0;

  for (const att of v2Attempts) {
    const stu = studentNs.get(att.student_id);
    if (!stu) {
      warnings.push(`Attempt ${att.id} references unknown student ${att.student_id}; skipped.`);
      continue;
    }
    const { namespaceId: ns, teacherId } = stu;
    const responses = getAttemptResponses.all(att.id);
    const isSubmitted = att.status === 'submitted' || att.status === 'graded' || att.submitted_at != null;
    if (isSubmitted && responses.length === 0) {
      quarantinedAttempts.push(att.id);
      needsReview.push({ attemptId: att.id, reason: 'Submitted legacy attempt has no frozen question rows' });
      continue;
    }
    const feedbackMode = att.feedback_mode === 'per_question' ? 'per_question' : 'after_attempt';
    const teacherActor = {
      namespaceId: ns, principalId: teacherId, principalKind: 'human', auditPurpose: 'v2-migration', hostMeta: { role: 'teacher' },
    };

    const v3SourceType = att.source_type === 'assignment' ? 'assignment' : att.source_type === 'wrong' ? 'wrong' : 'course';
    const am = v3SourceType === 'assignment' ? assignmentMeta.get(att.assignment_id) : undefined;
    if (v3SourceType === 'assignment' && am?.namespaceId !== ns) {
      needsReview.push({ attemptId: att.id, reason: 'Assignment identity was not found in the learner namespace' });
      continue;
    }
    const resolvedCourseId = att.course_id ?? null;
    let uInfo = att.unit_id ? unitMeta.get(`${teacherId}\0${att.unit_id}`) : undefined;
    if (!uInfo && att.lecture_id) {
      const units = unitsByLecture.get(`${teacherId}\0${att.lecture_id}`) ?? [];
      uInfo = units.find((u) => !u.deletedAt) ?? units[0];
    }
    const resolvedUnitId = am?.v3UnitId ?? uInfo?.v3UnitId ?? null;
    const perQuestion = feedbackMode === 'per_question';
    let preset = assignmentPreset(perQuestion);
    if (v3SourceType !== 'assignment') {
      const resolved = server.handle.app.presets.get(perQuestion ? 'instant_practice' : 'timed_exam');
      if (!resolved.ok) throw new Error(resolved.error.message);
      preset = { ...resolved.value, startRunOverridableKeys: [...new Set([...resolved.value.startRunOverridableKeys, 'timing'])] };
    }
    let specId = (perQuestion ? am?.instantSpecId : am?.blindSpecId) ?? uInfo?.specId;
    let specVersion = am?.specVersion ?? uInfo?.specVersion;
    let paper;
    if (responses.length > 0) {
      const handwritingSlots = new Set(responses.filter((response) => response.ink_id != null &&
        (!isSubmitted && response.submitted_at == null
          || hasHandwritingOnlyAnswer(response, decodeLegacyResponseAnswer(response.answer_json)))).map((response) => response.id));
      try {
        paper = await publishHistoricalPaper(server.handle.app, teacherActor, att.id, responses, preset, att.unit_id ?? null, handwritingSlots);
      } catch (error) {
        if (!(error instanceof HistoricalPaperError)) throw error;
        quarantinedAttempts.push(att.id);
        for (const issue of error.issues) needsReview.push({ attemptId: att.id, ...issue });
        continue;
      }
      ({ specId, specVersion } = paper);
      for (const binding of paper.bindings.values()) {
        const boundUnit = binding.unitId ? unitMeta.get(`${teacherId}\0${binding.unitId}`) : undefined;
        const questionUnitId = boundUnit?.v3UnitId ?? binding.unitId;
        if (v3SourceType === 'wrong') {
          const identity = questionUnitId ? ['unit', questionUnitId, binding.questionId] : ['spec', specId, binding.nodeId];
          insertWrongSource.run(ns, specId, binding.nodeId, `source_${sha256Hex(JSON.stringify([ns, ...identity]))}`,
            questionUnitId, boundUnit?.title ?? null, binding.sourceRevision, binding.publicDigest);
        } else if (questionUnitId) {
          insertAssignOrigin.run(ns, specId, specVersion, binding.nodeId, questionUnitId, boundUnit?.title ?? questionUnitId,
            binding.questionId, null, null, binding.sourceRevision, binding.publicDigest);
        }
      }
      if (am) insertAssignSpec.run(ns, specId, am.assignmentId);
    } else if (uInfo && resolvedCourseId && !am && !perQuestion) {
      specId = `course_${sha256Hex(`${ns}:${resolvedCourseId}:${uInfo.v3UnitId}:${uInfo.specVersion}`)}`;
      if (!publishedCourseSpecs.has(`${ns}\0${specId}`)) {
        const published = await server.handle.app.compileAndPublish(teacherActor, {
          documentKind: 'ownclass.md-dsl', specId, specVersion, presetId: 'timed_exam', source: uInfo.markdown,
        });
        if (!published.ok) {
          needsReview.push({ attemptId: att.id, reason: published.error.message });
          continue;
        }
        publishedCourseSpecs.add(`${ns}\0${specId}`);
      }
    }
    if (!specId || !specVersion) {
      needsReview.push({ attemptId: att.id, reason: 'No source paper or unit could be identified' });
      continue;
    }

    const studentActor = {
      namespaceId: ns, principalId: att.student_id, learnerId: att.student_id,
      principalKind: 'human', auditPurpose: 'v2-migration', hostMeta: { role: 'student' },
    };
    let timing;
    try {
      timing = historicalTiming(att);
    } catch (error) {
      warnings.push(`Attempt ${att.id} timing needs review: ${error.message}`);
      continue;
    }
    setSimIso(att.started_at || nowIso);
    const started = await server.handle.app.kernel.startRun({
      actor: studentActor,
      operationId: `mig_start_${sha256Hex(JSON.stringify([ns, att.id]))}`,
      spec: { kind: 'registered', specId, specVersion },
      ...(timing ? { policyOverrides: { timing } } : {}),
      hostAnchor: { containerType: v3SourceType, containerId: am?.assignmentId ?? (resolvedCourseId || att.id) },
    });
    if (!started.ok) {
      warnings.push(`Attempt ${att.id} startRun failed: ${started.error.message}`);
      continue;
    }

    const runId = started.value.run.runId;
    coordinates[att.id] = { namespaceId: ns, runId,
      nodes: Object.fromEntries([...paper?.bindings ?? []].map(([responseId, binding]) => [responseId, binding.nodeId])) };
    if (paper) migratedPapers.set(att.id, { owner: att.student_id, runId, bindings: paper.bindings });
    migratedRuns += 1;
    restoreLegacyRunFocus(v3db, ns, runId, att.active_sec);

    const annotationRows = legacyInk.annotationRows(att.id);
    const responsesById = new Map(responses.map((response) => [response.id, response]));
    const annotationsByQuestionAndPhase = new Map();
    for (const row of annotationRows) {
      const key = JSON.stringify([row.question_id, row.phase]);
      const rows = annotationsByQuestionAndPhase.get(key) ?? [];
      rows.push(row);
      annotationsByQuestionAndPhase.set(key, rows);
    }
    for (const rows of annotationsByQuestionAndPhase.values()) {
      const [row] = rows;
      if (rows.length !== 1) {
        needsReview.push({ attemptId: att.id, questionId: row.question_id, reason: 'Multiple original annotation drafts for this question and phase' });
        continue;
      }
      const response = responsesById.get(row.question_revision_id);
      const binding = response && paper?.bindings.get(response.id);
      const restored = binding && row.question_id === binding.questionId ? readLegacyAnnotation(source, response, row) : null;
      if (!restored?.ok) {
        needsReview.push({ attemptId: att.id, questionId: row.question_id, annotationId: row.id,
          reason: restored?.reason ?? 'Annotation does not identify a uniquely mapped frozen response' });
        continue;
      }
      const { learnerOpaqueId } = started.value.run;
      const scopeKey = [ns, learnerOpaqueId, runId, binding.nodeId].join('|');
      server.annotationStore.restoreHistoricalAnnotation({ scopeKey, namespaceId: ns, learnerOpaqueId, runId, phase: row.phase,
        originErasureSeq: server.authorityStore.getLatestErasureSeq() + 1, evidence: restored.value });
    }

    const effectiveSubmittedAt = isSubmitted ? (att.submitted_at || att.frozen_at || att.last_activity_at || att.started_at || nowIso) : null;
    const sealed = new Set();
    const drafts = [];
    for (const r of responses) {
      const binding = paper.bindings.get(r.id);
      const { nodeId, slotId } = binding;
      restoreLegacyQuestionLearning(v3db, { namespaceId: ns, runId, nodeId }, {
        activeSec: r.active_sec, changeCount: r.change_count, studentFlag: r.student_flag, legacyMetadata: legacyResponseMetadata(r, legacyInk),
      });
      const answer = decodeLegacyResponseAnswer(r.answer_json);
      const submitted = r.submitted_at != null || (isSubmitted && !perQuestion);
      const recordedAt = r.submitted_at || effectiveSubmittedAt || att.last_activity_at || att.started_at || nowIso;
      const report = (reason) => needsReview.push({ attemptId: att.id, responseId: r.id, questionId: r.question_id, reason });
      if (!submitted && !isSubmitted) {
        const scratch = legacyInk.readScratchDraft(r);
        if (scratch?.ok) {
          const { learnerOpaqueId } = started.value.run;
          const { revision, document } = scratch.value;
          const saved = server.annotationStore.saveAnnotation({
            scopeKey: [ns, learnerOpaqueId, runId, nodeId, 'scratch'].join('|'),
            namespaceId: ns, runId, nodeId, learnerOpaqueId,
            originErasureSeq: server.authorityStore.getLatestErasureSeq() + 1,
            expectedRevision: revision - 1, initialRevision: revision - 1, payloadSchemaVersion: 1,
            mutationId: `mig_scratch_${sha256Hex(r.id)}`, draft: document, nowMs: Date.parse(recordedAt),
          });
          if (saved.status !== 'saved') report(`Scratch draft restore failed: ${saved.status}`);
        } else if (scratch) report(`Scratch draft needs review: ${scratch.reason}`);
        const handwriting = legacyInk.readHandwriting(r, null);
        if (handwriting?.ok) {
          const draftSavedAt = handwriting.savedAt ?? recordedAt;
          setSimIso(draftSavedAt);
          const frozenDraft = await server.handle.app.freezeArtifact(studentActor, 'ownclass.ink@1.0.0', handwriting.value);
          if (frozenDraft.ok) {
            drafts.push({ nodeId, slotId: `${slotId}__ink`, revision: handwriting.revision, recordedAt: draftSavedAt,
              value: JSON.stringify({ kind: 'frozen_ink_draft_v1', ref: frozenDraft.value }), frozenInk: true });
          } else report(`Handwriting draft needs review: ${frozenDraft.error.message}`);
        } else if (handwriting) report(`Handwriting draft needs review: ${handwriting.reason}`);
      }
      if (answer.kind === 'unreadable') { report('Invalid saved answer'); continue; }
      if (!submitted) {
        if (answer.value !== null) {
          drafts.push({ nodeId, slotId, value: answer.value,
            revision: Number.isSafeInteger(r.answer_revision) && r.answer_revision > 0 ? r.answer_revision : 1, recordedAt });
        }
        continue;
      }
      if (answer.kind === 'empty' && !hasHandwritingOnlyAnswer(r, answer)) {
        if (Number(r.answered) === 1) report('Submitted answer has neither text nor recorded handwriting');
        continue;
      }

      setSimIso(recordedAt);
      const ink = legacyInk.readHandwriting(r, recordedAt);
      const freezeInk = () => (ink?.ok ? server.handle.app.freezeArtifact(studentActor, 'ownclass.ink@1.0.0', ink.value) : undefined);
      let frozen;
      let payload;
      if (answer.kind === 'empty') {
        frozen = await freezeInk();
        if (!frozen?.ok) {
          report(`Submitted handwriting needs review: ${ink?.reason ?? frozen?.error.message}`);
          continue;
        }
        payload = { kind: 'artifact_ref', ref: frozen.value };
      } else {
        payload = { kind: 'scalar', value: answer.value };
      }
      const delivery = await server.handle.app.kernel.executeCommand(studentActor, {
        kind: 'submit_delivery', runId, nodeId, operationId: `mig_resp_${sha256Hex(r.id)}`,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId, payload }],
      });
      if (!delivery.ok) { report(`${delivery.error.code}: ${delivery.error.message}`); continue; }
      if (payload.kind === 'scalar') frozen = await freezeInk();
      const inkUnverified = ink !== null && !frozen?.ok;
      const scratch = legacyInk.readScratch(r);
      if (inkUnverified) report(`Submitted handwriting needs review: ${ink.reason ?? frozen?.error.message}`);
      if (scratch.state === 'missing' && scratch.reason) report(`Sealed scratch needs review: ${scratch.reason}`);
      restoreSubmittedEvidence(v3db, { namespaceId: ns, runId, nodeId }, delivery.value.fact.factId,
        { scratch, ...(payload.kind === 'scalar' && frozen?.ok ? { ink: frozen.value } : {}), inkUnverified });
      sealed.add(nodeId);
      migratedAnsweredResponses += 1;
      const target = { scope: 'slot', deliveryId: delivery.value.fact.factId, slotId, unitId: `auto_${slotId}` };
      async function restoreVerdict(actor, lane, good, details = {}) {
        const verdict = await server.handle.app.kernel.executeCommand(actor, {
          kind: 'record_verdict', action: 'assert', runId, target, lane, expectedRevision: 'append_only',
          operationId: `mig_${lane}_${sha256Hex(r.id)}`, outcome: good ? 'correct' : 'incorrect', score: good ? 1 : 0,
          ...details,
        });
        if (!verdict.ok) report(`${lane}: ${verdict.error.code} ${verdict.error.message}`);
        return verdict.ok;
      }
      if (r.auto_correct === 0 || r.auto_correct === 1) {
        if (r.grading_policy === 'manual_only' || r.grading_policy === 'reference_self') {
          report('Stored automatic result conflicts with the frozen grading policy');
        } else {
          const historicalEvaluator = { ...teacherActor, principalId: 'host.legacy-evaluator', principalKind: 'system' };
          await restoreVerdict(historicalEvaluator, 'auto', r.auto_correct === 1);
        }
      }
      if (r.self_review_verdict != null) {
        const review = selfReviewRecordSchema.safeParse({
          verdict: r.self_review_verdict, at: r.self_review_at, revision: r.self_review_revision,
        });
        if (r.grading_policy === 'reference_self' && review.success && Number.isFinite(Date.parse(review.data.at))) {
          setSimIso(review.data.at);
          await restoreVerdict(studentActor, 'self', review.data.verdict === 'correct', { grade: `legacy-self:${review.data.revision}` });
        } else report('Invalid frozen self-review record');
      }
      if (r.teacher_mark === 'correct' || r.teacher_mark === 'wrong') {
        setSimIso(recordedAt);
        const details = typeof r.teacher_comment === 'string' && r.teacher_comment.length > 0 ? { rationale: r.teacher_comment } : {};
        if (await restoreVerdict(teacherActor, 'manual', r.teacher_mark === 'correct', details)) migratedManualVerdicts += 1;
      } else if (r.final_correct != null && r.final_correct !== r.auto_correct) {
        report('Final result has no matching automatic or teacher verdict');
      }
    }

    if (isSubmitted) {
      setSimIso(effectiveSubmittedAt);
      for (const n of paper?.nodes ?? []) {
        if (sealed.has(n.nodeId)) continue;
        if (n.completionRole !== 'required' && n.completionRole !== 'conditional_required') continue;
        const blank = await server.handle.app.kernel.executeCommand(studentActor, {
          kind: 'submit_delivery', runId, nodeId: n.nodeId, operationId: `mig_blk_${sha256Hex(`${att.id}:${n.nodeId}`)}`,
          attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
          entries: [{ slotId: n.slots[0].slotId, payload: { kind: 'explicit_blank' } }],
        });
        if (!blank.ok) needsReview.push({ attemptId: att.id, nodeId: n.nodeId, reason: blank.error.message });
        else {
          const original = responses.find((response) => paper.bindings.get(response.id)?.nodeId === n.nodeId);
          if (original) restoreSubmittedEvidence(v3db, { namespaceId: ns, runId, nodeId: n.nodeId }, blank.value.fact.factId,
            { scratch: legacyInk.readScratch(original), inkUnverified: original.ink_id != null });
        }
      }
    }

    setSimIso(nowIso);
    server.authorityStore.recordRunOriginErasureSeq({ ...started.value.run, nowMs: Date.now() });
    if (isSubmitted && am?.answerRelease !== 'after_due') {
      const policyActor = {
        namespaceId: ns,
        principalId: v3SourceType === 'assignment' ? 'host.assignment-policy' : 'host.course-policy',
        principalKind: 'system',
        auditPurpose: 'v2-migration-release',
        hostMeta: { role: 'assignment-policy' },
      };
      const curBoot = await server.handle.app.kernel.engine.getAuthorizedRunBootstrap(policyActor, runId);
      if (curBoot.ok && curBoot.value.view.summary === undefined) {
        await server.handle.app.kernel.executeCommand(policyActor, {
          kind: 'update_runtime_override',
          runId,
          operationId: `mig_rel_${sha256Hex(att.id).slice(0, 20)}`,
          expectedPolicyRevision: curBoot.value.view.policyRevision,
          patch: { reviewReleased: true },
        });
      }
    }

    const effectiveCourseId = v3SourceType === 'wrong' ? null : resolvedCourseId;
    const effectiveUnitId = v3SourceType === 'wrong' ? null : resolvedUnitId;
    let attemptNo = Number.isSafeInteger(att.attempt_no) && att.attempt_no > 0 ? att.attempt_no : 1;
    const dedupKey =
      v3SourceType === 'assignment' && am
        ? `assignment\0${ns}\0${att.student_id}\0${am.assignmentId}`
        : v3SourceType === 'wrong'
          ? `wrong\0${ns}\0${att.student_id}`
          : effectiveCourseId && effectiveUnitId
            ? `course\0${ns}\0${att.student_id}\0${effectiveCourseId}\0${effectiveUnitId}`
            : null;
    if (dedupKey) {
      const usedSet = usedAttemptNos.get(dedupKey) ?? new Set();
      while (usedSet.has(attemptNo)) attemptNo += 1;
      usedSet.add(attemptNo);
      usedAttemptNos.set(dedupKey, usedSet);
    }

    insertLearningAttempt.run(ns, runId, att.student_id, v3SourceType, am?.assignmentId ?? null,
      effectiveCourseId, effectiveUnitId, att.started_at || nowIso,
      effectiveSubmittedAt, attemptNo, feedbackMode);

    for (const { nodeId, slotId, revision, value, recordedAt, frozenInk } of drafts) {
      recoverAnswerDraft(v3db, { namespaceId: ns, runId, nodeId, slotId }, { revision, value }, recordedAt, frozenInk);
    }

    // host_course_attempt_sources is strictly for `lesson` attempts (both course_id & lecture_id required)
    if (att.lecture_id && effectiveCourseId && effectiveUnitId) {
      insertCourseAttemptSrc.run(ns, runId, effectiveCourseId, effectiveUnitId, att.lecture_id);
    }
  }

  return { coordinates, migratedPapers, migratedRuns, migratedAnsweredResponses, migratedManualVerdicts };
}

export function migrateLegacyMemos({ v2, v3db, authorityDb, server, nowIso, studentNs, migratedPapers }) {
  const v2Memos = v2.prepare('SELECT * FROM memos WHERE deleted_at IS NULL ORDER BY student_id ASC, seq ASC').all();
  const insertMemo = v3db.prepare(
    `INSERT INTO host_memos (memo_id, namespace_id, owner_principal_id, run_id, node_id, content, tags_json, created_at, memo_seq, origin_erasure_seq, recorded_at_utc)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  let migratedMemos = 0;
  for (const m of v2Memos) {
    const stu = studentNs.get(m.student_id);
    if (!stu) continue;
    const ns = stu.namespaceId;
    const clientId = m.client_id || m.id;
    const ownerKeyHash = hostMemoOwnerKeyHash(ns, m.student_id);
    const originErasureSeq = nextHostMemoOriginErasureSeq(server.authorityStore.getLatestErasureSeq());
    const createdAt = m.created_at || nowIso;
    const recordedAt = m.recorded_at || createdAt;
    const { runId, nodeId, anchor, context, sourceUnavailable } = restoreLegacyMemoSource({
      owner: m.student_id, attemptId: m.anchor_attempt_id,
      anchor: safeJsonParse(m.anchor_json, null), context: safeJsonParse(m.context_json, null), papers: migratedPapers,
    });
    const tags = safeJsonParse(m.tags_json, []);
    const metadata = {
      clientId, seq: m.seq, parentMemoSeq: m.parent_memo_seq ?? null, context,
      deviceId: m.device_id ?? null, anchor, sourceUnavailable, tags: Array.isArray(tags) ? tags : [],
      source: m.source === 'agent' ? 'agent' : 'self', device: m.device || 'desktop', recordedAt,
      ...(m.kind !== 'text' && m.media_sha256 && m.media_format && m.media_bytes
        ? { memoMedia: { kind: m.kind, sha256: m.media_sha256, format: m.media_format, bytes: m.media_bytes, durationSec: m.kind === 'voice' ? (m.duration_sec ?? null) : null } }
        : {}),
    };
    insertMemo.run(m.id, ns, m.student_id, runId, nodeId, m.text ?? '', JSON.stringify(metadata), createdAt, m.seq, originErasureSeq, recordedAt);
    recordHostMemoOwnerSequenceAtLeast(v3db, ownerKeyHash, m.seq);
    recordActiveHostMemoClientKey(v3db, { clientId, ownerKeyHash, memoId: m.id, memoSeq: m.seq, originErasureSeq });
    recordActiveHostMemoClientKey(authorityDb, { clientId, ownerKeyHash, memoId: m.id, memoSeq: m.seq, originErasureSeq });
    recordHostMemoOwnerSequenceAtLeast(authorityDb, ownerKeyHash, m.seq);
    migratedMemos += 1;
  }

  let migratedMemoShares = 0;
  if (hasTable(v2, 'memo_shares')) {
    const insertMemoShare = v3db.prepare(
      'INSERT OR IGNORE INTO host_memo_shares (namespace_id, owner_principal_id, memo_id, teacher_id, shared_at) VALUES (?, ?, ?, ?, ?)',
    );
    for (const ms of v2.prepare('SELECT * FROM memo_shares').all()) {
      const stu = studentNs.get(ms.student_id);
      if (!stu) continue;
      insertMemoShare.run(stu.namespaceId, ms.student_id, ms.memo_id, ms.teacher_id, ms.created_at || nowIso);
      migratedMemoShares += 1;
    }
  }

  return { migratedMemos, migratedMemoShares };
}
