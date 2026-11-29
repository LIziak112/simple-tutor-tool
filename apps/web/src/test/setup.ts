// web 组件测试全局 setup：接入 jest-dom 的 DOM 断言扩展（toBeInTheDocument 等）。
// 该导入同时对 vitest 的 expect 做模块增强，供所有测试文件直接使用。
import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// Vitest 的 globals 保持关闭时，Testing Library 无法自行发现全局 afterEach；
// 显式注册清理，确保每个用例从空 DOM 开始，避免同文件内渲染相互污染。
afterEach(cleanup);

// jsdom 不实现 ResizeObserver（部分组件在挂载时创建观察器）：
// 提供最小桩——实例可创建、各方法为空实现；构造出的观察器记录回调，
// 需要模拟容器尺寸变化的测试用自己的桩覆盖（vi.stubGlobal）。
class ResizeObserverStub implements ResizeObserver {
  /** 观察回调（供测试子类收集并手动触发） */
  readonly callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = ResizeObserverStub;
}

// Radix Select / Popover / Tooltip 在 jsdom 中所需的 PointerCapture 与 scrollIntoView 兜底桩
if (typeof Element !== "undefined") {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (!Element.prototype.setPointerCapture) {
    Element.prototype.setPointerCapture = () => {};
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {};
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
}

// matchMedia 默认桩（供响应式视口订阅在未显式打桩的单测中安全降级为桌面非窄屏）
if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string): MediaQueryList => ({
      matches: query.includes("min-width") && !query.includes("max-width"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

// jsdom 30 的 getComputedStyle 对非 HTML/SVG 元素抛 TypeError（内部读
// elementImpl.style.length，而 KaTeX 公式输出里的 MathML <math>/<mrow>/
// <annotation>… 没有 style）。Testing Library 按 name 查询按钮时
// （dom-accessibility-api 的 isHidden）会对按钮的全部后代调用它——含公式的
// 错题本紧凑行等「按钮里有公式」的元素因此无法按 name 定位。兜底：没有 style
// 的元素返回一份空声明（视为可见），HTML/SVG 元素照常走 jsdom 实现。
const jsdomGetComputedStyle = window.getComputedStyle.bind(window);
const EMPTY_COMPUTED_STYLE = document.createElement("span").style;
window.getComputedStyle = (element, pseudoElement) =>
  "style" in element
    ? jsdomGetComputedStyle(element, pseudoElement)
    : EMPTY_COMPUTED_STYLE;
