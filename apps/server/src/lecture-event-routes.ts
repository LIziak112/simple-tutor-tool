import type { ActorContext } from '@learning-kernel/core';
import type Database from 'better-sqlite3';
import type { Context } from 'hono';
import {
  learningEventBatchDataSchema,
  lectureEventBatchRequestSchema,
} from '@tutor/contract';
import { CourseLearningError, type CourseLearningService } from './course-learning-service.js';
import { registerInitializedSqliteTables } from './host-stagec-kv.js';
import type { MountStudentPortalDeps } from './student-portal-types.js';

const LECTURE_EVENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS host_lecture_events (
  namespace_id TEXT NOT NULL,
  student_id TEXT NOT NULL REFERENCES host_students(student_id) ON DELETE CASCADE,
  lecture_id TEXT NOT NULL REFERENCES host_library_lectures(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  device_id TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, student_id, lecture_id, event_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_hle_ns_student_recorded
  ON host_lecture_events(namespace_id, student_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_hle_ns_lecture_recorded
  ON host_lecture_events(namespace_id, lecture_id, recorded_at);
`;

const lectureEventInitializedDbs = new WeakSet<Database.Database>();

export function ensureLectureEventSchema(db: ReturnType<MountStudentPortalDeps['getDb']>): void {
  if (lectureEventInitializedDbs.has(db)) {
    return;
  }
  db.exec(LECTURE_EVENT_SCHEMA);
  lectureEventInitializedDbs.add(db);
  registerInitializedSqliteTables(db, ['host_lecture_events']);
}

class LectureEventIdConflict extends Error {}

export function mountLectureEventRoutes({
  app,
  getDb,
  clock,
  readJsonBounded,
  studentActor,
  courseLearning,
}: Pick<MountStudentPortalDeps, 'app' | 'getDb' | 'clock' | 'readJsonBounded'> & {
  studentActor: (context: Context) => ActorContext | null;
  courseLearning: CourseLearningService;
}) {
  ensureLectureEventSchema(getDb());

  app.post('/api/student/events/deliver', async (c) => {
    if (!studentActor(c)) {
      return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const actor = studentActor(c);
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const parsed = lectureEventBatchRequestSchema.safeParse(body.data);
    if (!parsed.success || !parsed.data.delivery) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '讲义事件批次缺少有效的投递范围。' }, 400);
    }
    const { events, delivery, deviceId } = parsed.data;
    const { ownerId, lectureId, eventIds } = delivery;
    if (ownerId !== actor.principalId) {
      return c.json({ ok: false, error: 'EVENT_ACCOUNT_CHANGED', message: '事件所属的学生账号已切换。' }, 403);
    }
    if (eventIds.length !== events.length || new Set(eventIds).size !== eventIds.length ||
      events.some((event) => 'lectureId' in event && event.lectureId !== lectureId)) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '事件标识与讲义范围必须与批次一致。' }, 400);
    }

    const db = getDb();
    try {
      const accepted = db.transaction(() => {
        const lecture = courseLearning.lectureDetail(actor, lectureId);
        if (lecture.markdown === null) {
          throw new CourseLearningError('NOT_FOUND', '讲义不存在或尚未开放。', 404);
        }
        const insert = db.prepare(`
          INSERT INTO host_lecture_events
            (namespace_id, student_id, lecture_id, event_id, payload_json, device_id, recorded_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (namespace_id, student_id, lecture_id, event_id) DO NOTHING
        `);
        const hasSameEvent = db.prepare(`
          SELECT 1 FROM host_lecture_events
          WHERE namespace_id = ? AND student_id = ? AND lecture_id = ? AND event_id = ? AND payload_json = ?
        `);
        const recordedAt = clock.nowIso();
        let insertedCount = 0;
        for (const [index, event] of events.entries()) {
          const key = [actor.namespaceId, actor.principalId, lectureId, eventIds[index]!];
          const payload = JSON.stringify(event);
          const inserted = insert.run(...key, payload, deviceId ?? null, recordedAt).changes;
          if (!inserted && !hasSameEvent.get(...key, payload)) {
            throw new LectureEventIdConflict();
          }
          insertedCount += inserted;
        }
        return insertedCount;
      }).immediate();

      const data = learningEventBatchDataSchema.parse({ accepted, acknowledgedIds: eventIds });
      return c.json({ ok: true, data });
    } catch (error) {
      if (error instanceof LectureEventIdConflict) {
        return c.json({ ok: false, error: 'EVENT_ID_CONFLICT', message: '事件标识已用于同一范围内的另一条事件。' }, 409);
      }
      if (error instanceof CourseLearningError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });
}
