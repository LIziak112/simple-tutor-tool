import { aggregateSealedTime } from "@tutor/contract";
import { describe, expect, it } from "vitest";
import {
  attemptTimeLabel,
  formatActiveSec,
  formatActivitySec,
  formatResultCounts,
  responseTimeLabel,
} from "./attempt-time-label";

it("formatActivitySec：秒 / 分秒 / 整分", () => {
  expect(formatActivitySec(0)).toBe("0 秒");
  expect(formatActivitySec(45)).toBe("45 秒");
  expect(formatActivitySec(90)).toBe("1 分 30 秒");
  expect(formatActivitySec(600)).toBe("10 分钟");
});

it("缺证、历史和真实零秒区分展示", () => {
  expect(
    attemptTimeLabel(
      aggregateSealedTime([
        {
          state: "unknown",
          reason: "no_client_evidence",
          activeSec: null,
          observedSec: null,
        },
      ]),
    ),
  ).toContain("未完整记录");
  expect(
    attemptTimeLabel({ metric: "legacy_focus", version: null, activeSec: 0 }),
  ).toBe("历史焦点用时 0 秒");
  expect(
    responseTimeLabel({
      metric: "question_activity_sealed",
      version: 1,
      value: {
        state: "available",
        activeSec: 0,
        observedSec: 0,
        actions: 1,
        viewed: true,
      },
    }),
  ).toBe("活动用时 0 秒");
});

describe("formatActiveSec 与 formatResultCounts 收敛验证", () => {
  it("formatActiveSec：空值与紧凑整分口径", () => {
    expect(formatActiveSec(null)).toBe("—");
    expect(formatActiveSec(0)).toBe("0 秒");
    expect(formatActiveSec(45)).toBe("45 秒");
    expect(formatActiveSec(120)).toBe("2 分");
    expect(formatActiveSec(150)).toBe("2 分 30 秒");
  });

  it("formatResultCounts：做对、待批、待自评与空值保护", () => {
    expect(
      formatResultCounts({
        correctCount: 0,
        totalCount: 5,
        pendingCount: 0,
        pendingSelfReviewCount: 0,
      }),
    ).toBe("做对 0 / 5 题");
    const counts = {
      correctCount: 2,
      totalCount: 5,
      pendingCount: 1,
      pendingSelfReviewCount: 1,
    };
    expect(formatResultCounts(counts)).toBe("做对 2 / 5 题 · 待批 1 题 · 待自评 1 题");
    expect(formatResultCounts(counts, false)).toBe("做对 2 / 5 题");
    expect(formatResultCounts(undefined)).toBe("—");
    expect(formatResultCounts(null)).toBe("—");
  });
});
