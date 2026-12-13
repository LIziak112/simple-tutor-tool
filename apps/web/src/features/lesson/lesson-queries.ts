import { kernelAssignmentAttemptSchema } from "@tutor/contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import { ApiError, callApiData } from "@/lib/api-response";
import { useReplayableCreate } from "@/lib/use-replayable-create";

/** 讲练落地页 key（courseId 参与缓存键） */
export const studentLessonLandingKey = (
  lectureId: string,
  courseId?: string | undefined,
) => ["student", "lesson-landing", lectureId, courseId ?? null] as const;

/** 讲练落地页（三态入口 + 历次记录） */
export function useLessonLanding(
  lectureId: string | undefined,
  courseId?: string | undefined,
) {
  const { fetchLessonLandingApi } = usePortalClients();

  return useQuery({
    queryKey: studentLessonLandingKey(lectureId ?? "pending", courseId),
    queryFn: () => fetchLessonLandingApi(lectureId ?? "", courseId),
    enabled: lectureId !== undefined && lectureId.length > 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
}

export function useRedoCourseLesson(lectureId: string) {
  const queryClient = useQueryClient();
  const create = useReplayableCreate();
  return useMutation({
    mutationFn: ({
      courseId,
      expectedAttemptId,
    }: {
      courseId: string;
      expectedAttemptId: string;
    }) =>
      create([lectureId, courseId, expectedAttemptId], (operationId) =>
        callApiData(kernelAssignmentAttemptSchema, () =>
          fetch(
            `/api/student/lectures/${encodeURIComponent(lectureId)}/lesson/redo?courseId=${encodeURIComponent(courseId)}`,
            {
              method: "POST",
              credentials: "include",
              headers: {
                "content-type": "application/json",
                "x-portal": "student",
              },
              body: JSON.stringify({ expectedAttemptId, operationId }),
            },
          ),
        ),
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["student", "lesson-landing"],
      });
      void queryClient.invalidateQueries({ queryKey: ["student", "records"] });
      void queryClient.invalidateQueries({
        queryKey: ["student", "wrong-questions"],
      });
    },
  });
}

export function isStaleLessonRestart(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    ["LESSON_RESTART_STALE", "ATTEMPT_ABANDONED"].includes(error.code)
  );
}
