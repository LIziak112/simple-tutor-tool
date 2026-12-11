import { describe, expect, it } from "vitest";
import {
  equivalent,
  MAX_RATIONAL_INPUT_LENGTH,
  parseRational,
} from "./rational";

/**
 * 数值等价（§5.6 新增，旧版只有 normalize 全等）：
 * 简单有理数（整数/有限小数/分数/\frac/\dfrac/\tfrac/\cfrac）解析为 bigint 精确比较。
 */

describe("parseRational：简单有理数解析", () => {
  it("整数（含前导零）解析为分母 1 的有理数", () => {
    expect(parseRational("8")).toEqual({ num: 8n, denom: 1n });
    expect(parseRational("-3")).toEqual({ num: -3n, denom: 1n });
    expect(parseRational("08")).toEqual({ num: 8n, denom: 1n });
    expect(parseRational("+7")).toEqual({ num: 7n, denom: 1n });
  });

  it("有限小数（含 .5 与尾随零）解析为精确分数", () => {
    expect(parseRational("0.5")).toEqual({ num: 1n, denom: 2n });
    expect(parseRational(".5")).toEqual({ num: 1n, denom: 2n });
    expect(parseRational("-2.25")).toEqual({ num: -9n, denom: 4n });
    expect(parseRational("5.0")).toEqual({ num: 5n, denom: 1n });
    expect(parseRational("0.50")).toEqual({ num: 1n, denom: 2n });
  });

  it("分数 a/b（符号在分子、分母归正）", () => {
    expect(parseRational("1/2")).toEqual({ num: 1n, denom: 2n });
    expect(parseRational("-3/4")).toEqual({ num: -3n, denom: 4n });
    expect(parseRational("4/-8")).toEqual({ num: -1n, denom: 2n });
    expect(parseRational("6/3")).toEqual({ num: 2n, denom: 1n });
  });

  it("\\frac / \\dfrac / \\tfrac / \\cfrac（含分子带负号、整体带符号、省略花括号）", () => {
    expect(parseRational("\\frac{1}{2}")).toEqual({ num: 1n, denom: 2n });
    expect(parseRational("\\dfrac{1}{2}")).toEqual({ num: 1n, denom: 2n });
    expect(parseRational("\\tfrac{1}{2}")).toEqual({ num: 1n, denom: 2n });
    expect(parseRational("\\cfrac{1}{2}")).toEqual({ num: 1n, denom: 2n });
    expect(parseRational("\\frac{-1}{2}")).toEqual({ num: -1n, denom: 2n });
    expect(parseRational("-\\frac{1}{2}")).toEqual({ num: -1n, denom: 2n });
    expect(parseRational("-\\tfrac{1}{2}")).toEqual({ num: -1n, denom: 2n });
    expect(parseRational("\\frac12")).toEqual({ num: 1n, denom: 2n });
    expect(parseRational("\\tfrac12")).toEqual({ num: 1n, denom: 2n });
  });

  it("分母为 0（含 \\frac{1}{0}）返回 null，不抛异常", () => {
    expect(parseRational("1/0")).toBeNull();
    expect(parseRational("0/0")).toBeNull();
    expect(parseRational("\\frac{1}{0}")).toBeNull();
  });

  it("非简单有理数形态返回 null", () => {
    expect(parseRational("")).toBeNull();
    expect(parseRational("abc")).toBeNull();
    expect(parseRational("1e3")).toBeNull();
    expect(parseRational("50%")).toBeNull();
    expect(parseRational("1+2")).toBeNull();
    expect(parseRational("\\frac{\\frac{1}{2}}{3}")).toBeNull();
    expect(parseRational("\\frac{1}{2}米")).toBeNull();
    expect(parseRational("5.")).toBeNull();
    expect(parseRational("1 2")).toBeNull();
  });

  it("上限内超浮点精度数字串用 bigint 精确解析", () => {
    expect(parseRational("1000000000000000000000000")).toEqual({
      num: 1000000000000000000000000n,
      denom: 1n,
    });
    expect(parseRational("1000000000000000000000000/2")).toEqual({
      num: 500000000000000000000000n,
      denom: 1n,
    });
  });

  it("超过 128 字符及 125KB 相邻斐波那契分数在 < 5ms 返回 null", () => {
    expect(
      parseRational("1".repeat(MAX_RATIONAL_INPUT_LENGTH + 1)),
    ).toBeNull();

    // 快速倍增法 O(log N) 构造 >125KB 的相邻斐波那契分数（欧几里得 gcd 最坏情况输入）
    const fibPair = (n: number): [bigint, bigint] => {
      if (n === 0) return [0n, 1n];
      const [a, b] = fibPair(Math.floor(n / 2));
      const c = a * (2n * b - a);
      const d = a * a + b * b;
      return n % 2 === 0 ? [c, d] : [d, c + d];
    };
    const [fn, fn1] = fibPair(307_000);
    const fibFraction = `${fn1.toString()}/${fn.toString()}`;
    expect(fibFraction.length).toBeGreaterThan(125_000);

    const t0 = performance.now();
    const parsed = parseRational(fibFraction);
    const elapsedMs = performance.now() - t0;

    expect(parsed).toBeNull();
    expect(elapsedMs).toBeLessThan(5);
  });
});

describe("equivalent：答案等价比较（normalize 全等 → 数值等价）", () => {
  it("快路径：normalize 全等即等价，\\leftarrow 与 \\rightarrow 严格不等价", () => {
    expect(equivalent("x = 1", "x=1")).toBe(true);
    expect(equivalent("$(-3)+7$", "\\left(-3\\right)+7")).toBe(true);
    expect(equivalent("x=1", "x=2")).toBe(false);
    expect(equivalent("A\\leftarrow B", "A\\rightarrow B")).toBe(false);
  });

  it("验收：\\frac{1}{2} = \\dfrac{1}{2} = \\tfrac{1}{2} = 0.5 = 1/2 = .5（含 \\(...\\) 与细空格）", () => {
    const forms = [
      "0.5",
      "1/2",
      "\\frac{1}{2}",
      "\\dfrac{1}{2}",
      "\\tfrac{1}{2}",
      "\\( \\tfrac{1}{2}\\, \\)",
      ".5",
      "0.50",
    ];
    for (const a of forms) {
      for (const b of forms) {
        expect(equivalent(a, b)).toBe(true);
      }
    }
  });

  it("负数形态与全角/连字符负号变体经 normalize 后数值等价", () => {
    expect(equivalent("－0.5", "-1/2")).toBe(true);
    expect(equivalent("\u20100.5", "-1/2")).toBe(true);
    expect(equivalent("\u2011\\tfrac{1}{2}", "-0.5")).toBe(true);
    expect(equivalent("−\\frac{1}{2}", "-0.5")).toBe(true);
    expect(equivalent("-\\dfrac{2}{4}", "0.5")).toBe(false);
  });

  it("大数与分数的 bigint 精确等价（浮点比较会失真）", () => {
    expect(
      equivalent("1000000000000000000000000/2", "500000000000000000000000"),
    ).toBe(true);
    expect(
      equivalent("1000000000000000000000001/2", "500000000000000000000000"),
    ).toBe(false);
  });

  it("有限小数与分数只在精确相等时等价（1/3 ≠ 0.333，含超长小数）", () => {
    expect(equivalent("1/3", "0.333")).toBe(false);
    expect(equivalent("1/3", "0.333333333333333333333333")).toBe(false);
    expect(equivalent("2/4", "0.5")).toBe(true);
  });

  it("分母为 0 的两份写法：同文本全等成立、跨写法不构成数值等价", () => {
    expect(equivalent("1/0", "1/0")).toBe(true);
    expect(equivalent("1/0", "2/0")).toBe(false);
    expect(equivalent("\\frac{1}{0}", "1/0")).toBe(false);
  });

  it("一侧数值一侧非数值：仅当 normalize 全等", () => {
    expect(equivalent("8", "8米")).toBe(false);
    expect(equivalent("0.5", "1/2米")).toBe(false);
    expect(equivalent("1e3", "1e3")).toBe(true);
  });
});
