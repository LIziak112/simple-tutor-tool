import { describe, expect, it } from "vitest";
import { formatActiveSec } from "./format-active-sec";

describe("formatActiveSec", () => {
  it("格式化空值、纯秒、整分与分秒组合", () => {
    expect(formatActiveSec(null)).toBe("—");
    expect(formatActiveSec(0)).toBe("0 秒");
    expect(formatActiveSec(45)).toBe("45 秒");
    expect(formatActiveSec(120)).toBe("2 分");
    expect(formatActiveSec(150)).toBe("2 分 30 秒");
  });
});
