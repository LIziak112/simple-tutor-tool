/**
 * Standalone Kernel-Native Route Pages for Cognitive Companion & Teacher Draft Workbench
 */
import { OwnClassKernelClient } from "@ownclass/web-sdk";
import { Brain, PenTool } from "lucide-react";
import { useMemo, useState } from "react";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { UI_COPY } from "@/lib/copy";
import { KernelAiCompanionPanel } from "./KernelAiCompanionPanel.js";
import { type KernelInkDoc, KernelInkPad } from "./KernelInkPad.js";

export function StudentCognitivePage() {
  const client = useMemo(
    () =>
      new OwnClassKernelClient({
        baseUrl: "",
        headers: { "x-portal": "student" },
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

export function TeacherAuthoringPage() {
  const [title, setTitle] = useState("新题目草稿");
  const [stemMd, setStemMd] = useState(
    "已知 $f(x) = x^2 - 4x + 3$，求顶点坐标。",
  );
  const [inkDraft, setInkDraft] = useState<KernelInkDoc | undefined>(undefined);

  return (
    <PageShellContainer width="standard" className="gap-5">
      <PageHeader
        icon={PenTool}
        title={UI_COPY.teacherWorkbench.authoringTitle}
        description={UI_COPY.teacherWorkbench.authoringSubtitle}
      />
      <div className="space-y-4 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]">
        <div className="space-y-1.5">
          <label
            htmlFor="authoring-draft-title"
            className="text-xs font-medium text-foreground"
          >
            题目标题
          </label>
          <Input
            id="authoring-draft-title"
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
          />
        </div>
        <div className="space-y-1.5">
          <label
            htmlFor="authoring-draft-stem"
            className="text-xs font-medium text-foreground"
          >
            题干内容（支持 Markdown 与 LaTeX 公式）
          </label>
          <Textarea
            id="authoring-draft-stem"
            value={stemMd}
            onChange={(e) => setStemMd(e.target.value)}
            rows={4}
          />
        </div>
        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)] p-3.5">
          <KernelInkPad
            inputEnabled
            initial={inkDraft}
            label="配图手绘草稿区"
            onDocChange={setInkDraft}
          />
        </div>
      </div>
    </PageShellContainer>
  );
}
