import { z } from 'zod';
import {
  AnchorIdSchema,
  InvocationIdSchema,
  MediaRefIdSchema,
  NodeIdSchema,
  NonEmptyExcerptSchema,
  PluginSemVerSchema,
  RestoreIncarnationSchema,
  RunIdSchema,
  SlideIdSchema,
  SpeakerIdSchema,
  SyncGroupIdSchema,
  TurnIdSchema,
  assertNever,
  type AnchorId,
  type SlideId,
} from './brands.js';
import { NormalizedUVSchema, type NormalizedUV } from './host-surface.js';

export const CognitivePracticePayloadSchema = z.object({
  runId: RunIdSchema,
  revision: z.number().int().nonnegative(),
  focus: z.discriminatedUnion('scope', [
    z.object({ scope: z.literal('run_root') }),
    z.object({ scope: z.literal('node'), nodeId: NodeIdSchema }),
    z.object({
      scope: z.literal('anchor'),
      nodeId: NodeIdSchema,
      anchorId: AnchorIdSchema,
      excerpt: NonEmptyExcerptSchema.optional(),
    }),
  ]),
  attachedMediaRefId: MediaRefIdSchema.optional(),
});
export type CognitivePracticePayload = z.infer<typeof CognitivePracticePayloadSchema>;

export type HostSessionMode = 'PRACTICE' | 'EXAM' | 'BLIND_GRADING' | 'POLICY_UNKNOWN';

export type HostExportGateDecision =
  | { readonly allowExport: true; readonly payload: CognitivePracticePayload }
  | { readonly allowExport: false; readonly internalReason: Exclude<HostSessionMode, 'PRACTICE'> };

/** Layer 0 audience export gate: ONLY PRACTICE exports payload; restricted modes send 0 bytes to 2B. */
export function evaluateHostExportGate(input: {
  readonly mode: HostSessionMode;
  readonly candidatePayload: CognitivePracticePayload;
}): HostExportGateDecision {
  if (input.mode === 'PRACTICE') {
    return { allowExport: true, payload: input.candidatePayload };
  }
  return { allowExport: false, internalReason: input.mode };
}

const SyncTagSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('immediate') }),
  z.object({ mode: z.literal('synchronized'), speakerId: SpeakerIdSchema, syncGroupId: SyncGroupIdSchema }),
]);

/** Per-channel monotonic stage events: slideSeq, pointerSeq, highlightSeq never clobber each other. */
export const StageTurnEventSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('delta'),
    runId: RunIdSchema,
    turnId: TurnIdSchema,
    chunkIndex: z.number().int().nonnegative(),
    speakerId: SpeakerIdSchema,
    textChunk: z.string(),
  }),
  z.object({
    kind: z.literal('highlight_anchor'),
    runId: RunIdSchema,
    turnId: TurnIdSchema,
    highlightSeq: z.number().int().nonnegative(),
    sync: SyncTagSchema,
    anchorId: AnchorIdSchema,
    colorToken: z.enum(['emphasis', 'warning', 'reference']),
  }),
  z.object({
    kind: z.literal('draw_ai_pointer'),
    runId: RunIdSchema,
    turnId: TurnIdSchema,
    pointerSeq: z.number().int().nonnegative(),
    sync: SyncTagSchema,
    anchorId: AnchorIdSchema,
    localUV: NormalizedUVSchema,
    label: z.string().max(40).optional(),
  }),
  z.object({
    kind: z.literal('switch_slide'),
    runId: RunIdSchema,
    turnId: TurnIdSchema,
    slideSeq: z.number().int().nonnegative(),
    sync: SyncTagSchema,
    slideId: SlideIdSchema,
  }),
  z.object({
    kind: z.literal('tool_confirm_required'),
    runId: RunIdSchema,
    turnId: TurnIdSchema,
    invocationId: InvocationIdSchema,
    restoreIncarnation: RestoreIncarnationSchema,
    exactToolId: z.string().min(1),
    exactVersion: PluginSemVerSchema,
    argsDigest: z.string().min(1),
    expiresAtMs: z.number().int().positive(),
    summary: z.string().min(1),
  }),
  z.object({ kind: z.literal('artifact_milestone'), runId: RunIdSchema, turnId: TurnIdSchema, artifactId: z.string().min(1) }),
  z.object({ kind: z.literal('run_dispatched'), runId: RunIdSchema, turnId: TurnIdSchema, dispatchedRunId: RunIdSchema }),
]);
export type StageTurnEvent = z.infer<typeof StageTurnEventSchema>;

export interface StageStreamState {
  readonly textChunksByTurn: Readonly<Record<string, Readonly<Record<number, string>>>>;
  readonly activeSlide?: { readonly seq: number; readonly slideId: SlideId };
  readonly activePointer?: { readonly seq: number; readonly anchorId: AnchorId; readonly localUV: NormalizedUV };
  readonly activeHighlight?: {
    readonly seq: number;
    readonly anchorId: AnchorId;
    readonly colorToken: 'emphasis' | 'warning' | 'reference';
  };
  readonly seenActionIds: ReadonlySet<string>;
}

export function createInitialStageStreamState(): StageStreamState {
  return {
    textChunksByTurn: {},
    seenActionIds: new Set(),
  };
}

export function reduceStageStream(state: StageStreamState, event: StageTurnEvent): StageStreamState {
  switch (event.kind) {
    case 'delta': {
      const turnChunks = state.textChunksByTurn[event.turnId] ?? {};
      if (turnChunks[event.chunkIndex] !== undefined) return state;
      return {
        ...state,
        textChunksByTurn: {
          ...state.textChunksByTurn,
          [event.turnId]: { ...turnChunks, [event.chunkIndex]: event.textChunk },
        },
      };
    }
    case 'switch_slide':
      if (state.activeSlide && event.slideSeq <= state.activeSlide.seq) return state;
      return { ...state, activeSlide: { seq: event.slideSeq, slideId: event.slideId } };
    case 'draw_ai_pointer':
      if (state.activePointer && event.pointerSeq <= state.activePointer.seq) return state;
      return {
        ...state,
        activePointer: { seq: event.pointerSeq, anchorId: event.anchorId, localUV: event.localUV },
      };
    case 'highlight_anchor':
      if (state.activeHighlight && event.highlightSeq <= state.activeHighlight.seq) return state;
      return {
        ...state,
        activeHighlight: { seq: event.highlightSeq, anchorId: event.anchorId, colorToken: event.colorToken },
      };
    case 'tool_confirm_required': {
      if (state.seenActionIds.has(event.invocationId)) return state;
      const next = new Set(state.seenActionIds);
      next.add(event.invocationId);
      return { ...state, seenActionIds: next };
    }
    case 'artifact_milestone': {
      if (state.seenActionIds.has(event.artifactId)) return state;
      const next = new Set(state.seenActionIds);
      next.add(event.artifactId);
      return { ...state, seenActionIds: next };
    }
    case 'run_dispatched': {
      if (state.seenActionIds.has(event.dispatchedRunId)) return state;
      const next = new Set(state.seenActionIds);
      next.add(event.dispatchedRunId);
      return { ...state, seenActionIds: next };
    }
    default:
      return assertNever(event);
  }
}

export function assembleTurnText(state: StageStreamState, turnId: string): string {
  const chunks = state.textChunksByTurn[turnId];
  if (!chunks) return '';
  return Object.keys(chunks)
    .map(Number)
    .sort((a, b) => a - b)
    .map((idx) => chunks[idx] ?? '')
    .join('');
}
