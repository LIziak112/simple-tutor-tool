import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReportDetail } from "@tutor/contract";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { ApiServices } from "@/features/runtime/ports/api-services";
import { ApiError } from "@/lib/api-response";
import { createTestRuntime, TestPortalProvider, testClientServices } from "@/test/portal-fixture";
import StudentReportsPage from "./StudentReportsPage";

let fetchMyReports: Mock<ApiServices["fetchMyReports"]>;
let fetchMyReport: Mock<ApiServices["fetchMyReport"]>;
let clients: ApiServices;

const report: ReportDetail = {
  id: "11111111-1111-4111-8111-111111111111",
  studentId: "22222222-2222-4222-8222-222222222222",
  title: "本周学习报告",
  source: "mcp",
  createdAt: "2026-11-27T12:00:00.000Z",
  markdown: "## 学习建议\n\n仅属于此学生的正文。",
};

function renderPage(
  path = "/s/reports",
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return render(
    <TestPortalProvider runtime={createTestRuntime({ clients })}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/s/reports" element={<StudentReportsPage />} />
            <Route path="/s/reports/:id" element={<StudentReportsPage />} />
            <Route path="/p/learn/reports" element={<StudentReportsPage />} />
            <Route path="/p/learn/reports/:id" element={<StudentReportsPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </TestPortalProvider>,
  );
}

beforeEach(() => {
  fetchMyReports = vi.fn<ApiServices["fetchMyReports"]>().mockResolvedValue({ reports: [report] });
  fetchMyReport = vi.fn<ApiServices["fetchMyReport"]>().mockResolvedValue(report);
  clients = { ...testClientServices, fetchMyReports, fetchMyReport };
});

describe("student reports", () => {
  it("opens a report through its list link and renders markdown without teacher actions", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("link", { name: /本周学习报告/ }));
    expect(await screen.findByRole("heading", { name: "本周学习报告" })).toBeVisible();
    expect(await screen.findByRole("heading", { name: "学习建议" })).toBeVisible();
    expect(fetchMyReport).toHaveBeenCalledWith(report.id);
    expect(screen.queryByRole("button", { name: /删除/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "返回报告列表" }));
    expect(await screen.findByRole("link", { name: /本周学习报告/ })).toBeVisible();
  });

  it("renders a loading state before the first response", () => {
    fetchMyReports.mockImplementation(() => new Promise(() => {}));
    renderPage();
    expect(screen.getByRole("status")).toHaveTextContent("正在加载报告");
  });

  it("renders the empty state for an authoritative empty list", async () => {
    fetchMyReports.mockResolvedValue({ reports: [] });
    renderPage();
    expect(await screen.findByRole("heading", { name: "还没有 AI 报告" })).toBeVisible();
  });

  it("retries a failed list without inventing reports", async () => {
    fetchMyReports.mockRejectedValueOnce(new Error("offline"));
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent("报告加载失败");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("link", { name: /本周学习报告/ })).toBeVisible();
  });

  it("does not flash cached markdown while checking whether a report was deleted", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["student", "my-reports", report.id], report);
    fetchMyReport.mockRejectedValue(new ApiError("REPORT_NOT_FOUND", "Not found", 404));
    renderPage(`/s/reports/${report.id}`, client);
    expect(screen.queryByText("仅属于此学生的正文。")).not.toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "报告不存在或已删除" })).toBeVisible();
    expect(screen.queryByText("仅属于此学生的正文。")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
  });

  it("supports /p/learn/reports base path in personal learning view", async () => {
    renderPage("/p/learn/reports");
    const detailLink = await screen.findByRole("link", { name: /本周学习报告/ });
    expect(detailLink).toHaveAttribute("href", `/p/learn/reports/${report.id}`);
    fireEvent.click(detailLink);
    expect(await screen.findByRole("heading", { name: "本周学习报告" })).toBeVisible();
    expect(screen.getByRole("link", { name: "返回报告列表" })).toHaveAttribute("href", "/p/learn/reports");
  });

  it("renders a transient detail error with a working retry", async () => {
    fetchMyReport.mockRejectedValueOnce(new Error("offline"));
    renderPage(`/s/reports/${report.id}`);
    expect(await screen.findByRole("alert")).toHaveTextContent("报告加载失败");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "本周学习报告" })).toBeVisible());
  });
});
