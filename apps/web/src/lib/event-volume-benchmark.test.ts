// @vitest-environment jsdom
import type { LectureEvent } from "@tutor/contract";
import { describe, expect, it } from "vitest";
import {
  installEventStore,
  memoryEventStore,
} from "@/lib/event-queue-core";
import { defaultClientServices } from "@/portals/clients/default-services";

const createEventQueue = defaultClientServices.createEventQueue;

/**
 * 讲义阅读事件量基准（确定性测试可回归）：
 * 模拟「2 篇讲义完整阅读」的单次会话，实测会话事件总数、分类型计数与
 * 单批最大字节数（UTF-8 ≤32KiB）。
 */

const T0 = Date.UTC(2026, 9, 3, 9, 0, 0);
let tick = 0;
function nextTs(): number {
  tick += 1500;
  return T0 + tick;
}

/** 单篇讲义完整阅读的事件流（10 个标题、2 次进入、折叠与 steps 交互） */
function buildLectureEvents(
  lectureId: string,
  version: string,
): LectureEvent[] {
  const events: LectureEvent[] = [];
  const ts = () => nextTs();
  const versioned = { lectureUpdatedAt: version };
  events.push({
    type: "lecture_visible",
    clientTs: ts(),
    lectureId,
    viewId: `view-${lectureId}-1`,
  });
  events.push({
    type: "lecture_hidden",
    clientTs: ts(),
    lectureId,
    viewId: `view-${lectureId}-1`,
  });
  events.push({
    type: "lecture_hidden",
    clientTs: ts(),
    lectureId,
    viewId: `view-${lectureId}-1`,
  });
  events.push({
    type: "lecture_visible",
    clientTs: ts(),
    lectureId,
    viewId: `view-${lectureId}-2`,
  });
  events.push({
    type: "lecture_hidden",
    clientTs: ts(),
    lectureId,
    viewId: `view-${lectureId}-2`,
  });
  for (let h = 0; h < 10; h += 1) {
    events.push({
      type: "lecture_section_focus",
      clientTs: ts(),
      lectureId,
      headingIndex: h,
      ...versioned,
    });
  }
  for (const h of [2, 5]) {
    events.push({
      type: "lecture_section_focus",
      clientTs: ts(),
      lectureId,
      headingIndex: h,
      ...versioned,
    });
  }
  for (const h of [0, 3, 6, 9]) {
    events.push({
      type: "lecture_toc_jump",
      clientTs: ts(),
      lectureId,
      headingIndex: h,
      ...versioned,
    });
  }
  for (let i = 1; i <= 5; i += 1) {
    events.push({
      type: "directive_interact",
      clientTs: ts(),
      host: "lecture",
      lectureId,
      name: i % 2 === 0 ? "solution" : "fold",
      index: i,
      action: "open",
      ...versioned,
    });
    events.push({
      type: "directive_interact",
      clientTs: ts(),
      lectureId,
      host: "lecture",
      name: i % 2 === 0 ? "solution" : "fold",
      index: i,
      action: "close",
      ...versioned,
    });
  }
  for (const [container, steps] of [
    [6, [2, 3, 4]],
    [9, [2]],
  ] as const) {
    for (const step of steps) {
      events.push({
        type: "directive_interact",
        clientTs: ts(),
        host: "lecture",
        lectureId,
        name: "steps",
        index: container,
        action: "reveal",
        step,
        ...versioned,
      });
    }
  }
  events.push({ type: "net_offline", clientTs: ts() });
  events.push({ type: "net_online", clientTs: ts() });
  events.push({ type: "idle_start", clientTs: ts() });
  events.push({ type: "idle_end", clientTs: ts() });
  return events;
}

describe("讲义事件量基准：2 篇讲义完整阅读", () => {
  it("实测讲义事件量与字节上限（~90 条/会话；单批 ≤32KiB）", async () => {
    installEventStore(memoryEventStore());
    const sent: Array<{ scope: string; events: unknown[]; bytes: number }> = [];
    const captureSend =
      (scope: string) =>
      async (batch: readonly unknown[]): Promise<void> => {
        const bytes = new TextEncoder().encode(
          JSON.stringify({ events: batch }),
        ).length;
        sent.push({ scope, events: [...batch], bytes });
      };

    const lecture1 = buildLectureEvents("lec-1", "2026-10-01T00:00:00.000Z");
    const lecture2 = buildLectureEvents("lec-2", "2026-10-01T00:00:00.000Z");

    for (const [i, lectureEvents] of [lecture1, lecture2].entries()) {
      const queue = createEventQueue({
        scope: { kind: "lecture", lectureId: `lec-${i + 1}` },
        send: captureSend(`lecture-${i + 1}`) as never,
        beacon: null,
        intervalMs: 3_600_000,
      });
      for (const event of lectureEvents) queue.track(event);
      await queue.flush();
      queue.dispose();
    }

    const sentEvents = sent.flatMap((s) => s.events as Array<{ type: string }>);
    const total = sentEvents.length;
    const byType = new Map<string, number>();
    for (const event of sentEvents) {
      byType.set(event.type, (byType.get(event.type) ?? 0) + 1);
    }
    const maxBatchBytes = Math.max(...sent.map((s) => s.bytes));

    const constructed = lecture1.length + lecture2.length;
    expect(total).toBeGreaterThanOrEqual(constructed);
    expect(total).toBeLessThan(200);
    expect(maxBatchBytes).toBeLessThanOrEqual(32 * 1024);
    expect(byType.get("lecture_section_focus") ?? 0).toBeLessThanOrEqual(24);
  });
});
