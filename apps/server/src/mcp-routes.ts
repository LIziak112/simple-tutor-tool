import type { ActorContext, ActorOpaqueId } from '@learning-kernel/core';
import type { SqliteCognitiveStore } from '@ownclass/cognitive-core';
import type { Hono } from 'hono';
import { z } from 'zod';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { aiAttemptReviewMcpClaimViewSchema, aiMcpSubmitReplyRequestSchema, MEMO_MCP_MEDIA_MAX_BYTES, memoAgentCreateSchema, memoSchema, reportCreateRequestSchema } from '@tutor/contract';
import { buildTeacherAttemptCards, buildTeacherAttemptDetail } from './contract-dto-builders.js';
import { publicStudentId } from './host-crypto-primitives.js';
import { syncRubricOpinionFromAiTranscript } from './host-rubric-reviews.js';
import { readStudentLearning, studentNotebookQuestion, type AuthorizeLearningRead } from './student-learning-reads.js';
import { resolveMcpIdentity, type McpIdentity, type McpEndpoint } from './mcp-auth.js';
import { ReportError, type ReportService } from './report-service.js';
import { FormalAiTaskError } from './formal-ai-task-context.js';
import type { FormalAiTaskService } from './formal-ai-task-service.js';
import { McpContentError, registerMcpContentTools } from './mcp-content-tools.js';
import { registerMcpWriteTools, type McpWriteDeps } from './mcp-write-tools.js';
import { CourseCatalogError } from './host-course-catalog-service.js';
import { SharedContentError } from './shared-content-service.js';
import { AssignmentError } from './assignment-service.js';
import { AttemptReviewError, attemptReviewSubmitSchema, type AttemptReviewService } from './attempt-review-service.js';
import { mcpWrongPracticeRequestSchema, type WrongPracticeService } from './wrong-practice-service.js';
import { HostMemoError, type HostMemoService } from './host-memo-service.js';
import { MemoMediaError, type MemoMediaService } from './memo-media-service.js';
import { HostMediaError } from './host-media-service.js';
import { checkCsrfRequest, parseAllowedPublicOrigins } from './http-boundary.js';

type MountMcpRoutesDeps = McpWriteDeps & {
  readonly app: Hono;
  readonly reports: ReportService;
  readonly formalAiTasks: FormalAiTaskService;
  readonly attemptReviews: AttemptReviewService;
  readonly wrongPractice: WrongPracticeService;
  readonly memos: HostMemoService;
  readonly memoMedia: MemoMediaService;
  readonly authorizeLearningRead: AuthorizeLearningRead;
  readonly isMaintenanceBusy: () => boolean;
  readonly cognitiveStore?: SqliteCognitiveStore;
  readonly resolveActorOpaqueId?: (actor: ActorContext) => ActorOpaqueId;
  readonly ensureActorOpaqueId?: (actor: ActorContext) => Promise<ActorOpaqueId>;
}
const pageSchema = { limit: z.number().int().min(1).max(100).default(30), offset: z.number().int().min(0).max(100000).default(0) };
const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
class McpReadError extends Error {}
function result(data: Record<string, unknown>) {
  const text = JSON.stringify(data);
  if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw new McpReadError('结果过大，请缩小查询范围。');
  return { content: [{ type: 'text' as const, text }], structuredContent: data };
}
async function guarded(operation: () => Record<string, unknown> | Promise<Record<string, unknown>>) {
  try { return result(await operation()); }
  catch (error) {
    const message = error instanceof ReportError ? error.code : error instanceof FormalAiTaskError || error instanceof HostMemoError || error instanceof AttemptReviewError || error instanceof CourseCatalogError || error instanceof SharedContentError || error instanceof AssignmentError || error instanceof HostMediaError || error instanceof MemoMediaError ? `${error.code}: ${error.message}` : error instanceof McpReadError || error instanceof McpContentError ? error.message : '操作失败，请检查参数或联系管理员。';
    return { isError: true, content: [{ type: 'text' as const, text: message }] };
  }
}

function registerMcpAttemptReviewTools(
  server: McpServer,
  deps: { readonly attemptReviews: AttemptReviewService },
  identity: McpIdentity,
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

function registerMcpMemoTools(
  server: McpServer,
  deps: { readonly memos: HostMemoService; readonly memoMedia: MemoMediaService },
  identity: McpIdentity,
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

function createServer(deps: MountMcpRoutesDeps, identity: McpIdentity) {
  const { actor, endpoint } = identity;
  const server = new McpServer({ name: `ownclass-${endpoint}`, version: '3.0.0' });
  const teacher = endpoint === 'teacher';
  const learning = async () => {
    if (!identity.liveContextEnabled) throw new McpReadError('实时学习上下文未开启，请在 AI 连接设置中开启。');
    return readStudentLearning(deps.handle, deps.getDb(), actor, deps.authorizeLearningRead);
  };
  server.registerTool('describe_capabilities', {
    description: '说明此凭据的角色、读取边界与当前可用能力；不执行外部推理。', inputSchema: z.object({}).strict(), annotations: readAnnotations,
  }, () => guarded(() => ({ role: endpoint, liveContextEnabled: identity.liveContextEnabled, protocol: 'stateless-streamable-http', reports: teacher, externalInference: false })));
  if (teacher) {
    server.registerTool('list_students', {
      description: '分页列出当前教师名下学生的公共标识和姓名，不返回登录凭据。', inputSchema: z.object(pageSchema).strict(), annotations: readAnnotations,
    }, ({ limit, offset }) => guarded(() => {
      const rows = deps.reports.students(actor, false);
      return { students: rows.slice(offset, offset + limit).map(row => ({ id: publicStudentId(row.student_id), displayName: row.display_name })), total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null };
    }));
    server.registerTool('save_report', {
      description: '为当前教师名下学生保存 Markdown 学习报告，教师和该学生可回读。此操作创建新报告。', inputSchema: reportCreateRequestSchema.strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, input => guarded(() => deps.reports.create(actor, input)));
    server.registerTool('get_report', {
      description: '按 reportId 读取报告正文，或按 studentId 列出最新报告；仅一位学生时可省略 studentId。',
      inputSchema: z.object({ reportId: z.uuid().optional(), studentId: z.uuid().optional(), ...pageSchema }).strict(), annotations: readAnnotations,
    }, ({ reportId, studentId, limit, offset }) => guarded(() => {
      if (reportId) return deps.reports.detail(actor, reportId);
      const rows = deps.reports.list(actor, studentId).reports;
      return { reports: rows.slice(offset, offset + limit), total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null };
    }));
  }
  server.registerTool('query_student_attempts', {
    description: teacher ? '分页读取名下学生真实 Kernel 成绩和作答记录。' : '分页读取本人授权学习记录；未公布成绩保持隐藏，需要开启实时上下文。',
    inputSchema: z.object({ studentId: z.uuid().optional(), ...pageSchema }).strict(), annotations: readAnnotations,
  }, ({ studentId, limit, offset }) => guarded(async () => {
    if (studentId) deps.reports.student(actor, studentId);
    const rows = teacher ? (await buildTeacherAttemptCards(deps.handle, deps.getDb(), actor, { studentId })).attempts : (await learning()).map(run => run.record);
    return { attempts: rows.slice(offset, offset + limit), total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null };
  }));
  server.registerTool('query_student_responses', {
    description: teacher ? '按 runId 读取授权作答详情。' : '按 runId 读取本人服务端已允许的题目、作答和反馈，不能访问他人或被撤权草稿。',
    inputSchema: z.object({ runId: z.string().min(1).max(256) }).strict(), annotations: readAnnotations,
  }, ({ runId }) => guarded(async () => {
    if (teacher) {
      const detail = await buildTeacherAttemptDetail(deps.handle, deps.getDb(), actor, runId);
      if (!detail) throw new McpReadError('作答不存在或无权访问。');
      return detail;
    }
    const run = (await learning()).find(row => row.record.runId === runId || row.record.attemptId === runId);
    if (!run) throw new McpReadError('作答不存在或无权访问。');
    return { record: run.record, questions: run.nodes.map(node => ({ nodeId: node.nodeId, question: node.question, deliveries: node.projected.attempts ?? [],
      feedback: run.released ? node.projected.feedback ?? null : null })) };
  }));
  server.registerTool('get_ai_task_material', {
    description: teacher
      ? '读取当前教师名下学生正式 AI 任务的手写材料 PNG（Base64 编码）。不能跨租户访问。'
      : '读取本人一条正式 AI 任务的手写材料 PNG（Base64 编码）；配合 claim_ai_task 领取的材料清单使用。',
    inputSchema: z.object({ taskId: z.uuid(), materialId: z.string().min(1).max(128) }).strict(),
    annotations: readAnnotations,
  }, ({ taskId, materialId }) => guarded(async () => {
    const found = await deps.formalAiTasks.readTaskMaterialForMcp(identity, taskId, materialId);
    if (!found) {
      throw new FormalAiTaskError('NOT_FOUND', '任务材料不存在或无权访问。', 404);
    }
    return {
      taskId,
      materialId: found.material.id,
      kind: found.material.kind,
      contentType: 'image/png',
      byteSize: found.bytes.byteLength,
      pixelWidth: found.material.pixelWidth,
      pixelHeight: found.material.pixelHeight,
      contentBase64: found.bytes.toString('base64'),
    };
  }));
  if (!teacher) server.registerTool('get_question_learning_record', {
    description: '读取本人一道题的授权历次学习记录；未公布答案不会返回。需要开启实时上下文。',
    inputSchema: z.object({ questionId: z.string().min(1).max(512) }).strict(), annotations: readAnnotations,
  }, ({ questionId }) => guarded(async () => studentNotebookQuestion(deps.handle, deps.getDb(), actor, await learning(), questionId)));
  if (!teacher) {
    server.registerTool('create_wrong_practice', {
      description: '从本人已公布的错题冻结快照创建新的练习。questionIds 使用 source_ 标识；operationId 为重试固定 UUID；label 为组卷说明。需要开启实时上下文，不修改已有成绩。',
      inputSchema: mcpWrongPracticeRequestSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, input => guarded(() => {
      if (!identity.liveContextEnabled) throw new McpReadError('实时学习上下文未开启，请先在 AI 连接设置中开启。');
      return deps.wrongPractice.createMcp(actor, input);
    }));
    server.registerTool('list_my_ai_tasks', {
      description: '列出本人已明确发送给 MCP 通道、等待领取的正式 AI 任务；不读取额外实时上下文。', inputSchema: z.object({}).strict(), annotations: readAnnotations,
    }, () => guarded(() => deps.formalAiTasks.listMcpTasks(actor)));
    server.registerTool('claim_ai_task', {
      description: '领取本人一条正式 AI 任务及授权冻结快照；返回一次性租约，重复领取或他人任务被拒绝。',
      inputSchema: z.object({ taskId: z.uuid() }).strict(), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, ({ taskId }) => guarded(async () => {
      if (!identity.connectionId) throw new McpReadError('缺少授权连接。');
      return deps.formalAiTasks.claimMcpTask(actor, taskId, identity.connectionId);
    }));
    server.registerTool('submit_ai_reply', {
      description: '使用领取时租约写回本人任务的 Markdown 回复；过期、重复和错误租约不会交付正文。不会调用外部模型。',
      inputSchema: aiMcpSubmitReplyRequestSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, input => guarded(async () => {
      if (!identity.connectionId) throw new McpReadError('缺少授权连接。');
      const submitted = await deps.formalAiTasks.submitMcpReply(actor, input, identity.connectionId);
      if (deps.cognitiveStore) {
        syncRubricOpinionFromAiTranscript({
          db: deps.getDb(),
          cognitiveStore: deps.cognitiveStore,
          namespaceId: actor.namespaceId,
          learnerOpaqueId: deps.resolveActorOpaqueId?.(actor),
          taskId: submitted.task.id,
          nowIso: deps.clock.nowIso(),
        });
      }
      return { ...submitted };
    }));
  }
  registerMcpAttemptReviewTools(server, deps, identity);
  registerMcpMemoTools(server, deps, identity);
  registerMcpContentTools(server, deps, identity, guarded);
  registerMcpWriteTools(server, deps, identity, guarded);
  return server;
}

export function mountMcpRoutes(deps: MountMcpRoutesDeps): void {
  const endpoints: readonly { path: string; role: McpEndpoint }[] = [{ path: '/mcp', role: 'teacher' }, { path: '/mcp/student', role: 'student' }, { path: '/mcp/personal', role: 'personal' }];
  for (const endpoint of endpoints) deps.app.all(endpoint.path, async c => {
    if (deps.isMaintenanceBusy()) return c.json({ error: 'Maintenance in progress.' }, 503);
    const configuredOrigins = parseAllowedPublicOrigins();
    const requestUrl = new URL(c.req.url);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(requestUrl.hostname);
    const hostAllowed =
      loopback || configuredOrigins.some(allowed => new URL(allowed).host === requestUrl.host);
    if (!checkCsrfRequest(c.req.raw).allowed || !hostAllowed) return c.json({ error: 'Invalid request origin or host.' }, 403);
    const identity = resolveMcpIdentity(deps.getDb(), c.req.header('authorization'), endpoint.role);
    if (!identity) { c.header('WWW-Authenticate', 'Bearer realm="ownclass-mcp"'); return c.json({ error: 'Invalid or missing token.' }, 401); }
    await deps.ensureActorOpaqueId?.(identity.actor);
    c.header('Cache-Control', 'no-store');
    // A fresh factory closes over this request's verified actor; no connection can retain a revoked identity.
    const handler = createMcpHandler(() => createServer(deps, identity), { legacy: 'stateless', responseMode: 'auto', maxRequestBodySize: 4 * 1024 * 1024, maxSubscriptions: 0 });
    return handler.fetch(c.req.raw);
  });
}
