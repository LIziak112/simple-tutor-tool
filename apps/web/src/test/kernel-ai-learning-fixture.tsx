import type { ReactNode } from 'react';
import { z } from 'zod';
import { publicQuestionIds, StudentQuestionContext } from '@/kernel/student-run-access';
import { createHttpRuntime } from '@/portals/clients/http-runtime';
import { createV22ClientServices } from '@/portals/clients/v22-client-services';
import { createSubjectScope } from '@/portals/subject-scope';
import { createTestRuntime, TestPortalProvider } from './portal-fixture';

const request = z.object({ op: z.string(), params: z.record(z.string(), z.unknown()) });
export function aiPortalRequest(input: RequestInfo | URL, init?: RequestInit) {
  const path = new URL(String(input), 'http://localhost').pathname;
  if (path !== '/portal/query' && path !== '/portal/mutate') return null;
  if (init?.method !== 'POST') throw new Error('门户操作必须通过 POST 提交');
  const data = request.parse(JSON.parse(String(init.body)));
  const read = ['student.attemptContext', 'student.aiStatus', 'student.aiTasks', 'student.aiTaskDetail'];
  const write = ['student.createAiTask', 'student.openAiReply', 'student.followupAiTask', 'student.aiTaskAction'];
  if ((read.includes(data.op) && path !== '/portal/query') || (write.includes(data.op) && path !== '/portal/mutate')) {
    throw new Error('读写路径与操作不符');
  }
  return data;
}

function initialization(runId: string, questions: Readonly<Record<string, string>>) {
  // 题目只由同一份初始化数据中节点引用和公开题号的配对产生，项的顺序与节点相反。
  const entries = Object.entries(questions);
  const refs = entries.map((_, index) => ({ itemId: 'public_item_' + index, version: '1.0.0' }));
  return {
    runId,
    spec: { nodes: entries.map(([nodeId], index) => ({ nodeId, slots: [{ itemRef: refs[index]! }] })) },
    publicItems: entries.map(([, id], index) => ({ ...refs[index]!, publicPayload: { id } })).reverse(),
  };
}

type QuestionSource = { questions: Readonly<Record<string, string>> } | {
  bootstrap: {
    runId: string;
    spec: { nodes: Parameters<typeof publicQuestionIds>[0] };
    publicItems: Parameters<typeof publicQuestionIds>[1];
  };
};

export function aiLearningFixture(options: QuestionSource & {
  runId: string;
  attemptId: string;
  accountId?: string;
  context?: () => Promise<Response>;
}) {
  const { runId, attemptId, accountId = 'student_fixture', context } = options;
  const bootstrap = 'bootstrap' in options ? options.bootstrap : initialization(runId, options.questions);
  const binding = {
    runId: bootstrap.runId,
    questionByNode: publicQuestionIds(bootstrap.spec.nodes, bootstrap.publicItems),
  };
  const subject = { type: 'student' as const, id: accountId };
  const requests: z.infer<typeof request>[] = [];
  const lease = createSubjectScope(subject, async (input, init) => {
    const action = aiPortalRequest(input, init);
    if (action) {
      requests.push(action);
      if (action.op === 'student.attemptContext') {
        if (action.params.attemptId !== runId) throw new Error('读取了另一场作答');
        return context ? context() : Response.json({ ok: true, data: { runId, attemptId } });
      }
      if (['student.aiStatus', 'student.aiTasks', 'student.createAiTask'].includes(action.op)) {
        const { attemptId: id, questionId } = action.params;
        if (id !== attemptId || ![...binding.questionByNode.values()].some(expected => questionId === expected)) {
          throw new Error('助教请求与当前作答或公开题号不符');
        }
      }
    }
    return globalThis.fetch(input, init);
  });
  const runtime = createTestRuntime({
    subject, signal: lease.signal, clients: createV22ClientServices(createHttpRuntime(lease)),
  });
  function Host({ children }: { children: ReactNode }) {
    return (
      <TestPortalProvider runtime={runtime}>
        <StudentQuestionContext.Provider value={binding}>{children}</StudentQuestionContext.Provider>
      </TestPortalProvider>
    );
  }
  return { Host, lease, runtime, binding, requests };
}
