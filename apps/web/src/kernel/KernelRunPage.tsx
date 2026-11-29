/**
 * P0-2: Route-Level Kernel Run Page (Audited & Hardened)
 *
 * Fixes M-2 & L-1:
 * - Passes `initialView={state.data.initialView}` directly to workspace (single roundtrip!)
 * - Memoizes `publicItemMap` via `useMemo`
 */
import { useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router';
import { KERNEL_ID_PATTERN, type RunId } from '@learning-kernel/core';
import { OwnClassKernelClient, type RunBootstrapData, type ToolPlacementConfig } from '@ownclass/web-sdk';
import { KernelAttemptWorkspace } from './KernelAttemptWorkspace.js';
import { KernelTeacherGradingWorkspace } from './KernelTeacherGradingWorkspace.js';
import { KernelAttemptReviewPanel } from './KernelAttemptReviewPanel.js';

type BootstrapState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready'; readonly data: RunBootstrapData };

function isValidRunId(raw: string | undefined): raw is RunId {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 128 && KERNEL_ID_PATTERN.test(raw);
}

export interface KernelRunPageProps {
  readonly portal: 'student' | 'teacher';
  readonly baseUrl?: string | undefined;
  readonly toolPlacement?: ToolPlacementConfig | undefined;
  readonly runIdOverride?: string | undefined;
  readonly onCommandComplete?: (() => void) | undefined;
  readonly readOnly?: boolean | undefined;
  readonly reviewAttemptId?: string | undefined;
}

export function KernelRunPage({ portal, baseUrl = '', toolPlacement, runIdOverride, onCommandComplete, readOnly, reviewAttemptId }: KernelRunPageProps) {
  const { runId: routeRunId } = useParams<{ runId: string }>();
  const rawRunId = runIdOverride ?? routeRunId;
  const [state, setState] = useState<BootstrapState>({ kind: 'loading' });

  const client = useMemo(
    () =>
      new OwnClassKernelClient({
        baseUrl,
        headers: { 'x-portal': portal },
      }),
    [baseUrl, portal]
  );

  useEffect(() => {
    if (!isValidRunId(rawRunId)) {
      setState({ kind: 'error', message: '无效的 Run ID 格式。' });
      return;
    }
    const ac = new AbortController();
    setState({ kind: 'loading' });
    void (async () => {
      const res = await client.getBootstrap(rawRunId, ac.signal);
      if (ac.signal.aborted) return;
      if (res.ok) {
        setState({ kind: 'ready', data: res.value });
      } else {
        setState({ kind: 'error', message: res.error.message });
      }
    })();
    return () => ac.abort();
  }, [client, rawRunId]);

  const publicItemMap = useMemo(
    () =>
      state.kind === 'ready'
        ? new Map(state.data.publicItems.map((item) => [`${item.itemId}@${item.version}`, item]))
        : new Map<string, RunBootstrapData['publicItems'][number]>(),
    [state]
  );

  switch (state.kind) {
    case 'loading':
      return <div className="p-6 text-sm text-muted-foreground">正在加载内核工作区…</div>;
    case 'error':
      return <div className="p-6 text-sm text-destructive">加载失败：{state.message}</div>;
    case 'ready': {
      if (portal === 'teacher') {
        return (
          <KernelTeacherGradingWorkspace
            runId={state.data.runId}
            spec={state.data.spec}
            publicItems={publicItemMap}
            client={client}
            initialView={state.data.initialView}
          />
        );
      }
      return (
        <>
        <KernelAttemptWorkspace
          runId={state.data.runId}
          namespaceId={state.data.namespaceId}
          principalId={state.data.principalId}
          spec={state.data.spec}
          publicItems={publicItemMap}
          client={client}
          initialView={state.data.initialView}
          toolPlacement={toolPlacement}
          onCommandComplete={onCommandComplete}
          readOnly={readOnly}
        />
        {readOnly && reviewAttemptId && <div className="m-4"><KernelAttemptReviewPanel
          attemptId={reviewAttemptId} ownerKey={`${state.data.namespaceId}:${state.data.principalId}`}
          released={state.data.initialView.summary !== undefined} baseUrl={baseUrl}
        /></div>}
        </>
      );
    }
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export function StudentKernelRunPage() {
  return <KernelRunPage portal="student" />;
}

export function TeacherKernelRunPage() {
  return <KernelRunPage portal="teacher" />;
}
