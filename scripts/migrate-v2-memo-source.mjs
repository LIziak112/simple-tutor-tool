import { learningContextSchema, memoAnchorSchema, MEMO_ANCHOR_NONE } from '@tutor/contract';
import { runIdToUuid } from '../apps/server/dist/contract-dto-builders.js';
import { frozenQuestionRevision } from '../apps/server/dist/learning-question-origin.js';

export function restoreLegacyMemoSource({ owner, anchor: rawAnchor, attemptId, context: rawContext, papers }) {
  const anchorResult = memoAnchorSchema.safeParse(rawAnchor);
  const anchor = anchorResult.success ? anchorResult.data : MEMO_ANCHOR_NONE;
  const contextResult = learningContextSchema.nullable().safeParse(rawContext);
  const context = contextResult.success ? contextResult.data : null;
  const hadQuestionSource = anchor.kind === 'question' || anchor.kind === 'none'
    && (rawAnchor?.kind === 'question' || attemptId != null || context?.session != null);
  const unresolved = { runId: null, nodeId: null,
    anchor: anchor.kind === 'lecture' ? anchor : MEMO_ANCHOR_NONE,
    context: hadQuestionSource || context?.session ? null : context,
    ...(hadQuestionSource ? { sourceUnavailable: true } : {}) };
  if (anchor.kind !== 'question') return unresolved;
  const oldId = anchor.attemptId;
  const paper = papers.get(oldId);
  if (!paper || paper.owner !== owner || (attemptId != null && attemptId !== oldId)) return unresolved;
  const byQuestion = [...paper.bindings.values()].filter(binding => binding.questionId === anchor.questionId);
  const binding = byQuestion.length === 1 ? byQuestion[0] : undefined;
  if (!binding) return unresolved;
  if (context?.session && (context.session.attemptId !== oldId
    || paper.bindings.get(context.session.questionRevisionId) !== binding
    || (context.content.questionId !== null && context.content.questionId !== anchor.questionId))) return unresolved;
  if (!contextResult.success && rawContext != null) return unresolved;

  const mappedAttempt = runIdToUuid(paper.runId);
  return {
    runId: paper.runId,
    nodeId: binding.nodeId,
    anchor: memoAnchorSchema.parse({ ...anchor, attemptId: mappedAttempt }),
    context: context?.session ? learningContextSchema.parse({
      ...context,
      session: { ...context.session, attemptId: mappedAttempt,
        questionRevisionId: frozenQuestionRevision(paper.runId, binding.nodeId, binding.itemId, binding.itemVersion),
        questionNo: binding.questionNo, questionCount: paper.bindings.size },
    }) : context,
  };
}
