// @vitest-environment jsdom
import { KERNEL_ID_PATTERN, type RunId } from '@learning-kernel/core';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { KernelTeacherGradingWorkspace } from './KernelTeacherGradingWorkspace.js';

const runId = z.custom<RunId>(v => typeof v === 'string' && KERNEL_ID_PATTERN.test(v)).parse('p08_teacher');
const slotId = 'slot_0';
const unitId = 'auto_slot_0';
const endpoint = '/api/kernel/runs/' + runId;
const target = (i: number) => ({ scope: 'slot', deliveryId: 'del_p08_teacher_' + i + '_1', nodeId: 'node_' + i, slotId, unitId });
type Missing = 'nodeId' | 'unitId' | 'latestCasRevision';

// 一张已封卷的手批卷。第 1 题明确交空，第 2 题从未提交，另两题有文字和实判分数。
function bootstrap(size: 2 | 4, marked = false, missing?: Missing) {
  const rows = Array.from({ length: size }, (_, i) => {
    const nodeId = 'node_' + i;
    const itemId = 'item_p08_teacher_' + i;
    const attemptId = 'att_' + nodeId + '_1';
    const version = 'v1';
    const item = {
      itemId, version, kind: 'ownclass.question.response', visibility: 'public',
      publicPayload: { id: 'q_' + i, questionType: 'response', type: 'response', stemMd: '请说明第 ' + (i + 1) + ' 步的理由。' },
    };
    const spec = {
      nodeId, materialRefs: [],
      slots: [{ slotId, itemRef: { itemId, version }, acceptKinds: ['scalar', 'explicit_blank', 'artifact_ref'], artifactDriverId: 'ownclass.ink' }],
    };
    const base = { nodeId, active: false, unlocked: true, completed: true, canStartNewAttempt: false };
    if (i === 1) {
      return { item, spec, node: { ...base, hasPendingEval: false, attemptCount: 0, attempts: [], allowedCommands: [] } };
    }
    const payload = i === 0 ? { kind: 'explicit_blank' } : { kind: 'scalar', value: '等式两边同时减去一。' };
    const delivery = {
      kind: 'delivery', runId, nodeId, attemptId, factId: target(i).deliveryId, runSeq: i + 1,
      entries: [{ slotId, payload }], isPostReveal: false,
    };
    const pending = i === 0 && !marked;
    const binding = target(i);
    const incomplete = pending && (missing === 'nodeId' || missing === 'unitId');
    const verdictFields = pending ? {} : { outcome: i === 3 ? 'partial' : 'incorrect', score: i === 3 ? 0.5 : 0 };
    const node = {
      ...base, allowedCommands: ['record_verdict'], hasPendingEval: pending, attemptCount: 1,
      currentOpenAttemptId: attemptId, attempts: [{ attemptId, sequence: 1, deliveries: [delivery] }],
      feedback: {
        verdictFields, assets: {},
        unitVerdicts: [{
          target: incomplete ? { ...binding, [missing]: undefined } : binding,
          status: pending ? 'pending' : 'resolved', ...verdictFields, diagnosticTags: [],
          ...(!pending || missing !== 'latestCasRevision' ? { latestCasRevision: pending ? 0 : 1 } : {}),
          ...(pending ? {} : { winningLane: 'manual', winningFactId: 'manual_' + i }),
        }],
      },
    };
    return { item, spec, node };
  });
  return {
    runId, spec: { specId: 'p08_response', version: 'v1', nodes: rows.map(row => row.spec) },
    publicItems: rows.map(row => row.item),
    initialView: {
      runId, runCompleted: true, deadlinePassed: false, policyRevision: 2, deadlineRevision: 1,
      projectionVersion: { restoreIncarnation: 1, runSeq: marked ? 10 : 9, policyRevision: 2, deadlineRevision: 1, authContextEpoch: 1 },
      nodes: Object.fromEntries(rows.map(row => [row.node.nodeId, row.node])),
    },
  };
}

async function mount(size: 2 | 4 = 4, missing?: Missing) {
  const commands: unknown[] = [];
  const transport: unknown[] = [];
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    transport.push([String(url), init?.method, headers.get('x-portal'), headers.get('content-type'), init?.credentials]);
    if (url !== endpoint + '/commands' || init?.method !== 'POST' || typeof init.body !== 'string') {
      throw new Error('未预期的批改请求 ' + url);
    }
    commands.push(JSON.parse(init.body));
    const fact = { factId: 'manual_0', casRevision: 1, runSeq: 10 };
    return Response.json({ ok: true, value: { fact, view: bootstrap(size, true).initialView } });
  });
  const client = new OwnClassKernelClient({
    baseUrl: '',
    fetchImpl: async (url, init) => {
      if (url === endpoint + '/bootstrap' && init?.method === 'GET') {
        return Response.json({ ok: true, value: bootstrap(size, false, missing) });
      }
      throw new Error('未预期的旧客户端请求 ' + url);
    },
  });
  const data = await client.getBootstrap(runId);
  if (!data.ok) throw new Error(data.error.message);
  const { spec, publicItems, initialView } = data.value;
  const itemMap = new Map(publicItems.map(item => [item.itemId + '@' + item.version, item]));
  render(<MemoryRouter>
    <KernelTeacherGradingWorkspace runId={runId} client={client} spec={spec} publicItems={itemMap} initialView={initialView} />
  </MemoryRouter>);
  const nav = screen.getByRole('navigation', { name: '批改目录' });
  const card = (i: number) => {
    const element = document.getElementById('grade-node_' + i);
    if (!element) throw new Error('缺少题卡 ' + i);
    return within(element);
  };
  return { commands, transport, nav, card };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('P08 教师手批卷的待评空答和漏答', () => {
  it('总览与目录只计一道未做，另有一道待批、一道判错和一道部分得分', async () => {
    const { nav } = await mount();
    expect(nav).toHaveTextContent('2/4');
    expect(document.body).toHaveTextContent(/答错\s*1\s*题\s*部分得分\s*1\s*题\s*待批\s*1\s*题\s*未做\s*1\s*题/);
  });

  it('目录保留真实空答的待批标记，只有无尝试的题才是未提交', async () => {
    const { nav } = await mount();
    const labels = within(nav).getAllByRole('link').map(link => link.getAttribute('aria-label'));
    expect(labels).toEqual(['第 1 题（待批改）', '第 2 题（未提交）', '第 3 题（已判错）', '第 4 题（部分得分）']);
  });

  it('已交空答的题卡不预填零分，保留待批状态', async () => {
    const { card } = await mount();
    const blank = card(0);
    expect(blank.queryByText('未提交')).toBeNull();
    expect(blank.queryByText(/^·\s*0\s*分$/)).toBeNull();
    expect(blank.getByText(/待(?:人工)?批(?:改)?$/)).toBeVisible();
  });

  it('只有空答待批与漏答时，整卷也不能提前提示已按零分结算', async () => {
    await mount(2);
    expect(document.body).not.toHaveTextContent(/均为交卷留空（未作答，0 分）/);
    expect(document.body).toHaveTextContent(/待批\s*1\s*题/);
  });

  it('通过原批改按钮判错时命令只指向该次明确交空的提交和槽', async () => {
    const { card, commands, transport } = await mount();
    const blank = card(0);
    expect(blank.getByRole('button', { name: /判对（人工/ })).toBeEnabled();
    fireEvent.click(blank.getByRole('button', { name: /判错（人工/ }));
    await waitFor(() => expect(blank.getByText(/^·\s*0\s*分$/)).toBeVisible());
    expect(transport).toEqual([[endpoint + '/commands', 'POST', 'teacher', 'application/json', 'include']]);
    expect(commands).toEqual([{
      kind: 'record_verdict', action: 'assert', runId, lane: 'manual', target: target(0),
      operationId: expect.any(String), expectedRevision: 0, outcome: 'incorrect', score: 0,
    }]);
    expect(document.body).toHaveTextContent(/待批\s*0\s*题/);
    expect(card(1).getByText('未提交')).toBeVisible();
    expect(card(3).getByText(/^·\s*0\.5\s*分$/)).toBeVisible();
  });

  it.each(['nodeId', 'unitId', 'latestCasRevision'] as const)('待批空答缺少 %s 时保留待批并禁止写入', async missing => {
    const { card, transport } = await mount(2, missing);
    expect(card(0).getByText(/待(?:人工)?批(?:改)?$/)).toBeVisible();
    expect(card(0).getByText(/缺少完整的批改目标或版本/)).toBeVisible();
    expect(card(0).queryByRole('button', { name: /判对|判错|保存部分分|撤回人工批改/ })).toBeNull();
    expect(transport).toHaveLength(0);
  });

  it('无尝试的题卡没有人工批改目标', async () => {
    const { card, commands } = await mount();
    const missing = card(1);
    expect(missing.getByText('未提交')).toBeVisible();
    expect(missing.queryByRole('button', { name: /判对|判错|撤回人工批改/ })).toBeNull();
    expect(missing.queryByRole('textbox', { name: /教师评语/ })).toBeNull();
    expect(commands).toHaveLength(0);
  });

  it('实判零与半分显示服务端原值，均非待批', async () => {
    const { card } = await mount();
    expect(card(2).getByText('已判错')).toBeVisible();
    expect(card(2).getByText(/^·\s*0\s*分$/)).toBeVisible();
    expect(card(3).getByText('部分得分')).toBeVisible();
    expect(card(3).getByText(/^·\s*0\.5\s*分$/)).toBeVisible();
  });
});
