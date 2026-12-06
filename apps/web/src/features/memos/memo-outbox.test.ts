// @vitest-environment jsdom
import { MEMO_STALE_UPLOAD, type LearningContext, type Memo } from "@tutor/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiServices } from "@/features/runtime/ports/api-services";
import { MemoNetworkError } from "@/features/runtime/ports/memos-types";
import { ApiError } from "@/lib/api-response";
import { type KVStoreBackend, memoryKVBackend } from "@/lib/kv-backend";
import { testClientServices } from "@/test/portal-fixture";
import { act, cleanup, renderHook } from "@/test/render-with-portal";
import {
  bindMemoOutboxAccount,
  discardMemoOutboxItem,
  enqueueMemo,
  flushMemoOutbox,
  installMemoOutboxBackendForTest,
  onMemoSynced,
  retryMemoOutboxItem,
  useMemoOutbox,
} from "./memo-outbox";

/**
 * 随笔待补传队列：先落本机再上传、网络失败保留重传、业务拒绝停试、本机写入失败兜底与跨账号隔离。
 */

function brokenSetBackend(base: KVStoreBackend): KVStoreBackend {
  return {
    ...base,
    set: async () => {
      throw new Error("QuotaExceededError");
    },
  };
}

function gatedSetBackend(base: KVStoreBackend): { backend: KVStoreBackend; release: () => void } {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    backend: {
      ...base,
      set: async (key, value) => {
        await gate;
        await base.set(key, value);
      },
    },
    release: () => release(),
  };
}

function queueProbe() {
  return renderHook(() => useMemoOutbox()).result;
}

function memoOf(text: string): Memo {
  return {
    id: crypto.randomUUID(),
    kind: "text",
    text,
    media: null,
    anchor: { kind: "none" },
    tags: [],
    source: "self",
    device: "desktop",
    createdAt: "2026-01-01T00:00:00.000Z",
    recordedAt: "2026-01-01T00:00:00.000Z",
  };
}

const TEXT_INPUT = {
  kind: "text" as const,
  text: "第一条",
  anchor: { kind: "none" as const },
  tags: ["易错"],
  device: "desktop" as const,
  durationSec: undefined,
  blob: undefined,
};

let backend = memoryKVBackend();
let mockedText = vi.fn<ApiServices["createTextMemoApi"]>();
let mockedMedia = vi.fn<ApiServices["uploadMemoMediaApi"]>();
let mockedResolve = vi.fn<ApiServices["resolveLearningContext"]>();
let clients: ApiServices;

beforeEach(() => {
  backend = memoryKVBackend();
  installMemoOutboxBackendForTest(backend);
  mockedText = vi.fn<ApiServices["createTextMemoApi"]>();
  mockedMedia = vi.fn<ApiServices["uploadMemoMediaApi"]>();
  mockedResolve = vi.fn<ApiServices["resolveLearningContext"]>();
  clients = {
    ...testClientServices,
    createTextMemoApi: mockedText,
    uploadMemoMediaApi: mockedMedia,
    resolveLearningContext: mockedResolve,
  };
});

afterEach(() => {
  cleanup();
  installMemoOutboxBackendForTest(null);
});

describe("memo-outbox", () => {
  it("没有 IndexedDB 且直传失败时，报告随笔尚未保存", async () => {
    vi.stubGlobal("indexedDB", undefined);
    try {
      installMemoOutboxBackendForTest(null);
      await bindMemoOutboxAccount("stu-a", clients);
      mockedText.mockRejectedValueOnce(new MemoNetworkError());
      await expect(enqueueMemo(TEXT_INPUT)).rejects.toThrow("还没有存下来");
      expect(queueProbe().current).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("在线限流后即使停留在同一页面也会继续补传", async () => {
    vi.useFakeTimers();
    try {
      await bindMemoOutboxAccount("stu-a", clients);
      mockedText
        .mockRejectedValueOnce(new ApiError("RATE_LIMITED", "请求太频繁", 429))
        .mockResolvedValueOnce(memoOf("第一条"));
      await enqueueMemo(TEXT_INPUT);
      await flushMemoOutbox();
      expect(mockedText).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mockedText).toHaveBeenCalledTimes(2);
      expect(queueProbe().current).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("在线：入队即上传成功，本机条目清掉，onMemoSynced 收到服务端那条", async () => {
    await bindMemoOutboxAccount("stu-a", clients);
    const synced: Memo[] = [];
    const off = onMemoSynced((memo) => synced.push(memo));
    mockedText.mockResolvedValueOnce(memoOf("第一条"));
    await enqueueMemo(TEXT_INPUT);
    await flushMemoOutbox();
    expect(mockedText).toHaveBeenCalledTimes(1);
    const sent = mockedText.mock.calls[0]?.[0];
    expect(mockedText.mock.calls[0]?.[1]).toBe("stu-a");
    expect(sent?.text).toBe("第一条");
    expect(sent?.tags).toEqual(["易错"]);
    expect(typeof sent?.clientId).toBe("string");
    expect(synced).toHaveLength(1);
    expect(await backend.getAll('["memo-outbox","stu-a"')).toEqual([]);
    off();
  });

  it("离线：网络失败保留在本机；重新 bind 后按入队顺序补传且 clientId 不变", async () => {
    await bindMemoOutboxAccount("stu-a", clients);
    mockedText.mockRejectedValue(new MemoNetworkError());
    const first = await enqueueMemo(TEXT_INPUT);
    const second = await enqueueMemo({ ...TEXT_INPUT, text: "第二条" });
    await flushMemoOutbox();
    expect(await backend.getAll('["memo-outbox","stu-a"')).toHaveLength(2);

    installMemoOutboxBackendForTest(backend);
    mockedText.mockReset();
    mockedText.mockImplementation(async (input) => memoOf(input.text));
    await bindMemoOutboxAccount("stu-a", clients);
    await flushMemoOutbox();
    expect(mockedText.mock.calls.map((call) => call[0].clientId)).toEqual([first, second]);
    expect(await backend.getAll('["memo-outbox","stu-a"')).toEqual([]);
  });

  it("业务拒绝（4xx）标 failedMessage、不再自动重试、可丢弃；后面的条目继续传", async () => {
    await bindMemoOutboxAccount("stu-a", clients);
    mockedMedia.mockRejectedValueOnce(
      new ApiError("MEMO_UNSUPPORTED_TYPE", "录音格式不受支持", 415),
    );
    mockedText.mockResolvedValueOnce(memoOf("随后那条"));
    const bad = await enqueueMemo({
      ...TEXT_INPUT,
      kind: "voice",
      text: undefined,
      blob: new Blob([new Uint8Array([1, 2, 3])]),
      durationSec: 3,
    });
    await enqueueMemo({ ...TEXT_INPUT, text: "随后那条" });
    await flushMemoOutbox();
    const stored = await backend.getAll('["memo-outbox","stu-a"');
    expect(stored).toHaveLength(1);
    expect((stored[0]?.[1] as { failedMessage?: string } | undefined)?.failedMessage).toBe(
      "录音格式不受支持",
    );

    await flushMemoOutbox();
    expect(mockedMedia).toHaveBeenCalledTimes(1);
    await discardMemoOutboxItem(bad);
    expect(await backend.getAll('["memo-outbox","stu-a"')).toEqual([]);
  });

  it("删除墓碑拒绝的旧补传不会自动复活或阻塞后续随笔，重新绑定后仍可丢弃", async () => {
    vi.useFakeTimers();
    try {
      await bindMemoOutboxAccount("stu-a", clients);
      mockedText
        .mockRejectedValueOnce(new ApiError(MEMO_STALE_UPLOAD, "该随笔已删除或永久擦除", 409))
        .mockResolvedValueOnce(memoOf("后续随笔"));
      const staleId = await enqueueMemo(TEXT_INPUT);
      await flushMemoOutbox();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockedText).toHaveBeenCalledTimes(1);

      installMemoOutboxBackendForTest(backend);
      await bindMemoOutboxAccount("stu-a", clients);
      await enqueueMemo({ ...TEXT_INPUT, text: "后续随笔" });
      await flushMemoOutbox();
      const probe = queueProbe();
      expect(probe.current).toHaveLength(1);
      expect(probe.current[0]).toMatchObject({
        clientId: staleId,
        failedMessage: "该随笔已删除或永久擦除",
      });
      expect(mockedText).toHaveBeenCalledTimes(2);
      await act(async () => discardMemoOutboxItem(staleId));
      expect(probe.current).toEqual([]);
      expect(await backend.getAll('["memo-outbox","stu-a"')).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("按账号隔离：甲的待传条目不会在乙登录后被上传", async () => {
    await bindMemoOutboxAccount("stu-a", clients);
    mockedText.mockRejectedValue(new MemoNetworkError());
    await enqueueMemo(TEXT_INPUT);
    await flushMemoOutbox();
    mockedText.mockReset();
    mockedText.mockImplementation(async (input) => memoOf(input.text));
    await bindMemoOutboxAccount("stu-b", clients);
    await flushMemoOutbox();
    expect(mockedText).not.toHaveBeenCalled();
    expect(await backend.getAll('["memo-outbox","stu-a"')).toHaveLength(1);
  });
});

describe("memo-outbox：暂态失败与重试（#104-05）", () => {
  it.each([
    ["500", new ApiError("INTERNAL_ERROR", "服务器开小差", 500)],
    ["429", new ApiError("RATE_LIMITED", "请求太频繁", 429)],
    ["408", new ApiError("TIMEOUT", "请求超时", 408)],
    ["401（会话过期，重新登录后补传）", new ApiError("UNAUTHORIZED", "请先登录", 401)],
    ["响应异常（非 ApiError）", new Error("服务器响应异常（HTTP 502）")],
  ])("%s：不标失败、保留原样，下次触发继续补传", async (_label, err) => {
    await bindMemoOutboxAccount("stu-a", clients);
    mockedText.mockRejectedValue(err);
    const probe = queueProbe();
    await act(async () => {
      await enqueueMemo(TEXT_INPUT);
      await flushMemoOutbox();
    });
    expect(mockedText).toHaveBeenCalled();
    expect(probe.current).toHaveLength(1);
    expect(probe.current[0]?.failedMessage).toBeUndefined();
    const stored = await backend.getAll('["memo-outbox","stu-a"');
    expect(
      (stored[0]?.[1] as { failedMessage?: string } | undefined)?.failedMessage,
    ).toBeUndefined();

    const attemptsBefore = mockedText.mock.calls.length;
    mockedText.mockImplementation(async (input) => memoOf(input.text));
    await act(async () => flushMemoOutbox());
    expect(mockedText).toHaveBeenCalledTimes(attemptsBefore + 1);
    expect(probe.current).toEqual([]);
  });

  it("业务拒绝后 retryMemoOutboxItem：清掉失败标记并重新上传", async () => {
    await bindMemoOutboxAccount("stu-a", clients);
    mockedText.mockRejectedValueOnce(new ApiError("VALIDATION_ERROR", "标签太多", 400));
    const probe = queueProbe();
    let clientId = "";
    await act(async () => {
      clientId = await enqueueMemo(TEXT_INPUT);
      await flushMemoOutbox();
    });
    expect(probe.current[0]?.failedMessage).toBe("标签太多");

    mockedText.mockRejectedValueOnce(new ApiError("VALIDATION_ERROR", "标签太多", 400));
    await act(async () => retryMemoOutboxItem(clientId));
    expect(mockedText).toHaveBeenCalledTimes(2);
    expect(probe.current[0]?.failedMessage).toBe("标签太多");

    mockedText.mockImplementation(async (input) => memoOf(input.text));
    await act(async () => retryMemoOutboxItem(clientId));
    expect(mockedText).toHaveBeenCalledTimes(3);
    expect(probe.current).toEqual([]);
    expect(await backend.getAll('["memo-outbox","stu-a"')).toEqual([]);
  });

  it("同账号一轮补传在途时点重试：等这一轮结束后再来一轮，被重试那条真的重传", async () => {
    await bindMemoOutboxAccount("stu-a", clients);
    const probe = queueProbe();
    let releaseY: (memo: Memo) => void = () => {};
    mockedText.mockImplementation((input) => {
      if (input.text === "X") {
        return Promise.reject(new ApiError("VALIDATION_ERROR", "标签太多", 400));
      }
      return new Promise<Memo>((resolve) => {
        releaseY = resolve;
      });
    });
    let xId = "";
    await act(async () => {
      xId = await enqueueMemo({ ...TEXT_INPUT, text: "X" });
      await enqueueMemo({ ...TEXT_INPUT, text: "Y" });
    });
    await act(async () => Promise.resolve());
    expect(probe.current.find((it) => it.text === "X")?.failedMessage).toBe("标签太多");
    expect(mockedText).toHaveBeenCalledTimes(2);

    mockedText.mockImplementation(async (input) => memoOf(input.text));
    let retryDone = false;
    await act(async () => {
      void retryMemoOutboxItem(xId).then(() => {
        retryDone = true;
      });
      await Promise.resolve();
    });
    expect(probe.current.find((it) => it.text === "X")?.failedMessage).toBeUndefined();
    expect(mockedText).toHaveBeenCalledTimes(2);
    expect(retryDone).toBe(false);

    await act(async () => releaseY(memoOf("Y")));
    await vi.waitFor(() => expect(retryDone).toBe(true));
    expect(mockedText).toHaveBeenCalledTimes(3);
    expect(mockedText.mock.calls[2]?.[0].text).toBe("X");
    expect(probe.current).toEqual([]);
  });
});

describe("memo-outbox：重新保存复用 clientId", () => {
  it("enqueueMemo 带 clientId：本机键与上传请求都用它（响应丢失后重发命中幂等键）", async () => {
    await bindMemoOutboxAccount("stu-a", clients);
    mockedText.mockImplementation(async (input) => memoOf(input.text));
    const clientId = "11111111-1111-4111-8111-111111111111";
    await act(async () => {
      await expect(enqueueMemo({ ...TEXT_INPUT, clientId })).resolves.toBe(clientId);
      await flushMemoOutbox();
    });
    expect(mockedText.mock.calls[0]?.[0].clientId).toBe(clientId);
  });
});

describe("memo-outbox：本机写入失败（#104-02）", () => {
  it.each([
    ["上传网络失败：拒绝且不留内存/本机条目", "reject", new MemoNetworkError(), /本机保存失败/],
    [
      "上传被业务拒绝：拒绝信息带服务端说明",
      "reject",
      new ApiError("VALIDATION_ERROR", "正文超过 5000 字", 400),
      /正文超过 5000 字/,
    ],
    ["上传成功：正常返回并触发 onMemoSynced", "resolve", null, null],
  ] as const)("本机写不进时 %s", async (_label, outcome, err, expectedError) => {
    installMemoOutboxBackendForTest(brokenSetBackend(backend));
    await bindMemoOutboxAccount("stu-a", clients);
    if (outcome === "reject") mockedText.mockRejectedValue(err);
    else mockedText.mockImplementation(async (input) => memoOf(input.text));

    const synced: Memo[] = [];
    const off = onMemoSynced((memo) => synced.push(memo));
    const probe = queueProbe();
    try {
      await act(async () => {
        if (outcome === "reject" && expectedError !== null) {
          await expect(enqueueMemo(TEXT_INPUT)).rejects.toThrow(expectedError);
        } else {
          await expect(enqueueMemo(TEXT_INPUT)).resolves.toEqual(expect.any(String));
        }
      });
      expect(mockedText).toHaveBeenCalledTimes(1);
      expect(probe.current).toEqual([]);
      expect(await backend.getAll('["memo-outbox"')).toEqual([]);
      expect(synced.map((m) => m.text)).toEqual(outcome === "resolve" ? ["第一条"] : []);
    } finally {
      off();
    }
  });
});

describe("memo-outbox：账号切换交错（#104-01）", () => {
  it("未绑定账号时拒绝入队（不落到 null 账号键下）", async () => {
    await expect(enqueueMemo(TEXT_INPUT)).rejects.toThrow(/登录/);
    expect(await backend.getAll('["memo-outbox"')).toEqual([]);
  });

  it("本机写入挂起期间换账号：条目留在旧账号键下，不进新账号队列、不以新账号上传", async () => {
    const gated = gatedSetBackend(backend);
    installMemoOutboxBackendForTest(gated.backend);
    await bindMemoOutboxAccount("stu-a", clients);
    mockedText.mockImplementation(async (input) => memoOf(input.text));
    const probe = queueProbe();

    await act(async () => {
      const pending = enqueueMemo(TEXT_INPUT);
      await bindMemoOutboxAccount("stu-b", clients);
      gated.release();
      await pending;
      await flushMemoOutbox();
    });
    expect(probe.current).toEqual([]);
    expect(mockedText).not.toHaveBeenCalled();
    expect(await backend.getAll('["memo-outbox","stu-b"')).toEqual([]);
    expect(await backend.getAll('["memo-outbox","stu-a"')).toHaveLength(1);

    await act(async () => {
      await bindMemoOutboxAccount("stu-a", clients);
      await flushMemoOutbox();
    });
    expect(mockedText).toHaveBeenCalledTimes(1);
    expect(mockedText.mock.calls[0]?.[0].text).toBe("第一条");
  });

  it("补传在途时换账号：成功结果不通知、不动新队列，只清旧账号的本机键", async () => {
    await bindMemoOutboxAccount("stu-a", clients);
    let finishUpload: (memo: Memo) => void = () => {};
    mockedText.mockImplementationOnce(
      () =>
        new Promise<Memo>((resolve) => {
          finishUpload = resolve;
        }),
    );
    const synced: Memo[] = [];
    const off = onMemoSynced((memo) => synced.push(memo));
    const probe = queueProbe();
    await act(async () => {
      await enqueueMemo(TEXT_INPUT);
      await bindMemoOutboxAccount("stu-b", clients);
      finishUpload(memoOf("第一条"));
      await flushMemoOutbox();
    });
    expect(synced).toEqual([]);
    expect(probe.current).toEqual([]);
    expect(await backend.getAll('["memo-outbox","stu-a"')).toEqual([]);
    off();
  });

  it("补传在途时换账号：业务拒绝只标到旧账号的本机键，新账号队列不受影响", async () => {
    await bindMemoOutboxAccount("stu-a", clients);
    let failUpload: (err: unknown) => void = () => {};
    mockedText.mockImplementationOnce(
      () =>
        new Promise<Memo>((_resolve, reject) => {
          failUpload = reject;
        }),
    );
    const probe = queueProbe();
    await act(async () => {
      await enqueueMemo(TEXT_INPUT);
      await bindMemoOutboxAccount("stu-b", clients);
      failUpload(new ApiError("VALIDATION_ERROR", "正文太长", 400));
      await flushMemoOutbox();
    });
    expect(probe.current).toEqual([]);
    expect(await backend.getAll('["memo-outbox","stu-b"')).toEqual([]);
    const stored = await backend.getAll('["memo-outbox","stu-a"');
    expect(stored).toHaveLength(1);
    expect((stored[0]?.[1] as { failedMessage?: string } | undefined)?.failedMessage).toBe(
      "正文太长",
    );
  });

  it("旧账号补传在途时新账号 bind：新账号的本机条目在旧一轮结束后自动补传", async () => {
    await bindMemoOutboxAccount("stu-b", clients);
    mockedText.mockRejectedValue(new MemoNetworkError());
    await enqueueMemo({ ...TEXT_INPUT, text: "乙的离线条目" });
    await flushMemoOutbox();
    expect(await backend.getAll('["memo-outbox","stu-b"')).toHaveLength(1);
    mockedText.mockReset();

    await bindMemoOutboxAccount("stu-a", clients);
    let finishUpload: (memo: Memo) => void = () => {};
    mockedText.mockImplementationOnce(
      () =>
        new Promise<Memo>((resolve) => {
          finishUpload = resolve;
        }),
    );
    await enqueueMemo({ ...TEXT_INPUT, text: "甲的在途条目" });
    mockedText.mockImplementation(async (input) => memoOf(input.text));
    const rebind = bindMemoOutboxAccount("stu-b", clients);
    finishUpload(memoOf("甲的在途条目"));
    await rebind;
    await flushMemoOutbox();
    expect(mockedText.mock.calls.map((call) => call[0].text)).toEqual([
      "甲的在途条目",
      "乙的离线条目",
    ]);
    expect(await backend.getAll('["memo-outbox","stu-b"')).toEqual([]);
  });
});

const sourceAttempt = crypto.randomUUID();
const sourceRevision = crypto.randomUUID();
const sourceReference = {
  kind: "question" as const,
  attemptId: sourceAttempt,
  questionId: "q2",
  surface: "attempt" as const,
  expectedQuestionRevisionId: sourceRevision,
};
const sourceAnchor = {
  kind: "question" as const,
  attemptId: sourceAttempt,
  questionId: "q2",
  label: "第 2 题",
};
const canonicalSource: LearningContext = {
  schemaVersion: 1,
  content: {
    courseId: null,
    unitId: null,
    lectureId: null,
    sectionId: null,
    questionId: "q2",
    titles: { course: null, unit: null, lecture: null },
  },
  session: {
    attemptId: sourceAttempt,
    questionRevisionId: sourceRevision,
    questionNo: 2,
    questionCount: 2,
    settlementSeq: null,
  },
  view: null,
  deviceId: null,
};

it("来源canonical仍在网络等待时已经本机入队，回执使用原题/真实设备/打开view", async () => {
  await bindMemoOutboxAccount("stu-a", clients);
  let resolve!: (context: LearningContext) => void;
  mockedResolve.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const sourceView = { surface: "attempt" as const, layout: "list", viewId: crypto.randomUUID() };
  const deviceId = crypto.randomUUID();
  mockedText.mockResolvedValueOnce(memoOf("第二题"));
  const clientId = await enqueueMemo({
    ...TEXT_INPUT,
    text: "第二题",
    anchor: sourceAnchor,
    reference: sourceReference,
    sourceDisplay: { questionNo: 2, questionCount: 2 },
    sourceView,
    deviceId,
    sourcePrincipal: "stu-a",
  });
  expect(mockedText).not.toHaveBeenCalled();
  expect(await backend.getAll('["memo-outbox","stu-a"')).toHaveLength(1);
  resolve(canonicalSource);
  await flushMemoOutbox();
  expect(mockedText).toHaveBeenCalledWith(
    expect.objectContaining({
      clientId,
      anchor: sourceAnchor,
      context: { ...canonicalSource, view: sourceView, deviceId },
      deviceId,
    }),
    "stu-a",
  );
});

it("expected revision不符保留原稿/原reference并拒绝静默重绑", async () => {
  await bindMemoOutboxAccount("stu-a", clients);
  mockedResolve.mockRejectedValueOnce(new ApiError("LEARNING_CONTEXT_STALE", "题目来源已变化", 409));
  const clientId = await enqueueMemo({ ...TEXT_INPUT, anchor: sourceAnchor, reference: sourceReference });
  await flushMemoOutbox();
  expect(mockedText).not.toHaveBeenCalled();
  const stored = await backend.getAll('["memo-outbox","stu-a"');
  expect(stored).toHaveLength(1);
  expect(stored[0]?.[1]).toMatchObject({
    clientId,
    reference: sourceReference,
    text: TEXT_INPUT.text,
    failedMessage: "题目来源已变化",
  });
});

it("已显示题序变化同样保留原稿，不能套新目录坐标", async () => {
  await bindMemoOutboxAccount("stu-a", clients);
  mockedResolve.mockResolvedValueOnce(canonicalSource);
  await enqueueMemo({
    ...TEXT_INPUT,
    anchor: sourceAnchor,
    reference: sourceReference,
    sourceDisplay: { questionNo: 1, questionCount: 2 },
  });
  await flushMemoOutbox();
  expect(mockedText).not.toHaveBeenCalled();
  expect(queueProbe().current[0]?.failedMessage).toContain("题目来源已变化");
});

it("旧来源404只回退旧anchor，缺失context必须省略而非null", async () => {
  await bindMemoOutboxAccount("stu-a", clients);
  mockedResolve.mockRejectedValueOnce(
    new ApiError("LEARNING_CONTEXT_NOT_FOUND", "来源不存在或不可见", 404),
  );
  mockedText.mockResolvedValueOnce(memoOf("第一条"));
  await enqueueMemo({ ...TEXT_INPUT, anchor: sourceAnchor, reference: sourceReference });
  await flushMemoOutbox();
  const body = mockedText.mock.calls[0]?.[0];
  expect(body?.anchor).toEqual(sourceAnchor);
  expect(Object.hasOwn(body ?? {}, "context")).toBe(false);
});

it("旧账号canonical迟到时不发送新账号请求，不把来源放进新队列", async () => {
  await bindMemoOutboxAccount("stu-a", clients);
  let resolve!: (context: LearningContext) => void;
  mockedResolve.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  await enqueueMemo({
    ...TEXT_INPUT,
    anchor: sourceAnchor,
    reference: sourceReference,
    sourcePrincipal: "stu-a",
  });
  await bindMemoOutboxAccount("stu-b", clients);
  resolve(canonicalSource);
  await flushMemoOutbox();
  expect(mockedText).not.toHaveBeenCalled();
  expect(await backend.getAll('["memo-outbox","stu-a"')).toHaveLength(1);
  expect(await backend.getAll('["memo-outbox","stu-b"')).toEqual([]);
  await expect(enqueueMemo({ ...TEXT_INPUT, sourcePrincipal: "stu-a" })).rejects.toThrow(
    "账号已变化",
  );
});

it("媒体补传携带入队时真实context，不借用当前阅读源", async () => {
  await bindMemoOutboxAccount("stu-a", clients);
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
  mockedMedia.mockResolvedValueOnce(memoOf("图片"));
  await enqueueMemo({
    ...TEXT_INPUT,
    kind: "image",
    blob,
    anchor: sourceAnchor,
    context: canonicalSource,
  });
  await flushMemoOutbox();
  expect(mockedResolve).not.toHaveBeenCalled();
  expect(mockedMedia).toHaveBeenCalledWith(
    blob,
    expect.objectContaining({ anchor: sourceAnchor, context: canonicalSource }),
    "stu-a",
  );
});

it("A→B→A期间旧入队续体不能进入新A租约的内存队列", async () => {
  const gated = gatedSetBackend(backend);
  installMemoOutboxBackendForTest(gated.backend);
  await bindMemoOutboxAccount("stu-a", clients);
  const probe = queueProbe();
  const saving = enqueueMemo(TEXT_INPUT);
  await act(async () => {
    await bindMemoOutboxAccount("stu-b", { ...clients });
    await bindMemoOutboxAccount("stu-a", { ...clients });
    gated.release();
    await saving;
  });
  expect(probe.current).toHaveLength(0);
  expect(await backend.getAll(JSON.stringify(["memo-outbox", "stu-a"]).slice(0, -1))).toHaveLength(
    1,
  );
  expect(mockedText).not.toHaveBeenCalled();
});
