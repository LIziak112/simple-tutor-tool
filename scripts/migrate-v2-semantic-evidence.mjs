import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { annotationPhaseSchema } from '@tutor/contract';
import { readLegacyAnnotation } from './migrate-v2-ink-evidence.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const roles = ['student', 'teacher'];

export function collectEvidence(source, ink, attempt, response, delivery, originals) {
  const annotations = originals.filter(original => original.question_revision_id === response.id).map(original => {
    const decoded = readLegacyAnnotation(source, response, original);
    return decoded.ok ? { id: original.id, phase: original.phase, value: decoded.value }
      : { id: original.id, phase: original.phase, unknown: decoded.reason };
  });
  let scratch = ink.inspectScratch(response);
  const scratchDraft = delivery === 'draft' ? ink.readScratchDraft(response) : null;
  if (delivery === 'draft' && scratch.kind !== 'invalid') {
    scratch = scratch.value.state === 'frozen'
      ? { ...scratch, kind: 'invalid', reason: 'Explicit sealed scratch has no original delivery for this response' }
      : { kind: 'absent', value: { state: 'none' } };
  }

  let handwriting = { kind: 'absent', state: 'none' };
  if (response.ink_id != null && delivery === 'explicit_blank') {
    // A historical blank can point to draft ink. The destination must not expose it as a delivery.
    handwriting = { kind: 'unrecorded', state: 'legacy_unverified', id: response.ink_id };
  } else if (response.ink_id != null && (delivery === 'submitted' || delivery === 'draft')) {
    const at = response.submitted_at ?? attempt.submitted_at ?? attempt.frozen_at ?? attempt.last_activity_at ?? attempt.started_at;
    const expected = ink.readHandwriting(response, delivery === 'draft' ? null : at);
    if (expected?.ok) {
      const { engine, logicalWidth, strokes, deleted, elements, snapshotPngBase64 } = expected.value;
      handwriting = { kind: delivery === 'draft' ? 'draft' : 'bound', state: 'none', id: response.ink_id, engine, logicalWidth, strokes,
        deleted: engine === 'atrament' ? deleted ?? [] : undefined, elements,
        sha256: sha256(Buffer.from(snapshotPngBase64, 'base64')), size: expected.size,
        revision: expected.revision, savedAt: expected.savedAt ?? at };
    } else {
      handwriting = { kind: 'invalid', id: response.ink_id, reason: expected?.reason ?? 'No original delivered handwriting evidence' };
    }
  }
  return { annotations, scratch, handwriting, scratchDraft };
}

async function compareAnnotations(paper, q, http, record) {
  const scope = [paper.runId, q.nodeId].map(encodeURIComponent).join('/');
  for (const bad of q.evidence.annotations.filter(e => !annotationPhaseSchema.safeParse(e.phase).success)) {
    record('annotation', 'insufficient_evidence', bad.unknown ?? 'Invalid original annotation phase', bad.id);
  }
  for (const phase of annotationPhaseSchema.options) {
    const matches = q.evidence.annotations.filter(a => a.phase === phase);
    const [expected] = matches;
    if (matches.length > 1 || expected?.unknown) {
      record('annotation', 'insufficient_evidence', matches.length > 1
        ? 'Ambiguous original annotations for the frozen response and phase' : expected.unknown, expected.id);
      continue;
    }

    const responses = await Promise.all(roles.map(role => http(paper, role, '/api/v3/annotations/' + scope + '?phase=' + phase)));
    const failure = responses.map(({ data, error }, index) => {
      const observed = data?.historical;
      const entityId = expected?.id ?? observed?.sourceResponseId;
      const reject = reason => ({ reason: roles[index] + ': ' + reason, entityId });
      if (error || data?.historicalIssue) return reject(error ?? data.historicalIssue);
      if (!expected) return observed ? reject('No original annotation exists for this frozen response and phase') : null;
      const original = expected.value;
      const wrongLayout = observed && (!same(observed.layout, original.layout)
        || observed.layout != null && observed.layout.questionRevisionId !== q.id);
      if (wrongLayout) return reject('Authorized annotation layout differs from the original frozen response revision or geometry');
      if (observed?.sourceRevision !== original.sourceRevision || observed.sourceResponseId !== q.id
        || observed.phase !== original.phase || observed.sealedAt !== original.sealedAt || observed.access !== original.access
        || observed.bodySha256 !== original.bodySha256 || !same(observed.document, original.document)
        || observed.base?.width !== original.base.width || observed.base.height !== original.base.height
        || observed.base.sha256 !== original.base.sha256 || typeof observed.base.pngBase64 !== 'string'
        || sha256(Buffer.from(observed.base.pngBase64, 'base64')) !== original.base.sha256) {
        return reject('Copied original annotation is unreadable or differs for the authorized frozen node');
      }
      return null;
    }).find(Boolean);
    if (failure) record('annotation', 'failed', failure.reason, failure.entityId);
    else record('annotation', expected ? 'verified' : 'not_applicable');
  }
}

function compareScratch(q, surfaces, record) {
  const { kind, value, entityId, reason } = q.evidence.scratch;
  if (kind === 'invalid') {
    record('scratch', 'insufficient_evidence', reason, entityId);
    return;
  }
  const wrong = roles.find(role => {
    const observed = surfaces[role].scratchEvidence;
    return observed?.state !== value.state || (role === 'teacher' && surfaces[role].hasScratch !== (value.state === 'frozen'))
      || (value.state === 'frozen' && !same(observed, value));
  });
  if (wrong) {
    record('scratch', 'failed', 'Authorized original scratch does not match the sealed version or declared role on ' + wrong
      + ' (expected ' + value.state + ', found ' + (surfaces[wrong].scratchEvidence?.state ?? 'absent') + ')', entityId);
  } else if (kind === 'unrecorded') {
    record('scratch', 'insufficient_evidence', value.reason ?? 'No verified original scratch version', entityId, false);
  } else record('scratch', kind === 'absent' ? 'not_applicable' : 'verified');
}

function artifactPath(url, runId, nodeId, png) {
  if (typeof url !== 'string' || !url.startsWith('/api/kernel/artifacts/ownclass.ink/')) return null;
  const parsed = new URL(url, 'http://127.0.0.1');
  if (!/^\/api\/kernel\/artifacts\/ownclass\.ink\/[A-Za-z0-9._-]+\/[1-9][0-9]*$/.test(parsed.pathname)
    || parsed.searchParams.get('runId') !== runId || parsed.searchParams.get('nodeId') !== nodeId
    || (png ? parsed.searchParams.get('format') !== 'png' : parsed.searchParams.has('format'))) return null;
  return parsed.pathname;
}

async function compareHandwriting(paper, q, surfaces, http, record, claimedInk) {
  const expected = q.evidence.handwriting;
  if (expected.kind === 'invalid') {
    record('submitted_ink', 'insufficient_evidence', expected.reason, expected.id);
    return;
  }
  if (expected.kind !== 'bound') {
    const wrong = roles.find(role => surfaces[role].inkState !== expected.state || surfaces[role].ink != null);
    if (wrong) {
      record('submitted_ink', 'failed',
        'No original handwriting delivery for this response; ' + wrong + ' exposes ' + (surfaces[wrong].inkState ?? 'no state'),
        surfaces[wrong].ink?.inkId ?? expected.id);
    } else if (expected.kind === 'unrecorded') {
      record('submitted_ink', 'insufficient_evidence', 'Original blank response points to ink without a formal delivery', expected.id, false);
    } else record('submitted_ink', 'not_applicable');
    return;
  }

  const ink = surfaces.student.ink;
  const documentPath = artifactPath(ink?.documentUrl, paper.runId, q.nodeId, false);
  const imagePath = artifactPath(ink?.pngUrl, paper.runId, q.nodeId, true);
  const mismatch = roles.find(role => surfaces[role].inkState !== 'frozen' || !same(surfaces[role].ink, ink));
  if (mismatch || !documentPath || documentPath !== imagePath
    || ink.width !== expected.size.width || ink.height !== expected.size.height
    || ink.hasStrokes !== ((expected.strokes ?? expected.elements).length > 0)) {
    record('submitted_ink', 'failed', 'Submitted handwriting is not readable as its original vector and PNG at the authorized delivery', expected.id);
    return;
  }
  const claim = JSON.stringify([paper.namespaceId, documentPath]);
  const previous = claimedInk.get(claim);
  if (previous) {
    record('submitted_ink', 'failed', 'Submitted handwriting also claims original response ' + previous, expected.id);
    return;
  }
  claimedInk.set(claim, q.id);

  const observed = await Promise.all(roles.map(async role => {
    const [vector, png] = await Promise.all([
      http(paper, role, ink.documentUrl),
      http(paper, role, ink.pngUrl, { binary: true }),
    ]);
    return matchesOriginalHandwriting(vector.data?.representation, png.bytes, expected);
  }));
  const missing = roles.find((_, index) => !observed[index]);
  if (missing) record('submitted_ink', 'failed', 'Submitted handwriting is not readable as its original vector and PNG on ' + missing, expected.id);
  else record('submitted_ink', 'verified');
}

export function matchesOriginalHandwriting(vector, png, expected) {
  return Boolean(png && sha256(png) === expected.sha256 && vector?.engine === expected.engine
    && vector.logicalWidth === expected.logicalWidth && same(vector.strokes, expected.strokes)
    && same(vector.deleted, expected.deleted) && same(vector.elements, expected.elements));
}

export async function reconcileEvidence(paper, q, surfaces, http, record, claimedInk) {
  await compareAnnotations(paper, q, http, record);
  compareScratch(q, surfaces, record);
  await compareHandwriting(paper, q, surfaces, http, record, claimedInk);
}
