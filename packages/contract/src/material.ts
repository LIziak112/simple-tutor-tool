import { z } from "zod";

/**
 * 共享材料与题组契约：
 * - 物理布局采用顶层引用式（::::material 与 ::::group 经 ::ref 引用子题与材料，仅一层）；
 * - sourceMd 为作者源文，anchors/slots/引用索引为抽取副本；
 * - materialPublicSchema / questionGroupPublicSchema 为学生端公开投影手写白名单（fail closed）。
 */

const slotKindSchema = z.enum(["text", "choice", "match"]);
export type SlotKind = z.infer<typeof slotKindSchema>;

const materialAnchorSchema = z.object({
  id: z.string().min(1),
  order: z.number().int().min(0),
});

export const materialSlotSchema = z.object({
  id: z.string().min(1),
  slotKind: slotKindSchema,
  order: z.number().int().min(0),
});
export type MaterialSlot = z.infer<typeof materialSlotSchema>;

export const materialRefSchema = z.object({
  material: z.string().min(1),
  segs: z.string().min(1).optional(),
  slot: z.string().min(1).optional(),
  slots: z.string().min(1).optional(),
});
export type MaterialRef = z.infer<typeof materialRefSchema>;

export const materialSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  sourceMd: z.string(),
  contentMd: z.string(),
  anchors: z.array(materialAnchorSchema).default([]),
  slots: z.array(materialSlotSchema).default([]),
  mediaPaths: z.array(z.string().min(1)).default([]),
});
export type Material = z.infer<typeof materialSchema>;

export const materialPublicSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  contentMd: z.string(),
  anchors: z.array(materialAnchorSchema).default([]),
  slots: z.array(materialSlotSchema).default([]),
  mediaPaths: z.array(z.string().min(1)).default([]),
});

export const questionGroupSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  label: z.string().optional(),
  sourceMd: z.string(),
  introMd: z.string(),
  materialRefs: z.array(materialRefSchema).default([]),
  questionIds: z.array(z.string().min(1)).default([]),
});
export type QuestionGroup = z.infer<typeof questionGroupSchema>;

export const questionGroupPublicSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  label: z.string().optional(),
  introMd: z.string(),
  materialRefs: z.array(materialRefSchema).default([]),
  questionIds: z.array(z.string().min(1)).default([]),
});

export const unitGroupSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  label: z.string().optional(),
  materialRefs: z.array(materialRefSchema).default([]),
  questionIds: z.array(z.string().min(1)).default([]),
});

const MATERIAL_ID_PREFIX = "mat-";
const GROUP_ID_PREFIX = "grp-";
const SEGMENT_ID_PREFIX = "seg-";
const SLOT_ID_PREFIX = "slot-";
const OPTION_ID_PREFIX = "opt-";
const ITEM_ID_PREFIX = "item-";

export function defaultMaterialIdOf(unitId: string, ordinal: number): string {
  return `${MATERIAL_ID_PREFIX}${unitId}-${ordinal}`;
}

export function defaultGroupIdOf(unitId: string, ordinal: number): string {
  return `${GROUP_ID_PREFIX}${unitId}-${ordinal}`;
}

export function defaultSegmentIdOf(ordinal: number): string {
  return `${SEGMENT_ID_PREFIX}${ordinal}`;
}

export function defaultSlotIdOf(ordinal: number): string {
  return `${SLOT_ID_PREFIX}${ordinal}`;
}

export function defaultOptionIdOf(questionId: string, ordinal: number): string {
  return `${OPTION_ID_PREFIX}${questionId}-${ordinal}`;
}

export function defaultItemIdOf(questionId: string, ordinal: number): string {
  return `${ITEM_ID_PREFIX}${questionId}-${ordinal}`;
}

/** 材料与题组教师端片段编辑/删除契约 */

const materialAffectedRefSchema = z.object({
  ownerKind: z.enum(["group", "question"]),
  ownerId: z.string().min(1),
  refOrder: z.number().int().min(0),
});

export const materialDetailSchema = z.object({
  id: z.string().min(1),
  unitId: z.string().min(1),
  title: z.string().optional(),
  sourceMd: z.string(),
  version: z.number().int().min(1),
  updatedAt: z.string(),
});

export const materialUpdateRequestSchema = z.object({
  sourceMd: z.string().min(1, "sourceMd 不能为空"),
});

export const materialUpdateDataSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().min(1),
  updatedAt: z.string(),
  affectedRefs: z.array(materialAffectedRefSchema),
});

export const materialDeleteDataSchema = z.object({
  id: z.string().min(1),
  deletedAt: z.string(),
  affectedRefs: z.array(materialAffectedRefSchema),
});

export const questionGroupDetailSchema = z.object({
  id: z.string().min(1),
  unitId: z.string().min(1),
  title: z.string().optional(),
  label: z.string().optional(),
  sourceMd: z.string(),
  version: z.number().int().min(1),
  updatedAt: z.string(),
});

export const questionGroupUpdateDataSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().min(1),
  updatedAt: z.string(),
  affectedQuestionIds: z.array(z.string().min(1)),
});

export const questionGroupDeleteDataSchema = z.object({
  id: z.string().min(1),
  deletedAt: z.string(),
  affectedQuestionIds: z.array(z.string().min(1)),
});
