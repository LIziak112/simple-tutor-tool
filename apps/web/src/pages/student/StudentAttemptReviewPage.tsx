/**
 * 学生端 `/s/attempts/:attemptId` 作答与复盘详情页：
 * - 顶部折叠条 AttemptReviewFacts 负责快捷定位与摘要；
 * - 下方 KernelStudentAttemptPage -> KernelRunPage 统一注入单份 KernelAttemptResultSummary 结果汇总卡，零重复双抬头。
 */
import { useParams } from "react-router";
import { AttemptReviewFacts } from "@/features/student/AttemptReviewFacts";
import { KernelStudentAttemptPage } from "@/kernel/KernelStudentAttemptPage";

export default function StudentAttemptReviewPage() {
  const { attemptId } = useParams<{ attemptId: string }>();
  return (
    <>
      {attemptId ? <AttemptReviewFacts key={attemptId} attemptId={attemptId} /> : null}
      <KernelStudentAttemptPage />
    </>
  );
}
