// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  copyPngBlobToClipboard,
  copyText,
  hasRawEngineeringJargon,
  UI_COPY,
} from "./copy";

/** copyText 的降级链路 + UI_COPY 全站人话化微文案门禁测试 */

function stubExecCommand(impl: () => boolean | never): () => void {
  const mock = vi.fn(impl);
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    writable: true,
    value: mock,
  });
  return () => {
    delete (document as Partial<Document>).execCommand;
  };
}

function setNavigatorClipboard(value: unknown): void {
  Object.defineProperty(navigator, "clipboard", {
    value,
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  setNavigatorClipboard(undefined);
});

describe("copyText", () => {
  it("安全上下文优先走 navigator.clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setNavigatorClipboard({ writeText });
    const restore = stubExecCommand(() => true);

    expect(await copyText("专属链接")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("专属链接");
    expect(document.execCommand).not.toHaveBeenCalled();

    restore();
  });

  it("clipboard 不可用时降级 execCommand 并清理临时节点", async () => {
    setNavigatorClipboard(undefined);
    const restore = stubExecCommand(() => true);

    expect(await copyText("http://x/s/token")).toBe(true);
    expect(document.execCommand).toHaveBeenCalledOnce();
    expect(document.querySelectorAll("textarea")).toHaveLength(0);

    restore();
  });

  it("两条路径都失败返回 false（页面据此提示手动复制）", async () => {
    setNavigatorClipboard(undefined);
    const restore = stubExecCommand(() => {
      throw new Error("不支持");
    });
    expect(await copyText("x")).toBe(false);
    restore();
  });
});

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
function fakePngBlob(): Blob {
  const arr = new Uint8Array(64);
  arr.set(PNG_MAGIC, 0);
  return new Blob([arr], { type: "image/png" });
}

function stubClipboard(write: (items: unknown[]) => Promise<void>): {
  itemsSeen: Array<Record<string, unknown>>;
  restore: () => void;
} {
  const itemsSeen: Array<Record<string, unknown>> = [];
  class FakeClipboardItem {
    constructor(public readonly items: Record<string, unknown>) {
      itemsSeen.push(items);
    }
  }
  Object.defineProperty(navigator, "clipboard", {
    value: { write },
    configurable: true,
  });
  vi.stubGlobal("ClipboardItem", FakeClipboardItem);
  return {
    itemsSeen,
    restore: () => {
      vi.unstubAllGlobals();
      Object.defineProperty(navigator, "clipboard", {
        value: undefined,
        configurable: true,
        writable: true,
      });
    },
  };
}

describe("copyPngBlobToClipboard（T6R.19 复制图片：降级纪律与 Safari 形态）", () => {
  it("clipboard/ClipboardItem 不可用（HTTP 部署等）：返回 false、不抛错", async () => {
    expect(
      (globalThis as { ClipboardItem?: unknown }).ClipboardItem,
    ).toBeUndefined();
    await expect(copyPngBlobToClipboard(fakePngBlob())).resolves.toBe(false);
  });

  it("构造值传 Promise<Blob> 形态（WebKit 仅接受 Promise，Chromium 兼容两者）", async () => {
    const { itemsSeen, restore } = stubClipboard(
      vi.fn(() => Promise.resolve()),
    );
    try {
      await expect(copyPngBlobToClipboard(fakePngBlob())).resolves.toBe(true);
      expect(itemsSeen).toHaveLength(1);
      expect(itemsSeen[0]?.["image/png"]).toBeInstanceOf(Promise);
    } finally {
      restore();
    }
  });

  it("clipboard.write 拒绝（transient activation 过期等）：返回 false（不谎报已复制）", async () => {
    const { restore } = stubClipboard(
      vi.fn(() => Promise.reject(new Error("NotAllowedError"))),
    );
    try {
      await expect(copyPngBlobToClipboard(fakePngBlob())).resolves.toBe(false);
    } finally {
      restore();
    }
  });
});

describe("UI_COPY 全站人话化微文案字典（Wave 4 收官）", () => {
  it("覆盖超过 52 项四端核心微文案且零极客工程黑话泄漏", () => {
    const entries: Array<[string, string]> = [];
    for (const [domain, group] of Object.entries(UI_COPY)) {
      for (const [key, value] of Object.entries(group)) {
        entries.push([`${domain}.${key}`, value]);
      }
    }
    expect(entries.length).toBeGreaterThanOrEqual(52);
    for (const [path, text] of entries) {
      expect(text.trim().length, `${path} 不能为空`).toBeGreaterThan(0);
      expect(
        hasRawEngineeringJargon(text),
        `${path} 不应包含底层工程黑话: ${text}`,
      ).toBe(false);
    }
  });

  it("hasRawEngineeringJargon 可准确拦截底层工程黑话", () => {
    expect(hasRawEngineeringJargon("AI 伴学任务队列（Plane 2 cognitive.db）")).toBe(
      true,
    );
    expect(hasRawEngineeringJargon("旁路追问 (/btw)")).toBe(true);
    expect(hasRawEngineeringJargon("支持橡皮擦墓碑与幂等重试")).toBe(true);
    expect(hasRawEngineeringJargon(UI_COPY.selectionTutor.askAi)).toBe(false);
    expect(hasRawEngineeringJargon(UI_COPY.aiCompanion.companionQueueTitle)).toBe(
      false,
    );
  });
});
