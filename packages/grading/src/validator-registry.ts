import {
  type Question,
  questionCapabilityBindings,
  type StudentAnswer,
} from "@tutor/contract";
import { judgeOf } from "./normalize.ts";
import { equivalent } from "./rational.ts";

/**
 * 服务端校验器注册表（T7.5，方案 §4.3「题型与校验器的桥接」）：
 * 按契约题型表（questionCapabilityBindings）的 validatorId 登记纯函数，
 * grade() 经题型表查找后执行；rubric / unverifiable 形态在 grade 侧直接
 * 返回 null（人工批改），exact 才进入此处登记的校验器。
 *
 * 纪律（清单边界）：不增加 reason 载荷、部分得分、自动步骤判分、题目级
 * 判分策略或学生校验 API；校验器为纯函数（无 IO、无异常出口）。
 *
 * 内置登记在模块加载期完成（与 contract/directives.ts 注册表同款模式）；
 * 机制 API（registerValidator 等）不进包桶导出，测试直连本文件使用。
 */

/** 校验器签名：接受教师侧完整题目（含 answers）与可缺省的学生答案（未作答） */
export type GradeValidator = (
  question: Question,
  answer?: StudentAnswer,
) => boolean | null;

const validators = new Map<string, GradeValidator>();

/** 登记一个校验器；validatorId 重复即抛错（注册冲突在登记期暴露） */
export function registerValidator(id: string, fn: GradeValidator): void {
  if (validators.has(id)) {
    throw new Error(`校验器 ${id} 重复注册：validatorId 必须唯一`);
  }
  validators.set(id, fn);
}

/** 按 validatorId 查找校验器；未登记返回 undefined（grade 侧兜底 null） */
export function getValidator(id: string): GradeValidator | undefined {
  return validators.get(id);
}

/** 已登记的 validatorId 清单（测试与完备性检查用） */
export function listValidatorIds(): string[] {
  return [...validators.keys()];
}

/**
 * 注册完备性检查（启动/测试期调用）：契约题型表引用的 validatorId 必须
 * 全部有服务端实现——缺失即注册遗漏（开发错误），不能让正常题静默换成
 * 另一种判分。服务器入口（apps/server/src/index.ts）启动时调用本函数；
 * 正常 grade 路径不调用它，继续保持无异常行为。
 */
export function assertValidatorCoverage(): void {
  const missing = Object.values(questionCapabilityBindings)
    .map((binding) => binding.validatorId)
    .filter((id) => !validators.has(id));
  if (missing.length > 0) {
    throw new Error(
      `契约题型表引用的校验器缺少服务端实现：${missing.join("、")}（注册遗漏，属开发错误）`,
    );
  }
}

// ---------- 内置校验器 ----------

function isValidOptionIndex(
  idx: number,
  optionCount: number | undefined,
): boolean {
  return (
    Number.isInteger(idx) &&
    idx >= 0 &&
    (optionCount === undefined || idx < optionCount)
  );
}

/** 判断题：学生答案归一化为布尔（旧版 judgeOf 写法全集；无法识别返回 null） */
function judgeValueOf(value: boolean | string): boolean | null {
  if (typeof value === "boolean") return value;
  const normalized = judgeOf(value);
  if (normalized === null) return null;
  return normalized === "正确";
}

/** 判断题校验器：answers.value 与学生布尔/写法归一结果比较；未作答 → false（D1） */
function gradeJudge(
  question: Question,
  answer?: StudentAnswer,
): boolean | null {
  if (answer === undefined) return false;
  const answers = question.answers;
  if (answers?.kind !== "judge" || answer.kind !== "judge") return null;
  const picked = judgeValueOf(answer.value);
  if (picked === null) return null;
  return picked === answers.value;
}

/** 单选题校验器：下标严格要求非负整数且在 options 范围内；越界或非法判 false；未作答 → false（D1） */
function gradeChoice(
  question: Question,
  answer?: StudentAnswer,
): boolean | null {
  if (answer === undefined) return false;
  const answers = question.answers;
  if (answers?.kind !== "choice" || answer.kind !== "choice") return null;
  const optionCount = question.options?.length;
  if (!isValidOptionIndex(answer.index, optionCount)) return false;
  return answer.index === answers.index;
}

/**
 * 多选题校验器：全对才 true（§5.6）；空选=未作答判 false（D1）、任一非整数/负数/越界 false；
 * 未作答（answer 缺省）→ false（D1）。
 */
function gradeMulti(
  question: Question,
  answer?: StudentAnswer,
): boolean | null {
  if (answer === undefined) return false;
  const answers = question.answers;
  if (answers?.kind !== "multi" || answer.kind !== "multi") return null;
  if (answer.indexes.length === 0) return false;
  const optionCount = question.options?.length;
  if (answer.indexes.some((idx) => !isValidOptionIndex(idx, optionCount))) {
    return false;
  }
  const expected = new Set(answers.indexes);
  const picked = new Set(answer.indexes);
  if (picked.size !== expected.size) return false;
  for (const index of picked) {
    if (!expected.has(index)) return false;
  }
  return true;
}

/**
 * 填空题校验器：恒返回 null——fill 全人工批改（2026-10-02 产品决策）。
 */
function gradeFill(
  _question: Question,
  _answer?: StudentAnswer,
): boolean | null {
  return null;
}

/**
 * 新题型校验器（TT-05a 域②，决策记录 §5.7.1/D12）：response/matching/ordering 恒 null。
 */
function gradeNewKindAlwaysNull(
  _question: Question,
  _answer?: StudentAnswer,
): boolean | null {
  return null;
}

/**
 * 手写题（solve/apply/find-error）校验器：三题型共享同一实现；
 * 有最终答案且题目给了 :::answer 才自动判，否则 null 待批。
 */
function gradeHandwritten(
  question: Question,
  answer?: StudentAnswer,
): boolean | null {
  if (answer === undefined) return null;
  const answers = question.answers;
  if (answers?.kind !== "final" || answer.kind !== "final") return null;
  const finalAnswer = answer.finalAnswer.trim();
  if (finalAnswer.length === 0) return null;
  return equivalent(finalAnswer, answers.answer);
}

registerValidator("judge", gradeJudge);
registerValidator("choice", gradeChoice);
registerValidator("multi", gradeMulti);
registerValidator("fill", gradeFill);
registerValidator("solve", gradeHandwritten);
registerValidator("apply", gradeHandwritten);
registerValidator("find-error", gradeHandwritten);
registerValidator("response", gradeNewKindAlwaysNull);
registerValidator("matching", gradeNewKindAlwaysNull);
registerValidator("ordering", gradeNewKindAlwaysNull);
