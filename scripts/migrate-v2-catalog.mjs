import crypto from 'node:crypto';
import { computeJcsDigest } from '@learning-kernel/core';
import { lintDocument } from '@tutor/md-dsl';
import { courseOrderSchema, questionPublicSchema, teacherPracticeFeedbackSettingsSchema } from '@tutor/contract';
import { assignmentPreset } from '../apps/server/dist/assignment-service.js';
import { encryptSecret } from '../apps/server/dist/host-crypto-primitives.js';
import { makeLegacyUnitSourceReader } from './migrate-v2-assets.mjs';
import { planLegacyAssignmentIds } from './migrate-v2-legacy-codecs.mjs';
import { hasTable, sha256Hex } from './migrate-v2-staging.mjs';

function namespaceForTeacher(teacherId) {
  return `ns_${teacherId.replace(/-/g, '').slice(0, 16)}`;
}

function sanitizeFallbackStem(raw) {
  return String(raw || '历史迁移题目')
    .replaceAll('::::', ':::')
    .replace(/\[\[[^\]]*\]\]/g, '____')
    .replace(/^(\s*[-*+]\s*)\[[xX ]\]\s*/gm, '$1')
    .replace(/\[\[/g, '【')
    .replace(/\]\]/g, '】');
}

function yamlScalar(value) {
  return JSON.stringify(String(value ?? ''));
}

function ensureLectureFrontmatter(rawMd, kind, unitDecl) {
  const text = String(rawMd ?? '');
  if (text.trimStart().startsWith('---')) return text;
  if (kind === 'lesson') return `---\nkind: lesson\nunit: ${yamlScalar(unitDecl || '未命名讲练')}\n---\n\n${text}`;
  return `---\nkind: lecture\n---\n\n${text}`;
}

async function publishAssignmentCompositeSpec(server, actor, assignmentId, units, perQuestion, revision = '1.0.0') {
  const revSlug = revision.replaceAll('.', '_');
  const specId = `assignment_${assignmentId}_${perQuestion ? 'instant' : 'blind'}_${revSlug}`;
  const compilerRes = server.handle.app.compilers.get('ownclass.md-dsl');
  if (!compilerRes.ok) throw new Error(compilerRes.error.message);
  const preset = assignmentPreset(perQuestion);
  const items = [];
  const nodes = [];
  const origins = [];

  for (let index = 0; index < units.length; index++) {
    const unit = units[index];
    const compiled = compilerRes.value.compile({
      namespaceId: actor.namespaceId, ownerPrincipalId: actor.principalId,
      specId: `assignment_${assignmentId}_${revSlug}_${index}`, specVersion: revision, source: unit.markdown, preset, nowIso: new Date().toISOString(),
    });
    if (!compiled.ok) throw new Error(`Assignment ${assignmentId} unit ${unit.v3UnitId} compile failed: ${compiled.error.message}`);
    const renameItem = (id) => `aq_${sha256Hex(`${assignmentId}:${revision}:${index}:${id}`)}`;
    const renameNode = (id) => `an_${sha256Hex(`${assignmentId}:${revision}:${index}:${id}`)}`;
    for (const item of compiled.value.items) items.push({ ...item, itemId: renameItem(item.itemId) });
    for (const node of compiled.value.spec.nodes) {
      const ref = node.slots.find((s) => s.itemRef)?.itemRef;
      const item = ref && compiled.value.items.find((it) => it.itemId === ref.itemId && it.version === ref.version);
      const mappedNodeId = renameNode(node.nodeId);
      if (item?.kind.startsWith('ownclass.question.')) {
        const qPub = questionPublicSchema.parse(item.publicPayload);
        origins.push({ nodeId: mappedNodeId, unit, questionId: qPub.id, publicDigest: computeJcsDigest(item.publicPayload) });
      }
      nodes.push({
        ...node,
        nodeId: mappedNodeId,
        dependsOn: node.dependsOn.map(renameNode),
        materialRefs: node.materialRefs.map((r) => ({ ...r, itemId: renameItem(r.itemId) })),
        slots: node.slots.map((s) => ({ ...s, ...(s.itemRef ? { itemRef: { ...s.itemRef, itemId: renameItem(s.itemRef.itemId) } } : {}) })),
      });
    }
  }

  const hintKeys = [
    ...new Set(items.flatMap((it) => (it.restrictedAssetKeys ?? []).filter((k) => /^hint_\d+$/.test(k)))),
  ].sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));
  const maxDisclosableAssetKeys = perQuestion
    ? [...new Set([...preset.maxDisclosableAssetKeys, ...hintKeys])]
    : preset.maxDisclosableAssetKeys;
  const reg = await server.handle.app.publishCompiledBatch(actor, {
    items,
    specs: [
      {
        schemaVersion: 1, namespaceId: actor.namespaceId, specId, version: revision, ephemeral: false, nodes,
        defaultPolicies: preset.buildPolicies(perQuestion ? { progressiveHintAssetKeys: hintKeys } : undefined),
        lockedPolicyKeys: preset.lockedPolicyKeys,
        startRunOverridableKeys: preset.startRunOverridableKeys,
        maxDisclosableAssetKeys,
      },
    ],
  });
  if (!reg.ok) throw new Error(reg.error.message);
  return { specId, origins };
}

export async function migrateLegacyCatalog({ v2, v3db, server, nowIso, upsertPref, warnings }) {
  const teacherNs = new Map();
  const studentNs = new Map();
  const lectureByTeacherAndId = new Map();
  const unitMeta = new Map();
  const unitsByLecture = new Map();
  const assignmentMeta = new Map();
  let lessonSupportCourseItemsAdded = 0;

  if (hasTable(v2, 'app_settings')) {
    const sysSettings = { allowRegistration: true, personalInviteCode: null };
    for (const r of v2.prepare('SELECT key, value FROM app_settings').all()) {
      if (r.key === 'allowRegistration') sysSettings.allowRegistration = r.value !== 'false' && r.value !== '0';
      else if (r.key === 'personalInviteCode' && r.value) sysSettings.personalInviteCode = String(r.value);
    }
    upsertPref.run('__system__', '__admin__', 'settings', JSON.stringify(sysSettings), nowIso);
  }

  const v2Teachers = v2.prepare('SELECT * FROM teachers ORDER BY created_at ASC').all();
  const namespaceCounts = new Map();
  for (const teacher of v2Teachers) {
    const prefix = namespaceForTeacher(teacher.id);
    namespaceCounts.set(prefix, (namespaceCounts.get(prefix) ?? 0) + 1);
  }
  const insertAccount = v3db.prepare(
    `INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at)
     VALUES (?, ?, 'teacher', ?, '', ?, ?, ?)`,
  );
  const insertAdmin = v3db.prepare('INSERT OR IGNORE INTO host_admin_accounts (account_id, granted_at) VALUES (?, ?)');
  const insertDisabled = v3db.prepare('INSERT OR IGNORE INTO host_disabled_accounts (account_id, disabled_at) VALUES (?, ?)');

  for (const t of v2Teachers) {
    const prefix = namespaceForTeacher(t.id);
    const ns = namespaceCounts.get(prefix) === 1 ? prefix : `ns_${sha256Hex(t.id)}`;
    teacherNs.set(t.id, ns);
    insertAccount.run(t.id, ns, t.login_name, t.password_hash, t.login_name, t.created_at || nowIso);
    if (t.is_admin) insertAdmin.run(t.id, t.created_at || nowIso);
    if (t.disabled_at) insertDisabled.run(t.id, t.disabled_at);
    if (t.account_kind) upsertPref.run(ns, t.id, 'account_kind', JSON.stringify(t.account_kind), nowIso);
    if (t.personal_student_id) upsertPref.run(ns, t.id, 'personal_student_id', JSON.stringify(t.personal_student_id), nowIso);
    if (t.api_token) {
      upsertPref.run(ns, t.id, 'api_token', JSON.stringify({ hash: sha256Hex(t.api_token), mcpTokenHash: sha256Hex(`ai-mcp-token:${t.api_token}`), enc: encryptSecret(t.api_token), updatedAt: nowIso }), nowIso);
    }
    if (t.practice_feedback_policy != null || t.student_self_review_enabled != null) {
      const settings = teacherPracticeFeedbackSettingsSchema.parse({
        practiceFeedbackPolicy: t.practice_feedback_policy ?? null,
        studentSelfReviewEnabled: Boolean(t.student_self_review_enabled),
      });
      upsertPref.run(ns, '__ns__', 'practice_feedback', JSON.stringify(settings), nowIso);
    }
    if (t.capability_profile_json) {
      upsertPref.run(ns, t.id, 'capability_profile', t.capability_profile_json, nowIso);
      upsertPref.run(ns, '__ns__', 'capability_profile', t.capability_profile_json, nowIso);
    }
  }

  const v2Students = v2.prepare('SELECT * FROM students ORDER BY created_at ASC').all();
  const insertStudent = v3db.prepare(
    `INSERT INTO host_students (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertStudentPw = v3db.prepare(
    `INSERT INTO host_student_passwords (student_id, namespace_id, login_name, password_salt, password_hash, updated_at)
     VALUES (?, ?, ?, '', ?, ?)`,
  );
  const validStudentLinkTokenRe = /^[A-Za-z0-9._~-]{16,128}$/;
  const usedStudentTokenHashes = new Set();
  for (const s of v2Students) {
    const ns = teacherNs.get(s.teacher_id);
    if (!ns) {
      warnings.push(`Student ${s.id} references missing teacher ${s.teacher_id}; skipped.`);
      continue;
    }
    studentNs.set(s.id, { namespaceId: ns, teacherId: s.teacher_id });
    const candidate = typeof s.link_token === 'string' ? s.link_token.trim() : '';
    let rawLinkToken = candidate;
    let tokenHash = validStudentLinkTokenRe.test(rawLinkToken) ? sha256Hex(rawLinkToken) : '';
    if (!tokenHash || usedStudentTokenHashes.has(tokenHash)) {
      if (candidate.length > 0) {
        warnings.push(`Student ${s.id} had invalid or duplicate legacy link_token; rotated to a fresh token.`);
      }
      do {
        rawLinkToken = `stulnk_${crypto.randomBytes(18).toString('hex')}`;
        tokenHash = sha256Hex(rawLinkToken);
      } while (usedStudentTokenHashes.has(tokenHash));
    }
    usedStudentTokenHashes.add(tokenHash);
    insertStudent.run(s.id, ns, s.display_name, tokenHash, '2099-12-31T23:59:59.000Z', s.created_at || nowIso);
    if (s.login_name && s.password_hash) insertStudentPw.run(s.id, ns, s.login_name, s.password_hash, s.created_at || nowIso);
    const meta = {
      ...(s.login_name ? { loginName: s.login_name } : {}),
      linkEnabled: Boolean(s.link_enabled),
      passwordEnabled: Boolean(s.password_enabled),
      archived: Boolean(s.archived_at),
      ...(s.note ? { note: s.note } : {}),
      linkTokenEnc: encryptSecret(rawLinkToken),
    };
    upsertPref.run(ns, s.id, 'student_meta', JSON.stringify(meta), nowIso);
  }

  const insertFolder = v3db.prepare(
    'INSERT INTO host_library_folders (id, namespace_id, name, sort_order, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  for (const f of v2.prepare('SELECT * FROM library_folders ORDER BY "order" ASC, id ASC').all()) {
    const ns = teacherNs.get(f.teacher_id);
    if (ns) insertFolder.run(f.id, ns, f.name, f.order ?? 0, f.created_at || nowIso);
  }

  const insertCourse = v3db.prepare(
    'INSERT INTO host_courses (course_id, namespace_id, title, description, created_at, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const courseInfo = new Map();
  for (const c of v2.prepare('SELECT * FROM courses ORDER BY "order" ASC, created_at ASC').all()) {
    const ns = teacherNs.get(c.teacher_id);
    if (!ns) continue;
    courseInfo.set(c.id, { namespaceId: ns, teacherId: c.teacher_id });
    insertCourse.run(c.id, ns, c.title, c.description ?? '', c.created_at || nowIso, courseOrderSchema.parse(c.order ?? 0));
    const courseMeta = { archivedAt: c.archived_at ?? null, examType: c.exam_type ?? null, reviewTemplateId: c.review_template_id ?? null };
    upsertPref.run(ns, c.id, 'course_meta', JSON.stringify(courseMeta), nowIso);
  }

  const insertMember = v3db.prepare(
    'INSERT OR IGNORE INTO host_course_members (course_id, student_id, namespace_id, added_at) VALUES (?, ?, ?, ?)',
  );
  for (const m of v2.prepare('SELECT * FROM course_students').all()) {
    const cInfo = courseInfo.get(m.course_id);
    if (cInfo) insertMember.run(m.course_id, m.student_id, cInfo.namespaceId, m.joined_at || nowIso);
  }

  const allV2UnitsRaw = v2.prepare(
    'SELECT * FROM units ORDER BY CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END ASC, "order" ASC, updated_at DESC, id ASC',
  ).all();
  const preferredUnitDeclByLec = new Map();
  const buildUnitMarkdown = makeLegacyUnitSourceReader(v2, hasTable, (q) =>
    `::::question{id=${yamlScalar(q.id)} type=solve difficulty=${q.difficulty || 1}}\n${sanitizeFallbackStem(q.stem_md || '(无题干)')}\n::::`);

  for (const u of allV2UnitsRaw) {
    if (u.lecture_id) {
      const lk = `${u.teacher_id}\0${u.lecture_id}`;
      if (!preferredUnitDeclByLec.has(lk)) preferredUnitDeclByLec.set(lk, u.title || u.id);
    }
  }

  const insertLecture = v3db.prepare(
    `INSERT INTO host_library_lectures (id, namespace_id, folder_id, kind, title, markdown, deleted_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const l of v2.prepare('SELECT * FROM lectures ORDER BY "order" ASC, id ASC').all()) {
    const ns = teacherNs.get(l.teacher_id);
    if (!ns) continue;
    const kind = l.kind === 'lesson' ? 'lesson' : 'lecture';
    const unitDecl = preferredUnitDeclByLec.get(`${l.teacher_id}\0${l.id}`) || l.title;
    const normalizedMd = ensureLectureFrontmatter(l.markdown ?? '', kind, unitDecl);
    insertLecture.run(l.id, ns, l.folder_id ?? null, kind, l.title, normalizedMd, l.deleted_at ?? null, l.updated_at || nowIso);
    lectureByTeacherAndId.set(`${l.teacher_id}\0${l.id}`, { ...l, kind, normalizedMd });
  }

  const getActiveUnitQuestions = v2.prepare(
    'SELECT * FROM questions WHERE teacher_id = ? AND unit_id = ? AND deleted_at IS NULL ORDER BY "order" ASC, id ASC',
  );
  const getAllUnitQuestions = v2.prepare('SELECT * FROM questions WHERE teacher_id = ? AND unit_id = ? ORDER BY "order" ASC, id ASC');
  const insertUnit = v3db.prepare(
    `INSERT INTO host_library_units (id, namespace_id, folder_id, spec_id, spec_version, title, topic, question_count, markdown, deleted_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const upsertActiveImportKey = v3db.prepare('INSERT OR REPLACE INTO host_content_import_keys (namespace_id, dsl_unit_id, library_unit_id) VALUES (?, ?, ?)');
  const insertFallbackImportKey = v3db.prepare('INSERT OR IGNORE INTO host_content_import_keys (namespace_id, dsl_unit_id, library_unit_id) VALUES (?, ?, ?)');
  const insertLessonUnit = v3db.prepare('INSERT OR IGNORE INTO host_content_lesson_units (namespace_id, lecture_id, unit_id) VALUES (?, ?, ?)');
  const insertSupersession = v3db.prepare(
    'INSERT INTO host_content_lesson_supersessions (id, namespace_id, lecture_id, old_unit_id, new_unit_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );

  const usedV3UnitIds = new Set();
  let publishedUnitSpecs = 0;
  let unitVersionSeq = 0;

  for (const u of allV2UnitsRaw) {
    const ns = teacherNs.get(u.teacher_id);
    if (!ns) continue;
    let v3UnitId = u.id;
    if (usedV3UnitIds.has(v3UnitId)) {
      v3UnitId = `${u.id}__${ns.slice(3, 11)}`;
      warnings.push(`Resolved cross-teacher duplicate unit.id "${u.id}" (teacher=${u.teacher_id.slice(0, 8)}, deleted=${Boolean(u.deleted_at)}) -> "${v3UnitId}".`);
    }
    usedV3UnitIds.add(v3UnitId);

    let qs = getActiveUnitQuestions.all(u.teacher_id, u.id);
    let activeQuestionCount = qs.length;
    if (qs.length === 0 && u.deleted_at) qs = getAllUnitQuestions.all(u.teacher_id, u.id);

    const linkedLec = u.lecture_id ? lectureByTeacherAndId.get(`${u.teacher_id}\0${u.lecture_id}`) : undefined;
    let markdown = buildUnitMarkdown(u, qs);
    if (linkedLec && linkedLec.kind === 'lesson' && !u.deleted_at) {
      const candidateLessonMd = ensureLectureFrontmatter(linkedLec.markdown ?? '', 'lesson', u.title || u.id);
      const linted = lintDocument(candidateLessonMd);
      if (!linted.issues.some((i) => i.level === 'error') && linted.parsed.units.length === 1) {
        markdown = candidateLessonMd;
        activeQuestionCount = linted.parsed.units[0].questions.length;
      }
    }

    unitVersionSeq += 1;
    const specId = `unit_${sha256Hex(`${u.teacher_id}\0${u.id}`).slice(0, 20)}`;
    const specVersion = `1.0.${unitVersionSeq}`;
    const teacherActor = {
      namespaceId: ns, principalId: u.teacher_id, principalKind: 'human', auditPurpose: 'v2-migration', hostMeta: { role: 'teacher' },
    };

    const pub = await server.handle.app.compileAndPublish(teacherActor, {
      documentKind: 'ownclass.md-dsl', specId, specVersion, presetId: 'instant_practice', source: markdown,
    });
    if (pub.ok) {
      publishedUnitSpecs += 1;
    } else {
      const fallbackMd = [
        '---', 'kind: practice', `unit: ${yamlScalar(u.title || u.id)}`, '---', '',
        ...(qs.length > 0
          ? qs.map((q, idx) => `::::question{id=${yamlScalar(q.id || `q${idx + 1}`)} type=solve difficulty=1}\n${sanitizeFallbackStem(q.stem_md)}\n::::\n`)
          : ['::::question{id="q_empty_1" type=solve difficulty=1}\n历史已归档空单元占位\n::::\n']),
      ].join('\n');
      const retry = await server.handle.app.compileAndPublish(teacherActor, {
        documentKind: 'ownclass.md-dsl', specId, specVersion, presetId: 'instant_practice', source: fallbackMd,
      });
      if (retry.ok) {
        publishedUnitSpecs += 1;
        warnings.push(`Unit "${v3UnitId}" compiled via fallback DSL wrapper (${pub.error.message}).`);
      } else {
        warnings.push(`Unit "${v3UnitId}" failed Kernel publish: ${retry.error.message}`);
      }
    }

    insertUnit.run(v3UnitId, ns, u.folder_id ?? null, specId, specVersion, u.title, u.topic ?? '',
      u.deleted_at ? 0 : activeQuestionCount, markdown, u.deleted_at ?? null, u.updated_at || nowIso);
    if (!u.deleted_at) upsertActiveImportKey.run(ns, u.title || u.id, v3UnitId);
    else insertFallbackImportKey.run(ns, u.title || u.id, v3UnitId);

    const meta = {
      v2UnitId: u.id, v3UnitId, namespaceId: ns, teacherId: u.teacher_id, specId, specVersion,
      title: u.title, topic: u.topic ?? '', questionCount: u.deleted_at ? 0 : activeQuestionCount,
      markdown, deletedAt: u.deleted_at ?? null, lectureId: u.lecture_id ?? null,
    };
    unitMeta.set(`${u.teacher_id}\0${u.id}`, meta);
    if (u.lecture_id) {
      const lk = `${u.teacher_id}\0${u.lecture_id}`;
      if (!unitsByLecture.has(lk)) unitsByLecture.set(lk, []);
      unitsByLecture.get(lk).push(meta);
      if (!u.deleted_at) insertLessonUnit.run(ns, u.lecture_id, v3UnitId);
    }
  }

  for (const [lk, list] of unitsByLecture.entries()) {
    const lec = lectureByTeacherAndId.get(lk);
    if (!lec || lec.kind !== 'lesson') continue;
    const active = list.find((m) => !m.deletedAt);
    for (const item of list) {
      if (item.deletedAt) {
        insertSupersession.run(crypto.randomUUID(), item.namespaceId, lec.id, item.v3UnitId, active?.v3UnitId ?? null, item.deletedAt || nowIso);
      }
    }
    if (active && !unitMeta.has(`${lec.teacher_id}\0${lec.id}`)) {
      insertSupersession.run(crypto.randomUUID(), active.namespaceId, lec.id, lec.id, active.v3UnitId, nowIso);
    }
  }

  const v2CourseItems = v2.prepare('SELECT * FROM course_items ORDER BY "order" ASC, id ASC').all();
  const insertCourseItem = v3db.prepare(
    `INSERT INTO host_course_items (id, course_id, namespace_id, item_type, ref_id, title, sort_order, visible, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const parentsByCourse = new Map();
  const maxOrderByCourse = new Map();
  const existingCourseUnits = new Set();

  for (const ci of v2CourseItems) {
    const cInfo = courseInfo.get(ci.course_id);
    if (!cInfo) continue;
    const { namespaceId: ns, teacherId } = cInfo;
    const itemType = ci.kind === 'section' || ci.kind === 'lecture' || ci.kind === 'unit' ? ci.kind : 'unit';
    let refId = ci.ref_id ?? '';
    if (itemType === 'unit' && refId) {
      refId = unitMeta.get(`${teacherId}\0${refId}`)?.v3UnitId ?? refId;
      existingCourseUnits.add(`${ci.course_id}\0${refId}`);
    }
    const orderVal = ci.order ?? 0;
    insertCourseItem.run(ci.id, ci.course_id, ns, itemType, refId, ci.title ?? '', orderVal, ci.visible ? 1 : 0, ci.created_at || nowIso);
    if (ci.publish_at != null) {
      upsertPref.run(ns, ci.id, 'course_item_publish_at', JSON.stringify(new Date(ci.publish_at).toISOString()), nowIso);
    }
    maxOrderByCourse.set(ci.course_id, Math.max(maxOrderByCourse.get(ci.course_id) ?? -1, orderVal));
    if (!parentsByCourse.has(ci.course_id)) parentsByCourse.set(ci.course_id, {});
    parentsByCourse.get(ci.course_id)[ci.id] = ci.parent_id ?? null;
  }

  for (const ci of v2CourseItems) {
    if (ci.kind !== 'lecture' || !ci.ref_id) continue;
    const cInfo = courseInfo.get(ci.course_id);
    if (!cInfo) continue;
    const { namespaceId: ns, teacherId } = cInfo;
    const lec = lectureByTeacherAndId.get(`${teacherId}\0${ci.ref_id}`);
    if (!lec || lec.kind !== 'lesson') continue;
    const linkedUnits = (unitsByLecture.get(`${teacherId}\0${lec.id}`) ?? []).filter((m) => !m.deletedAt && m.questionCount > 0);
    for (const u of linkedUnits) {
      const cuKey = `${ci.course_id}\0${u.v3UnitId}`;
      if (existingCourseUnits.has(cuKey)) continue;
      existingCourseUnits.add(cuKey);
      const hiddenId = crypto.randomUUID();
      const nextOrder = (maxOrderByCourse.get(ci.course_id) ?? -1) + 1;
      maxOrderByCourse.set(ci.course_id, nextOrder);
      insertCourseItem.run(hiddenId, ci.course_id, ns, 'unit', u.v3UnitId, u.title, nextOrder, 0, nowIso);
      if (!parentsByCourse.has(ci.course_id)) parentsByCourse.set(ci.course_id, {});
      parentsByCourse.get(ci.course_id)[hiddenId] = ci.parent_id ?? null;
      lessonSupportCourseItemsAdded += 1;
    }
  }

  for (const [cid, parentMap] of parentsByCourse.entries()) {
    const cInfo = courseInfo.get(cid);
    if (cInfo) upsertPref.run(cInfo.namespaceId, cid, 'course_item_parents', JSON.stringify(parentMap), nowIso);
  }

  const v2Assignments = v2.prepare('SELECT * FROM assignments ORDER BY created_at ASC').all();
  const assignmentIds = planLegacyAssignmentIds(v2Assignments);
  const v2AssignUnits = v2.prepare('SELECT * FROM assignment_units WHERE assignment_id = ? ORDER BY "order" ASC');
  const v2AssignStudents = v2.prepare('SELECT * FROM assignment_students WHERE assignment_id = ?');
  const insertAssign = v3db.prepare(
    `INSERT INTO host_assignments (id, namespace_id, course_id, unit_id, spec_id, spec_version, title, due_at, deleted_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  v3db.exec(`CREATE TABLE IF NOT EXISTS host_legacy_assignment_ids (
    namespace_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    assignment_id TEXT NOT NULL UNIQUE REFERENCES host_assignments(id),
    PRIMARY KEY(namespace_id, source_id)
  )`);
  const insertLegacyAssignmentId = v3db.prepare('INSERT INTO host_legacy_assignment_ids VALUES (?, ?, ?)');
  const insertAssignPolicy = v3db.prepare(
    'INSERT INTO host_assignment_policies (namespace_id, assignment_id, answer_release, allow_per_question_feedback, allow_redo) VALUES (?, ?, ?, ?, ?)',
  );
  const insertAssignUnit = v3db.prepare(
    'INSERT INTO host_assignment_units (namespace_id, assignment_id, unit_id, sort_order, title, question_count, markdown) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const insertAssignStudent = v3db.prepare(
    'INSERT INTO host_assignment_students (namespace_id, assignment_id, student_id, added_at, removed_at) VALUES (?, ?, ?, ?, ?)',
  );
  const insertAssignSpec = v3db.prepare('INSERT OR IGNORE INTO host_assignment_specs (namespace_id, spec_id, assignment_id) VALUES (?, ?, ?)');
  const insertAssignOrigin = v3db.prepare(
    `INSERT OR IGNORE INTO host_assignment_question_origins
     (namespace_id, spec_id, spec_version, node_id, unit_id, unit_title, question_id, source_spec_id, source_spec_version, source_revision, public_digest)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  for (const a of v2Assignments) {
    const ns = teacherNs.get(a.teacher_id);
    if (!ns) continue;
    const assignmentId = assignmentIds.get(a.id);
    const resolvedUnits = [];
    for (const au of v2AssignUnits.all(a.id)) {
      const um = unitMeta.get(`${a.teacher_id}\0${au.unit_id}`);
      if (um) resolvedUnits.push({ ...um, sortOrder: au.order ?? resolvedUnits.length });
    }
    if (resolvedUnits.length === 0 && a.unit_id) {
      const um = unitMeta.get(`${a.teacher_id}\0${a.unit_id}`);
      if (um) resolvedUnits.push({ ...um, sortOrder: 0 });
    }

    const teacherActor = {
      namespaceId: ns, principalId: a.teacher_id, principalKind: 'human', auditPurpose: 'v2-migration-assignment', hostMeta: { role: 'teacher' },
    };
    const specVersion = '1.0.0';
    let blindSpecId = `assignment_${assignmentId}_blind_1_0_0`;
    let instantSpecId = `assignment_${assignmentId}_instant_1_0_0`;

    if (resolvedUnits.length > 0) {
      const blindPub = await publishAssignmentCompositeSpec(server, teacherActor, assignmentId, resolvedUnits, false, specVersion);
      const instantPub = await publishAssignmentCompositeSpec(server, teacherActor, assignmentId, resolvedUnits, true, specVersion);
      blindSpecId = blindPub.specId;
      instantSpecId = instantPub.specId;
      insertAssignSpec.run(ns, blindSpecId, assignmentId);
      insertAssignSpec.run(ns, instantSpecId, assignmentId);
      for (const pubRes of [blindPub, instantPub]) {
        for (const o of pubRes.origins) {
          insertAssignOrigin.run(ns, pubRes.specId, specVersion, o.nodeId, o.unit.v3UnitId, o.unit.title,
            o.questionId, o.unit.specId, o.unit.specVersion, sha256Hex(o.unit.markdown), o.publicDigest);
        }
      }
    } else {
      const fallbackUnit = a.unit_id ? unitMeta.get(`${a.teacher_id}\0${a.unit_id}`) : undefined;
      blindSpecId = fallbackUnit?.specId ?? `unit_${sha256Hex(a.id).slice(0, 16)}`;
      instantSpecId = blindSpecId;
    }

    const primaryUnitId = resolvedUnits[0]?.v3UnitId ?? (a.unit_id ? (unitMeta.get(`${a.teacher_id}\0${a.unit_id}`)?.v3UnitId ?? a.unit_id) : null);
    const answerRelease = a.answer_release === 'after_due' ? 'after_due' : 'on_submit';
    insertAssign.run(assignmentId, ns, a.course_id ?? null, primaryUnitId, blindSpecId, specVersion,
      a.title, a.due_at ?? null, a.deleted_at ?? null, a.created_at || nowIso);
    if (assignmentId !== a.id) insertLegacyAssignmentId.run(ns, a.id, assignmentId);
    insertAssignPolicy.run(ns, assignmentId, answerRelease, a.allow_per_question_feedback ? 1 : 0, a.allow_redo ? 1 : 0);
    for (const u of resolvedUnits) {
      const liveCountRow = v3db.prepare('SELECT question_count FROM host_library_units WHERE namespace_id=? AND id=?').get(ns, u.v3UnitId);
      const qCount = liveCountRow?.question_count || lintDocument(u.markdown).parsed.units.reduce((acc, item) => acc + item.questions.length, 0);
      insertAssignUnit.run(ns, assignmentId, u.v3UnitId, u.sortOrder, u.title, qCount, u.markdown);
    }
    for (const asRow of v2AssignStudents.all(a.id)) {
      insertAssignStudent.run(ns, assignmentId, asRow.student_id, asRow.added_at || a.created_at || nowIso, asRow.removed_at ?? null);
    }
    assignmentMeta.set(a.id, {
      namespaceId: ns, assignmentId, teacherId: a.teacher_id, v3UnitId: primaryUnitId, blindSpecId, instantSpecId, specVersion, answerRelease,
    });
  }

  return { teacherNs, studentNs, unitMeta, unitsByLecture, assignmentMeta, publishedUnitSpecs, lessonSupportCourseItemsAdded };
}
