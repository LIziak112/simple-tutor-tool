import { DEFAULT_INK_PROFILE_CONFIG } from "@tutor/contract";
import { describe, expect, it, vi } from "vitest";
import { createHttpRuntime } from "../clients/http-runtime";
import { createSubjectScope } from "../subject-scope";
import { createV22ClientServices } from "../clients/v22-client-services";

describe("Slice 3 createV22ClientServices learner, memos, ink & AI port bridges", () => {
  it("routes learner mutations, memos, ink profiles, teacher attempt detail & AI ports to v2.2 endpoints", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const sampleUuid = "11111111-1111-4111-8111-111111111111";
    const sampleUuid2 = "22222222-2222-4222-8222-222222222222";
    const now = "2026-12-21T12:00:00.000Z";

    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, method, body });

      const op = (body as { op?: string } | null)?.op;
      let data: unknown = {};
      if (op === "common.inkProfiles") {
        data = {
          profiles: [
            {
              id: sampleUuid,
              name: "Apple Pencil",
              config: DEFAULT_INK_PROFILE_CONFIG,
              revision: 1,
              updatedAt: now,
            },
          ],
        };
      } else if (op === "common.saveInkProfile") {
        data = {
          id: sampleUuid,
          name: "Apple Pencil Pro",
          config: DEFAULT_INK_PROFILE_CONFIG,
          revision: 2,
          updatedAt: now,
        };
      } else if (op === "student.createTextMemo") {
        data = {
          id: sampleUuid,
          seq: 1,
          kind: "text",
          text: "错因随手记",
          media: null,
          anchor: { kind: "none" },
          tags: ["易错"],
          source: "self",
          device: "desktop",
          createdAt: now,
          recordedAt: now,
        };
      } else if (op === "student.createAiTask") {
        data = {
          id: sampleUuid,
          attemptId: sampleUuid2,
          questionId: "q-1",
          questionRevisionId: sampleUuid,
          channel: "mcp",
          status: "created",
          modeAtSend: "open_study",
          question: "请提示第一步",
          beforeSubmit: true,
          contextVersion: "ctx_1",
          snapshotAt: now,
          hasReply: false,
          replyDeliveredAt: null,
          errorText: null,
          retryCount: 0,
          archivedAt: null,
          allowedActions: ["dispatch", "share", "cancel"],
          materials: [],
          createdAt: now,
          updatedAt: now,
        };
      } else if (op === "student.aiAttemptReviews") {
        data = { tasks: [], nextCursor: null };
      }

      return new Response(JSON.stringify({ ok: true, data }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const scope = createSubjectScope(
      { type: "student", id: sampleUuid },
      fakeFetch as unknown as typeof fetch,
    );
    const http = createHttpRuntime(scope);
    const services = createV22ClientServices(http);

    const profiles = await services.fetchInkProfiles({
      role: "student",
      id: sampleUuid,
    });
    expect(profiles).toHaveLength(1);
    expect(profiles[0]?.name).toBe("Apple Pencil");

    const savedProfile = await services.saveInkProfileApi(
      { role: "student", id: sampleUuid },
      { name: "Apple Pencil Pro", config: DEFAULT_INK_PROFILE_CONFIG },
      sampleUuid,
      1,
    );
    expect(savedProfile.revision).toBe(2);

    const memo = await services.createTextMemoApi(
      { clientId: sampleUuid, text: "错因随手记", tags: ["易错"] },
      sampleUuid2,
    );
    expect(memo.text).toBe("错因随手记");

    const aiTask = await services.createStudentAiTaskApi({
      attemptId: sampleUuid2,
      questionId: "q-1",
      question: "请提示第一步",
      channel: "mcp",
      materials: { annotation: true, draft: false, formalInk: true },
      mutationId: "m-1",
    });
    expect(aiTask.status).toBe("created");

    const reviewQueue = await services.listStudentAiAttemptReviewQueueApi("exclude", sampleUuid2);
    expect(reviewQueue.tasks).toEqual([]);

    expect(calls.every((c) => c.url === "/portal/query" || c.url === "/portal/mutate")).toBe(true);
  });
});
