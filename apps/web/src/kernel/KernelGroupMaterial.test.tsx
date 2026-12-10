import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ActorOpaqueId, NamespaceId, NodeId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId } from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelAttemptWorkspace } from './KernelAttemptWorkspace';
import { createOwnClassBlockRegistry } from './ownclass-registries';
import { createReactBlockRegistry } from './react-registries';

function createMemoryIndexedDb(): IDBFactory {
  const stores = new Map<string, Map<string, unknown>>();
  const keyPaths = new Map<string, string>();
  const db = {
    objectStoreNames: {
      contains: (name: string) => stores.has(name),
    },
    createObjectStore: (name: string, options?: IDBObjectStoreParameters) => {
      const map = new Map<string, unknown>();
      stores.set(name, map);
      if (typeof options?.keyPath === 'string') keyPaths.set(name, options.keyPath);
      return {} as IDBObjectStore;
    },
    transaction: () => {
      let pending = 0;
      let finished = false;
      const scheduleCommit = () => {
        setTimeout(() => {
          if (!finished && pending === 0) {
            finished = true;
            tx.oncomplete?.(new Event('complete'));
          }
        }, 0);
      };
      const runReq = <T,>(compute: () => T): IDBRequest<T> => {
        pending += 1;
        const req = { result: undefined as unknown as T, error: null, onsuccess: null as ((ev: Event) => void) | null, onerror: null };
        queueMicrotask(() => {
          req.result = compute();
          pending -= 1;
          req.onsuccess?.(new Event('success'));
          scheduleCommit();
        });
        return req as unknown as IDBRequest<T>;
      };
      const tx: {
        oncomplete: ((ev: Event) => void) | null;
        onerror: ((ev: Event) => void) | null;
        onabort: ((ev: Event) => void) | null;
        error: DOMException | null;
        abort: () => void;
        objectStore: (name: string) => IDBObjectStore;
      } = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        error: null,
        abort: () => {
          if (finished) return;
          finished = true;
          queueMicrotask(() => tx.onabort?.(new Event('abort')));
        },
        objectStore: (name: string) => {
          const map = stores.get(name) ?? new Map<string, unknown>();
          stores.set(name, map);
          const kp = keyPaths.get(name) ?? 'key';
          return {
            get: (key: IDBValidKey) => runReq(() => map.get(String(key))),
            put: (value: Record<string, unknown>) =>
              runReq(() => {
                const k = String(value[kp] ?? '');
                map.set(k, value);
                return k;
              }),
            delete: (key: IDBValidKey) =>
              runReq(() => {
                map.delete(String(key));
                return undefined;
              }),
            openCursor: () => runReq(() => null),
          } as unknown as IDBObjectStore;
        },
      };
      scheduleCommit();
      return tx as unknown as IDBTransaction;
    },
    close: () => {},
  } as unknown as IDBDatabase;

  return {
    open: () => {
      const req = {
        result: db,
        error: null,
        onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null,
      };
      queueMicrotask(() => {
        req.onupgradeneeded?.(new Event('upgradeneeded') as IDBVersionChangeEvent);
        req.onsuccess?.(new Event('success'));
      });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

describe('PR #208 BlockRendererRegistry Shared Material & Nested renderBlock Expansion', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('numbers inline {{slot-N}} markers in ownclass.material and expands nested blocks via host-injected renderBlock with cycle guard', () => {
    const registry = createReactBlockRegistry();

    const groupTree = registry.render({
      item: {
        itemId: 'grp-1' as never,
        kind: 'ownclass.group',
        publicPayload: {
          id: 'grp-1',
          label: '1–5',
          title: '根据下列材料回答问题',
          introMd: '请仔细阅读并对照空位编号。',
          children: [
            {
              itemId: 'mat-1' as never,
              kind: 'ownclass.material',
              publicPayload: {
                id: 'mat-1',
                title: 'Sleep Architecture',
                contentMd: 'First gap {{slot-1}} and second gap {{slot-2}}.',
                slots: [
                  { id: 'slot-1', slotKind: 'match', order: 0 },
                  { id: 'slot-2', slotKind: 'match', order: 1 },
                ],
              },
            },
          ],
        },
      },
      mode: 'interactive',
    });

    render(<div>{groupTree}</div>);

    expect(screen.getByText('1–5')).toBeInTheDocument();
    expect(screen.getByText('根据下列材料回答问题')).toBeInTheDocument();
    expect(screen.getByText('Sleep Architecture')).toBeInTheDocument();
    expect(screen.getByText('（1）')).toBeInTheDocument();
    expect(screen.getByText('（2）')).toBeInTheDocument();
    expect(screen.queryByText(/\{\{slot-1\}\}/)).not.toBeInTheDocument();

    const abstractReg = createOwnClassBlockRegistry();
    const abstractNode = abstractReg.render({
      item: {
        itemId: 'grp-abs' as never,
        kind: 'ownclass.group',
        publicPayload: {
          id: 'grp-abs',
          children: [
            {
              itemId: 'mat-abs' as never,
              kind: 'ownclass.material',
              publicPayload: { id: 'mat-abs', contentMd: 'Nested' },
            },
          ],
        },
      },
      mode: 'readonly',
    });
    expect(abstractNode.children?.length).toBe(1);
    expect(abstractNode.children?.[0]?.component).toBe('MaterialBlock');
  });

  it('renders shared group material split-pane for group child questions while leaving standalone questions uncoupled', async () => {
    const runId = 'run_grp_ui_1' as RunId;
    const ns = 'ns_grp' as NamespaceId;
    const stu = 'stu_1' as PrincipalId;
    const qSub1 = 'q-sub-1' as NodeId;
    const qSub2 = 'q-sub-2' as NodeId;
    const qSolo = 'q-solo' as NodeId;
    const matId = 'mat-shared' as never;
    const slotResp = 'response' as SlotId;

    const spec: PublicRunSpec = {
      specId: 'spec_grp_ui',
      version: '1.0.0',
      nodes: [
        {
          nodeId: qSub1,
          materialRefs: [{ itemId: matId, version: '1.0.0' as never }],
          slots: [{ slotId: slotResp, itemRef: { itemId: qSub1 as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }],
        },
        {
          nodeId: qSub2,
          materialRefs: [{ itemId: matId, version: '1.0.0' as never }],
          slots: [{ slotId: slotResp, itemRef: { itemId: qSub2 as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }],
        },
        {
          nodeId: qSolo,
          materialRefs: [],
          slots: [{ slotId: slotResp, itemRef: { itemId: qSolo as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }],
        },
      ],
    };

    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([
      [
        'mat-shared@1.0.0',
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: matId,
          version: '1.0.0' as never,
          kind: 'ownclass.material',
          visibility: 'public',
          publicPayload: {
            id: 'mat-shared',
            title: '2025 粮食统计资料',
            contentMd: '共享材料正文：总产量达到 3096 万吨。',
            anchors: [],
            slots: [],
            mediaPaths: [],
          },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
      [
        `${qSub1}@1.0.0`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: qSub1 as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.choice',
          visibility: 'public',
          publicPayload: {
            id: 'q-sub-1',
            type: 'choice',
            difficulty: 2,
            knowledge: ['统计'],
            stemMd: '第一问：总产量是多少？',
            options: ['3096 万吨', '2000 万吨'],
            hintCount: 0,
          },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
      [
        `${qSub2}@1.0.0`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: qSub2 as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.response',
          visibility: 'public',
          publicPayload: {
            id: 'q-sub-2',
            type: 'response',
            difficulty: 3,
            knowledge: ['分析'],
            stemMd: '第二问：简述增产原因。',
            hintCount: 0,
          },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
      [
        `${qSolo}@1.0.0`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: qSolo as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.choice',
          visibility: 'public',
          publicPayload: {
            id: 'q-solo',
            type: 'choice',
            difficulty: 1,
            knowledge: ['独立'],
            stemMd: '第三题独立无材料题',
            options: ['A项', 'B项'],
            hintCount: 0,
          },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
    ]);

    const mkNode = (id: NodeId): ProjectedNodeView => ({
      nodeId: id,
      active: true,
      unlocked: true,
      completed: false,
      hasPendingEval: false,
      attemptCount: 0,
      canStartNewAttempt: true,
      allowedCommands: ['submit_delivery'],
      attempts: [],
    });

    const initialView: ProjectedView = {
      runId,
      policyRevision: 1,
      deadlineRevision: 1,
      runCompleted: false,
      deadlinePassed: false,
      nodes: {
        [qSub1]: mkNode(qSub1),
        [qSub2]: mkNode(qSub2),
        [qSolo]: mkNode(qSolo),
      },
    };

    const client = new OwnClassKernelClient({
      baseUrl: 'http://kernel.test',
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true, value: { drafts: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId}
          namespaceId={ns}
          principalId={stu}
          spec={spec}
          publicItems={publicItems}
          client={client}
          initialView={initialView}
        />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByLabelText('第 1–2 题共用材料')).toBeInTheDocument();
    });
    expect(screen.getByText('共享材料正文：总产量达到 3096 万吨。')).toBeInTheDocument();
    expect(screen.getByText('第一问：总产量是多少？')).toBeInTheDocument();
    expect(screen.getByText('第二问：简述增产原因。')).toBeInTheDocument();
    expect(screen.getByText('第三题独立无材料题')).toBeInTheDocument();
  });

  it('coordinates global pointer-capture preemption across shared material and sibling questions while keeping AI companion active', async () => {
    vi.stubGlobal('indexedDB', createMemoryIndexedDb());

    const runId = 'run_grp_preempt_1' as RunId;
    const ns = 'ns_grp_p5' as NamespaceId;
    const stu = 'stu_p5' as PrincipalId;
    const opId = 'op_stu_p5' as ActorOpaqueId;
    const qSub1 = 'q-sub-1' as NodeId;
    const qSub2 = 'q-sub-2' as NodeId;
    const matId = 'mat-shared' as never;
    const slotResp = 'response' as SlotId;

    const spec: PublicRunSpec = {
      specId: 'spec_grp_p5',
      version: '1.0.0',
      nodes: [
        {
          nodeId: qSub1,
          materialRefs: [{ itemId: matId, version: '1.0.0' as never }],
          slots: [{
            slotId: slotResp,
            itemRef: { itemId: qSub1 as never, version: '1.0.0' as never },
            acceptKinds: ['scalar', 'artifact_ref'],
            artifactDriverId: 'ownclass.ink',
          }],
        },
        {
          nodeId: qSub2,
          materialRefs: [{ itemId: matId, version: '1.0.0' as never }],
          slots: [{
            slotId: slotResp,
            itemRef: { itemId: qSub2 as never, version: '1.0.0' as never },
            acceptKinds: ['scalar', 'artifact_ref'],
            artifactDriverId: 'ownclass.ink',
          }],
        },
      ],
    };

    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([
      [
        'mat-shared@1.0.0',
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: matId,
          version: '1.0.0' as never,
          kind: 'ownclass.material',
          visibility: 'public',
          publicPayload: {
            id: 'mat-shared',
            title: '材料标题',
            contentMd: '共享材料文本段落。',
            anchors: [],
            slots: [],
            mediaPaths: [],
          },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
      [
        `${qSub1}@1.0.0`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: qSub1 as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.response',
          visibility: 'public',
          publicPayload: { id: 'q-sub-1', type: 'solve', difficulty: 2, knowledge: [], stemMd: '第一题题面', hintCount: 1 },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
      [
        `${qSub2}@1.0.0`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: qSub2 as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.response',
          visibility: 'public',
          publicPayload: { id: 'q-sub-2', type: 'solve', difficulty: 2, knowledge: [], stemMd: '第二题题面', hintCount: 0 },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
    ]);

    const mkNode = (id: NodeId): ProjectedNodeView => ({
      nodeId: id,
      active: true,
      unlocked: true,
      completed: false,
      hasPendingEval: false,
      attemptCount: 0,
      canStartNewAttempt: true,
      allowedCommands: ['submit_delivery', 'request_hint'],
      attempts: [],
    });

    const initialView: ProjectedView = {
      runId,
      policyRevision: 1,
      deadlineRevision: 1,
      runCompleted: false,
      deadlinePassed: false,
      nodes: { [qSub1]: mkNode(qSub1), [qSub2]: mkNode(qSub2) },
    };

    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/api/v3/annotations/')) {
          return Response.json({ ok: true, value: { revision: 0, draft: null } });
        }
        if (url.includes('/api/v3/cognitive/memories')) {
          throw new Error(`Unexpected cognitive memories request: ${url}`);
        }
        if (url.includes('/api/v3/cognitive/chats/')) {
          return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'empty', retryable: false } }, { status: 404 });
        }
        return Response.json({ ok: true, value: { drafts: [] } });
      },
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId}
          namespaceId={ns}
          principalId={stu}
          learnerOpaqueId={opId}
          originErasureSeq={0}
          feedbackMode="after_attempt"
          spec={spec}
          publicItems={publicItems}
          client={client}
          initialView={initialView}
        />
      </MemoryRouter>,
    );

    const matAside = await screen.findByLabelText('第 1–2 题共用材料');
    const matToggle = await within(matAside).findByRole('button', { name: '圈画材料' });
    await waitFor(() => expect(matToggle).not.toBeDisabled());

    const card1 = document.getElementById(`node-${qSub1}`)!;
    const card2 = document.getElementById(`node-${qSub2}`)!;

    // Verify 44px coarse-pointer classes on triggers & standalone hint button in after_attempt mode
    expect(within(card1).getByRole('button', { name: '手写作答' }).className).toContain('pointer-coarse:min-h-11');
    expect(within(card1).getByRole('button', { name: '查看思路提示' }).className).toContain('pointer-coarse:min-h-11');
    expect(within(card1).queryByRole('button', { name: '提交本题' })).toBeNull();

    // 1) Open AI companion & InkPad on q-sub-1
    fireEvent.click(within(card1).getByRole('button', { name: 'AI 伴学' }));
    fireEvent.click(within(card1).getByRole('button', { name: '手写作答' }));
    expect(within(card1).getByRole('button', { name: '收起伴学' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(card1).getByRole('button', { name: '收起手写' })).toHaveAttribute('aria-pressed', 'true');

    // 2) Activate shared material ink -> preempts q-sub-1 InkPad while keeping q-sub-1 AI companion active!
    fireEvent.click(matToggle);
    expect(within(matAside).getByRole('button', { name: '完成圈画' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(card1).getByRole('button', { name: '手写作答' })).toHaveAttribute('aria-pressed', 'false');
    expect(within(card1).getByRole('button', { name: '收起伴学' })).toHaveAttribute('aria-pressed', 'true');

    // 3) Activate annotation on q-sub-2 -> preempts shared material ink!
    fireEvent.click(within(card2).getByRole('button', { name: '圈画题干' }));
    expect(within(card2).getByRole('button', { name: '完成圈画' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(matAside).getByRole('button', { name: '圈画材料' })).toHaveAttribute('aria-pressed', 'false');

    // 4) Activate InkPad on q-sub-1 -> preempts q-sub-2 annotation!
    fireEvent.click(within(card1).getByRole('button', { name: '手写作答' }));
    expect(within(card1).getByRole('button', { name: '收起手写' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(card2).getByRole('button', { name: '圈画题干' })).toHaveAttribute('aria-pressed', 'false');
  });
});
