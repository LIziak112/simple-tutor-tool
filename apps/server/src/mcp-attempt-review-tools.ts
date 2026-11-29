import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { aiAttemptReviewMcpClaimViewSchema } from '@tutor/contract';
import type { McpIdentity } from './mcp-auth.js';
import { AttemptReviewError, attemptReviewSubmitSchema, type AttemptReviewService } from './attempt-review-service.js';

type Guard = (operation: () => Record<string, unknown> | Promise<Record<string, unknown>>) => Promise<{
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}>;

/** Only the two tool names explicitly established by student-ai-attempt-review.ts are registered. */
export function registerMcpAttemptReviewTools(
  server: McpServer,
  deps: { readonly attemptReviews: AttemptReviewService },
  identity: McpIdentity,
  guarded: Guard,
): void {
  if (identity.endpoint === 'teacher') return;
  function connectionId() {
    if (!identity.connectionId) throw new AttemptReviewError('NOT_FOUND', '缺少授权 MCP 连接。', 404);
    return identity.connectionId;
  }
  server.registerTool('claim_attempt_review', {
    description: '凭网页整卷复盘任务 ID 领取本人已确认的冻结上下文和有限租约；仅已交卷且已公布的完整练习。不会调用外部模型。',
    inputSchema: z.strictObject({ taskId: z.uuid() }), outputSchema: aiAttemptReviewMcpClaimViewSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, ({ taskId }) => guarded(() => deps.attemptReviews.claim(identity.actor, taskId, connectionId())));
  server.registerTool('submit_attempt_review_result', {
    description: '使用领取租约、代次与快照版本提交严格结构化报告；证据必须属于快照。重复同内容幂等，不修改成绩或错题本。',
    inputSchema: attemptReviewSubmitSchema,
    outputSchema: z.strictObject({ submitted: z.literal(true), taskId: z.uuid(), duplicate: z.boolean() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, input => guarded(() => deps.attemptReviews.submit(identity.actor, input, connectionId())));
}
