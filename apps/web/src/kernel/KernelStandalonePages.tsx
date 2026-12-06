/**
 * Standalone Kernel-Native Route Page for Student Cognitive Companion
 */
import { OwnClassKernelClient } from "@ownclass/web-sdk";
import { Brain } from "lucide-react";
import { useMemo } from "react";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { UI_COPY } from "@/lib/copy";
import { purgeBrowserOfflineTombstone } from "./indexeddb-offline-adapter.js";
import { KernelAiCompanionPanel } from "./KernelAiCompanionPanel.js";

export function StudentCognitivePage() {
  const client = useMemo(
    () =>
      new OwnClassKernelClient({
        baseUrl: "",
        headers: { "x-portal": "student" },
        onTombstone: purgeBrowserOfflineTombstone,
      }),
    [],
  );

  return (
    <PageShellContainer width="reading" className="gap-5">
      <PageHeader
        icon={Brain}
        title={UI_COPY.aiCompanion.cognitiveCenterTitle}
        description={UI_COPY.aiCompanion.cognitiveCenterSubtitle}
      />
      <KernelAiCompanionPanel
        client={client}
        transcriptId="student_global_companion"
      />
    </PageShellContainer>
  );
}
