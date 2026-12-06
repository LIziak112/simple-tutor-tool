export interface WorkspaceVitestAlias {
  find: RegExp;
  replacement: string;
}

export interface ResolveWorkspaceVitestAliasesOptions {
  includeWebPackages?: boolean;
}

export declare const SHARED_AND_PKG_ENTRIES: ReadonlyArray<readonly [string, string]>;
export declare const WEB_EXTRA_ENTRIES: ReadonlyArray<readonly [string, string]>;

export declare function resolveWorkspaceVitestAliases(
  repoRoot: string,
  options?: ResolveWorkspaceVitestAliasesOptions,
): WorkspaceVitestAlias[];
