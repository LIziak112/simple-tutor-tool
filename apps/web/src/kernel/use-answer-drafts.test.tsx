// @vitest-environment jsdom
import type { NodeId, RunId } from '@learning-kernel/core';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import { act, renderHook } from '@testing-library/react';
import { writeKernelAnswerDraftSchema } from '@tutor/contract';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { useAnswerDrafts, type AnswerDraftSlot } from './use-answer-drafts.js';

const response = (revision: number, value: string, status = 200) =>
  Response.json({ ok: status === 200, data: { revision, value } }, { status });

function renderDrafts(fetchImpl: typeof fetch) {
  const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl });
  const validId = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
  const runId = z.custom<RunId>(validId).parse('run');
  const slot: AnswerDraftSlot = {
    nodeId: z.custom<NodeId>(validId).parse('question'), slotId: 'response', key: 'scalar:question:response', canSave: true,
    readLocal: () => undefined, normalize: value => value, apply: vi.fn(),
  };
  return { ...renderHook(() => useAnswerDrafts(client, runId)), slot };
}

function checkSave([url, init]: Parameters<typeof fetch>, expectedRevision: number, value: string) {
  expect(url).toBe('/api/kernel/runs/run/answer-drafts/question/response');
  expect(init?.method).toBe('PUT');
  const body: unknown = JSON.parse(String(init?.body));
  const { clientMutationId } = writeKernelAnswerDraftSchema.parse(body);
  expect(clientMutationId).toBeDefined();
  expect(body).toStrictEqual({ expectedRevision, value, clientMutationId });
  return clientMutationId;
}

it('preserves the local draft on a CAS conflict and overwrites only from the refreshed revision', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response(1, 'A'))
    .mockResolvedValueOnce(response(2, 'C', 409))
    .mockResolvedValueOnce(response(3, 'D'))
    .mockResolvedValueOnce(response(4, 'B'));
  const { result, unmount, slot } = renderDrafts(fetchImpl);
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
  unmount();
  expect(fetchImpl).toHaveBeenCalledTimes(4);
  const first = checkSave(fetchImpl.mock.calls[1]!, 1, 'B');
  const overwrite = checkSave(fetchImpl.mock.calls[3]!, 3, 'B');
  expect(overwrite).not.toBe(first);
});

it.each([
  ['B', '重发相同内容须沿用原操作号'],
  ['C', '在同一版本改写内容须使用新操作号'],
])('P07 U15 回执丢失后保存 %s，%s', async value => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response(1, 'A'))
    .mockRejectedValueOnce(new TypeError('回执传输中断'))
    .mockResolvedValueOnce(response(2, value));
  if (value === 'B') fetchImpl.mockResolvedValueOnce(response(2, 'B'));
  const { result, unmount, slot } = renderDrafts(fetchImpl);
  await act(async () => {
    await result.current.process(result.current.register(slot));
    result.current.queue(slot, 'B');
    expect(await result.current.flush()).toEqual({ conflicted: false, unsettled: true });
  });
  expect(result.current.valueAt(slot.key)).toBe('B');
  await act(async () => {
    if (value !== 'B') result.current.queue(slot, value);
    expect(await result.current.flush()).toEqual({ conflicted: false, unsettled: false });
  });
  expect(result.current.valueAt(slot.key)).toBe(value);
  expect(slot.apply).toHaveBeenCalledExactlyOnceWith('A');
  unmount();
  const first = checkSave(fetchImpl.mock.calls[1]!, 1, 'B');
  const retry = checkSave(fetchImpl.mock.calls[2]!, 1, value);
  if (value === 'B') {
    expect(retry).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    const [url, init] = fetchImpl.mock.calls[3]!;
    expect(url).toBe('/api/kernel/runs/run/answer-drafts/question/response');
    expect(init?.method).toBe('GET');
    expect(init?.body).toBeUndefined();
  } else {
    expect(retry).not.toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  }
});
