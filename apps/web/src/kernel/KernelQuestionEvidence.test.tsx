// @vitest-environment jsdom
import type { RunId } from '@learning-kernel/core';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import type { ScratchEvidence } from '@tutor/contract';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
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
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage full'); });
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

  const newDraft = JSON.stringify({ revision: 3, mutationId: 'other-tab-pending', document: note });
  window.localStorage.setItem(key, newDraft);
  try {
    response.resolve(Response.json({ ok: true, value: { revision: 3, document: note } }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('本机保存未确认 · 云端已确认 v3'));
    expect(window.localStorage.getItem(key)).toBe(newDraft);
  } finally {
    window.localStorage.removeItem(key);
  }
});
