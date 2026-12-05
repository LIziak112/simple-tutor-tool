import { afterEach, expect, it, vi } from "vitest";
import { createTestRuntime, TestPortalProvider } from "@/test/portal-fixture";
import { act, fireEvent, render, screen } from "@/test/render-with-portal";
import { useRecordsReadingPosition } from "./use-records-reading-position";

const search = new URLSearchParams("status=graded");
const keyFor = (studentId: string) =>
  `records-reading:${JSON.stringify([window.location.origin, studentId, "/s/records?status=graded"])}`;
const key = keyFor("test");

function Fixture() {
  const remember = useRecordsReadingPosition(search, true);
  return (
    <button
      data-record-attempt="attempt"
      onClick={() => remember("attempt")}
      type="button"
    >
      记录
    </button>
  );
}
afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});
it("保存的列表位置按学生与筛选隔离，不存答案", () => {
  const { unmount } = render(<Fixture />);
  fireEvent.click(screen.getByRole("button", { name: "记录" }));
  expect(sessionStorage.getItem(key)).toBe("attempt");
  expect(sessionStorage.getItem(keyFor("other-student"))).toBeNull();
  unmount();
  render(
    <TestPortalProvider
      runtime={createTestRuntime({
        subject: { type: "student", id: "other-student" },
      })}
    >
      <Fixture />
    </TestPortalProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "记录" }));
  expect(sessionStorage.getItem(keyFor("other-student"))).toBe("attempt");
});
it("学生开始滚动后不抢列表阅读位置", () => {
  sessionStorage.setItem(key, "attempt");
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  render(<Fixture />);
  const scroll = vi.fn();
  screen.getByRole("button", { name: "记录" }).scrollIntoView = scroll;
  fireEvent.wheel(window);
  act(() => {
    while (frames.length) frames.shift()?.(0);
  });
  expect(scroll).not.toHaveBeenCalled();
});

it("列表就绪后恢复到之前打开的记录", () => {
  sessionStorage.setItem(key, "attempt");
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  render(<Fixture />);
  const scroll = vi.fn();
  screen.getByRole("button", { name: "记录" }).scrollIntoView = scroll;
  act(() => {
    while (frames.length) frames.shift()?.(0);
  });
  expect(scroll).toHaveBeenCalledWith({ block: "center", behavior: "instant" });
});
