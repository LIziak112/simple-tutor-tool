import {
  defaultGroupIdOf,
  defaultMaterialIdOf,
  defaultSegmentIdOf,
  defaultSlotIdOf,
  type LintIssue,
  type Material,
  type MaterialRef,
  type MaterialSlot,
  type QuestionGroup,
} from "@tutor/contract";
import type { Root, RootContent } from "mdast";
import type { ContainerDirective, LeafDirective } from "mdast-util-directive";
import type { Node } from "unist";
import { SKIP, visit } from "unist-util-visit";
import type { QmRefSite } from "./references.ts";
import {
  canonicalName,
  innerEndLine,
  isContainer,
  lineRange,
  makeIssue,
  processor,
  sliceInnerLines,
  sliceLines,
  sliceRangeExcluding,
} from "./shared.ts";
import { scanBlankMarkers } from "./stem-markers.ts";

/**
 * 材料/组实体抽取（TT-06 两遍解析第一遍，§5.2.1/§5.2.2/§5.2.3）。
 */

/** 槽位标记：{{slot-id}}（内容不含花括号；空内容 → 缺省 id） */
const SLOT_MARKER_RE = /\{\{([^{}]*)\}\}/g;

/**
 * 槽位编号正文（单一事实来源）：`{{slot-id}}` → `**（N）**`（N = 该材料槽位序，1 起）。
 * - 复用与 collectSlots 一致的 AST 遍历，整体跳过 math / inlineMath / code / inlineCode 子树
 *   （保护 `$a_{{s1}}$` 等公式下标不被替换成 `**（1）**` 破坏 KaTeX）；
 * - 按原文偏移收集并倒序替换，避免字符实体或转义引起偏移漂移；
 * - 匿名槽位 `{{}}` 按材料槽位序 `defaultSlotIdOf(markerOrdinal)` 回查，兼容传入单独匿名序列时的
 *   `defaultSlotIdOf(anonymousOrdinal)` 回查；未声明 id 的标记原样保留。
 */
export function slotNumberedContentOf(
  contentMd: string,
  slots: readonly { readonly id: string; readonly order?: number }[],
): string {
  if (slots.length === 0 || !contentMd.includes("{{")) return contentMd;
  const ordinalById = new Map(
    slots.map((slot, index) => [slot.id, (slot.order ?? index) + 1] as const),
  );
  const replacements: Array<{
    readonly from: number;
    readonly to: number;
    readonly text: string;
  }> = [];
  let markerOrdinal = 0;
  let anonymousOrdinal = 0;

  visit(processor.parse(contentMd), (current) => {
    if (
      current.type === "math" ||
      current.type === "inlineMath" ||
      current.type === "code" ||
      current.type === "inlineCode"
    ) {
      return SKIP;
    }
    if (current.type !== "text") return undefined;
    const start = current.position?.start.offset;
    const end = current.position?.end.offset;
    if (start === undefined || end === undefined) return undefined;
    const raw = contentMd.slice(start, end);
    for (const match of raw.matchAll(SLOT_MARKER_RE)) {
      const relIndex = match.index ?? 0;
      let backslashes = 0;
      for (let k = relIndex - 1; k >= 0 && raw[k] === "\\"; k -= 1) {
        backslashes += 1;
      }
      if (backslashes % 2 !== 0) continue;

      markerOrdinal += 1;
      const explicit = (match[1] ?? "").trim();
      let ordinal: number | undefined;
      if (explicit.length > 0) {
        ordinal = ordinalById.get(explicit);
      } else {
        anonymousOrdinal += 1;
        // 片段开头可能已裁去其他槽，匿名槽仍按完整材料上的位置显示。
        const original = slots[markerOrdinal - 1];
        const sourceOrdinal = original?.order === undefined ? undefined : original.order + 1;
        ordinal =
          sourceOrdinal !== undefined && original?.id === defaultSlotIdOf(sourceOrdinal)
            ? sourceOrdinal
            : ordinalById.get(defaultSlotIdOf(markerOrdinal)) ??
              ordinalById.get(defaultSlotIdOf(anonymousOrdinal));
      }
      if (ordinal !== undefined) {
        replacements.push({
          from: start + relIndex,
          to: start + relIndex + match[0].length,
          text: `**（${ordinal}）**`,
        });
      }
    }
    return undefined;
  });

  if (replacements.length === 0) return contentMd;
  replacements.sort((a, b) => b.from - a.from);
  let result = contentMd;
  for (const item of replacements) {
    result = result.slice(0, item.from) + item.text + result.slice(item.to);
  }
  return result;
}

export function isMaterialContainer(node: Node): node is ContainerDirective {
  return isContainer(node) && canonicalName(node) === "material";
}

export function isGroupContainer(node: Node): node is ContainerDirective {
  return isContainer(node) && canonicalName(node) === "group";
}

function isRefDirective(node: Node): node is LeafDirective {
  return (
    node.type === "leafDirective" &&
    canonicalName(node as LeafDirective) === "ref"
  );
}

export function parseRefAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z][a-zA-Z0-9-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))/g;
  for (const match of raw.matchAll(re)) {
    const key = match[1];
    if (key === undefined) continue;
    attrs[key] = match[2] ?? match[3] ?? match[4] ?? "";
  }
  return attrs;
}

export function materialRefOf(
  attrs: Readonly<Record<string, string | null | undefined>>,
): MaterialRef | undefined {
  const material = attrs.material?.trim();
  if (material === undefined || material.length === 0) return undefined;
  const ref: Record<string, string> = { material };
  for (const key of ["segs", "slot", "slots"] as const) {
    const value = attrs[key]?.trim();
    if (value !== undefined && value.length > 0) ref[key] = value;
  }
  return ref as MaterialRef;
}

export interface MaterialsContext {
  readonly lines: readonly string[];
  readonly unitId: string;
  readonly issues: LintIssue[];
}

export interface MaterialsResult {
  readonly materials: Material[];
  readonly groups: QuestionGroup[];
  readonly containerRanges: ReadonlyArray<readonly [number, number]>;
  readonly sites: QmRefSite[];
  readonly entityLines: ReadonlyMap<string, number>;
}

export function extractMaterialsAndGroups(
  children: readonly RootContent[],
  ctx: MaterialsContext,
): MaterialsResult {
  const { lines, issues } = ctx;
  const materials: Material[] = [];
  const groups: QuestionGroup[] = [];
  const containerRanges: Array<[number, number]> = [];
  const sites: QmRefSite[] = [];
  const entityLines = new Map<string, number>();

  let firstHeadingLine: number | undefined;
  for (const child of children) {
    if (child.type === "heading" && child.depth === 1) {
      firstHeadingLine = child.position?.start.line;
      break;
    }
  }

  const seenMaterialIds = new Map<string, number>();
  const seenGroupIds = new Map<string, number>();
  let materialOrdinal = 0;
  let groupOrdinal = 0;

  for (const child of children) {
    if (isMaterialContainer(child) || isGroupContainer(child)) {
      const [start, end] = lineRange(child);
      containerRanges.push([start, end]);
      if (
        firstHeadingLine !== undefined &&
        start < firstHeadingLine &&
        !beforeHeadingReported(issues)
      ) {
        issues.push(
          makeIssue(
            "warning",
            start,
            1,
            "MATERIAL_BEFORE_FIRST_HEADING",
            `材料/组容器（第 ${start} 行）声明在首个 H1 标题之前：与题块同规则，材料与组必须写在首个标题之后；请把它移到标题之后`,
          ),
        );
      }
    }
    if (isMaterialContainer(child)) {
      materialOrdinal += 1;
      const material = extractMaterial(child, {
        lines,
        issues,
        unitId: ctx.unitId,
        ordinal: materialOrdinal,
        seenMaterialIds,
      });
      entityLines.set(material.id, lineRange(child)[0]);
      materials.push(material);
    } else if (isGroupContainer(child)) {
      groupOrdinal += 1;
      const group = extractGroup(child, {
        lines,
        issues,
        unitId: ctx.unitId,
        ordinal: groupOrdinal,
        seenGroupIds,
        sites,
      });
      entityLines.set(group.id, lineRange(child)[0]);
      groups.push(group);
    }
  }
  return { materials, groups, containerRanges, sites, entityLines };
}

function beforeHeadingReported(issues: readonly LintIssue[]): boolean {
  return issues.some((i) => i.code === "MATERIAL_BEFORE_FIRST_HEADING");
}

interface EntityContext {
  readonly lines: readonly string[];
  readonly issues: LintIssue[];
  readonly unitId: string;
  readonly ordinal: number;
}

function extractMaterial(
  node: ContainerDirective,
  ctx: EntityContext & {
    readonly seenMaterialIds: Map<string, number>;
  },
): Material {
  const { lines, issues } = ctx;
  const [start, end] = lineRange(node);
  const explicitId = node.attributes?.id?.trim();
  const id =
    explicitId !== undefined && explicitId.length > 0
      ? explicitId
      : defaultMaterialIdOf(ctx.unitId, ctx.ordinal);
  const title = firstAttr(node, "title");

  const firstSeen = ctx.seenMaterialIds.get(id);
  if (firstSeen === undefined) ctx.seenMaterialIds.set(id, start);
  else
    issues.push(
      makeIssue(
        "error",
        start,
        1,
        "MATERIAL_DUPLICATE_ID",
        `材料 id「${id}」（第 ${start} 行）与第 ${firstSeen} 行的材料重复：同一文档内材料 id 必须唯一（引用按 id 解析）`,
      ),
    );

  const anchors: Material["anchors"] = [];
  const seenSegIds = new Map<string, number>();
  let segOrdinal = 0;
  for (const child of node.children) {
    if (!isContainer(child) || canonicalName(child) !== "seg") continue;
    const [segStart] = lineRange(child);
    const segExplicit = child.attributes?.id?.trim();
    const segId =
      segExplicit !== undefined && segExplicit.length > 0
        ? segExplicit
        : defaultSegmentIdOf(segOrdinal + 1);
    const segFirst = seenSegIds.get(segId);
    if (segFirst === undefined) seenSegIds.set(segId, segStart);
    else
      issues.push(
        makeIssue(
          "error",
          segStart,
          1,
          "MATERIAL_DUPLICATE_ID",
          `片段锚点 id「${segId}」（第 ${segStart} 行）与本材料第 ${segFirst} 行的锚点重复：同一材料内锚点 id 必须唯一（segs= 引用按 id 解析）`,
        ),
      );
    anchors.push({ id: segId, order: anchors.length });
    segOrdinal += 1;
  }

  const slots = collectSlots(node, issues);
  const mediaPaths = collectMediaPaths(node);
  lintMaterialAnswers(node, lines, issues);

  const contentMd = sliceInnerLines(node, lines);
  if (contentMd === "") {
    issues.push(
      makeIssue(
        "error",
        start,
        1,
        "MATERIAL_EMPTY",
        `材料「${id}」（第 ${start} 行）正文为空：容器内没有任何非空行，材料是全卷学生共享的阅读内容；请补写正文或删除该容器`,
      ),
    );
  }

  return {
    id,
    ...(title !== undefined ? { title } : {}),
    sourceMd: sliceLines(lines, start, end),
    contentMd,
    anchors,
    slots,
    mediaPaths,
  };
}

/** 材料内答案型内容检测（MATERIAL_CONTAINS_ANSWER，安全重点） */
function lintMaterialAnswers(
  node: ContainerDirective,
  _lines: readonly string[],
  issues: LintIssue[],
): void {
  const answerDirectiveNames = new Set(["answer", "solution", "hint"]);
  visit(node, (current) => {
    if (
      current.type === "math" ||
      current.type === "inlineMath" ||
      current.type === "code" ||
      current.type === "inlineCode"
    ) {
      return SKIP;
    }
    if (isContainer(current)) {
      const name = canonicalName(current);
      if (answerDirectiveNames.has(name)) {
        const line = current.position?.start.line ?? 1;
        issues.push(
          makeIssue(
            "error",
            line,
            1,
            "MATERIAL_CONTAINS_ANSWER",
            `材料正文含答案型指令 :::${name}（第 ${line} 行）：材料是全卷学生共享内容，答案/详解/提示经材料正文会绕过学生端投影防线；请把 :::${name} 移进对应题目的 ::::question 内`,
          ),
        );
        return SKIP;
      }
    }
    return undefined;
  });

  for (const hit of scanBlankMarkers([node], {
    skipContainerNames: answerDirectiveNames,
  })) {
    if (hit.content.length === 0) continue;
    issues.push(
      makeIssue(
        "error",
        hit.line,
        hit.column,
        "MATERIAL_CONTAINS_ANSWER",
        `材料正文含填空标记 ${hit.decodedRaw}：[[…]] 携带参考答案，属教师侧内容；材料是学生共享内容，请把答案移进对应题目的题干`,
      ),
    );
  }
}

function extractGroup(
  node: ContainerDirective,
  ctx: EntityContext & {
    readonly seenGroupIds: Map<string, number>;
    readonly sites: QmRefSite[];
  },
): QuestionGroup {
  const { lines, issues } = ctx;
  const [start, end] = lineRange(node);
  const explicitId = node.attributes?.id?.trim();
  const id =
    explicitId !== undefined && explicitId.length > 0
      ? explicitId
      : defaultGroupIdOf(ctx.unitId, ctx.ordinal);
  const title = firstAttr(node, "title");
  const label = firstAttr(node, "label");

  const firstSeen = ctx.seenGroupIds.get(id);
  if (firstSeen === undefined) ctx.seenGroupIds.set(id, start);
  else
    issues.push(
      makeIssue(
        "error",
        start,
        1,
        "MATERIAL_DUPLICATE_ID",
        `组 id「${id}」（第 ${start} 行）与第 ${firstSeen} 行的组重复：同一文档内组 id 必须唯一`,
      ),
    );

  const materialRefs: QuestionGroup["materialRefs"] = [];
  const questionIds: string[] = [];
  const excluded: Array<[number, number]> = [];
  for (const child of node.children) {
    if (!isRefDirective(child)) continue;
    excluded.push(lineRange(child));
    const line = child.position?.start.line ?? start;
    const column = child.position?.start.column ?? 1;
    const ref = materialRefOf(child.attributes ?? {});
    if (ref !== undefined) {
      materialRefs.push(ref);
      ctx.sites.push({
        ownerKind: "group",
        ownerId: id,
        materialRef: ref,
        line,
        column,
      });
      continue;
    }
    const question = child.attributes?.question?.trim();
    if (question !== undefined && question.length > 0) {
      questionIds.push(question);
      ctx.sites.push({
        ownerKind: "group",
        ownerId: id,
        questionTarget: question,
        line,
        column,
      });
    }
  }

  return {
    id,
    ...(title !== undefined ? { title } : {}),
    ...(label !== undefined ? { label } : {}),
    sourceMd: sliceLines(lines, start, end),
    introMd: sliceRangeExcluding(
      lines,
      start + 1,
      innerEndLine(node, lines),
      excluded,
    ),
    materialRefs,
    questionIds,
  };
}

function firstAttr(node: ContainerDirective, key: string): string | undefined {
  const value = node.attributes?.[key]?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}

// 先在完整材料上编号，再由调用者按段筛选。匿名槽的编号取决于此前所有片段。
export function visitMaterialSlots(
  node: Root | ContainerDirective,
  accept: (id: string, line: number) => void,
): void {
  let ordinal = 0;
  visit(node, (current) => {
    if (
      current.type === "math" ||
      current.type === "inlineMath" ||
      current.type === "code" ||
      current.type === "inlineCode"
    ) {
      return SKIP;
    }
    if (current.type !== "text") return undefined;
    const line = current.position?.start.line ?? 1;
    for (const match of current.value.matchAll(SLOT_MARKER_RE)) {
      ordinal += 1;
      accept((match[1] ?? "").trim() || defaultSlotIdOf(ordinal), line);
    }
    return undefined;
  });
}

function collectSlots(
  node: ContainerDirective,
  issues: LintIssue[],
): MaterialSlot[] {
  const slots: MaterialSlot[] = [];
  const seenSlotIds = new Map<string, number>();
  visitMaterialSlots(node, (id, line) => {
    const firstSeen = seenSlotIds.get(id);
    if (firstSeen === undefined) seenSlotIds.set(id, line);
    else {
      issues.push(
        makeIssue(
          "error",
          line,
          1,
          "MATERIAL_DUPLICATE_ID",
          `槽位 id「${id}」（第 ${line} 行）与本材料第 ${firstSeen} 行的槽位重复：同一材料内槽位 id 必须唯一（slot=/slots= 引用与绑定按 id 解析）`,
        ),
      );
    }
    slots.push({ id, slotKind: "text", order: slots.length });
  });
  return slots;
}

function collectMediaPaths(node: ContainerDirective): string[] {
  const paths: string[] = [];
  visit(node, (current) => {
    if (current.type !== "leafDirective") return;
    if (canonicalName(current as LeafDirective) !== "image") return;
    const src = (current as LeafDirective).attributes?.src;
    if (typeof src === "string" && src.length > 0 && !paths.includes(src)) {
      paths.push(src);
    }
  });
  return paths;
}
