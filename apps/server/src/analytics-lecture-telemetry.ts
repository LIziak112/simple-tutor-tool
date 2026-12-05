import type { NamespaceId, PrincipalId } from '@learning-kernel/core';
import type { SqliteCognitiveStore } from '@ownclass/cognitive-core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import { formalAiTaskRecordSchema } from './formal-ai-task-service.js';

/**
 * 批量加载指定学生在当前命名空间内已发起正式单题 AI 求助任务的 `${attemptId}:${questionId}` 键集。
 * - 使用只读 `getPrincipalOpaqueId`，无记录时零写副作用返回空集合；
 * - 同时覆盖 V3 原生求助与 V2 迁移 `ai_tasks`（均遵循 `formalAiTaskRecordSchema`）。
 */
export function loadStudentAiHelpKeys(
  handle: RestartableOwnClassKernel,
  cognitiveStore: SqliteCognitiveStore | undefined,
  namespaceId: NamespaceId,
  studentId: string,
): ReadonlySet<string> {
  if (!cognitiveStore) return new Set();
  const opaqueId = handle.app.kernel.engine.getPrincipalOpaqueId(
    namespaceId,
    studentId as PrincipalId,
  );
  if (!opaqueId) return new Set();
  const records = cognitiveStore.listChatTranscriptRecords(
    namespaceId,
    opaqueId,
    'ai_task_',
  );
  const keys = new Set<string>();
  for (const record of records) {
    const parsed = formalAiTaskRecordSchema.safeParse(record.content);
    if (!parsed.success) continue;
    keys.add(`${parsed.data.task.attemptId}:${parsed.data.task.questionId}`);
  }
  return keys;
}
