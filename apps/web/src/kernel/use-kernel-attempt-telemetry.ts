/**
 * Kernel-native attempt focus, visibility, and offline telemetry collector
 * plus per-question active elapsed-time accumulator.
 *
 * Invariants:
 * - Zero network requests on initial mount or React unmount cleanup (safe under Vitest isolate: false).
 * - Monotonic clientAt clamped to <= Date.now() (never +1ms ahead of server recordedAt).
 * - Lazy one-shot 5000ms setTimeout (never persistent setInterval).
 * - Synchronous span-closing flush before submit_delivery and whole-attempt submit so final focus span <= submittedAt.
 */
import type { NodeId, RunId, TelemetryEventInput } from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec } from '@ownclass/web-sdk';
import { useEffect, useMemo, useRef } from 'react';

const TELEMETRY_FLUSH_DELAY_MS = 5000;
const TELEMETRY_BATCH_MAX = 200;

export interface KernelAttemptTelemetryController {
  readonly snapshotNodeElapsedMs: (nodeId: NodeId) => number;
  readonly flushBeforeNodeSubmit: (nodeId: NodeId) => Promise<void>;
  readonly flushBeforeAttemptSubmit?: (() => Promise<void>) | undefined;
}

export interface UseKernelAttemptTelemetryParams {
  readonly runId: RunId;
  readonly readOnly: boolean;
  readonly activeNodeId: NodeId | undefined;
  readonly spec: PublicRunSpec;
  readonly client: OwnClassKernelClient;
}

interface TelemetryRuntimeState {
  runId: RunId;
  bootstrapped: boolean;
  lastMs: number;
  pageVisible: boolean;
  online: boolean;
  focusedNodeId: NodeId | undefined;
  segmentStartMs: number | null;
  readonly elapsedMsByNode: Map<NodeId, number>;
  readonly queue: TelemetryEventInput[];
  flushTimer: ReturnType<typeof setTimeout> | null;
}

function createInitialState(runId: RunId): TelemetryRuntimeState {
  return {
    runId,
    bootstrapped: false,
    lastMs: 0,
    pageVisible: typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    focusedNodeId: undefined,
    segmentStartMs: null,
    elapsedMsByNode: new Map<NodeId, number>(),
    queue: [],
    flushTimer: null,
  };
}

function nextClientMs(state: TelemetryRuntimeState): number {
  const now = Date.now();
  state.lastMs = Math.max(state.lastMs, now);
  return state.lastMs;
}

function settleOpenSegment(state: TelemetryRuntimeState, nowMs: number): void {
  if (!state.pageVisible || state.focusedNodeId === undefined || state.segmentStartMs === null) return;
  const delta = Math.max(0, nowMs - state.segmentStartMs);
  state.elapsedMsByNode.set(state.focusedNodeId, (state.elapsedMsByNode.get(state.focusedNodeId) ?? 0) + delta);
  state.segmentStartMs = nowMs;
}

export function useKernelAttemptTelemetry(p: UseKernelAttemptTelemetryParams): KernelAttemptTelemetryController {
  const stateRef = useRef<TelemetryRuntimeState | null>(null);
  if (stateRef.current === null || stateRef.current.runId !== p.runId) {
    if (stateRef.current?.flushTimer !== null && stateRef.current?.flushTimer !== undefined) {
      clearTimeout(stateRef.current.flushTimer);
    }
    stateRef.current = createInitialState(p.runId);
  }

  const clientRef = useRef(p.client);
  clientRef.current = p.client;
  const readOnlyRef = useRef(p.readOnly);
  readOnlyRef.current = p.readOnly;
  const activeNodeRef = useRef(p.activeNodeId);
  activeNodeRef.current = p.activeNodeId;

  const clearFlushTimer = (state: TelemetryRuntimeState): void => {
    if (state.flushTimer !== null) {
      clearTimeout(state.flushTimer);
      state.flushTimer = null;
    }
  };

  const flushQueueNow = async (state: TelemetryRuntimeState): Promise<void> => {
    clearFlushTimer(state);
    if (readOnlyRef.current || state.queue.length === 0) {
      state.queue.length = 0;
      return;
    }
    const client = clientRef.current;
    if (typeof client.recordTelemetry !== 'function') {
      state.queue.length = 0;
      return;
    }
    const pending = state.queue.splice(0, state.queue.length);
    for (let i = 0; i < pending.length; i += TELEMETRY_BATCH_MAX) {
      const batch = pending.slice(i, i + TELEMETRY_BATCH_MAX);
      try {
        await client.recordTelemetry(batch);
      } catch {
        /* Telemetry is strictly best-effort and must never block learner submission. */
      }
    }
  };

  const scheduleFlush = (state: TelemetryRuntimeState): void => {
    if (readOnlyRef.current || state.queue.length === 0 || state.flushTimer !== null) return;
    state.flushTimer = setTimeout(() => {
      state.flushTimer = null;
      void flushQueueNow(state);
    }, TELEMETRY_FLUSH_DELAY_MS);
  };

  const ensureBootstrapped = (state: TelemetryRuntimeState, initialNodeId: NodeId | undefined): void => {
    if (state.bootstrapped || readOnlyRef.current) return;
    state.bootstrapped = true;
    state.pageVisible = typeof document === 'undefined' ? true : document.visibilityState !== 'hidden';
    state.online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const ms = nextClientMs(state);
    const clientAt = new Date(ms).toISOString();
    if (!state.pageVisible) {
      state.queue.push({
        runId: state.runId,
        ...(initialNodeId !== undefined ? { nodeId: initialNodeId } : {}),
        eventType: 'page_hidden',
        clientAt,
        payload: {},
      });
    }
    if (!state.online) {
      state.queue.push({
        runId: state.runId,
        ...(initialNodeId !== undefined ? { nodeId: initialNodeId } : {}),
        eventType: 'net_offline',
        clientAt,
        payload: {},
      });
    }
    if (initialNodeId !== undefined) {
      state.focusedNodeId = initialNodeId;
      state.segmentStartMs = state.pageVisible ? ms : null;
      state.queue.push({ runId: state.runId, nodeId: initialNodeId, eventType: 'question_focus', clientAt, payload: {} });
    }
    scheduleFlush(state);
  };

  useEffect(() => {
    const state = stateRef.current;
    if (!state || p.readOnly) return;
    ensureBootstrapped(state, activeNodeRef.current);

    const onHidden = () => {
      if (!state.pageVisible) return;
      const ms = nextClientMs(state);
      settleOpenSegment(state, ms);
      state.pageVisible = false;
      state.segmentStartMs = null;
      state.queue.push({
        runId: state.runId,
        ...(state.focusedNodeId !== undefined ? { nodeId: state.focusedNodeId } : {}),
        eventType: 'page_hidden',
        clientAt: new Date(ms).toISOString(),
        payload: {},
      });
      void flushQueueNow(state);
    };

    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      if (document.visibilityState === 'hidden') {
        onHidden();
        return;
      }
      if (state.pageVisible) return;
      const ms = nextClientMs(state);
      state.pageVisible = true;
      state.segmentStartMs = state.focusedNodeId !== undefined ? ms : null;
      state.queue.push({
        runId: state.runId,
        ...(state.focusedNodeId !== undefined ? { nodeId: state.focusedNodeId } : {}),
        eventType: 'page_visible',
        clientAt: new Date(ms).toISOString(),
        payload: {},
      });
      scheduleFlush(state);
    };

    const onOffline = () => {
      if (!state.online) return;
      state.online = false;
      const ms = nextClientMs(state);
      state.queue.push({
        runId: state.runId,
        ...(state.focusedNodeId !== undefined ? { nodeId: state.focusedNodeId } : {}),
        eventType: 'net_offline',
        clientAt: new Date(ms).toISOString(),
        payload: {},
      });
      scheduleFlush(state);
    };

    const onOnline = () => {
      if (state.online) return;
      state.online = true;
      const ms = nextClientMs(state);
      state.queue.push({
        runId: state.runId,
        ...(state.focusedNodeId !== undefined ? { nodeId: state.focusedNodeId } : {}),
        eventType: 'net_online',
        clientAt: new Date(ms).toISOString(),
        payload: {},
      });
      if (state.queue.length > 0) void flushQueueNow(state);
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onHidden);
      window.addEventListener('offline', onOffline);
      window.addEventListener('online', onOnline);
    }

    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onHidden);
        window.removeEventListener('offline', onOffline);
        window.removeEventListener('online', onOnline);
      }
      clearFlushTimer(state);
    };
  }, [p.readOnly, p.runId]);

  useEffect(() => {
    const state = stateRef.current;
    if (!state || p.readOnly) return;
    if (!state.bootstrapped) {
      ensureBootstrapped(state, p.activeNodeId);
      return;
    }
    if (state.focusedNodeId === p.activeNodeId) return;
    const ms = nextClientMs(state);
    const clientAt = new Date(ms).toISOString();
    if (state.focusedNodeId !== undefined) {
      settleOpenSegment(state, ms);
      state.queue.push({ runId: state.runId, nodeId: state.focusedNodeId, eventType: 'question_blur', clientAt, payload: {} });
    }
    state.focusedNodeId = p.activeNodeId;
    state.segmentStartMs = p.activeNodeId !== undefined && state.pageVisible ? ms : null;
    if (p.activeNodeId !== undefined) {
      state.queue.push({ runId: state.runId, nodeId: p.activeNodeId, eventType: 'question_focus', clientAt, payload: {} });
    }
    scheduleFlush(state);
  }, [p.activeNodeId, p.readOnly, p.runId]);

  return useMemo<KernelAttemptTelemetryController>(
    () => ({
      snapshotNodeElapsedMs(nodeId: NodeId): number {
        const state = stateRef.current;
        if (!state || readOnlyRef.current) return 0;
        ensureBootstrapped(state, activeNodeRef.current);
        if (state.focusedNodeId === nodeId) {
          settleOpenSegment(state, nextClientMs(state));
        }
        return Math.max(0, Math.round(state.elapsedMsByNode.get(nodeId) ?? 0));
      },
      async flushBeforeNodeSubmit(nodeId: NodeId): Promise<void> {
        const state = stateRef.current;
        if (!state || readOnlyRef.current) return;
        ensureBootstrapped(state, activeNodeRef.current);
        const closeMs = nextClientMs(state);
        const closeAt = new Date(closeMs).toISOString();
        if (state.focusedNodeId === nodeId) {
          settleOpenSegment(state, closeMs);
          state.queue.push({ runId: state.runId, nodeId, eventType: 'question_blur', clientAt: closeAt, payload: {} });
          if (state.pageVisible) {
            state.queue.push({ runId: state.runId, nodeId, eventType: 'question_focus', clientAt: closeAt, payload: {} });
            state.segmentStartMs = closeMs;
          } else {
            state.segmentStartMs = null;
          }
        }
        await flushQueueNow(state);
      },
      async flushBeforeAttemptSubmit(): Promise<void> {
        const state = stateRef.current;
        if (!state || readOnlyRef.current) return;
        ensureBootstrapped(state, activeNodeRef.current);
        const closeMs = nextClientMs(state);
        const closeAt = new Date(closeMs).toISOString();
        const focused = state.focusedNodeId;
        if (focused !== undefined) {
          settleOpenSegment(state, closeMs);
        }
        state.queue.push({
          runId: state.runId,
          ...(focused !== undefined ? { nodeId: focused } : {}),
          eventType: 'submit',
          clientAt: closeAt,
          payload: {},
        });
        if (focused !== undefined && state.pageVisible) {
          state.queue.push({
            runId: state.runId,
            nodeId: focused,
            eventType: 'question_focus',
            clientAt: closeAt,
            payload: {},
          });
          state.segmentStartMs = closeMs;
        } else {
          state.segmentStartMs = null;
        }
        await flushQueueNow(state);
      },
    }),
    [],
  );
}
