import type Database from 'better-sqlite3';
import type { ActorContext, ArtifactRef, NamespaceId, ProjectedView } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  LEARNING_PACK_MAX_BYTES, learningPackAliasOf, learningPackGoalPromptSlotKeyOf, learningPackJsonSchema, learningPackV2JsonSchema,
  renderLearningPackPrompt, type LearningPackExportRequest, type LearningPackPreviewData,
} from '@tutor/contract';
import { z } from 'zod';
import { buildAiPromptSettings } from './host-account-preferences.js';
import { publicStudentId } from './host-crypto-primitives.js';
import { ensureStageCSchema } from './host-stagec-kv.js';
import { submittedInkRefs } from './host-submitted-evidence.js';
import type { LearningPackZipEntry } from './learning-pack-zip.js';
import {
  collectInkFiles, collectMediaPackFiles, projectedDelivery, readInkEvidenceAsset,
  rewriteAndCollectMarkdownMedia, sameArtifactIdentity, type AssetCollectionOptions, type InkEvidenceAsset,
} from './learning-pack-ink-assets.js';
import {
  hasUnreconstructableJointEvaluation, parseLecture, projectAttempt, resolveSubmittedArtifactRef,
} from './learning-pack-projections.js';
import { buildSummary, renderQuestion, renderSummaryMarkdown, serializeLearningPack } from './learning-pack-renderers.js';
import {
  assignmentRowSchema, chargeLearningPackBudget, courseRowSchema, failure, hostLearningAttemptRowSchema, jsonFile,
  kvPrefRowSchema, lectureRowSchema, OVER_LIMIT_HINT, packFileBytes, parseJson, studentIdRowSchema,
  studentMetaSchema, studentRowSchema, uniqueInOrder, unitRowSchema, utf8,
  type AssignmentProjection, type AttemptProjection, type HostLearningAttempt, type LearningPackBuildMode,
  type LearningPackByteBudget, type LearningPackFailureResult, type LearningPackPreparationResult,
  type MissingPackAsset, type PackFile, type PreparedLearningPack, type QuestionProjection,
  type ResponseProjection, type Snapshot, type SnapshotFact, type SnapshotRun, type StudentProjection,
} from './learning-pack-types.js';

type StepResult<T> = { readonly ok: true; readonly value: T } | LearningPackFailureResult;

function lookupNullable<T>(map: ReadonlyMap<string, T>, key: string | null): T | null {
  return key === null ? null : (map.get(key) ?? null);
}

function archivedStudentIds(db: Database.Database, namespaceId: NamespaceId) {
  const rows = z.array(kvPrefRowSchema).parse(
    db.prepare("SELECT scope_id, value_json FROM host_kv_prefs WHERE namespace_id = ? AND pref_key = 'student_meta'").all(namespaceId),
  );
  const result = new Set<string>();
  for (const row of rows) {
    const meta = studentMetaSchema.safeParse(parseJson(row.value_json));
    if (!meta.success) return { ok: false as const };
    if (meta.data.archived === true) result.add(row.scope_id);
  }
  return { ok: true as const, value: result as ReadonlySet<string> };
}

function filterScopedStudentIds(
  db: Database.Database, namespaceId: NamespaceId, request: LearningPackExportRequest,
  initialIds: readonly string[], assignmentById: ReadonlyMap<string, AssignmentProjection>,
): string[] {
  let selectedIds = [...initialIds];
  if (request.scope.assignmentId !== undefined) {
    const rows = z.array(studentIdRowSchema).parse(
      db.prepare('SELECT student_id FROM host_assignment_students WHERE namespace_id = ? AND assignment_id = ? ORDER BY added_at ASC, student_id ASC').all(namespaceId, request.scope.assignmentId),
    );
    const roster = new Set(rows.map((r) => r.student_id));
    selectedIds = selectedIds.filter((id) => roster.has(id));
  }
  const scopedCourseId = request.scope.courseId ?? assignmentById.get(request.scope.assignmentId ?? '')?.courseId;
  if (scopedCourseId !== undefined && scopedCourseId !== null) {
    const rows = z.array(studentIdRowSchema).parse(
      db.prepare('SELECT student_id FROM host_course_members WHERE course_id = ? AND namespace_id = ?').all(scopedCourseId, namespaceId),
    );
    const members = new Set(rows.map((r) => r.student_id));
    selectedIds = selectedIds.filter((id) => members.has(id));
  }
  return selectedIds;
}

function resolveRequestedStudentIds(db: Database.Database, namespaceId: NamespaceId, rawFilterIds: readonly string[] | undefined) {
  const allStudents = z.array(studentRowSchema).parse(
    db.prepare('SELECT student_id, display_name, created_at FROM host_students WHERE namespace_id = ? ORDER BY created_at ASC, student_id ASC').all(namespaceId),
  );
  const studentById = new Map(allStudents.map((r) => [r.student_id, r]));
  const rawByPublic = new Map(allStudents.map((r) => [publicStudentId(r.student_id), r.student_id]));
  const requestedIds = rawFilterIds === undefined ? undefined : uniqueInOrder(rawFilterIds.map((id) => rawByPublic.get(id) ?? id));
  if (requestedIds?.some((id) => !studentById.has(id))) {
    return failure(404, 'STUDENT_NOT_FOUND', '学生不存在或不属于当前教师。');
  }
  return { ok: true as const, value: { allStudents, studentById, requestedIds } };
}

function validateScopeTargets(db: Database.Database, namespaceId: NamespaceId, request: LearningPackExportRequest) {
  if (request.modules.evidence && request.modules.evidencePhases.some((phase) => phase !== 'scratch')) {
    return failure(400, 'VALIDATION_ERROR', 'Kernel ArtifactRef 证据当前只封存原稿（scratch）；订正与补充稿缺少可验证的历史封存状态，已拒绝导出。');
  }
  const studentScope = resolveRequestedStudentIds(db, namespaceId, request.scope.studentIds);
  if (!studentScope.ok) return studentScope;
  if (request.scope.courseId !== undefined) {
    const exists = db.prepare('SELECT 1 FROM host_courses WHERE course_id = ? AND namespace_id = ?').get(request.scope.courseId, namespaceId);
    if (!exists) return failure(404, 'COURSE_NOT_FOUND', '课程不存在或不属于当前教师。');
  }
  const assignmentRows = z.array(assignmentRowSchema).parse(
    db.prepare('SELECT id, course_id, unit_id, spec_id, spec_version, title FROM host_assignments WHERE namespace_id = ?').all(namespaceId),
  );
  const assignmentById = new Map<string, AssignmentProjection>(
    assignmentRows.map((r) => [r.id, { id: r.id, courseId: r.course_id, unitId: r.unit_id, specId: r.spec_id, specVersion: r.spec_version, title: r.title }]),
  );
  if (request.scope.assignmentId !== undefined && !assignmentById.has(request.scope.assignmentId)) {
    return failure(404, 'ASSIGNMENT_NOT_FOUND', '作业不存在或不属于当前教师。');
  }
  return { ok: true as const, value: { ...studentScope.value, assignmentById } };
}

function loadExportContext(db: Database.Database, namespaceId: NamespaceId, request: LearningPackExportRequest, generatedAt: string) {
  ensureStageCSchema(db);
  const scopeCheck = validateScopeTargets(db, namespaceId, request);
  if (!scopeCheck.ok) return scopeCheck;
  const { allStudents, studentById, requestedIds, assignmentById } = scopeCheck.value;
  const attemptSql = 'SELECT namespace_id, run_id, student_id, source_type, assignment_id, course_id, unit_id, started_at, submitted_at, attempt_no, feedback_mode FROM host_learning_attempts WHERE namespace_id = ? AND submitted_at IS NOT NULL ORDER BY submitted_at ASC, run_id ASC';
  const hostAttemptRows = z.array(hostLearningAttemptRowSchema).parse(db.prepare(attemptSql).all(namespaceId));
  const selectedIds = filterScopedStudentIds(db, namespaceId, request, requestedIds ?? allStudents.map((r) => r.student_id), assignmentById);
  const archivedResult = archivedStudentIds(db, namespaceId);
  if (!archivedResult.ok) return failure(400, 'VALIDATION_ERROR', '学生归档元数据 student_meta 格式损坏，无法可靠生成学情数据包。');
  const selectedStudents: StudentProjection[] = selectedIds.map((id, idx) => {
    const row = studentById.get(id)!;
    return {
      id: row.student_id, realName: row.display_name,
      name: request.privacy.anonymize ? learningPackAliasOf(idx) : row.display_name,
      archived: archivedResult.value.has(row.student_id),
    };
  });
  const unitRows = z.array(unitRowSchema).parse(db.prepare('SELECT id, spec_id, spec_version, title FROM host_library_units WHERE namespace_id = ?').all(namespaceId));
  const courseRows = z.array(courseRowSchema).parse(db.prepare('SELECT course_id, title FROM host_courses WHERE namespace_id = ?').all(namespaceId));
  const asOf = request.asOf ?? generatedAt;
  const asOfMs = Date.parse(asOf);
  const from = request.scope.days === 'all' ? null : new Date(asOfMs - request.scope.days * 86_400_000).toISOString();
  return {
    ok: true as const,
    value: {
      db, namespaceId, request, generatedAt, asOf, asOfMs, from,
      fromMs: from === null ? Number.NEGATIVE_INFINITY : Date.parse(from),
      selectedStudents, selectedStudentSet: new Set(selectedStudents.map((s) => s.id)),
      studentNameById: new Map(selectedStudents.map((s) => [s.id, s.name])),
      assignmentById, hostAttemptRows,
      unitBySpec: new Map(unitRows.map((r) => [`${r.spec_id}@${r.spec_version}`, { id: r.id, title: r.title }])),
      unitTitleById: new Map(unitRows.map((r) => [r.id, r.title])),
      courseNameById: new Map(courseRows.map((r) => [r.course_id, r.title])),
    },
  };
}

type ExportContext = Extract<ReturnType<typeof loadExportContext>, { readonly ok: true }>['value'];

function indexSnapshot(snapshot: Snapshot, namespaceId: NamespaceId) {
  const factsByRun = new Map<string, SnapshotFact[]>();
  for (const fact of snapshot.facts) {
    const list = factsByRun.get(fact.runId) ?? [];
    list.push(fact);
    factsByRun.set(fact.runId, list);
  }
  return {
    snapshot, factsByRun,
    specByKey: new Map(snapshot.compiledSpecs.filter((s) => s.namespaceId === namespaceId).map((s) => [`${s.specId}@${s.version}`, s])),
    runById: new Map<string, SnapshotRun>(snapshot.runs.filter((r) => r.anchor.namespaceId === namespaceId).map((r) => [r.anchor.runId, r])),
  };
}

type IndexedSnapshot = ReturnType<typeof indexSnapshot>;

function validateRunPreconditions(ctx: ExportContext, idx: IndexedSnapshot, hostAttempt: HostLearningAttempt) {
  const assignment = lookupNullable(ctx.assignmentById, hostAttempt.assignment_id);
  if (hostAttempt.source_type === 'assignment' && assignment === null) {
    return failure(400, 'VALIDATION_ERROR', `作答映射 ${hostAttempt.run_id} 引用的作业不存在于当前教师域，已拒绝导出。`);
  }
  const run = idx.runById.get(hostAttempt.run_id);
  if (!run || run.anchor.learnerId !== hostAttempt.student_id) {
    return failure(400, 'VALIDATION_ERROR', `作答映射 ${hostAttempt.run_id} 与 Kernel 运行记录不一致，已拒绝导出。`);
  }
  const spec = idx.specByKey.get(`${run.anchor.specId}@${run.anchor.specVersion}`);
  if (!spec) return failure(400, 'VALIDATION_ERROR', `作答 ${hostAttempt.run_id} 的题目快照不可用，已拒绝导出。`);
  const runFacts = idx.factsByRun.get(run.anchor.runId) ?? [];
  if (hasUnreconstructableJointEvaluation(spec, runFacts, ctx.asOfMs)) {
    return failure(400, 'VALIDATION_ERROR', `作答 ${hostAttempt.run_id} 的历史联合评测 pending 状态未持久化，无法可靠重建最新 delivery watermark；已拒绝导出。`);
  }
  return { ok: true as const, value: { assignment, run, spec, runFacts } };
}

function projectSingleHostAttempt(ctx: ExportContext, idx: IndexedSnapshot, hostAttempt: HostLearningAttempt): StepResult<AttemptProjection> {
  const pre = validateRunPreconditions(ctx, idx, hostAttempt);
  if (!pre.ok) return pre;
  const attempt = projectAttempt({
    db: ctx.db, snapshot: idx.snapshot, run: pre.value.run, hostAttempt, spec: pre.value.spec,
    facts: pre.value.runFacts, assignment: pre.value.assignment,
    courseName: lookupNullable(ctx.courseNameById, hostAttempt.course_id),
    unitBySpec: ctx.unitBySpec, unitTitleById: ctx.unitTitleById, asOfMs: ctx.asOfMs,
  });
  if (!attempt) return failure(400, 'VALIDATION_ERROR', `已交卷作答 ${hostAttempt.run_id} 缺少完整逐题快照或 delivery，已拒绝导出。`);
  return { ok: true, value: attempt };
}

function isHostAttemptInScope(ctx: ExportContext, hostAttempt: HostLearningAttempt): boolean {
  if (!ctx.selectedStudentSet.has(hostAttempt.student_id)) return false;
  if (ctx.request.scope.assignmentId !== undefined && hostAttempt.assignment_id !== ctx.request.scope.assignmentId) return false;
  if (ctx.request.scope.courseId !== undefined && hostAttempt.course_id !== ctx.request.scope.courseId) return false;
  const submittedMs = Date.parse(hostAttempt.submitted_at);
  return Number.isFinite(submittedMs) && submittedMs >= ctx.fromMs && submittedMs <= ctx.asOfMs;
}

function assignQuestionRefs(attempts: readonly AttemptProjection[]): QuestionProjection[] {
  const byHash = new Map<string, QuestionProjection>();
  for (const r of attempts.flatMap((a) => a.responses)) {
    if (!byHash.has(r.question.snapshotHash)) byHash.set(r.question.snapshotHash, r.question);
  }
  const questions = [...byHash.values()];
  questions.forEach((q, i) => { q.ref = `q${String(i + 1).padStart(3, '0')}`; });
  for (const r of attempts.flatMap((a) => a.responses)) {
    r.question.ref = byHash.get(r.question.snapshotHash)?.ref ?? '';
  }
  return questions;
}

function collectAttemptsAndQuestions(ctx: ExportContext, snapshot: Snapshot) {
  const idx = indexSnapshot(snapshot, ctx.namespaceId);
  const attempts: AttemptProjection[] = [];
  for (const hostAttempt of ctx.hostAttemptRows) {
    if (!isHostAttemptInScope(ctx, hostAttempt)) continue;
    const projected = projectSingleHostAttempt(ctx, idx, hostAttempt);
    if (!projected.ok) return projected;
    attempts.push(projected.value);
  }
  attempts.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.attemptId.localeCompare(b.attemptId));
  return { ok: true as const, value: { attempts, questions: assignQuestionRefs(attempts) } };
}

function buildFrozenEvidence(evidenceRef: string, r: ResponseProjection, ref: ArtifactRef, asset: InkEvidenceAsset) {
  const filePath = `evidence/${evidenceRef}-original-0.png`;
  const { schemaVersion, artifactId, revision, driverId, driverVersion, contentHash, mimeType } = ref;
  return {
    kind: 'frozen' as const,
    item: {
      ref: evidenceRef, attemptId: r.attemptId, studentId: publicStudentId(r.studentId),
      questionId: r.questionId, questionRef: r.question.ref, no: r.no, phase: 'scratch', state: 'frozen',
      artifactRef: { schemaVersion, artifactId, revision, driverId, driverVersion, contentHash, mimeType },
      images: [{ file: filePath, spec: 'analysis', pageIndex: 0, crop: { x: 0, y: 0, width: 1000, height: asset.logicalHeight }, pixelWidth: asset.pixelWidth, pixelHeight: asset.pixelHeight, state: 'ready' }],
    },
    image: { file: filePath, ref: evidenceRef, phase: 'scratch' as const, pageIndex: 0, state: 'ready' as const, bytes: asset.byteLength },
    file: { path: filePath, bytes: asset.png, estimatedBytes: asset.byteLength, kind: 'evidence' as const, refs: [evidenceRef, r.question.ref] },
  };
}

function collectResponseEvidence(
  db: Database.Database,
  namespaceId: NamespaceId,
  view: ProjectedView,
  runId: string,
  r: ResponseProjection,
  ctx: { readonly evidenceRef: string; readonly blobDir: string; readonly assetOptions?: AssetCollectionOptions },
) {
  r.evidenceRefs = [ctx.evidenceRef];
  const delivery = projectedDelivery(view, r.question.nodeId, r.deliveryId);
  if (!delivery) return failure(400, 'VALIDATION_ERROR', `作答 ${runId} 的历史 delivery ${r.deliveryId} 不在授权 ProjectedView 中，已拒绝导出 evidence。`);
  const projectedRef = resolveSubmittedArtifactRef(
    delivery,
    submittedInkRefs(db, { namespaceId, runId, nodeId: r.question.nodeId }, delivery),
  );
  if (projectedRef === null) {
    if (r.artifactRef !== null) return failure(400, 'VALIDATION_ERROR', `作答 ${runId} 的历史 ArtifactRef 无法从授权投影重建，已拒绝导出 evidence。`);
    const item = { ref: ctx.evidenceRef, attemptId: r.attemptId, studentId: publicStudentId(r.studentId), questionId: r.questionId, questionRef: r.question.ref, no: r.no, phase: 'scratch', state: 'not_collected', images: [] };
    return { ok: true as const, value: { kind: 'not_collected' as const, item } };
  }
  if (!sameArtifactIdentity(projectedRef, r.artifactRef)) {
    return failure(400, 'VALIDATION_ERROR', `作答 ${runId} 的历史 ArtifactRef 与授权投影不一致，已拒绝导出 evidence。`);
  }
  const asset = readInkEvidenceAsset(ctx.blobDir, projectedRef, ctx.assetOptions);
  if (!asset.ok) return asset;
  return { ok: true as const, value: buildFrozenEvidence(ctx.evidenceRef, r, projectedRef, asset.value) };
}

async function collectEvidenceArtifacts(
  handle: RestartableOwnClassKernel,
  db: Database.Database,
  actor: ActorContext,
  blobDir: string,
  attempts: readonly AttemptProjection[],
  assetOptions?: AssetCollectionOptions,
) {
  const items: Array<Record<string, unknown>> = [];
  const images: LearningPackPreviewData['evidenceImages'] = [];
  const files: PackFile[] = [];
  let index = 0;
  for (const attempt of attempts) {
    const { namespaceId, runId } = attempt.run.anchor;
    const bootstrap = await handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, runId);
    if (!bootstrap.ok) return failure(400, 'VALIDATION_ERROR', `作答 ${runId} 不在当前教师的授权投影中，无法导出 evidence。`);
    for (const r of attempt.responses) {
      index += 1;
      const res = collectResponseEvidence(db, namespaceId, bootstrap.value.view, runId, r, {
        evidenceRef: `e${String(index).padStart(3, '0')}`,
        blobDir,
        ...(assetOptions === undefined ? {} : { assetOptions }),
      });
      if (!res.ok) return res;
      items.push(res.value.item);
      if (res.value.kind === 'frozen') {
        images.push(res.value.image);
        files.push(res.value.file);
      }
    }
  }
  return { ok: true as const, value: { items, images, files } };
}

function recordMediaRefs(target: Map<string, Set<string>>, paths: ReadonlySet<string>, ref: string): void {
  for (const p of paths) {
    let refs = target.get(p);
    if (!refs) {
      refs = new Set<string>();
      target.set(p, refs);
    }
    refs.add(ref);
  }
}

function normalizeAnswerValueMedia(value: unknown, paths: Set<string>): unknown {
  if (typeof value === 'string') return rewriteAndCollectMarkdownMedia(value, paths);
  if (Array.isArray(value)) return value.map((item) => normalizeAnswerValueMedia(item, paths));
  return value;
}

function scanAndNormalizeExportMarkdown(
  questions: readonly QuestionProjection[],
  questionLevel: LearningPackExportRequest['modules']['questions'],
  lectureItems: readonly Record<string, unknown>[],
): { readonly refsByMediaPath: Map<string, Set<string>>; readonly pathsByQuestion: Map<QuestionProjection, string[]> } {
  const refsByMediaPath = new Map<string, Set<string>>();
  const pathsByQuestion = new Map<QuestionProjection, string[]>();

  if (questionLevel !== undefined) {
    for (const q of questions) {
      const rendered = renderQuestion(q, questionLevel);
      const qPaths = new Set<string>();
      if (typeof rendered['stemMd'] === 'string') {
        rendered['stemMd'] = rewriteAndCollectMarkdownMedia(rendered['stemMd'], qPaths);
      }
      if (Array.isArray(rendered['options'])) {
        rendered['options'] = rendered['options'].map((opt) =>
          typeof opt === 'string' ? rewriteAndCollectMarkdownMedia(opt, qPaths) : opt,
        );
      }
      if (rendered['answers'] !== undefined) {
        rendered['answers'] = normalizeAnswerValueMedia(rendered['answers'], qPaths);
      }
      if (typeof rendered['solutionMd'] === 'string') {
        rendered['solutionMd'] = rewriteAndCollectMarkdownMedia(rendered['solutionMd'], qPaths);
      }
      q.renderedOverride = rendered;
      pathsByQuestion.set(q, [...qPaths]);
      recordMediaRefs(refsByMediaPath, qPaths, q.ref);
    }
  }

  for (const lecture of lectureItems) {
    const lectureId = typeof lecture['lectureId'] === 'string' ? lecture['lectureId'] : 'lecture';
    const sections = lecture['sections'];
    if (!Array.isArray(sections)) continue;
    const lPaths = new Set<string>();
    for (const section of sections) {
      if (typeof section === 'object' && section !== null && typeof (section as Record<string, unknown>)['markdown'] === 'string') {
        const rec = section as Record<string, unknown>;
        rec['markdown'] = rewriteAndCollectMarkdownMedia(rec['markdown'] as string, lPaths);
      }
    }
    recordMediaRefs(refsByMediaPath, lPaths, lectureId);
  }

  return { refsByMediaPath, pathsByQuestion };
}

function loadLectureItems(db: Database.Database, namespaceId: NamespaceId, picks: LearningPackExportRequest['modules']['lectures']): StepResult<readonly Record<string, unknown>[]> {
  const items: Array<Record<string, unknown>> = [];
  for (const pick of picks) {
    const row = lectureRowSchema.safeParse(
      db.prepare('SELECT id, title, markdown FROM host_library_lectures WHERE id = ? AND namespace_id = ? AND deleted_at IS NULL').get(pick.lectureId, namespaceId),
    );
    if (!row.success) return failure(404, 'LECTURE_NOT_FOUND', '讲义不存在、已删除或不属于当前教师。');
    const parsed = parseLecture(row.data.markdown);
    const selected = new Set(uniqueInOrder(pick.sectionIndexes.map(String)).map(Number));
    items.push({
      lectureId: row.data.id,
      title: row.data.title,
      outline: parsed.outline,
      sections: parsed.sections.filter((s) => selected.has(s.headingIndex)).map((s) => ({ ...s })),
    });
  }
  return { ok: true, value: items };
}

function assemblePackFiles(input: {
  readonly ctx: ExportContext; readonly attempts: readonly AttemptProjection[]; readonly questions: readonly QuestionProjection[];
  readonly lectureItems: readonly Record<string, unknown>[]; readonly evidenceItems: readonly Record<string, unknown>[];
  readonly evidenceImages: LearningPackPreviewData['evidenceImages']; readonly extraFiles: readonly PackFile[];
  readonly missingAssets: readonly MissingPackAsset[]; readonly budget?: LearningPackByteBudget;
}): StepResult<PreparedLearningPack> {
  const { ctx, attempts, questions, lectureItems, evidenceItems, evidenceImages, extraFiles, missingAssets, budget } = input;
  const { request, selectedStudents, generatedAt, asOf, from } = ctx;
  const summary = buildSummary(selectedStudents, attempts);
  const goalSlotKey = learningPackGoalPromptSlotKeyOf(request.goal);
  const goalSlot = buildAiPromptSettings(ctx.db, ctx.namespaceId, '__ns__', 'teacher').slots.find((s) => s.key === goalSlotKey);
  const hasMedia = extraFiles.some((f) => f.kind === 'media');
  const prompt = renderLearningPackPrompt({
    goal: request.goal, lectures: request.modules.lectures.length > 0, questionLevel: request.modules.questions ?? null,
    responses: request.modules.responses, summaries: request.modules.summaries, ink: request.modules.ink,
    traces: request.modules.traces, evidence: request.modules.evidence, evidencePhases: request.modules.evidencePhases,
    media: hasMedia,
    anonymized: request.privacy.anonymize,
    ...(goalSlot?.isCustom ? { goalInstructionOverrideMd: goalSlot.body } : {}),
    ...(request.customPrompt === undefined ? {} : { customPrompt: request.customPrompt }),
  });
  const summaryMd = renderSummaryMarkdown({ request, students: selectedStudents, summary, attempts, asOf });
  const schemaJson = request.packVersion === 2 ? learningPackV2JsonSchema() : learningPackJsonSchema();
  const textMetadataFiles: PackFile[] = [
    { path: 'summary.md', bytes: utf8(summaryMd), kind: 'summary', refs: [] },
    { path: 'prompt.md', bytes: utf8(prompt), kind: 'prompt', refs: [] },
    { path: 'schema.json', bytes: jsonFile(schemaJson), kind: 'schema', refs: [] },
    ...(request.privacy.anonymize
      ? [{ path: '映射.txt', bytes: utf8(`${selectedStudents.map((s) => `${s.name} ↔ ${s.realName}`).join('\n')}\n`), kind: 'mapping' as const, refs: [] }]
      : []),
  ];
  const commonFiles: PackFile[] = [...textMetadataFiles, ...extraFiles];
  const pack = serializeLearningPack({
    request, generatedAt, from, asOf, students: selectedStudents, attempts, questions, lectureItems, evidenceItems, commonFiles, missingAssets, summary,
  });
  const packBytes = jsonFile(pack);
  const metadataBytes = packBytes.byteLength + textMetadataFiles.reduce((sum, f) => sum + f.bytes.byteLength, 0);
  const overBudget = chargeLearningPackBudget(budget, metadataBytes);
  if (overBudget) return overBudget;

  const files: LearningPackZipEntry[] = [
    { path: 'pack.json', bytes: packBytes },
    ...commonFiles.map(({ path: filePath, bytes }) => ({ path: filePath, bytes })),
  ];
  const previewFiles = [
    { path: 'pack.json', estimatedBytes: packBytes.byteLength },
    ...commonFiles.map((f) => ({ path: f.path, estimatedBytes: packFileBytes(f) })),
  ];
  const totalEstimatedBytes = previewFiles.reduce((sum, f) => sum + f.estimatedBytes, 0);
  const overLimit = totalEstimatedBytes > LEARNING_PACK_MAX_BYTES;
  return {
    ok: true,
    value: {
      generatedAt,
      files,
      preview: {
        files: previewFiles,
        totalEstimatedBytes,
        limitBytes: LEARNING_PACK_MAX_BYTES,
        overLimit,
        hint: overLimit ? OVER_LIMIT_HINT : null,
        asOf,
        evidenceImages,
      },
    },
  };
}

export async function prepareLearningPack(input: {
  readonly handle: RestartableOwnClassKernel; readonly db: Database.Database; readonly actor: ActorContext;
  readonly namespaceId: NamespaceId; readonly request: LearningPackExportRequest;
  readonly generatedAt: string; readonly blobDir: string;
  readonly mode?: LearningPackBuildMode;
}): Promise<LearningPackPreparationResult> {
  const mode: LearningPackBuildMode = input.mode ?? 'export';
  const budget: LearningPackByteBudget | undefined =
    mode === 'export' ? { usedBytes: 0, limitBytes: LEARNING_PACK_MAX_BYTES } : undefined;
  const assetOptions: AssetCollectionOptions = { mode, ...(budget === undefined ? {} : { budget }) };

  const ctxResult = loadExportContext(input.db, input.namespaceId, input.request, input.generatedAt);
  if (!ctxResult.ok) return ctxResult;
  const ctx = ctxResult.value;
  const { engine } = input.handle.app.kernel;
  const snapshot = await engine._withWriteLock('__learning_export__', () => engine.exportPersistenceSnapshot());
  const projected = collectAttemptsAndQuestions(ctx, snapshot);
  if (!projected.ok) return projected;

  const lecturesResult = loadLectureItems(input.db, input.namespaceId, ctx.request.modules.lectures);
  if (!lecturesResult.ok) return lecturesResult;

  const extraFiles: PackFile[] = [];
  if (ctx.request.modules.ink) {
    const inkResult = collectInkFiles(projected.value.attempts, ctx.studentNameById, input.blobDir, assetOptions);
    if (!inkResult.ok) return inkResult;
    extraFiles.push(...inkResult.value);
  }
  let evidenceItems: readonly Record<string, unknown>[] = [];
  let evidenceImages: LearningPackPreviewData['evidenceImages'] = [];
  if (ctx.request.modules.evidence) {
    const evResult = await collectEvidenceArtifacts(
      input.handle,
      input.db,
      input.actor,
      input.blobDir,
      projected.value.attempts,
      assetOptions,
    );
    if (!evResult.ok) return evResult;
    evidenceItems = evResult.value.items;
    evidenceImages = evResult.value.images;
    extraFiles.push(...evResult.value.files);
  }

  const { refsByMediaPath, pathsByQuestion } = scanAndNormalizeExportMarkdown(
    projected.value.questions,
    ctx.request.modules.questions,
    lecturesResult.value,
  );
  let missingAssets: readonly MissingPackAsset[] = [];
  if (refsByMediaPath.size > 0) {
    const mediaResult = collectMediaPackFiles(input.blobDir, refsByMediaPath, assetOptions);
    if (!mediaResult.ok) return mediaResult;
    extraFiles.push(...mediaResult.value.files);
    missingAssets = mediaResult.value.missing;
    for (const [q, paths] of pathsByQuestion) {
      q.media = paths.map((src) => ({ src, present: mediaResult.value.presentPaths.has(src) }));
    }
  }

  return assemblePackFiles({
    ctx,
    attempts: projected.value.attempts,
    questions: projected.value.questions,
    lectureItems: lecturesResult.value,
    evidenceItems,
    evidenceImages,
    extraFiles,
    missingAssets,
    ...(budget === undefined ? {} : { budget }),
  });
}
