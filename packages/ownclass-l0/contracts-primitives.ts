// ID 在边界转换后保持各自的品牌，避免不同种类的字符串混用。
type Branded<T extends string> = string & { readonly __brand: T };
export type NamespaceId = Branded<'NamespaceId'>;
export type ItemId = Branded<'ItemId'>;
export type ItemVersion = Branded<'ItemVersion'>;
export type RunId = Branded<'RunId'>;
export type NodeId = Branded<'NodeId'>;
export type SlotId = Branded<'SlotId'>;
export type AttemptId = Branded<'AttemptId'>;
export type DeliveryId = Branded<'FactId'> & { readonly __factKind: 'delivery' };
export type ArtifactId = Branded<'ArtifactId'>;
export type OperationId = Branded<'OperationId'>;
export type PrincipalId = Branded<'PrincipalId'>;
export type ActorOpaqueId = Branded<'ActorOpaqueId'>;
export type ObjectiveId = Branded<'ObjectiveId'>;
export type VersionedDigest = `${string}:${string}:${string}`;

export interface PublicContentItem {
  readonly schemaVersion: number;
  readonly namespaceId: NamespaceId;
  readonly itemId: ItemId;
  readonly version: ItemVersion;
  readonly kind: string;
  readonly visibility: 'owner_only' | 'host_managed' | 'public';
  readonly ownerPrincipalId: PrincipalId;
  readonly publicPayload: unknown;
  readonly restrictedAssetKeys?: readonly string[];
  readonly grounding?: {
    readonly authoringSource: 'human' | 'ai_generated' | 'imported';
    readonly sourceDocRef?: {
      readonly resourceId: string;
      readonly versionOrHash: string;
      readonly locator?: unknown;
    };
    readonly frozenExcerpt?: string;
  };
  readonly createdAt: string;
}
