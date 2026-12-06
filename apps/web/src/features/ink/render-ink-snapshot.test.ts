// @vitest-environment jsdom
import {
  DEFAULT_INK_PROFILE_CONFIG,
  type InkDoc,
  NOTE_IMAGE_MAX_PIXEL_DIM,
  NOTE_IMAGE_PNG_MAX_BYTES,
} from "@tutor/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as freehandPaint from "./engine/freehand-paint";
import { NOTE_PAPER_BG_COLOR } from "./engine/paper-style";
import { planInkSnapshot, renderInkSnapshot } from "./render-ink-snapshot";

class RecordingContext {
  fillStyle = "";
  strokeStyle = "";
  lineWidth = 1;
  lineCap = "";
  lineJoin = "";
  globalAlpha = 1;
  globalCompositeOperation = "source-over";
  readonly fills: Array<{
    style: string;
    x: number;
    y: number;
    w: number;
    h: number;
  }> = [];

  beginPath(): void {}
  moveTo(): void {}
  lineTo(): void {}
  quadraticCurveTo(): void {}
  closePath(): void {}
  stroke(): void {}
  fillRect(x: number, y: number, w: number, h: number): void {
    this.fills.push({ style: String(this.fillStyle), x, y, w, h });
  }
  clearRect(): void {}
  save(): void {}
  restore(): void {}
  setTransform(): void {}
}

const ctxByCanvas = new WeakMap<HTMLCanvasElement, RecordingContext>();
const createdCanvases: HTMLCanvasElement[] = [];
let toBlobBehavior: () => Uint8Array<ArrayBuffer> | null = () =>
  new Uint8Array([1, 2, 3]);

let getContextSpy: ReturnType<typeof vi.spyOn>;
let toBlobSpy: ReturnType<typeof vi.spyOn>;
const origOffsetWidth = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "offsetWidth",
);
const origOffsetHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "offsetHeight",
);

beforeEach(() => {
  getContextSpy = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation(function (this: HTMLCanvasElement) {
      const existing = ctxByCanvas.get(this);
      if (existing) return existing as unknown as CanvasRenderingContext2D;
      const rec = new RecordingContext();
      ctxByCanvas.set(this, rec);
      createdCanvases.push(this);
      return rec as unknown as CanvasRenderingContext2D;
    });
  toBlobSpy = vi
    .spyOn(HTMLCanvasElement.prototype, "toBlob")
    .mockImplementation(function (
      this: HTMLCanvasElement,
      cb: ((b: Blob | null) => void) | null,
    ) {
      const bytes = toBlobBehavior();
      const blob =
        bytes === null ? null : new Blob([bytes], { type: "image/png" });
      if (cb) queueMicrotask(() => cb(blob));
    });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return Number.parseFloat(this.style.width ?? "") || 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return Number.parseFloat(this.style.height ?? "") || 0;
    },
  });
});

afterEach(() => {
  getContextSpy.mockRestore();
  toBlobSpy.mockRestore();
  if (origOffsetWidth) {
    Object.defineProperty(
      HTMLElement.prototype,
      "offsetWidth",
      origOffsetWidth,
    );
  }
  if (origOffsetHeight) {
    Object.defineProperty(
      HTMLElement.prototype,
      "offsetHeight",
      origOffsetHeight,
    );
  }
  createdCanvases.length = 0;
  toBlobBehavior = () => new Uint8Array([1, 2, 3]);
});

const tallDoc: Extract<InkDoc, { engine: "atrament" }> = {
  engine: "atrament",
  version: 1,
  updatedAt: 1,
  data: {
    width: 1000,
    strokes: [
      {
        tool: "pen",
        color: "#000",
        weight: 4,
        points: [{ x: 20, y: 5000, p: 0.5, t: 0 }],
      },
    ],
  },
};

describe("单页手写快照规划与离屏 PNG 渲染", () => {
  it("完整覆盖长稿且约束图片尺寸，超长纸面显式拒绝", () => {
    const plan = planInkSnapshot(tallDoc);
    expect(plan.crop.height).toBeGreaterThan(5000);
    expect(plan.pixelHeight).toBeLessThanOrEqual(4096);
    expect(plan.pixelWidth).toBeLessThan(1000);
    expect(() =>
      planInkSnapshot({
        ...tallDoc,
        data: {
          width: 1000,
          strokes: [
            {
              tool: "pen",
              color: "#000",
              weight: 4,
              points: [{ x: 1, y: 20000, p: 0.5, t: 0 }],
            },
          ],
        },
      }),
    ).toThrow("纸面过长");
  });

  it("离屏填充纯白纸底并保留自然笔感缩放与裁剪偏移坐标重放，结束后移除画布", async () => {
    const freehandDoc: Extract<InkDoc, { engine: "atrament" }> = {
      engine: "atrament",
      version: 1,
      updatedAt: 2,
      data: {
        width: 1000,
        strokes: [
          {
            tool: "pen",
            color: "#1f2328",
            weight: 4,
            rendering: {
              ...DEFAULT_INK_PROFILE_CONFIG,
              renderer: "freehand",
              sizeScale: 1.5,
            },
            points: [
              { x: 100, y: 150, p: 0.5, t: 0 },
              { x: 200, y: 160, p: 0.5, t: 16 },
            ],
          },
        ],
      },
    };
    const paint = vi
      .spyOn(freehandPaint, "paintFreehandStroke")
      .mockImplementation(() => {});
    try {
      const blob = await renderInkSnapshot(freehandDoc, {
        pageIndex: 0,
        crop: { x: 0, y: 120, width: 1000, height: 200 },
        pixelWidth: 480,
        pixelHeight: 96,
      });
      expect(blob.size).toBe(3);
      expect(document.querySelectorAll("canvas")).toHaveLength(0);
      expect(createdCanvases).toHaveLength(1);
      const canvas = createdCanvases[0];
      const ctx = canvas ? ctxByCanvas.get(canvas) : undefined;
      expect(ctx?.fills).toEqual([
        { style: NOTE_PAPER_BG_COLOR, x: 0, y: 0, w: 480, h: 96 },
      ]);
      expect(paint).toHaveBeenCalledOnce();
      expect(paint.mock.calls[0]?.[1]).toBe(0.48);
      expect(paint.mock.calls[0]?.[2].points[0]?.y).toBe(30);
      expect(paint.mock.calls[0]?.[3].sizeScale).toBe(1.5);
    } finally {
      paint.mockRestore();
    }
  });

  it("拒绝非法裁剪宽、非法像素维、空编码与超 2MiB 产物，且异常路径零残留离屏 canvas", async () => {
    await expect(
      renderInkSnapshot(tallDoc, {
        pageIndex: 0,
        crop: { x: 0, y: 0, width: 999, height: 800 },
        pixelWidth: 999,
        pixelHeight: 800,
      }),
    ).rejects.toThrow(/必须等于逻辑纸宽 1000/);

    await expect(
      renderInkSnapshot(tallDoc, {
        pageIndex: 0,
        crop: { x: 0, y: 0, width: 1000, height: 800 },
        pixelWidth: NOTE_IMAGE_MAX_PIXEL_DIM + 1,
        pixelHeight: 100,
      }),
    ).rejects.toThrow(/像素维不合法/);

    await expect(
      renderInkSnapshot(tallDoc, {
        pageIndex: 0,
        crop: { x: 0, y: 0, width: 1000, height: 800 },
        pixelWidth: Number.NaN,
        pixelHeight: Number.NaN,
      }),
    ).rejects.toThrow(/像素维不合法/);

    toBlobBehavior = () => null;
    await expect(renderInkSnapshot(tallDoc)).rejects.toThrow(/toBlob 返回空/);
    expect(document.querySelectorAll("canvas")).toHaveLength(0);

    toBlobBehavior = () => new Uint8Array(NOTE_IMAGE_PNG_MAX_BYTES + 1);
    await expect(renderInkSnapshot(tallDoc)).rejects.toThrow(/超过.*限额/);
    expect(document.querySelectorAll("canvas")).toHaveLength(0);
  });
});
