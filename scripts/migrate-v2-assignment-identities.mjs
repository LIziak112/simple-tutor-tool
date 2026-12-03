import { createHash } from 'node:crypto';
import { teacherAssignmentSchema } from '@tutor/contract';

const assignmentIdSchema = teacherAssignmentSchema.shape.id;

function legacyAssignmentUuid(teacherId, sourceId, attempt) {
  const digest = createHash('sha256').update(JSON.stringify(['ownclass:v2:assignment', teacherId, sourceId, attempt])).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export function planLegacyAssignmentIds(assignments) {
  const source = new Map();
  const targets = new Map();
  const reserved = new Set();
  for (const { id, teacher_id: teacherId } of assignments) {
    if (typeof id !== 'string' || !id || source.has(id)) {
      throw new Error(`Legacy assignment identity is missing or ambiguous: ${JSON.stringify(id)}`);
    }
    source.set(id, teacherId);
    if (assignmentIdSchema.safeParse(id).success) {
      targets.set(id, id);
      reserved.add(id.toLowerCase());
    }
  }

  // Reserve all authentic UUIDs first, then allocate in source-ID order so
  // collision resolution is independent of creation time or database row order.
  for (const id of [...source.keys()].sort()) {
    if (targets.has(id)) continue;
    let attempt = 0;
    let target = legacyAssignmentUuid(source.get(id), id, attempt);
    while (reserved.has(target)) target = legacyAssignmentUuid(source.get(id), id, ++attempt);
    reserved.add(target);
    targets.set(id, target);
  }
  return targets;
}

export function readLegacyAssignmentIds(db) {
  return planLegacyAssignmentIds(db.prepare('SELECT id, teacher_id FROM assignments').all());
}
