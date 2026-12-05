import { useParams } from "react-router";
import { AttemptReviewFacts } from "@/features/student/AttemptReviewFacts";
import { KernelStudentAttemptPage } from "@/kernel/KernelStudentAttemptPage";

export default function StudentAttemptReviewPage() {
  const { attemptId } = useParams<{ attemptId: string }>();
  return (
    <>
      {attemptId && <AttemptReviewFacts key={attemptId} attemptId={attemptId} />}
      <KernelStudentAttemptPage />
    </>
  );
}
