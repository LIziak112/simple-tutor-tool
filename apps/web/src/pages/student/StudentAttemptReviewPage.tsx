/**
 * 学生端 `/s/attempts/:attemptId` 作答与复盘详情页：
 * - 统一由 KernelStudentAttemptPage -> KernelRunPage 承载极简顶栏与单份结果汇总，不挂顶栏上方孤立摘要条。
 */
import { KernelStudentAttemptPage } from "@/kernel/KernelStudentAttemptPage";

export default function StudentAttemptReviewPage() {
  return <KernelStudentAttemptPage />;
}
