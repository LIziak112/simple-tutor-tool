#!/usr/bin/env node
/**
 * OwnClass v2 (tutor.db + blobs/) -> OwnClass v3 (4-DB + blobs/) Offline Migrator & Reconciler
 *
 * Usage:
 *   node scripts/migrate-v2-to-v3.mjs --source <v2_data_dir> --target <v3_data_dir> [--force]
 *
 * Safety guarantees:
 * - Opens v2 tutor.db strictly READ-ONLY; never writes to or modifies --source.
 * - Refuses to overwrite a non-empty --target unless --force is explicitly passed.
 * - Initializes v3 4-DB schemas via createOwnClassV3Server() and publishes units/runs
 *   through the real Learning Kernel so projections, specs, and integrity digests are authentic.
 * - Preserves v2 scrypt$N$r$p$salt$hash passwords verbatim (verified natively by v3 password-auth).
 * - Copies all blobs verbatim with SHA-256 verification (zero recompression).
 * - Runs automated post-migration count & integrity reconciliation and writes
 *   <target>/migration-reconciliation.json.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createOwnClassV3Server } from '../apps/server/dist/v3-app.js';
import {
  hostMemoOwnerKeyHash,
  recordActiveHostMemoClientKey,
  recordHostMemoOwnerSequenceAtLeast,
} from '../apps/server/dist/host-memo-store.js';

function parseArgs(argv) {
  const args = { source: '', target: '', force: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--source') args.source = argv[++i] ?? '';
    else if (token === '--target') args.target = argv[++i] ?? '';
    else if (token === '--force') args.force = true;
  }
  if (!args.source || !args.target) {
    process.stderr.write('Usage: node scripts/migrate-v2-to-v3.mjs --source <v2_data_dir> --target <v3_data_dir> [--force]\n');
    process.exit(2);
  }
  return {
    source: path.resolve(args.source),
    target: path.resolve(args.target),
    force: args.force,
  };
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function namespaceForTeacher(teacherId) {
  return `ns_${teacherId.replace(/-/g, '').slice(0, 16)}`;
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function sanitizeFallbackStem(raw) {
  return String(raw || '历史迁移题目')
    .replaceAll('::::', ':::')
    .replace(/\[\[[^\]]*\]\]/g, '____')
    .replace(/^(\s*[-*+]\s*)\[[xX ]\]\s*/gm, '$1').replace(/\[\[/g, '【').replace(/\]\]/g, '】');
}

function yamlScalar(value) {
  return JSON.stringify(String(value ?? ''));
}

function buildUnitMarkdown(unit, questions) {
  const lines = [
    '---',
    'kind: practice',
    `unit: ${yamlScalar(unit.title || unit.id)}`,
    ...(unit.topic ? [`topic: ${yamlScalar(unit.topic)}`] : []),
    '---',
    '',
  ];
  for (const q of questions) {
    const src = typeof q.source_md === 'string' ? q.source_md.trim() : '';
    if (src) {
      lines.push(src, '');
    } else {
      lines.push(
        `::::question{id=${yamlScalar(q.id)} type=${q.type || 'response'} difficulty=${q.difficulty || 1}}`,
        q.stem_md || '(无题干)',
        '::::',
        '',
      );
    }
  }
  return lines.join('\n');
}

function copyBlobsVerified(sourceBlobsDir, targetBlobsDir) {
  const result = { fileCount: 0, totalBytes: 0, verified: 0, mismatches: [] };
  if (!fs.existsSync(sourceBlobsDir)) return result;

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const srcPath = path.join(dir, entry.name);
      const rel = path.relative(sourceBlobsDir, srcPath);
      const dstPath = path.join(targetBlobsDir, rel);
      if (entry.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true });
        walk(srcPath);
      } else if (entry.isFile()) {
        fs.mkdirSync(path.dirname(dstPath), { recursive: true });
        const bytes = fs.readFileSync(srcPath);
        const srcHash = sha256Hex(bytes);
        fs.writeFileSync(dstPath, bytes);
        const dstHash = sha256Hex(fs.readFileSync(dstPath));
        result.fileCount += 1;
        result.totalBytes += bytes.length;
        if (srcHash === dstHash) result.verified += 1;
        else result.mismatches.push(rel);
      }
    }
  }

  walk(sourceBlobsDir);
  return result;
}

function normalizeKernelAnswer(answerJson) {
  const parsed = safeJsonParse(answerJson, null);
  if (parsed === null || parsed === undefined) return { raw: '' };
  if (typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  return { value: parsed };
}

async function main() {
  const { source, target, force } = parseArgs(process.argv.slice(2));
  const sourceDbPath = path.join(source, 'tutor.db');
  if (!fs.existsSync(sourceDbPath)) {
    throw new Error(`Source v2 database not found: ${sourceDbPath}`);
  }
  if (source === target) {
    throw new Error('--target must be a separate directory from --source.');
  }
  if (fs.existsSync(target) && fs.readdirSync(target).length > 0) {
    if (!force) {
      throw new Error(`Target directory is not empty: ${target} (pass --force to overwrite)`);
    }
    fs.rmSync(target, { recursive: true, force: true });
  }
  fs.mkdirSync(target, { recursive: true });

  // Preserve or generate secret key for the target v3 instance
  const srcKeyPath = path.join(source, 'secret.key');
  let secretKey = process.env['OWNCLASS_SECRET_KEY'];
  if (!secretKey && fs.existsSync(srcKeyPath)) {
    const rawKey = fs.readFileSync(srcKeyPath, 'utf8').trim();
    if (rawKey.length >= 32) {
      secretKey = rawKey;
      fs.writeFileSync(path.join(target, 'secret.key'), rawKey, { mode: 0o600 });
    }
  }
  if (!secretKey || secretKey.length < 32) {
    secretKey = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(target, 'secret.key'), secretKey, { mode: 0o600 });
  }
  process.env['OWNCLASS_SECRET_KEY'] = secretKey;

  const v2 = new Database(sourceDbPath, { readonly: true });
  const server = createOwnClassV3Server({
    databasePath: path.join(target, 'ownclass.db'),
    blobDir: path.join(target, 'blobs'),
    backupDir: path.join(target, 'backups'),
  });

  const v3db = server.handle.app.kernel.store.db;
  const authorityDb = server.authorityStore.db;
  const nowIso = new Date().toISOString();

  const upsertPref = v3db.prepare(
    `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  );

  const teacherNs = new Map();
  const studentNs = new Map();
  const unitMeta = new Map(); // v2 unit_id -> { namespaceId, specId, specVersion, title, questionIds }
  const attemptToRun = new Map(); // v2 attempt_id -> v3 run_id
  const warnings = [];

  try {
    // 1. Teachers
    const v2Teachers = v2.prepare('SELECT * FROM teachers ORDER BY created_at ASC').all();
    const insertAccount = v3db.prepare(
      `INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at)
       VALUES (?, ?, 'teacher', ?, '', ?, ?, ?)`,
    );
    const insertAdmin = v3db.prepare('INSERT OR IGNORE INTO host_admin_accounts (account_id, granted_at) VALUES (?, ?)');
    const insertDisabled = v3db.prepare('INSERT OR IGNORE INTO host_disabled_accounts (account_id, disabled_at) VALUES (?, ?)');

    for (const t of v2Teachers) {
      const ns = namespaceForTeacher(t.id);
      teacherNs.set(t.id, ns);
      insertAccount.run(t.id, ns, t.login_name, t.password_hash, t.login_name, t.created_at || nowIso);
      if (t.is_admin) insertAdmin.run(t.id, t.created_at || nowIso);
      if (t.disabled_at) insertDisabled.run(t.id, t.disabled_at);
      if (t.account_kind) upsertPref.run(ns, t.id, 'account_kind', JSON.stringify(t.account_kind), nowIso);
      if (t.personal_student_id) upsertPref.run(ns, t.id, 'personal_student_id', JSON.stringify(t.personal_student_id), nowIso);
      if (t.api_token) {
        upsertPref.run(ns, t.id, 'api_token', JSON.stringify({ hash: sha256Hex(t.api_token) }), nowIso);
      }
      if (t.practice_feedback_policy) {
        upsertPref.run(ns, t.id, 'practice_feedback_policy', JSON.stringify(t.practice_feedback_policy), nowIso);
      }
      if (t.capability_profile_json) {
        upsertPref.run(ns, t.id, 'capability_profile', t.capability_profile_json, nowIso);
      }
    }

    // 2. Students
    const v2Students = v2.prepare('SELECT * FROM students ORDER BY created_at ASC').all();
    const insertStudent = v3db.prepare(
      `INSERT INTO host_students (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertStudentPw = v3db.prepare(
      `INSERT INTO host_student_passwords (student_id, namespace_id, login_name, password_salt, password_hash, updated_at)
       VALUES (?, ?, ?, '', ?, ?)`,
    );
    for (const s of v2Students) {
      const ns = teacherNs.get(s.teacher_id);
      if (!ns) {
        warnings.push(`Student ${s.id} references missing teacher ${s.teacher_id}; skipped.`);
        continue;
      }
      studentNs.set(s.id, { namespaceId: ns, teacherId: s.teacher_id });
      const tokenHash = sha256Hex(s.link_token || crypto.randomUUID());
      insertStudent.run(s.id, ns, s.display_name, tokenHash, '2099-12-31T23:59:59.000Z', s.created_at || nowIso);
      if (s.login_name && s.password_hash) {
        insertStudentPw.run(s.id, ns, s.login_name, s.password_hash, s.created_at || nowIso);
      }
      const meta = {
        ...(s.login_name ? { loginName: s.login_name } : {}),
        linkEnabled: Boolean(s.link_enabled),
        passwordEnabled: Boolean(s.password_enabled),
        archived: Boolean(s.archived_at),
        ...(s.note ? { note: s.note } : {}),
      };
      upsertPref.run(ns, s.id, 'student_meta', JSON.stringify(meta), nowIso);
    }

    // 3. Library Folders
    const v2Folders = v2.prepare('SELECT * FROM library_folders ORDER BY "order" ASC, id ASC').all();
    const insertFolder = v3db.prepare(
      'INSERT INTO host_library_folders (id, namespace_id, name, sort_order, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    for (const f of v2Folders) {
      const ns = teacherNs.get(f.teacher_id);
      if (!ns) continue;
      insertFolder.run(f.id, ns, f.name, f.order ?? 0, f.created_at || nowIso);
    }

    // 4. Courses & Course Members
    const v2Courses = v2.prepare('SELECT * FROM courses ORDER BY "order" ASC, created_at ASC').all();
    const insertCourse = v3db.prepare(
      'INSERT INTO host_courses (course_id, namespace_id, title, description, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    const courseNs = new Map();
    for (const c of v2Courses) {
      const ns = teacherNs.get(c.teacher_id);
      if (!ns) continue;
      courseNs.set(c.id, ns);
      insertCourse.run(c.id, ns, c.title, c.description ?? '', c.created_at || nowIso);
      upsertPref.run(
        ns,
        c.id,
        'course_meta',
        JSON.stringify({
          archivedAt: c.archived_at ?? null,
          examType: c.exam_type ?? null,
          reviewTemplateId: c.review_template_id ?? null,
        }),
        nowIso,
      );
    }

    const v2Members = v2.prepare('SELECT * FROM course_students').all();
    const insertMember = v3db.prepare(
      'INSERT OR IGNORE INTO host_course_members (course_id, student_id, namespace_id, added_at) VALUES (?, ?, ?, ?)',
    );
    for (const m of v2Members) {
      const ns = courseNs.get(m.course_id);
      if (!ns) continue;
      insertMember.run(m.course_id, m.student_id, ns, m.joined_at || nowIso);
    }

    // 5. Lectures
    const v2Lectures = v2.prepare('SELECT * FROM lectures ORDER BY "order" ASC, id ASC').all();
    const insertLecture = v3db.prepare(
      `INSERT INTO host_library_lectures (id, namespace_id, folder_id, kind, title, markdown, deleted_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const l of v2Lectures) {
      const ns = teacherNs.get(l.teacher_id);
      if (!ns) continue;
      const kind = l.kind === 'lesson' ? 'lesson' : 'lecture';
      insertLecture.run(l.id, ns, l.folder_id ?? null, kind, l.title, l.markdown ?? '', l.deleted_at ?? null, l.updated_at || nowIso);
    }

    // 6. Units & Questions -> Compile & Publish through real Kernel
    const v2Units = v2.prepare('SELECT * FROM units ORDER BY "order" ASC, id ASC').all();
    const getUnitQuestions = v2.prepare('SELECT * FROM questions WHERE unit_id = ? AND deleted_at IS NULL ORDER BY "order" ASC, id ASC');
    const insertUnit = v3db.prepare(
      `INSERT INTO host_library_units (id, namespace_id, folder_id, spec_id, spec_version, title, topic, question_count, markdown, deleted_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertImportKey = v3db.prepare(
      'INSERT OR IGNORE INTO host_content_import_keys (namespace_id, dsl_unit_id, library_unit_id) VALUES (?, ?, ?)',
    );
    const insertLessonUnit = v3db.prepare(
      'INSERT OR IGNORE INTO host_content_lesson_units (namespace_id, lecture_id, unit_id) VALUES (?, ?, ?)',
    );

    let publishedUnitSpecs = 0;
    for (const u of v2Units) {
      const ns = teacherNs.get(u.teacher_id);
      if (!ns) continue;
      const qs = getUnitQuestions.all(u.id);
      const markdown = buildUnitMarkdown(u, qs);
      const specId = `unit_${sha256Hex(u.id).slice(0, 16)}`;
      const specVersion = '1.0.0';
      const teacherActor = {
        namespaceId: ns,
        principalId: u.teacher_id,
        principalKind: 'human',
        auditPurpose: 'v2-migration',
        hostMeta: { role: 'teacher' },
      };

      const pub = await server.handle.app.compileAndPublish(teacherActor, {
        documentKind: 'ownclass.md-dsl',
        specId,
        specVersion,
        presetId: 'instant_practice',
        source: markdown,
      });
      if (pub.ok) {
        publishedUnitSpecs += 1;
      } else {
        // Fallback: publish a minimal structured markdown if legacy DSL has syntax quirks
        const fallbackMd = [
          '---',
          'kind: practice',
          `unit: ${yamlScalar(u.title || u.id)}`,
          '---',
          '',
          ...qs.map(
            (q, idx) =>
              `::::question{id=${yamlScalar(q.id || `q${idx + 1}`)} type=response difficulty=1}\n${sanitizeFallbackStem(q.stem_md)}\n::::\n`,
          ),
        ].join('\n');
        const retry = await server.handle.app.compileAndPublish(teacherActor, {
          documentKind: 'ownclass.md-dsl',
          specId,
          specVersion,
          presetId: 'instant_practice',
          source: fallbackMd,
        });
        if (retry.ok) {
          publishedUnitSpecs += 1;
          warnings.push(`Unit ${u.id} (${u.title}) compiled via fallback DSL wrapper (${pub.error.message}).`);
        } else {
          warnings.push(`Unit ${u.id} (${u.title}) failed Kernel publish: ${retry.error.message}`);
        }
      }

      insertUnit.run(
        u.id,
        ns,
        u.folder_id ?? null,
        specId,
        specVersion,
        u.title,
        u.topic ?? '',
        qs.length,
        markdown,
        u.deleted_at ?? null,
        u.updated_at || nowIso,
      );
      insertImportKey.run(ns, u.title || u.id, u.id);
      if (u.lecture_id) insertLessonUnit.run(ns, u.lecture_id, u.id);
      unitMeta.set(u.id, { namespaceId: ns, specId, specVersion, title: u.title, questionCount: qs.length });
    }

    // 7. Course Items & Parent Hierarchy
    const v2CourseItems = v2.prepare('SELECT * FROM course_items ORDER BY "order" ASC, id ASC').all();
    const insertCourseItem = v3db.prepare(
      `INSERT INTO host_course_items (id, course_id, namespace_id, item_type, ref_id, title, sort_order, visible, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const parentsByCourse = new Map();
    for (const ci of v2CourseItems) {
      const ns = courseNs.get(ci.course_id);
      if (!ns) continue;
      const itemType = ci.kind === 'section' || ci.kind === 'lecture' || ci.kind === 'unit' ? ci.kind : 'unit';
      insertCourseItem.run(
        ci.id,
        ci.course_id,
        ns,
        itemType,
        ci.ref_id ?? '',
        ci.title ?? '',
        ci.order ?? 0,
        ci.visible ? 1 : 0,
        ci.created_at || nowIso,
      );
      if (!parentsByCourse.has(ci.course_id)) parentsByCourse.set(ci.course_id, {});
      parentsByCourse.get(ci.course_id)[ci.id] = ci.parent_id ?? null;
    }
    for (const [cid, parentMap] of parentsByCourse.entries()) {
      const ns = courseNs.get(cid);
      if (ns) upsertPref.run(ns, cid, 'course_item_parents', JSON.stringify(parentMap), nowIso);
    }

    // 8. Assignments
    const v2Assignments = v2.prepare('SELECT * FROM assignments ORDER BY created_at ASC').all();
    const v2AssignUnits = v2.prepare('SELECT * FROM assignment_units WHERE assignment_id = ? ORDER BY "order" ASC');
    const v2AssignStudents = v2.prepare('SELECT * FROM assignment_students WHERE assignment_id = ?');
    const insertAssign = v3db.prepare(
      `INSERT INTO host_assignments (id, namespace_id, course_id, unit_id, spec_id, spec_version, title, due_at, deleted_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertAssignPolicy = v3db.prepare(
      `INSERT INTO host_assignment_policies (namespace_id, assignment_id, answer_release, allow_per_question_feedback, allow_redo)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const insertAssignUnit = v3db.prepare(
      `INSERT INTO host_assignment_units (namespace_id, assignment_id, unit_id, sort_order, title, question_count, markdown)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertAssignStudent = v3db.prepare(
      `INSERT INTO host_assignment_students (namespace_id, assignment_id, student_id, added_at, removed_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const insertAssignSpec = v3db.prepare(
      'INSERT OR IGNORE INTO host_assignment_specs (namespace_id, spec_id, assignment_id) VALUES (?, ?, ?)',
    );

    for (const a of v2Assignments) {
      const ns = teacherNs.get(a.teacher_id);
      if (!ns) continue;
      const primaryUnit = unitMeta.get(a.unit_id);
      const specId = primaryUnit?.specId ?? `unit_${a.unit_id}`;
      const specVersion = primaryUnit?.specVersion ?? '1.0.0';
      insertAssign.run(a.id, ns, a.course_id ?? null, a.unit_id, specId, specVersion, a.title, a.due_at ?? null, a.deleted_at ?? null, a.created_at || nowIso);
      insertAssignPolicy.run(
        ns,
        a.id,
        a.answer_release || 'after_submit',
        a.allow_per_question_feedback ? 1 : 0,
        a.allow_redo ? 1 : 0,
      );
      insertAssignSpec.run(ns, specId, a.id);
      for (const au of v2AssignUnits.all(a.id)) {
        const uRow = v3db.prepare('SELECT title, question_count, markdown FROM host_library_units WHERE namespace_id=? AND id=?').get(ns, au.unit_id);
        if (uRow) {
          insertAssignUnit.run(ns, a.id, au.unit_id, au.order ?? 0, uRow.title, uRow.question_count, uRow.markdown);
        }
      }
      for (const asRow of v2AssignStudents.all(a.id)) {
        insertAssignStudent.run(ns, a.id, asRow.student_id, asRow.added_at || a.created_at || nowIso, asRow.removed_at ?? null);
      }
    }

    // 9. Historical Attempts & Responses -> Real Kernel Runs
    const v2Attempts = v2.prepare('SELECT * FROM attempts ORDER BY started_at ASC, id ASC').all();
    const getAttemptResponses = v2.prepare('SELECT * FROM responses WHERE attempt_id = ? ORDER BY rowid ASC');
    const insertLearningAttempt = v3db.prepare(
      `INSERT INTO host_learning_attempts (namespace_id, run_id, student_id, source_type, assignment_id, course_id, unit_id, started_at, submitted_at, attempt_no, feedback_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertCourseAttemptSrc = v3db.prepare(
      `INSERT OR IGNORE INTO host_course_attempt_sources (namespace_id, run_id, course_id, unit_id, lecture_id)
       VALUES (?, ?, ?, ?, ?)`,
    );

    let migratedRuns = 0;
    let migratedAnsweredResponses = 0;

    for (const att of v2Attempts) {
      const stu = studentNs.get(att.student_id);
      if (!stu) {
        warnings.push(`Attempt ${att.id} references unknown student ${att.student_id}; skipped.`);
        continue;
      }
      const { namespaceId: ns, teacherId } = stu;
      const responses = getAttemptResponses.all(att.id);
      const uInfo = att.unit_id ? unitMeta.get(att.unit_id) : undefined;

      let specId = uInfo?.specId;
      let specVersion = uInfo?.specVersion ?? '1.0.0';

      // For wrong-practice or attempts without a compiled unit spec, publish a frozen historical spec from response snapshots
      if (!specId || att.source_type === 'wrong') {
        specId = `v2_attempt_${att.id.replace(/[^A-Za-z0-9_]/g, '_')}`;
        specVersion = '1.0.0';
        const qBlocks = responses.map((r, idx) => {
          const snap = safeJsonParse(r.question_snapshot_json, null);
          const stem = sanitizeFallbackStem(snap?.stemMd || snap?.stem_md || `历史题目 ${idx + 1}`);
          return `::::question{id=${yamlScalar(r.question_id || `q${idx + 1}`)} type=response difficulty=1}\n${stem}\n::::\n`;
        });
        const md = `---\nkind: practice\nunit: ${yamlScalar(`历史练习-${att.id.slice(0, 8)}`)}\n---\n\n${qBlocks.join('\n') || '::::question{id="q1" type=response difficulty=1}\n历史记录\n::::\n'}`;
        const teacherActor = {
          namespaceId: ns,
          principalId: teacherId,
          principalKind: 'human',
          auditPurpose: 'v2-migration',
          hostMeta: { role: 'teacher' },
        };
        const pub = await server.handle.app.compileAndPublish(teacherActor, {
          documentKind: 'ownclass.md-dsl',
          specId,
          specVersion,
          presetId: 'instant_practice',
          source: md,
        });
        if (!pub.ok) {
          warnings.push(`Attempt ${att.id} frozen spec publish failed: ${pub.error.message}`);
          continue;
        }
      }

      const studentActor = {
        namespaceId: ns,
        principalId: att.student_id,
        learnerId: att.student_id,
        principalKind: 'human',
        auditPurpose: 'v2-migration',
        hostMeta: { role: 'student' },
      };
      const started = await server.handle.app.kernel.startRun({
        actor: studentActor,
        operationId: `mig_start_${att.id.replace(/[^A-Za-z0-9_]/g, '_')}`,
        spec: { kind: 'registered', specId, specVersion },
        hostAnchor: { containerType: att.source_type === 'assignment' || att.source_type === 'wrong' ? att.source_type : 'course', containerId: att.course_id || att.assignment_id || att.id },
      });
      if (!started.ok) {
        warnings.push(`Attempt ${att.id} startRun failed: ${started.error.message}`);
        continue;
      }

      const runId = started.value.run?.runId ?? started.value.anchor?.runId ?? started.value.runId ?? started.value.view?.runId;
      attemptToRun.set(att.id, runId);
      migratedRuns += 1;

      const boot = await server.handle.app.kernel.engine.getAuthorizedRunBootstrap(studentActor, runId);
      const specNodes = boot.ok
        ? (boot.value.spec?.nodes ?? boot.value.view?.nodes ?? [])
        : [];
      if (!boot.ok && warnings.length < 15) {
        warnings.push(`Bootstrap ${att.id} (${runId}) failed: ${boot.error?.code} ${boot.error?.message}`);
      }
      const nodeByQid = new Map();
      for (const n of specNodes) {
        nodeByQid.set(n.nodeId, n.nodeId);
        const rawQid = n.metadata?.['questionId'];
        if (typeof rawQid === 'string') nodeByQid.set(rawQid, n.nodeId);
      }

      // Replay answered responses into Kernel
      for (let idx = 0; idx < responses.length; idx++) {
        const r = responses[idx];
        if (!r.answered && r.answer_json === null) continue;
        const targetNodeId = nodeByQid.get(r.question_id) ?? specNodes[idx]?.nodeId;
        if (!targetNodeId) continue;
        const parsedAns = safeJsonParse(r.answer_json, null);
        const scalarValue = typeof parsedAns === 'string' || typeof parsedAns === 'number' || typeof parsedAns === 'boolean'
          ? String(parsedAns)
          : parsedAns && typeof parsedAns === 'object' && 'value' in parsedAns
            ? String(parsedAns.value ?? '')
            : JSON.stringify(parsedAns ?? '');
        const targetNode = specNodes.find(n => n.nodeId === targetNodeId);
        const firstSlot = targetNode?.slots?.[0];
        const slotId = firstSlot?.slotId ?? 'response';
        const deliver = await server.handle.app.kernel.executeCommand(studentActor, {
          kind: 'submit_delivery',
          runId,
          nodeId: targetNodeId,
          operationId: `mig_resp_${sha256Hex(r.id).slice(0, 16)}`,
          attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
          entries: [{ slotId, payload: { kind: 'scalar', value: scalarValue } }],
        });
        if (deliver.ok) {
          migratedAnsweredResponses += 1;
        } else if (warnings.length < 15) {
          warnings.push(`Response ${r.id} replay failed: ${deliver.error?.code} ${deliver.error?.message}`);
        }
      }

      if (started.value.run) {
        server.authorityStore.recordRunOriginErasureSeq({ ...started.value.run, nowMs: Date.now() });
      }
      if (att.status === 'submitted' || att.status === 'graded') {
        const policyActor = {
          namespaceId: ns,
          principalId: 'host.assignment-policy',
          principalKind: 'system',
          auditPurpose: 'v2-migration-release',
          hostMeta: { role: 'assignment-policy' },
        };
        await server.handle.app.kernel.executeCommand(policyActor, {
          kind: 'update_runtime_override',
          runId,
          operationId: `mig_rel_${sha256Hex(att.id).slice(0, 16)}`,
          expectedPolicyRevision: 0,
          patch: { reviewReleased: true },
        });
      }

      insertLearningAttempt.run(
        ns,
        runId,
        att.student_id,
        att.source_type === 'assignment' || att.source_type === 'wrong' ? att.source_type : 'course',
        att.assignment_id ?? null,
        att.course_id ?? null,
        att.unit_id ?? null,
        att.started_at || nowIso,
        att.submitted_at ?? null,
        att.attempt_no ?? 1,
        att.feedback_mode === 'per_question' ? 'per_question' : 'after_attempt',
      );
      if (att.course_id || att.lecture_id) {
        insertCourseAttemptSrc.run(ns, runId, att.course_id ?? '', att.unit_id ?? '', att.lecture_id ?? null);
      }
    }

    // 10. Memos (including media descriptors & durability sequence tables in both kernel & authority DBs)
    const v2Memos = v2.prepare('SELECT * FROM memos WHERE deleted_at IS NULL ORDER BY student_id ASC, seq ASC').all();
    const insertMemo = v3db.prepare(
      `INSERT INTO host_memos (memo_id, namespace_id, owner_principal_id, run_id, node_id, content, tags_json, created_at, memo_seq, origin_erasure_seq, recorded_at_utc)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, ?)`,
    );
    const insertAuthClientKey = authorityDb.prepare(
      `INSERT OR REPLACE INTO host_memo_client_keys (client_id_hash, owner_key_hash, memo_id, memo_seq, origin_erasure_seq, state)
       VALUES (?, ?, ?, ?, 0, 'active')`,
    );
    const upsertAuthSeq = authorityDb.prepare(
      `INSERT INTO host_memo_owner_sequences (owner_key_hash, last_seq) VALUES (?, ?)
       ON CONFLICT(owner_key_hash) DO UPDATE SET last_seq = MAX(host_memo_owner_sequences.last_seq, excluded.last_seq)`,
    );

    let migratedMemos = 0;
    for (const m of v2Memos) {
      const stu = studentNs.get(m.student_id);
      if (!stu) continue;
      const ns = stu.namespaceId;
      const clientId = m.client_id || m.id;
      const ownerKeyHash = hostMemoOwnerKeyHash(ns, m.student_id);
      const createdAt = m.created_at || nowIso;
      const recordedAt = m.recorded_at || createdAt;
      const anchor = safeJsonParse(m.anchor_json, { kind: 'none' });
      const context = safeJsonParse(m.context_json, null);
      const tags = safeJsonParse(m.tags_json, []);
      const metadata = {
        clientId,
        seq: m.seq,
        parentMemoSeq: m.parent_memo_seq ?? null,
        context,
        deviceId: m.device_id ?? null,
        anchor,
        tags: Array.isArray(tags) ? tags : [],
        source: m.source === 'agent' ? 'agent' : 'self',
        device: m.device || 'desktop',
        recordedAt,
        ...(m.kind !== 'text' && m.media_sha256 && m.media_format && m.media_bytes
          ? {
              memoMedia: {
                kind: m.kind,
                sha256: m.media_sha256,
                format: m.media_format,
                bytes: m.media_bytes,
                durationSec: m.kind === 'voice' ? (m.duration_sec ?? null) : null,
              },
            }
          : {}),
      };
      const mappedRunId = m.anchor_attempt_id ? (attemptToRun.get(m.anchor_attempt_id) ?? null) : null;
      insertMemo.run(
        m.id,
        ns,
        m.student_id,
        mappedRunId,
        m.text ?? '',
        JSON.stringify(metadata),
        createdAt,
        m.seq,
        recordedAt,
      );
      recordHostMemoOwnerSequenceAtLeast(v3db, ownerKeyHash, m.seq);
      recordActiveHostMemoClientKey(v3db, {
        clientId,
        ownerKeyHash,
        memoId: m.id,
        memoSeq: m.seq,
        originErasureSeq: 0,
      });
      recordActiveHostMemoClientKey(authorityDb, { clientId, ownerKeyHash, memoId: m.id, memoSeq: m.seq, originErasureSeq: 0 });
      recordHostMemoOwnerSequenceAtLeast(authorityDb, ownerKeyHash, m.seq);
      migratedMemos += 1;
    }

    // 11. Copy all blobs verbatim with SHA-256 verification
    const blobStats = copyBlobsVerified(path.join(source, 'blobs'), path.join(target, 'blobs'));

    // 12. Post-migration reconciliation
    const count = (db, sql) => db.prepare(sql).get().c;
    const checks = [
      { entity: 'teachers', source: count(v2, 'SELECT COUNT(*) AS c FROM teachers'), target: count(v3db, "SELECT COUNT(*) AS c FROM host_accounts WHERE role='teacher'") },
      { entity: 'students', source: count(v2, 'SELECT COUNT(*) AS c FROM students'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_students') },
      { entity: 'library_folders', source: count(v2, 'SELECT COUNT(*) AS c FROM library_folders'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_library_folders') },
      { entity: 'courses', source: count(v2, 'SELECT COUNT(*) AS c FROM courses'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_courses') },
      { entity: 'course_members', source: count(v2, 'SELECT COUNT(*) AS c FROM course_students'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_course_members') },
      { entity: 'lectures', source: count(v2, 'SELECT COUNT(*) AS c FROM lectures'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_library_lectures') },
      { entity: 'units', source: count(v2, 'SELECT COUNT(*) AS c FROM units'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_library_units') },
      { entity: 'course_items', source: count(v2, 'SELECT COUNT(*) AS c FROM course_items'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_course_items') },
      { entity: 'assignments', source: count(v2, 'SELECT COUNT(*) AS c FROM assignments'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_assignments') },
      { entity: 'attempts -> runs', source: count(v2, 'SELECT COUNT(*) AS c FROM attempts'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_learning_attempts') },
      { entity: 'active_memos', source: count(v2, 'SELECT COUNT(*) AS c FROM memos WHERE deleted_at IS NULL'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_memos') },
      { entity: 'blobs_sha256_verified', source: blobStats.fileCount, target: blobStats.verified },
    ].map(row => ({ ...row, match: row.source === row.target }));

    const allMatched = checks.every(c => c.match) && blobStats.mismatches.length === 0;
    const integrity = v3db.pragma('integrity_check');
    const report = {
      migratedAt: nowIso,
      sourceDir: source,
      targetDir: target,
      status: allMatched ? 'VERIFIED_PASS' : 'MISMATCH_FOUND',
      sqliteIntegrityCheck: integrity,
      publishedUnitSpecs,
      migratedRuns,
      migratedAnsweredResponses,
      migratedMemos,
      blobStats,
      checks,
      warnings,
    };

    fs.writeFileSync(path.join(target, 'migration-reconciliation.json'), JSON.stringify(report, null, 2));
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    if (!allMatched) process.exitCode = 1;
  } finally {
    server.close();
    v2.close();
  }
}

await main();
