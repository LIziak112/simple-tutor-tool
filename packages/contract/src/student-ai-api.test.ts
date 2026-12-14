import { expect, it } from "vitest";
import {
  AI_BATCH_MAX_QUESTIONS,
  AI_QUESTION_MAX_CHARS,
  AI_REPLY_MAX_CHARS,
} from "./student-ai";
import {
  aiConnectionCreateDataSchema,
  aiConnectionCreateRequestSchema,
  aiConnectionPatchRequestSchema,
} from "./ai-connection-api.ts";
import {
  aiBatchCreateDataSchema,
  aiBatchCreateItemResultSchema,
  aiBatchCreateOkSchema,
  aiBatchReviewCreateRequestSchema,
  aiMaterialUploadReceiptDataSchema,
  aiMcpSubmitReplyRequestSchema,
  aiStatusQuerySchema,
  aiTaskCreateRequestSchema,
  aiTaskFollowupRequestSchema,
  aiTaskListDataSchema,
  aiTaskListQuerySchema,
  aiTaskShareRequestSchema,
  aiTaskUpdatePendingRequestSchema,
} from "./student-ai-api.ts";
import { escapeCsvCell } from "./lite.ts";
import { aiHelpQuestionFactsSchema } from "./student-ai.ts";
import { teacherAttemptAiHelpDataSchema } from "./teacher-ai-records-api.ts";

/**
 * SAI-03 API 契约测试（B00 §4.2 API 表）：
 * 学生端请求全部 strict——伪造 effectiveMode/teacherId/questionId（追问拼他题）
 * 一律整体拒绝；分页游标是不透明字符串，不接受任意查询结构。
 */

const inappConnection = {
  id: "3e4f5a6b-0000-4000-8000-cccccccccccc",
  channel: "inapp",
  baseUrl: "https://api.example.com/v1",
  model: "glm-4.7",
  keyFingerprint: "ab12cd34",
  imageCapability: "unknown",
  isDefault: true,
  verifyStatus: "unverified",
  verifiedAt: null,
  createdAt: "2026-10-15T08:00:00.000Z",
  updatedAt: "2026-10-15T08:00:00.000Z",
};

it("状态查询 strict：缺参拒绝、越权字段拒绝", () => {
  expect(
    aiStatusQuerySchema.safeParse({
      attemptId: "5a6b7c8d-0000-4000-8000-eeeeeeeeeeee",
      questionId: "unit-a-q1",
    }).success,
  ).toBe(true);
  expect(
    aiStatusQuerySchema.safeParse({ questionId: "unit-a-q1" }).success,
  ).toBe(false);
  expect(
    aiStatusQuerySchema.safeParse({
      attemptId: "5a6b7c8d-0000-4000-8000-eeeeeeeeeeee",
      questionId: "unit-a-q1",
      effectiveMode: "open_study",
    }).success,
  ).toBe(false);
});

it("任务创建：问题必填限长、材料偏好三类、幂等键必填、越权字段拒绝", () => {
  const base = {
    attemptId: "5a6b7c8d-0000-4000-8000-eeeeeeeeeeee",
    questionId: "unit-a-q1",
    question: "这一步为什么错了？",
    channel: "inapp",
    materials: { annotation: true, draft: true, formalInk: false },
    mutationId: "mut-0001",
  };
  expect(aiTaskCreateRequestSchema.parse(base).mutationId).toBe("mut-0001");
  // 快捷按钮来源可选回显
  expect(
    aiTaskCreateRequestSchema.parse({ ...base, quickButtonId: "check-steps" })
      .quickButtonId,
  ).toBe("check-steps");
  expect(
    aiTaskCreateRequestSchema.safeParse({ ...base, question: "   " }).success,
  ).toBe(false);
  expect(
    aiTaskCreateRequestSchema.safeParse({
      ...base,
      question: "问".repeat(AI_QUESTION_MAX_CHARS + 1),
    }).success,
  ).toBe(false);
  expect(
    aiTaskCreateRequestSchema.safeParse({ ...base, teacherId: "t-1" }).success,
  ).toBe(false);
  expect(
    aiTaskCreateRequestSchema.safeParse({ ...base, mutationId: undefined })
      .success,
  ).toBe(false);
});

it("待处理任务更新：question 可选但非空白、越权字段拒绝", () => {
  expect(aiTaskUpdatePendingRequestSchema.parse({}).question).toBeUndefined();
  expect(
    aiTaskUpdatePendingRequestSchema.parse({ question: "换个问法" }).question,
  ).toBe("换个问法");
  expect(
    aiTaskUpdatePendingRequestSchema.safeParse({ question: "   " }).success,
  ).toBe(false);
  expect(
    aiTaskUpdatePendingRequestSchema.safeParse({
      question: "问".repeat(AI_QUESTION_MAX_CHARS + 1),
    }).success,
  ).toBe(false);
  // strict：自报归属/策略字段整体拒绝（身份恒取会话）
  expect(
    aiTaskUpdatePendingRequestSchema.safeParse({
      question: "换个问法",
      studentId: "s-1",
    }).success,
  ).toBe(false);
  expect(
    aiTaskUpdatePendingRequestSchema.safeParse({
      question: "换个问法",
      materials: { annotation: true, draft: false, formalInk: false },
    }).success,
  ).toBe(false);
});

it("同题追问绑定父任务，不能把另一题 ID 合法拼入", () => {
  expect(
    aiTaskFollowupRequestSchema.parse({
      question: "那第三步呢？",
      mutationId: "followup-mut-1",
    }).question,
  ).toBe("那第三步呢？");
  // 追问幂等键与创建同强度必填（网络重试不产生重复追问）
  expect(
    aiTaskFollowupRequestSchema.safeParse({ question: "那第三步呢？" }).success,
  ).toBe(false);
  expect(
    aiTaskFollowupRequestSchema.safeParse({
      question: "那第三步呢？",
      mutationId: "followup-mut-1",
      questionId: "unit-a-q2",
    }).success,
  ).toBe(false);
  expect(
    aiTaskFollowupRequestSchema.safeParse({
      question: "那第三步呢？",
      mutationId: "followup-mut-1",
      attemptId: "00000000-0000-4000-8000-000000000000",
    }).success,
  ).toBe(false);
  expect(
    aiTaskFollowupRequestSchema.safeParse({
      question: "",
      mutationId: "followup-mut-1",
    }).success,
  ).toBe(false);
});

it("票据有效期不在 schema 固化默认（连接偏好回退），上限 72h 越界拒绝", () => {
  // 省略 = undefined：服务端按 link 连接 defaultValidHours 回退、无偏好才用 24h
  expect(aiTaskShareRequestSchema.parse({}).validHours).toBeUndefined();
  expect(aiTaskShareRequestSchema.parse({ validHours: 24 }).validHours).toBe(
    24,
  );
  expect(aiTaskShareRequestSchema.parse({ validHours: 72 }).validHours).toBe(
    72,
  );
  expect(aiTaskShareRequestSchema.safeParse({ validHours: 73 }).success).toBe(
    false,
  );
  expect(aiTaskShareRequestSchema.safeParse({ validHours: 0 }).success).toBe(
    false,
  );
});

it("SAI-23 全局队列：archived 过滤白名单与 origins 摘要挂载", () => {
  // archived 过滤：exclude=默认队列视图（隐藏已归档）/ only=已归档分组；
  // 缺省 undefined = 全部（既有单题历史调用方行为不变——归档不把对话记录
  // 从本题历史里抹掉）
  expect(aiTaskListQuerySchema.parse({ archived: "exclude" }).archived).toBe(
    "exclude",
  );
  expect(aiTaskListQuerySchema.parse({ archived: "only" }).archived).toBe(
    "only",
  );
  expect(aiTaskListQuerySchema.parse({}).archived).toBeUndefined();
  expect(aiTaskListQuerySchema.safeParse({ archived: "all" }).success).toBe(
    false,
  );
  // 列表 data 携带 origins：按任务 id 索引的来源摘要（缺省可省略——单题
  // 历史调用方不消费；全局队列消费方按需读取）
  const page = {
    tasks: [],
    nextCursor: null,
    origins: {
      "4f5a6b7c-0000-4000-8000-dddddddddddd": {
        sourceType: "wrong",
        attemptNo: 3,
        questionNo: 1,
        title: null,
        unitTitle: null,
        assignmentId: null,
        courseId: null,
        unitId: null,
        lectureId: null,
        attemptStatus: "graded",
        batch: null,
      },
    },
  };
  expect(aiTaskListDataSchema.parse(page).origins).toBeDefined();
  expect(
    aiTaskListDataSchema.parse({ tasks: [], nextCursor: null }).origins,
  ).toBeUndefined();
  // 摘要形状不对整体拒绝（strict 传递）
  expect(
    aiTaskListDataSchema.safeParse({
      tasks: [],
      nextCursor: null,
      origins: { "t-1": { sourceType: "exam" } },
    }).success,
  ).toBe(false);
});

it("任务列表游标为不透明字符串，不接受任意查询结构", () => {
  expect(
    aiTaskListQuerySchema.safeParse({
      attemptId: "5a6b7c8d-0000-4000-8000-eeeeeeeeeeee",
      status: "replied",
      limit: 20,
      cursor: "Y3JlYXRlZDoyMDI2LTAxLTAx",
    }).success,
  ).toBe(true);
  // 游标传对象/非法字符/超长均拒绝
  expect(
    aiTaskListQuerySchema.safeParse({ cursor: { offset: 5 } }).success,
  ).toBe(false);
  expect(
    aiTaskListQuerySchema.safeParse({ cursor: "not a cursor!!" }).success,
  ).toBe(false);
  expect(
    aiTaskListQuerySchema.safeParse({
      cursor: "x".repeat(200),
    }).success,
  ).toBe(false);
  // 查询结构 strict：未知字段与非法状态拒绝
  expect(
    aiTaskListQuerySchema.safeParse({ orderBy: "createdAt" }).success,
  ).toBe(false);
  expect(aiTaskListQuerySchema.safeParse({ status: "pending" }).success).toBe(
    false,
  );
  expect(aiTaskListQuerySchema.safeParse({ limit: 51 }).success).toBe(false);
});

it("MCP 写回必须带租约令牌；超长回信放行由服务端截断声明（§9）", () => {
  const reply = {
    taskId: "4f5a6b7c-0000-4000-8000-dddddddddddd",
    leaseToken: "lease-token-1",
    replyMarkdown: "第二步符号处理错了……",
  };
  expect(aiMcpSubmitReplyRequestSchema.parse(reply).leaseToken).toBe(
    "lease-token-1",
  );
  expect(
    aiMcpSubmitReplyRequestSchema.safeParse({ ...reply, leaseToken: undefined })
      .success,
  ).toBe(false);
  expect(
    aiMcpSubmitReplyRequestSchema.safeParse({ ...reply, replyMarkdown: "" })
      .success,
  ).toBe(false);
  // 超 32KiB 不在契约硬拒：服务端按 AI_REPLY_MAX_CHARS 截断并显式声明
  expect(
    aiMcpSubmitReplyRequestSchema.safeParse({
      ...reply,
      replyMarkdown: "字".repeat(AI_REPLY_MAX_CHARS + 1),
    }).success,
  ).toBe(true);
});

it("批量复盘逐题定位：1–30 题、幂等键必填、条目去重", () => {
  const item = {
    attemptId: "5a6b7c8d-0000-4000-8000-eeeeeeeeeeee",
    questionId: "unit-a-q1",
  };
  const base = {
    items: Array.from({ length: AI_BATCH_MAX_QUESTIONS }, (_, i) => ({
      ...item,
      questionId: `unit-a-q${i + 1}`,
    })),
    channel: "mcp",
    question: "请复盘这些错题",
    mutationId: "batch-mut-1",
  };
  expect(aiBatchReviewCreateRequestSchema.parse(base).items.length).toBe(
    AI_BATCH_MAX_QUESTIONS,
  );
  // 幂等键必填：误触重复提交只产生一批任务（需求 §8）
  expect(
    aiBatchReviewCreateRequestSchema.safeParse({
      ...base,
      mutationId: undefined,
    }).success,
  ).toBe(false);
  expect(
    aiBatchReviewCreateRequestSchema.safeParse({ ...base, items: [] }).success,
  ).toBe(false);
  expect(
    aiBatchReviewCreateRequestSchema.safeParse({
      ...base,
      items: [
        ...base.items,
        { attemptId: item.attemptId, questionId: "unit-a-q31" },
      ],
    }).success,
  ).toBe(false);
  // 同一 (attemptId, questionId) 重复出现拒绝，不静默合并
  expect(
    aiBatchReviewCreateRequestSchema.safeParse({
      ...base,
      items: [item, item],
    }).success,
  ).toBe(false);
  expect(
    aiBatchReviewCreateRequestSchema.safeParse({
      ...base,
      items: [{ ...item, effectiveMode: "open_study" }],
    }).success,
  ).toBe(false);
});

it("批量逐项结果：outcome 四态、strict 拒夹带，失败项不带任务 id", () => {
  const created = {
    attemptId: "5a6b7c8d-0000-4000-8000-eeeeeeeeeeee",
    questionId: "unit-a-q1",
    outcome: "created",
    taskId: "1c2d3e4f-0000-4000-8000-aaaaaaaaaaaa",
    error: null,
  };
  const failed = {
    attemptId: "5a6b7c8d-0000-4000-8000-eeeeeeeeeeee",
    questionId: "unit-a-q2",
    outcome: "failed",
    // 失败不携带任务 id：防把他人/未建行误标成功
    taskId: null,
    error: "该题已判对，无需复盘",
  };
  const data = {
    items: [created, failed],
    summary: { created: 1, alreadyExists: 0, paused: 0, failed: 1 },
  };
  expect(aiBatchCreateOkSchema.parse({ ok: true, data })).toEqual({
    ok: true,
    data,
  });
  // outcome 只认四态：批量创建 ≠ 已回复，「已回复」是回信交付的独立语义
  for (const outcome of ["replied", "queued", ""]) {
    expect(
      aiBatchCreateItemResultSchema.safeParse({ ...created, outcome }).success,
    ).toBe(false);
  }
  // 逐项与汇总都 strict：不夹带题面/答案/教师私注等任何投影外字段
  expect(
    aiBatchCreateDataSchema.safeParse({
      ...data,
      items: [{ ...created, stemMd: "题面" }],
    }).success,
  ).toBe(false);
  expect(
    aiBatchCreateDataSchema.safeParse({
      ...data,
      summary: { ...data.summary, replied: 0 },
    }).success,
  ).toBe(false);
});

it("材料上传回执逐项可定位并回报总字节", () => {
  const receipt = {
    materials: [
      {
        id: "1c2d3e4f-0000-4000-8000-aaaaaaaaaaaa",
        taskId: "2d3e4f5a-0000-4000-8000-bbbbbbbbbbbb",
        kind: "draft",
        pageIndex: 0,
        pixelWidth: 1440,
        pixelHeight: 2000,
        byteSize: 1024,
        hash: "a".repeat(64),
        state: "ready",
        missingReason: null,
      },
    ],
    totalBytes: 1024,
  };
  expect(aiMaterialUploadReceiptDataSchema.parse(receipt).totalBytes).toBe(
    1024,
  );
  expect(
    aiMaterialUploadReceiptDataSchema.safeParse({ ...receipt, totalBytes: -1 })
      .success,
  ).toBe(false);
});

it("连接创建响应：凭证只按首次明文形态出现且可空", () => {
  expect(
    aiConnectionCreateDataSchema.parse({
      connection: inappConnection,
      credential: null,
    }).credential,
  ).toBeNull();
  expect(
    aiConnectionCreateDataSchema.parse({
      connection: inappConnection,
      credential: { token: "once-only" },
    }).credential?.token,
  ).toBe("once-only");
  // 凭证 schema 不接受其他明文字段混入
  expect(
    aiConnectionCreateDataSchema.safeParse({
      connection: inappConnection,
      credential: { token: "t", apiKey: "k" },
    }).success,
  ).toBe(false);
});

it("连接写请求：inapp 明文 Key 只进写请求，mcp/link 无凭证入参，strict 拒绝越权", () => {
  // inapp 创建：明文 Key 是写请求唯一合法出现位置（响应只回指纹）
  const created = aiConnectionCreateRequestSchema.parse({
    channel: "inapp",
    baseUrl: "https://api.example.com/v1",
    model: "glm-4.7",
    apiKey: "sk-test",
  });
  expect(created.channel === "inapp" && created.apiKey).toBe("sk-test");
  // mcp/link 创建：token 服务端生成，无凭证入参
  expect(
    aiConnectionCreateRequestSchema.safeParse({ channel: "mcp" }).success,
  ).toBe(true);
  expect(
    aiConnectionCreateRequestSchema.safeParse({
      channel: "link",
      defaultValidHours: 48,
    }).success,
  ).toBe(true);
  // 创建请求不接受指纹/密文等响应侧字段
  expect(
    aiConnectionCreateRequestSchema.safeParse({
      channel: "inapp",
      baseUrl: "https://api.example.com/v1",
      model: "glm-4.7",
      apiKey: "sk-test",
      keyFingerprint: "ab12cd34",
    }).success,
  ).toBe(false);
  // patch：全部可选（缺省 = 不改）；不传 apiKey = 保持原 Key；越界有效期拒绝
  expect(
    aiConnectionPatchRequestSchema.safeParse({
      channel: "inapp",
      model: "glm-5",
    }).success,
  ).toBe(true);
  expect(
    aiConnectionPatchRequestSchema.safeParse({
      channel: "link",
      defaultValidHours: 73,
    }).success,
  ).toBe(false);
  expect(
    aiConnectionPatchRequestSchema.safeParse({
      channel: "mcp",
      token: "plaintext",
    }).success,
  ).toBe(false);
});

it("SAI-24 教师督学记录与单卷 AI 求助契约：事实摘要与对话轮次全部 strict，lite CSV 转义零 Zod", () => {
  const facts = aiHelpQuestionFactsSchema.parse({
    attemptId: "1c2d3e4f-0000-4000-8000-000000000001",
    questionId: "q-alpha",
    taskCount: 2,
    requested: true,
    requestedBeforeSubmit: true,
    queuedOnly: false,
    dispatched: true,
    dispatchedBeforeSubmit: true,
    replyReceived: true,
    repliedBeforeSubmit: true,
    platformOpened: true,
    platformOpenedBeforeSubmit: true,
    externalViewedUnknown: false,
    outboundStatusUnknown: false,
  });
  expect(facts.taskCount).toBe(2);
  const { taskCount: _dropped, ...partial } = facts;
  expect(aiHelpQuestionFactsSchema.safeParse(partial).success).toBe(false);
  expect(
    aiHelpQuestionFactsSchema.safeParse({ ...facts, gotHelp: true }).success,
  ).toBe(false);

  const aiHelp = teacherAttemptAiHelpDataSchema.parse({
    attemptId: facts.attemptId,
    runId: "run_w3a_1",
    questionId: "q-alpha",
    tasks: [
      {
        taskId: "2b3c4d5e-0000-4000-8000-000000000002",
        attemptId: facts.attemptId,
        questionId: "q-alpha",
        channel: "inapp",
        status: "replied",
        modeAtSend: "guided_only",
        beforeSubmit: true,
        categoryLabel: "思路引导",
        studentPromptMd: "这道题的思路是什么？",
        aiReplyMd: "先看定义域约束。",
        errorText: null,
        createdAt: "2026-10-15T08:00:00.000Z",
        completedAt: "2026-10-15T09:00:00.000Z",
        replyDeliveredAt: "2026-10-15T09:01:00.000Z",
        materials: [],
        turns: [
          {
            turnIndex: 1,
            categoryLabel: "思路引导",
            studentPromptMd: "这道题的思路是什么？",
            aiReplyMd: "先看定义域约束。",
            createdAt: "2026-10-15T08:00:00.000Z",
            completedAt: "2026-10-15T09:00:00.000Z",
          },
        ],
      },
    ],
  });
  expect(aiHelp.tasks[0]?.categoryLabel).toBe("思路引导");
  expect(
    teacherAttemptAiHelpDataSchema.safeParse({
      ...aiHelp,
      extraLeak: true,
    }).success,
  ).toBe(false);

  expect(escapeCsvCell("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
  expect(escapeCsvCell('  -1, "quote"')).toBe('"\'  -1, ""quote"""');
});
