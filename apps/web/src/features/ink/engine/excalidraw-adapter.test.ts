// @vitest-environment jsdom
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { create } from "./ink-engine";

const mocks = vi.hoisted(() => ({ render: vi.fn(), unmount: vi.fn() }));
vi.mock("react-dom/client", () => ({ createRoot: () => mocks }));
vi.mock("@excalidraw/excalidraw/index.css", () => ({}));
vi.mock("@excalidraw/excalidraw", () => ({
  Excalidraw: () => null,
  restore: (data: { elements: readonly ExcalidrawElement[] }) => data,
}));

interface SceneProps {
  excalidrawAPI: (api: ExcalidrawImperativeAPI) => void;
  onChange: (elements: readonly ExcalidrawElement[]) => void;
}

afterEach(() => {
  vi.clearAllMocks();
  document.body.replaceChildren();
});

it("历史引擎停用输入后只读、不记隐藏变更，重新启用保留撤销历史", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const engine = create(container, { engine: "excalidraw" });
  expect(container.childElementCount).toBe(0);
  engine.setInputEnabled?.(false);
  await vi.waitFor(() => expect(mocks.render).toHaveBeenCalledOnce());
  const rendered = mocks.render.mock.calls[0]?.[0];
  if (!rendered) throw new Error("历史纸面未挂载");
  const props = (rendered as ReactElement<SceneProps>).props;
  const updateScene = vi.fn();
  props.excalidrawAPI({ updateScene, setActiveTool: vi.fn() } as unknown as ExcalidrawImperativeAPI);
  expect(updateScene).toHaveBeenLastCalledWith({
    appState: { viewModeEnabled: true },
  });
  const onChange = vi.fn();
  engine.on("change", onChange);
  props.onChange([]);
  expect(onChange).not.toHaveBeenCalled();
  engine.setInputEnabled?.(true);
  expect(updateScene).toHaveBeenLastCalledWith({
    appState: { viewModeEnabled: false },
  });
  props.onChange([]);
  expect(engine.canUndo()).toBe(true);
  engine.setInputEnabled?.(false);
  props.onChange([]);
  expect(onChange).toHaveBeenCalledOnce();
  engine.setInputEnabled?.(true);
  expect(engine.canUndo()).toBe(true);
  engine.destroy();
  expect(container.childElementCount).toBe(0);
});
