export type { ActorOpaqueId, ArtifactRef, ItemId, ItemVersion, NamespaceId, NodeId, ObjectiveId, OperationId, PrincipalId, PublicContentItem, RunId, SlotId, ServerProjectionVersion, VersionedDigest } from './contracts.js';
export type KernelCommand = Extract<import('./contracts.js').KernelCommand,{kind:'submit_delivery'}>;
export type ImmutableCausalSkeleton = Readonly<{eventId:string; parentId:string|null; seq:number}>;
export type RedactablePayload = Readonly<{body:string|null; artifactKeys:readonly string[]}>;
export interface FieldRegistry {
  immutable: ImmutableCausalSkeleton;
  redactable: RedactablePayload;
}
export declare const fieldRegistry: Readonly<{immutable:readonly (keyof ImmutableCausalSkeleton)[]; redactable:readonly (keyof RedactablePayload)[]}>
