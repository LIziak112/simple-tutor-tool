import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type {
  DeliveryFact,
  NamespaceId,
  NodeId,
  PrincipalId,
  ProjectedNodeView,
  ProjectedView,
  RunId,
  SlotId,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import type { OfflineSaveResult, StoredDraftRecord } from '@ownclass/workspace-shell';
import type { ScopeKey } from '@ownclass/workspace-shell/core';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  type AnswerDraftOfflineStoragePort,
  InMemoryAnswerDraftOfflineStore,
} from './indexeddb-offline-adapter';
import { KernelAttemptWorkspace } from './KernelAttemptWorkspace';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const TEST_RUN_ID = 'run_w4_draft_1' as RunId;
const TEST_NS = 'ns_teacher_1' as NamespaceId;
const STUDENT_A = 'stu_alice' as PrincipalId;
const STUDENT_B = 'stu_bob' as PrincipalId;
const NODE_Q1 = 'q_choice_1' as NodeId;
const NODE_Q2 = 'q_resp_2' as NodeId;
const SLOT_RESP = 'response' as SlotId;

const TEST_SPEC: PublicRunSpec = {
  specId: 'spec_w4_draft',
  version: '1.0.0',
  nodes: [
    {
      nodeId: NODE_Q1,
      materialRefs: [],
      slots: [
        {
          slotId: SLOT_RESP,
          itemRef: { itemId: NODE_Q1 as never, version: '1.0.0' as never },
          acceptKinds: ['scalar'],
        },
      ],
    },
    {
      nodeId: NODE_Q2,
      materialRefs: [],
      slots: [
        {
          slotId: SLOT_RESP,
          itemRef: { itemId: NODE_Q2 as never, version: '1.0.0' as never },
          acceptKinds: ['scalar'],
        },
      ],
    },
  ],
};

const TEST_PUBLIC_ITEMS = new Map<string, RunBootstrapData['publicItems'][number]>([
  [
    `${NODE_Q1}@1.0.0`,
    {
      schemaVersion: 1,
      namespaceId: TEST_NS,
      itemId: NODE_Q1 as never,
      version: '1.0.0' as never,
      kind: 'ownclass.question.choice',
      visibility: 'public',
      publicPayload: {
        id: 'q_choice_1',
        type: 'choice',
        difficulty: 2,
        knowledge: ['函数概念'],
        stemMd: '下列函数中为奇函数的是？',
        options: ['$f(x) = x^3$', '$f(x) = x^2$', '$f(x) = |x|$', '$f(x) = 1$'],
        hintCount: 0,
      },
      createdAt: '2026-12-02T00:00:00.000Z',
    },
  ],
  [
    `${NODE_Q2}@1.0.0`,
    {
      schemaVersion: 1,
      namespaceId: TEST_NS,
      itemId: NODE_Q2 as never,
      version: '1.0.0' as never,
      kind: 'ownclass.question.response',
      visibility: 'public',
      publicPayload: {
        id: 'q_resp_2',
        type: 'response',
        difficulty: 3,
        knowledge: ['简答论证'],
        stemMd: '简述奇函数图像关于原点对称的理由。',
        hintCount: 0,
      },
      createdAt: '2026-12-02T00:00:00.000Z',
    },
  ],
]);

function makeNodeView(nodeId: NodeId, overrides?: Partial<ProjectedNodeView>): ProjectedNodeView {
  return {
    nodeId,
    active: true,
    unlocked: true,
    completed: false,
    hasPendingEval: false,
    attemptCount: 0,
    canStartNewAttempt: true,
    allowedCommands: ['submit_delivery'],
    attempts: [],
    ...overrides,
  };
}

function buildZeroDeliveryView(runId: RunId): ProjectedView {
  const nodes: Record<NodeId, ProjectedNodeView> = {
    [NODE_Q1]: makeNodeView(NODE_Q1),
    [NODE_Q2]: makeNodeView(NODE_Q2),
  };
  return {
    runId,
    policyRevision: 1,
    deadlineRevision: 1,
    runCompleted: false,
    deadlinePassed: false,
    nodes,
  };
}

describe('PR #212 Student Answer Draft Persistence & Truthful Save Status', () => {
  it('restores unsubmitted choice & text drafts across full unmount/remount with zero formal deliveries, then grades on explicit submit', async () => {
    const serverDrafts = new Map<string, { revision: number; draft: string; updatedAtMs: number }>();
    const sharedOffline = new InMemoryAnswerDraftOfflineStore();
    let submitCommandCalls = 0;

    const createClient = () =>
      new OwnClassKernelClient({
        baseUrl: 'http://kernel.test',
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input.toString());
          const method = init?.method ?? 'GET';
          if (method === 'GET' && url.pathname === `/api/v3/drafts/${TEST_RUN_ID}`) {
            const drafts = Array.from(serverDrafts.entries()).map(([key, val]) => {
              const [nodeId, slotId] = key.split(':');
              return { nodeId, slotId, revision: val.revision, draft: val.draft, updatedAtMs: val.updatedAtMs };
            });
            return jsonResponse({ ok: true, value: { drafts } });
          }
          const saveMatch = /^\/api\/v3\/drafts\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
          if (method === 'POST' && saveMatch) {
            const body = JSON.parse(String(init?.body ?? '{}')) as {
              expectedRevision: number;
              draft: string;
            };
            const key = `${saveMatch[2]}:${saveMatch[3]}`;
            const cur = serverDrafts.get(key)?.revision ?? 0;
            if (body.expectedRevision !== cur) {
              return jsonResponse(
                {
                  ok: false,
                  value: {
                    status: 'revision_conflict',
                    latestRevision: cur,
                    latestDraft: serverDrafts.get(key)?.draft ?? '',
                  },
                },
                409
              );
            }
            const nextRev = cur + 1;
            serverDrafts.set(key, { revision: nextRev, draft: body.draft, updatedAtMs: 1700000000000 + nextRev });
            return jsonResponse({ ok: true, value: { status: 'saved', newRevision: nextRev, replayed: false } });
          }
          if (method === 'POST' && url.pathname === `/api/kernel/runs/${TEST_RUN_ID}/commands`) {
            submitCommandCalls += 1;
            const fakeDelivery = {
              deliveryId: 'del_1',
              entries: [{ slotId: SLOT_RESP, payload: { kind: 'scalar', value: 'A' } }],
            } as unknown as DeliveryFact;
            const submittedNodes: Record<NodeId, ProjectedNodeView> = {
              [NODE_Q1]: makeNodeView(NODE_Q1, {
                completed: true,
                attemptCount: 1,
                attempts: [
                  {
                    attemptId: 'att_1' as never,
                    sequence: 1,
                    deliveries: [fakeDelivery],
                  },
                ],
                feedback: {
                  verdictFields: { outcome: 'correct' },
                  assets: { answer: 'A' },
                },
              }),
              [NODE_Q2]: makeNodeView(NODE_Q2),
            };
            return jsonResponse({
              ok: true,
              value: {
                fact: { kind: 'delivery_submitted' },
                view: {
                  ...buildZeroDeliveryView(TEST_RUN_ID),
                  nodes: submittedNodes,
                },
              },
            });
          }
          return jsonResponse(
            {
              ok: false,
              error: { code: 'CAPABILITY_UNAVAILABLE', message: `Unhandled ${method} ${url.pathname}`, retryable: false },
            },
            500
          );
        },
      });

    const firstRender = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={TEST_RUN_ID}
          namespaceId={TEST_NS}
          principalId={STUDENT_A}
          spec={TEST_SPEC}
          publicItems={TEST_PUBLIC_ITEMS}
          client={createClient()}
          offlineDraftStore={sharedOffline}
          draftSyncDebounceMs={0}
          initialView={buildZeroDeliveryView(TEST_RUN_ID)}
        />
      </MemoryRouter>
    );

    expect(screen.queryByText('实时保存')).not.toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('未修改')).toBeInTheDocument();
    });

    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    fireEvent.click(radios[0]!);
    expect(radios[0]!.checked).toBe(true);

    const textarea = screen.getByLabelText('文字作答区') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '因为 f(-x) = -f(x) 对定义域内任意 x 成立' } });

    await waitFor(() => {
      expect(screen.getByText('草稿已同步 · v1')).toBeInTheDocument();
    });
    expect(submitCommandCalls).toBe(0);

    firstRender.unmount();

    const freshBrowserOffline = new InMemoryAnswerDraftOfflineStore();
    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={TEST_RUN_ID}
          namespaceId={TEST_NS}
          principalId={STUDENT_A}
          spec={TEST_SPEC}
          publicItems={TEST_PUBLIC_ITEMS}
          client={createClient()}
          offlineDraftStore={freshBrowserOffline}
          draftSyncDebounceMs={0}
          initialView={buildZeroDeliveryView(TEST_RUN_ID)}
        />
      </MemoryRouter>
    );

    await waitFor(() => {
      const reloadedRadios = screen.getAllByRole('radio') as HTMLInputElement[];
      expect(reloadedRadios[0]!.checked).toBe(true);
    });
    expect(screen.getByText('草稿已同步 · v1')).toBeInTheDocument();
    const reloadedTextarea = screen.getByLabelText('文字作答区') as HTMLTextAreaElement;
    expect(reloadedTextarea.value).toBe('因为 f(-x) = -f(x) 对定义域内任意 x 成立');
    expect(submitCommandCalls).toBe(0);

    const submitButtons = screen.getAllByRole('button', { name: '提交本题' });
    fireEvent.click(submitButtons[0]!);
    await waitFor(() => {
      expect(submitCommandCalls).toBe(1);
      expect(screen.getAllByText('回答正确').length).toBeGreaterThan(0);
    });
  });

  it('never shows 已保存 before local transaction succeeds and never shows 已同步 before server confirms', async () => {
    const localTxGate = createDeferred<OfflineSaveResult>();
    const serverGate = createDeferred<Response>();
    const baseStore = new InMemoryAnswerDraftOfflineStore();

    const gatedStore: AnswerDraftOfflineStoragePort = {
      loadDraft: (k: ScopeKey) => baseStore.loadDraft(k),
      listDraftsByPrefix: (p: string) => baseStore.listDraftsByPrefix(p),
      saveDraft: async (rec: StoredDraftRecord) => {
        const res = await localTxGate.promise;
        if (res.status === 'saved') {
          await baseStore.saveDraft(rec);
        }
        return res;
      },
    };

    const client = new OwnClassKernelClient({
      baseUrl: 'http://kernel.test',
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        if ((init?.method ?? 'GET') === 'GET' && url.pathname === `/api/v3/drafts/${TEST_RUN_ID}`) {
          return jsonResponse({ ok: true, value: { drafts: [] } });
        }
        return serverGate.promise;
      },
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={TEST_RUN_ID}
          namespaceId={TEST_NS}
          principalId={STUDENT_A}
          spec={TEST_SPEC}
          publicItems={TEST_PUBLIC_ITEMS}
          client={client}
          offlineDraftStore={gatedStore}
          draftSyncDebounceMs={0}
          initialView={buildZeroDeliveryView(TEST_RUN_ID)}
        />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('未修改')).toBeInTheDocument();
    });

    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    fireEvent.click(radios[0]!);

    expect(screen.getByText('正在保存草稿…')).toBeInTheDocument();
    expect(screen.queryByText(/已保存/)).not.toBeInTheDocument();
    expect(screen.queryByText(/已同步/)).not.toBeInTheDocument();

    await act(async () => {
      localTxGate.resolve({ status: 'saved' });
    });

    await waitFor(() => {
      expect(screen.getByText('本机已保存 · 正在同步…')).toBeInTheDocument();
    });
    expect(screen.queryByText(/草稿已同步/)).not.toBeInTheDocument();

    await act(async () => {
      serverGate.resolve(
        jsonResponse({ ok: true, value: { status: 'saved', newRevision: 1, replayed: false } })
      );
    });

    await waitFor(() => {
      expect(screen.getByText('草稿已同步 · v1')).toBeInTheDocument();
    });
  });

  it('handles read failure without initializing empty drafts and protects QuotaExceededError edits via beforeunload', async () => {
    let saveCallsOnBrokenRead = 0;
    const brokenReadStore: AnswerDraftOfflineStoragePort = {
      loadDraft: async () => {
        throw new Error('IDB_CORRUPT');
      },
      listDraftsByPrefix: async () => {
        throw new Error('IDB_CORRUPT');
      },
      saveDraft: async () => {
        saveCallsOnBrokenRead += 1;
        return { status: 'saved' };
      },
    };

    const client = new OwnClassKernelClient({
      baseUrl: 'http://kernel.test',
      fetchImpl: async () =>
        jsonResponse({
          ok: true,
          value: {
            drafts: [{ nodeId: NODE_Q1, slotId: SLOT_RESP, revision: 2, draft: 'B', updatedAtMs: 100 }],
          },
        }),
    });

    const first = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={TEST_RUN_ID}
          namespaceId={TEST_NS}
          principalId={STUDENT_A}
          spec={TEST_SPEC}
          publicItems={TEST_PUBLIC_ITEMS}
          client={client}
          offlineDraftStore={brokenReadStore}
          draftSyncDebounceMs={0}
          initialView={buildZeroDeliveryView(TEST_RUN_ID)}
        />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByTestId('draft-storage-alert')).toHaveTextContent('读取失败');
    });
    expect(saveCallsOnBrokenRead).toBe(0);
    const radiosAfterReadErr = screen.getAllByRole('radio') as HTMLInputElement[];
    expect(radiosAfterReadErr[1]!.checked).toBe(true);
    first.unmount();

    const quotaStore: AnswerDraftOfflineStoragePort = {
      loadDraft: async () => undefined,
      listDraftsByPrefix: async () => [],
      saveDraft: async () => {
        const err = new Error('QuotaExceededError: storage full');
        err.name = 'QuotaExceededError';
        throw err;
      },
    };

    const emptyClient = new OwnClassKernelClient({
      baseUrl: 'http://kernel.test',
      fetchImpl: async () => jsonResponse({ ok: true, value: { drafts: [] } }),
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={TEST_RUN_ID}
          namespaceId={TEST_NS}
          principalId={STUDENT_A}
          spec={TEST_SPEC}
          publicItems={TEST_PUBLIC_ITEMS}
          client={emptyClient}
          offlineDraftStore={quotaStore}
          draftSyncDebounceMs={0}
          initialView={buildZeroDeliveryView(TEST_RUN_ID)}
        />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('未修改')).toBeInTheDocument();
    });

    const textarea = screen.getByLabelText('文字作答区') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '配额耗尽但保留在内存中的重要推导' } });

    await waitFor(() => {
      expect(screen.getByText('草稿未落盘 · 请勿刷新')).toBeInTheDocument();
      expect(screen.getByTestId('draft-storage-alert')).toHaveTextContent('QuotaExceededError');
    });
    expect(textarea.value).toBe('配额耗尽但保留在内存中的重要推导');

    const unloadEvt = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unloadEvt);
    expect(unloadEvt.defaultPrevented).toBe(true);
  });

  it('isolates offline saves, account switches with late network receipts, and preserves both versions on dual-device conflict', async () => {
    let onlineFlag = false;
    const sharedOffline = new InMemoryAnswerDraftOfflineStore();
    const aliceLateGate = createDeferred<Response>();
    const serverByUser = new Map<string, Map<string, { revision: number; draft: string }>>([
      [STUDENT_A, new Map()],
      [STUDENT_B, new Map()],
    ]);
    let currentServerUser: PrincipalId = STUDENT_A;
    let interceptAliceNextPost = false;

    const createScopedClient = (user: PrincipalId) =>
      new OwnClassKernelClient({
        baseUrl: 'http://kernel.test',
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input.toString());
          const method = init?.method ?? 'GET';
          const bucket = serverByUser.get(user)!;
          if (method === 'GET' && url.pathname === `/api/v3/drafts/${TEST_RUN_ID}`) {
            const drafts = Array.from(bucket.entries()).map(([k, v]) => {
              const [nodeId, slotId] = k.split(':');
              return { nodeId, slotId, revision: v.revision, draft: v.draft, updatedAtMs: 200 };
            });
            return jsonResponse({ ok: true, value: { drafts } });
          }
          const saveMatch = /^\/api\/v3\/drafts\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
          if (method === 'POST' && saveMatch) {
            if (user === STUDENT_A && interceptAliceNextPost) {
              interceptAliceNextPost = false;
              return aliceLateGate.promise;
            }
            const body = JSON.parse(String(init?.body ?? '{}')) as {
              expectedRevision: number;
              draft: string;
            };
            const key = `${saveMatch[2]}:${saveMatch[3]}`;
            const cur = bucket.get(key)?.revision ?? 0;
            if (body.expectedRevision !== cur) {
              return jsonResponse(
                {
                  ok: false,
                  value: {
                    status: 'revision_conflict',
                    latestRevision: cur,
                    latestDraft: bucket.get(key)?.draft ?? '',
                    latestUpdatedAtMs: 500,
                  },
                },
                409
              );
            }
            const nextRev = cur + 1;
            bucket.set(key, { revision: nextRev, draft: body.draft });
            return jsonResponse({ ok: true, value: { status: 'saved', newRevision: nextRev, replayed: false } });
          }
          return jsonResponse({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'unhandled', retryable: true } }, 503);
        },
      });

    const aliceClient = createScopedClient(STUDENT_A);
    const bobClient = createScopedClient(STUDENT_B);

    const view = buildZeroDeliveryView(TEST_RUN_ID);
    const { rerender } = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={TEST_RUN_ID}
          namespaceId={TEST_NS}
          principalId={currentServerUser}
          spec={TEST_SPEC}
          publicItems={TEST_PUBLIC_ITEMS}
          client={aliceClient}
          offlineDraftStore={sharedOffline}
          isOnline={() => onlineFlag}
          draftSyncDebounceMs={0}
          initialView={view}
        />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('未修改')).toBeInTheDocument();
    });

    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    fireEvent.click(radios[0]!);

    await waitFor(() => {
      expect(screen.getByText('已保存至本机（离线待同步）')).toBeInTheDocument();
    });

    onlineFlag = true;
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(() => {
      expect(screen.getByText('草稿已同步 · v1')).toBeInTheDocument();
    });

    interceptAliceNextPost = true;
    const textarea = screen.getByLabelText('文字作答区') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Alice 迟到请求草稿' } });

    await waitFor(() => {
      expect(screen.getByText('本机已保存 · 正在同步…')).toBeInTheDocument();
    });

    currentServerUser = STUDENT_B;
    rerender(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={TEST_RUN_ID}
          namespaceId={TEST_NS}
          principalId={STUDENT_B}
          spec={TEST_SPEC}
          publicItems={TEST_PUBLIC_ITEMS}
          client={bobClient}
          offlineDraftStore={sharedOffline}
          isOnline={() => onlineFlag}
          draftSyncDebounceMs={0}
          initialView={view}
        />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('未修改')).toBeInTheDocument();
    });
    expect((screen.getByLabelText('文字作答区') as HTMLTextAreaElement).value).toBe('');

    await act(async () => {
      aliceLateGate.resolve(
        jsonResponse({ ok: true, value: { status: 'saved', newRevision: 1, replayed: false } })
      );
    });

    expect((screen.getByLabelText('文字作答区') as HTMLTextAreaElement).value).toBe('');
    expect(screen.getByText('未修改')).toBeInTheDocument();

    serverByUser.get(STUDENT_B)!.set(`${NODE_Q2}:${SLOT_RESP}`, {
      revision: 2,
      draft: 'Bob 平板端已保存的版本',
    });

    fireEvent.change(screen.getByLabelText('文字作答区'), {
      target: { value: 'Bob 笔记本端修改的版本' },
    });

    await waitFor(() => {
      expect(screen.getByText('检测到多端草稿冲突')).toBeInTheDocument();
    });
    const conflictCard = screen.getByTestId(`draft-conflict-${NODE_Q2}-${SLOT_RESP}`);
    expect(conflictCard).toHaveTextContent('Bob 笔记本端修改的版本');
    expect(conflictCard).toHaveTextContent('Bob 平板端已保存的版本');

    fireEvent.click(screen.getByRole('button', { name: '保留本机草稿并同步' }));
    await waitFor(() => {
      expect(screen.getByText('草稿已同步 · v3')).toBeInTheDocument();
    });
    expect(serverByUser.get(STUDENT_B)!.get(`${NODE_Q2}:${SLOT_RESP}`)?.draft).toBe(
      'Bob 笔记本端修改的版本'
    );
  });
});
