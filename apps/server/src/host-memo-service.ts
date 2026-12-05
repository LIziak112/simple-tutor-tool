import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ActorContext, Clock } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  MEMO_ANCHOR_NONE, MEMO_ANCHOR_LABEL_MAX, MEMO_METADATA_MAX_BYTES,
  MEMO_METADATA_TOO_LARGE, MEMO_METADATA_LIMIT_MESSAGE, MEMO_STALE_UPLOAD,
  materialPublicSchema, memoAgentCreateSchema, memoCreateTextSchema, memoSchema, memoSourceQuestionSchema, memoSourceTargetSchema,
  normalizeMemoTags, studentAnswerFromScalar,
  type Memo, type MemoAgentCreate, type MemoAnchor, type MemoCreateText, type MemoSourceQuestion, type MemoSourceTarget,
} from '@tutor/contract';
import { z } from 'zod';
import {
  canonicalMemoIso, hostMemoOwnerKeyHash, nextHostMemoOriginErasureSeq,
  readHostMemoMetadata, recordActiveHostMemoClientKey, recordHostMemoOwnerSequenceAtLeast,
  type HostMemoDurabilityStore,
} from './host-memo-store.js';
import { readHostMemoPresentation } from './memo-media-service.js';
import { publicStudentId } from './host-crypto-primitives.js';
import { ensureStageCSchema } from './host-stagec-kv.js';
import { CourseLearningError, type CourseLearningService } from './course-learning-service.js';
import { personalAccountOwner } from './sqlite-session-store.js';
import { learningQuestionMatches as matches, readStudentLearning, selectLearningQuestion, type AuthorizeLearningRead } from './student-learning-reads.js';

const rowSchema = z.object({ memo_id: z.string().min(1), content: z.string(), tags_json: z.string(),
  created_at: z.string().min(1), memo_seq: z.number().int().positive(), recorded_at_utc: z.string().min(1) });
type MemoRow = z.infer<typeof rowSchema>;
type Learning = Awaited<ReturnType<typeof readStudentLearning>>;
type LearningNode = Learning[number]['nodes'][number];
const digestSchema = z.object({ agentOperationDigest: z.string().regex(/^[0-9a-f]{64}$/) });
const select = 'SELECT memo_id, content, tags_json, created_at, memo_seq, recorded_at_utc FROM host_memos';

export class HostMemoError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 403 | 404 | 409 | 413 = 400) { super(message); }
}
function unavailable(): never { throw new HostMemoError('MEMO_SOURCE_NOT_FOUND', '学习来源不存在或当前无权访问。', 404); }
function stale(): never { throw new HostMemoError(MEMO_STALE_UPLOAD, '该随笔已删除或永久擦除，不能从离线队列恢复。', 409); }
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new HostMemoError('VALIDATION_ERROR', result.error.issues[0]?.message ?? '随笔参数无效。');
  return result.data;
}
function format(row: MemoRow): Memo {
  const metadata = readHostMemoMetadata(row.tags_json, row.created_at);
  return memoSchema.parse({ id: publicStudentId(row.memo_id), seq: row.memo_seq, parentMemoSeq: metadata.parentMemoSeq,
    context: metadata.context, deviceId: metadata.deviceId, ...readHostMemoPresentation(row.tags_json, row.content),
    anchor: metadata.anchor, sourceUnavailable: metadata.sourceUnavailable, tags: metadata.tags, source: metadata.source, device: metadata.device,
    createdAt: row.created_at, recordedAt: row.recorded_at_utc });
}
function label(value: string): string { return value.trim().slice(0, MEMO_ANCHOR_LABEL_MAX) || '学习来源'; }

type HostMemoServiceDeps = {
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly clock: Clock;
  readonly memoDurability: HostMemoDurabilityStore;
  readonly latestErasureSeq: () => number;
  readonly currentIncarnation: () => number;
  readonly ensureActorBinding: (actor: ActorContext) => void;
  readonly authorizeLearningRead: AuthorizeLearningRead;
  readonly courseLearning: () => Pick<CourseLearningService, 'lectureDetail' | 'courseDetail'>;
}

/** One persistence boundary for HTTP originals and learner-owned MCP additions. */
export class HostMemoService {
  constructor(private readonly deps: HostMemoServiceDeps) {}

  createText(actor: ActorContext, raw: unknown): { readonly created: boolean; readonly memo: Memo } {
    return this.persist(actor, parse(memoCreateTextSchema, raw), 'self', null, null);
  }

  private async readSourceRuns(actor: ActorContext, memos: readonly Memo[]): Promise<Learning> {
    const attemptRefs = new Set<string>();
    for (const { anchor, context } of memos) {
      if (anchor.kind === 'question') attemptRefs.add(anchor.attemptId);
      else if (context?.session) attemptRefs.add(context.session.attemptId);
    }
    if (attemptRefs.size === 0) return [];
    return readStudentLearning(this.deps.handle, this.deps.getDb(), actor, this.deps.authorizeLearningRead, attemptRefs);
  }

  private selectOwnedSource(runs: Learning, memo: Memo) {
    const { anchor, context } = memo;
    const session = context?.session;
    const attemptRef = anchor.kind === 'question' ? anchor.attemptId : session?.attemptId;
    const questionRef = anchor.kind === 'question' ? anchor.questionId : context?.content.questionId;
    if (!attemptRef || !questionRef) return undefined;
    const selected = selectLearningQuestion(runs, attemptRef, questionRef);
    if (!selected) return undefined;
    const { run, node, revision, questionNo, questionCount } = selected;
    const content = context?.content;
    if (content?.questionId && !matches(node, content.questionId)) return undefined;
    if (content?.courseId && content.courseId !== run.source.courseId) return undefined;
    if (content?.unitId && content.unitId !== (node.questionOrigin?.unitId ?? run.source.unitId)) return undefined;
    if (session && (session.attemptId !== run.record.attemptId || session.questionRevisionId !== revision
      || session.questionNo !== questionNo || session.questionCount !== questionCount)) return undefined;
    return selected;
  }

  /** Read-time projection for a caller who has already proved memo ownership. */
  async projectOwnedMemos(actor: ActorContext, memos: readonly Memo[]): Promise<Memo[]> {
    const runs = await this.readSourceRuns(actor, memos);
    return memos.map(memo => this.projectSource(runs, memo));
  }

  async projectOwnedMemo(actor: ActorContext, memo: Memo): Promise<Memo> {
    return this.projectSource(await this.readSourceRuns(actor, [memo]), memo);
  }

  private projectSource(runs: Learning, memo: Memo): Memo {
    if (!memo.sourceUnavailable) {
      if (memo.anchor.kind !== 'question' && !memo.context?.session && !memo.context?.content.questionId) return memo;
      if (this.selectOwnedSource(runs, memo)) return memo;
    }
    return { ...memo, anchor: MEMO_ANCHOR_NONE, context: null, sourceUnavailable: true };
  }

  private async resolveOwnedSource(actor: ActorContext, memo: Memo) {
    if (memo.anchor.kind !== 'question') return undefined;
    return this.selectOwnedSource(await this.readSourceRuns(actor, [memo]), memo);
  }

  async resolveSourceTarget(actor: ActorContext, memo: Memo): Promise<MemoSourceTarget> {
    const selected = await this.resolveOwnedSource(actor, memo);
    if (!selected) return { kind: 'unavailable' };
    return memoSourceTargetSchema.parse({
      kind: 'attempt', attemptId: selected.run.record.attemptId, questionId: selected.question.id, replaced: false,
    });
  }

  async readSourceQuestion(actor: ActorContext, memo: Memo): Promise<MemoSourceQuestion> {
    const selected = await this.resolveOwnedSource(actor, memo);
    if (!selected) return { kind: 'unavailable' };
    const { run, node, question, revision, questionNo, questionCount } = selected;
    const materials = node.materialRefs.flatMap(ref => {
      const item = run.publicItems.find(candidate => candidate.kind === 'ownclass.material'
        && candidate.itemId === ref.itemId && candidate.version === ref.version);
      return item ? [materialPublicSchema.parse(item.publicPayload)] : [];
    });
    const payload = node.latest?.entries.find(entry => entry.payload.kind === 'scalar')?.payload;
    const isPersonal = Boolean(personalAccountOwner(this.deps.getDb(), actor.namespaceId));
    const attemptPath = isPersonal
      ? (`/p/learn/attempts/${run.record.attemptId}` as const)
      : (`/s/attempts/${run.record.attemptId}` as const);
    return memoSourceQuestionSchema.parse({
      kind: 'question', paperTitle: run.source.assignmentTitle ?? node.questionOrigin?.unitTitle ?? run.source.unitTitle ?? '作答记录',
      attemptPath, attemptId: run.record.attemptId, question: { ...question, questionRevisionId: revision },
      questionNo, questionCount, materials,
      answer: payload?.kind === 'scalar' ? studentAnswerFromScalar(question.type, payload.value) : null,
    });
  }

  async createAgent(actor: ActorContext, raw: unknown, liveContextEnabled: boolean): Promise<Memo> {
    if (actor.hostMeta?.['role'] !== 'student' && actor.hostMeta?.['role'] !== 'personal') {
      throw new HostMemoError('FORBIDDEN', '仅本人学习凭据可以新增随笔。', 403);
    }
    const input = parse(memoAgentCreateSchema.strict(), raw);
    const { text: _text, ...metadata } = input;
    if (Buffer.byteLength(JSON.stringify(metadata)) > MEMO_METADATA_MAX_BYTES) {
      throw new HostMemoError(MEMO_METADATA_TOO_LARGE, MEMO_METADATA_LIMIT_MESSAGE, 413);
    }
    const db = this.deps.getDb();
    const incarnation = this.deps.currentIncarnation();
    const erasure = this.deps.latestErasureSeq();
    const anchor = await this.resolveSources(actor, input, liveContextEnabled);
    // A learning read may suspend while restore/erasure replaces the source. Never write that
    // captured snapshot as a new-generation memo after either authority boundary changes.
    if (incarnation !== this.deps.currentIncarnation() || erasure !== this.deps.latestErasureSeq() || db !== this.deps.getDb()) {
      throw new HostMemoError('MEMO_CONTEXT_CHANGED', '数据恢复或擦除已改变上下文，请刷新后重试。', 409);
    }
    if (input.parentMemoSeq !== undefined) {
      const parent = rowSchema.optional().parse(db.prepare(`${select} WHERE namespace_id=? AND owner_principal_id=? AND memo_seq=?`)
        .get(actor.namespaceId, actor.principalId, input.parentMemoSeq));
      if (!parent) throw new HostMemoError('MEMO_PARENT_NOT_FOUND', '父随笔不存在或不属于本人。', 404);
    }
    // Hash the caller's normalized intent, not resolved labels/current titles or generated IDs.
    // This stays stable across retries, but HTTP/media client keys cannot masquerade as agent operations.
    const digest = crypto.createHash('sha256').update(JSON.stringify({
      text: input.text, parentMemoSeq: input.parentMemoSeq ?? null, context: input.context ?? null,
      tags: normalizeMemoTags(input.tags ?? []), anchor: input.anchor ?? null,
      recordedAt: input.recordedAt ? canonicalMemoIso(input.recordedAt, input.recordedAt) : null,
    })).digest('hex');
    const data = memoCreateTextSchema.parse({ clientId: input.operationId ?? crypto.randomUUID(), text: input.text,
      context: input.context, tags: input.tags, anchor, device: 'agent', recordedAt: input.recordedAt });
    const { memo } = this.persist(actor, data, 'agent', input.parentMemoSeq ?? null, digest);
    return this.projectOwnedMemo(actor, memo);
  }

  private async resolveSources(actor: ActorContext, input: MemoAgentCreate, live: boolean): Promise<MemoAnchor> {
    const context = input.context;
    const hasContent = context !== undefined && (context.session !== null || Object.entries(context.content)
      .some(([key, value]) => key !== 'titles' && value !== null));
    if (!input.anchor && !hasContent) return MEMO_ANCHOR_NONE;
    if (!live) throw new HostMemoError('MEMO_LIVE_CONTEXT_REQUIRED', '引用学习来源需要在 AI 连接设置中开启实时上下文。', 403);
    if (context?.content.sectionId || input.anchor?.kind === 'lecture' && input.anchor.sectionId) return unavailable();
    const needsRuns = input.anchor?.kind === 'question' || context?.session !== undefined && context.session !== null
      || context?.content.questionId != null || context?.content.unitId != null;
    const runs = needsRuns ? await readStudentLearning(this.deps.handle, this.deps.getDb(), actor, this.deps.authorizeLearningRead) : [];
    let selected: { run: Learning[number]; node: LearningNode } | undefined;
    let anchor: MemoAnchor = MEMO_ANCHOR_NONE;
    if (input.anchor) switch (input.anchor.kind) {
      case 'question': {
        const requested = input.anchor;
        const run = runs.find(row => row.record.runId === requested.attemptId || row.record.attemptId === requested.attemptId);
        const nodes = run?.nodes.filter(node => matches(node, requested.questionId)) ?? [];
        const node = nodes[0];
        if (!run || nodes.length !== 1 || !node) return unavailable();
        selected = { run, node };
        anchor = { ...requested, label: requested.label ?? label(`第 ${run.nodes.indexOf(node) + 1} 题 · ${run.source.assignmentTitle ?? node.questionOrigin?.unitTitle ?? run.source.unitTitle ?? '学习记录'}`) };
        break;
      }
      case 'lecture': {
        const detail = this.lecture(actor, input.anchor.lectureId, context?.content.courseId ?? undefined);
        anchor = { ...input.anchor, sectionId: null, label: input.anchor.label ?? label(detail.title) };
        if (context?.content.lectureId && context.content.lectureId !== detail.id) return unavailable();
        break;
      }
      default: { const _exhaustive: never = input.anchor; return _exhaustive; }
    }
    if (!context) return anchor;
    const { content, session } = context;
    if (session) {
      const run = runs.find(row => row.record.attemptId === session.attemptId);
      const node = run?.nodes.find(item => item.revision === session.questionRevisionId);
      if (!run || !node || content.questionId && !matches(node, content.questionId)
        || session.questionNo !== run.nodes.indexOf(node) + 1 || session.questionCount !== run.nodes.length
        || selected && (selected.run.record.runId !== run.record.runId || selected.node.nodeId !== node.nodeId)) return unavailable();
      selected = { run, node };
    } else if (content.questionId) {
      if (selected && !matches(selected.node, content.questionId)) return unavailable();
      selected ??= runs.flatMap(run => run.nodes.filter(node => matches(node, content.questionId ?? '')
        && (!content.courseId || run.source.courseId === content.courseId)
        && (!content.unitId || (node.questionOrigin?.unitId ?? run.source.unitId) === content.unitId)).map(node => ({ run, node })))[0];
      if (!selected) return unavailable();
    }
    if (selected && (content.courseId && selected.run.source.courseId !== content.courseId
      || content.unitId && (selected.node.questionOrigin?.unitId ?? selected.run.source.unitId) !== content.unitId)) return unavailable();
    if (content.lectureId) this.lecture(actor, content.lectureId, content.courseId ?? undefined);
    if (!selected && content.courseId) {
      try {
        const course = await this.deps.courseLearning().courseDetail(actor, content.courseId);
        if (content.unitId && !course.items.some(item => item.kind === 'unit' && item.refId === content.unitId)) return unavailable();
      } catch (error) { if (error instanceof CourseLearningError) return unavailable(); throw error; }
    } else if (!selected && content.unitId && !runs.some(run => run.nodes.some(node => (node.questionOrigin?.unitId ?? run.source.unitId) === content.unitId))) return unavailable();
    return anchor;
  }

  private lecture(actor: ActorContext, id: string, courseId?: string) {
    try { return this.deps.courseLearning().lectureDetail(actor, id, courseId); }
    catch (error) { if (error instanceof CourseLearningError) return unavailable(); throw error; }
  }

  private persist(actor: ActorContext, input: MemoCreateText, source: Memo['source'], parentMemoSeq: number | null, digest: string | null) {
    this.deps.ensureActorBinding(actor);
    const db = this.deps.getDb();
    ensureStageCSchema(db);
    this.deps.memoDurability.reconcileBusinessDb(db, true);
    const ownerKeyHash = hostMemoOwnerKeyHash(actor.namespaceId, actor.principalId);
    const memoId = crypto.randomUUID();
    const originErasureSeq = nextHostMemoOriginErasureSeq(this.deps.latestErasureSeq());
    const reservation = this.deps.memoDurability.reserveClientKey({ clientId: input.clientId, ownerKeyHash, memoId, originErasureSeq });
    switch (reservation.kind) {
      case 'conflict': throw new HostMemoError('MEMO_CLIENT_ID_CONFLICT', '该随笔客户端编号已被其他账号使用。', 409);
      case 'stale': return stale();
      case 'existing': {
        const row = rowSchema.optional().parse(db.prepare(`${select} WHERE namespace_id=? AND owner_principal_id=? AND memo_id=?`)
          .get(actor.namespaceId, actor.principalId, reservation.key.memo_id));
        if (!row) return stale();
        if (digest !== null) {
          let decoded: unknown;
          try { decoded = JSON.parse(row.tags_json); } catch { decoded = null; }
          const prior = digestSchema.safeParse(decoded);
          if (!prior.success || prior.data.agentOperationDigest !== digest || readHostMemoMetadata(row.tags_json, row.created_at).source !== 'agent') {
            throw new HostMemoError('MEMO_OPERATION_CONFLICT', '该 operationId 已用于不同随笔，请为新内容使用新编号。', 409);
          }
        }
        return { created: false, memo: format(row) };
      }
      case 'reserved': {
        const createdAt = canonicalMemoIso(this.deps.clock.nowIso(), this.deps.clock.nowIso());
        const recordedAt = canonicalMemoIso(input.recordedAt, createdAt);
        const metadata = { clientId: input.clientId, seq: reservation.memoSeq, parentMemoSeq,
          context: input.context ?? null, deviceId: input.deviceId ?? null, anchor: input.anchor ?? MEMO_ANCHOR_NONE,
          tags: normalizeMemoTags(input.tags ?? []), source, device: input.device ?? 'desktop', recordedAt,
          ...(digest === null ? {} : { agentOperationDigest: digest }) };
        const row = rowSchema.parse({ memo_id: memoId, content: input.text, tags_json: JSON.stringify(metadata),
          created_at: createdAt, memo_seq: reservation.memoSeq, recorded_at_utc: recordedAt });
        try {
          db.transaction(() => {
            db.prepare(`INSERT INTO host_memos (memo_id, namespace_id, owner_principal_id, run_id, node_id, content,
              tags_json, created_at, memo_seq, origin_erasure_seq, recorded_at_utc) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`)
              .run(memoId, actor.namespaceId, actor.principalId, row.content, row.tags_json, createdAt, row.memo_seq, originErasureSeq, recordedAt);
            recordHostMemoOwnerSequenceAtLeast(db, ownerKeyHash, row.memo_seq);
            recordActiveHostMemoClientKey(db, { clientId: input.clientId, ownerKeyHash, memoId, memoSeq: row.memo_seq, originErasureSeq });
          }).immediate();
        } catch (error) { this.deps.memoDurability.tombstoneDeletedMemo(memoId); throw error; }
        return { created: true, memo: format(row) };
      }
      default: { const _exhaustive: never = reservation; return _exhaustive; }
    }
  }
}
