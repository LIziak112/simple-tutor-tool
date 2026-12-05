import type { AnalyticsFocusCard } from "@tutor/contract";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FocusCard } from "@/features/insights/FocusCard";
import { createPortalRoutes } from "@/portals/routes";
import { createTestRuntime, TestPortalProvider } from "@/test/portal-fixture";
import TeacherGradingPage from "./TeacherGradingPage";

const runId = "run_focus_paper";
const paperPath = `/t/data/attempts/${runId}`;
const firstId = "an_first";
const secondId = "an_second";
const stemMd = "Same frozen question stem";
const submittedAt = "2026-11-01T16:01:00.000Z";
const question = { type: "choice" as const, stemMd, knowledge: ["Topic"], difficulty: 1 };
const focus: AnalyticsFocusCard = {
  focusDays: 14,
  from: submittedAt,
  points: [{
    knowledge: "Topic", wrongCount: 2, judgedCount: 2, correctRate: 0,
    representative: {
      ...question, questionId: secondId, attemptId: runId,
      studentId: "0199aaaa-1111-4222-8333-444455556666",
      studentName: "Synthetic learner", answerText: "B", submittedAt,
    },
  }],
};

beforeEach(() => {
  vi.stubGlobal("fetch", async (input: string) => {
    const { pathname } = new URL(input, "http://localhost");
    if (pathname === `/api/teacher/attempts/${runId}`) return Response.json({}, { status: 404 });
    if (pathname !== `/api/kernel/runs/${runId}/bootstrap`) throw new Error(pathname);
    const ids = [firstId, secondId];
    return Response.json({
      ok: true,
      value: {
        runId,
        spec: {
          nodes: ids.map(nodeId => ({
            nodeId, materialRefs: [], slots: [{ slotId: "response", itemRef: { itemId: nodeId, version: "1.0.0" } }],
          })),
        },
        publicItems: ids.map(itemId => ({
          itemId, version: "1.0.0", kind: "ownclass.question.choice",
          publicPayload: { ...question, id: "q1", options: ["A", "B"], hintCount: 0 },
        })),
        initialView: {
          runId,
          nodes: Object.fromEntries(ids.map(nodeId => [nodeId, {
            allowedCommands: [], feedback: { verdictFields: { outcome: "incorrect" } },
          }])),
        },
      },
    });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderRoute(path: string) {
  const runtime = createTestRuntime({
    portal: "teacher", view: "management", subject: { type: "teacher", id: "focus_owner" },
    routes: createPortalRoutes("teacher"),
  });
  return render(
    <TestPortalProvider runtime={runtime}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/t/insights" element={<FocusCard focus={focus} />} />
          <Route path="/t/data/attempts/:id" element={<TeacherGradingPage />} />
        </Routes>
      </MemoryRouter>
    </TestPortalProvider>,
  );
}

async function expectSecondQuestionFocused() {
  const directory = await screen.findByRole("navigation", { name: "批改目录" });
  const anchors = within(directory).getAllByRole("link");
  expect(anchors.map(anchor => anchor.getAttribute("href"))).toEqual([`#grade-${firstId}`, `#grade-${secondId}`]);
  expect(screen.getAllByText(stemMd, { exact: true })).toHaveLength(2);
  const target = document.getElementById(`grade-${secondId}`);
  expect(target).toBeInTheDocument();
  await waitFor(() => expect(target).toHaveFocus());
  return target;
}

describe("teacher grading route focus target", () => {
  it("clicks the real focus card link and focuses the second same-stem question", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    renderRoute("/t/insights");

    const link = screen.getByRole("link", { name: "查看作答详情" });
    expect(link).toHaveAttribute("href", `${paperPath}#grade-${secondId}`);
    fireEvent.click(link);

    const target = await expectSecondQuestionFocused();
    expect(scroll.mock.contexts).toContain(target);
    expect(scroll.mock.contexts).not.toContain(document.getElementById(`grade-${firstId}`));
  });

  it("restores focus from the grading URL when opened directly", async () => {
    renderRoute(`${paperPath}#grade-${secondId}`);
    await expectSecondQuestionFocused();
  });

  it.each(["", "#grade-missing", "#grade-%zz"])("opens the paper without moving focus for fragment %j", async (fragment) => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    renderRoute(paperPath + fragment);
    await screen.findByRole("navigation", { name: "批改目录" });

    expect(screen.getAllByText(stemMd, { exact: true })).toHaveLength(2);
    expect(document.getElementById(`grade-${firstId}`)).not.toHaveFocus();
    expect(document.getElementById(`grade-${secondId}`)).not.toHaveFocus();
    expect(scroll).not.toHaveBeenCalled();
  });

  it("resolves UUID attemptId directly via detail.runId without fetching /api/teacher/attempts list", async () => {
    const attemptId = "0199aaaa-2222-4333-8444-555566667777";
    const detailRunId = "run_beyond_page_50";
    const requestedPaths: string[] = [];

    vi.stubGlobal("fetch", async (input: string) => {
      const { pathname } = new URL(input, "http://localhost");
      requestedPaths.push(pathname);
      if (pathname === `/api/teacher/attempts/${attemptId}`) {
        return Response.json({
          ok: true,
          data: {
            sourceType: "course",
            courseId: "0199aaaa-9999-4888-8777-666655554444",
            courseName: "初一数学",
            assignmentId: null,
            assignmentTitle: null,
            unitId: "u_1",
            unitTitle: "有理数",
            attemptNo: 1,
            runId: detailRunId,
            attemptId,
            studentId: "0199aaaa-1111-4222-8333-444455556666",
            studentName: "李华",
            status: "submitted",
            scoreAuto: null,
            scoreFinal: null,
            correctCount: 0,
            wrongCount: 0,
            notDoneCount: 0,
            pendingCount: 1,
            startedAt: submittedAt,
            submittedAt,
            activeSec: 30,
            questions: [],
          },
        });
      }
      if (pathname === `/api/kernel/runs/${detailRunId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: detailRunId,
            spec: {
              nodes: [{ nodeId: firstId, materialRefs: [], slots: [{ slotId: "response", itemRef: { itemId: firstId, version: "1.0.0" } }] }],
            },
            publicItems: [{
              itemId: firstId, version: "1.0.0", kind: "ownclass.question.choice",
              publicPayload: { ...question, id: "q1", options: ["A", "B"], hintCount: 0 },
            }],
            initialView: {
              runId: detailRunId,
              nodes: { [firstId]: { allowedCommands: [], feedback: { verdictFields: { outcome: "incorrect" } } } },
            },
          },
        });
      }
      throw new Error(`Unexpected request: ${pathname}`);
    });

    renderRoute(`/t/data/attempts/${attemptId}`);
    await screen.findByRole("navigation", { name: "批改目录" });
    expect(requestedPaths).toEqual([
      `/api/teacher/attempts/${attemptId}`,
      `/api/kernel/runs/${detailRunId}/bootstrap`,
    ]);
  });
});
