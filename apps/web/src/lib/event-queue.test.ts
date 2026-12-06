// @vitest-environment jsdom
import type { LearningEvent } from "@tutor/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHttpRuntime } from "@/portals/clients/http-runtime";
import { createTelemetryClient } from "@/portals/clients/telemetry-client";
import { createSubjectScope } from "@/portals/subject-scope";
import { ApiError } from "./api-response";
import {
  EVENT_BATCH_BYTES_MAX,
  type EventQueueApi,
  type EventStoreBackend,
  installEventStore,
} from "./event-queue-core";

const { createEventQueue } = createTelemetryClient(
  createHttpRuntime(
    createSubjectScope({ type: "student", id: "legacy" }, (...args) => globalThis.fetch(...args)),
  ),
);

function ev(type: string, extra: Record<string, unknown> = {}): LearningEvent {
  return { type, clientTs: 1_769_000_000_000, ...extra } as LearningEvent;
}

const focusEv = (headingIndex: number, lectureId = "lec-1") =>
  ev("lecture_section_focus", { lectureId, headingIndex });
const jumpEv = (headingIndex: number, lectureId = "lec-1") =>
  ev("lecture_toc_jump", { lectureId, headingIndex });

function callEvents(calls: ReadonlyArray<readonly unknown[]>): LearningEvent[] {
  return calls.flatMap((call) => call[0] as LearningEvent[]);
}

function callTypes(calls: ReadonlyArray<readonly unknown[]>): string[] {
  return callEvents(calls).map((e) => e.type);
}

type MemoryStore = EventStoreBackend & {
  dumpAll(): LearningEvent[];
  setRaw(key: string, value: unknown): void;
  keyCount(): number;
};

function memoryStore(): MemoryStore {
  const map = new Map<string, unknown>();
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value);
    },
    del: async (key) => {
      map.delete(key);
    },
    keys: async (prefix) => Array.from(map.keys()).filter((key) => key.startsWith(prefix)),
    dumpAll: () =>
      Array.from(map.values()).flatMap((val) => (val as { events?: LearningEvent[] }).events ?? []),
    setRaw: (key, value) => {
      map.set(key, value);
    },
    keyCount: () => map.size,
  };
}

function seedStoredBatch(
  store: MemoryStore,
  key: string,
  events: LearningEvent[],
  viewId?: string,
): void {
  store.setRaw(key, { events, ...(viewId !== undefined ? { viewId } : {}) });
}

function mockNavigator(onLine: boolean): void {
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => onLine });
}

function setVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}

const created: EventQueueApi[] = [];

function makeQueue(overrides: Partial<Parameters<typeof createEventQueue>[0]> = {}): EventQueueApi {
  const q = createEventQueue({ scope: { kind: "lecture", lectureId: "lec-1" }, ...overrides });
  created.push(q);
  return q;
}

const makeLectureQueue = makeQueue;

beforeEach(() => {
  vi.useFakeTimers();
  installEventStore(memoryStore());
  mockNavigator(true);
  setVisibility("visible");
});

afterEach(() => {
  for (const q of created.splice(0)) q.dispose();
  vi.useRealTimers();
});

it("讲义只补发同一账号同一讲义，beacon 入队后仍须收到服务端回执", async () => {
  const persisted = memoryStore();
  installEventStore(persisted);
  const owner = { origin: "https://tutor.example", studentId: "student-a" };
  const beacon = vi.fn(() => true);
  const send = vi.fn(async () => undefined);
  const a = makeLectureQueue({ owner, beacon, send });
  setVisibility("hidden");
  await a.flush();
  expect(beacon).toHaveBeenCalled();
  expect(persisted.keyCount()).toBeGreaterThan(0);

  setVisibility("visible");
  await makeLectureQueue({ owner: { ...owner, studentId: "student-b" }, send }).flush();
  expect(persisted.keyCount()).toBeGreaterThan(0);
  await makeLectureQueue({ owner, scope: { kind: "lecture", lectureId: "lec-2" }, send }).flush();
  expect(persisted.keyCount()).toBeGreaterThan(0);
  await a.flush();
  expect(persisted.keyCount()).toBe(0);
});

it("正式回执缺失或只确认部分事件时保留原批次与标识，全部确认后才清理", async () => {
  const persisted = memoryStore();
  installEventStore(persisted);
  const posted: string[][] = [];
  const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (String(_url).endsWith("/devices/register")) return Response.json({ ok: true, data: {} });
    const body = JSON.parse(String(init?.body)) as { delivery: { eventIds: string[] } };
    const ids = body.delivery.eventIds;
    posted.push(ids);
    const acknowledgedIds = posted.length === 2 ? ids.slice(0, 1) : ids;
    return Response.json({
      ok: true,
      data: { accepted: ids.length, ...(posted.length !== 1 && { acknowledgedIds }) },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  try {
    const queue = makeQueue({
      owner: { origin: "https://tutor.example", studentId: "f8300f08-2b02-4e26-9025-934cf83aed9e" },
    });
    queue.track(focusEv(0));
    await queue.flush();
    expect(persisted.keyCount()).toBe(1);
    await queue.flush();
    expect(persisted.keyCount()).toBe(1);
    await queue.flush();
    expect(persisted.keyCount()).toBe(0);
    expect(posted).toEqual([posted[0], posted[0], posted[0]]);
    expect(posted[0]).toHaveLength(2);
    const deliveries = fetchMock.mock.calls.filter(([url]) => String(url).includes("/events/deliver"));
    expect(deliveries).toHaveLength(3);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("上一轮发送在途时又有事件入队：这次 flush 等到新事件也送出才返回", async () => {
  installEventStore(memoryStore());
  const posted: string[][] = [];
  let releaseFirst: () => void = () => undefined;
  const firstHeld = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (String(_url).endsWith("/devices/register")) return Response.json({ ok: true, data: {} });
    const body = JSON.parse(String(init?.body)) as {
      events: Array<{ type: string }>;
      delivery: { eventIds: string[] };
    };
    posted.push(body.events.map((event) => event.type));
    if (posted.length === 1) await firstHeld;
    const ids = body.delivery.eventIds;
    return Response.json({ ok: true, data: { accepted: ids.length, acknowledgedIds: ids } });
  });
  vi.stubGlobal("fetch", fetchMock);
  try {
    const queue = makeQueue({
      owner: { origin: "https://tutor.example", studentId: "f8300f08-2b02-4e26-9025-934cf83aed9e" },
    });
    queue.track(focusEv(1));
    const timed = queue.flush();
    await vi.waitFor(() => expect(posted).toHaveLength(1));

    queue.track(jumpEv(2));
    let settled = false;
    const nextFlush = queue.flush().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(posted).toEqual([["lecture_visible", "lecture_section_focus"]]);

    releaseFirst();
    await nextFlush;
    expect(posted).toEqual([["lecture_visible", "lecture_section_focus"], ["lecture_toc_jump"]]);
    await timed;
  } finally {
    vi.unstubAllGlobals();
  }
});

it("无 owner 降级队列在 flush 在途等待响应期间调用 dispose() 仍会重排补发尾部事件与 lecture_hidden", async () => {
  const persisted = memoryStore();
  installEventStore(persisted);
  const gate: { release: (() => void) | null } = { release: null };
  const sentBatches: string[][] = [];
  const q = makeQueue({
    beacon: null,
    send: async (events) => {
      sentBatches.push(events.map((e) => e.type));
      if (sentBatches.length === 1) {
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
      }
    },
  });

  const inflight = q.flush();
  await vi.waitFor(() => expect(gate.release).not.toBeNull());
  q.track(jumpEv(2));
  q.dispose();
  gate.release?.();
  await inflight;

  const allSentTypes = sentBatches.flat();
  expect(allSentTypes).toEqual(
    expect.arrayContaining(["lecture_visible", "lecture_toc_jump", "lecture_hidden"]),
  );
  expect(persisted.keyCount()).toBe(0);
});

describe("定时批量", () => {
  it("5 秒触发一轮批量 POST；不足 5 秒不发包", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeQueue({ send });
    q.track(focusEv(0));
    q.track(jumpEv(1));
    await vi.advanceTimersByTimeAsync(4999);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(callTypes(send.mock.calls)).toEqual([
      "lecture_visible",
      "lecture_section_focus",
      "lecture_toc_jump",
    ]);
  });

  it("攒够 200 条立即触发；超过 200 按 200 切批", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeQueue({ send });
    for (let i = 0; i < 205; i++) q.track(focusEv(i % 8));
    await vi.runOnlyPendingTimersAsync();
    const sizes = send.mock.calls.map((call) => (call[0] as LearningEvent[]).length);
    expect(sizes[0]).toBe(200);
    expect(sizes.reduce((sum, n) => sum + n, 0)).toBeGreaterThanOrEqual(206);
    for (const size of sizes) expect(size).toBeLessThanOrEqual(200);
  });
});

describe("可见性与 sendBeacon 兜底（lecture_visible / lecture_hidden 配对）", () => {
  it("visibilitychange → hidden：注入 lecture_hidden 并改走 sendBeacon，恢复可见走 fetch", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const beacon = vi.fn((_events: readonly LearningEvent[]) => true);
    const q = makeQueue({ send, beacon });
    q.track(focusEv(0));
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.runOnlyPendingTimersAsync();
    expect(beacon).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(callTypes(beacon.mock.calls)).toEqual([
      "lecture_visible",
      "lecture_section_focus",
      "lecture_hidden",
    ]);

    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(callTypes(send.mock.calls)).toEqual(["lecture_visible"]);
  });

  it("beacon 返回 false（浏览器队列满）→ 事件写入 IndexedDB", async () => {
    const store = memoryStore();
    installEventStore(store);
    const beacon = vi.fn(() => false);
    const q = makeQueue({ beacon });
    q.track(focusEv(0));
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.runOnlyPendingTimersAsync();
    expect(store.dumpAll().map((e) => e.type)).toEqual([
      "lecture_visible",
      "lecture_section_focus",
      "lecture_hidden",
    ]);
  });

  it("创建即可见注入 lecture_visible，隐藏/恢复成对共享同一 viewId 且不注入 page_hidden/page_visible", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeLectureQueue({ send });
    q.track(ev("lecture_expand", { lectureId: "lec-1", directive: "solution", index: 1 }));
    await vi.advanceTimersByTimeAsync(5000);
    const first = (send.mock.calls[0]?.[0] as LearningEvent[] | undefined)?.[0] as
      | { type: string; lectureId: string; viewId: string }
      | undefined;
    expect(first).toMatchObject({ type: "lecture_visible", lectureId: "lec-1" });
    expect(typeof first?.viewId).toBe("string");

    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5000);
    const allEvents = callEvents(send.mock.calls);
    const types = allEvents.map((e) => e.type);
    expect(types).toEqual([
      "lecture_visible",
      "lecture_expand",
      "lecture_hidden",
      "lecture_visible",
    ]);
    expect(types).not.toContain("page_hidden");
    expect(types).not.toContain("page_visible");
    const visEvents = allEvents.filter(
      (e) => e.type === "lecture_visible" || e.type === "lecture_hidden",
    );
    expect(new Set(visEvents.map((e) => (e as { viewId: string }).viewId)).size).toBe(1);
  });

  it("pagehide 双兜底：visibilitychange→hidden 与 pagehide 各注入一条 lecture_hidden（允许双发）", async () => {
    const beacon = vi.fn((_events: readonly LearningEvent[]) => true);
    makeLectureQueue({ beacon });
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide", { bubbles: false }));
    await vi.runOnlyPendingTimersAsync();
    expect(callTypes(beacon.mock.calls).filter((t) => t === "lecture_hidden")).toHaveLength(2);
  });

  it("每次页面加载（队列实例）的 viewId 不同（双标签页不串会话）", async () => {
    const send1 = vi.fn().mockResolvedValue(undefined);
    const send2 = vi.fn().mockResolvedValue(undefined);
    makeLectureQueue({ send: send1 }).dispose();
    makeLectureQueue({ send: send2 }).dispose();
    await vi.runOnlyPendingTimersAsync();
    const viewIdOf = (calls: ReadonlyArray<readonly unknown[]>) =>
      (callEvents(calls).find((e) => e.type === "lecture_visible") as { viewId: string })?.viewId;
    expect(viewIdOf(send1.mock.calls)).not.toBe(viewIdOf(send2.mock.calls));
  });
});

describe("离线存 IndexedDB / 恢复补发", () => {
  it("断网时 track + 定时器进 IndexedDB 不发包，恢复 online 连同积压补发并翻转 net 事件", async () => {
    const store = memoryStore();
    installEventStore(store);
    mockNavigator(false);
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeQueue({ send });
    q.track(focusEv(0));
    q.track(jumpEv(1));
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).not.toHaveBeenCalled();
    expect(store.dumpAll().map((e) => e.type)).toEqual([
      "net_offline",
      "lecture_visible",
      "lecture_section_focus",
      "lecture_toc_jump",
    ]);

    mockNavigator(true);
    window.dispatchEvent(new Event("online"));
    q.track(focusEv(2));
    await vi.runOnlyPendingTimersAsync();
    expect(send).toHaveBeenCalledTimes(1);
    expect(callTypes(send.mock.calls)).toEqual([
      "net_offline",
      "lecture_visible",
      "lecture_section_focus",
      "lecture_toc_jump",
      "net_online",
      "lecture_section_focus",
    ]);
    expect(store.dumpAll()).toEqual([]);
  });

  it("window offline 事件 → 注入 net_offline 并立即落仓", async () => {
    const store = memoryStore();
    installEventStore(store);
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeQueue({ send });
    q.track(jumpEv(0));
    mockNavigator(false);
    window.dispatchEvent(new Event("offline"));
    await vi.runOnlyPendingTimersAsync();
    expect(send).not.toHaveBeenCalled();
    expect(store.dumpAll().map((e) => e.type)).toEqual([
      "lecture_visible",
      "lecture_toc_jump",
      "net_offline",
    ]);
  });

  it("发送抛错（服务端 5xx 等）→ 批次写回 IndexedDB 等下一轮", async () => {
    const store = memoryStore();
    installEventStore(store);
    const send = vi.fn().mockRejectedValue(new Error("服务器异常"));
    const q = makeQueue({ send });
    q.track(jumpEv(0));
    await vi.advanceTimersByTimeAsync(5000);
    expect(store.dumpAll().map((e) => e.type)).toEqual(["lecture_visible", "lecture_toc_jump"]);
    send.mockResolvedValueOnce(undefined);
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(store.dumpAll()).toEqual([]);
    expect(store.keyCount()).toBe(0);
  });
});

describe("dispose", () => {
  it("清掉定时器并补发 lecture_hidden 完成最后一轮发送；此后不再发包", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeLectureQueue({ send });
    q.track(jumpEv(0));
    q.dispose();
    await vi.runOnlyPendingTimersAsync();
    expect(send).toHaveBeenCalledTimes(1);
    expect(callTypes(send.mock.calls)).toEqual([
      "lecture_visible",
      "lecture_toc_jump",
      "lecture_hidden",
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("dispose 移除全部监听：此后派发活动/网络/可见性事件不再产生新事件", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    makeQueue({ send }).dispose();
    await vi.runOnlyPendingTimersAsync();
    const callsAfterDispose = send.mock.calls.length;
    window.dispatchEvent(new MouseEvent("pointerdown"));
    window.dispatchEvent(new KeyboardEvent("keydown"));
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("pagehide", { bubbles: false }));
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.runOnlyPendingTimersAsync();
    expect(send.mock.calls.length).toBe(callsAfterDispose);
  });
});

describe("访问权终态（D7）：403/404 丢弃批次并停止重试", () => {
  it.each([
    [403, "unscoped"],
    [404, "unscoped"],
    [403, "scoped"],
    [404, "scoped"],
  ] as const)(
    "收到 %i（%s）→ 清空当前讲义离线仓、isDenied=true，后续 track/定时/flush 全 no-op",
    async (status, mode) => {
      const store = memoryStore();
      installEventStore(store);
      let deliverCalls = 0;
      const lectureId = mode === "scoped" ? "lec-revoked" : "lec-1";

      let q: EventQueueApi;
      if (mode === "unscoped") {
        q = makeQueue({
          send: vi.fn(async () => {
            deliverCalls += 1;
            throw new ApiError(
              status === 403 ? "COURSE_ACCESS_DENIED" : "NOT_FOUND",
              "无法访问该课程",
              status,
            );
          }),
        });
      } else {
        const owner = { origin: "https://tutor.example", studentId: "student-denied" };
        const scope = createSubjectScope({ type: "student", id: owner.studentId }, async (url) => {
          if (String(url).endsWith("/devices/register")) {
            return Response.json({ ok: true, data: {} });
          }
          deliverCalls += 1;
          return new Response(
            JSON.stringify({
              ok: false,
              error: status === 403 ? "FORBIDDEN" : "NOT_FOUND",
              message: "课程访问权限已撤回",
            }),
            { status, headers: { "content-type": "application/json" } },
          );
        });
        q = createTelemetryClient(createHttpRuntime(scope)).createEventQueue({
          scope: { kind: "lecture", lectureId },
          owner,
          beacon: () => true,
        });
        created.push(q);
      }

      q.track(focusEv(0, lectureId));
      await q.flush();
      expect(deliverCalls).toBe(1);
      expect(q.isDenied()).toBe(true);
      expect(store.keyCount()).toBe(0);

      q.track(jumpEv(1, lectureId));
      await vi.advanceTimersByTimeAsync(10_000);
      await q.flush();
      expect(deliverCalls).toBe(1);
      expect(store.keyCount()).toBe(0);
    },
  );
});

describe("T4.0a 持久键实例隔离与按来源会话分组（§5.0-A1 / #100-01）", () => {
  it("两实例（双标签页）离线互不覆盖；后实例 flush 合并前缀下全部键发送并逐键删除", async () => {
    const store = memoryStore();
    installEventStore(store);
    mockNavigator(false);
    makeQueue({ scope: { kind: "lecture", lectureId: "lec-A" }, send: vi.fn() }).track(
      ev("lecture_expand", { lectureId: "lec-A", directive: "fold", index: 1 }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(store.dumpAll().length).toBeGreaterThan(0);

    makeQueue({ scope: { kind: "lecture", lectureId: "lec-B" }, send: vi.fn() }).track(
      focusEv(0, "lec-B"),
    );
    await vi.advanceTimersByTimeAsync(5000);
    const backlogTypes = store.dumpAll().map((e) => e.type);
    expect(backlogTypes.filter((t) => t === "lecture_visible")).toHaveLength(2);
    expect(backlogTypes).toEqual(expect.arrayContaining(["lecture_expand", "lecture_section_focus"]));
    const backlog = store.dumpAll().length;

    mockNavigator(true);
    const send = vi.fn().mockResolvedValue(undefined);
    await makeLectureQueue({ send }).flush();
    const merged = callEvents(send.mock.calls);
    expect(merged.length).toBe(backlog + 1);
    expect(merged.map((e) => e.type)).toEqual(
      expect.arrayContaining(["lecture_expand", "lecture_section_focus"]),
    );
    expect(store.dumpAll()).toEqual([]);
  });

  it.each([
    ["在线 fetch 补发历史会话批次", "fetch", "events:lecture:prev", "view-prev", "view-prev"],
    [
      "在线 fetch 收编无后缀旧键 events:lecture（viewId=null）且不误扫其他域",
      "fetch",
      "events:lecture",
      undefined,
      null,
    ],
    ["页面隐藏走 sendBeacon 补发历史会话批次", "beacon", "events:lecture:prev", "view-prev", "view-prev"],
  ] as const)(
    "审查 #100-01 按来源 viewId 分组投递：%s",
    async (_label, channel, seedKey, seedViewId, expectedSeedViewId) => {
      const store = memoryStore();
      installEventStore(store);
      const unrelated = ev("submit");
      seedStoredBatch(store, seedKey, [jumpEv(1)], seedViewId);
      seedStoredBatch(store, "events:attempt:other-attempt:xyz", [unrelated]);

      const send = vi.fn(async (_events: readonly LearningEvent[], _viewId: string | null) => {});
      const beacon = vi.fn((_events: readonly LearningEvent[], _viewId: string | null) => true);
      const q = makeQueue({ send, beacon });
      q.track(focusEv(2));
      if (channel === "beacon") setVisibility("hidden");
      await q.flush();

      const rawCalls = channel === "beacon" ? beacon.mock.calls : send.mock.calls;
      if (channel === "beacon") expect(send).not.toHaveBeenCalled();

      const byViewId = new Map<string | null, string[]>();
      for (const [events, viewId] of rawCalls) {
        byViewId.set(viewId, [...(byViewId.get(viewId) ?? []), ...events.map((e) => e.type)]);
      }
      expect(byViewId.get(expectedSeedViewId)).toEqual(["lecture_toc_jump"]);
      const ownEntry = [...byViewId.entries()].find(([v]) => v !== expectedSeedViewId);
      expect(typeof ownEntry?.[0]).toBe("string");
      expect(ownEntry?.[1]).toContain("lecture_section_focus");
      expect(ownEntry?.[1]).not.toContain("lecture_toc_jump");
      expect(rawCalls.flatMap(([events]) => events)).not.toContainEqual(unrelated);
      expect(store.keyCount()).toBe(1);
    },
  );

  it.each([
    "offline-preserve",
    "5xx-writeback-own-key",
    "5xx-plus-quota-no-memory-leak",
  ] as const)("审查 #100-01 跨会话隔离与失败恢复：%s", async (scenario) => {
    const store = memoryStore();
    installEventStore(store);
    seedStoredBatch(store, "events:lecture:prev", [jumpEv(1)], "view-prev");

    if (scenario === "offline-preserve") {
      mockNavigator(false);
      const q = makeQueue({ send: vi.fn() });
      q.track(focusEv(2));
      await q.flush();
      expect(store.keyCount()).toBe(2);
      const prev = (await store.get("events:lecture:prev")) as {
        events: LearningEvent[];
        viewId?: string;
      };
      expect(prev.viewId).toBe("view-prev");
      expect(prev.events.map((e) => e.type)).toEqual(["lecture_toc_jump"]);
      return;
    }

    let failPrev = true;
    const send = vi.fn(async (_events: readonly LearningEvent[], viewId: string | null) => {
      if (viewId === "view-prev" && failPrev) throw new Error("5xx");
    });
    const originalSet = store.set;
    if (scenario === "5xx-plus-quota-no-memory-leak") {
      store.set = async () => {
        throw new Error("quota");
      };
    }

    const q = makeQueue({ send });
    q.track(focusEv(2));
    await q.flush();

    expect(store.keyCount()).toBe(1);
    const retained = (await store.get("events:lecture:prev")) as {
      events: LearningEvent[];
      viewId?: string;
    };
    expect(retained.viewId).toBe("view-prev");
    expect(retained.events.map((e) => e.type)).toEqual(["lecture_toc_jump"]);

    if (scenario === "5xx-plus-quota-no-memory-leak") {
      failPrev = false;
      store.set = originalSet;
      send.mockClear();
      await q.flush();
      expect(send.mock.calls.filter(([, viewId]) => viewId === "view-prev")).toHaveLength(1);
      expect(
        send.mock.calls.some(
          ([events, viewId]) =>
            viewId !== "view-prev" && events.some((e) => e.type === "lecture_toc_jump"),
        ),
      ).toBe(false);
      expect(store.dumpAll()).toEqual([]);
    }
  });
});

describe("T4.0a 批次按条数与字节双限切（sendBeacon 64KiB 上限）", () => {
  it.each([
    { over: 0, batches: 1, hasTextEncoder: true },
    { over: 1, batches: 2, hasTextEncoder: true },
    { over: 1, batches: 2, hasTextEncoder: false },
  ])(
    "整批 JSON 超出 $over 字节时发送 $batches 批（TextEncoder=$hasTextEncoder）",
    async ({ over, batches, hasTextEncoder }) => {
      const encoder = new TextEncoder();
      const bytesOf = (events: readonly LearningEvent[]) =>
        encoder.encode(JSON.stringify({ events })).length;
      const first = focusEv(0, "题");
      const padding = EVENT_BATCH_BYTES_MAX + over - bytesOf([first, focusEv(0, "")]);
      const second = focusEv(0, "题".repeat(Math.floor(padding / 3)) + "x".repeat(padding % 3));
      const send = vi.fn(async (_events: readonly LearningEvent[]) => {});
      const queue = makeQueue({ send });
      await queue.flush();
      send.mockClear();

      queue.track(first);
      queue.track(second);
      if (!hasTextEncoder) vi.stubGlobal("TextEncoder", undefined);
      try {
        await queue.flush();
      } finally {
        if (!hasTextEncoder) vi.unstubAllGlobals();
      }

      expect(send).toHaveBeenCalledTimes(batches);
      for (const [events] of send.mock.calls) {
        expect(bytesOf(events)).toBeLessThanOrEqual(EVENT_BATCH_BYTES_MAX);
      }
      expect(send.mock.calls.flatMap(([events]) => events)).toEqual([first, second]);
    },
  );

  it("单条事件超过字节上限时独占一批，不发送空批", async () => {
    const event = focusEv(0, "题".repeat(12_000));
    const send = vi.fn().mockResolvedValue(undefined);
    const queue = makeQueue({ send });
    await queue.flush();
    send.mockClear();

    queue.track(event);
    await queue.flush();
    expect(send.mock.calls.map((call) => call[0])).toEqual([[event]]);
  });

  it("超 32KiB 的事件分多批 beacon，每批字节数不超限", async () => {
    const beacon = vi.fn((_events: readonly LearningEvent[]) => true);
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeQueue({ send, beacon });
    await q.flush();
    q.track(jumpEv(0));
    q.track(focusEv(1, "题".repeat(8000)));
    q.track(focusEv(1, "题".repeat(8000)));
    q.track(jumpEv(2));
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.runOnlyPendingTimersAsync();
    expect(beacon.mock.calls.length).toBe(2);
    for (const call of beacon.mock.calls) {
      const bytes = new TextEncoder().encode(JSON.stringify({ events: call[0] })).length;
      expect(bytes).toBeLessThanOrEqual(EVENT_BATCH_BYTES_MAX);
    }
    expect(callTypes(beacon.mock.calls)).toEqual([
      "lecture_toc_jump",
      "lecture_section_focus",
      "lecture_section_focus",
      "lecture_toc_jump",
      "lecture_hidden",
    ]);
  });
});

describe("T4.0a idle_start / idle_end 注入与旁路订阅（lecture 300s 阈值）", () => {
  it("200 秒不发、301 秒发 idle_start，pointerdown 发 idle_end，旁路 onEvent 同步收到显式与空闲事件", async () => {
    const seen: LearningEvent[] = [];
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeLectureQueue({ send, onEvent: (event) => seen.push(event) });
    q.track(focusEv(0));
    await vi.advanceTimersByTimeAsync(200_000);
    expect(callTypes(send.mock.calls)).not.toContain("idle_start");

    await vi.advanceTimersByTimeAsync(105_000);
    expect(callTypes(send.mock.calls)).toContain("idle_start");

    window.dispatchEvent(new MouseEvent("pointerdown"));
    await vi.advanceTimersByTimeAsync(5000);
    const types = callTypes(send.mock.calls);
    expect(types.filter((t) => t === "idle_start")).toHaveLength(1);
    expect(types).toContain("idle_end");
    expect(
      seen
        .filter((e) => ["lecture_section_focus", "idle_start", "idle_end"].includes(e.type))
        .map((e) => e.type),
    ).toEqual(["lecture_section_focus", "idle_start", "idle_end"]);
  });

  it("活动源：keydown/scroll 记活动；pointermove 低于位移阈值不记、超过记", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    makeQueue({ send });
    await vi.advanceTimersByTimeAsync(250_000);
    window.dispatchEvent(new KeyboardEvent("keydown"));
    await vi.advanceTimersByTimeAsync(250_000);
    expect(callTypes(send.mock.calls)).not.toContain("idle_start");

    await vi.advanceTimersByTimeAsync(60_000);
    document.body.dispatchEvent(new Event("scroll"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(callTypes(send.mock.calls)).toEqual(
      expect.arrayContaining(["idle_start", "idle_end"]),
    );

    await vi.advanceTimersByTimeAsync(305_000);
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 100, clientY: 100 }));
    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 103, clientY: 102 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(callTypes(send.mock.calls).filter((t) => t === "idle_end")).toHaveLength(1);

    window.dispatchEvent(new MouseEvent("pointermove", { clientX: 200, clientY: 100 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(callTypes(send.mock.calls).filter((t) => t === "idle_end")).toHaveLength(2);
  });

  it("visible 恢复补检查：后台挂起错过检查点，恢复可见时补发 idle_start", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    makeQueue({ send });
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(305_000);
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(callTypes(send.mock.calls)).toContain("idle_start");
  });
});
