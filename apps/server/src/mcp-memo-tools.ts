import type { McpServer } from '@modelcontextprotocol/server';
import { MEMO_MCP_MEDIA_MAX_BYTES, memoAgentCreateSchema, memoSchema } from '@tutor/contract';
import { z } from 'zod';
import type { HostMemoService } from './host-memo-service.js';
import { MemoMediaError, type MemoMediaService } from './memo-media-service.js';
import type { McpIdentity } from './mcp-auth.js';

type Guard = (operation: () => Record<string, unknown> | Promise<Record<string, unknown>>) => Promise<{
  content: { type: 'text'; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean;
}>;

export function registerMcpMemoTools(
  server: McpServer,
  deps: { readonly memos: HostMemoService; readonly memoMedia: MemoMediaService },
  identity: McpIdentity,
  guarded: Guard,
): void {
  if (identity.endpoint === 'teacher') return;
  server.registerTool('add_memo', {
    description: '为当前学习者转记文字随笔，标记 source=agent，不自动分享。operationId 可选：省略时每次新增；同一操作重试复用 UUID，内容改变需新编号。parentMemoSeq 只能引用本人现存随笔。学习来源 anchor/context 需要开启实时上下文并验证当前权限；讲义仅支持整篇（sectionId 省略或 null）。纯文字不需要实时上下文。',
    inputSchema: memoAgentCreateSchema.strict(), outputSchema: memoSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, input => guarded(() => deps.memos.createAgent(identity.actor, input, identity.liveContextEnabled)));

  server.registerTool('get_memo_media', {
    description: '读取本人一条图片、手写或语音随笔的原始媒体字节（Base64 编码，上限 8 MB）。需要开启实时学习上下文。',
    inputSchema: z.object({ memoId: z.uuid() }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ memoId }) => guarded(() => {
    if (!identity.liveContextEnabled) {
      throw new MemoMediaError('FORBIDDEN', '实时学习上下文未开启，请在 AI 连接设置中开启。', 403);
    }
    const media = deps.memoMedia.readOwned(identity.actor, memoId);
    if (media.bytes.length > MEMO_MCP_MEDIA_MAX_BYTES) {
      throw new MemoMediaError('MEMO_MEDIA_TOO_LARGE_FOR_MCP', '随笔媒体超过 MCP 内联大小上限（8 MB），请在网页端查看。', 413);
    }
    return {
      memoId,
      format: media.format,
      contentType: media.contentType,
      bytes: media.bytes.length,
      contentBase64: media.bytes.toString('base64'),
    };
  }));
}
