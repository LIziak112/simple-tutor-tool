import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { bindPracticePreferenceAccount } from "@/features/practice-prefs/practice-preference-store";
import { render, screen } from "@/test/render-with-portal";
import StudentSettingsPage from "./StudentSettingsPage";

vi.mock("@/features/auth/student-auth", () => ({
  useClearStudentSession: () => vi.fn(),
  useStudentMe: () => ({
    data: {
      displayName: "张三",
      loginName: "zhangsan",
      id: "内部身份编号",
      accountKind: "class" as const,
    },
  }),
}));

vi.mock("@/test/api-mock-seam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/test/api-mock-seam")>();
  return {
    ...actual,
    listDevicesApi: vi.fn(async () => ({
      devices: [],
      unassignedSessionCount: 0,
    })),
  };
});

function renderPage(initialEntry = "/s/settings") {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MemoryRouter initialEntries={[initialEntry]}>
        <StudentSettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it("设置页保留个人信息、皮肤、手写入口、连接 AI 与设备管理，不展示内部身份编号", () => {
  renderPage();
  expect(screen.getByRole("heading", { name: "学生设置" })).toBeInTheDocument();
  expect(screen.getByText("张三")).toBeInTheDocument();
  expect(screen.getByText("zhangsan")).toBeInTheDocument();
  expect(screen.queryByText("内部身份编号")).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "外观皮肤" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: /手写手感/ })).toHaveAttribute(
    "href",
    "/s/settings/ink-feel",
  );
  expect(screen.getByRole("link", { name: /连接 AI/u })).toHaveAttribute(
    "href",
    "/s/settings/ai",
  );
});

it("设置页学习偏好保留默认反馈节奏三选一，并彻底移除未实现的假开关分区", () => {
  bindPracticePreferenceAccount(null);
  bindPracticePreferenceAccount("student-settings");
  renderPage();
  expect(screen.getByRole("radio", { name: /跟随单元推荐/ })).toBeInTheDocument();
  expect(
    screen.getByRole("radio", { name: /每题提交后查看/ }),
  ).toBeInTheDocument();
  expect(screen.getByRole("radio", { name: /交卷后查看/ })).toBeInTheDocument();

  expect(screen.queryByRole("radio", { name: /列表作答/ })).toBeNull();
  expect(screen.queryByRole("radio", { name: /单题专注/ })).toBeNull();
  expect(screen.queryByRole("checkbox", { name: /键盘快捷键/ })).toBeNull();
  expect(screen.queryByText("自定义键位")).toBeNull();
  expect(screen.queryByText("AI 求助偏好")).toBeNull();
  expect(screen.queryByText("自定义求助快捷按钮")).toBeNull();
  expect(screen.queryByText("复习包 AI 提示词")).toBeNull();
  bindPracticePreferenceAccount(null);
});

it("携带合法 ?from= 参数时保留「← 返回本题」链接", () => {
  renderPage(
    "/s/settings?from=%2Fs%2Fattempts%2F11111111-1111-4111-8111-111111111111",
  );
  expect(screen.getByRole("link", { name: "← 返回本题" })).toHaveAttribute(
    "href",
    "/s/attempts/11111111-1111-4111-8111-111111111111",
  );
});
