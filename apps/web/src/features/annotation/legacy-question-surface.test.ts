// @vitest-environment jsdom
import {
  type AnnotationSurfaceLayout,
  type AttemptQuestionPublic,
  annotationSurfaceCompatibilitySchema,
  stableContentHash64,
} from "@tutor/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compatibleSurfaceEvidence,
  normalizeSurfaceFont,
} from "./annotation-layout-compatibility";
import measuredFill from "./fixed-frame-fill-20261105.fixture.json";
import {
  measureQuestionSurface,
  questionSurfaceMatchesLayout,
  verifiedLegacySurfaceCompatibility,
} from "./question-base-image";

const question: AttemptQuestionPublic = {
  id: "question-a",
  questionRevisionId: "11111111-1111-4111-8111-111111111111",
  type: "fill",
  stemMd: "公开题面 [[]]",
  difficulty: 1,
  knowledge: [],
  hintCount: 0,
};
const layout: AnnotationSurfaceLayout = {
  renderVersion: 2,
  questionRevisionId: question.questionRevisionId,
  cssWidth: 300,
  cssHeight: 200,
  pixelRatio: 2,
  styleVersion: 1,
  contentSignature: "a".repeat(64),
  geometrySignature: "b".repeat(64),
  fontSignature: "c".repeat(64),
};
const compatibility = annotationSurfaceCompatibilitySchema.parse({
  version: 1,
  contentSignature: "a".repeat(64),
  blocks: [{ tag: "DIV", x: 0, y: 0, width: 300, height: 200 }],
  fonts: [["sans-serif", "16px", "400", "28px", "normal"]],
  textRects: [],
});

afterEach(() => vi.restoreAllMocks());

describe("真实题面几何兼容校验", () => {
  it("实测填空稿字体相同、26 个行框、最大边界差 2px，按批准容差放行", () => {
    expect(measuredFill.desktop.fonts.map(normalizeSurfaceFont)).toEqual(
      measuredFill.ipad.fonts.map(normalizeSurfaceFont),
    );
    expect(measuredFill.desktop.textRects).toHaveLength(26);
    expect(measuredFill.ipad.textRects).toHaveLength(26);
    const maxEdgeDelta = Math.max(
      ...["blocks", "textRects"].flatMap((key) => {
        const left =
          key === "blocks"
            ? measuredFill.desktop.blocks
            : measuredFill.desktop.textRects;
        const right =
          key === "blocks"
            ? measuredFill.ipad.blocks
            : measuredFill.ipad.textRects;
        return left.flatMap((rect, index) => {
          const other = right[index];
          if (!other) throw new Error("实测夹具的对应区域缺失");
          return [
            Math.abs(rect.x - other.x),
            Math.abs(rect.y - other.y),
            Math.abs(rect.x + rect.width - other.x - other.width),
            Math.abs(rect.y + rect.height - other.y - other.height),
          ];
        });
      }),
    );
    expect(maxEdgeDelta).toBe(2);
    expect(
      compatibleSurfaceEvidence(
        {
          ...measuredFill.desktop,
          fonts: measuredFill.desktop.fonts.map(normalizeSurfaceFont),
        },
        {
          ...measuredFill.ipad,
          fonts: measuredFill.ipad.fonts.map(normalizeSurfaceFont),
        },
      ),
    ).toBe(true);
  });

  it("只有哈希的 v2：原几何可命中，0.5px 改变后不能从哈希恢复旧边界", async () => {
    const surface = document.createElement("div");
    let height = 200;
    vi.spyOn(surface, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 0, 300, height),
    );
    const measure = measureQuestionSurface(surface);
    const saved: AnnotationSurfaceLayout = {
      ...layout,
      contentSignature: stableContentHash64({
        type: question.type,
        stemMd: question.stemMd,
        options: [],
      }),
      geometrySignature: stableContentHash64(measure.blocks),
      fontSignature: stableContentHash64(measure.fonts),
    };
    await expect(
      questionSurfaceMatchesLayout(question, surface, saved),
    ).resolves.toBe(true);
    await expect(
      verifiedLegacySurfaceCompatibility(question, surface, saved),
    ).resolves.toMatchObject({ blocks: measure.blocks });
    height = 199.5;
    await expect(
      questionSurfaceMatchesLayout(question, surface, saved),
    ).resolves.toBe(false);
    await expect(
      verifiedLegacySurfaceCompatibility(question, surface, saved),
    ).resolves.toBeNull();
  });

  it("相同几何但异题版本不能命中", async () => {
    const surface = document.createElement("div");
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 300, 200),
    );
    const measure = measureQuestionSurface(surface);
    const saved = {
      ...layout,
      compatibility: {
        ...compatibility,
        contentSignature: stableContentHash64({
          type: question.type,
          stemMd: question.stemMd,
          options: [],
        }),
        blocks: measure.blocks,
        fonts: measure.fonts,
      },
    };
    await expect(
      questionSurfaceMatchesLayout(
        { ...question, questionRevisionId: "other-revision" },
        surface,
        saved,
      ),
    ).resolves.toBe(false);
  });
});
