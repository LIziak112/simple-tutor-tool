/**
 * 错题本纯数据模型（零 React 依赖）：
 * 承载 URL 查询参数编解码、筛选预设文案、课程/考点/时间/错次复合筛选与三维度分组聚合。
 */
import type { WrongQuestionCard } from "@tutor/contract";
import dayjs from "dayjs";
import timezone from "dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import { DISPLAY_TZ } from "@/lib/time";

dayjs.extend(utc);
dayjs.extend(timezone);

/** 局部题号只在所属单元内唯一，分组方式和最新作答都不改变题目身份。 */
export function wrongQuestionKey(question: WrongQuestionCard): string {
  return JSON.stringify([question.originUnitId, question.questionId]);
}

export const WRONG_DAYS_OPTIONS = [7, 30, 90] as const;
export const WRONG_DAYS_LABELS: Record<
  (typeof WRONG_DAYS_OPTIONS)[number],
  string
> = {
  7: "最近 7 天",
  30: "最近 30 天",
  90: "最近 90 天",
};

export function wrongDaysLabel(days: number): string {
  return (
    WRONG_DAYS_LABELS[days as (typeof WRONG_DAYS_OPTIONS)[number]] ??
    `最近 ${days} 天`
  );
}

export const WRONG_MIN_OPTIONS = [2, 3] as const;
export const WRONG_MIN_LABELS: Record<
  (typeof WRONG_MIN_OPTIONS)[number],
  string
> = {
  2: "错 2 次及以上",
  3: "错 3 次及以上",
};

export function wrongMinLabel(min: number): string {
  return (
    WRONG_MIN_LABELS[min as (typeof WRONG_MIN_OPTIONS)[number]] ??
    `错 ${min} 次及以上`
  );
}

export type WrongTab = "pending" | "conquered";
export type WrongGroupMode = "unit" | "time" | "knowledge";
export type WrongDaysFilter = number;
export type WrongMinFilter = number;

export function parseBoundedInt(
  value: string,
  min: number,
  max: number,
): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max
    ? parsed
    : null;
}

export function parseWrongDaysFilter(value: string): WrongDaysFilter | null {
  return parseBoundedInt(value, 1, 3650);
}

export function parseWrongMinFilter(value: string): WrongMinFilter | null {
  return parseBoundedInt(value, 1, 99);
}

export function parseWrongKnowledgeFilter(raw: string | null): string[] {
  if (raw === null) return [];
  return [
    ...new Set(
      raw
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name !== ""),
    ),
  ];
}

export interface WrongQuestionsUrlState {
  tab: WrongTab;
  group: WrongGroupMode;
  courseId: string | null;
  knowledge: string[];
  days: WrongDaysFilter | null;
  wrongMin: WrongMinFilter | null;
}

export const DEFAULT_WRONG_QUESTIONS_URL_STATE: WrongQuestionsUrlState = {
  tab: "pending",
  group: "unit",
  courseId: null,
  knowledge: [],
  days: null,
  wrongMin: null,
};

export function parseWrongQuestionsUrl(
  search: URLSearchParams,
): WrongQuestionsUrlState {
  const group = search.get("group");
  const courseId = search.get("courseId");
  return {
    tab:
      search.get("tab") === "conquered" ||
      search.get("includeResolved") === "true"
        ? "conquered"
        : "pending",
    group: group === "time" || group === "knowledge" ? group : "unit",
    courseId: courseId !== null && courseId !== "" ? courseId : null,
    knowledge: parseWrongKnowledgeFilter(search.get("knowledge")),
    days: parseWrongDaysFilter(search.get("days") ?? ""),
    wrongMin: parseWrongMinFilter(search.get("wrongMin") ?? ""),
  };
}

export function wrongQuestionsUrlQuery(
  state: WrongQuestionsUrlState,
): URLSearchParams {
  const params = new URLSearchParams();
  if (state.tab !== DEFAULT_WRONG_QUESTIONS_URL_STATE.tab) {
    params.set("tab", state.tab);
  }
  if (state.group !== DEFAULT_WRONG_QUESTIONS_URL_STATE.group) {
    params.set("group", state.group);
  }
  if (state.courseId !== null) {
    params.set("courseId", state.courseId);
  }
  if (state.knowledge.length > 0) {
    params.set("knowledge", state.knowledge.join(","));
  }
  if (state.days !== null) {
    params.set("days", String(state.days));
  }
  if (state.wrongMin !== null) {
    params.set("wrongMin", String(state.wrongMin));
  }
  return params;
}

export function filterWrongQuestionsByCourse(
  questions: WrongQuestionCard[],
  courseId: string | null,
): WrongQuestionCard[] {
  if (courseId === null) return questions;
  return questions.filter((question) =>
    question.rounds.some((round) => round.courseId === courseId),
  );
}

export function filterWrongQuestions(
  questions: WrongQuestionCard[],
  state: Pick<
    WrongQuestionsUrlState,
    "courseId" | "knowledge" | "days" | "wrongMin"
  >,
  now: Date = new Date(),
): WrongQuestionCard[] {
  const { knowledge, days, wrongMin } = state;
  let result = filterWrongQuestionsByCourse(questions, state.courseId);
  if (knowledge.length > 0) {
    result = result.filter((question) =>
      question.knowledge.some((name) => knowledge.includes(name)),
    );
  }
  if (days !== null) {
    const cutoff = dayjs(now)
      .tz(DISPLAY_TZ)
      .startOf("day")
      .subtract(days - 1, "day")
      .utc()
      .toISOString();
    result = result.filter((question) => question.lastAt >= cutoff);
  }
  if (wrongMin !== null) {
    result = result.filter((question) => question.wrongCount >= wrongMin);
  }
  return result;
}

export function wrongKnowledgeOptions(
  questions: WrongQuestionCard[],
): Array<{ name: string; count: number }> {
  const countByName = new Map<string, number>();
  for (const question of questions) {
    for (const name of question.knowledge) {
      countByName.set(name, (countByName.get(name) ?? 0) + 1);
    }
  }
  return [...countByName.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-Hans-CN"),
    );
}

export interface WrongQuestionGroup {
  key: string;
  title: string;
  questions: WrongQuestionCard[];
}

interface TimeBucket {
  key: string;
  title: string;
  rank: number;
}

function timeBucketOf(lastAt: string, now: Date): TimeBucket {
  const time = dayjs.utc(lastAt).tz(DISPLAY_TZ);
  const today = dayjs(now).tz(DISPLAY_TZ).startOf("day");
  const thisMonday = today.subtract((today.day() + 6) % 7, "day");
  if (!time.isBefore(thisMonday))
    return { key: "this-week", title: "本周", rank: 0 };
  const lastMonday = thisMonday.subtract(7, "day");
  if (!time.isBefore(lastMonday))
    return { key: "last-week", title: "上周", rank: 1 };
  if (!time.isBefore(today.startOf("month"))) {
    return { key: "this-month", title: "本月", rank: 2 };
  }
  return { key: "earlier", title: "更早", rank: 3 };
}

function latestAtOf(group: WrongQuestionGroup): string {
  return group.questions[0]?.lastAt ?? "";
}

export function groupWrongQuestions(
  questions: WrongQuestionCard[],
  mode: WrongGroupMode,
  now: Date = new Date(),
): WrongQuestionGroup[] {
  if (mode === "time") {
    const byBucket = new Map<
      string,
      WrongQuestionGroup & { bucket: TimeBucket }
    >();
    for (const question of questions) {
      const bucket = timeBucketOf(question.lastAt, now);
      const group = byBucket.get(bucket.key) ?? {
        key: bucket.key,
        title: bucket.title,
        questions: [],
        bucket,
      };
      group.questions.push(question);
      byBucket.set(bucket.key, group);
    }
    return [...byBucket.values()]
      .sort((a, b) => a.bucket.rank - b.bucket.rank)
      .map(({ bucket: _bucket, ...group }) => group);
  }
  const byKey = new Map<string, WrongQuestionGroup>();
  for (const question of questions) {
    const key =
      mode === "unit"
        ? (question.originUnitId ?? "")
        : (question.knowledge[0] ?? "");
    const title =
      mode === "unit"
        ? (question.originUnitTitle ?? "未归类")
        : (question.knowledge[0] ?? "未标注考点");
    const group = byKey.get(key) ?? { key, title, questions: [] };
    group.questions.push(question);
    byKey.set(key, group);
  }
  return [...byKey.values()].sort(
    (a, b) =>
      latestAtOf(b).localeCompare(latestAtOf(a)) ||
      a.title.localeCompare(b.title, "zh"),
  );
}

export function groupCountLabel(tab: WrongTab, count: number): string {
  return tab === "pending" ? `待复习 ${count} 题` : `已攻克 ${count} 题`;
}
