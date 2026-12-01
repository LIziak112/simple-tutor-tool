import type {
  StudentAssignment,
  WrongQuestionCard,
} from "@tutor/contract";
import {
  filterAssignmentList,
  parseAssignmentListUrl,
} from "./assignment-list-filters";
import { isConquered, type WrongMasteryStandard } from "./wrong-mastery";

export interface StudentWrongCounts {
  readonly total: number;
  readonly pending: number;
  readonly conquered: number;
}

export interface StudentTodayFocusInput {
  readonly displayName?: string | undefined;
  readonly assignmentsEnabled: boolean;
  readonly assignments?: readonly StudentAssignment[] | undefined;
  readonly wrongQuestions?: readonly WrongQuestionCard[] | undefined;
  readonly masteryStandard: WrongMasteryStandard;
}

export interface StudentTodayFocus {
  readonly greetingName: string;
  readonly greetingTitle: string;
  readonly greetingSummary: string;
  readonly todoAssignments: StudentAssignment[] | null;
  readonly featuredTodo: StudentAssignment[];
  readonly todoCount: number | null;
  readonly wrongCounts: StudentWrongCounts | null;
}

/**
 * 学生首页「今日聚焦」纯选择器：统一聚合待办作业过滤、错题掌握度分流计数与问候摘要文案，
 * 使展示层摆脱散落的派生计算逻辑。
 */
export function selectStudentTodayFocus(
  input: StudentTodayFocusInput,
): StudentTodayFocus {
  const greetingName = input.displayName ?? "同学";
  const greetingTitle = `${greetingName}，你好`;

  const todoAssignments =
    input.assignments !== undefined
      ? filterAssignmentList(
          [...input.assignments],
          parseAssignmentListUrl(new URLSearchParams()),
        )
      : null;
  const todoCount = todoAssignments?.length ?? null;
  const featuredTodo = todoAssignments ? todoAssignments.slice(0, 2) : [];

  const wrongCounts: StudentWrongCounts | null =
    input.wrongQuestions !== undefined
      ? (() => {
          const pending = input.wrongQuestions.filter(
            (question) => !isConquered(question, input.masteryStandard),
          ).length;
          return {
            total: input.wrongQuestions.length,
            pending,
            conquered: input.wrongQuestions.length - pending,
          };
        })()
      : null;

  const wrongPending = wrongCounts?.pending ?? null;

  let greetingSummary = input.assignmentsEnabled
    ? "看看今天要做什么吧。"
    : "可以去课程里看看讲义，或者复习一下错题。";

  if (input.assignmentsEnabled && todoCount !== null) {
    const parts: string[] = [];
    if (todoCount > 0) parts.push(`${todoCount} 份作业待完成`);
    if (wrongPending !== null && wrongPending > 0) {
      parts.push(`${wrongPending} 道错题待复习`);
    }
    greetingSummary =
      parts.length > 0
        ? `今天有 ${parts.join("，")}。`
        : "作业都完成了，可以去课程里看看讲义，或者复习一下错题。";
  }

  return {
    greetingName,
    greetingTitle,
    greetingSummary,
    todoAssignments,
    featuredTodo,
    todoCount,
    wrongCounts,
  };
}
