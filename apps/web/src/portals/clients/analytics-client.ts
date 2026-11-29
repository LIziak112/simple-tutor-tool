import {
  analyticsOverviewDataSchema,
  type AnalyticsOverviewData,
  analyticsQuestionsDataSchema,
  type AnalyticsQuestionsData,
  analyticsStudentDataSchema,
  type AnalyticsStudentData,
  questionReviewDataSchema,
  type QuestionReviewData,
} from "@tutor/contract";
import type {
  AnalyticsFetchParams,
  QuestionReviewParams,
} from "@/features/runtime/client-types";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createAnalyticsClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchQuestionReviewApi(
    studentId: string,
    params: QuestionReviewParams,
  ): Promise<QuestionReviewData> {
    return api.request(
      questionReviewDataSchema,
      `/api/teacher/students/${encodeURIComponent(studentId)}/question-review`,
      {
        query: {
          kind: params.kind,
          courseId: params.courseId,
          from: params.from,
          to: params.to,
          limit: params.limit,
          cursor: params.cursor,
        },
      },
    );
  }
  function analyticsQueryOf(params: AnalyticsFetchParams) {
    return {
      courseId: params.courseId,
      days: params.days,
      focusDays: params.focusDays,
    };
  }
  function fetchAnalyticsOverviewApi(
    params: AnalyticsFetchParams = {},
  ): Promise<AnalyticsOverviewData> {
    return api.request(
      analyticsOverviewDataSchema,
      "/api/teacher/analytics/overview",
      { query: analyticsQueryOf(params) },
    );
  }
  function fetchAnalyticsStudentApi(
    studentId: string,
    params: AnalyticsFetchParams = {},
  ): Promise<AnalyticsStudentData> {
    return api.request(
      analyticsStudentDataSchema,
      `/api/teacher/analytics/student/${encodeURIComponent(studentId)}`,
      { query: analyticsQueryOf(params) },
    );
  }
  function fetchAnalyticsQuestionsApi(
    params: AnalyticsFetchParams = {},
  ): Promise<AnalyticsQuestionsData> {
    return api.request(
      analyticsQuestionsDataSchema,
      "/api/teacher/analytics/questions",
      { query: analyticsQueryOf(params) },
    );
  }
  return {
    fetchQuestionReviewApi,
    fetchAnalyticsOverviewApi,
    fetchAnalyticsStudentApi,
    fetchAnalyticsQuestionsApi,
  };
}
