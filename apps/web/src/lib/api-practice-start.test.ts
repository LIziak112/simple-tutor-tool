import type { AttemptStartData } from "@tutor/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultClientServices } from "@/portals/clients/default-services";

const { startWrongPracticeApi } = defaultClientServices;

const ATTEMPT_ID = "11111111-1111-4111-8111-111111111111";
const STARTED_AT = "2026-11-14T00:00:00.000Z";

function wrongPracticeData(): AttemptStartData {
  return {
    id: ATTEMPT_ID,
    attemptNo: 1,
    status: "draft",
    startedAt: STARTED_AT,
    submittedAt: null,
    scoreAuto: null,
    sourceType: "wrong",
    assignmentId: null,
    courseId: null,
    unitId: null,
    lectureId: null,
  };
}

function stubFetch() {
  const fetchSpy = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
    Promise.resolve(
      new Response(JSON.stringify({ ok: true, data: wrongPracticeData() }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ),
  );
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

function requestsOf(fetchSpy: ReturnType<typeof stubFetch>): string[][] {
  return fetchSpy.mock.calls.map(([input, init]) => [
    init?.method ?? "GET",
    String(input),
  ]);
}

function requestBodyOf(
  fetchSpy: ReturnType<typeof stubFetch>,
): Record<string, unknown> {
  const call = fetchSpy.mock.calls.find(([, init]) => init?.method === "POST");
  if (!call?.[1]) throw new Error("没有发出建卷请求");
  return JSON.parse(String(call[1].body)) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("错题重练建卷请求携带工作流选项（M3-D1.5）", () => {
  it("错题重练：questionIds 与偏好选项同体下发", async () => {
    const fetchSpy = stubFetch();
    await startWrongPracticeApi(["q1", "q2"], {
      workflowVersion: 1,
      feedbackMode: "per_question",
    });
    expect(requestsOf(fetchSpy)).toEqual([
      ["POST", "/api/student/wrong-practice"],
    ]);
    expect(requestBodyOf(fetchSpy)).toEqual({
      questionIds: ["q1", "q2"],
      workflowVersion: 1,
      feedbackMode: "per_question",
    });
  });
});
