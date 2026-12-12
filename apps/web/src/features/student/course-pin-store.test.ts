import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import {
  getPinStore,
  MAX_HOME_PINNED_CARDS,
  resetPinStoreCacheForTests,
  selectPinnedShelf,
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
    if (typeof window !== "undefined") {
      window.localStorage.clear();
    }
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

  it("prioritizes explicitly pinned items while preserving 3-card cap", () => {
    const res = selectPinnedShelf(sampleCourses, [
      "course-7",
      "course-4",
      "course-9",
      "course-2",
    ]);
    expect(res.shelfItems.map((c) => c.id)).toEqual([
      "course-7",
      "course-4",
      "course-9",
    ]);
    expect(res.explicitPinnedCount).toBe(4);
    expect(res.hasOverflow).toBe(true);
  });

  it("isolates pinned state across different account scope keys", () => {
    togglePinnedId("student:stu-a", "course-5");
    expect(getPinStore("student:stu-a").get()).toEqual(["course-5"]);
    expect(getPinStore("student:stu-b").get()).toEqual([]);
  });

  it("renders safely under SSR with a stable server snapshot", () => {
    function Probe() {
      const { pinnedIds } = usePinnedIds("student:ssr");
      return createElement("span", null, String(pinnedIds.length));
    }
    expect(renderToString(createElement(Probe))).toContain("0");
  });
});
