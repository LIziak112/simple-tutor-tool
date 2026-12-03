import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  aiPolicyOverrideDataSchema,
  aiStatusOkSchema,
  aiTeacherSettingsDataSchema,
  aiTaskListDataSchema,
  assignmentCreateOkSchema,
  attemptQuestionPublicSchema,
  importCommitOkSchema,
  studentRecordsDataSchema,
  studentQuickButtonsDataSchema,
  studentQuickButtonsPutRequestSchema,
  type AttemptQuestionPublic,
} from "@tutor/contract";
import { randomUUID } from "node:crypto";
import { MemoryRouter } from "react-router";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test/render-with-portal";
import {
  AiCompanionComposer,
  AiCompanionStatusPanel,
} from "./AiCompanionSession";
import {
  type AiSendController,
  useAiSendController,
} from "./use-ai-send-controller";
import { StudentQuickButtonsSection } from "./StudentQuickButtonsSection";
import {
  createV3RouteTestEnv,
  installV3FetchStub,
  type V3RouteTestEnv,
} from "./v3-route-test-env";

const teacherAiSettingsShellSchema = z.object({
  ok: z.literal(true),
  data: aiTeacherSettingsDataSchema,
});
const kvRowSchema = z.object({ value_json: z.string() });
const quickButtonsShellSchema = z.object({
  ok: z.literal(true),
  data: studentQuickButtonsDataSchema,
});
const bootstrapShellSchema = z.object({
  ok: z.literal(true),
  value: z.object({
    spec: z.object({
      nodes: z.array(
        z.object({
          nodeId: z.string().min(1),
          slots: z.array(
            z.object({
              itemRef: z
                .object({
                  itemId: z.string().min(1),
                  version: z.string().min(1),
                })
                .optional(),
            }),
          ),
        }),
      ),
    }),
    publicItems: z.array(
      z.object({
        itemId: z.string().min(1),
        version: z.string().min(1),
        publicPayload: z.unknown(),
      }),
    ),
  }),
});
const taskListShellSchema = z.object({
  ok: z.literal(true),
  data: aiTaskListDataSchema,
});
const attemptOpenShellSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    attemptId: z.uuid(),
    runId: z.string().min(1),
  }),
});
const studentRecordsShellSchema = z.object({
  ok: z.literal(true),
  data: studentRecordsDataSchema,
});

const FORMAL_STUDENT_ID = "11111111-1111-4111-8111-111111111111";

const FORMAL_AI_MARKDOWN = `---
kind: practice
unit: formal_ai_ui
title: Formal AI UI
---

::::question{id=formal_ai_ui_q1 type=choice difficulty=2 knowledge="algebra"}
What is 2 + 2?
- [x] 4
- [ ] 5
::::
`;

const capturedFormalSend: { send: AiSendController | null } = { send: null };

function FormalAiHarness({
  attemptId,
  question,
}: {
  attemptId: string;
  question: AttemptQuestionPublic;
}) {
  const send = useAiSendController({
    attemptId,
    questions: [question],
    isHandwritten: () => false,
    surfaceOf: () => null,
    flush: async () => {},
    titleOf: () => "Formal AI UI",
    active: true,
    materials: { annotation: false, paper: false },
  });
  capturedFormalSend.send = send;
  return (
    <>
      <AiCompanionStatusPanel send={send} settingsHref="/s/settings/ai" />
      <AiCompanionComposer
        send={send}
        paperLabel="草稿"
        materials={{ annotation: false, paper: false }}
      />
    </>
  );
}

function renderFormalAiHarness(
  queryClient: QueryClient,
  attemptId: string,
  question: AttemptQuestionPublic,
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <FormalAiHarness attemptId={attemptId} question={question} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function renderWithClient(element: React.ReactElement, client: QueryClient) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{element}</MemoryRouter>
    </QueryClientProvider>,
  );
}

let env: V3RouteTestEnv;
let client: QueryClient | undefined;

beforeEach(async () => {
  env = await createV3RouteTestEnv(["student-route", FORMAL_STUDENT_ID]);
});

afterEach(() => {
  client?.clear();
  client = undefined;
  capturedFormalSend.send = null;
  env.close();
  vi.unstubAllGlobals();
});

function newClient(): QueryClient {
  client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return client;
}

async function setupFormalAttempt(
  studentId: string,
  studentCookie: string,
): Promise<{
  readonly attemptId: string;
  readonly question: AttemptQuestionPublic;
}> {
  const importedResponse = await env.app.request("/api/teacher/import/commit", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: env.teacherCookie,
    },
    body: JSON.stringify({ markdown: FORMAL_AI_MARKDOWN }),
  });
  expect(importedResponse.status).toBe(200);
  const imported = importCommitOkSchema.parse(await importedResponse.json()).data;
  const unit = imported.units[0];
  if (unit === undefined) throw new Error("Formal AI UI fixture unit is missing");

  const assignmentResponse = await env.app.request(
    "/api/teacher/assignments",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: env.teacherCookie,
      },
      body: JSON.stringify({
        operationId: randomUUID(),
        unitIds: [unit.id],
        studentIds: [studentId],
        unitGrouping: "merged",
        allowPerQuestionFeedback: false,
        allowRedo: false,
      }),
    },
  );
  const assignmentBody: unknown = await assignmentResponse.json();
  expect(
    assignmentResponse.status,
    JSON.stringify(assignmentBody),
  ).toBe(201);
  const assignment = assignmentCreateOkSchema.parse(
    assignmentBody,
  ).data.assignments[0];
  if (assignment === undefined) {
    throw new Error("Formal AI UI fixture assignment is missing");
  }

  const attemptResponse = await env.app.request(
    `/api/student/assignments/${assignment.id}/attempt`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: studentCookie,
      },
      body: JSON.stringify({}),
    },
  );
  expect(attemptResponse.status).toBe(200);
  const attempt = attemptOpenShellSchema.parse(
    await attemptResponse.json(),
  ).data;
  const recordsResponse = await env.app.request("/api/student/records", {
    headers: { cookie: studentCookie },
  });
  expect(recordsResponse.status).toBe(200);
  const record = studentRecordsShellSchema.parse(
    await recordsResponse.json(),
  ).data.records[0];
  if (record === undefined) {
    throw new Error("Formal AI UI fixture learning record is missing");
  }
  const bootstrapResponse = await env.app.request(
    `/api/kernel/runs/${attempt.runId}/bootstrap`,
    {
      headers: { cookie: studentCookie, "x-portal": "student" },
    },
  );
  expect(bootstrapResponse.status).toBe(200);
  const bootstrap = bootstrapShellSchema.parse(
    await bootstrapResponse.json(),
  ).value;
  const node = bootstrap.spec.nodes[0];
  if (node === undefined) throw new Error("Formal AI UI fixture node is missing");
  const itemRef = node.slots.find((slot) => slot.itemRef !== undefined)?.itemRef;
  if (itemRef === undefined) {
    throw new Error("Formal AI UI fixture item reference is missing");
  }
  const publicItem = bootstrap.publicItems.find(
    (item) =>
      item.itemId === itemRef.itemId && item.version === itemRef.version,
  );
  if (publicItem === undefined) {
    throw new Error("Formal AI UI fixture public item is missing");
  }
  return {
    attemptId: record.attemptId,
    question: attemptQuestionPublicSchema.parse({
      ...z.object({}).passthrough().parse(publicItem.publicPayload),
      id: node.nodeId,
      questionRevisionId: `${attempt.runId}:${node.nodeId}:${itemRef.itemId}@${itemRef.version}`,
    }),
  };
}

describe("v3 真实路由联调（AI 设置）", { timeout: 30_000 }, () => {
  it("教师 AI 设置按正式契约默认读取，部分更新与 KV 一致", async () => {
    const settings = "/api/teacher/ai/settings";
    const headers = { "content-type": "application/json", cookie: env.teacherCookie };
    const initial = teacherAiSettingsShellSchema.parse(
      await (await env.app.request(settings, { headers })).json(),
    ).data;
    expect(initial).toMatchObject({ defaultMode: "open_study", promptsGuided: null });

    const save = async (body: object) => teacherAiSettingsShellSchema.parse(
      await (await env.app.request(settings, {
        method: "PUT", headers, body: JSON.stringify(body),
      })).json(),
    ).data;
    const first = await save({ defaultMode: "guided_only", baseUpdatedAt: initial.updatedAt });
    const second = await save({ promptsGuided: "合成模板", baseUpdatedAt: first.updatedAt });
    expect(second).toMatchObject({ defaultMode: "guided_only", promptsGuided: "合成模板" });

    const row = kvRowSchema.parse(env.db.prepare(
      `SELECT value_json FROM host_kv_prefs
       WHERE namespace_id = ? AND scope_id = '__ns__' AND pref_key = 'ai_settings'`,
    ).get(env.namespaceId));
    expect(aiTeacherSettingsDataSchema.parse(JSON.parse(row.value_json))).toEqual(second);
    const refetched = await env.app.request(settings, { headers });
    expect(teacherAiSettingsShellSchema.parse(await refetched.json()).data).toEqual(second);
  });

  it("历史局部设置可以读回，无效存量数据采用仅完成后可用", async () => {
    const writeLegacy = env.db.prepare(
      `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
       VALUES (?, '__ns__', 'ai_settings', ?, '2026-11-18T00:00:00.000Z')
       ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json=excluded.value_json`,
    );
    const read = async () => teacherAiSettingsShellSchema.parse(
      await (await env.app.request("/api/teacher/ai/settings", {
        headers: { cookie: env.teacherCookie },
      })).json(),
    ).data;
    writeLegacy.run(env.namespaceId, JSON.stringify({ promptsGuided: "历史模板" }));
    expect(await read()).toMatchObject({ defaultMode: "open_study", promptsGuided: "历史模板" });
    for (const invalid of [{ unknown: true }, { promptsGuided: 4 }, { defaultMode: "unknown" }]) {
      writeLegacy.run(env.namespaceId, JSON.stringify(invalid));
      expect((await read()).defaultMode).toBe("post_submit_only");
    }

    for (const defaultMode of ["open_study", "guided_only", "post_submit_only"]) {
      writeLegacy.run(env.namespaceId, JSON.stringify({
        allowStudentAi: false, defaultMode, promptsOpen: "原开放模板",
      }));
      expect(await read()).toMatchObject({
        defaultMode: "post_submit_only", promptsOpen: "原开放模板",
      });
    }

    writeLegacy.run(env.namespaceId, JSON.stringify({
      allowStudentAi: false, defaultMode: "open_study", promptsOpen: "原开放模板",
    }));
    const save = async (changes: object) => teacherAiSettingsShellSchema.parse(
      await (await env.app.request("/api/teacher/ai/settings", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie: env.teacherCookie },
        body: JSON.stringify(changes),
      })).json(),
    ).data;
    const promptsOnly = await save({
      promptsGuided: "新版启发模板", baseUpdatedAt: (await read()).updatedAt,
    });
    expect(promptsOnly).toMatchObject({
      defaultMode: "post_submit_only", promptsOpen: "原开放模板", promptsGuided: "新版启发模板",
    });
    const enabled = await save({ defaultMode: "open_study", baseUpdatedAt: promptsOnly.updatedAt });
    expect(enabled).toMatchObject({
      defaultMode: "open_study", promptsOpen: "原开放模板", promptsGuided: "新版启发模板",
    });
    expect(await read()).toEqual(enabled);
  });

  it("教师设置拒绝学生会话，本班学生覆盖返回正式回执", async () => {
    const studentCookie = env.studentCookie("student-route");
    expect((await env.app.request("/api/teacher/ai/settings", {
      headers: { cookie: studentCookie },
    })).status).toBe(401);

    const path = "/api/teacher/students/student-route/ai-policy";
    const headers = { "content-type": "application/json", cookie: env.teacherCookie };
    const response = await env.app.request(path, {
      method: "PUT", headers, body: JSON.stringify({ mode: "post_submit_only" }),
    });
    const contract = z.object({ ok: z.literal(true), data: aiPolicyOverrideDataSchema });
    const saved = contract.parse(await response.json()).data;
    expect(saved).toEqual({
      mode: "post_submit_only", resolution: { usable: false, reason: "student_closed" },
    });
    expect(contract.parse(await (await env.app.request(path, { headers })).json()).data).toEqual(saved);
  });
});

describe("v3 真实路由联调（学生快捷按钮）", { timeout: 30_000 }, () => {
  it("默认四项不物化 → 界面保存真实 KV → 删光空组墓碑不回填", async () => {
    const studentCookie = env.studentCookie("student-route");
    installV3FetchStub(env, studentCookie);
    renderWithClient(<StudentQuickButtonsSection />, newClient());

    expect(await screen.findByLabelText("第 1 项按钮名称")).toHaveValue(
      "启发下一步",
    );
    expect(
      env.db
        .prepare(
          `SELECT value_json FROM host_kv_prefs
           WHERE namespace_id = ? AND scope_id = ? AND pref_key = 'student_ai_quick_buttons'`,
        )
        .get(env.namespaceId, "student-route"),
    ).toBeUndefined();

    fireEvent.change(screen.getByLabelText("第 1 项按钮名称"), {
      target: { value: "联调按钮" },
    });
    fireEvent.click(screen.getByLabelText("第 2 项启用"));
    fireEvent.click(screen.getByRole("button", { name: "保存快捷按钮" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("更改已保存"),
    );

    const savedRow = kvRowSchema.parse(
      env.db
        .prepare(
          `SELECT value_json FROM host_kv_prefs
           WHERE namespace_id = ? AND scope_id = ? AND pref_key = 'student_ai_quick_buttons'`,
        )
        .get(env.namespaceId, "student-route"),
    );
    const saved = studentQuickButtonsPutRequestSchema.parse({
      buttons: JSON.parse(savedRow.value_json),
    });
    expect(saved.buttons.map((button) => button.name)).toEqual([
      "联调按钮",
      "查当前步骤",
      "讲核心概念",
      "完整拆解",
    ]);
    expect(saved.buttons[1]?.enabled).toBe(false);

    for (let index = 4; index >= 1; index -= 1) {
      fireEvent.click(screen.getByLabelText(`第 ${index} 项删除`));
    }
    fireEvent.click(screen.getByRole("button", { name: "保存快捷按钮" }));
    expect(
      await screen.findByText(/没有快捷按钮也可以直接输入问题/u),
    ).toBeInTheDocument();

    const refetch = await env.app.request("/api/student/ai/quick-buttons", {
      headers: { cookie: studentCookie },
    });
    expect(
      quickButtonsShellSchema.parse(await refetch.json()).data.buttons,
    ).toEqual([]);
  });
});

describe("v3 真实路由联调（正式 AI 任务）", { timeout: 30_000 }, () => {
  it("真实控制器读取题级状态并通过正式 POST 加入 MCP 求助队列", async () => {
    const studentCookie = env.studentCookie(FORMAL_STUDENT_ID);
    const formal = await setupFormalAttempt(FORMAL_STUDENT_ID, studentCookie);
    const connectionResponse = await env.app.request(
      "/api/student/ai/connections",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: studentCookie,
        },
        body: JSON.stringify({ channel: "mcp", isDefault: true }),
      },
    );
    expect(connectionResponse.status).toBe(201);

    const statusResponse = await env.app.request(
      `/api/student/ai/status?attemptId=${encodeURIComponent(formal.attemptId)}&questionId=${encodeURIComponent(formal.question.id)}`,
      { headers: { cookie: studentCookie } },
    );
    const statusBody: unknown = await statusResponse.json();
    expect(statusResponse.status, JSON.stringify(statusBody)).toBe(200);
    aiStatusOkSchema.parse(statusBody);

    installV3FetchStub(env, studentCookie);
    renderFormalAiHarness(newClient(), formal.attemptId, formal.question);
    await act(async () => {
      capturedFormalSend.send?.bind(formal.question.id);
    });

    expect(await screen.findByText("默认：MCP 工具")).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("补充卡住的地方（可不填）"), {
      target: { value: "Why does this method work?" },
    });
    fireEvent.click(screen.getByRole("button", { name: "加入求助队列" }));
    expect(await screen.findByText("已加入求助队列")).toBeInTheDocument();

    const listResponse = await env.app.request(
      `/api/student/ai/tasks?attemptId=${encodeURIComponent(formal.attemptId)}&questionId=${encodeURIComponent(formal.question.id)}`,
      { headers: { cookie: studentCookie } },
    );
    expect(listResponse.status).toBe(200);
    const tasks = taskListShellSchema.parse(await listResponse.json()).data.tasks;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      attemptId: formal.attemptId,
      questionId: formal.question.id,
      question: "Why does this method work?",
      channel: "mcp",
      status: "created",
    });
  });
});
