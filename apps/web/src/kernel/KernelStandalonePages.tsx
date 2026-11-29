/**
 * Dedicated Standalone Kernel-Native Route Pages for Plane 2 Cognitive Companion & Plane 3 Authoring Preview
 */
import { useMemo, useState } from 'react';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import { KernelAiCompanionPanel } from './KernelAiCompanionPanel.js';
import { KernelInkPad, type KernelInkDoc } from './KernelInkPad.js';

export function StudentCognitivePage() {
  const client = useMemo(
    () =>
      new OwnClassKernelClient({
        baseUrl: '',
        headers: { 'x-portal': 'student' },
      }),
    []
  );

  return (
    <div className="mx-auto max-w-3xl space-y-4 p-6">
      <h1 className="text-lg font-semibold text-foreground">认知伴学与记忆中心</h1>
      <p className="text-xs text-muted-foreground">
        直连平面 2 认知存储（支持确定性学习记忆修订、删除墓碑与权威对话持久化）。
      </p>
      <KernelAiCompanionPanel client={client} transcriptId="student_global_companion" />
    </div>
  );
}

export function TeacherAuthoringPage() {
  const [title, setTitle] = useState('新题目草稿');
  const [stemMd, setStemMd] = useState('已知 $f(x) = x^2 - 4x + 3$，求顶点坐标。');
  const [inkDraft, setInkDraft] = useState<KernelInkDoc | undefined>(undefined);

  return (
    <div className="mx-auto max-w-4xl space-y-5 p-6">
      <div>
        <h1 className="text-lg font-semibold text-foreground">独立教研编排工作台（Authoring Studio）</h1>
        <p className="text-xs text-muted-foreground">
          复用纯 UI 组件包 `@ownclass/ink-kit`，与平面 1 判分运行态和平面 2 认知态完全隔离。
        </p>
      </div>
      <div className="space-y-3 rounded-xl border border-border/80 bg-card p-4">
        <label className="block space-y-1 text-xs">
          <span className="font-medium text-foreground">题目标题</span>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm"
          />
        </label>
        <label className="block space-y-1 text-xs">
          <span className="font-medium text-foreground">题干 Markdown</span>
          <textarea
            value={stemMd}
            onChange={(e) => setStemMd(e.target.value)}
            rows={4}
            className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm"
          />
        </label>
        <KernelInkPad
          inputEnabled
          initial={inkDraft}
          label="教研配图手绘区"
          onDocChange={setInkDraft}
        />
      </div>
    </div>
  );
}
