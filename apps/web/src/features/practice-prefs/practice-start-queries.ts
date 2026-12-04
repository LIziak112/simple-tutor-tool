import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CourseAttemptStartOptions } from "@tutor/contract";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import {
  studentCourseKey,
  studentCoursesKey,
} from "@/features/student/student-queries";
import { ApiError } from "@/lib/api-response";
import { getPracticePreference } from "./practice-preference-store";

/** 单个 attempt 详情 key */
export const studentAttemptKey = (attemptId: string) =>
  ["student", "attempt", attemptId] as const;

/** 课程单元落地页 key（题数/历次作答/汇总） */
export const studentUnitLandingKey = (courseId: string, unitId: string) =>
  ["student", "course", courseId, "unit", unitId] as const;

/** 单元落地信息（开始练习/继续作答/再做一次与历次记录列表的数据源） */
export function useStudentUnitLanding(courseId: string, unitId: string) {
  const { fetchStudentUnitLandingApi } = usePortalClients();

  return useQuery({
    queryKey: studentUnitLandingKey(courseId, unitId),
    queryFn: () => fetchStudentUnitLandingApi(courseId, unitId),
    staleTime: 15_000,
  });
}

/**
 * 建卷工作流选项（M3-D1.5；M5-D2 未设置态）：执行时同步读本机偏好——只传
 * 学生偏好，教师约束由服务端 resolver 裁决，客户端不预判；显式携带
 * workflowVersion=1 进入新协议。feedbackMode 只在偏好已设置时携带——未设置
 * （null）整个键不发，服务端按 学生缺省/文档推荐/教师限制 裁决（§5.4）。
 */
export const workflowStartOptions = () => {
  const feedback = getPracticePreference().feedback;
  return {
    workflowVersion: 1 as const,
    ...(feedback !== null ? { feedbackMode: feedback } : {}),
  };
};

/**
 * 课程练习入口（T2A.6，D10）：开始/继续/再做一次。
 * 成功后失效落地页与课程列表（目录状态徽章、首页进度联动）。
 */
export function useStartCourseAttempt(courseId: string, unitId: string) {
  const { startCourseAttemptApi } = usePortalClients();

  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (options: CourseAttemptStartOptions | undefined) =>
      startCourseAttemptApi(
        courseId,
        unitId,
        options ?? workflowStartOptions(),
      ),
    onSuccess: (_attempt, options) => {
      void queryClient.invalidateQueries({
        queryKey: studentUnitLandingKey(courseId, unitId),
      });
      if (options?.restartAttemptId !== undefined) {
        void queryClient.invalidateQueries({
          queryKey: studentAttemptKey(options.restartAttemptId),
        });
        void queryClient.invalidateQueries({ queryKey: studentCoursesKey });
        void queryClient.invalidateQueries({
          queryKey: studentCourseKey(courseId),
        });
        void queryClient.invalidateQueries({
          queryKey: ["student", "records"],
        });
        void queryClient.invalidateQueries({
          queryKey: ["student", "wrong-questions"],
        });
      }
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === "ATTEMPT_RESTART_STALE") {
        void queryClient.invalidateQueries({
          queryKey: studentUnitLandingKey(courseId, unitId),
        });
      }
    },
  });
}
