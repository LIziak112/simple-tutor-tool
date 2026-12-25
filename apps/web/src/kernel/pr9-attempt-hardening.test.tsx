import type {
  ItemId,
  ItemVersion,
  NamespaceId,
  NodeId,
  PrincipalId,
  ProjectedNodeView,
  ProjectedView,
  RunId,
  SlotId,
} from '@learning-kernel/core';
import {
  OwnClassKernelClient,
  type PublicRunSpec,
  type RunBootstrapData,
} from '@ownclass/web-sdk';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { KernelStudentAttemptPage } from './KernelStudentAttemptPage.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MemoInkSheet from '@/features/memos/MemoInkSheet';
import { installVitePreloadErrorHandler } from '@/lib/vite-preload-guard';
import { useKernelProjectionState } from './use-kernel-submission-actions.js';
import { inkDraftVault, resetInkDraftVaultForTest } from './ink-vault/ink-draft-vault.js';
import {
  KernelAttemptWorkspace,
  resolveValidatedLocalScope,
} from './KernelAttemptWorkspace.js';
import { KernelTeacherGradingWorkspace } from './KernelTeacherGradingWorkspace.js';
import { teacherGradingOpStorageKey } from './KernelTeacherSlotGradingPanel.js';
import {
  computeNodeSlotSignature,
  draftStorageKey,
  invalidatedJournalStorageKey,
  readSubmissionJournalSafely,
} from './kernel-draft-journal.js';
import { createReactBlockRegistry } from './react-registries.js';

function makePublicItemsMap(
  itemId: string,
  version: string,
  kind: string,
  publicPayload: Record<string, unknown>,
): ReadonlyMap<string, RunBootstrapData['publicItems'][number]> {
  return new Map<string, RunBootstrapData['publicItems'][number]>([
    [
      `${itemId}@${version}`,
      {
        schemaVersion: 1,
        namespaceId: 'ns_a' as NamespaceId,
        itemId: itemId as ItemId,
        version: version as ItemVersion,
        kind,
        visibility: 'public',
        createdAt: '2026-12-01T00:00:00.000Z',
        publicPayload,
      },
    ],
  ]);
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetInkDraftVaultForTest();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  resetInkDraftVaultForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PR-9 Attempt Hardening Empirical Suite', () => {
  it('preserves submissionJournal 100% on 408 / 429 / 502 non-JSON HTML error pages and replays with the identical operationId on recovery', async () => {
    const runId = 'run_weak_net' as RunId;
    const namespaceId = 'ns_a' as NamespaceId;
    const principalId = 'stu_a' as PrincipalId;
    const nodeId = 'q_1' as NodeId;
    const slotId = 'response' as SlotId;
    const localScope = resolveValidatedLocalScope({ namespaceId, principalId, runId });
    expect(localScope).toBe('["ns_a","stu_a",1,"run_weak_net",1]');
    const journalKey = draftStorageKey(localScope!, 'submission', nodeId);

    const openNode: ProjectedNodeView = {
      nodeId,
      active: true,
      unlocked: true,
      completed: false,
      hasPendingEval: false,
      attemptCount: 0,
      canStartNewAttempt: true,
      allowedCommands: ['submit_delivery'],
      attempts: [],
    };
    const initialView: ProjectedView = {
      runId,
      runCompleted: false,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 1,
      nodes: { [nodeId]: openNode },
    };
    const spec: PublicRunSpec = {
      specId: 'spec_weak',
      version: '1.0.0',
      nodes: [
        {
          nodeId,
          materialRefs: [],
          slots: [
            {
              slotId,
              itemRef: { itemId: 'item_q1' as never, version: '1.0.0' as never },
              acceptKinds: ['scalar'],
            },
          ],
        },
      ],
    };
    const publicItems = makePublicItemsMap('item_q1', '1.0.0', 'ownclass.question.fill', {
      questionType: 'fill',
      stemMd: '弱网防丢草稿测试',
    });

    const gatewayStatuses = [408, 429, 502];
    const seenOperationIds: string[] = [];

    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (input, init) => {
        const url = new URL(String(input), 'http://kernel.test');
        if (url.pathname.endsWith('/commands') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body ?? '{}')) as { operationId: string };
          seenOperationIds.push(body.operationId);
          const nextStatus = gatewayStatuses.shift();
          if (nextStatus !== undefined) {
            return new Response(
              `<html><body><h1>${nextStatus} Reverse Proxy Error</h1></body></html>`,
              { status: nextStatus, headers: { 'content-type': 'text/html' } },
            );
          }
          return Response.json({
            ok: true,
            value: {
              fact: null,
              view: {
                ...initialView,
                runCompleted: true,
                nodes: {
                  [nodeId]: { ...openNode, completed: true, attemptCount: 1, allowedCommands: [] },
                },
              },
            },
          });
        }
        if (url.pathname.includes('/answer-drafts/')) {
          if (init?.method === 'PUT') {
            return Response.json({ ok: true, data: { revision: 1, value: '7' } });
          }
          return Response.json({ ok: true, data: { revision: 0, value: null } });
        }
        if (url.pathname === '/api/kernel/telemetry') {
          return Response.json({ ok: true, value: { acceptedCount: 1 } });
        }
        throw new Error(`Unexpected fetch: ${url.pathname}`);
      },
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId}
          namespaceId={namespaceId}
          principalId={principalId}
          spec={spec}
          publicItems={publicItems}
          client={client}
          initialView={initialView}
          feedbackMode="per_question"
        />
      </MemoryRouter>,
    );

    const input = await screen.findByPlaceholderText(/填写(填空|最终)答案/);
    fireEvent.change(input, { target: { value: '7' } });

    for (let i = 0; i < 3; i += 1) {
      fireEvent.click(screen.getByRole('button', { name: /^(提交本题|保存修改)$/ }));
      await waitFor(() => expect(seenOperationIds.length).toBe(i + 1));
      const journal = readSubmissionJournalSafely(journalKey);
      expect(journal).toBeDefined();
      expect(journal?.operationId).toBe(seenOperationIds[0]);
    }

    fireEvent.click(screen.getByRole('button', { name: /^(提交本题|保存修改)$/ }));
    await waitFor(() => expect(seenOperationIds.length).toBe(4));
    expect(new Set(seenOperationIds).size).toBe(1);
    await waitFor(() => expect(readSubmissionJournalSafely(journalKey)).toBeUndefined());
  });

  it('safely invalidates stale submissionJournal when question slot signature changes instead of infinite-loop bricking', async () => {
    const runId = 'run_slot_drift' as RunId;
    const namespaceId = 'ns_a' as NamespaceId;
    const principalId = 'stu_a' as PrincipalId;
    const nodeId = 'q_1' as NodeId;
    const localScope = resolveValidatedLocalScope({ namespaceId, principalId, runId })!;
    const journalKey = draftStorageKey(localScope, 'submission', nodeId);

    await inkDraftVault.writeStrict(
      journalKey,
      JSON.stringify({
        state: 'prepared',
        operationId: 'op_stale_slot_v1',
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        specSlotSignature: 'old_slot:scalar::',
        entries: [{ kind: 'scalar', slotId: 'old_slot', value: 'old' }],
      }),
    );

    const openNode: ProjectedNodeView = {
      nodeId,
      active: true,
      unlocked: true,
      completed: false,
      hasPendingEval: false,
      attemptCount: 0,
      canStartNewAttempt: true,
      allowedCommands: ['submit_delivery'],
      attempts: [],
    };
    const initialView: ProjectedView = {
      runId,
      runCompleted: false,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 1,
      nodes: { [nodeId]: openNode },
    };
    const currentNodeSpec: PublicRunSpec['nodes'][number] = {
      nodeId,
      materialRefs: [],
      slots: [
        {
          slotId: 'response_v2' as SlotId,
          itemRef: { itemId: 'item_v2' as never, version: '2.0.0' as never },
          acceptKinds: ['scalar'],
        },
      ],
    };
    expect(computeNodeSlotSignature(currentNodeSpec)).toBe('response_v2:scalar::item_v2@2.0.0');

    const spec: PublicRunSpec = {
      specId: 'spec_drift',
      version: '2.0.0',
      nodes: [currentNodeSpec],
    };
    const publicItems = makePublicItemsMap('item_v2', '2.0.0', 'ownclass.question.fill', {
      questionType: 'fill',
      stemMd: '新版题槽',
    });

    const sentCommands: { readonly operationId: string; readonly entries: readonly { readonly slotId: string }[] }[] = [];
    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (input, init) => {
        const url = new URL(String(input), 'http://kernel.test');
        if (url.pathname.endsWith('/commands') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body ?? '{}')) as {
            readonly operationId: string;
            readonly entries: readonly { readonly slotId: string }[];
          };
          sentCommands.push(parsed);
          return Response.json({
            ok: true,
            value: {
              fact: null,
              view: {
                ...initialView,
                runCompleted: true,
                nodes: {
                  [nodeId]: { ...openNode, completed: true, attemptCount: 1, allowedCommands: [] },
                },
              },
            },
          });
        }
        if (url.pathname.includes('/answer-drafts/')) {
          if (init?.method === 'PUT') {
            return Response.json({ ok: true, data: { revision: 1, value: '42' } });
          }
          return Response.json({ ok: true, data: { revision: 0, value: null } });
        }
        if (url.pathname === '/api/kernel/telemetry') {
          return Response.json({ ok: true, value: { acceptedCount: 1 } });
        }
        throw new Error(`Unexpected fetch: ${url.pathname}`);
      },
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId}
          namespaceId={namespaceId}
          principalId={principalId}
          spec={spec}
          publicItems={publicItems}
          client={client}
          initialView={initialView}
          feedbackMode="per_question"
        />
      </MemoryRouter>,
    );

    const input = await screen.findByPlaceholderText(/填写(填空|最终)答案/);
    fireEvent.change(input, { target: { value: '42' } });

    // 首次点击提交：检测到旧版 old_slot 签名与新版 response_v2 不兼容 -> 安全标记失效并提示学生确认，不发畸形旧请求
    fireEvent.click(screen.getByRole('button', { name: /^(提交本题|保存修改)$/ }));
    await waitFor(() => {
      expect(readSubmissionJournalSafely(journalKey)).toBeUndefined();
    });
    expect(sentCommands).toHaveLength(0);
    await waitFor(() => {
      expect(inkDraftVault.readSync(invalidatedJournalStorageKey(journalKey))).toContain(
        'slot_snapshot_changed',
      );
    });
    expect(
      await screen.findByText(/题目内容已更新，旧版待交记录已失效，请确认当前答案后重新提交/),
    ).toBeInTheDocument();

    // 学生再次点击提交：使用新题槽 response_v2 与新 operationId 正常提交成功，彻底摆脱死循环
    fireEvent.click(screen.getByRole('button', { name: /^(提交本题|保存修改)$/ }));
    await waitFor(() => expect(sentCommands).toHaveLength(1));
    expect(sentCommands[0]?.operationId).not.toBe('op_stale_slot_v1');
    expect(sentCommands[0]?.entries[0]?.slotId).toBe('response_v2');
  });

  it('enforces localScope identity integrity gate and component-wise host projection monotonicity', () => {
    expect(
      resolveValidatedLocalScope({
        namespaceId: undefined,
        principalId: 'stu_1' as PrincipalId,
        runId: 'run_1' as RunId,
      }),
    ).toBeUndefined();
    expect(
      resolveValidatedLocalScope({
        namespaceId: 'ns_1' as NamespaceId,
        principalId: undefined,
        runId: 'run_1' as RunId,
      }),
    ).toBeUndefined();
    expect(
      resolveValidatedLocalScope({
        namespaceId: '' as NamespaceId,
        principalId: 'stu_1' as PrincipalId,
        runId: 'run_1' as RunId,
      }),
    ).toBeUndefined();
    expect(
      resolveValidatedLocalScope({
        namespaceId: 'ns_1' as NamespaceId,
        principalId: 'stu_1' as PrincipalId,
        runId: 'run_1' as RunId,
        initialViewRunId: 'other_run' as RunId,
      }),
    ).toBeUndefined();
    expect(
      resolveValidatedLocalScope({
        namespaceId: 'ns_1' as NamespaceId,
        principalId: 'stu_1' as PrincipalId,
        runId: 'run_1' as RunId,
        learnerOpaqueId: 'opaque_only' as never,
      }),
    ).toBeUndefined();
    expect(
      resolveValidatedLocalScope({
        namespaceId: 'ns_1' as NamespaceId,
        principalId: 'stu_1' as PrincipalId,
        runId: 'run_1' as RunId,
        sessionAborted: true,
      }),
    ).toBeUndefined();
    expect(
      resolveValidatedLocalScope({
        namespaceId: 'ns_1' as NamespaceId,
        principalId: 'stu_1' as PrincipalId,
        runId: 'run_1' as RunId,
      }),
    ).toBe('["ns_1","stu_1",1,"run_1",1]');

    let capturedView: ProjectedView | undefined;
    let acceptFn: ((next: ProjectedView) => boolean) | undefined;

    function GateProbe({ initial }: { readonly initial: ProjectedView }) {
      const gate = useKernelProjectionState({
        namespaceId: 'ns_1' as NamespaceId,
        principalId: 'stu_1' as PrincipalId,
        authContextEpoch: 1,
        runId: 'run_1' as RunId,
        initialView: initial,
      });
      capturedView = gate.view ?? undefined;
      acceptFn = gate.acceptServerProjection;
      return null;
    }

    const baseView: ProjectedView = {
      runId: 'run_1' as RunId,
      runCompleted: false,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 1,
      projectionVersion: {
        restoreIncarnation: 1,
        runSeq: 5,
        policyRevision: 1,
        deadlineRevision: 1,
        authContextEpoch: 1,
      },
      nodes: {},
    };

    render(<GateProbe initial={baseView} />);
    expect(capturedView?.policyRevision).toBe(1);

    let acceptedPolicy = false;
    act(() => {
      acceptedPolicy = Boolean(
        acceptFn?.({
          runId: 'run_1' as RunId,
          runCompleted: true,
          deadlinePassed: false,
          policyRevision: 2,
          deadlineRevision: 1,
        }),
      );
    });
    expect(acceptedPolicy).toBe(true);
    expect(capturedView?.policyRevision).toBe(2);

    let acceptedStalePolicy = true;
    act(() => {
      acceptedStalePolicy = Boolean(
        acceptFn?.({
          runId: 'run_1' as RunId,
          runCompleted: false,
          deadlinePassed: false,
          policyRevision: 1,
          deadlineRevision: 1,
          projectionVersion: {
            restoreIncarnation: 1,
            runSeq: 6,
            policyRevision: 1,
            deadlineRevision: 1,
            authContextEpoch: 1,
          },
        }),
      );
    });
    expect(acceptedStalePolicy).toBe(false);
    expect(capturedView?.policyRevision).toBe(2);
  });

  it('isolates single-block React render crashes and nested block cycles via KernelBlockErrorBoundary without white-screening sibling questions', async () => {
    const spyErr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const blocks = createReactBlockRegistry();
    blocks.register({
      kind: 'ownclass.question.crash',
      displayName: '异常测试块',
      render: () => {
        function BrokenQuestion(): never {
          throw new Error('模拟单题渲染崩溃');
        }
        return <BrokenQuestion />;
      },
    });

    const cycItem = {
      itemId: 'item_cycle' as ItemId,
      kind: 'ownclass.group',
      publicPayload: {
        title: '循环题组',
        children: [
          {
            itemId: 'item_cycle',
            kind: 'ownclass.group',
            publicPayload: { title: '自引用子节点' },
          },
        ],
      },
    };

    render(
      <div>
        <div data-testid="block-broken">
          {blocks.render({
            item: {
              itemId: 'item_crash' as ItemId,
              kind: 'ownclass.question.crash',
              publicPayload: {},
            },
            mode: 'interactive',
          })}
        </div>
        <div data-testid="block-cycle">
          {blocks.render({
            item: cycItem,
            mode: 'interactive',
          })}
        </div>
        <div data-testid="block-healthy">
          {blocks.render({
            item: {
              itemId: 'item_ok' as ItemId,
              kind: 'ownclass.question.fill',
              publicPayload: { stemMd: '第二题依然完全正常可读' },
            },
            mode: 'interactive',
          })}
        </div>
      </div>,
    );

    const degradedTitles = await screen.findAllByText('该内容块显示异常');
    expect(degradedTitles.length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('第二题依然完全正常可读')).toBeInTheDocument();
    spyErr.mockRestore();
  });

  it('guards vite:preloadError with single automatic reload and sessionStorage anti-loop protection', () => {
    window.history.replaceState({}, '', '/s/assignments/123');
    const reloads: number[] = [];
    let nowMs = 1_000_000;

    const uninstallFirst = installVitePreloadErrorHandler(
      window,
      () => {
        reloads.push(nowMs);
      },
      () => nowMs,
    );

    const firstEvent = new Event('vite:preloadError', { cancelable: true });
    window.dispatchEvent(firstEvent);
    expect(firstEvent.defaultPrevented).toBe(true);
    expect(reloads).toHaveLength(1);
    uninstallFirst();

    nowMs += 2_000;
    const uninstallSecond = installVitePreloadErrorHandler(
      window,
      () => {
        reloads.push(nowMs);
      },
      () => nowMs,
    );
    const secondEvent = new Event('vite:preloadError', { cancelable: true });
    window.dispatchEvent(secondEvent);
    expect(reloads).toHaveLength(1);

    nowMs += 35_000;
    const thirdEvent = new Event('vite:preloadError', { cancelable: true });
    window.dispatchEvent(thirdEvent);
    expect(reloads).toHaveLength(2);
    uninstallSecond();
  });

  it('persists teacher manual grading operationId in sessionStorage across weak-network unmount/reload to prevent duplicate manual ledger records', async () => {
    const runId = 'run_grade_idem' as RunId;
    const nodeId = 'q_sub' as NodeId;
    const slotId = 'response' as SlotId;
    const attemptId = 'att_sub_1';

    const initialView: ProjectedView = {
      runId,
      runCompleted: false,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 1,
      projectionVersion: {
        restoreIncarnation: 1,
        runSeq: 2,
        policyRevision: 1,
        deadlineRevision: 1,
        authContextEpoch: 1,
      },
      nodes: {
        [nodeId]: {
          nodeId,
          active: true,
          unlocked: true,
          completed: true,
          hasPendingEval: false,
          attemptCount: 1,
          canStartNewAttempt: false,
          allowedCommands: ['record_verdict'],
          attempts: [
            {
              attemptId: attemptId as never,
              sequence: 1,
              deliveries: [
                {
                  envelopeVersion: 1,
                  payloadVersion: 1,
                  kind: 'delivery',
                  factId: 'deliv_sub_1' as never,
                  runSeq: 2,
                  runId,
                  operationId: 'op_deliv_1' as never,
                  payloadHash: ('sha256:jcs-v1:' + 'c'.repeat(64)) as never,
                  actorOpaqueId: 'stu_1' as never,
                  actorKind: 'human',
                  recordedAt: '2026-12-05T00:00:00.000Z',
                  nodeId,
                  attemptId: attemptId as never,
                  isPostReveal: false,
                  entries: [{ slotId, payload: { kind: 'scalar', value: '解：x = 3' } }],
                },
              ],
            },
          ],
        },
      },
    };

    const spec: PublicRunSpec = {
      specId: 'spec_grade',
      version: '1.0.0',
      nodes: [
        {
          nodeId,
          materialRefs: [],
          slots: [
            {
              slotId,
              itemRef: { itemId: 'item_sub' as never, version: '1.0.0' as never },
              acceptKinds: ['scalar'],
            },
          ],
        },
      ],
    };
    const publicItems = makePublicItemsMap('item_sub', '1.0.0', 'ownclass.question.solve', {
      questionType: 'solve',
      stemMd: '解方程 $2x=6$',
    });

    let failNetwork = true;
    const target = { scope: 'slot', deliveryId: 'deliv_sub_1', nodeId, slotId, unitId: 'auto_response' };
    const fact = { factId: 'manual_sub_1', casRevision: 1, runSeq: 3 };
    const originalNode = initialView.nodes?.[nodeId];
    if (!originalNode) throw new Error('旧题面缺少本次交付所在的题目');
    function gradingView(marked: boolean) {
      const fields = marked ? { outcome: 'correct', score: 1 } : {};
      return {
        ...initialView, runCompleted: marked,
        projectionVersion: { ...initialView.projectionVersion, runSeq: marked ? 3 : 2 },
        nodes: {
          [nodeId]: {
            ...originalNode, hasPendingEval: !marked,
            feedback: {
              verdictFields: fields,
              unitVerdicts: [{
                target, status: marked ? 'resolved' : 'pending', ...fields, latestCasRevision: marked ? 1 : 0,
                ...(marked ? { winningFactId: fact.factId, winningLane: 'manual' } : {}),
              }],
            },
          },
        },
      };
    }
    const verdictOpIds: string[] = [];
    const requests: unknown[] = [];
    const onCommandComplete = vi.fn();

    const client = new OwnClassKernelClient({ baseUrl: '' });
    const path = '/api/kernel/runs/' + runId + '/commands';
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input !== path || init?.method !== 'POST' || typeof init.body !== 'string') {
        throw new Error('未预期的教师请求 ' + input);
      }
      const command = JSON.parse(init.body);
      const headers = new Headers(init.headers);
      requests.push([headers.get('x-portal'), headers.get('content-type'), init.credentials, command]);
      verdictOpIds.push(command.operationId);
      if (failNetwork) return new Response('502 Bad Gateway', { status: 502 });
      return Response.json({ ok: true, value: { fact, view: gradingView(true) } });
    });

    const readonly = render(
      <MemoryRouter>
        <KernelTeacherGradingWorkspace runId={runId} spec={spec} publicItems={publicItems} client={client} initialView={initialView} />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/缺少完整的批改目标或版本/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /判对|判错|保存部分分/ })).toBeNull();
    expect(requests).toEqual([]);
    readonly.unmount();

    const firstMount = render(
      <MemoryRouter>
        <KernelTeacherGradingWorkspace
          runId={runId}
          spec={spec}
          publicItems={publicItems}
          client={client}
          initialView={gradingView(false)}
          onCommandComplete={onCommandComplete}
        />
      </MemoryRouter>,
    );

    const passButtons = await screen.findAllByRole('button', { name: /判对/ });
    fireEvent.click(passButtons[0]!);
    await waitFor(() => expect(verdictOpIds).toHaveLength(1));
    expect(await screen.findByRole('alert')).toHaveTextContent(/未收到完整的批改结果/);
    expect(onCommandComplete).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(teacherGradingOpStorageKey(runId))).toContain(verdictOpIds[0]);
    expect(localStorage.getItem(teacherGradingOpStorageKey(runId))).toBeNull();

    firstMount.unmount();
    failNetwork = false;

    render(
      <MemoryRouter>
        <KernelTeacherGradingWorkspace
          runId={runId}
          spec={spec}
          publicItems={publicItems}
          client={client}
          initialView={gradingView(false)}
          onCommandComplete={onCommandComplete}
        />
      </MemoryRouter>,
    );

    const passButtonsAfterReload = await screen.findAllByRole('button', { name: /判对/ });
    fireEvent.click(passButtonsAfterReload[0]!);
    await waitFor(() => expect(verdictOpIds).toHaveLength(2));
    expect(verdictOpIds[1]).toBe(verdictOpIds[0]);
    expect(verdictOpIds[0]).toEqual(expect.stringMatching(/\S/));
    const request = ['teacher', 'application/json', 'include', {
      runId, kind: 'record_verdict', action: 'assert', target, expectedRevision: 0,
      operationId: verdictOpIds[0], lane: 'manual', outcome: 'correct', score: 1,
    }];
    expect(requests).toEqual([request, request]);
    expect(await screen.findByRole('button', { name: /撤回人工批改/ })).toBeEnabled();
    expect(onCommandComplete).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(teacherGradingOpStorageKey(runId))).toBeNull();
  });

  it('MemoInkSheet allows immediate close when blank', async () => {
    const onOpenChange = vi.fn();
    render(
      <MemoInkSheet
        open
        onOpenChange={onOpenChange}
        onComplete={() => {}}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('PR-11b P1-4: OwnClassKernelClient treats stalled HTTP 409/400 response body stream timeout as retryable: true on executeCommand and saveNodeAnnotation', async () => {
    const slowBodyFetch = async () =>
      ({
        status: 409,
        ok: false,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: () => new Promise<string>((r) => setTimeout(() => r('{}'), 500)),
      }) as unknown as Response;

    const client = new OwnClassKernelClient({
      baseUrl: 'http://localhost:8787',
      fetchImpl: slowBodyFetch,
      requestTimeoutMs: 35,
      commandTimeoutMs: 35,
    });

    const cmdRes = await client.executeCommand('run_timeout' as RunId, {
      kind: 'submit_delivery',
      runId: 'run_timeout' as RunId,
      nodeId: 'q_1' as NodeId,
      operationId: 'op_timeout_1' as never,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response' as SlotId, payload: { kind: 'scalar', value: '42' } }],
    });
    expect(cmdRes.ok).toBe(false);
    if (!cmdRes.ok) expect(cmdRes.error.retryable).toBe(true);

    const annRes = await client.saveNodeAnnotation({
      runId: 'run_timeout' as RunId,
      nodeId: 'q_1' as NodeId,
      expectedRevision: 0,
      mutationId: 'mut_timeout_1',
      draft: { strokes: [] } as never,
    });
    expect(annRes.ok).toBe(false);
    if (!annRes.ok) expect(annRes.error.retryable).toBe(true);
  });

  it('PR-11b P1-2 & P2-4: cancelling AttemptSubmitConfirmDialog never deadlocks wrong-practice syncPhaseRef, and pagehide flushes InkDraftVault', async () => {
    const attemptId = '11111111-1111-4111-8111-111111111111';
    const wRunId = 'run_wrong_pr11b';
    const now = '2026-11-27T12:00:00Z';
    let wrongPracticeGetCount = 0;
    let commandPostCount = 0;
    let seq = 1;
    const answered = new Set<string>(['q_1']);
    const flushSpy = vi.spyOn(inkDraftVault, 'flushSyncOnTeardown');

    const makeView = (): ProjectedView => {
      const nodes: Record<string, ProjectedNodeView> = {};
      for (const nid of ['q_1', 'q_2']) {
        const done = answered.has(nid);
        nodes[nid] = {
          nodeId: nid as NodeId,
          active: true,
          unlocked: true,
          completed: done,
          hasPendingEval: false,
          attemptCount: done ? 1 : 0,
          canStartNewAttempt: true,
          allowedCommands: ['submit_delivery'],
          attempts: done
            ? [{
                attemptId: `att_${nid}` as never,
                sequence: 1,
                deliveries: [{
                  envelopeVersion: 1, payloadVersion: 1, kind: 'delivery',
                  factId: `fact_${nid}` as never, runSeq: seq, runId: wRunId as RunId,
                  operationId: `op_${nid}` as never, payloadHash: ('sha256:jcs-v1:' + 'b'.repeat(64)) as never,
                  actorOpaqueId: 'stu_1' as never, actorKind: 'human', recordedAt: now,
                  nodeId: nid as NodeId, attemptId: `att_${nid}` as never, isPostReveal: false,
                  entries: [{ slotId: 'response' as SlotId, payload: { kind: 'scalar', value: '42' } }],
                }],
              }]
            : [],
        };
      }
      return {
        runId: wRunId as RunId, runCompleted: false, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1,
        projectionVersion: { restoreIncarnation: 1, runSeq: seq, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
        progress: { totalRequiredNodes: 2, submittedNodes: answered.size, explicitBlankNodes: 0, unansweredNodes: 2 - answered.size },
        nodes,
      };
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith(`/api/student/attempts/${attemptId}/context`)) {
        return Response.json({
          ok: true,
          data: {
            sourceType: 'wrong', courseId: null, courseName: null, assignmentId: null, assignmentTitle: null,
            unitId: null, unitTitle: null, attemptNo: 1, attemptId, runId: wRunId, status: 'draft',
            score: null, pendingCount: 0, answersReleased: false, startedAt: now, submittedAt: null,
          },
        });
      }
      if (url.endsWith(`/api/student/wrong-practice/${wRunId}`) && method === 'GET') {
        wrongPracticeGetCount += 1;
        return Response.json({
          ok: true,
          data: {
            attemptId, runId: wRunId, attemptNo: 1, submittedAt: null, feedbackMode: 'per_question',
            allowPerQuestionFeedback: true, allowedActions: { submit: true, redo: false }, view: makeView(),
          },
        });
      }
      if (url.endsWith(`/api/kernel/runs/${wRunId}/bootstrap`)) {
        return Response.json({
          ok: true,
          value: {
            runId: wRunId, namespaceId: 'ns_1', principalId: 'stu_1',
            spec: {
              specId: 'spec_1', version: '1',
              nodes: [
                { nodeId: 'q_1', materialRefs: [], slots: [{ slotId: 'response', itemRef: { itemId: 'item_1', version: '1' }, acceptKinds: ['scalar'] }] },
                { nodeId: 'q_2', materialRefs: [], slots: [{ slotId: 'response', itemRef: { itemId: 'item_2', version: '1' }, acceptKinds: ['scalar'] }] },
              ],
            },
            publicItems: [
              { schemaVersion: 1, namespaceId: 'ns_1', itemId: 'item_1', version: '1', kind: 'ownclass.question.fill', visibility: 'public', createdAt: now, publicPayload: { questionType: 'fill', stemMd: 'Q1' } },
              { schemaVersion: 1, namespaceId: 'ns_1', itemId: 'item_2', version: '1', kind: 'ownclass.question.fill', visibility: 'public', createdAt: now, publicPayload: { questionType: 'fill', stemMd: 'Q2' } },
            ],
            initialView: makeView(),
          },
        });
      }
      if (url.includes('/answer-drafts/')) {
        return Response.json({ ok: true, data: method === 'PUT' ? { revision: 1, value: '99' } : { revision: 0, value: null } });
      }
      if (url.endsWith(`/api/kernel/runs/${wRunId}/commands`) && method === 'POST') {
        commandPostCount += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { nodeId?: string };
        if (body.nodeId) answered.add(body.nodeId);
        seq += 1;
        return Response.json({ ok: true, value: { fact: { factId: `fact_${seq}` }, view: makeView() } });
      }
      if (url.endsWith('/api/kernel/telemetry')) return Response.json({ ok: true, value: { acceptedCount: 1 } });
      return Response.json({ ok: true, data: {} });
    }));

    const view = render(
      <MemoryRouter initialEntries={[`/s/attempts/${attemptId}`]}>
        <Routes>
          <Route path="/s/attempts/:attemptId" element={<KernelStudentAttemptPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const submitBtn = await screen.findByRole('button', { name: '交卷' });
    expect(wrongPracticeGetCount).toBe(1);

    fireEvent.click(submitBtn);
    fireEvent.click(await screen.findByRole('button', { name: '返回检查' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const inputs = await screen.findAllByPlaceholderText(/填写(填空|最终)答案/);
    fireEvent.change(inputs[inputs.length - 1]!, { target: { value: '99' } });
    const submitNodeBtns = await screen.findAllByRole('button', { name: /^(提交本题|保存修改)$/ });
    fireEvent.click(submitNodeBtns[submitNodeBtns.length - 1]!);

    await waitFor(() => expect(commandPostCount).toBe(1));
    await waitFor(() => expect(wrongPracticeGetCount).toBe(2));

    window.dispatchEvent(new Event('pagehide'));
    expect(flushSpy).toHaveBeenCalled();
    view.unmount();
  });
});
