/**
 * 纯函数判分包（§5.6）：服务端交卷时权威执行，客户端结果不可信（AGENTS.md 硬性规则 4）。
 * 无 IO、无服务端依赖：依赖 @tutor/contract 的类型（Question / StudentAnswer）与
 * T7.4 题型能力表 questionCapabilityBindings（T7.5 起判分路由的数据源）。
 */
export { grade } from "./grade.ts";
export { judgeOf, normalize } from "./normalize.ts";
export type { Rational } from "./rational.ts";
export { equivalent, parseRational } from "./rational.ts";
export { isUnanswered } from "./unanswered.ts";
export { assertValidatorCoverage } from "./validator-registry.ts";
