import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  aiConnectionCreateDataSchema,
  aiConnectionDeleteDataSchema,
  aiConnectionListDataSchema,
  aiConnectionPatchDataSchema,
  aiTaskListDataSchema,
} from "@tutor/contract";
import { MemoryRouter } from "react-router";
import { z } from "zod";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { fireEvent, render, screen, waitFor } from "@/test/render-with-portal";
import { AiConnectionManager } from "./AiConnectionManager";
import {
  createV3RouteTestEnv,
  installV3FetchStub,
  type V3RouteTestEnv,
} from "@/test/v3-route-test-env";

const connectionRowSchema = z.object({
  id: z.string().min(1),
  base_url: z.string(),
  model_name: z.string(),
  api_key_ciphertext: z.string(),
});
const countRowSchema = z.object({ count: z.number().int().nonnegative() });
const connectionListShellSchema = z.object({
  ok: z.literal(true),
  data: aiConnectionListDataSchema,
});
const connectionCreateShellSchema = z.object({
  ok: z.literal(true),
  data: aiConnectionCreateDataSchema,
});
const connectionPatchShellSchema = z.object({
  ok: z.literal(true),
  data: aiConnectionPatchDataSchema,
});
const connectionDeleteShellSchema = z.object({
  ok: z.literal(true),
  data: aiConnectionDeleteDataSchema,
});
const taskListShellSchema = z.object({
  ok: z.literal(true),
  data: aiTaskListDataSchema,
});

function renderManager(client: QueryClient, search = "") {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/s/settings/ai${search}`]}>
        <AiConnectionManager />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

let env: V3RouteTestEnv;
const clients: QueryClient[] = [];

beforeEach(async () => {
  env = await createV3RouteTestEnv(["student-sai18-a", "student-sai18-b"]);
});

afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
  env.close();
  vi.unstubAllGlobals();
});

function newClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  return client;
}

function countConnections(): number {
  return countRowSchema.parse(
    env.db.prepare("SELECT COUNT(*) AS count FROM host_student_ai_connections").get(),
  ).count;
}

async function createConnection(cookie: string, body: unknown): Promise<Response> {
  return env.app.request("/api/student/ai/connections", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  });
}

describe("v3 真实路由联调（学生连接设置）", { timeout: 30_000 }, () => {
  it("创建、列表与更新严格匹配公开契约，MCP 明文只在首次凭证响应出现", async () => {
    const cookie = env.studentCookie("student-sai18-a");
    const createdResponse = await createConnection(cookie, {
      channel: "mcp",
      isDefault: true,
    });
    expect(createdResponse.status).toBe(201);
    const created = connectionCreateShellSchema.parse(
      await createdResponse.json(),
    ).data;
    expect(created.connection.channel).toBe("mcp");
    expect(created.connection).not.toHaveProperty("token");
    expect(created.credential?.token).toMatch(/^stai_/u);

    const listedResponse = await env.app.request(
      "/api/student/ai/connections",
      { headers: { cookie } },
    );
    expect(listedResponse.status).toBe(200);
    const listed = connectionListShellSchema.parse(
      await listedResponse.json(),
    ).data.connections;
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty("token");

    const patchedResponse = await env.app.request(
      `/api/student/ai/connections/${created.connection.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          channel: "mcp",
          isDefault: true,
          liveContextEnabled: true,
          resetToken: true,
        }),
      },
    );
    expect(patchedResponse.status).toBe(200);
    const patched = connectionPatchShellSchema.parse(
      await patchedResponse.json(),
    ).data;
    expect(patched.connection).toMatchObject({
      id: created.connection.id,
      channel: "mcp",
      isDefault: true,
      liveContextEnabled: true,
    });
    expect(patched.connection).not.toHaveProperty("token");
    expect(patched.credential?.token).toMatch(/^stai_/u);
    expect(patched.credential?.token).not.toBe(created.credential?.token);

    const relistedResponse = await env.app.request(
      "/api/student/ai/connections",
      { headers: { cookie } },
    );
    const relisted = connectionListShellSchema.parse(
      await relistedResponse.json(),
    ).data.connections;
    expect(relisted[0]).toMatchObject({
      id: created.connection.id,
      channel: "mcp",
      liveContextEnabled: true,
    });
    expect(relisted[0]).not.toHaveProperty("token");

    const deletedResponse = await env.app.request(
      `/api/student/ai/connections/${created.connection.id}`,
      { method: "DELETE", headers: { cookie, "sec-fetch-site": "same-origin" } },
    );
    expect(deletedResponse.status).toBe(200);
    expect(
      connectionDeleteShellSchema.parse(await deletedResponse.json()).data,
    ).toEqual({ id: created.connection.id });
  });

  it("空列表 → 界面创建 inapp 密文落库 → 指纹回显 → 硬删除", async () => {
    const cookie = env.studentCookie("student-sai18-a");
    installV3FetchStub(env, cookie);
    renderManager(newClient());

    expect(await screen.findByText(/尚未配置 AI 连接/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "新增连接" }));
    fireEvent.click(
      screen.getByRole("checkbox", { name: "我已了解数据外发说明" }),
    );
    fireEvent.change(screen.getByLabelText("接口地址"), {
      target: { value: "https://api.example.com/v1" },
    });
    fireEvent.change(screen.getByLabelText("模型名称"), {
      target: { value: "glm-4" },
    });
    fireEvent.change(screen.getByLabelText("API Key"), {
      target: { value: "sk-route-secret-plain" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存连接" }));

    await waitFor(() =>
      expect(screen.getByText(/连接已保存/u)).toBeInTheDocument(),
    );
    expect(await screen.findByText(/api\.example\.com/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看配置" }));
    expect(screen.getByText(/已保存 · 指纹/u)).toBeInTheDocument();
    expect(screen.queryByText(/sk-route-secret-plain/u)).not.toBeInTheDocument();

    const row = connectionRowSchema.parse(
      env.db
        .prepare(
          "SELECT id, base_url, model_name, api_key_ciphertext FROM host_student_ai_connections LIMIT 1",
        )
        .get(),
    );
    expect(row.base_url).toBe("https://api.example.com/v1");
    expect(row.model_name).toBe("glm-4");
    expect(row.api_key_ciphertext).not.toContain("sk-route-secret-plain");

    fireEvent.click(screen.getByRole("button", { name: "删除连接" }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() =>
      expect(screen.getByText(/连接已删除/u)).toBeInTheDocument(),
    );
    expect(countConnections()).toBe(0);
    expect(await screen.findByText(/尚未配置 AI 连接/u)).toBeInTheDocument();
  });

  it("link 默认位按当前 v3 持久形态回读，inapp 不伪造默认位", async () => {
    const cookie = env.studentCookie("student-sai18-a");
    expect(
      (
        await createConnection(cookie, {
          channel: "inapp",
          baseUrl: "https://api.example.com/v1",
          model: "glm-4",
          apiKey: "sk-route-inapp",
          isDefault: true,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await createConnection(cookie, {
          channel: "link",
          isDefault: true,
          defaultValidHours: 24,
        })
      ).status,
    ).toBe(201);

    const response = await env.app.request("/api/student/ai/connections", {
      headers: { cookie },
    });
    const { connections } = connectionListShellSchema.parse(
      await response.json(),
    ).data;
    expect(connections).toHaveLength(2);
    expect(
      connections.filter((connection) => connection.isDefault),
    ).toHaveLength(1);
    expect(
      connections.find((connection) => connection.channel === "link")?.isDefault,
    ).toBe(true);
    expect(
      connections.find((connection) => connection.channel === "inapp")?.isDefault,
    ).toBe(false);
  });

  it("离线供应商返回可读诊断且连接密文不变", async () => {
    const cookie = env.studentCookie("student-sai18-a");
    expect(
      (
        await createConnection(cookie, {
          channel: "inapp",
          baseUrl: "https://ai-unreachable.invalid/v1",
          model: "glm-4",
          apiKey: "sk-route-dead",
        })
      ).status,
    ).toBe(201);
    const before = connectionRowSchema.parse(
      env.db
        .prepare(
          "SELECT id, base_url, model_name, api_key_ciphertext FROM host_student_ai_connections LIMIT 1",
        )
        .get(),
    );
    installV3FetchStub(env, cookie);
    renderManager(newClient());
    expect(
      await screen.findByText(/ai-unreachable\.invalid/u),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看配置" }));
    const offline = vi.spyOn(https, "request").mockImplementation(() => {
      throw new Error("Synthetic provider is offline");
    });
    syncBuiltinESMExports();
    try {
      fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
      expect(await screen.findByText(/连接测试未通过/u)).toBeInTheDocument();
      expect(await screen.findByText("测试未通过,暂不可用")).toBeInTheDocument();
      expect(offline).toHaveBeenCalledTimes(1);
    } finally {
      offline.mockRestore();
      syncBuiltinESMExports();
    }
    const after = connectionRowSchema.parse(
      env.db
        .prepare(
          "SELECT id, base_url, model_name, api_key_ciphertext FROM host_student_ai_connections LIMIT 1",
        )
        .get(),
    );
    expect(after).toEqual(before);
  });

  it("跨学生隔离：另一学生看不到连接，匿名请求返回 401", async () => {
    const cookieA = env.studentCookie("student-sai18-a");
    expect(
      (await createConnection(cookieA, { channel: "mcp" })).status,
    ).toBe(201);

    const cookieB = env.studentCookie("student-sai18-b");
    const isolated = await env.app.request("/api/student/ai/connections", {
      headers: { cookie: cookieB },
    });
    expect(
      connectionListShellSchema.parse(await isolated.json()).data.connections,
    ).toEqual([]);
    expect((await env.app.request("/api/student/ai/connections")).status).toBe(
      401,
    );
  });

  it("配置后返回原题且任务列表仍为空", async () => {
    const cookie = env.studentCookie("student-sai18-a");
    installV3FetchStub(env, cookie);
    const from = "/s/assignments/route-assignment?question=q-route";
    renderManager(newClient(), `?from=${encodeURIComponent(from)}`);
    fireEvent.click(await screen.findByRole("button", { name: "新增连接" }));
    fireEvent.click(
      screen.getByRole("checkbox", { name: "我已了解数据外发说明" }),
    );
    fireEvent.click(screen.getByRole("radio", { name: "MCP 工具" }));
    fireEvent.click(screen.getByRole("button", { name: "保存连接" }));
    const back = await screen.findByRole("link", { name: "返回原题" });
    expect(back).toHaveAttribute(
      "href",
      `/s/assignments/route-assignment?question=${encodeURIComponent("q-route")}`,
    );

    const tasks = await env.app.request("/api/student/ai/tasks", {
      headers: { cookie },
    });
    expect(taskListShellSchema.parse(await tasks.json()).data.tasks).toEqual([]);
  });
});
