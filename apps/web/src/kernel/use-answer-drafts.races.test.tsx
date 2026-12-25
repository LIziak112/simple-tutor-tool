// @vitest-environment jsdom
import type { NodeId, RunId } from '@learning-kernel/core';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import { act, renderHook, waitFor } from '@testing-library/react';
import { type KernelAnswerDraft, parseFrozenKernelInkDraft, writeKernelAnswerDraftSchema } from '@tutor/contract';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type AnswerDraftSlot, useAnswerDrafts } from './use-answer-drafts.js';

const validId = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const run = z.custom<RunId>(validId).parse('run');
const newRun = z.custom<RunId>(validId).parse('newrun');
const nodeId = z.custom<NodeId>(validId).parse('question');

function ink(strokeId: string, x: number) {
  return JSON.stringify({
    kind: 'ink_draft_v1', engine: 'ink-kit', logicalWidth: 1000,
    strokes: [{
      strokeId, tool: 'pen', color: '#1f2328', width: 4,
      points: [{ x: 10, y: 20, pressure: 0.5, timestampMs: 0 }, { x, y: 90, pressure: 0.6, timestampMs: 12 }],
    }],
  });
}

const first = ink('first_stroke', 60);
const second = ink('second_stroke', 80);

function ref(name: string, hex: string) {
  return {
    schemaVersion: 1, artifactId: name, revision: 1, driverId: 'ownclass.ink', driverVersion: '1.0.0',
    contentHash: 'sha256:jcs-v1:' + hex.repeat(64), mimeType: 'application/vnd.ownclass.ink+json+gzip',
  };
}

const firstRef = ref('frozen_first', 'a');
const secondRef = ref('frozen_second', 'b');
const frozen = (artifact: typeof firstRef) => JSON.stringify({ kind: 'frozen_ink_draft_v1', ref: artifact });
const path = (id: RunId, slot: AnswerDraftSlot) => '/api/kernel/runs/' + id + '/answer-drafts/question/' + slot.slotId;

function draftSlot(kind: 'ink' | 'scalar', local?: string): AnswerDraftSlot {
  return {
    nodeId, key: kind + ':question:response', slotId: kind === 'ink' ? 'response__ink' : 'response',
    canSave: true, readLocal: () => local, normalize: value => value, apply: vi.fn(),
  };
}

function renderDrafts(options: { holdFreeze?: Promise<void>; holdPut?: Promise<void>; loseFirstPut?: boolean } = {}) {
  const cloud = new Map<string, KernelAnswerDraft>();
  const reads: { path: string; revision: number }[] = [];
  const writes: { path: string; value: KernelAnswerDraft['value']; id: string | undefined; revision: number }[] = [];
  const freezes: { runId: string; stroke: string }[] = [];
  const invalid: string[] = [];
  const receipts = new Map<string, { body: string; draft: KernelAnswerDraft }>();
  const fetchImpl: typeof fetch = async (url, init) => {
    const route = String(url);
    const raw = String(init?.body);
    if (route === '/api/kernel/artifacts/freeze' && init?.method === 'POST') {
      const request = z.object({ runId: z.string(), rawContent: z.unknown() }).parse(JSON.parse(raw));
      const payload = JSON.stringify(request.rawContent);
      const stroke = payload.includes('first_stroke') ? 'first' : payload.includes('second_stroke') ? 'second' : 'unknown';
      freezes.push({ runId: request.runId, stroke });
      if (stroke === 'unknown') invalid.push('未知笔迹');
      if (freezes.length === 1) await options.holdFreeze;
      return Response.json({ ok: true, value: stroke === 'first' ? firstRef : secondRef });
    }
    const current = cloud.get(route) ?? { revision: 0, value: null };
    if (init?.method === 'GET') {
      reads.push({ path: route, revision: current.revision });
      return Response.json({ ok: true, data: current });
    }
    const parsed = writeKernelAnswerDraftSchema.safeParse(JSON.parse(raw));
    if (init?.method !== 'PUT' || !parsed.success) {
      invalid.push(route);
      return Response.json({ ok: false }, { status: 400 });
    }
    const { value, expectedRevision, clientMutationId: id } = parsed.data;
    writes.push({ path: route, value, id, revision: expectedRevision });
    const key = id && JSON.stringify([route.split('/answer-drafts/')[0], id]);
    const prior = key ? receipts.get(key) : undefined;
    if (prior && prior.body === raw) return Response.json({ ok: true, data: prior.draft });
    if (prior) invalid.push('不同意图共用操作号');
    if (prior || expectedRevision !== current.revision) return Response.json({ ok: false, data: current }, { status: 409 });
    const data = { revision: current.revision + 1, value };
    cloud.set(route, data);
    if (key) receipts.set(key, { body: raw, draft: data });
    if (writes.length === 1) {
      await options.holdPut;
      if (options.loseFirstPut) throw new TypeError('保存成功后回执丢失');
    }
    return Response.json({ ok: true, data });
  };
  const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl });
  const hook = renderHook(id => useAnswerDrafts(client, id), { initialProps: run });
  return { ...hook, cloud, reads, writes, freezes, invalid };
}

it('P07 U15 云端已收到 B，回执丢失后改回 A 不得误报已同步', async () => {
  const slot = draftSlot('scalar');
  const { result, unmount, cloud, writes, reads, invalid } = renderDrafts({ loseFirstPut: true });
  const route = path(run, slot);
  cloud.set(route, { revision: 1, value: 'A' });
  try {
    await act(async () => {
      await result.current.process(result.current.register(slot));
      result.current.queue(slot, 'B');
      await result.current.flush();
    });
    expect(slot.apply).toHaveBeenCalledWith('A');
    expect(cloud.get(route)).toStrictEqual({ revision: 2, value: 'B' });
    expect(result.current.valueAt(slot.key)).toBe('B');
    const state = await act(async () => {
      result.current.queue(slot, 'A');
      return result.current.flush();
    });
    expect(invalid).toStrictEqual([]);
    expect(result.current.valueAt(slot.key)).toBe('A');
    const remote = cloud.get(route);
    if (remote?.value === 'B') {
      expect(state.unsettled || state.conflicted, '云端仍为 B，本地 A 尚未保存').toBe(true);
      expect(reads.some(read => read.path === route && read.revision === 2) ||
        writes.some(write => write.path === route && write.value === 'A')).toBe(true);
    } else {
      expect(remote).toStrictEqual({ revision: 3, value: 'A' });
    }
    for (const write of writes.filter(item => item.value === 'A')) expect(write.id).not.toBe(writes[0]?.id);
  } finally {
    unmount();
  }
});

it('P07 U15 未改笔时，同一份冻结引用交给本地、云端和交卷方', async () => {
  const slot = draftSlot('ink', first);
  const { result, unmount, cloud, freezes, invalid } = renderDrafts();
  try {
    const outcome = await act(async () => {
      result.current.register(slot);
      return result.current.flushDrafts({ freezeDirtyInk: true });
    });
    expect(invalid).toStrictEqual([]);
    expect(freezes).toStrictEqual([{ runId: run, stroke: 'first' }]);
    expect(slot.apply).toHaveBeenCalledExactlyOnceWith(frozen(firstRef));
    expect(outcome).toStrictEqual({ conflicted: false, unsettled: false, frozenRefs: { [slot.key]: firstRef } });
    expect(cloud.get(path(run, slot))?.value).toBe(frozen(firstRef));
  } finally {
    unmount();
  }
});

it('P07 U15 冻结回执在下一笔之后到达，不得覆盖或提交旧笔迹', async () => {
  const slot = draftSlot('ink', first);
  const gate = Promise.withResolvers<void>();
  const { result, unmount, cloud, writes, freezes, invalid } = renderDrafts({ holdFreeze: gate.promise });
  try {
    const { pending } = await act(async () => {
      result.current.register(slot);
      return { pending: result.current.flushDrafts({ freezeDirtyInk: true }) };
    });
    await waitFor(() => expect(freezes).toStrictEqual([{ runId: run, stroke: 'first' }]));
    await act(async () => result.current.queue(slot, second));
    expect(result.current.valueAt(slot.key)).toBe(second);
    const outcome = await act(async () => {
      gate.resolve();
      return pending;
    });
    expect(invalid).toStrictEqual([]);
    const stale = (value: unknown) => parseFrozenKernelInkDraft(value)?.artifactId === firstRef.artifactId;
    expect({
      applied: vi.mocked(slot.apply).mock.calls.some(([value]) => stale(value)),
      sent: writes.some(write => stale(write.value)),
      stored: stale(cloud.get(path(run, slot))?.value),
      returned: outcome.frozenRefs[slot.key]?.artifactId === firstRef.artifactId,
    }).toStrictEqual({ applied: false, sent: false, stored: false, returned: false });
    expect([second, frozen(secondRef)]).toContain(result.current.valueAt(slot.key));
    if (!outcome.unsettled && !outcome.conflicted) {
      expect(outcome.frozenRefs[slot.key]).toStrictEqual(secondRef);
      expect(cloud.get(path(run, slot))?.value).toBe(frozen(secondRef));
    }
  } finally {
    gate.resolve();
    unmount();
  }
});

it.each(['首屏登记', '稍后登记'])('P07 U15 换场次%s后释放旧 PUT，旧任务不能带走新场次的手写草稿', async when => {
  const scalar = draftSlot('scalar', '旧场次');
  const inkSlot = draftSlot('ink', second);
  const gate = Promise.withResolvers<void>();
  const { result, rerender, unmount, cloud, writes, reads, freezes, invalid } = renderDrafts({ holdPut: gate.promise });
  try {
    const { pending } = await act(async () => {
      result.current.register(scalar);
      return { pending: result.current.flushDrafts({ freezeDirtyInk: true }) };
    });
    await waitFor(() => expect(cloud.get(path(run, scalar))).toStrictEqual({ revision: 1, value: '旧场次' }));
    if (when === '首屏登记') act(() => rerender(newRun));
    else await act(async () => rerender(newRun));
    act(() => { result.current.register(inkSlot); });
    expect(result.current.valueAt(inkSlot.key)).toBe(second);
    const old = await act(async () => {
      gate.resolve();
      return pending;
    });
    expect(invalid).toStrictEqual([]);
    const oldInk = path(run, inkSlot);
    expect({
      reads: reads.filter(item => item.path === oldInk),
      writes: writes.filter(item => item.path === oldInk),
      freezes: freezes.filter(item => item.runId === run),
      receipt: old.frozenRefs[inkSlot.key]?.artifactId,
      stored: cloud.has(oldInk),
    }).toStrictEqual({ reads: [], writes: [], freezes: [], receipt: undefined, stored: false });
    const next = await act(async () => result.current.flushDrafts({ freezeDirtyInk: true }));
    expect(next.frozenRefs[inkSlot.key]).toStrictEqual(secondRef);
    expect(cloud.get(path(newRun, inkSlot))?.value).toBe(frozen(secondRef));
    expect(freezes).toStrictEqual([{ runId: newRun, stroke: 'second' }]);
  } finally {
    gate.resolve();
    unmount();
  }
});

it.each([
  { title: '只有甲保存，重发后仍为 A/1', concurrent: false, outage: false },
  { title: '乙已改写为 B/2，甲须保留 A 并提示冲突', concurrent: true, outage: false },
  { title: '读取 B/2 暂时失败，甲须保持未决且恢复后能识别冲突', concurrent: true, outage: true },
])('P07 U15 重发历史收据，$title', async ({ concurrent, outage }) => {
  const slot = draftSlot('scalar');
  const a = { revision: 1, value: 'A' };
  const b = { revision: 2, value: 'B' };
  const writes: unknown[] = [];
  const replays: KernelAnswerDraft[] = [];
  const reads: (KernelAnswerDraft | '断网')[] = [];
  const invalid: string[] = [];
  const receipts = new Map<string, KernelAnswerDraft>();
  let cloud: KernelAnswerDraft = { revision: 0, value: null };
  let offline = false;

  function device(name: '甲' | '乙') {
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url) !== path(run, slot)) invalid.push(String(url));
      if (init?.method === 'GET') {
        if (name === '甲') reads.push(offline ? '断网' : cloud);
        if (offline) throw new TypeError('当前版本暂时无法读取');
        return Response.json({ ok: true, data: cloud });
      }
      const raw: unknown = JSON.parse(String(init?.body));
      if (name === '甲') writes.push(raw);
      const request = writeKernelAnswerDraftSchema.parse(raw);
      const id = request.clientMutationId;
      if (init?.method !== 'PUT' || !id) {
        invalid.push('保存草稿的请求无效');
        return Response.json({ ok: false }, { status: 400 });
      }
      const prior = receipts.get(id);
      if (prior) {
        if (name === '甲') replays.push(prior);
        return Response.json({ ok: true, data: prior });
      }
      if (request.expectedRevision !== cloud.revision) return Response.json({ ok: false, data: cloud }, { status: 409 });
      cloud = { revision: cloud.revision + 1, value: request.value };
      receipts.set(id, cloud);
      if (name === '甲' && writes.length === 1) throw new TypeError('甲的首份保存回执丢失');
      return Response.json({ ok: true, data: cloud });
    };
    return new OwnClassKernelClient({ baseUrl: '', fetchImpl });
  }

  const client = device('甲');
  const { result, unmount } = renderHook(() => useAnswerDrafts(client, run));
  try {
    const lost = await act(async () => {
      await result.current.process(result.current.register(slot));
      result.current.queue(slot, 'A');
      return result.current.flush();
    });
    expect(lost).toStrictEqual({ conflicted: false, unsettled: true });
    expect(reads).toStrictEqual([{ revision: 0, value: null }]);
    expect(writes).toHaveLength(1);
    expect(cloud).toStrictEqual(a);
    if (concurrent) {
      const saved = await device('乙').saveAnswerDraft(run, nodeId, slot.slotId, {
        expectedRevision: 1, value: 'B', clientMutationId: 'device_b_save',
      });
      expect(saved).toStrictEqual({ status: 'saved', draft: b });
      expect(cloud).toStrictEqual(b);
    }

    offline = outage;
    const retry = await act(async () => result.current.flush());
    const { clientMutationId } = writeKernelAnswerDraftSchema.parse(writes[0]);
    expect(clientMutationId).toBeDefined();
    const original = { expectedRevision: 0, value: 'A', clientMutationId };
    expect(writes).toStrictEqual([original, original]);
    expect(replays).toStrictEqual([a]);
    expect(result.current.valueAt(slot.key)).toBe('A');
    expect(cloud).toStrictEqual(concurrent ? b : a);
    const lastRead = reads.at(-1);
    offline = false;
    const final = outage ? await act(async () => result.current.flush()) : retry;
    expect(invalid).toStrictEqual([]);
    for (const write of writes) expect(write).toStrictEqual(original);
    expect(slot.apply).not.toHaveBeenCalledWith('B');
    expect({
      final, local: result.current.valueAt(slot.key), conflict: result.current.rows[0]?.conflict, cloud,
      ...(outage ? { retry, lastRead } : {}),
    }).toStrictEqual({
      final: { conflicted: concurrent, unsettled: concurrent }, local: 'A', conflict: concurrent ? b : undefined,
      cloud: concurrent ? b : a,
      ...(outage ? { retry: { conflicted: false, unsettled: true }, lastRead: '断网' } : {}),
    });
    if (concurrent) expect(reads.at(-1)).toStrictEqual(b);
  } finally {
    unmount();
  }
});
