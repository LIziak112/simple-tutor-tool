import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { StudentMeData } from "@tutor/contract";
import { StrictMode } from "react";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindLearnerSession,
  currentLearnerSession,
} from "@/lib/learner-session-epoch";
import { PortalHost } from "@/portals/PortalHost";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test/render-with-portal";
import StudentLinkLoginPage from "./StudentLinkLoginPage";
import StudentLoginPage from "./StudentLoginPage";

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (cause: Error) => void = () => {};
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const student = (id: string, displayName = id): StudentMeData => ({
  id,
  displayName,
  loginName: id,
  linkEnabled: true,
  passwordEnabled: false,
  accountKind: "class",
});
const A = student("11111111-1111-4111-8111-111111111111", "学生甲");
const B = student("22222222-2222-4222-8222-222222222222", "学生乙");
const shell = (data: unknown) =>
  new Response(JSON.stringify({ ok: true, data }), {
    headers: { "content-type": "application/json" },
  });
type LinkCall = {
  token: string;
  signal: AbortSignal | null | undefined;
  reply: ReturnType<typeof deferred<Response>>;
};
let links: LinkCall[];
let paths: string[];
function mount(
  token = "link-a",
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  }),
) {
  const router = createMemoryRouter(
    [
      { path: "/s/:token", element: <StudentLinkLoginPage /> },
      { path: "/s/home", element: <p>学生首页</p> },
      { path: "/away", element: <p>已离开入口</p> },
    ],
    { initialEntries: [`/s/${token}`] },
  );
  const view = render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  return { ...view, client, router };
}
async function ready(token: string) {
  await waitFor(() =>
    expect(links.some((call) => call.token === token)).toBe(true),
  );
}
async function answer(token: string, me: StudentMeData) {
  await act(async () => {
    for (const call of links.filter((item) => item.token === token))
      call.reply.resolve(shell(me));
  });
}
async function home() {
  expect(await screen.findByText("学生首页")).toBeVisible();
}

beforeEach(() => {
  links = [];
  paths = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        "http://localhost",
      );
      paths.push(url.pathname);
      if (url.pathname.startsWith("/api/public/s/")) {
        const reply = deferred<Response>();
        links.push({
          token: decodeURIComponent(url.pathname.split("/").at(-1) ?? ""),
          signal: init?.signal,
          reply,
        });
        // 故意允许取消后仍完成，验证入口门不能只依赖传输层配合。
        return reply.promise;
      }
      if (url.pathname.endsWith("/logout")) return shell(null);
      return shell({ assignments: [], courses: [], lectures: [] });
    }),
  );
});
afterEach(() => {
  bindLearnerSession(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("专属链接真实页面入口生命周期（StrictMode，真实RPC/fetch边界）", () => {
  it("同入口同token只发一个HTTP，第二setup接收延迟结果并只应用一次身份/预取", async () => {
    const { client } = mount();
    const applied = vi.spyOn(client, "setQueryData");
    await ready("link-a");
    expect(links).toHaveLength(1);
    expect(links[0]?.signal?.aborted).toBe(false);
    expect(screen.getByText("正在通过专属链接登录…")).toBeVisible();
    await answer("link-a", A);
    await home();
    expect(client.getQueryData(["student", "me"])).toEqual(A);
    expect(
      applied.mock.calls.filter(
        ([key]) => JSON.stringify(key) === '["student","me"]',
      ),
    ).toHaveLength(1);
    for (const path of ["assignments", "courses", "lectures"])
      expect(
        paths.filter((item) => item === `/api/student/${path}`),
      ).toHaveLength(1);
    expect(currentLearnerSession()?.studentId).toBe(A.id);
  });
  it("首次网络失败后人工retry确实发新请求，不复用失败结果", async () => {
    mount();
    await ready("link-a");
    await act(async () => {
      for (const call of links)
        call.reply.reject(new Error("fixture network failure"));
    });
    const retry = await screen.findByRole("button", { name: "重试" });
    const before = links.length;
    fireEvent.click(retry);
    await waitFor(() => expect(links).toHaveLength(before + 1));
    await answer("link-a", A);
    await home();
  });
  it("tokenA到B自动新兑换并abort A，晚A不得覆盖B身份、草稿或预取", async () => {
    const { client, router } = mount();
    await ready("link-a");
    await act(async () => {
      await router.navigate("/s/link-b");
    });
    await ready("link-b");
    expect(
      links
        .filter((call) => call.token === "link-a")
        .every((call) => call.signal?.aborted),
    ).toBe(true);
    await answer("link-b", B);
    await home();
    client.setQueryData(["student", "private-b"], { preserved: true });
    await answer("link-a", A);
    expect(client.getQueryData(["student", "me"])).toEqual(B);
    expect(client.getQueryData(["student", "private-b"])).toEqual({
      preserved: true,
    });
    expect(currentLearnerSession()?.studentId).toBe(B.id);
    for (const path of ["assignments", "courses", "lectures"])
      expect(
        paths.filter((item) => item === `/api/student/${path}`),
      ).toHaveLength(1);
  });
  it("A已在cancelQueries内等待时，B完成后晚A不得remove新B缓存或再绑定A", async () => {
    const { client, router } = mount();
    await ready("link-a");
    const cancelled = deferred<void>();
    const cancel = vi
      .spyOn(client, "cancelQueries")
      .mockImplementationOnce(() => cancelled.promise);
    await answer("link-a", A);
    await waitFor(() => expect(cancel).toHaveBeenCalled());
    await act(async () => {
      await router.navigate("/s/link-b");
    });
    await ready("link-b");
    await answer("link-b", B);
    await home();
    client.setQueryData(["student", "fresh-b"], { preserved: true });
    await act(async () => cancelled.resolve());
    expect(client.getQueryData(["student", "fresh-b"])).toEqual({
      preserved: true,
    });
    expect(client.getQueryData(["student", "me"])).toEqual(B);
    expect(currentLearnerSession()?.studentId).toBe(B.id);
  });
  it("真正卸载使在途请求失效，迟到结果不能向已离开入口写登录态", async () => {
    const view = mount();
    await ready("link-a");
    view.unmount();
    await answer("link-a", A);
    expect(links.every((call) => call.signal?.aborted)).toBe(true);
    expect(view.client.getQueryData(["student", "me"])).toBeUndefined();
  });
  it("真正卸载后同链接是新入口、新HTTP，旧完成不能替换新结果", async () => {
    const first = mount();
    await ready("link-a");
    first.unmount();
    const prior = [...links];
    const second = mount("link-a", first.client);
    await waitFor(() => expect(links.length).toBeGreaterThan(prior.length));
    const fresh = links.filter((call) => !prior.includes(call));
    expect(fresh).toHaveLength(1);
    await act(async () => {
      for (const call of fresh) call.reply.resolve(shell(B));
    });
    await home();
    await act(async () => {
      for (const call of prior) call.reply.resolve(shell(A));
    });
    expect(second.client.getQueryData(["student", "me"])).toEqual(B);
  });
  it("成功离开并清身份后同链接重新进入，不复用历史已完成会话", async () => {
    const first = mount();
    await ready("link-a");
    await answer("link-a", A);
    await home();
    first.unmount();
    first.client.clear();
    const before = links.length;
    const second = mount("link-a", first.client);
    await waitFor(() => expect(links).toHaveLength(before + 1));
    await act(async () => links.at(-1)?.reply.resolve(shell(B)));
    await home();
    expect(second.client.getQueryData(["student", "me"])).toEqual(B);
  });
});

it("真实宿主主体切换后完成链接登录，不因新端口再次兑换同token", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(["student", "me"], A);
  const router = createMemoryRouter(
    [
      {
        element: (
          <PortalHost>
            <Outlet />
          </PortalHost>
        ),
        children: [
          { path: "/s/:token", element: <StudentLinkLoginPage /> },
          { path: "/s/home", element: <p>学生首页</p> },
        ],
      },
    ],
    { initialEntries: ["/s/link-real-host"] },
  );
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  await ready("link-real-host");
  await answer("link-real-host", B);
  await home();
  expect(client.getQueryData(["student", "me"])).toEqual(B);
  expect(links).toHaveLength(1);
});
it("入口等待清理时外部主体已切换，不把旧兑换应用到新主体", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(["student", "me"], A);
  const gate = deferred<void>();
  const cancel = vi
    .spyOn(client, "cancelQueries")
    .mockImplementationOnce(() => gate.promise);
  const router = createMemoryRouter(
    [
      {
        element: (
          <PortalHost>
            <Outlet />
          </PortalHost>
        ),
        children: [
          { path: "/s/:token", element: <StudentLinkLoginPage /> },
          { path: "/s/home", element: <p>学生首页</p> },
        ],
      },
    ],
    { initialEntries: ["/s/link-external"] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await ready("link-external");
  await answer("link-external", A);
  await waitFor(() => expect(cancel).toHaveBeenCalled());
  await act(async () => {
    client.setQueryData(["student", "me"], B);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    gate.resolve();
  });
  expect(client.getQueryData(["student", "me"])).toEqual(B);
  expect(links).toHaveLength(1);
});

for (const change of ["B", "ABA", "same-id"] as const)
  it(`同事件${change}身份更新不被旧入口清理或覆盖`, async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    client.setQueryData(["student", "me"], A);
    const gate = deferred<void>();
    const cancel = vi
      .spyOn(client, "cancelQueries")
      .mockImplementationOnce(() => gate.promise);
    const router = createMemoryRouter(
      [
        {
          element: (
            <PortalHost>
              <Outlet />
            </PortalHost>
          ),
          children: [
            { path: "/s/:token", element: <StudentLinkLoginPage /> },
            { path: "/s/home", element: <p>学生首页</p> },
          ],
        },
      ],
      { initialEntries: ["/s/link-external"] },
    );
    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await ready("link-external");
    await answer("link-external", A);
    await waitFor(() => expect(cancel).toHaveBeenCalled());
    await act(async () => {
      client.setQueryData(["student", "me"], change === "same-id" ? A : B);
      if (change === "ABA") client.setQueryData(["student", "me"], A);
      client.setQueryData(["student", "current-private"], { preserved: true });
      gate.resolve();
    });

    expect(client.getQueryData(["student", "me"])).toEqual(
      change === "B" ? B : A,
    );
    expect(client.getQueryData(["student", "current-private"])).toEqual({
      preserved: true,
    });
    expect(links).toHaveLength(1);
  });

for (const change of ["A", "same-id", "ABA", "remove-readd"] as const)
  it(`本次提交后微任务${change}外部写不得导航或重兑`, async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    client.setQueryData(["student", "me"], A);
    let changed = false;
    const stop = client.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.action.type === "success" &&
        event.query.queryKey[0] === "student" &&
        event.query.queryKey[1] === "me" &&
        (event.query.state.data as StudentMeData)?.id === B.id &&
        !changed
      ) {
        changed = true;
        queueMicrotask(() => {
          if (change === "remove-readd")
            client.removeQueries({ queryKey: ["student", "me"], exact: true });
          if (change === "A" || change === "ABA")
            client.setQueryData(["student", "me"], A);
          if (change !== "A") client.setQueryData(["student", "me"], B);
        });
      }
    });
    const router = createMemoryRouter(
      [
        {
          element: (
            <PortalHost>
              <Outlet />
            </PortalHost>
          ),
          children: [
            { path: "/s/:token", element: <StudentLinkLoginPage /> },
            { path: "/s/home", element: <p>学生首页</p> },
          ],
        },
      ],
      { initialEntries: ["/s/postcommit"] },
    );
    const view = render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await ready("postcommit");
    await answer("postcommit", B);
    await waitFor(() => expect(changed).toBe(true));
    await act(async () => {
      await Promise.resolve();
    });
    expect(router.state.location.pathname).toBe("/s/postcommit");
    expect(links).toHaveLength(1);
    expect(client.getQueryData(["student", "me"])).toEqual(
      change === "A" ? A : B,
    );
    stop();
    view.unmount();
    client.clear();
  });

describe("冷启动空缓存 + 既有学生 Cookie 会话下的专属链接三段式回归复现", () => {
  it("有效专属链接冷启动时，既有会话 /api/student/me 回包不得掐断兑换报「账号或门户已变化」，应一次直达新学生首页", async () => {
    const meReply = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          "http://localhost",
        );
        paths.push(url.pathname);
        if (url.pathname === "/api/student/me") return meReply.promise;
        if (url.pathname.startsWith("/api/public/s/")) {
          const reply = deferred<Response>();
          links.push({
            token: decodeURIComponent(url.pathname.split("/").at(-1) ?? ""),
            signal: init?.signal,
            reply,
          });
          init?.signal?.addEventListener(
            "abort",
            () => {
              reply.reject(
                (init.signal?.reason as Error) ??
                  Object.assign(new Error("aborted"), { name: "AbortError" }),
              );
            },
            { once: true },
          );
          return reply.promise;
        }
        return shell({ assignments: [], courses: [], lectures: [] });
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          element: (
            <PortalHost>
              <Outlet />
            </PortalHost>
          ),
          children: [
            { path: "/s/login", element: <StudentLoginPage /> },
            { path: "/s/:token", element: <StudentLinkLoginPage /> },
            { path: "/s/home", element: <p>学生首页</p> },
          ],
        },
      ],
      { initialEntries: ["/s/cold-valid-token"] },
    );
    render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </StrictMode>,
    );

    await ready("cold-valid-token");
    await act(async () => {
      meReply.resolve(shell(A));
    });
    expect(screen.queryByText("无法完成请求")).toBeNull();
    expect(screen.queryByText("账号或门户已变化")).toBeNull();

    await answer("cold-valid-token", B);
    await home();
    expect(client.getQueryData(["student", "me"])).toEqual(B);
    expect(currentLearnerSession()?.studentId).toBe(B.id);
    expect(links).toHaveLength(1);
  });

  it("失效专属链接冷启动时，首屏直显「链接已失效」，且点击「去密码登录」必须展示密码表单而非静默串号进入旧学生首页", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          "http://localhost",
        );
        paths.push(url.pathname);
        if (url.pathname === "/api/student/me") {
          return shell(A);
        }
        if (url.pathname === "/api/public/session") {
          return shell({ teacher: null, student: A });
        }
        if (url.pathname === "/api/public/student/login") {
          return shell(B);
        }
        if (url.pathname.startsWith("/api/public/s/")) {
          const reply = deferred<Response>();
          links.push({
            token: decodeURIComponent(url.pathname.split("/").at(-1) ?? ""),
            signal: init?.signal,
            reply,
          });
          init?.signal?.addEventListener(
            "abort",
            () => {
              reply.reject(
                (init.signal?.reason as Error) ??
                  Object.assign(new Error("aborted"), { name: "AbortError" }),
              );
            },
            { once: true },
          );
          return reply.promise;
        }
        return shell({ assignments: [], courses: [], lectures: [] });
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          element: (
            <PortalHost>
              <Outlet />
            </PortalHost>
          ),
          children: [
            { path: "/s/login", element: <StudentLoginPage /> },
            { path: "/s/:token", element: <StudentLinkLoginPage /> },
            { path: "/s/home", element: <p>学生首页</p> },
          ],
        },
      ],
      { initialEntries: ["/s/cold-invalid-token"] },
    );
    render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </StrictMode>,
    );

    await ready("cold-invalid-token");
    await act(async () => {
      for (const call of links) {
        call.reply.resolve(
          new Response(
            JSON.stringify({
              ok: false,
              error: "UNAUTHORIZED",
              message: "登录链接无效或已过期。",
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          ),
        );
      }
    });

    expect(screen.queryByText("账号或门户已变化")).toBeNull();
    expect(
      await screen.findByRole("heading", { name: "链接已失效" }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("link", { name: "去密码登录" }));
    expect(
      await screen.findByRole("heading", { name: "学生登录" }),
    ).toBeVisible();
    expect(screen.getByLabelText("登录名")).toBeVisible();
    expect(screen.getByLabelText("密码")).toBeVisible();
    expect(screen.queryByText("学生首页")).toBeNull();
    expect(await screen.findByText(/当前浏览器已登录「学生甲」/)).toBeVisible();

    fireEvent.change(screen.getByLabelText("登录名"), {
      target: { value: "学生乙" },
    });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "valid-pass-b" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await home();
    expect(client.getQueryData(["student", "me"])).toEqual(B);
    expect(currentLearnerSession()?.studentId).toBe(B.id);
  });

  it("从首页携带已在途的 /api/student/me 切入专属链接时，旧在途探测回包同样不得中断链接登录", async () => {
    const meReply = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          "http://localhost",
        );
        paths.push(url.pathname);
        if (url.pathname === "/api/student/me" || url.pathname === "/api/public/session") {
          init?.signal?.addEventListener(
            "abort",
            () => {
              meReply.reject(
                (init.signal?.reason as Error) ??
                  Object.assign(new Error("aborted"), { name: "AbortError" }),
              );
            },
            { once: true },
          );
          return meReply.promise;
        }
        if (url.pathname.startsWith("/api/public/s/")) {
          const reply = deferred<Response>();
          links.push({
            token: decodeURIComponent(url.pathname.split("/").at(-1) ?? ""),
            signal: init?.signal,
            reply,
          });
          init?.signal?.addEventListener(
            "abort",
            () => {
              reply.reject(
                (init.signal?.reason as Error) ??
                  Object.assign(new Error("aborted"), { name: "AbortError" }),
              );
            },
            { once: true },
          );
          return reply.promise;
        }
        return shell({ assignments: [], courses: [], lectures: [] });
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          element: (
            <PortalHost>
              <Outlet />
            </PortalHost>
          ),
          children: [
            { path: "/s/records", element: <p>练习记录</p> },
            { path: "/s/:token", element: <StudentLinkLoginPage /> },
            { path: "/s/home", element: <p>学生首页</p> },
          ],
        },
      ],
      { initialEntries: ["/s/records"] },
    );
    render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </StrictMode>,
    );

    await waitFor(() => expect(paths).toContain("/api/student/me"));
    await act(async () => {
      await router.navigate("/s/warm-valid-token");
    });
    await ready("warm-valid-token");
    await act(async () => {
      meReply.resolve(shell(A));
    });
    expect(screen.queryByText("无法完成请求")).toBeNull();
    expect(screen.queryByText("账号或门户已变化")).toBeNull();

    await answer("warm-valid-token", B);
    await home();
    expect(client.getQueryData(["student", "me"])).toEqual(B);
    expect(currentLearnerSession()?.studentId).toBe(B.id);
  });

  it("从失效链接点去密码登录后，若 /api/public/session 尚在途时立即提交新密码登录，旧快照回包不得中止 POST /login", async () => {
    const meReply = deferred<Response>();
    const loginReply = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          "http://localhost",
        );
        paths.push(url.pathname);
        if (url.pathname === "/api/student/me" || url.pathname === "/api/public/session") {
          init?.signal?.addEventListener(
            "abort",
            () => {
              meReply.reject(
                (init.signal?.reason as Error) ??
                  Object.assign(new Error("aborted"), { name: "AbortError" }),
              );
            },
            { once: true },
          );
          return meReply.promise;
        }
        if (url.pathname === "/api/public/student/login") {
          init?.signal?.addEventListener(
            "abort",
            () => {
              loginReply.reject(
                (init.signal?.reason as Error) ??
                  Object.assign(new Error("aborted"), { name: "AbortError" }),
              );
            },
            { once: true },
          );
          return loginReply.promise;
        }
        if (url.pathname.startsWith("/api/public/s/")) {
          return new Response(
            JSON.stringify({
              ok: false,
              error: "UNAUTHORIZED",
              message: "登录链接无效或已过期。",
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
        }
        return shell({ assignments: [], courses: [], lectures: [] });
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          element: (
            <PortalHost>
              <Outlet />
            </PortalHost>
          ),
          children: [
            { path: "/s/login", element: <StudentLoginPage /> },
            { path: "/s/:token", element: <StudentLinkLoginPage /> },
            { path: "/s/home", element: <p>学生首页</p> },
          ],
        },
      ],
      { initialEntries: ["/s/fast-invalid-token"] },
    );
    render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(
      await screen.findByRole("heading", { name: "链接已失效" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("link", { name: "去密码登录" }));
    expect(
      await screen.findByRole("heading", { name: "学生登录" }),
    ).toBeVisible();

    fireEvent.change(screen.getByLabelText("登录名"), {
      target: { value: "学生乙" },
    });
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "pass-b-fast" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    await waitFor(() =>
      expect(paths).toContain("/api/public/student/login"),
    );
    await act(async () => {
      meReply.resolve(shell({ teacher: null, student: A }));
    });
    await act(async () => {
      loginReply.resolve(shell(B));
    });

    await home();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(client.getQueryData(["student", "me"])).toEqual(B);
    expect(currentLearnerSession()?.studentId).toBe(B.id);
  });

  it("携带在途 /api/student/me 热切入专属链接的微任务窗口内若外部更新了会话，不得把新会话当基线覆写掉", async () => {
    const meReply = deferred<Response>();
    const refreshedA: StudentMeData = {
      ...A,
      displayName: "学生甲（外部新登录）",
      passwordEnabled: true,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          "http://localhost",
        );
        paths.push(url.pathname);
        if (url.pathname === "/api/student/me") {
          init?.signal?.addEventListener(
            "abort",
            () => {
              meReply.reject(
                (init.signal?.reason as Error) ??
                  Object.assign(new Error("aborted"), { name: "AbortError" }),
              );
            },
            { once: true },
          );
          return meReply.promise;
        }
        if (url.pathname.startsWith("/api/public/s/")) {
          return shell(B);
        }
        return shell({ assignments: [], courses: [], lectures: [] });
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    client.setQueryData(["student", "me"], A);
    const router = createMemoryRouter(
      [
        {
          element: (
            <PortalHost>
              <Outlet />
            </PortalHost>
          ),
          children: [
            { path: "/s/login", element: <StudentLoginPage /> },
            { path: "/s/:token", element: <StudentLinkLoginPage /> },
            { path: "/s/home", element: <p>学生首页</p> },
          ],
        },
      ],
      { initialEntries: ["/s/login"] },
    );
    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    void client.invalidateQueries({ queryKey: ["student", "me"], exact: true });
    await waitFor(() => expect(paths).toContain("/api/student/me"));

    const originalCancelQueries = client.cancelQueries.bind(client);
    vi.spyOn(client, "cancelQueries").mockImplementationOnce(async (...args) => {
      const result = await originalCancelQueries(...args);
      client.setQueryData(["student", "me"], refreshedA);
      client.setQueryData(["student", "private-a"], { freshSession: true });
      return result;
    });

    await act(async () => {
      await router.navigate("/s/warm-race-same-id");
    });

    await waitFor(() =>
      expect(screen.queryByText("正在通过专属链接登录…")).toBeNull(),
    );
    expect(screen.getByText("无法完成请求")).toBeVisible();
    expect(paths).not.toContain("/api/public/s/warm-race-same-id");
    expect(client.getQueryData(["student", "me"])).toEqual(refreshedA);
    expect(client.getQueryData(["student", "private-a"])).toEqual({
      freshSession: true,
    });
  });
});
