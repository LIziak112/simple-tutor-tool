import fs from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { InkArtifactDriver, STUDENT_SESSION_COOKIE, TEACHER_SESSION_COOKIE } from '@ownclass/plugins';
import { historicalAnnotationSchema, noteDocSchema, parseFrozenKernelInkDraft } from '@tutor/contract';
import { createOwnClassV3Server } from '../apps/server/dist/v3-app.js';
import { buildTeacherAttemptDetail } from '../apps/server/dist/contract-dto-builders.js';
import { runIdToUuid } from '../apps/server/dist/host-crypto-primitives.js';
import { boundFrozenDraftInk, readAnswerDraft } from '../apps/server/dist/host-answer-drafts.js';
import { readQuestionLearning } from '../apps/server/dist/host-question-learning.js';
import { formatSubmittedInk, readSubmittedEvidence, submittedInkRefs } from '../apps/server/dist/host-submitted-evidence.js';
import { readStudentLearning } from '../apps/server/dist/student-learning-reads.js';
import { reconcileLegacyExpectations } from './migrate-v2-semantic.mjs';

// The offline probe keeps verification possible for records the source already made inaccessible.
// It has no HTTP route and checks the same frozen run and evidence coordinates as the portal.
function makeAuditProbe(server) {
  const { handle, annotationStore, authorityStore } = server;
  const { engine, store: { db } } = handle.app.kernel;
  async function renderInk(ref) {
    if (!ref || ref.driverId !== 'ownclass.ink') return { error: 'No bound ink reference' };
    const driver = handle.app.artifactDrivers.get(`${ref.driverId}@${ref.driverVersion}`);
    if (!(driver instanceof InkArtifactDriver)) return { error: 'Ink driver unavailable' };
    const result = await driver.renderReadOnly(ref);
    if (!result.ok) return { error: result.error.message };
    const hash = result.value.representation?.pngSha256;
    return { data: result.value, bytes: typeof hash === 'string' ? driver.readSnapshot(ref, hash) : null };
  }
  return async (paper, role, route, { binary = false } = {}) => {
    const { runId, namespaceId, studentId, teacherId } = paper;
    const anchor = engine.getRunAnchor(runId);
    if (!anchor || anchor.namespaceId !== namespaceId || anchor.learnerId !== studentId
      || authorityStore.isRunErased({ namespaceId, runId, learnerOpaqueId: anchor.learnerOpaqueId,
        originErasureSeq: authorityStore.getRunOriginErasureSeq(runId, namespaceId) ?? 0 })) return { error: 'Missing or erased mapped run' };
    const actor = { namespaceId, principalId: role === 'student' ? studentId : teacherId, principalKind: 'human',
      ...(role === 'student' ? { learnerId: studentId } : {}), auditPurpose: 'v2-migration-audit', hostMeta: { role } };
    const resource = new URL(route, 'http://127.0.0.1');
    const segments = resource.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const runPath = `/api/kernel/runs/${encodeURIComponent(runId)}`;
    const scope = nodeId => ({ namespaceId, runId, nodeId });
    const scopeKey = nodeId => [namespaceId, anchor.learnerOpaqueId, runId, nodeId].join('|');
    const readDraft = (node, slotId) => {
      const data = readAnswerDraft(db, { ...node, slotId });
      const saved = db.prepare(`SELECT saved_at FROM host_learning_answer_drafts
        WHERE namespace_id=? AND run_id=? AND node_id=? AND slot_id=?`).get(namespaceId, runId, node.nodeId, slotId);
      return { data, savedAt: saved?.saved_at };
    };
    if (segments[0] === 'internal') {
      const node = scope(segments[2]);
      if (segments[1] === 'learning') return { data: readQuestionLearning(db, node) };
      if (segments[1] === 'answer-draft') return readDraft(node, segments[3]);
      if (segments[1] === 'answer-ink') {
        const { data: draft, savedAt } = readDraft(node, segments[3]);
        const draftRef = parseFrozenKernelInkDraft(draft.value);
        const ref = draftRef && boundFrozenDraftInk(db, node, draftRef.artifactId, draftRef.revision);
        return { ...await renderInk(ref), ref, savedAt };
      }
    }
    if (route === '/api/teacher/attempts/' + runIdToUuid(runId) && role === 'teacher') {
      const data = await buildTeacherAttemptDetail(handle, db, actor, runId);
      return data ? { data } : { error: 'Teacher projection does not contain the mapped run' };
    }
    const boot = await engine.getAuthorizedRunBootstrap(actor, runId);
    if (!boot.ok) return { error: boot.error.message };
    const { spec, publicItems, view } = boot.value;
    if (route === runPath + '/bootstrap') {
      const timing = anchor.frozenPolicies.timing;
      return { data: { spec, publicItems, historicalDeadline: timing.mode === 'hard_deadline' && timing.fixedDeadlineAt
        ? { at: timing.fixedDeadlineAt, graceSeconds: timing.gracePeriodSeconds ?? 0 } : undefined } };
    }
    if (route === runPath + '/view') return { data: view };
    if (resource.pathname.startsWith(runPath + '/answer-drafts/')) {
      const [nodeId, slotId] = segments.slice(-2);
      if (view.nodes?.[nodeId]) return { data: readAnswerDraft(db, { ...scope(nodeId), slotId }) };
    }
    if (resource.pathname === `/api/student/attempts/${runIdToUuid(runId)}/context` && role === 'student') {
      const [found] = await readStudentLearning(handle, db, actor, async () => true, new Set([runId]));
      if (!found) return { error: 'Student projection does not contain the mapped run' };
      const questionFacts = await Promise.all(found.nodes.filter(node => node.question && node.revision).map(async node => {
        const nodeScope = scope(node.nodeId);
        const evidence = await readSubmittedEvidence(handle, db, nodeScope, node.latest);
        return { nodeId: node.nodeId, questionId: node.question.id, questionRevisionId: node.revision, ...node.learning,
          ink: formatSubmittedInk(evidence, nodeScope, runIdToUuid), inkState: evidence.inkState, scratchEvidence: evidence.scratchEvidence };
      }));
      return { data: { ...found.record, time: found.time, questionFacts } };
    }
    if (segments[1] === 'v3' && segments[3] === runId && view.nodes?.[segments[4]]) {
      const key = scopeKey(segments[4]);
      if (segments[2] === 'scratch-drafts') {
        const draft = annotationStore.getAnnotation(key + '|scratch');
        return { data: draft ? { revision: draft.revision, document: noteDocSchema.parse(draft.draft) } : { revision: 0, document: null } };
      }
      if (segments[2] === 'annotations') {
        const original = annotationStore.getHistoricalAnnotation(key, resource.searchParams.get('phase'));
        return { data: { historical: historicalAnnotationSchema.optional().parse(original) } };
      }
    }
    if (segments[1] === 'kernel' && segments[2] === 'artifacts' && segments[3] === 'ownclass.ink' && resource.searchParams.get('runId') === runId) {
      const nodeId = resource.searchParams.get('nodeId');
      const refs = view.nodes?.[nodeId]?.attempts?.flatMap(attempt => attempt.deliveries)
        .flatMap(delivery => submittedInkRefs(db, scope(nodeId), delivery));
      const ref = refs?.find(candidate => candidate.artifactId === segments[4] && candidate.revision === Number(segments[5]));
      const rendered = await renderInk(ref);
      return binary ? { bytes: rendered.bytes, error: rendered.error } : { data: rendered.data, error: rendered.error };
    }
    return { error: 'No internal read for the authorized audit resource' };
  };
}

export async function runSemanticAuditInProcess(directory, expected, now) {
  const [hadSec, prevSec] = [Object.hasOwn(process.env, 'OWNCLASS_SECRET_KEY'), process.env.OWNCLASS_SECRET_KEY];
  const secretPath = path.join(directory, 'secret.key');
  const activeSecret = fs.existsSync(secretPath) ? fs.readFileSync(secretPath, 'utf8').trim() : prevSec;
  if (activeSecret !== undefined) process.env.OWNCLASS_SECRET_KEY = activeSecret;
  let server;
  const sessions = [];
  try {
    const nowIso = () => now;
    server = createOwnClassV3Server({
      databasePath: path.join(directory, 'ownclass.db'),
      blobDir: path.join(directory, 'blobs'),
      backupDir: path.join(directory, 'backups'),
      sharedDir: path.join(directory, 'shared'),
      clock: { nowIso, monotonicMs: () => Date.parse(now) },
    });
    const cookies = new Map();
    const http = async (paper, role, resource, { binary = false } = {}) => {
      const subjectId = role === 'student' ? paper.studentId : paper.teacherId;
      const namespaceId = paper.namespaceId;
      const accountTable = role === 'student' ? 'host_students' : 'host_accounts';
      const accountId = role === 'student' ? 'student_id' : 'account_id';
      const db = server.handle.app.kernel.store.db;
      const key = JSON.stringify([role, namespaceId, subjectId]);
      if (!cookies.has(key)) {
        if (!db.prepare(`SELECT 1 FROM ${accountTable} WHERE namespace_id=? AND ${accountId}=?`).get(namespaceId, subjectId)) {
          return { error: 'Mapped portal account does not exist' };
        }
        const session = server.sessionStore.createSession({ subjectType: role, subjectId, namespaceId, nowIso: now, ttlMs: 60_000 });
        sessions.push(session.token);
        cookies.set(key, `${role === 'student' ? STUDENT_SESSION_COOKIE : TEACHER_SESSION_COOKIE}=${session.token}`);
      }
      if (!resource.startsWith('/api/') || resource.startsWith('//')) return { error: 'Invalid destination route' };
      if (activeSecret !== undefined) process.env.OWNCLASS_SECRET_KEY = activeSecret;
      const response = await server.app.fetch(
        new Request('http://127.0.0.1' + resource, { headers: { cookie: cookies.get(key), 'x-portal': role } }),
      );
      if (!response.ok) return { status: response.status, error: `HTTP ${response.status} from ${resource}` };
      if (binary) return { bytes: Buffer.from(await response.arrayBuffer()) };
      const body = await response.json();
      return body.ok === true ? { data: body.value ?? body.data } : { error: `Portal returned unsuccessful result for ${resource}` };
    };
    return await reconcileLegacyExpectations(expected, http, runIdToUuid, makeAuditProbe(server));
  } finally {
    if (server) {
      for (const token of sessions) server.sessionStore.revokeToken(token);
      server.close();
    }
    if (hadSec) process.env.OWNCLASS_SECRET_KEY = prevSec;
    else delete process.env.OWNCLASS_SECRET_KEY;
  }
}

if (typeof process.send === 'function') process.once('message', async ({ directory, expected, now }) => {
  let server;
  let listener;
  const sessions = [];
  try {
    const nowIso = () => now;
    server = createOwnClassV3Server({
      databasePath: path.join(directory, 'ownclass.db'),
      blobDir: path.join(directory, 'blobs'),
      backupDir: path.join(directory, 'backups'),
      sharedDir: path.join(directory, 'shared'),
      clock: { nowIso, monotonicMs: () => Date.parse(now) },
    });
    listener = createServer(getRequestListener(server.app.fetch));
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const origin = `http://127.0.0.1:${listener.address().port}`;
    const cookies = new Map();
    const http = async (paper, role, resource, { binary = false } = {}) => {
      const subjectId = role === 'student' ? paper.studentId : paper.teacherId;
      const namespaceId = paper.namespaceId;
      const accountTable = role === 'student' ? 'host_students' : 'host_accounts';
      const accountId = role === 'student' ? 'student_id' : 'account_id';
      const db = server.handle.app.kernel.store.db;
      const key = JSON.stringify([role, namespaceId, subjectId]);
      if (!cookies.has(key)) {
        // Offline operator already has the database and source-account identities. Issue
        // short-lived normal sessions so all destination data still crosses portal authorization.
        if (!db.prepare(`SELECT 1 FROM ${accountTable} WHERE namespace_id=? AND ${accountId}=?`).get(namespaceId, subjectId)) {
          return { error: 'Mapped portal account does not exist' };
        }
        const session = server.sessionStore.createSession({ subjectType: role, subjectId, namespaceId, nowIso: now, ttlMs: 60_000 });
        sessions.push(session.token);
        cookies.set(key, `${role === 'student' ? STUDENT_SESSION_COOKIE : TEACHER_SESSION_COOKIE}=${session.token}`);
      }
      if (!resource.startsWith('/api/') || resource.startsWith('//')) return { error: 'Invalid destination route' };
      const response = await fetch(origin + resource, { headers: { cookie: cookies.get(key), 'x-portal': role }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) return { status: response.status, error: `HTTP ${response.status} from ${resource}` };
      if (binary) return { bytes: Buffer.from(await response.arrayBuffer()) };
      const body = await response.json();
      return body.ok === true ? { data: body.value ?? body.data } : { error: `Portal returned unsuccessful result for ${resource}` };
    };
    const results = await reconcileLegacyExpectations(expected, http, runIdToUuid, makeAuditProbe(server));
    process.send({ results });
  } catch (error) {
    process.send({ error: error instanceof Error ? error.message : String(error) });
  } finally {
    if (listener) {
      listener.closeAllConnections();
      await new Promise(resolve => listener.close(resolve));
    }
    if (server) {
      for (const token of sessions) server.sessionStore.revokeToken(token);
      server.close();
    }
    process.disconnect();
  }
});
