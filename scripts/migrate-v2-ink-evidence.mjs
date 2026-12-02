import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { computeJcsDigest } from '@learning-kernel/core';
import { readableInkPngSize } from '@ownclass/plugins';
import {
  annotationDocSchema, annotationSurfaceLayoutSchema, historicalAnnotationSchema, inkDocSchema, noteDocSchema, questionSchema,
} from '@tutor/contract';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const invalid = reason => ({ ok: false, reason });
const evidence = value => ({ ok: true, value });

function readBlob(source, directory, reference, limit, suffix) {
  if (typeof reference !== 'string') return invalid('No blob reference');
  const root = path.resolve(source, directory);
  // The old host also ran on Windows and used path.join for some stored relative paths.
  const candidate = path.resolve(source, reference.replaceAll('\\', '/'));
  const within = file => {
    const relative = path.relative(root, file);
    return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  if (!within(candidate) || !candidate.endsWith(suffix)) return invalid('Blob reference falls outside its asset directory');
  try {
    if (!within(fs.realpathSync(candidate))) return invalid('Blob link falls outside its asset directory');
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile() || stat.size > limit) return invalid('Blob is not a bounded regular file');
    return evidence(fs.readFileSync(candidate));
  } catch (error) {
    if (error.code === 'ENOENT') return invalid('Referenced blob is missing');
    throw error;
  }
}

function readDocument(source, directory, reference, hash, schema, outputLimit) {
  const stored = readBlob(source, directory, reference, outputLimit, '.json.gz');
  if (!stored.ok) return stored;
  let decoded;
  let parsed;
  try {
    const bytes = stored.value;
    decoded = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: outputLimit }) : bytes;
    parsed = JSON.parse(decoded.toString('utf8'));
  } catch (error) {
    return invalid(`Invalid compressed document: ${error.message}`);
  }
  const digest = sha256(decoded);
  if (hash !== undefined && hash !== digest) return invalid('Decoded document does not match its recorded SHA-256');
  const result = schema.safeParse(parsed);
  return result.success ? evidence({ document: result.data, digest }) : invalid('Document does not match its versioned schema');
}

function readPng(source, directory, reference, width, height, expectedHash) {
  const bytes = readBlob(source, directory, reference, 8 * 1024 * 1024, '.png');
  if (!bytes.ok) return bytes;
  const image = bytes.value;
  const size = readableInkPngSize(image);
  if (!size) return invalid('Original PNG cannot be decoded within the image budget');
  if (size.width !== width || size.height !== height) return invalid('PNG geometry does not match its recorded dimensions');
  const digest = sha256(image);
  if (expectedHash !== undefined && digest !== expectedHash) return invalid('PNG does not match its recorded SHA-256');
  return evidence({ width, height, sha256: digest, pngBase64: image.toString('base64') });
}

export function readLegacyAnnotation(source, response, row) {
  if (!['scratch', 'correction'].includes(row.phase) || row.question_id !== response.question_id || row.base_attempt_id !== response.attempt_id
    || row.base_question_id !== response.question_id || row.phase !== row.base_phase
    || row.question_revision_id !== response.id || row.state !== 'ready') return invalid('Annotation base is not bound to this frozen response and phase');
  const snapshot = questionSchema.safeParse(JSON.parse(response.question_snapshot_json));
  // v2 hashes the validated snapshot using lexicographic JSON object key order.
  if (!snapshot.success || computeJcsDigest(snapshot.data).split(':').at(-1) !== row.snapshot_hash) return invalid('Annotation base refers to different frozen content');
  const body = readDocument(source, 'blobs/annotation-bodies', row.body_path, row.hash, annotationDocSchema, 8 * 1024 * 1024);
  if (!body.ok) return body;
  const base = readPng(source, 'blobs/annotations', row.image_path, row.pixel_width, row.pixel_height, row.image_hash);
  if (!base.ok) return base;
  if (body.value.document.baseWidth !== base.value.width || body.value.document.baseHeight !== base.value.height) return invalid('Annotation vectors and base PNG use different geometry');
  let layout = null;
  if (row.layout_json) {
    let raw;
    try { raw = JSON.parse(row.layout_json); }
    catch (error) { return invalid(`Invalid annotation layout JSON: ${error.message}`); }
    const parsed = annotationSurfaceLayoutSchema.safeParse(raw);
    if (!parsed.success) return invalid('Original annotation layout does not match its versioned schema');
    if (parsed.data.questionRevisionId !== response.id) return invalid('Original annotation layout is bound to a different frozen response revision');
    if (parsed.data.renderVersion !== row.base_render_version
      || Math.ceil(parsed.data.cssWidth * parsed.data.pixelRatio) !== base.value.width
      || Math.ceil(parsed.data.cssHeight * parsed.data.pixelRatio) !== base.value.height) {
      return invalid('Original annotation layout does not match its frozen base render version and geometry');
    }
    layout = parsed.data;
  }
  const record = historicalAnnotationSchema.safeParse({
    sourceRevision: row.revision, phase: row.phase, sourceResponseId: response.id,
    sealedAt: row.sealed_at, access: !row.sealed_at && layout ? 'editable' : 'view_only',
    layout, document: body.value.document, bodySha256: body.value.digest, base: base.value,
  });
  return record.success ? evidence(record.data) : invalid('Malformed annotation version or base');
}

export function makeLegacyInkEvidenceReaders(db, source, hasTable) {
  const annotations = hasTable(db, 'annotations') && hasTable(db, 'annotation_bases') ? db.prepare(`
    SELECT a.*, b.attempt_id AS base_attempt_id, b.question_id AS base_question_id, b.phase AS base_phase,
      b.question_revision_id, b.state, b.snapshot_hash, b.base_render_version, b.layout_json, b.image_path, b.image_hash,
      b.pixel_width, b.pixel_height FROM annotations a LEFT JOIN annotation_bases b ON b.id=a.base_id
      WHERE a.attempt_id=? AND a.revision>0 ORDER BY a.question_id,a.phase,a.id`) : undefined;
  const scratch = hasTable(db, 'submission_evidence') && hasTable(db, 'note_versions') && hasTable(db, 'notes') ? db.prepare(`
    SELECT e.state, e.version_id, v.revision, v.body_path, v.hash, v.stroke_count, v.point_count,
      v.paper_width, v.paper_height, n.attempt_id, n.question_id, n.question_revision_id, n.phase
      FROM submission_evidence e LEFT JOIN note_versions v ON v.id=e.version_id LEFT JOIN notes n ON n.id=v.note_id
      WHERE e.attempt_id=? AND e.question_id=?`) : undefined;
  const ink = hasTable(db, 'ink') ? db.prepare('SELECT * FROM ink WHERE id=?') : undefined;
  function inspectScratch(response) {
    const rows = scratch?.all(response.attempt_id, response.question_id) ?? [];
    if (rows.length === 0) return { kind: 'unrecorded', value: { state: 'legacy_unverified', reason: 'No submission evidence row' } };
    const [row] = rows;
    const entityId = row.version_id ?? response.id;
    // Preserve the public fallback while retaining the explicit source claim for reconciliation.
    const invalidClaim = (reason, state = 'legacy_unverified') => ({ kind: 'invalid', entityId, reason, value: { state, reason } });
    if (rows.length !== 1) return invalidClaim('Ambiguous explicit submission evidence');
    if (!row.version_id && row.state === 'legacy_unverified') return { kind: 'unrecorded', entityId, value: { state: row.state } };
    if (!row.version_id && (row.state === 'none' || row.state === 'missing')) return { kind: 'declared', entityId, value: { state: row.state } };
    if (row.state !== 'frozen' || !row.version_id || !Number.isSafeInteger(row.revision) || row.revision < 1
      || row.attempt_id !== response.attempt_id || row.question_id !== response.question_id
      || row.question_revision_id !== response.id || row.phase !== 'scratch') {
      return invalidClaim('Sealed note does not identify this response and scratch version');
    }
    const body = readDocument(source, 'blobs/notes', row.body_path, row.hash, noteDocSchema, 32 * 1024 * 1024);
    if (!body.ok) return invalidClaim(body.reason, 'missing');
    const { document, digest } = body.value;
    if (document.ink.width !== row.paper_width || document.paperHeightLogical !== row.paper_height
      || document.ink.strokes.length !== row.stroke_count
      || document.ink.strokes.reduce((total, stroke) => total + stroke.points.length, 0) !== row.point_count) {
      return invalidClaim('Sealed note geometry or counts disagree with the version row');
    }
    return { kind: 'declared', entityId, value: { state: 'frozen', versionId: row.version_id, revision: row.revision, bodySha256: digest, document } };
  }

  return {
    annotationRows: attemptId => annotations?.all(attemptId) ?? [],
    inspectScratch,
    readScratch: response => inspectScratch(response).value,
    readHandwriting(response, submittedAt) {
      if (response.ink_id == null) return null;
      const row = ink?.get(response.ink_id);
      if (!row || row.attempt_id !== response.attempt_id || row.question_id !== response.question_id) return invalid('Ink identity does not match the submitted response');
      if (row.updated_at && !(Date.parse(row.updated_at) <= Date.parse(submittedAt))) return invalid('Ink row reflects a write after the submission');
      const dir = path.join('blobs', 'ink', row.attempt_id);
      const body = readDocument(source, dir, row.strokes_path, undefined, inkDocSchema, 32 * 1024 * 1024);
      if (!body.ok) return body;
      const png = readPng(source, dir, row.png_path, row.width, row.height);
      if (!png.ok) return png;
      const { document } = body.value;
      const snapshotPngBase64 = png.value.pngBase64;
      const value = document.engine === 'atrament'
        ? { engine: document.engine, logicalWidth: document.data.width, strokes: document.data.strokes, deleted: document.data.deleted, snapshotPngBase64 }
        : { engine: document.engine, logicalWidth: 1000, elements: document.data.scene.elements, snapshotPngBase64 };
      return { ...evidence(value), size: { width: png.value.width, height: png.value.height } };
    },
  };
}
