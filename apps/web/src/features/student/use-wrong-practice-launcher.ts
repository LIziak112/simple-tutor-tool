import { useMutation } from "@tanstack/react-query";
import type { WrongPracticeScope, WrongQuestionCard } from "@tutor/contract";
import { useRef, useState } from "react";
import { useNavigate } from "react-router";
import { workflowStartOptions } from "@/features/practice-prefs/practice-preference-store";
import {
  type PortalRoutes,
  usePortalClients,
  usePortalRoutes,
} from "@/features/runtime/portal-runtime";
import { useReplayableCreate } from "@/lib/use-replayable-create";
import type { WrongGroupMode } from "./wrong-questions-ui";

export interface WrongPracticeLaunchResult {
  readonly id?: string | undefined;
  readonly attemptId?: string | undefined;
  readonly runId?: string | undefined;
}

/**
 * 解析错题重练创建结果的目标跳转路径：
 * - 当响应显式携带非空 `runId`（三平面内核运行标识）时，优先跳转 `runs/:runId`（即 `/s/runs/:runId`）；
 * - 否则按 `attemptId ?? id` 跳转 `attempts/:attemptId`（兼容既有契约与个人门户会话）。
 */
export function resolveWrongPracticeHref(
  routes: Pick<PortalRoutes, "learning">,
  result: WrongPracticeLaunchResult,
): string {
  if (typeof result.runId === "string" && result.runId.trim().length > 0) {
    return routes.learning(`runs/${encodeURIComponent(result.runId)}`);
  }
  const targetId = result.attemptId ?? result.id ?? "";
  return routes.learning(`attempts/${encodeURIComponent(targetId)}`);
}

type PracticeInput = {
  scope: string;
  ids: string[];
  options: ReturnType<typeof workflowStartOptions>;
  scopePayload?: WrongPracticeScope | undefined;
};

export interface UseWrongPracticeLauncherParams {
  readonly courseId: string | null;
  readonly groupMode: WrongGroupMode;
  readonly courses: ReadonlyArray<{ id: string; name: string }>;
  readonly questions: WrongQuestionCard[];
  readonly tabQuestions: WrongQuestionCard[];
  readonly selectedIds: ReadonlySet<string>;
}

/**
 * 统一封装错题重练组卷提交、幂等重放与跳转路由解析。
 */
export function useWrongPracticeLauncher({
  courseId,
  groupMode,
  courses,
  questions,
  tabQuestions,
  selectedIds,
}: UseWrongPracticeLauncherParams) {
  const { startWrongPracticeApi } = usePortalClients();
  const routes = usePortalRoutes();
  const navigate = useNavigate();

  const [practiceScope, setPracticeScope] = useState<string | null>(null);
  const createPractice = useReplayableCreate();
  const lastPracticeRef = useRef<PracticeInput | null>(null);
  const practiceInFlight = useRef(false);

  const practice = useMutation({
    mutationFn: (input: PracticeInput) => {
      lastPracticeRef.current = input;
      return createPractice(
        [input.ids, input.options, input.scopePayload],
        (operationId) =>
          startWrongPracticeApi(
            input.ids,
            input.options,
            input.scopePayload,
            operationId,
          ),
      );
    },
    onMutate: (input) => {
      setPracticeScope(input.scope);
    },
    onSuccess: (attempt) => {
      void navigate(
        resolveWrongPracticeHref(
          routes,
          attempt as unknown as WrongPracticeLaunchResult,
        ),
      );
    },
    onSettled: () => {
      practiceInFlight.current = false;
      setPracticeScope(null);
    },
  });

  const submitPractice = (input: PracticeInput) => {
    if (practiceInFlight.current) return;
    practiceInFlight.current = true;
    practice.mutate(input);
  };

  const courseNameForScope =
    courseId !== null
      ? (courses.find((course) => course.id === courseId)?.name ?? undefined)
      : undefined;

  const scopePayloadFor = (
    scopeKey: string,
    groupTitle: string | null,
    count: number,
  ): WrongPracticeScope | undefined => {
    if (scopeKey === "all") {
      return {
        kind: "all",
        ...(courseNameForScope !== undefined
          ? { courseName: courseNameForScope }
          : {}),
      };
    }
    if (scopeKey === "selection") {
      return {
        kind: "selection",
        questionCount: count,
        ...(courseNameForScope !== undefined
          ? { courseName: courseNameForScope }
          : {}),
      };
    }
    if (groupTitle !== null) {
      return {
        kind: "group",
        dimension: groupMode,
        groupTitle,
        ...(courseNameForScope !== undefined
          ? { courseName: courseNameForScope }
          : {}),
      };
    }
    return undefined;
  };

  const practiceQuestions = (
    scope: string,
    list: WrongQuestionCard[],
    groupTitle: string | null = null,
  ) => {
    if (list.length === 0) return;
    submitPractice({
      scope,
      ids: list.map((question) => question.questionId),
      options: workflowStartOptions(),
      scopePayload: scopePayloadFor(scope, groupTitle, list.length),
    });
  };

  const practiceSelected = () => {
    const inList = tabQuestions.filter((question) =>
      selectedIds.has(question.questionId),
    );
    const inListIds = new Set(inList.map((question) => question.questionId));
    const outOfList = questions.filter(
      (question) =>
        selectedIds.has(question.questionId) &&
        !inListIds.has(question.questionId),
    );
    practiceQuestions("selection", [...inList, ...outOfList], null);
  };

  const retryLastPractice = () => {
    const last = lastPracticeRef.current;
    if (last !== null) submitPractice(last);
  };

  return {
    practiceScope,
    isError: practice.isError,
    error: practice.error,
    canRetryLast: lastPracticeRef.current !== null,
    practiceQuestions,
    practiceSelected,
    retryLastPractice,
  };
}
