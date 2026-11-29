import { Bot } from "lucide-react";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { AiConnectionManager } from "@/features/student-ai/AiConnectionManager";

export default function StudentAiConnectionPage() {
  return (
    <PageShellContainer width="reading" className="space-y-6 pb-8 sm:space-y-8">
      <PageHeader
        icon={<Bot className="size-5" />}
        title="连接 AI"
        description="选择自己的 AI，在题目旁提问、获得启发与复盘。"
      />
      <AiConnectionManager />
    </PageShellContainer>
  );
}
