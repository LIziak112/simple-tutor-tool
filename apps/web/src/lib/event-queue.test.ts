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
    createSubjectScope({ type: "student", id: "legacy" }, (...args) =>
      globalThis.fetch(...args),
    ),
  ),
);

function ev(type: string, extra: Record<string, unknown> = {}): LearningEvent {
  return { type, clientTs: 1_769_000_000_000, ...extra } as LearningEvent;
}

function memoryStore(): EventStoreBackend & {
  dumpAll(): LearningEvent[];
  setRaw(key: string, value: unknown): void;
  keyCount(): number;
} {
  const map = new Map<string, unknown>();
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value);
    },
    del: async (key) => {
      map.delete(key);
    },
    keys: async (prefix) =>
      Array.from(map.keys()).filter((key) => key.startsWith(prefix)),
    dumpAll: () =>
      Array.from(map.values()).flatMap(
        (value) => (value as { events?: LearningEvent[] }).events ?? [],
      ),
    setRaw: (key, value) => {
      map.set(key, value);
    },
    keyCount: () => map.size,
  };
}

function mockNavigator(onLine: boolean) {
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    get: () => onLine,
  });
}

function setVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
}

const created: EventQueueApi[] = [];

function makeQueue(
  overrides: Partial<Parameters<typeof createEventQueue>[0]> = {},
): EventQueueApi {
  const q = createEventQueue({
    scope: { kind: "lecture", lectureId: "lec-1" },
    ...overrides,
  });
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
  const other = makeLectureQueue({
    owner: { ...owner, studentId: "student-b" },
    send,
  });
  await other.flush();
  expect(persisted.keyCount()).toBeGreaterThan(0);
  const otherLecture = makeLectureQueue({
    owner,
    scope: { kind: "lecture", lectureId: "lec-2" },
    send,
  });
  await otherLecture.flush();
  expect(persisted.keyCount()).toBeGreaterThan(0);
  await a.flush();
  expect(persisted.keyCount()).toBe(0);
});

it("正式回执缺失或只确认部分事件时保留原批次与标识，全部确认后才清理", async () => {
  const persisted = memoryStore();
  installEventStore(persisted);
  const posted: string[][] = [];
  const fetchMock = vi.fn(
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (String(_url).endsWith("/devices/register"))
        return Response.json({ ok: true, data: {} });
      const body = JSON.parse(String(init?.body)) as {
        delivery: { eventIds: string[] };
      };
      const ids = body.delivery.eventIds;
      posted.push(ids);
      const acknowledgedIds = posted.length === 2 ? ids.slice(0, 1) : ids;
      return Response.json({
        ok: true,
        data: {
          accepted: ids.length,
          ...(posted.length !== 1 && { acknowledgedIds }),
        },
      });
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  try {
    const queue = makeQueue({
      owner: {
        origin: "https://tutor.example",
        studentId: "f8300f08-2b02-4e26-9025-934cf83aed9e",
      },
    });
    queue.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 0 }),
    );
    await queue.flush();
    expect(persisted.keyCount()).toBe(1);
    await queue.flush();
    expect(persisted.keyCount()).toBe(1);
    await queue.flush();
    expect(persisted.keyCount()).toBe(0);
    expect(posted).toEqual([posted[0], posted[0], posted[0]]);
    expect(posted[0]).toHaveLength(2);
    const deliveries = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes("/events/deliver"),
    );
    expect(deliveries).toHaveLength(3);
    expect(deliveries[0]?.[0]).toContain("/events/deliver");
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
  const fetchMock = vi.fn(
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (String(_url).endsWith("/devices/register"))
        return Response.json({ ok: true, data: {} });
      const body = JSON.parse(String(init?.body)) as {
        events: Array<{ type: string }>;
        delivery: { eventIds: string[] };
      };
      posted.push(body.events.map((event) => event.type));
      if (posted.length === 1) await firstHeld;
      const ids = body.delivery.eventIds;
      return Response.json({
        ok: true,
        data: { accepted: ids.length, acknowledgedIds: ids },
      });
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  try {
    const queue = makeQueue({
      owner: {
        origin: "https://tutor.example",
        studentId: "f8300f08-2b02-4e26-9025-934cf83aed9e",
      },
    });
    queue.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 1 }),
    );
    const timed = queue.flush();
    await vi.waitFor(() => expect(posted).toHaveLength(1));

    queue.track(
      ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 2 }),
    );
    let settled = false;
    const nextFlush = queue.flush().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(posted).toEqual([["lecture_visible", "lecture_section_focus"]]);

    releaseFirst();
    await nextFlush;
    expect(posted).toEqual([
      ["lecture_visible", "lecture_section_focus"],
      ["lecture_toc_jump"],
    ]);
    await timed;
  } finally {
    vi.unstubAllGlobals();
  }
});

afterEach(() => {
  for (const q of created.splice(0)) q.dispose();
  vi.useRealTimers();
});

describe("定时批量", () => {
  it("5 秒触发一轮批量 POST；不足 5 秒不发包", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeQueue({ send });
    q.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 0 }),
    );
    q.track(ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 1 }));
    await vi.advanceTimersByTimeAsync(4999);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(1);
    const batch = send.mock.calls[0]?.[0] as LearningEvent[];
    expect(batch.map((e) => e.type)).toEqual([
      "lecture_visible",
      "lecture_section_focus",
      "lecture_toc_jump",
    ]);
  });

  it("攒够 200 条立即触发；超过 200 按 200 切批", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeQueue({ send });
    for (let i = 0; i < 205; i++) {
      q.track(
        ev("lecture_section_focus", {
          lectureId: "lec-1",
          headingIndex: i % 8,
        }),
      );
    }
    await vi.runOnlyPendingTimersAsync();
    const sizes = send.mock.calls.map(
      (call) => (call[0] as LearningEvent[]).length,
    );
    expect(sizes[0]).toBe(200);
    expect(sizes.reduce((sum, n) => sum + n, 0)).toBeGreaterThanOrEqual(206);
    for (const size of sizes) expect(size).toBeLessThanOrEqual(200);
  });
});

describe("sendBeacon 兜底（页面隐藏）", () => {
  it("visibilitychange → hidden：注入 lecture_hidden 并改走 sendBeacon，恢复可见走 fetch", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const beacon = vi.fn((_events: readonly LearningEvent[]) => true);
    const q = makeQueue({ send, beacon });
    q.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 0 }),
    );
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.runOnlyPendingTimersAsync();
    expect(beacon).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    const batch = beacon.mock.calls[0]?.[0] as LearningEvent[];
    expect(batch.map((e) => e.type)).toEqual([
      "lecture_visible",
      "lecture_section_focus",
      "lecture_hidden",
    ]);
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).toHaveBeenCalledTimes(1);
    const sentBatch = send.mock.calls[0]?.[0] as LearningEvent[] | undefined;
    expect((sentBatch ?? []).map((e) => e.type)).toEqual(["lecture_visible"]);
  });

  it("beacon 返回 false（浏览器队列满）→ 事件写入 IndexedDB", async () => {
    const store = memoryStore();
    installEventStore(store);
    const beacon = vi.fn(() => false);
    const q = makeQueue({ beacon });
    q.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 0 }),
    );
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.runOnlyPendingTimersAsync();
    expect(store.dumpAll().map((e) => e.type)).toEqual([
      "lecture_visible",
      "lecture_section_focus",
      "lecture_hidden",
    ]);
  });

  it("lecture scope 不注入 page_hidden/page_visible", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeLectureQueue({ send });
    q.track(
      ev("lecture_expand", {
        lectureId: "lec-1",
        directive: "solution",
        index: 1,
      }),
    );
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.runOnlyPendingTimersAsync();
    const types = send.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .map((e) => e.type);
    expect(types).not.toContain("page_hidden");
    expect(types).not.toContain("page_visible");
    expect(types).toContain("lecture_expand");
    expect(types).toContain("lecture_hidden");
    expect(types).toContain("lecture_visible");
  });
});

describe("离线存 IndexedDB / 恢复补发", () => {
  it("断网时 track + 定时器 → 事件进 IndexedDB 不发送（含初始 net_offline 补发）", async () => {
    const store = memoryStore();
    installEventStore(store);
    mockNavigator(false);
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeQueue({ send });
    q.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 0 }),
    );
    q.track(ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 1 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).not.toHaveBeenCalled();
    expect(store.dumpAll().map((e) => e.type)).toEqual([
      "net_offline",
      "lecture_visible",
      "lecture_section_focus",
      "lecture_toc_jump",
    ]);
  });

  it("恢复 online：连同 IndexedDB 积压一起补发并清仓，翻转各发一条 net 事件", async () => {
    const store = memoryStore();
    installEventStore(store);
    mockNavigator(false);
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeQueue({ send });
    q.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 1 }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(store.dumpAll().length).toBe(3);

    mockNavigator(true);
    window.dispatchEvent(new Event("online"));
    q.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 2 }),
    );
    await vi.runOnlyPendingTimersAsync();
    expect(send).toHaveBeenCalledTimes(1);
    const batch = send.mock.calls[0]?.[0] as LearningEvent[];
    expect(batch.map((e) => e.type)).toEqual([
      "net_offline",
      "lecture_visible",
      "lecture_section_focus",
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
    q.track(ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 0 }));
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
    q.track(ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 0 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(store.dumpAll().map((e) => e.type)).toEqual([
      "lecture_visible",
      "lecture_toc_jump",
    ]);
    send.mockResolvedValueOnce(undefined);
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(store.dumpAll()).toEqual([]);
    expect(store.keyCount()).toBe(0);
  });
});

describe("dispose", () => {
  it("清掉定时器并尽力最后一轮发送；此后不再发包", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeQueue({ send });
    q.track(ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 0 }));
    q.dispose();
    await vi.runOnlyPendingTimersAsync();
    expect(send).toHaveBeenCalledTimes(1);
    const calls = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send.mock.calls.length).toBe(calls);
  });

  it("dispose 移除全部监听：此后派发活动/网络/可见性事件不再产生新事件", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeQueue({ send });
    q.dispose();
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

describe("访问权终态（D7）：send 收到 403/404 → 丢弃批次并停止", () => {
  it("403 ApiError → 不写离线仓、isDenied=true、后续 track/定时 flush 全 no-op", async () => {
    const store = memoryStore();
    installEventStore(store);
    const send = vi
      .fn()
      .mockRejectedValue(
        new ApiError("COURSE_ACCESS_DENIED", "无法访问该课程", 403),
      );
    const q = makeQueue({ send });
    q.track(ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 0 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(store.dumpAll()).toEqual([]);
    expect(q.isDenied()).toBe(true);

    q.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 2 }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(1);
    await q.flush();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("404 ApiError 同样终态；普通 5xx 仍走离线仓重试路径", async () => {
    const store = memoryStore();
    installEventStore(store);
    const send = vi.fn().mockRejectedValue(new ApiError("NOT_FOUND", "x", 404));
    const q = makeQueue({ send });
    q.track(ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 0 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(q.isDenied()).toBe(true);

    const store2 = memoryStore();
    installEventStore(store2);
    const send2 = vi.fn().mockRejectedValue(new Error("服务器异常"));
    const q2 = makeQueue({ send: send2 });
    q2.track(ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 0 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(q2.isDenied()).toBe(false);
    expect(store2.dumpAll().length).toBe(2);
  });
});

describe("T4.0a 持久键实例隔离（IDB 键冲突修复，§5.0-A1）", () => {
  it("两实例（双标签页）离线互不覆盖；后实例 flush 合并前缀下全部键发送并逐键删除", async () => {
    const store = memoryStore();
    installEventStore(store);
    mockNavigator(false);
    const q1 = createEventQueue({
      scope: { kind: "lecture", lectureId: "lec-A" },
      send: vi.fn(),
    });
    created.push(q1);
    q1.track(
      ev("lecture_expand", { lectureId: "lec-A", directive: "fold", index: 1 }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(store.dumpAll().length).toBeGreaterThan(0);

    const q2 = createEventQueue({
      scope: { kind: "lecture", lectureId: "lec-B" },
      send: vi.fn(),
    });
    created.push(q2);
    q2.track(
      ev("lecture_section_focus", { lectureId: "lec-B", headingIndex: 0 }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    const backlogTypes = store.dumpAll().map((e) => e.type);
    expect(backlogTypes.filter((t) => t === "lecture_visible")).toHaveLength(2);
    expect(backlogTypes).toContain("lecture_expand");
    expect(backlogTypes).toContain("lecture_section_focus");
    const backlog = store.dumpAll().length;

    mockNavigator(true);
    const send = vi.fn().mockResolvedValue(undefined);
    const q3 = makeLectureQueue({ send });
    await q3.flush();
    const merged = send.mock.calls.flatMap(
      (call) => call[0] as LearningEvent[],
    );
    expect(merged.length).toBe(backlog + 1);
    expect(merged.map((e) => e.type)).toContain("lecture_expand");
    expect(merged.map((e) => e.type)).toContain("lecture_section_focus");
    expect(store.dumpAll()).toEqual([]);
  });

  it("审查 #100-01：离线积压按来源会话补发——上次页面的事件随它自己的 viewId 发，不冒用当前 viewId", async () => {
    const store = memoryStore();
    installEventStore(store);
    mockNavigator(false);
    const sendA = vi.fn();
    const qA = makeQueue({ send: sendA });
    qA.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 1 }),
    );
    qA.track(ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 2 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(sendA).not.toHaveBeenCalled();
    expect(store.keyCount()).toBe(1);

    mockNavigator(true);
    const sendB = vi.fn().mockResolvedValue(undefined);
    const qB = makeQueue({ send: sendB });
    qB.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 3 }),
    );
    await qB.flush();
    const byViewId = new Map<string | null, string[]>();
    for (const call of sendB.mock.calls) {
      const [events, viewId] = call as [LearningEvent[], string | null];
      byViewId.set(viewId, [
        ...(byViewId.get(viewId) ?? []),
        ...events.map((e) => e.type),
      ]);
    }
    expect(byViewId.size).toBe(2);
    const groups = [...byViewId.entries()];
    expect(groups.every(([viewId]) => typeof viewId === "string")).toBe(true);
    const backlog = groups.find(([, types]) =>
      types.includes("lecture_toc_jump"),
    );
    expect(backlog?.[1]).toEqual(
      expect.arrayContaining(["lecture_section_focus", "lecture_toc_jump"]),
    );
    const fresh = groups.find(([viewId]) => viewId !== backlog?.[0]);
    expect(fresh?.[1]).toContain("lecture_section_focus");
    expect(fresh?.[1]).not.toContain("lecture_toc_jump");
    expect(store.dumpAll()).toEqual([]);

    qA.dispose();
    qB.dispose();
    await vi.runOnlyPendingTimersAsync();
    store.setRaw("events:lecture:legacy", {
      events: [ev("lecture_expand", { lectureId: "lec-1", index: 1 })],
    });
    const sendC = vi.fn().mockResolvedValue(undefined);
    makeQueue({ send: sendC });
    await vi.advanceTimersByTimeAsync(5000);
    const legacyCall = sendC.mock.calls.find((call) =>
      (call[0] as LearningEvent[]).some((e) => e.type === "lecture_expand"),
    );
    expect(legacyCall?.[1]).toBeNull();
  });

  it("审查 #100-01：补发失败只把失败的那组写回它自己的键，viewId 保留", async () => {
    const store = memoryStore();
    installEventStore(store);
    mockNavigator(false);
    const qA = makeQueue({ send: vi.fn() });
    qA.track(ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 1 }));
    await vi.advanceTimersByTimeAsync(5000);
    const [backlogKey] = await store.keys("events:lecture:");
    const stored = (await store.get(backlogKey ?? "")) as {
      events: LearningEvent[];
      viewId?: string;
    };
    expect(typeof stored.viewId).toBe("string");

    mockNavigator(true);
    const send = vi.fn(
      async (events: readonly LearningEvent[], viewId: string | null) => {
        if (viewId === stored.viewId) throw new Error("5xx");
        void events;
      },
    );
    const qB = makeQueue({ send });
    qB.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 2 }),
    );
    await qB.flush();
    const again = (await store.get(backlogKey ?? "")) as {
      events: LearningEvent[];
      viewId?: string;
    };
    expect(again.viewId).toBe(stored.viewId);
    const againTypes = again.events.map((e) => e.type);
    expect(againTypes).toContain("lecture_toc_jump");
    expect(againTypes).not.toContain("lecture_section_focus");
    expect(store.keyCount()).toBe(1);
  });

  it("审查 #100-01：页面隐藏走 beacon 时同样按来源会话分组、各带各的 viewId", async () => {
    const store = memoryStore();
    installEventStore(store);
    store.setRaw("events:lecture:prev", {
      events: [ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 1 })],
      viewId: "view-prev",
    });
    const beacon = vi.fn(
      (_events: readonly LearningEvent[], _viewId: string | null) => true,
    );
    const q = makeQueue({ send: vi.fn(), beacon });
    q.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 2 }),
    );
    setVisibility("hidden");
    await q.flush();
    const byViewId = new Map(
      beacon.mock.calls.map((call) => [
        call[1] as string | null,
        (call[0] as LearningEvent[]).map((e) => e.type),
      ]),
    );
    expect(byViewId.get("view-prev")).toEqual(["lecture_toc_jump"]);
    const ownEntry = [...byViewId.entries()].find(
      ([viewId]) => viewId !== "view-prev",
    );
    expect(typeof ownEntry?.[0]).toBe("string");
    expect(ownEntry?.[1]).toContain("lecture_section_focus");
    expect(ownEntry?.[1]).not.toContain("lecture_toc_jump");
    expect(store.dumpAll()).toEqual([]);
  });

  it("审查 #100-01：别的会话那组写回失败时不进本实例内存队列——仓里原件仍在、下一轮按原 viewId 重发", async () => {
    const store = memoryStore();
    installEventStore(store);
    store.setRaw("events:lecture:prev", {
      events: [ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 1 })],
      viewId: "view-prev",
    });
    let failPrev = true;
    const send = vi.fn(
      async (_events: readonly LearningEvent[], viewId: string | null) => {
        if (viewId === "view-prev" && failPrev) throw new Error("5xx");
      },
    );
    const originalSet = store.set;
    store.set = async () => {
      throw new Error("quota");
    };
    const q = makeQueue({ send });
    q.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 2 }),
    );
    await q.flush();
    expect(store.keyCount()).toBe(1);
    expect(store.dumpAll().map((e) => e.type)).toEqual(["lecture_toc_jump"]);
    failPrev = false;
    store.set = originalSet;
    send.mockClear();
    await q.flush();
    const prevCalls = send.mock.calls.filter((call) => call[1] === "view-prev");
    expect(prevCalls.length).toBe(1);
    expect(
      send.mock.calls.some(
        (call) =>
          call[1] !== "view-prev" &&
          (call[0] as LearningEvent[]).some(
            (e) => e.type === "lecture_toc_jump",
          ),
      ),
    ).toBe(false);
    expect(store.dumpAll()).toEqual([]);
  });

  it("审查 #100-01：离线时别的会话的键原样保留，既不并入自己的键也不删除", async () => {
    const store = memoryStore();
    installEventStore(store);
    mockNavigator(false);
    store.setRaw("events:lecture:prev", {
      events: [ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 1 })],
      viewId: "view-prev",
    });
    const q = makeQueue({ send: vi.fn() });
    q.track(
      ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 2 }),
    );
    await q.flush();
    expect(store.keyCount()).toBe(2);
    const prev = (await store.get("events:lecture:prev")) as {
      events: LearningEvent[];
      viewId?: string;
    };
    expect(prev.viewId).toBe("view-prev");
    expect(prev.events.map((e) => e.type)).toEqual(["lecture_toc_jump"]);
  });

  it("旧版无后缀键（events:lecture）的遗留积压被收编发送，其他域键不误扫", async () => {
    const store = memoryStore();
    installEventStore(store);
    const legacy = ev("lecture_expand", {
      lectureId: "lec-old",
      directive: "solution",
      index: 2,
    });
    const unrelated = ev("submit");
    store.setRaw("events:lecture", { events: [legacy] });
    store.setRaw("events:attempt:other-attempt:xyz", { events: [unrelated] });

    const send = vi.fn().mockResolvedValue(undefined);
    makeLectureQueue({ send });
    await vi.advanceTimersByTimeAsync(5000);
    const sent = send.mock.calls.flatMap((call) => call[0] as LearningEvent[]);
    expect(sent).toContainEqual(legacy);
    expect(sent).not.toContainEqual(unrelated);
    expect(store.keyCount()).toBe(1);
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
      const payloadEvent = (lectureId: string) =>
        ev("lecture_section_focus", { lectureId, headingIndex: 0 });
      const first = payloadEvent("题");
      const padding =
        EVENT_BATCH_BYTES_MAX + over - bytesOf([first, payloadEvent("")]);
      const second = payloadEvent(
        "题".repeat(Math.floor(padding / 3)) + "x".repeat(padding % 3),
      );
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
      expect(send.mock.calls.flatMap(([events]) => events)).toEqual([
        first,
        second,
      ]);
    },
  );

  it("单条事件超过字节上限时独占一批，不发送空批", async () => {
    const event = ev("lecture_section_focus", {
      lectureId: "题".repeat(12_000),
      headingIndex: 0,
    });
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
    const big = () =>
      ev("lecture_section_focus", {
        lectureId: "题".repeat(8000),
        headingIndex: 1,
      });
    q.track(ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 0 }));
    q.track(big());
    q.track(big());
    q.track(ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 2 }));
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.runOnlyPendingTimersAsync();
    expect(beacon.mock.calls.length).toBe(2);
    for (const call of beacon.mock.calls) {
      const bytes = new TextEncoder().encode(
        JSON.stringify({ events: call[0] }),
      ).length;
      expect(bytes).toBeLessThanOrEqual(EVENT_BATCH_BYTES_MAX);
    }
    const delivered = beacon.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .map((e) => e.type);
    expect(delivered).toEqual([
      "lecture_toc_jump",
      "lecture_section_focus",
      "lecture_section_focus",
      "lecture_toc_jump",
      "lecture_hidden",
    ]);
  });

  it("fetch 路径同样按双限切批（条数上限不变）", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeQueue({ send });
    await q.flush();
    send.mockClear();
    const big = () =>
      ev("lecture_section_focus", {
        lectureId: "题".repeat(8000),
        headingIndex: 1,
      });
    for (let i = 0; i < 3; i++) q.track(big());
    await vi.advanceTimersByTimeAsync(5000);
    expect(send.mock.calls.length).toBe(3);
  });
});

describe("T4.0a lecture_visible / lecture_hidden 注入（viewId 配对）", () => {
  it("创建即可见 → 注入 lecture_visible（lectureId + viewId）；隐藏/恢复成对", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    makeLectureQueue({ send });
    await vi.advanceTimersByTimeAsync(5000);
    const firstBatch = send.mock.calls[0]?.[0] as LearningEvent[] | undefined;
    const first = firstBatch?.[0] as
      | {
          type: string;
          lectureId: string;
          viewId: string;
        }
      | undefined;
    expect(first).toMatchObject({
      type: "lecture_visible",
      lectureId: "lec-1",
    });
    expect(typeof first?.viewId).toBe("string");

    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5000);
    const types = send.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .map((e) => e.type);
    expect(types).toEqual([
      "lecture_visible",
      "lecture_hidden",
      "lecture_visible",
    ]);
    const all = send.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .filter((e) => e.type.startsWith("lecture_"));
    expect(new Set(all.map((e) => (e as { viewId: string }).viewId)).size).toBe(
      1,
    );
  });

  it("pagehide 双兜底：visibilitychange→hidden 与 pagehide 各注入一条 lecture_hidden（允许双发）", async () => {
    const beacon = vi.fn((_events: readonly LearningEvent[]) => true);
    makeLectureQueue({ beacon });
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide", { bubbles: false }));
    await vi.runOnlyPendingTimersAsync();
    const hiddenCount = beacon.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .filter((e) => e.type === "lecture_hidden").length;
    expect(hiddenCount).toBe(2);
  });

  it("dispose（SPA 离开讲义页）补发 lecture_hidden 结束会话", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const q = makeLectureQueue({ send });
    q.dispose();
    await vi.runOnlyPendingTimersAsync();
    const types = send.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .map((e) => e.type);
    expect(types).toEqual(["lecture_visible", "lecture_hidden"]);
  });

  it("每次页面加载（队列实例）的 viewId 不同（双标签页不串会话）", async () => {
    const send1 = vi.fn().mockResolvedValue(undefined);
    const send2 = vi.fn().mockResolvedValue(undefined);
    const q1 = makeLectureQueue({ send: send1 });
    q1.dispose();
    const q2 = makeLectureQueue({ send: send2 });
    q2.dispose();
    await vi.runOnlyPendingTimersAsync();
    const viewIdOfFirst = (event: LearningEvent[]) =>
      (event.find((e) => e.type === "lecture_visible") as { viewId: string })
        ?.viewId;
    const v1 = viewIdOfFirst(send1.mock.calls[0]?.[0] as LearningEvent[]);
    const v2 = viewIdOfFirst(send2.mock.calls[0]?.[0] as LearningEvent[]);
    expect(v1).not.toBe(v2);
  });
});

describe("T4.0a idle_start / idle_end 注入（lecture 300s 阈值）", () => {
  it("200 秒无输入不发，301 秒发 idle_start；活动（pointerdown）→ idle_end", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    makeLectureQueue({ send });
    await vi.advanceTimersByTimeAsync(200_000);
    const beforeIdle = send.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .map((e) => e.type);
    expect(beforeIdle).not.toContain("idle_start");

    await vi.advanceTimersByTimeAsync(105_000);
    const idleStart = send.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .find((e) => e.type === "idle_start");
    expect(idleStart).toBeDefined();

    window.dispatchEvent(new MouseEvent("pointerdown"));
    await vi.advanceTimersByTimeAsync(5000);
    const types = send.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .map((e) => e.type);
    expect(types.filter((t) => t === "idle_start")).toHaveLength(1);
    expect(types).toContain("idle_end");
  });

  it("活动源：keydown/scroll 记活动；pointermove 低于位移阈值不记、超过记", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    makeQueue({ send });
    await vi.advanceTimersByTimeAsync(250_000);
    window.dispatchEvent(new KeyboardEvent("keydown"));
    await vi.advanceTimersByTimeAsync(250_000);
    let types = send.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .map((e) => e.type);
    expect(types).not.toContain("idle_start");

    await vi.advanceTimersByTimeAsync(60_000);
    document.body.dispatchEvent(new Event("scroll"));
    await vi.advanceTimersByTimeAsync(5000);
    types = send.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .map((e) => e.type);
    expect(types).toContain("idle_start");
    expect(types).toContain("idle_end");

    await vi.advanceTimersByTimeAsync(305_000);
    window.dispatchEvent(
      new MouseEvent("pointermove", { clientX: 100, clientY: 100 }),
    );
    window.dispatchEvent(
      new MouseEvent("pointermove", { clientX: 103, clientY: 102 }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    const endCount = send.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .filter((e) => e.type === "idle_end").length;
    expect(endCount).toBe(1);

    window.dispatchEvent(
      new MouseEvent("pointermove", { clientX: 200, clientY: 100 }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    const endCountAfter = send.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .filter((e) => e.type === "idle_end").length;
    expect(endCountAfter).toBe(2);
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
    const types = send.mock.calls
      .flatMap((call) => call[0] as LearningEvent[])
      .map((e) => e.type);
    expect(types).toContain("idle_start");
  });
});

it("旁路订阅同时收到显式事件与原有空闲注入，不增加活动观察器", async () => {
  const seen: LearningEvent[] = [];
  const queue = makeQueue({
    send: async () => {},
    beacon: null,
    onEvent: (event) => seen.push(event),
  });
  queue.track(
    ev("lecture_section_focus", { lectureId: "lec-1", headingIndex: 0 }),
  );
  await vi.advanceTimersByTimeAsync(300_000);
  window.dispatchEvent(new Event("pointerdown"));
  expect(
    seen
      .filter((event) =>
        ["lecture_section_focus", "idle_start", "idle_end"].includes(
          event.type,
        ),
      )
      .map((event) => event.type),
  ).toEqual(["lecture_section_focus", "idle_start", "idle_end"]);
});

it("登录态 ScopedEventOutbox 收到 403/404 时立即清空当前讲义离线仓并置 isDenied 停止重试", async () => {
  const persisted = memoryStore();
  installEventStore(persisted);
  const owner = { origin: "https://tutor.example", studentId: "student-denied" };
  let deliverCalls = 0;
  const scope = createSubjectScope(
    { type: "student", id: owner.studentId },
    async (url) => {
      if (String(url).endsWith("/devices/register")) {
        return Response.json({ ok: true, data: {} });
      }
      deliverCalls += 1;
      return new Response(
        JSON.stringify({
          ok: false,
          error: "FORBIDDEN",
          message: "课程访问权限已撤回",
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    },
  );
  const scopedCreateQueue = createTelemetryClient(
    createHttpRuntime(scope),
  ).createEventQueue;
  const q = scopedCreateQueue({
    scope: { kind: "lecture", lectureId: "lec-revoked" },
    owner,
    beacon: () => true,
  });
  created.push(q);

  q.track(ev("lecture_section_focus", { lectureId: "lec-revoked", headingIndex: 0 }));
  await q.flush();

  expect(deliverCalls).toBe(1);
  expect(q.isDenied()).toBe(true);
  expect(persisted.keyCount()).toBe(0);

  q.track(ev("lecture_toc_jump", { lectureId: "lec-revoked", headingIndex: 1 }));
  await vi.advanceTimersByTimeAsync(10_000);
  await q.flush();
  expect(deliverCalls).toBe(1);
  expect(persisted.keyCount()).toBe(0);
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
  for (let i = 0; i < 6 && gate.release === null; i += 1) {
    await Promise.resolve();
  }
  expect(gate.release).not.toBeNull();

  q.track(ev("lecture_toc_jump", { lectureId: "lec-1", headingIndex: 2 }));
  q.dispose();
  gate.release?.();
  await inflight;

  const allSentTypes = sentBatches.flat();
  expect(allSentTypes).toContain("lecture_visible");
  expect(allSentTypes).toContain("lecture_toc_jump");
  expect(allSentTypes).toContain("lecture_hidden");
  expect(persisted.keyCount()).toBe(0);
});
