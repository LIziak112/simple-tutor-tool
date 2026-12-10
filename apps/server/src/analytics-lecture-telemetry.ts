import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { NamespaceId, PrincipalId } from '@learning-kernel/core';
import type { SqliteCognitiveStore } from '@ownclass/cognitive-core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  analyticsLectureReadingMapSchema,
  getDirective,
  lectureEventSchema,
  type AnalyticsLectureMapEntry,
  type LectureEvent,
} from '@tutor/contract';
import { analyzeLectureStructure, processor } from '@tutor/md-dsl';
import { z } from 'zod';
import { formalAiTaskRecordSchema } from './formal-ai-task-context.js';
import { publicStudentId } from './host-crypto-primitives.js';
import { ensureLectureEventSchema } from './lecture-event-routes.js';

type AnalyticsLectureReadingMap = z.infer<typeof analyticsLectureReadingMapSchema>;

const FOLD_DIRECTIVE_NAMES = new Set(['hint', 'solution', 'fold']);

/** 单步活跃停留时长增量上限：10 分钟（600s），拦截锁屏休眠数小时唤醒产生的脏峰值 */
export const MAX_SINGLE_STEP_DWELL_MS = 600_000;

/** 客户端离线补传容忍的时钟前偏窗口（24h），用于 SQL 层 recorded_at 下界预裁剪 */
const RECORDED_AT_LOWER_BOUND_SKEW_MS = 86_400_000;

const MAX_SKELETON_CACHE_ENTRIES = 128;

/** 讲义阅读地图行为推断阈值（全部为时间代理的行为推断，非注意力测量） */
const TRACE_THRESHOLDS = {
  charsPerSec: 5,
  mathOrMediaBonusSec: 3,
  minSectionExpectedSec: 5,
  minFoldExpectedSec: 4,
  sectionSkimmedRatio: 0.2,
  sectionPartialRatio: 0.6,
  sectionDeepRatio: 1.5,
  foldReadRatio: 0.8,
  stepsRushMedianPaceSec: 3,
} as const;

interface AstNodeLike {
  readonly type: string;
  readonly depth?: number;
  readonly name?: string;
  readonly value?: unknown;
  readonly children?: readonly unknown[];
}

function isAstNodeLike(v: unknown): v is AstNodeLike {
  return typeof v === 'object' && v !== null && typeof Reflect.get(v, 'type') === 'string';
}

function childAstNodes(node: AstNodeLike): AstNodeLike[] {
  return Array.isArray(node.children) ? node.children.filter(isAstNodeLike) : [];
}

function directiveNameOf(node: AstNodeLike): string {
  const raw = typeof node.name === 'string' ? node.name : '';
  return getDirective(raw)?.name ?? raw;
}

function headingPlainText(node: AstNodeLike): string {
  let out = '';
  const visitNode = (cur: AstNodeLike): void => {
    if ((cur.type === 'text' || cur.type === 'inlineMath' || cur.type === 'inlineCode') && typeof cur.value === 'string') {
      out += cur.value;
    }
    for (const child of childAstNodes(cur)) visitNode(child);
  };
  visitNode(node);
  return out;
}

function measureSubtree(node: AstNodeLike): { chars: number; bonus: number } {
  let chars = 0;
  let bonus = 0;
  const walk = (cur: AstNodeLike): void => {
    if (cur.type === 'yaml') return;
    if (cur.type === 'math' || cur.type === 'inlineMath' || cur.type === 'image') {
      bonus += 1;
      return;
    }
    if ((cur.type === 'containerDirective' || cur.type === 'leafDirective') && ['image', 'graph'].includes(directiveNameOf(cur))) {
      bonus += 1;
    }
    if ((cur.type === 'text' || cur.type === 'code' || cur.type === 'inlineCode') && typeof cur.value === 'string') {
      chars += cur.value.replace(/\s+/g, '').length;
    }
    for (const child of childAstNodes(cur)) walk(child);
  };
  walk(node);
  return { chars, bonus };
}

function expectedSecFromMetrics(minSec: number, chars: number, bonus: number): number {
  return Math.max(minSec, Math.ceil(chars / TRACE_THRESHOLDS.charsPerSec) + bonus * TRACE_THRESHOLDS.mathOrMediaBonusSec);
}

type LectureMapSkeleton = ReturnType<typeof parseLectureMapSkeleton>;

function parseLectureMapSkeleton(markdown: string) {
  const structure = analyzeLectureStructure(markdown);
  const parsedRoot: unknown = processor.parse(markdown);
  const root: AstNodeLike = isAstNodeLike(parsedRoot) ? parsedRoot : { type: 'root', children: [] };
  const sectionChars = new Array<number>(structure.sections.length).fill(0);
  const sectionBonus = new Array<number>(structure.sections.length).fill(0);
  const foldExpectedByDocIndex = new Map<number, number>();

  let currentSection = -1;
  let docIndex = 0;

  const walk = (node: AstNodeLike, insideFold: boolean): void => {
    for (const child of childAstNodes(node)) {
      if (child.type === 'yaml') continue;
      if (child.type === 'heading' && (child.depth === 2 || child.depth === 3)) {
        if (headingPlainText(child).trim().length > 0) currentSection += 1;
        continue;
      }
      if (child.type === 'containerDirective' || child.type === 'leafDirective') {
        docIndex += 1;
        const name = directiveNameOf(child);
        const isFold = FOLD_DIRECTIVE_NAMES.has(name);
        if (isFold) {
          const m = measureSubtree(child);
          foldExpectedByDocIndex.set(docIndex, expectedSecFromMetrics(TRACE_THRESHOLDS.minFoldExpectedSec, m.chars, m.bonus));
        } else if (!insideFold && currentSection >= 0 && ['image', 'graph'].includes(name)) {
          sectionBonus[currentSection] = (sectionBonus[currentSection] ?? 0) + 1;
        }
        walk(child, insideFold || isFold);
        continue;
      }
      if (!insideFold && currentSection >= 0) {
        if (child.type === 'math' || child.type === 'inlineMath' || child.type === 'image') {
          sectionBonus[currentSection] = (sectionBonus[currentSection] ?? 0) + 1;
          continue;
        }
        if ((child.type === 'text' || curHasTextValue(child)) && typeof child.value === 'string') {
          sectionChars[currentSection] = (sectionChars[currentSection] ?? 0) + child.value.replace(/\s+/g, '').length;
        }
      }
      walk(child, insideFold);
    }
  };
  walk(root, false);

  return {
    sections: structure.sections.map((s, idx) => ({
      ...s,
      expectedSec: expectedSecFromMetrics(TRACE_THRESHOLDS.minSectionExpectedSec, sectionChars[idx] ?? 0, sectionBonus[idx] ?? 0),
    })),
    folds: structure.folds.map((f) => ({
      ...f,
      expectedSec: foldExpectedByDocIndex.get(f.docIndex) ?? TRACE_THRESHOLDS.minFoldExpectedSec,
    })),
    steps: structure.steps,
  };
}

const lectureSkeletonCache = new Map<string, LectureMapSkeleton>();

function getCachedLectureMapSkeleton(lectureId: string, updatedAt: string, markdown: string): LectureMapSkeleton {
  const digest = crypto.createHash('sha256').update(markdown, 'utf8').digest('hex');
  const key = `${lectureId}\0${updatedAt}\0${markdown.length}\0${digest}`;
  const cached = lectureSkeletonCache.get(key);
  if (cached !== undefined) {
    lectureSkeletonCache.delete(key);
    lectureSkeletonCache.set(key, cached);
    return cached;
  }
  const parsed = parseLectureMapSkeleton(markdown);
  if (lectureSkeletonCache.size >= MAX_SKELETON_CACHE_ENTRIES) {
    const oldestKey = lectureSkeletonCache.keys().next().value;
    if (oldestKey !== undefined) lectureSkeletonCache.delete(oldestKey);
  }
  lectureSkeletonCache.set(key, parsed);
  return parsed;
}

function curHasTextValue(node: AstNodeLike): boolean {
  return node.type === 'code' || node.type === 'inlineCode';
}

function medianOfSortedOrUnsorted(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const left = sorted[mid - 1];
  const right = sorted[mid];
  return left !== undefined && right !== undefined ? (left + right) / 2 : null;
}

type NormalizedEvent = Exclude<LectureEvent, { readonly type: 'lecture_expand' }>;

function normalizeLectureEvents(events: readonly LectureEvent[]): NormalizedEvent[] {
  return events
    .map((ev, idx) => ({
      idx,
      ev:
        ev.type === 'lecture_expand'
          ? ({
              type: 'directive_interact',
              clientTs: ev.clientTs,
              host: 'lecture',
              lectureId: ev.lectureId,
              name: ev.directive,
              index: ev.index,
              action: 'open',
            } satisfies NormalizedEvent)
          : ev,
    }))
    .sort((a, b) => a.ev.clientTs - b.ev.clientTs || a.idx - b.idx)
    .map((item) => item.ev);
}

function computeLectureReadingMap(
  skeleton: LectureMapSkeleton,
  currentUpdatedAt: string,
  rawEvents: readonly LectureEvent[],
): AnalyticsLectureReadingMap {
  const events = normalizeLectureEvents(rawEvents);

  const sectionStates = skeleton.sections.map((s) => ({
    ...s,
    reached: false,
    rawDwellMs: 0,
    dwellMs: 0,
    firstFocusTs: null as number | null,
    sectionAnchorTs: null as number | null,
  }));
  const foldStates = new Map(
    skeleton.folds.map((f) => [
      f.docIndex,
      { ...f, opened: false, openCount: 0, firstOpenOffsetSec: null as number | null, rawDwellMs: 0, dwellMs: 0 },
    ]),
  );
  const stepsStates = new Map(
    skeleton.steps.map((st) => [
      st.docIndex,
      {
        docIndex: st.docIndex,
        hostHeadingIndex: st.hostHeadingIndex,
        total: st.totalSteps,
        revealedCount: 0,
        seenSteps: new Set<number>(),
        paceSec: [] as number[],
        lastRevealTs: null as number | null,
      },
    ]),
  );

  let visible = false;
  let idle = false;
  let prevTs: number | null = null;
  let sessionVisibleAnchorTs: number | null = null;
  let currentHeadingIndex: number | null = null;
  const openFolds = new Set<number>();
  let totalVisibleActiveMs = 0;
  let degradedEventCount = 0;

  for (const ev of events) {
    if (visible && prevTs !== null && ev.clientTs > prevTs) {
      const delta = Math.min(ev.clientTs - prevTs, MAX_SINGLE_STEP_DWELL_MS);
      if (!idle) totalVisibleActiveMs += delta;
      if (currentHeadingIndex !== null) {
        const sec = sectionStates[currentHeadingIndex];
        if (sec) {
          sec.rawDwellMs += delta;
          if (!idle) sec.dwellMs += delta;
        }
      }
      for (const docIdx of openFolds) {
        const fold = foldStates.get(docIdx);
        if (fold) {
          fold.rawDwellMs += delta;
          if (!idle) fold.dwellMs += delta;
        }
      }
    }

    const isWake =
      ev.type === 'lecture_visible' ||
      ev.type === 'lecture_section_focus' ||
      ev.type === 'lecture_toc_jump' ||
      ev.type === 'directive_interact';
    if (isWake && !visible) visible = true;
    if ((ev.type === 'lecture_section_focus' || ev.type === 'lecture_toc_jump' || ev.type === 'directive_interact') && idle) {
      idle = false;
    }

    const isLocalized =
      ev.type === 'lecture_section_focus' || ev.type === 'lecture_toc_jump' || ev.type === 'directive_interact';
    if (isLocalized && 'lectureUpdatedAt' in ev && ev.lectureUpdatedAt !== undefined && ev.lectureUpdatedAt !== currentUpdatedAt) {
      degradedEventCount += 1;
      if (visible) {
        prevTs = ev.clientTs;
        sessionVisibleAnchorTs ??= ev.clientTs;
      }
      continue;
    }

    switch (ev.type) {
      case 'lecture_visible':
        visible = true;
        sessionVisibleAnchorTs ??= ev.clientTs;
        break;
      case 'lecture_hidden':
        visible = false;
        idle = false;
        openFolds.clear();
        prevTs = null;
        sessionVisibleAnchorTs = null;
        for (const sec of sectionStates) sec.sectionAnchorTs = null;
        for (const st of stepsStates.values()) st.lastRevealTs = null;
        break;
      case 'idle_start':
        if (visible) idle = true;
        break;
      case 'idle_end':
        idle = false;
        break;
      case 'lecture_section_focus':
      case 'lecture_toc_jump': {
        const sec = sectionStates[ev.headingIndex];
        if (sec) {
          currentHeadingIndex = ev.headingIndex;
          sec.reached = true;
          sec.firstFocusTs ??= ev.clientTs;
          sec.sectionAnchorTs = ev.clientTs;
        }
        sessionVisibleAnchorTs ??= ev.clientTs;
        break;
      }
      case 'directive_interact': {
        if (ev.action === 'open' || ev.action === 'close') {
          const fold = foldStates.get(ev.index);
          if (fold) {
            if (ev.action === 'open') {
              fold.opened = true;
              fold.openCount += 1;
              openFolds.add(fold.docIndex);
              const hostSec = sectionStates[fold.hostHeadingIndex];
              if (fold.firstOpenOffsetSec === null && hostSec && hostSec.firstFocusTs !== null) {
                fold.firstOpenOffsetSec = Math.max(0, Math.round((ev.clientTs - hostSec.firstFocusTs) / 1000));
              }
            } else {
              openFolds.delete(fold.docIndex);
            }
          }
        } else if (ev.action === 'reveal') {
          const st = stepsStates.get(ev.index);
          if (st && ev.step >= 2 && ev.step <= st.total && !st.seenSteps.has(ev.step)) {
            st.seenSteps.add(ev.step);
            st.revealedCount = Math.min(st.total, Math.max(st.revealedCount, ev.step));
            const hostSec = sectionStates[st.hostHeadingIndex];
            const anchor = st.lastRevealTs ?? hostSec?.sectionAnchorTs ?? sessionVisibleAnchorTs;
            if (anchor !== null) {
              st.paceSec.push(Math.max(0, Math.round((ev.clientTs - anchor) / 1000)));
            }
            st.lastRevealTs = ev.clientTs;
          }
        }
        sessionVisibleAnchorTs ??= ev.clientTs;
        break;
      }
      case 'net_offline':
      case 'net_online':
        break;
    }

    if (ev.type !== 'lecture_hidden' && visible) {
      prevTs = ev.clientTs;
    }
  }

  const sections = sectionStates.map((s) => {
    const rawDwellSec = Math.round(s.rawDwellMs / 1000);
    const dwellSec = Math.min(rawDwellSec, Math.round(s.dwellMs / 1000));
    const status = !s.reached
      ? ('not-reached' as const)
      : dwellSec < Math.max(3, s.expectedSec * TRACE_THRESHOLDS.sectionSkimmedRatio)
        ? ('skimmed' as const)
        : dwellSec < s.expectedSec * TRACE_THRESHOLDS.sectionPartialRatio
          ? ('partial' as const)
          : dwellSec >= s.expectedSec * TRACE_THRESHOLDS.sectionDeepRatio
            ? ('deep' as const)
            : ('read' as const);
    return {
      headingIndex: s.headingIndex,
      level: s.level,
      text: s.text,
      reached: s.reached,
      rawDwellSec,
      dwellSec,
      expectedSec: s.expectedSec,
      status,
    };
  });

  const folds = [...foldStates.values()].map((f) => {
    const rawDwellSec = Math.round(f.rawDwellMs / 1000);
    const dwellSec = Math.min(rawDwellSec, Math.round(f.dwellMs / 1000));
    const status = !f.opened
      ? ('not-opened' as const)
      : dwellSec >= Math.max(2, Math.ceil(f.expectedSec * TRACE_THRESHOLDS.foldReadRatio))
        ? ('read' as const)
        : ('opened-unread' as const);
    return {
      docIndex: f.docIndex,
      name: f.name,
      hostHeadingIndex: f.hostHeadingIndex,
      opened: f.opened,
      openCount: f.openCount,
      firstOpenOffsetSec: f.firstOpenOffsetSec,
      rawDwellSec,
      dwellSec,
      expectedSec: f.expectedSec,
      status,
    };
  });

  const steps = [...stepsStates.values()].map((st) => {
    const paceSec = [...st.paceSec].sort((a, b) => a - b);
    const med = medianOfSortedOrUnsorted(paceSec);
    const status =
      st.revealedCount === 0
        ? ('not-started' as const)
        : st.revealedCount < st.total
          ? ('incomplete' as const)
          : med !== null && med < TRACE_THRESHOLDS.stepsRushMedianPaceSec
            ? ('rush-skipped' as const)
            : ('step-by-step' as const);
    return {
      docIndex: st.docIndex,
      hostHeadingIndex: st.hostHeadingIndex,
      revealedCount: st.revealedCount,
      total: st.total,
      paceSec,
      status,
    };
  });

  const readSec = sections.reduce((sum, s) => sum + s.dwellSec, 0);
  const totalVisibleSec = Math.max(readSec, Math.round(totalVisibleActiveMs / 1000));
  const sectionCoverage = sections.length === 0 ? 0 : sections.filter((s) => s.reached).length / sections.length;
  const foldOpenRate = folds.length === 0 ? 0 : folds.filter((f) => f.opened).length / folds.length;
  const hintOpenCount = folds.filter((f) => f.name === 'hint').reduce((sum, f) => sum + f.openCount, 0);
  const solutionOpenCount = folds.filter((f) => f.name === 'solution').reduce((sum, f) => sum + f.openCount, 0);
  const stepsRushContainerCount = steps.filter((s) => s.status === 'rush-skipped').length;
  const stepsOverallMedianPaceSec = medianOfSortedOrUnsorted(steps.flatMap((s) => s.paceSec));

  return analyticsLectureReadingMapSchema.parse({
    sections,
    folds,
    steps,
    summary: {
      readSec,
      totalVisibleSec,
      sectionCoverage,
      foldOpenRate,
      hintOpenCount,
      solutionOpenCount,
      stepsRushContainerCount,
      stepsTotalContainers: steps.length,
      stepsOverallMedianPaceSec,
      degradedEventCount,
    },
  });
}

const lightweightLectureEventRowSchema = z.object({
  lecture_id: z.string(),
  event_id: z.string(),
  payload_json: z.string(),
  recorded_at: z.string(),
});

const lectureSourceRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  markdown: z.string(),
  updated_at: z.string(),
});

export function loadStudentLectureReadingMaps(
  db: Database.Database,
  namespaceId: NamespaceId,
  studentId: string,
  range: { readonly from: string | null; readonly to: string },
  resolvedCourseId: string | undefined,
): AnalyticsLectureMapEntry[] {
  ensureLectureEventSchema(db);
  let allowedLectureIds: ReadonlySet<string> | null = null;
  if (resolvedCourseId !== undefined) {
    const courseRefs = z
      .array(z.object({ ref_id: z.string() }))
      .parse(
        db
          .prepare("SELECT ref_id FROM host_course_items WHERE namespace_id = ? AND course_id = ? AND item_type = 'lecture'")
          .all(namespaceId, resolvedCourseId),
      );
    if (courseRefs.length === 0) return [];
    allowedLectureIds = new Set(courseRefs.map((r) => r.ref_id));
  }

  const fromMs = range.from === null ? null : Date.parse(range.from);
  const toMs = Date.parse(range.to);
  if (!Number.isFinite(toMs)) return [];
  const upperRecordedAtIso = new Date(toMs).toISOString();
  const lowerRecordedAtIso =
    fromMs !== null && Number.isFinite(fromMs)
      ? new Date(Math.max(0, fromMs - RECORDED_AT_LOWER_BOUND_SKEW_MS)).toISOString()
      : null;

  const publicId = publicStudentId(studentId);
  // CRITICAL: host_lecture_events is WITHOUT ROWID — order strictly by (recorded_at, event_id), NEVER e.rowid,
  // and NEVER JOIN host_library_lectures (which would duplicate 1MB+ markdown across thousands of event rows).
  const rawRows =
    publicId === studentId
      ? lowerRecordedAtIso !== null
        ? db
            .prepare(
              `SELECT lecture_id, event_id, payload_json, recorded_at
               FROM host_lecture_events
               WHERE namespace_id = ? AND student_id = ? AND recorded_at >= ? AND recorded_at <= ?
               ORDER BY recorded_at ASC, event_id ASC`,
            )
            .all(namespaceId, studentId, lowerRecordedAtIso, upperRecordedAtIso)
        : db
            .prepare(
              `SELECT lecture_id, event_id, payload_json, recorded_at
               FROM host_lecture_events
               WHERE namespace_id = ? AND student_id = ? AND recorded_at <= ?
               ORDER BY recorded_at ASC, event_id ASC`,
            )
            .all(namespaceId, studentId, upperRecordedAtIso)
      : lowerRecordedAtIso !== null
        ? db
            .prepare(
              `SELECT lecture_id, event_id, payload_json, recorded_at
               FROM host_lecture_events
               WHERE namespace_id = ? AND student_id IN (?, ?) AND recorded_at >= ? AND recorded_at <= ?
               ORDER BY recorded_at ASC, event_id ASC`,
            )
            .all(namespaceId, studentId, publicId, lowerRecordedAtIso, upperRecordedAtIso)
        : db
            .prepare(
              `SELECT lecture_id, event_id, payload_json, recorded_at
               FROM host_lecture_events
               WHERE namespace_id = ? AND student_id IN (?, ?) AND recorded_at <= ?
               ORDER BY recorded_at ASC, event_id ASC`,
            )
            .all(namespaceId, studentId, publicId, upperRecordedAtIso);

  const rows = z.array(lightweightLectureEventRowSchema).parse(rawRows);
  if (rows.length === 0) return [];

  const grouped = new Map<
    string,
    {
      seenIds: Set<string>;
      events: LectureEvent[];
      latestMs: number;
    }
  >();

  for (const row of rows) {
    if (allowedLectureIds !== null && !allowedLectureIds.has(row.lecture_id)) continue;
    const recordedMs = Date.parse(row.recorded_at);
    if (!Number.isFinite(recordedMs) || recordedMs > toMs) continue;
    let rawPayload: unknown;
    try {
      rawPayload = JSON.parse(row.payload_json);
    } catch {
      continue;
    }
    const parsed = lectureEventSchema.safeParse(rawPayload);
    if (!parsed.success) continue;
    const ev = parsed.data;
    if (fromMs !== null && ev.clientTs < fromMs) continue;

    let bucket = grouped.get(row.lecture_id);
    if (!bucket) {
      bucket = {
        seenIds: new Set(),
        events: [],
        latestMs: Number.NEGATIVE_INFINITY,
      };
      grouped.set(row.lecture_id, bucket);
    }
    if (bucket.seenIds.has(row.event_id)) continue;
    bucket.seenIds.add(row.event_id);
    bucket.events.push(ev);
    bucket.latestMs = Math.max(bucket.latestMs, ev.clientTs, recordedMs);
  }

  if (grouped.size === 0) return [];

  const distinctLectureIds = [...grouped.keys()];
  const lectures = z
    .array(lectureSourceRowSchema)
    .parse(
      db
        .prepare(
          `SELECT id, title, markdown, updated_at
           FROM host_library_lectures
           WHERE namespace_id = ? AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))`,
        )
        .all(namespaceId, JSON.stringify(distinctLectureIds)),
    );
  const lectureById = new Map(lectures.map((lecture) => [lecture.id, lecture]));

  const results: Array<{ readonly latestMs: number; readonly entry: AnalyticsLectureMapEntry }> = [];
  for (const [rawId, bucket] of grouped) {
    if (bucket.events.length === 0) continue;
    const lecture = lectureById.get(rawId);
    if (!lecture) continue;
    const skeleton = getCachedLectureMapSkeleton(lecture.id, lecture.updated_at, lecture.markdown);
    results.push({
      latestMs: bucket.latestMs,
      entry: {
        lectureId: publicStudentId(rawId),
        title: lecture.title,
        updatedAt: lecture.updated_at,
        map: computeLectureReadingMap(skeleton, lecture.updated_at, bucket.events),
      },
    });
  }

  return results
    .sort((a, b) => b.latestMs - a.latestMs || a.entry.lectureId.localeCompare(b.entry.lectureId))
    .map((item) => item.entry);
}

export function loadStudentAiHelpKeys(
  handle: RestartableOwnClassKernel,
  cognitiveStore: SqliteCognitiveStore | undefined,
  namespaceId: NamespaceId,
  studentId: string,
): ReadonlySet<string> {
  if (!cognitiveStore) return new Set();
  const opaqueId = handle.app.kernel.engine.getPrincipalOpaqueId(
    namespaceId,
    studentId as PrincipalId,
  );
  if (!opaqueId) return new Set();
  const records = cognitiveStore.listChatTranscriptRecords(
    namespaceId,
    opaqueId,
    'ai_task_',
  );
  const keys = new Set<string>();
  for (const record of records) {
    const parsed = formalAiTaskRecordSchema.safeParse(record.content);
    if (!parsed.success) continue;
    keys.add(`${parsed.data.task.attemptId}:${parsed.data.task.questionId}`);
  }
  return keys;
}
