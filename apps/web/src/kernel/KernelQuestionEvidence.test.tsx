// @vitest-environment jsdom
import type { RunId } from '@learning-kernel/core';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import type { ScratchEvidence } from '@tutor/contract';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { inkDraftVault, resetInkDraftVaultForTest } from './ink-vault/ink-draft-vault.js';
import { KernelAnnotationPanel } from './KernelAnnotationPanel.js';
import { KernelScratchpadPanel, KernelSealedScratchpad } from './KernelScratchpadPanel.js';

const runId = 'run_evidence' as RunId;
const nodeId = 'node_evidence';
const note: Extract<ScratchEvidence, { state: 'frozen' }>['document'] = {
  version: 1,
  ink: { width: 1000, strokes: [{ tool: 'pen', color: '#123456', weight: 6, points: [{ x: 12, y: 34, p: 0.5, t: 0 }] }] },
  paperHeightLogical: 900,
  background: 'grid',
};

afterEach(() => {
  cleanup();
  resetInkDraftVaultForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('does not turn an unavailable historical annotation into a writable blank', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    ok: true,
    value: { revision: 0, draft: null, historicalIssue: 'base does not verify' },
  }));
  const client = new OwnClassKernelClient({ baseUrl: '', headers: { 'x-portal': 'student' }, fetchImpl });

  render(<KernelAnnotationPanel runId={runId} nodeId={nodeId} client={client} readOnly={false} onClose={() => {}} />);

  await screen.findByText('旧稿原底图或笔迹无法核验。');
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.queryByText(/题干批注记录/)).toBeNull();
  expect(screen.queryByPlaceholderText('记下题干关键条件或审题提醒…')).toBeNull();
  expect(screen.queryByRole('button', { name: '保存批注' })).toBeNull();
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(fetchImpl.mock.calls[0]?.[0]).toBe('/api/v3/annotations/run_evidence/node_evidence');
});

it('keeps the three non-frozen states distinct and exposes the projected sealed document as read-only', () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  render(<>
    <KernelSealedScratchpad evidence={{ state: 'none' }} />
    <KernelSealedScratchpad evidence={{ state: 'missing' }} />
    <KernelSealedScratchpad evidence={{ state: 'legacy_unverified' }} />
    <KernelSealedScratchpad evidence={{ state: 'frozen', versionId: 'revision-one', bodySha256: 'a'.repeat(64), revision: 1, document: note }} />
  </>);
  for (const label of ['随交演算纸 · 提交时未使用', '随交演算纸 · 历史原稿缺失', '随交演算纸 · 历史未核验']) {
    expect(screen.getByText(label)).toBeTruthy();
  }
  const summary = screen.getByText('随交演算纸 · 已封存 v1 · 只读回看');
  const paper = summary.closest('details')?.querySelector<HTMLCanvasElement>('canvas[aria-label="已封存演算纸原稿"]');
  expect(paper?.getAttribute('height')).toBe('900');
  expect(paper?.style.pointerEvents).toBe('none');
});

it('keeps cloud confirmation visible when local persistence fails', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  inkDraftVault.setFaultInjectorForTest(() => new Error('storage full'));
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
    ok: true, value: { revision: 3, document: note },
  }));
  vi.stubGlobal('fetch', fetch);
  render(<KernelScratchpadPanel runId={runId} nodeId={nodeId} scope="test-learner" inputEnabled onSettling={undefined} />);
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('本机保存未确认 · 云端已确认 v3'));
  expect(fetch.mock.calls[0]?.[0]).toBe('/api/v3/scratch-drafts/run_evidence/node_evidence');
});

it('does not replace another tab’s paper when the cloud read finishes', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>().mockReturnValue(response.promise));
  const scope = 'same-user-different-tab';
  const key = 'ownclass:scratchpad:v1:' + JSON.stringify([scope, nodeId]);
  render(<KernelScratchpadPanel runId={runId} nodeId={nodeId} scope={scope} inputEnabled onSettling={undefined} />);

  await waitFor(() => expect(inkDraftVault.isHydrated()).toBe(true));
  const newDraft = JSON.stringify({ revision: 3, mutationId: 'other-tab-pending', document: note });
  inkDraftVault.simulateExternalTabWriteForTest(key, newDraft);
  response.resolve(Response.json({ ok: true, value: { revision: 3, document: note } }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('本机保存未确认 · 云端已确认 v3'));
  expect(inkDraftVault.readSync(key)).toBe(newDraft);
});

it('rebases pending circles once and keeps the strokes from both revisions', async () => {
  const stroke = (strokeId: string) => ({
    strokeId, tool: 'pen', color: '#1d4ed8', width: 6,
    points: [{ x: 10, y: 10, pressure: 1, timestampMs: 0 }],
  });
  const localStroke = stroke('local-stroke');
  const remoteStroke = stroke('remote-stroke');
  const scope = 'annotation-conflict';
  const key = 'ownclass:question-ink:v1:' + JSON.stringify([scope, runId, nodeId]);
  const confirmed = { kind: 'native', revision: 1, anchor: nodeId, marks: [], strokes: [] };
  localStorage.setItem(key, JSON.stringify({
    confirmed, pending: { draft: { ...confirmed, strokes: [localStroke] }, mutationId: crypto.randomUUID() },
  }));
  const cloud = () => Response.json({ ok: true, value: {
    revision: 2, draft: { anchorTargetId: nodeId, strokes: [remoteStroke] },
  } });
  const fetchImpl = vi.fn<typeof fetch>()
    .mockImplementationOnce(async () => cloud())
    .mockImplementationOnce(async () => Response.json({ ok: false, value: { status: 'revision_conflict', latestRevision: 2 } }, { status: 409 }))
    .mockImplementationOnce(async () => cloud())
    .mockImplementationOnce(async () => Response.json({ ok: true, value: { status: 'saved', newRevision: 3, replayed: false } }));
  const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl });
  try {
    render(<KernelAnnotationPanel runId={runId} nodeId={nodeId} client={client} readOnly={false} draftScope={scope} onClose={() => {}} />);
    await screen.findByText('题干圈画已保存');
    expect(JSON.parse(String(fetchImpl.mock.calls[3]?.[1]?.body))).toMatchObject({
      expectedRevision: 2, draft: { strokes: [remoteStroke, localStroke] },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  } finally {
    localStorage.removeItem(key);
  }
});

it('leaves a conflicting scratchpad pending until the learner chooses a revision', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const scope = 'scratch-conflict';
  const key = 'ownclass:scratchpad:v1:' + JSON.stringify([scope, nodeId]);
  const local = { ...note, background: 'line' };
  localStorage.setItem(key, JSON.stringify({ revision: 1, document: local, mutationId: crypto.randomUUID() }));
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ok: true, value: { revision: 2, document: note } }))
    .mockResolvedValueOnce(Response.json({ ok: true, value: { status: 'saved', newRevision: 3 } }));
  vi.stubGlobal('fetch', fetchImpl);
  let flush: (() => Promise<boolean>) | undefined;
  try {
    render(<KernelScratchpadPanel runId={runId} nodeId={nodeId} scope={scope} inputEnabled onSettling={value => { flush = value; }} />);
    const overwrite = await screen.findByRole('button', { name: '用本机演算纸覆盖云端' });
    expect(await flush?.()).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    fireEvent.click(overwrite);
    await screen.findByText('本机已存 · 云端已确认 v3');
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toMatchObject({
      expectedRevision: 2, document: local,
    });
  } finally {
    localStorage.removeItem(key);
  }
});

it('retains unconfirmed question ink in memory across online reconnects when localStorage is unavailable and renders zero text-callout box', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('SecurityError');
  });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('SecurityError');
  });
  inkDraftVault.setFaultInjectorForTest(() => new Error('SecurityError'));

  const target = document.createElement('div');
  target.id = 'stem-target-restricted';
  vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 400, width: 1000, height: 400, toJSON: () => ({}),
  });
  document.body.appendChild(target);

  const networkFailure = () =>
    Response.json(
      { ok: false, error: { code: 'NETWORK_ERROR', message: 'offline', retryable: true } },
      { status: 503 },
    );

  const fetchImpl = vi
    .fn<typeof fetch>()
    // 1. Initial GET succeeds
    .mockResolvedValueOnce(Response.json({ ok: true, value: { revision: 0, draft: null } }))
    // 2. First PUT while offline fails
    .mockResolvedValueOnce(networkFailure())
    // 3. First online reconnect GET also fails (flaky network)
    .mockResolvedValueOnce(networkFailure())
    // 4. Second online reconnect GET succeeds, then PUT replays in-memory stroke
    .mockResolvedValueOnce(Response.json({ ok: true, value: { revision: 0, draft: null } }))
    .mockResolvedValueOnce(Response.json({ ok: true, value: { status: 'saved', newRevision: 1, replayed: false } }));

  const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl });
  const onClose = vi.fn();
  try {
    render(
      <KernelAnnotationPanel
        runId={runId}
        nodeId={nodeId}
        client={client}
        readOnly={false}
        draftScope="restricted-learner"
        targetId="stem-target-restricted"
        onClose={onClose}
      />,
    );

    const canvas = await screen.findByRole('img', { name: '题干圈画画布' });
    expect(screen.getByRole('toolbar', { name: '题干圈画工具栏' })).toBeTruthy();
    expect(screen.queryByText(/题干批注记录/)).toBeNull();
    expect(screen.queryByPlaceholderText('记下题干关键条件或审题提醒…')).toBeNull();
    expect(screen.queryByRole('button', { name: '保存批注' })).toBeNull();
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 400, width: 1000, height: 400, toJSON: () => ({}),
    });

    fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: 'pen', isPrimary: true, button: 0, clientX: 120, clientY: 120, pressure: 0.6 });
    fireEvent.pointerMove(canvas, { pointerId: 1, pointerType: 'pen', isPrimary: true, button: 0, clientX: 200, clientY: 180, pressure: 0.6 });
    fireEvent.pointerUp(canvas, { pointerId: 1, pointerType: 'pen', isPrimary: true, button: 0, clientX: 220, clientY: 200, pressure: 0.6 });

    await screen.findByRole('button', { name: '重试保存圈画' }, { timeout: 2500 });

    // First reconnect: GET fails again — must NOT wipe in-memory pending stroke or show unavailable
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    expect(screen.queryByText('题干圈画暂时无法读取。')).toBeNull();
    expect(screen.getByRole('button', { name: '重试保存圈画' })).toBeTruthy();

    // Second reconnect: GET succeeds and replays the preserved stroke via PUT
    window.dispatchEvent(new Event('online'));
    await screen.findByText('题干圈画已保存');
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    const savedBody = JSON.parse(String(fetchImpl.mock.calls[4]?.[1]?.body));
    expect(savedBody.draft.strokes).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: '完成标画' }));
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    target.remove();
  }
});
