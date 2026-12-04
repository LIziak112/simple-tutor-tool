// @vitest-environment jsdom
import type { NodeId, RunId } from '@learning-kernel/core';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useAnswerDrafts, type AnswerDraftSlot } from './use-answer-drafts.js';

it('preserves the local draft on a CAS conflict and overwrites only from the refreshed revision', async () => {
  const response = (revision: number, value: string, status = 200) =>
    Response.json({ ok: status === 200, data: { revision, value } }, { status });
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response(1, 'A'))
    .mockResolvedValueOnce(response(2, 'C', 409))
    .mockResolvedValueOnce(response(3, 'D'))
    .mockResolvedValueOnce(response(4, 'B'));
  const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl });
  const slot: AnswerDraftSlot = {
    nodeId: 'question' as NodeId, slotId: 'response', key: 'scalar:question:response', canSave: true,
    readLocal: () => undefined, normalize: value => value, apply: vi.fn(),
  };
  const { result, unmount } = renderHook(() => useAnswerDrafts(client, 'run' as RunId));
  await act(async () => {
    const row = result.current.register(slot);
    await result.current.process(row);
  });
  await act(async () => {
    result.current.queue(slot, 'B');
    expect(await result.current.flush(slot.nodeId)).toEqual({ conflicted: true, unsettled: true });
  });
  expect(slot.apply).toHaveBeenCalledExactlyOnceWith('A');
  const row = result.current.rows[0]!;
  expect(row.conflict).toEqual({ revision: 3, value: 'D' });
  await act(async () => {
    result.current.resolve(row, 'local');
    expect(await result.current.flush(slot.nodeId)).toEqual({ conflicted: false, unsettled: false });
  });
  expect(JSON.parse(String(fetchImpl.mock.calls[3]?.[1]?.body))).toEqual({
    expectedRevision: 3, value: 'B',
  });
  unmount();
});
