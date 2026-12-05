import type { StudentNotebookData } from "@tutor/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-response";
import { defaultClientServices } from "@/portals/clients/default-services";

const { fetchStudentNotebookApi } = defaultClientServices;

const QUESTION_ID = "p1-q1";

const NOTEBOOK: StudentNotebookData = {
  questionId: QUESTION_ID,
  rounds: [],
};

interface CapturedCall {
  url: string;
  init: RequestInit;
}

/** 捕获型 fetch stub：统一按回调出响应 */
function stubCapture(
  respond: (call: CapturedCall) => Response,
): CapturedCall[] {
  const calls: CapturedCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const call = { url: String(url), init: init ?? {} };
      calls.push(call);
      return respond(call);
    }),
  );
  return calls;
}

function shellResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchStudentNotebookApi（T6R.15 D7）", () => {
  it("GET 聚合端点；成功壳解出轮次数据", async () => {
    const calls = stubCapture(() =>
      shellResponse({ ok: true, data: NOTEBOOK }),
    );
    const data = await fetchStudentNotebookApi(QUESTION_ID);
    expect(data).toEqual(NOTEBOOK);
    expect(calls[0]?.url).toBe(
      `/api/student/notebook/questions/${QUESTION_ID}`,
    );
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("401/域外：抛 ApiError（code/message 透传）", async () => {
    stubCapture(() =>
      shellResponse(
        { ok: false, error: "UNAUTHORIZED", message: "请先登录" },
        401,
      ),
    );
    const err = await fetchStudentNotebookApi(QUESTION_ID).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
    expect((err as ApiError).code).toBe("UNAUTHORIZED");
  });
});
