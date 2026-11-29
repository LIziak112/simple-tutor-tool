import { z } from 'zod';
import type { DeliveryFact } from '@learning-kernel/core';

const eventSchema = z.object({ nodeId: z.string().optional(), eventType: z.string(), clientAt: z.iso.datetime({ offset: true }), recordedAt: z.iso.datetime({ offset: true }) });
interface TimedQuestion { readonly nodeId: string; readonly required: boolean; readonly delivery: DeliveryFact | undefined }

/** Aggregate only telemetry belonging to an already authorized run. Missing evidence is not measured zero. */
export function projectRunTiming(questions: readonly TimedQuestion[], telemetry: readonly unknown[], startedAt: string, submittedAt: string | null) {
  const start = Date.parse(startedAt); const end = submittedAt ? Date.parse(submittedAt) : Number.POSITIVE_INFINITY;
  const nodeIds = new Set(questions.map(q => q.nodeId));
  const events = telemetry.flatMap(raw => {
    const parsed = eventSchema.safeParse(raw); if (!parsed.success) return [];
    const event = parsed.data; const at = Date.parse(event.clientAt);
    return at >= start && at <= end && at <= Date.parse(event.recordedAt) && (!event.nodeId || nodeIds.has(event.nodeId)) ? [{ ...event, at }] : [];
  }).sort((a, b) => a.at - b.at);
  const activeMs = new Map<string, number>(); const offlineMs = new Map<string, number>(); const measured = new Set<string>();
  let focus: string | undefined; let visible = true; let offline = false; let previous: number | undefined;
  let pendingActive = 0; let pendingOffline = 0;
  const closeSpan = () => {
    if (focus) {
      activeMs.set(focus, (activeMs.get(focus) ?? 0) + pendingActive);
      offlineMs.set(focus, (offlineMs.get(focus) ?? 0) + pendingOffline);
      measured.add(focus);
    }
    pendingActive = 0; pendingOffline = 0;
  };
  for (const event of events) {
    if (focus && visible && previous !== undefined) {
      const elapsed = event.at - previous;
      pendingActive += elapsed;
      if (offline) pendingOffline += elapsed;
    }
    switch (event.eventType) {
      case 'question_focus':
        if (event.nodeId && focus !== event.nodeId) { closeSpan(); focus = event.nodeId; }
        break;
      case 'question_blur':
        if (focus && (!event.nodeId || event.nodeId === focus)) { closeSpan(); focus = undefined; }
        break;
      case 'page_hidden': if (visible) closeSpan(); visible = false; break;
      case 'page_visible': visible = true; break;
      case 'submit': closeSpan(); focus = undefined; break;
      case 'net_offline': offline = true; break;
      case 'net_online': offline = false; break;
    }
    previous = event.at;
  }
  const questionSeconds = new Map<string, number | null>();
  let knownActiveSec = 0; let offlineSecTotal = 0;
  for (const question of questions) {
    const ms = question.delivery?.clientElapsedMs;
    const elapsed = ms !== undefined && Number.isFinite(ms) && ms >= 0 && ms <= Number.MAX_SAFE_INTEGER ? Math.round(ms / 1000) : null;
    const focused = measured.has(question.nodeId) ? Math.round((activeMs.get(question.nodeId) ?? 0) / 1000) : null;
    const seconds = focused ?? elapsed;
    questionSeconds.set(question.nodeId, seconds);
    if (question.required) {
      knownActiveSec += seconds ?? 0;
      if (focused !== null) offlineSecTotal += Math.min(focused, (offlineMs.get(question.nodeId) ?? 0) / 1000);
    }
  }
  const required = questions.filter(q => q.required);
  return { questionSeconds, knownActiveSec, offlineSecTotal,
    activeSec: required.length > 0 && required.every(q => questionSeconds.get(q.nodeId) !== null) ? knownActiveSec : null };
}
