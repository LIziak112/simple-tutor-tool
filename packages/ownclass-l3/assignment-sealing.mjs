import { digest } from './receipts.mjs';

function reject(status, code, message) {
  throw Object.assign(new Error(message), { status, code });
}

export function createAssignmentSealing({ get, all, run, atomically, once, runFor, apply }) {
  function sealExpired(teacher, id, nonce, { deadlineRevision, deadlineMs }) {
    return atomically(() => {
      const row = runFor(teacher, id, 'teacher');
      const system = { space: row.space, id: 'system_auto_seal', role: 'system' };
      const request = { type: 'seal', deadlineRevision, deadlineMs };
      return once(system, id, 'seal', nonce, request, () => {
        // 延期后即使截止时间相同，旧任务也不能封存新一轮作答。
        if ((row.state.deadlineRevision ?? 1) !== deadlineRevision || row.deadlineMs !== deadlineMs) {
          throw new Error('NOT_OPEN');
        }
        const ack = apply(system, row, { type: 'seal' });
        const submittedAt = new Date(row.now).toISOString();
        run(`INSERT INTO oc_pages(run,slot,layer,rev,content) VALUES(?,-1,'meta',1,?)
             ON CONFLICT(run,slot,layer) DO UPDATE SET rev=oc_pages.rev+1,
             content=json_set(oc_pages.content,'$.submittedAt',?)`, id, JSON.stringify({ submittedAt }), submittedAt);
        return { ack };
      }).ack;
    });
  }

  function assignment(teacher, cohortId) {
    if (teacher?.role !== 'teacher' || !get("SELECT 1 FROM memberships WHERE space=? AND id=? AND role='teacher'",
      teacher.space, teacher.id)) {
      reject(403, 'FORBIDDEN', '仅任课教师可结束延期窗口');
    }
    const cohort = get('SELECT * FROM cohort_sessions WHERE space_id=? AND cohort_id=?', teacher.space, cohortId);
    const policy = cohort && JSON.parse(cohort.policy_json);
    if (!policy || policy.deletedAt || (policy.sourceType ?? 'assignment') !== 'assignment') {
      reject(404, 'ASSIGNMENT_NOT_FOUND', '找不到这份作业');
    }
    return cohort;
  }

  function preview(teacher, cohort) {
    const rows = all(`SELECT r.id, r.student, o.seq, json_extract(r.state,'$.phase') AS phase,
        (SELECT max(l.seq) FROM event_links l WHERE l.run=r.id) AS lastEvent
      FROM oc_runs r LEFT JOIN run_order o ON o.rid=r.id
      WHERE r.space=? AND r.cohort_id=? ORDER BY r.student, o.seq DESC, r.id DESC`,
    teacher.space, cohort.cohort_id);
    const students = new Set();
    const roster = [];
    const jobs = [];
    const counts = { eligibleCount: 0, unstartedCount: 0, extendedCount: 0, sealedCount: 0, openCount: 0 };
    for (const entry of rows) {
      // 同一学生重做后，旧轮次仅供回看。与学生端按创建顺序选取最新一轮的规则一致。
      if (students.has(entry.student)) continue;
      students.add(entry.student);
      const row = runFor(teacher, entry.id, 'teacher');
      const { state, deadlineMs } = row;
      roster.push([entry, row.lock, deadlineMs, row.deadline_override_ms, state]);
      if (state.phase === 'LOCKED_EXPIRED') {
        counts.eligibleCount++;
        if (entry.phase === 'NOT_STARTED' || (entry.phase === 'LOCKED_EXPIRED' &&
            !state.slots.some(slot => slot.submitted) &&
            !get(`SELECT 1 FROM event_links l JOIN causal_events e USING(seq) WHERE l.run=?
              AND json_valid(e.payload) AND json_extract(e.payload,'$.body.cmd.type')='begin' LIMIT 1`, entry.id))) {
          counts.unstartedCount++;
        }
        jobs.push({ id: entry.id, deadlineRevision: state.deadlineRevision ?? 1, deadlineMs });
      } else if (state.phase === 'SUBMITTED_FROZEN' || state.phase === 'RELEASED') {
        counts.sealedCount++;
      } else if (row.deadline_override_ms !== null || state.deadlineRevision > 1) {
        counts.extendedCount++;
      } else {
        counts.openCount++;
      }
    }
    const version = digest([teacher.id, cohort, roster]);
    return { summary: { version, ...counts }, jobs };
  }

  function previewAssignmentSeal(teacher, cohortId) {
    return preview(teacher, assignment(teacher, cohortId)).summary;
  }

  function sealExpiredAssignment(teacher, cohortId, { id, version, clientMutationId }) {
    return atomically(() => {
      const cohort = assignment(teacher, cohortId);
      // 教师确认单与每张卷的系统封存收据共用任务号，整批在同一个事务内落账。
      const jobId = digest([teacher.space, teacher.id, cohortId, version, clientMutationId]);
      const request = { type: 'seal_expired_assignment', id, cohortId, version, jobId };
      return once(teacher, null, request.type, clientMutationId, request, () => {
        const { summary, jobs } = preview(teacher, cohort);
        if (summary.version !== version) {
          reject(409, 'ASSIGNMENT_SEAL_STALE', '作答或延期状态已变化，请重新查看并确认');
        }
        if (!jobs.length) reject(409, 'NO_EXPIRED_RUNS', '当前没有可封存的过期答卷');
        for (const job of jobs) sealExpired(teacher, job.id, jobId, job);
        return { ack: { id, version, clientMutationId, sealedCount: jobs.length } };
      }).ack;
    });
  }

  return { sealExpired, previewAssignmentSeal, sealExpiredAssignment };
}
