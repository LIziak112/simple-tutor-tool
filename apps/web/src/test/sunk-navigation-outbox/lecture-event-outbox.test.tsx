import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  learningEventSchema,
  lectureEventBatchRequestSchema,
  type StudentLectureDetail,
} from "@tutor/contract";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { PortalRuntimeProvider } from "@/features/runtime/portal-runtime";
import {
  type EventStoreBackend,
  installEventStore,
  memoryEventStore,
} from "@/lib/event-queue-core";
import { createHttpRuntime } from "@/portals/clients/http-runtime";
import { createClientServices } from "@/portals/clients/services";
import { createPortalRoutes } from "@/portals/routes";
import { createSubjectScope } from "@/portals/subject-scope";
import StudentLectureViewPage from "@/pages/student/StudentLectureViewPage";
import { createTestRuntime } from "@/test/portal-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const ORIGIN = window.location.origin;
const DELIVERY_PATH = "/api/student/events/deliver";
const ALPHA_ID = "11111111-1111-4111-8111-111111111111";
const BETA_ID = "22222222-2222-4222-8222-222222222222";
const FIRST_LECTURE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECOND_LECTURE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const COURSE_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const storedBatchSchema = z.object({
  events: z.array(learningEventSchema),
  viewId: z.string(),
  eventIds: z.array(z.string()),
});

function makeLectureDetail(id: string, title: string): StudentLectureDetail {
  return {
    id,
    title,
    kind: "lecture",
    updatedAt: "2026-12-01T08:00:00.000Z",
    courseId: COURSE_ID,
    courseName: "回执试验课",
    companionUnits: [],
    enabledCapabilities: ["steps", "ink"],
    markdown: [
      `# ${title}`,
      "",
      "## 第一节",
      "",
      '::::example{title="例题"}',
      "合成回执正文。",
      "",
      ":::solution",
      "详解内容。",
      ":::",
      "::::",
    ].join("\n"),
  };
}

function createInspectableOutboxStore(): EventStoreBackend & {
  pendingIds(studentId: string, lectureId: string): Promise<string[]>;
} {
  const map = new Map<string, unknown>();
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, structuredClone(value));
    },
    del: async (key) => {
      map.delete(key);
    },
    keys: async (prefix) =>
      Array.from(map.keys()).filter((key) => key.startsWith(prefix)),
    pendingIds: async (studentId, lectureId) => {
      const prefix = `events:v2:${JSON.stringify([ORIGIN, studentId, "lecture", lectureId])}:`;
      const matched = Array.from(map.entries())
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b));
      const ids: string[] = [];
      for (const [, raw] of matched) {
        const parsed = storedBatchSchema.safeParse(raw);
        if (parsed.success) ids.push(...parsed.data.eventIds);
      }
      return ids;
    },
  };
}

function setNavigatorOnline(onLine: boolean): void {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    get: () => onLine,
  });
}

describe("sunk lecture_event_outbox integration", () => {
  beforeEach(() => {
    setNavigatorOnline(true);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
  });

  afterEach(() => {
    cleanup();
    setNavigatorOnline(true);
    installEventStore(memoryEventStore());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("persists offline lecture events, retains batches with incomplete acknowledgedIds, isolates student/lecture scopes, and retires confirmed replays", async () => {
    const outboxStore = createInspectableOutboxStore();
    installEventStore(outboxStore);

    const lectures = new Map<string, StudentLectureDetail>([
      [FIRST_LECTURE_ID, makeLectureDetail(FIRST_LECTURE_ID, "回执讲义甲")],
      [SECOND_LECTURE_ID, makeLectureDetail(SECOND_LECTURE_ID, "回执讲义乙")],
    ]);

    let faultMode: "abort" | "omit" | "pass" = "abort";
    let activeSessionStudentId = ALPHA_ID;
    const committedByScope = new Map<string, Set<string>>();
    const receipts: Array<{
      ownerId: string;
      lectureId: string;
      sentIds: string[];
      accepted: number;
      acknowledgedIds: string[];
    }> = [];
    const deprecatedEndpointCalls: string[] = [];
    const scopeReleasers: Array<() => void> = [];

    const transportFetch: typeof fetch = async (input, init) => {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const url = new URL(rawUrl, ORIGIN);

      if (url.pathname === "/api/student/events") {
        deprecatedEndpointCalls.push(url.pathname);
        return Response.json({ ok: false, error: "DEPRECATED" }, { status: 410 });
      }
      if (url.pathname === "/api/student/devices/register") {
        return Response.json({
          ok: true,
          data: {
            deviceId: "00000000-0000-4000-8000-000000000099",
            displayName: "测试终端",
            platform: "desktop",
            createdAt: "2026-12-01T08:00:00.000Z",
            lastSeenAt: "2026-12-01T08:00:00.000Z",
          },
        });
      }
      const lectureMatch = url.pathname.match(/^\/api\/student\/lectures\/([^/]+)$/);
      if (lectureMatch && (!init?.method || init.method === "GET")) {
        const detail = lectures.get(decodeURIComponent(lectureMatch[1] ?? ""));
        if (!detail) {
          return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
        }
        return Response.json({ ok: true, data: detail });
      }
      if (url.pathname === DELIVERY_PATH && init?.method === "POST") {
        if (faultMode === "abort") {
          throw new TypeError("Failed to fetch");
        }
        const parsed = lectureEventBatchRequestSchema.parse(
          JSON.parse(String(init.body)),
        );
        if (!parsed.delivery) {
          throw new Error("Expected lecture delivery metadata");
        }
        const { ownerId, lectureId, eventIds } = parsed.delivery;
        if (ownerId !== activeSessionStudentId) {
          return Response.json(
            { ok: false, error: "EVENT_ACCOUNT_CHANGED" },
            { status: 403 },
          );
        }
        const scopeKey = `${ownerId}:${lectureId}`;
        let committed = committedByScope.get(scopeKey);
        if (!committed) {
          committed = new Set<string>();
          committedByScope.set(scopeKey, committed);
        }
        let accepted = 0;
        for (const id of eventIds) {
          if (!committed.has(id)) {
            committed.add(id);
            accepted += 1;
          }
        }
        const fullAck = [...eventIds];
        const acknowledgedIds =
          faultMode === "omit" &&
          ownerId === ALPHA_ID &&
          lectureId === FIRST_LECTURE_ID
            ? fullAck.slice(0, -1)
            : fullAck;
        receipts.push({
          ownerId,
          lectureId,
          sentIds: [...eventIds],
          accepted,
          acknowledgedIds,
        });
        return Response.json({
          ok: true,
          data: { accepted, acknowledgedIds },
        });
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url.pathname}`);
    };

    vi.stubGlobal("fetch", transportFetch);

    function createStudentRuntime(studentId: string) {
      const scope = createSubjectScope({ type: "student", id: studentId }, transportFetch);
      const release = scope.retain();
      scopeReleasers.push(release);
      const clients = createClientServices(createHttpRuntime(scope));
      return {
        runtime: createTestRuntime({
          portal: "student",
          view: "learning",
          subject: { type: "student", id: studentId },
          clients,
          routes: createPortalRoutes("student"),
          signal: scope.signal,
        }),
        release,
      };
    }

    const alphaAccount = createStudentRuntime(ALPHA_ID);
    const betaAccount = createStudentRuntime(BETA_ID);

    function openLecturePage(
      account: ReturnType<typeof createStudentRuntime>,
      studentId: string,
      lectureId: string,
    ) {
      activeSessionStudentId = studentId;
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      const view = render(
        <PortalRuntimeProvider runtime={account.runtime}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={[`/s/lectures/${lectureId}`]}>
              <Routes>
                <Route path="/s/lectures/:id" element={<StudentLectureViewPage />} />
              </Routes>
            </MemoryRouter>
          </QueryClientProvider>
        </PortalRuntimeProvider>,
      );
      return {
        leavePage: () => {
          view.unmount();
          queryClient.clear();
        },
      };
    }

    try {
      // 1. Alpha 打开第一篇讲义后断网并产生交互事件：事件落盘到 IndexedDB 命名空间，无服务端回执
      const alphaFirstOffline = openLecturePage(alphaAccount, ALPHA_ID, FIRST_LECTURE_ID);
      await screen.findByRole("heading", { name: "回执讲义甲", level: 1 });
      setNavigatorOnline(false);
      act(() => {
        window.dispatchEvent(new Event("offline"));
      });
      fireEvent.click(screen.getByRole("button", { name: /详解/ }));

      await waitFor(async () => {
        const pending = await outboxStore.pendingIds(ALPHA_ID, FIRST_LECTURE_ID);
        expect(pending.length).toBeGreaterThanOrEqual(2);
      });
      const offlineIds = await outboxStore.pendingIds(ALPHA_ID, FIRST_LECTURE_ID);
      expect(receipts).toHaveLength(0);

      // 2. 恢复联网但服务端返回残缺 acknowledgedIds（少最后 1 个 ID）：未确认批次保留在原命名空间
      faultMode = "omit";
      setNavigatorOnline(true);
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() => {
        expect(receipts.length).toBeGreaterThan(0);
      });
      const incompleteReceipt = receipts[0];
      expect(incompleteReceipt).toBeDefined();
      expect(incompleteReceipt?.accepted).toBeGreaterThan(0);
      const missingId = incompleteReceipt?.sentIds.at(-1) ?? "";
      expect(missingId.length).toBeGreaterThan(0);
      expect(incompleteReceipt?.acknowledgedIds).not.toContain(missingId);

      const retainedIds = await outboxStore.pendingIds(ALPHA_ID, FIRST_LECTURE_ID);
      expect(retainedIds).toContain(missingId);
      for (const id of offlineIds) {
        expect(retainedIds).toContain(id);
      }
      alphaFirstOffline.leavePage();

      // 3. 同一学生 Alpha 打开第二篇讲义并离开：第二篇讲义正常送达并清空自身队列，第一篇保留批次不受影响
      const alphaSecond = openLecturePage(alphaAccount, ALPHA_ID, SECOND_LECTURE_ID);
      await screen.findByRole("heading", { name: "回执讲义乙", level: 1 });
      alphaSecond.leavePage();

      await waitFor(() => {
        expect(
          receipts.some(
            (r) => r.ownerId === ALPHA_ID && r.lectureId === SECOND_LECTURE_ID,
          ),
        ).toBe(true);
      });
      expect(await outboxStore.pendingIds(ALPHA_ID, SECOND_LECTURE_ID)).toEqual([]);
      const afterSecondLecture = await outboxStore.pendingIds(ALPHA_ID, FIRST_LECTURE_ID);
      expect(retainedIds.every((id) => afterSecondLecture.includes(id))).toBe(true);
      const retainedSet = new Set(afterSecondLecture);

      // 4. 切换另一名学生 Beta 打开第一篇讲义并离开：仅投递 Beta 自身事件，绝不串发或清空 Alpha 的积压
      const betaFirst = openLecturePage(betaAccount, BETA_ID, FIRST_LECTURE_ID);
      await screen.findByRole("heading", { name: "回执讲义甲", level: 1 });
      betaFirst.leavePage();

      await waitFor(() => {
        expect(
          receipts.some(
            (r) => r.ownerId === BETA_ID && r.lectureId === FIRST_LECTURE_ID,
          ),
        ).toBe(true);
      });
      expect(await outboxStore.pendingIds(BETA_ID, FIRST_LECTURE_ID)).toEqual([]);
      const betaSentAlphaId = receipts
        .filter((r) => r.ownerId === BETA_ID)
        .some((r) => r.sentIds.some((id) => retainedSet.has(id)));
      expect(betaSentAlphaId).toBe(false);
      expect(
        new Set(await outboxStore.pendingIds(ALPHA_ID, FIRST_LECTURE_ID)),
      ).toEqual(retainedSet);

      // 5. Alpha 重新打开第一篇讲义且网络/回执恢复正常：离开或冲刷时同 ID 幂等重放（accepted === 0），确认后清空队列
      faultMode = "pass";
      const receiptsBeforeReplay = receipts.length;
      const alphaReplay = openLecturePage(alphaAccount, ALPHA_ID, FIRST_LECTURE_ID);
      await screen.findByRole("heading", { name: "回执讲义甲", level: 1 });
      alphaReplay.leavePage();

      await waitFor(async () => {
        expect(await outboxStore.pendingIds(ALPHA_ID, FIRST_LECTURE_ID)).toEqual([]);
      });
      const replayReceipt = receipts
        .slice(receiptsBeforeReplay)
        .find(
          (r) =>
            r.ownerId === ALPHA_ID &&
            r.lectureId === FIRST_LECTURE_ID &&
            r.sentIds.includes(missingId),
        );
      expect(replayReceipt).toBeDefined();
      expect(replayReceipt?.accepted).toBe(0);
      expect(replayReceipt?.acknowledgedIds).toContain(missingId);
      expect(deprecatedEndpointCalls).toEqual([]);
    } finally {
      for (const release of scopeReleasers) release();
    }
  });
});
