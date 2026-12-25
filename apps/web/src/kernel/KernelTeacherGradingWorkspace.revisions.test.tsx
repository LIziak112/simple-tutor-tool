// @vitest-environment jsdom
import { RunIdSchema } from '@ownclass/workspace-shell/core';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { KernelTeacherGradingWorkspace } from './KernelTeacherGradingWorkspace.js';

const runId = RunIdSchema.parse('two_windows');
const endpoint = '/api/kernel/runs/' + runId;
const slotId = 'slot_0';
const unitId = 'auto_slot_0';
const target = (i: number) => ({
  scope: 'slot', nodeId: 'node_' + i, deliveryId: 'del_two_windows_' + i + '_1', slotId, unitId,
});

function paper(revision: 0 | 1 | 2) {
  const rows = [0, 1].map(i => {
    const { nodeId, deliveryId } = target(i);
    const itemId = 'item_' + i;
    const latestCasRevision = i === 0 ? 1 : revision;
    const score = i === 0 ? 1 : revision === 1 ? 0.3 : 0.7;
    const verdictFields = latestCasRevision ? { score, outcome: i === 0 ? 'correct' : 'partial' } : {};
    const delivery = {
      runId, nodeId, factId: deliveryId, kind: 'delivery', runSeq: i + 1,
      entries: [{ slotId, payload: { kind: 'scalar', value: '原答' + i } }],
    };
    const unit = {
      target: target(i), latestCasRevision, status: latestCasRevision ? 'resolved' : 'pending',
      ...verdictFields, diagnosticTags: [],
      ...(latestCasRevision ? { winningLane: 'manual', winningFactId: 'vrd_two_windows_' + i + '_' + latestCasRevision } : {}),
    };
    const node = {
      nodeId, allowedCommands: ['record_verdict'], hasPendingEval: !latestCasRevision,
      attempts: [{ sequence: 1, deliveries: [delivery] }], feedback: { verdictFields, unitVerdicts: [unit] },
    };
    return {
      node,
      spec: { nodeId, materialRefs: [], slots: [{ slotId, itemRef: { itemId, version: 'v1' }, acceptKinds: ['scalar'] }] },
      item: {
        itemId, version: 'v1', kind: 'ownclass.question.response', visibility: 'public',
        publicPayload: { id: 'q_' + i, type: 'response', questionType: 'response', stemMd: '说明第' + (i + 1) + '步' },
      },
    };
  });
  return {
    runId, publicItems: rows.map(r => r.item), spec: { specId: 'paper', version: 'v1', nodes: rows.map(r => r.spec) },
    initialView: {
      runId, runCompleted: true, nodes: Object.fromEntries(rows.map(r => [r.node.nodeId, r.node])),
      projectionVersion: { restoreIncarnation: 1, runSeq: 8 + revision, policyRevision: 2, deadlineRevision: 1, authContextEpoch: 1 },
    },
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('两扇批改窗口同时提交第二题 30% 和 70%，旧版冲突后须刷新再改，第一题始终不动', async () => {
  const calls: unknown[] = [];
  const commands: Record<string, unknown>[] = [];
  const accepted: number[] = [];
  let revision: 0 | 1 | 2 = 0;
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push([url, init?.method, new Headers(init?.headers).get('x-portal'), init?.credentials]);
    if (url === endpoint + '/view' && init?.method === 'GET' && init.body === undefined) {
      return Response.json({ ok: true, value: paper(revision).initialView });
    }
    if (url !== endpoint + '/commands' || init?.method !== 'POST' || typeof init.body !== 'string') {
      throw new Error('未预期的批改请求 ' + url);
    }
    const body = JSON.parse(init.body);
    commands.push(body);
    if (body.expectedRevision !== revision) {
      return Response.json({
        ok: false, error: { code: 'WORKFLOW_MUTATION_CONFLICT', message: '记录已更新，请刷新后重试' },
      }, { status: 409 });
    }
    accepted.push(body.score);
    revision = revision === 0 ? 1 : 2;
    const fact = { factId: 'vrd_two_windows_1_' + revision, casRevision: revision, runSeq: 8 + revision };
    return Response.json({ ok: true, value: { fact, view: paper(revision).initialView } });
  });

  async function openWindow() {
    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (url, init) => {
        if (url !== endpoint + '/bootstrap' || init?.method !== 'GET') throw new Error('未预期的旧入口 ' + url);
        return Response.json({ ok: true, value: paper(0) });
      },
    });
    const result = await client.getBootstrap(runId);
    if (!result.ok) throw new Error(result.error.message);
    const { spec, publicItems, initialView } = result.value;
    const itemMap = new Map(publicItems.map(item => [item.itemId + '@' + item.version, item]));
    const { container } = render(<MemoryRouter>
      <KernelTeacherGradingWorkspace runId={runId} client={client} spec={spec} initialView={initialView} publicItems={itemMap} />
    </MemoryRouter>);
    const card = (i: number) => {
      const element = container.querySelector<HTMLElement>('#grade-node_' + i);
      if (!element) throw new Error('缺少题卡 ' + i);
      return within(element);
    };
    const submit = (percent: number) => {
      fireEvent.change(card(1).getByRole('spinbutton'), { target: { value: String(percent) } });
      fireEvent.click(card(1).getByRole('button', { name: '保存部分分' }));
    };
    return { desk: within(container), card, submit };
  }

  const left = await openWindow();
  const right = await openWindow();
  left.submit(30);
  right.submit(70);
  expect(await left.card(1).findByText('· 0.3 分')).toBeVisible();
  expect(await right.desk.findByRole('alert')).toHaveTextContent('批改记录已更新，请刷新后核对');
  expect(right.card(1).getByRole('button', { name: '保存部分分' })).toBeDisabled();
  expect(accepted).toEqual([0.3]);
  expect(commands).toHaveLength(2);
  fireEvent.click(right.desk.getByRole('button', { name: '刷新批改结果' }));
  expect(await right.card(1).findByText('· 0.3 分')).toBeVisible();
  await waitFor(() => expect(right.card(1).getByRole('spinbutton')).toBeEnabled());
  right.submit(70);
  expect(await right.card(1).findByText('· 0.7 分')).toBeVisible();
  expect(accepted).toEqual([0.3, 0.7]);
  for (const window of [left, right]) expect(window.card(0).getByText('· 1 分')).toBeVisible();
  const post = [endpoint + '/commands', 'POST', 'teacher', 'include'];
  expect(calls).toEqual([post, post, [endpoint + '/view', 'GET', 'teacher', 'include'], post]);
  expect(commands).toEqual([[0.3, 0], [0.7, 0], [0.7, 1]].map(([score, expectedRevision]) => ({
    kind: 'record_verdict', action: 'assert', lane: 'manual', runId, target: target(1),
    expectedRevision, outcome: 'partial', score, operationId: expect.stringMatching(/\S/),
  })));
  expect(new Set(commands.map(command => command['operationId'])).size).toBe(3);
});
