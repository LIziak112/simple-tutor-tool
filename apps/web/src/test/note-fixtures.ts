/**
 * 草稿渲染夹具：单元测试（render-note.test）与 `/dev/ink` 渲染验证面板共用的确定性文档工厂。
 */
import {
  NOTE_PAPER_HEIGHT_MAX,
  type NoteDoc,
  type NoteDocInput,
  noteDocSchema,
} from "@tutor/contract";
import {
  INK_HIGHLIGHTER,
  INK_PEN_COLORS,
} from "@/features/ink/engine/types.ts";

export const TALL_PAPER_HEIGHT = NOTE_PAPER_HEIGHT_MAX;

export interface NoteStrokeOptions {
  color?: string;
  weight?: number;
  tool?: "pen" | "highlighter";
  pressureRamp?: boolean;
}

export function stroke(
  points: Array<[number, number]>,
  o: NoteStrokeOptions = {},
): NoteDocInput["ink"]["strokes"][number] {
  const pressureOf = (i: number): number =>
    o.pressureRamp && points.length > 1
      ? 0.2 + (0.7 * i) / (points.length - 1)
      : 0.5;
  return {
    tool: o.tool ?? "pen",
    color: o.color ?? INK_PEN_COLORS.black,
    weight: o.weight ?? 4,
    points: points.map(([x, y], i) => ({ x, y, p: pressureOf(i), t: 0 })),
  };
}

export function denseStroke(
  vertices: Array<[number, number]>,
  o: NoteStrokeOptions = {},
): NoteDocInput["ink"]["strokes"][number] {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i + 1 < vertices.length; i++) {
    const a = vertices[i] as [number, number];
    const b = vertices[i + 1] as [number, number];
    const steps = Math.max(
      1,
      Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 5),
    );
    for (let k = 0; k < steps; k++) {
      pts.push([
        a[0] + ((b[0] - a[0]) * k) / steps,
        a[1] + ((b[1] - a[1]) * k) / steps,
      ]);
    }
  }
  pts.push(vertices[vertices.length - 1] as [number, number]);
  return stroke(pts, o);
}

export function docOf(
  strokes: NoteDocInput["ink"]["strokes"],
  o: {
    background?: NoteDocInput["background"];
    paperHeightLogical?: number;
  } = {},
): NoteDoc {
  return noteDocSchema.parse({
    version: 1,
    ink: { width: 1000, strokes },
    ...(o.background !== undefined ? { background: o.background } : {}),
    ...(o.paperHeightLogical !== undefined
      ? { paperHeightLogical: o.paperHeightLogical }
      : {}),
  });
}

export const HIGHLIGHTER_STROKE_OPTIONS: NoteStrokeOptions = {
  tool: "highlighter",
  color: INK_HIGHLIGHTER.color,
  weight: INK_HIGHLIGHTER.weight,
};
