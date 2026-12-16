// web 组件测试全局 setup：接入 jest-dom 的 DOM 断言扩展（toBeInTheDocument 等）。
// 该导入同时对 vitest 的 expect 做模块增强，供所有测试文件直接使用。
import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { installJsdomCanvasPngStub } from "../../../../tests/harness/jsdom-canvas-png-stub";

if (
  typeof HTMLCanvasElement !== "undefined" &&
  typeof navigator !== "undefined" &&
  /jsdom/i.test(navigator.userAgent)
) {
  installJsdomCanvasPngStub();
}

// jsdom 未提供窗口级 BroadcastChannel，默认会落回 Node worker_threads.BroadcastChannel，
// 导致 Vitest threads 并发 worker 间的登出清空 / tombstone 广播跨线程串扰。
// 在 jsdom 窗口上安装当前窗口隔离的规范兼容 BroadcastChannel。
const PATCHED_BROADCAST_CHANNEL = Symbol.for("ownclass.jsdomWindowBroadcastChannel");
if (
  typeof window !== "undefined" &&
  typeof navigator !== "undefined" &&
  /jsdom/i.test(navigator.userAgent) &&
  !(PATCHED_BROADCAST_CHANNEL in window)
) {
  const channelsByName = new Map<string, Set<WindowScopedBroadcastChannel>>();

  class WindowScopedBroadcastChannel extends EventTarget implements BroadcastChannel {
    readonly name: string;
    onmessage: ((this: BroadcastChannel, ev: MessageEvent) => unknown) | null = null;
    onmessageerror: ((this: BroadcastChannel, ev: MessageEvent) => unknown) | null = null;
    private closed = false;

    constructor(name: string) {
      super();
      this.name = String(name);
      let peers = channelsByName.get(this.name);
      if (!peers) {
        peers = new Set();
        channelsByName.set(this.name, peers);
      }
      peers.add(this);
    }

    postMessage(message: unknown): void {
      if (this.closed) {
        throw new DOMException("BroadcastChannel is closed", "InvalidStateError");
      }
      const cloned = typeof structuredClone === "function" ? structuredClone(message) : message;
      const peers = channelsByName.get(this.name);
      if (!peers) return;
      const targets = [...peers].filter((peer) => peer !== this && !peer.closed);
      queueMicrotask(() => {
        for (const peer of targets) {
          if (peer.closed) continue;
          const event = new MessageEvent("message", { data: cloned });
          peer.onmessage?.call(peer, event);
          peer.dispatchEvent(event);
        }
      });
    }

    close(): void {
      if (this.closed) return;
      this.closed = true;
      const peers = channelsByName.get(this.name);
      if (peers) {
        peers.delete(this);
        if (peers.size === 0) {
          channelsByName.delete(this.name);
        }
      }
    }
  }

  Object.defineProperty(window, PATCHED_BROADCAST_CHANNEL, { value: true });
  Object.defineProperty(globalThis, "BroadcastChannel", {
    value: WindowScopedBroadcastChannel,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(window, "BroadcastChannel", {
    value: WindowScopedBroadcastChannel,
    writable: true,
    configurable: true,
  });
}

// Vitest 的 globals 保持关闭时，Testing Library 无法自行发现全局 afterEach；
// 显式注册清理，确保每个用例从空 DOM 开始，避免同文件内渲染相互污染。
afterEach(cleanup);

// jsdom 不实现 ResizeObserver（部分组件在挂载时创建观察器）：
// 提供最小桩——实例可创建、各方法为空实现；构造出的观察器记录回调，
// 需要模拟容器尺寸变化的测试用自己的桩覆盖（vi.stubGlobal）。
class ResizeObserverStub implements ResizeObserver {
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

const PATCHED_COMPUTED_STYLE = Symbol.for("ownclass.patchedGetComputedStyle");
const HTML_NS = "http://www.w3.org/1999/xhtml";

// 状态或属性敏感标签：开闭态、type="hidden"、属性选择器会影响默认样式，不入标签级缓存
const EXCLUDED_DEFAULT_STYLE_TAGS = new Set([
  "DIALOG", "DETAILS", "SUMMARY", "INPUT", "OPTION", "OPTGROUP",
  "TEXTAREA", "SELECT", "NOSCRIPT", "TEMPLATE", "SLOT", "EMBED",
  "A", "AREA", "ABBR", "ACRONYM", "IMG", "TABLE", "LEGEND", "BDI", "BDO",
]);

// JSDOM 默认样式表中会向后代传递字号/字重/字体/斜体等继承属性的祖先标签
const INHERITED_STYLE_ANCESTOR_TAGS = new Set([
  "H1", "H2", "H3", "H4", "H5", "H6",
  "B", "STRONG", "TH", "CITE", "DFN", "EM", "I", "VAR", "ADDRESS",
  "CODE", "KBD", "SAMP", "TT", "PRE", "LISTING", "PLAINTEXT", "XMP",
  "BIG", "SMALL", "SUB", "SUP", "MARK", "A", "DETAILS", "DIALOG",
]);

if (typeof window !== "undefined" && !(PATCHED_COMPUTED_STYLE in window)) {
  Object.defineProperty(window, PATCHED_COMPUTED_STYLE, { value: true });

  const jsdomGetComputedStyle = window.getComputedStyle.bind(window);
  const EMPTY_COMPUTED_STYLE = document.createElement("span").style;
  const defaultTagStyleCache = new Map<string, CSSStyleDeclaration>();

  const canUseDefaultTagStyle = (element: Element): boolean => {
    if (
      element.ownerDocument !== document ||
      document.styleSheets.length > 0 ||
      element.namespaceURI !== HTML_NS ||
      EXCLUDED_DEFAULT_STYLE_TAGS.has(element.tagName)
    ) {
      return false;
    }
    for (let cur: Element | null = element; cur !== null; cur = cur.parentElement) {
      if (cur !== element && INHERITED_STYLE_ANCESTOR_TAGS.has(cur.tagName)) {
        return false;
      }
      const inlineStyle = cur.getAttribute("style");
      if (inlineStyle !== null && inlineStyle.trim() !== "") {
        return false;
      }
      if (
        cur.hasAttribute("hidden") ||
        cur.hasAttribute("aria-hidden") ||
        cur.hasAttribute("popover") ||
        cur.hasAttribute("dir")
      ) {
        return false;
      }
    }
    return true;
  };

  window.getComputedStyle = (
    element: Element,
    pseudoElt?: string | null,
  ): CSSStyleDeclaration => {
    if (!("style" in element)) {
      return EMPTY_COMPUTED_STYLE;
    }
    if (!pseudoElt && canUseDefaultTagStyle(element)) {
      const tag = element.tagName;
      let cached = defaultTagStyleCache.get(tag);
      if (cached === undefined) {
        cached = jsdomGetComputedStyle(document.createElement(tag.toLowerCase()));
        defaultTagStyleCache.set(tag, cached);
      }
      return cached;
    }
    return jsdomGetComputedStyle(element, pseudoElt);
  };
}
