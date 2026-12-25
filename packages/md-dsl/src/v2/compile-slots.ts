import {
  type Material,
  type MaterialRef,
  type ParsedDocument,
  type Question,
  type QuestionGroup,
  matchingOptionsStudentSchema,
  materialPublicSchema,
  materialRefSchema,
  orderingItemStudentSchema,
  questionGroupPublicSchema,
} from "@tutor/contract";
import { SKIP, visit } from "unist-util-visit";
import { lintDocument } from "../lint/lint.ts";
import { visitMaterialSlots } from "./materials.ts";
import { studentStemMd, stemMdLeaksAnswers } from "./public-stem.ts";
import { expandSelectionIds } from "./references.ts";
import {
  canonicalName, isContainer, lineRange, processor, sliceLines, sliceRangeExcluding,
} from "./shared.ts";

type BoundQuestion = Question & {
  materials?: Material[];
  groups?: QuestionGroup[];
};

export class SlotCompilationError extends Error {}

function references(q: BoundQuestion): MaterialRef[] {
  return [
    ...(q.materialRefs ?? []),
    ...(q.groups ?? []).flatMap((g) => g.materialRefs ?? []),
  ];
}

// 题组和题目按并集授权。只有所有引用都选了片段，才裁剪到相应片段。
function publicMaterial(mat: Material, refs: MaterialRef[]) {
  const visible = materialPublicSchema.parse(mat);
  const selections = refs.filter((r) => r.material === mat.id);
  if (!selections.length) throw new SlotCompilationError("材料未被引用");
  const ids = visible.anchors.map((a) => a.id);
  const selected = new Set<string>();
  for (const ref of selections) {
    if (ref.segs === undefined) return visible;
    for (const id of expandSelectionIds(ref.segs, ids)) selected.add(id);
  }

  const lines = mat.contentMd.split(/\r?\n/);
  const tree = processor.parse(mat.contentMd);
  const ranges: [number, number][] = [];
  let index = 0;
  for (const child of tree.children) {
    if (!isContainer(child) || canonicalName(child) !== "seg") continue;
    if (selected.has(ids[index++])) ranges.push(lineRange(child));
  }
  if (!ranges.length || ranges.length !== selected.size) throw new SlotCompilationError("材料分段与引用不一致");
  const contentMd = ranges.map(([start, end]) => sliceLines(lines, start, end)).join("\n\n");
  const shown = new Set<string>();
  visitMaterialSlots(tree, (id, line) => {
    if (ranges.some(([start, end]) => start <= line && line <= end)) shown.add(id);
  });
  return {
    ...visible,
    contentMd,
    anchors: visible.anchors.filter((a) => selected.has(a.id)).map((a, order) => ({ ...a, order })),
    slots: visible.slots.filter((s) => shown.has(s.id)),
    mediaPaths: visible.mediaPaths.filter((src) => contentMd.includes(src)),
  };
}

export function publicQuestionFields(q: BoundQuestion) {
  const refs = references(q);
  const materials = q.materials?.filter((mat) => refs.some((r) => r.material === mat.id));
  return {
    ...(q.wordMin === undefined ? {} : { wordMin: q.wordMin }),
    ...(q.wordMax === undefined ? {} : { wordMax: q.wordMax }),
    ...(q.matchingOptions && { matchingOptions: matchingOptionsStudentSchema.parse(q.matchingOptions) }),
    ...(q.orderingItems && { orderingItems: q.orderingItems.map((it) => orderingItemStudentSchema.parse(it)) }),
    ...(q.materialRefs && { materialRefs: q.materialRefs.map((ref) => materialRefSchema.parse(ref)) }),
    ...(materials?.length && { materials: materials.map((mat) => publicMaterial(mat, refs)) }),
    ...(q.groups && { groups: q.groups.map((group) => questionGroupPublicSchema.parse(group)) }),
  };
}

function assertPublic(value: unknown): void {
  if (typeof value === "string") {
    if (stemMdLeaksAnswers(value) || /:::\s*(answer|variant|hint|rubric|explain|analysis|solution)\b|\bdistractor\s*=|artifacts_principal\//i.test(value)) {
      throw new SlotCompilationError("公开题面含有受限内容");
    }
  } else if (value !== null && typeof value === "object") {
    for (const field of Object.values(value)) assertPublic(field);
  }
}

export function compileParsedSlots(doc: ParsedDocument) {
  const issue = doc.issues.find((entry) => entry.level === "error");
  if (issue) throw new SlotCompilationError(issue.code + " " + issue.message);
  const groupFor = new Map<string, QuestionGroup>();
  for (const group of doc.groups ?? []) {
    for (const id of group.questionIds) groupFor.set(id, group);
  }
  const materials = new Map((doc.materials ?? []).map((mat) => [mat.id, mat]));
  return doc.units.flatMap((unit) => unit.questions.map((q) => {
    const group = groupFor.get(q.id);
    const restricted: BoundQuestion = { ...q, ...(group && { groups: [group] }) };
    const ids = new Set(references(restricted).map((r) => r.material));
    if (ids.size) {
      restricted.materials = Array.from(ids, (id) => {
        const mat = materials.get(id);
        if (!mat) throw new SlotCompilationError("缺少引用的材料");
        return mat;
      });
    }
    const visible = {
      type: q.type,
      stemMd: studentStemMd(q),
      ...(q.options && { options: q.options.map(({ text }) => ({ text })) }),
      ...publicQuestionFields(restricted),
    };
    assertPublic(visible);
    return { id: q.id, unit: unit.id, public: visible, restricted };
  }));
}

export function compileSlots(md: string) {
  return compileParsedSlots(lintDocument(md).parsed);
}

// 单元和讲义的正文只展示独立说明。题内内容和材料由各自的公开组件承担。
export function publicDocumentBody(md: string): string {
  const lines = md.split(/\r?\n/);
  const excluded: [number, number][] = [];
  visit(processor.parse(md), (node) => {
    if (node.type === "yaml" || (isContainer(node) &&
      /^(question|material|group|answer|variant|hint|rubric|solution|analysis|explain)$/.test(canonicalName(node)))) {
      excluded.push(lineRange(node));
      return SKIP;
    }
    return undefined;
  });
  return sliceRangeExcluding(lines, 1, lines.length, excluded).replace(/<!--[\s\S]*?-->/g, "").trim();
}
