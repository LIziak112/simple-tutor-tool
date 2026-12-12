// @vitest-environment jsdom
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@/test/render-with-portal";
import {
  buildPinScopeKey,
  getPinStore,
  MAX_HOME_PINNED_CARDS,
  resetPinStoreCacheForTests,
  selectPinnedShelf,
  sortByPinnedOrder,
  togglePinnedId,
  usePinnedIds,
} from "./course-pin-store";

const sampleCourses = Array.from({ length: 9 }, (_, i) => ({
  id: `course-${i + 1}`,
  name: `课程 ${i + 1}`,
}));

describe("course-pin-store", () => {
  beforeEach(() => {
    resetPinStoreCacheForTests();
    window.localStorage.clear();
  });

  it("returns null scope when accountId is unresolved so guest bucket is never written or flashed", () => {
    expect(buildPinScopeKey("student", undefined)).toBeNull();
    expect(buildPinScopeKey("teacher", "")).toBeNull();
    expect(buildPinScopeKey("student", "stu-1")).toBe("student:stu-1");

    function PendingScopeProbe({ accountId }: { readonly accountId?: string }) {
      const scope = buildPinScopeKey("student", accountId);
      const { pinnedIds, canPin, togglePin } = usePinnedIds(scope);
      return createElement(
        "button",
        {
          type: "button",
          disabled: !canPin,
          onClick: () => togglePin("course-2"),
        },
        `pins:${pinnedIds.join(",") || "none"}`,
      );
    }

    const { rerender } = render(createElement(PendingScopeProbe));
    const btn = screen.getByRole("button");
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(window.localStorage.length).toBe(0);

    togglePinnedId("student:stu-real", "course-5");
    act(() => {
      rerender(createElement(PendingScopeProbe, { accountId: "stu-real" }));
    });
    expect(btn).not.toBeDisabled();
    expect(btn).toHaveTextContent("pins:course-5");
  });

  it("caps home shelf to 3 cards when 9 courses exist", () => {
    const res = selectPinnedShelf(sampleCourses, []);
    expect(res.shelfItems).toHaveLength(MAX_HOME_PINNED_CARDS);
    expect(res.shelfItems.map((c) => c.id)).toEqual([
      "course-1",
      "course-2",
      "course-3",
    ]);
    expect(res.totalCount).toBe(9);
    expect(res.hasOverflow).toBe(true);
  });

  it("preserves exact pin order across both selectPinnedShelf and sortByPinnedOrder", () => {
    const pins = ["course-7", "course-4", "course-9", "course-2"];
    const shelf = selectPinnedShelf(sampleCourses, pins);
    expect(shelf.shelfItems.map((c) => c.id)).toEqual([
      "course-7",
      "course-4",
      "course-9",
    ]);
    expect(shelf.explicitPinnedCount).toBe(4);

    const sorted = sortByPinnedOrder(sampleCourses, pins);
    expect(sorted.slice(0, 5).map((c) => c.id)).toEqual([
      "course-7",
      "course-4",
      "course-9",
      "course-2",
      "course-1",
    ]);
  });

  it("isolates pinned state across different account scope keys and renders safely under SSR", () => {
    togglePinnedId("student:stu-a", "course-5");
    expect(getPinStore("student:stu-a").get()).toEqual(["course-5"]);
    expect(getPinStore("student:stu-b").get()).toEqual([]);

    function SsrProbe() {
      const { pinnedIds } = usePinnedIds("student:ssr");
      return createElement("span", null, String(pinnedIds.length));
    }
    expect(renderToString(createElement(SsrProbe))).toContain("0");
  });
});
