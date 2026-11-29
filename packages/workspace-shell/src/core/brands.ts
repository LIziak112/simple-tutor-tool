import { z } from 'zod';
import type {
  ActorOpaqueId,
  ArtifactRef,
  ItemId,
  ItemVersion,
  NamespaceId,
  NodeId,
  ObjectiveId,
  OperationId,
  PrincipalId,
  PublicContentItem,
  RunId,
  SlotId,
} from '@learning-kernel/core';

/** Directly re-export native @learning-kernel/core branded types (zero TS2345 friction). */
export type {
  ActorOpaqueId,
  ArtifactRef,
  ItemId,
  ItemVersion,
  NamespaceId,
  NodeId,
  ObjectiveId,
  OperationId,
  PrincipalId,
  PublicContentItem,
  RunId,
  SlotId,
};

/** Aligned with packages/kernel-core/src/contracts.ts KERNEL_ID_PATTERN charset constraint. */
const KERNEL_ID_RE = /^[a-zA-Z0-9._:-]+$/;
const KernelIdRawSchema = z.string().min(1).regex(KERNEL_ID_RE, 'Invalid kernel identifier charset');

/** Dedicated boundary decoders per kernel identifier type (Zod 4.6.7 compatible). */
export const NamespaceIdSchema: z.ZodType<NamespaceId> = KernelIdRawSchema.transform((v) => v as NamespaceId);
export const PrincipalIdSchema: z.ZodType<PrincipalId> = KernelIdRawSchema.transform((v) => v as PrincipalId);
export const ActorOpaqueIdSchema: z.ZodType<ActorOpaqueId> = KernelIdRawSchema.transform((v) => v as ActorOpaqueId);
export const RunIdSchema: z.ZodType<RunId> = KernelIdRawSchema.transform((v) => v as RunId);
export const NodeIdSchema: z.ZodType<NodeId> = KernelIdRawSchema.transform((v) => v as NodeId);
export const SlotIdSchema: z.ZodType<SlotId> = KernelIdRawSchema.transform((v) => v as SlotId);
export const ItemIdSchema: z.ZodType<ItemId> = KernelIdRawSchema.transform((v) => v as ItemId);
export const ItemVersionSchema: z.ZodType<ItemVersion> = KernelIdRawSchema.transform((v) => v as ItemVersion);
export const ObjectiveIdSchema: z.ZodType<ObjectiveId> = KernelIdRawSchema.transform((v) => v as ObjectiveId);
export const OperationIdSchema: z.ZodType<OperationId> = KernelIdRawSchema.transform((v) => v as OperationId);

export function parseRunId(raw: unknown): z.ZodSafeParseResult<RunId> {
  return RunIdSchema.safeParse(raw);
}
export function parseNodeId(raw: unknown): z.ZodSafeParseResult<NodeId> {
  return NodeIdSchema.safeParse(raw);
}
export function parseSlotId(raw: unknown): z.ZodSafeParseResult<SlotId> {
  return SlotIdSchema.safeParse(raw);
}

/** Standard SemVer 2.0.0 (rejects leading zeros like '01.2.3', accepts '+build.1'). */
const SEMVER_2_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
export const PluginSemVerSchema = z.string().regex(SEMVER_2_RE).brand<'PluginSemVer'>();

/** Host-approved format codec identifiers for bounded pre-submission validation. */
export const HostApprovedCodecIdSchema = z.enum([
  'codec.ink_strokes.v1',
  'codec.annotation_marks.v1',
  'codec.scalar_text.v1',
  'codec.scratchpad_local.v1',
]);

export const EraseOpIdSchema = z.string().min(1).brand<'EraseOpId'>();
export const BackupIdSchema = z.string().min(1).brand<'BackupId'>();
export const RestoreIncarnationSchema = z.number().int().positive().brand<'RestoreIncarnation'>();
export const ScopeKeySchema = z.string().min(1).brand<'ScopeKey'>();
export const AnchorIdSchema = z.string().min(1).brand<'AnchorId'>();
export const SlideIdSchema = z.string().min(1).brand<'SlideId'>();
export const SpeakerIdSchema = z.string().min(1).brand<'SpeakerId'>();
export const SyncGroupIdSchema = z.string().min(1).brand<'SyncGroupId'>();
export const TurnIdSchema = z.string().min(1).brand<'TurnId'>();
export const InvocationIdSchema = z.string().min(1).brand<'InvocationId'>();
export const MediaRefIdSchema = z.string().min(1).brand<'MediaRefId'>();
export const TrailIdSchema = z.string().min(1).brand<'TrailId'>();
export const ScheduleIdSchema = z.string().min(1).brand<'ScheduleId'>();
export const ExperimentIdSchema = z.string().min(1).brand<'ExperimentId'>();
export const MutationIdSchema = z.string().min(1).brand<'MutationId'>();
export const NonEmptyExcerptSchema = z.string().trim().min(1).brand<'NonEmptyExcerpt'>();
export const LayoutRevisionSchema = z.number().int().nonnegative().brand<'LayoutRevision'>();
export const LeaseEpochSchema = z.number().int().nonnegative().brand<'LeaseEpoch'>();
export const ProjectionVersionSchema = z.number().int().nonnegative().brand<'ProjectionVersion'>();

/** Named IANA timezone validator (rejects 'NoSuch/Zone' and numeric offsets like '+01:00'). */
export const IanaTimeZoneSchema = z
  .string()
  .min(1)
  .refine(
    (tz) => {
      if (tz !== 'UTC' && !tz.includes('/')) return false;
      try {
        Intl.DateTimeFormat(undefined, { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    },
    { message: 'Invalid IANA named time zone' }
  )
  .brand<'IanaTimeZone'>();

/** Real Gregorian date validator (rejects '2026-02-31', accepts leap day '2024-02-29'). */
export const StudyDayKeySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (day) => {
      const parts = day.split('-').map(Number);
      const year = parts[0];
      const month = parts[1];
      const date = parts[2];
      if (year === undefined || month === undefined || date === undefined) return false;
      const d = new Date(Date.UTC(year, month - 1, date));
      return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === date;
    },
    { message: 'Invalid Gregorian calendar date' }
  )
  .brand<'StudyDayKey'>();

export type PluginSemVer = z.infer<typeof PluginSemVerSchema>;
export type HostApprovedCodecId = z.infer<typeof HostApprovedCodecIdSchema>;
export type EraseOpId = z.infer<typeof EraseOpIdSchema>;
export type BackupId = z.infer<typeof BackupIdSchema>;
export type RestoreIncarnation = z.infer<typeof RestoreIncarnationSchema>;
export type ScopeKey = z.infer<typeof ScopeKeySchema>;
export type AnchorId = z.infer<typeof AnchorIdSchema>;
export type SlideId = z.infer<typeof SlideIdSchema>;
export type SpeakerId = z.infer<typeof SpeakerIdSchema>;
export type SyncGroupId = z.infer<typeof SyncGroupIdSchema>;
export type TurnId = z.infer<typeof TurnIdSchema>;
export type InvocationId = z.infer<typeof InvocationIdSchema>;
export type MediaRefId = z.infer<typeof MediaRefIdSchema>;
export type TrailId = z.infer<typeof TrailIdSchema>;
export type ScheduleId = z.infer<typeof ScheduleIdSchema>;
export type ExperimentId = z.infer<typeof ExperimentIdSchema>;
export type MutationId = z.infer<typeof MutationIdSchema>;
export type NonEmptyExcerpt = z.infer<typeof NonEmptyExcerptSchema>;
export type LayoutRevision = z.infer<typeof LayoutRevisionSchema>;
export type LeaseEpoch = z.infer<typeof LeaseEpochSchema>;
export type ProjectionVersion = z.infer<typeof ProjectionVersionSchema>;
export type IanaTimeZone = z.infer<typeof IanaTimeZoneSchema>;
export type StudyDayKey = z.infer<typeof StudyDayKeySchema>;

export function nextLeaseEpoch(cur: LeaseEpoch | undefined): LeaseEpoch {
  return LeaseEpochSchema.parse((cur ?? 0) + 1);
}

export function assertNever(value: never): never {
  throw new Error(`Unhandled discriminated union member: ${JSON.stringify(value)}`);
}
