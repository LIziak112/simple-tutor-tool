/**
 * Dynamic UI Tool Mount Registry & Activation State Machine (`ToolMountRegistry`)
 *
 * Audited & Hardened:
 * - C-1/C-2: Supports `activeNodeId` target scope binding so `page-header` triggers activate
 *   surfaces on the currently focused node seamlessly.
 * - M-1: Supports `keepAlive?: boolean` + `hasEverActivated(scopeKey, toolId)` so heavy canvases
 *   (like `InkPad`) mount lazily on first use, then stay mounted with `hidden` + `inputEnabled=false`
 *   when deactivated or preempted by `exclusiveGroup` — preserving Undo/Redo history!
 * - M-2: Scoped subscription (`subscribeScope(scopeKey, fn)` + `getScopeVersion(scopeKey)`)
 *   designed for React `useSyncExternalStore` with zero whole-page re-renders.
 * - C-5/C-6: Supports `eagerMount?: boolean`, `keepSurfaceVisibleWhenInactive?: boolean`, and
 *   `crossScopeExclusiveGroup?: string` so persistent stem annotation overlays mount on first render,
 *   stay visible when inactive, and coexist with same-question canvases without mutual preemption.
 */
export type ToolMountPoint =
  | 'page-header'
  | 'block-header'
  | 'slot-inline'
  | 'block-overlay'
  | 'floating-panel';

export type ToolActivationMode = 'always' | 'toggle' | 'on_demand';

export interface ToolAvailabilityContext {
  readonly scopeKey: string; // 'global' or nodeId (for page-header, bind to activeNodeId!)
  readonly nodeId?: string;
  readonly nodeKind?: string;
  readonly slotDriverIds?: readonly string[];
  readonly readOnly: boolean;
  readonly role: 'teacher' | 'student' | 'personal';
}

export interface ToolPlacementOverride {
  readonly mount?: ToolMountPoint;
  readonly enabled?: boolean;
  readonly order?: number;
}

export type ToolPlacementConfig = Readonly<Record<string, ToolPlacementOverride>>;

export interface ToolRenderTriggerContext<TExtra = unknown> extends ToolAvailabilityContext {
  readonly isActive: boolean;
  readonly toggle: () => void;
  readonly activate: () => void;
  readonly deactivate: () => void;
  readonly extra?: TExtra;
}

export interface ToolRenderSurfaceContext<TExtra = unknown> extends ToolRenderTriggerContext<TExtra> {
  readonly mount: ToolMountPoint;
}

export interface WorkspaceToolPlugin<TOutput = unknown, TExtra = unknown> {
  readonly toolId: string;
  readonly displayName: string;
  readonly iconKey: string;
  readonly allowedMounts: readonly ToolMountPoint[];
  readonly defaultMount: ToolMountPoint;
  readonly surfaceMount: ToolMountPoint;
  readonly activationMode: ToolActivationMode;
  /** Keep surface mounted (hidden + input disabled) after first activation to preserve Undo/Redo state (M-1). */
  readonly keepAlive?: boolean;
  /** Mount surface on initial render before manual activation (e.g., persistent stem annotation Portal). */
  readonly eagerMount?: boolean;
  /** Keep surface DOM unhidden when inactive so persistent overlays stay visible while toolbars collapse. */
  readonly keepSurfaceVisibleWhenInactive?: boolean;
  readonly exclusiveGroup?: string;
  /** Preempts tools in the same group ONLY across different scopes (`otherScope !== scopeKey`), allowing same-question coexistence. */
  readonly crossScopeExclusiveGroup?: string;
  readonly defaultOrder?: number;
  isAvailable?(ctx: ToolAvailabilityContext): boolean;
  renderTrigger?(ctx: ToolRenderTriggerContext<TExtra>): TOutput;
  renderSurface(ctx: ToolRenderSurfaceContext<TExtra>): TOutput;
}

export class ToolMountRegistry<TOutput = unknown, TExtra = unknown> {
  private readonly plugins = new Map<string, WorkspaceToolPlugin<TOutput, TExtra>>();

  register(plugin: WorkspaceToolPlugin<TOutput, TExtra>): void {
    if (!plugin.allowedMounts.includes(plugin.defaultMount)) {
      throw new Error(
        `Tool "${plugin.toolId}" defaultMount "${plugin.defaultMount}" must be included in allowedMounts.`
      );
    }
    this.plugins.set(plugin.toolId, plugin);
  }

  get(toolId: string): WorkspaceToolPlugin<TOutput, TExtra> | undefined {
    return this.plugins.get(toolId);
  }

  listAll(): readonly WorkspaceToolPlugin<TOutput, TExtra>[] {
    return Array.from(this.plugins.values());
  }

  resolveTriggerMount(toolId: string, config?: ToolPlacementConfig): ToolMountPoint | null {
    const plugin = this.plugins.get(toolId);
    if (!plugin) return null;
    const ov = config?.[toolId];
    if (ov?.enabled === false) return null;
    if (ov?.mount && plugin.allowedMounts.includes(ov.mount)) {
      return ov.mount;
    }
    return plugin.defaultMount;
  }

  resolveTriggersForMount(
    mount: ToolMountPoint,
    ctx: ToolAvailabilityContext,
    config?: ToolPlacementConfig
  ): readonly WorkspaceToolPlugin<TOutput, TExtra>[] {
    const matched: { readonly plugin: WorkspaceToolPlugin<TOutput, TExtra>; readonly order: number }[] = [];
    for (const plugin of this.plugins.values()) {
      if (!plugin.renderTrigger) continue;
      const effectiveMount = this.resolveTriggerMount(plugin.toolId, config);
      if (effectiveMount !== mount) continue;
      if (plugin.isAvailable && !plugin.isAvailable(ctx)) continue;
      const order = config?.[plugin.toolId]?.order ?? plugin.defaultOrder ?? 100;
      matched.push({ plugin, order });
    }
    matched.sort((a, b) => a.order - b.order || a.plugin.toolId.localeCompare(b.plugin.toolId));
    return matched.map((m) => m.plugin);
  }

  resolveSurfacesForMount(
    surfaceMount: ToolMountPoint,
    ctx: ToolAvailabilityContext,
    config?: ToolPlacementConfig
  ): readonly WorkspaceToolPlugin<TOutput, TExtra>[] {
    const matched: { readonly plugin: WorkspaceToolPlugin<TOutput, TExtra>; readonly order: number }[] = [];
    for (const plugin of this.plugins.values()) {
      if (config?.[plugin.toolId]?.enabled === false) continue;
      if (plugin.surfaceMount !== surfaceMount) continue;
      if (plugin.isAvailable && !plugin.isAvailable(ctx)) continue;
      const order = config?.[plugin.toolId]?.order ?? plugin.defaultOrder ?? 100;
      matched.push({ plugin, order });
    }
    matched.sort((a, b) => a.order - b.order || a.plugin.toolId.localeCompare(b.plugin.toolId));
    return matched.map((m) => m.plugin);
  }
}

export class ToolActivationController<TOutput = unknown, TExtra = unknown> {
  private readonly registry: ToolMountRegistry<TOutput, TExtra>;
  private readonly activeByScope = new Map<string, Set<string>>();
  private readonly mountedByScope = new Map<string, Set<string>>();
  private readonly scopeVersions = new Map<string, number>();
  private readonly scopeListeners = new Map<string, Set<() => void>>();
  private globalVersion = 0;
  private readonly globalListeners = new Set<() => void>();

  constructor(registry: ToolMountRegistry<TOutput, TExtra>) {
    this.registry = registry;
  }

  /** Scoped subscription for React `useSyncExternalStore` (zero cross-node re-renders, M-2). */
  subscribeScope(scopeKey: string, listener: () => void): () => void {
    let set = this.scopeListeners.get(scopeKey);
    if (!set) {
      set = new Set();
      this.scopeListeners.set(scopeKey, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.scopeListeners.delete(scopeKey);
    };
  }

  getScopeVersion(scopeKey: string): number {
    return this.scopeVersions.get(scopeKey) ?? 0;
  }

  subscribeAll(listener: () => void): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  getGlobalVersion(): number {
    return this.globalVersion;
  }

  private emitScope(scopeKey: string): void {
    this.scopeVersions.set(scopeKey, (this.scopeVersions.get(scopeKey) ?? 0) + 1);
    this.globalVersion += 1;
    const set = this.scopeListeners.get(scopeKey);
    if (set) {
      for (const fn of set) fn();
    }
    for (const fn of this.globalListeners) fn();
  }

  isActive(scopeKey: string, toolId: string): boolean {
    const plugin = this.registry.get(toolId);
    if (!plugin) return false;
    if (plugin.activationMode === 'always') return true;
    return this.activeByScope.get(scopeKey)?.has(toolId) ?? false;
  }

  /** True if the surface should be mounted in DOM (eagerMount, currently active, or keepAlive & previously activated). */
  shouldMountSurface(scopeKey: string, toolId: string): boolean {
    const plugin = this.registry.get(toolId);
    if (!plugin) return false;
    if (plugin.eagerMount) return true;
    if (this.isActive(scopeKey, toolId)) return true;
    if (plugin.keepAlive && this.mountedByScope.get(scopeKey)?.has(toolId)) return true;
    return false;
  }

  activate(scopeKey: string, toolId: string): void {
    const plugin = this.registry.get(toolId);
    if (!plugin) return;
    const preemptedScopes: string[] = [];
    if (plugin.exclusiveGroup || plugin.crossScopeExclusiveGroup) {
      for (const [otherScope, activeSet] of this.activeByScope.entries()) {
        let changed = false;
        for (const otherId of Array.from(activeSet)) {
          if (otherScope === scopeKey && otherId === toolId) continue;
          const other = this.registry.get(otherId);
          const sameGroup = Boolean(
            plugin.exclusiveGroup && other?.exclusiveGroup === plugin.exclusiveGroup,
          );
          const crossScopeGroup = Boolean(
            otherScope !== scopeKey &&
              plugin.crossScopeExclusiveGroup &&
              other?.crossScopeExclusiveGroup === plugin.crossScopeExclusiveGroup,
          );
          if (sameGroup || crossScopeGroup) {
            activeSet.delete(otherId);
            changed = true;
          }
        }
        if (changed && otherScope !== scopeKey) {
          preemptedScopes.push(otherScope);
        }
      }
    }
    let active = this.activeByScope.get(scopeKey);
    if (!active) {
      active = new Set();
      this.activeByScope.set(scopeKey, active);
    }
    active.add(toolId);
    let mounted = this.mountedByScope.get(scopeKey);
    if (!mounted) {
      mounted = new Set();
      this.mountedByScope.set(scopeKey, mounted);
    }
    mounted.add(toolId);
    this.emitScope(scopeKey);
    for (const s of preemptedScopes) {
      this.emitScope(s);
    }
  }

  deactivate(scopeKey: string, toolId: string): void {
    const active = this.activeByScope.get(scopeKey);
    if (!active || !active.has(toolId)) return;
    active.delete(toolId);
    this.emitScope(scopeKey);
  }

  toggle(scopeKey: string, toolId: string): void {
    if (this.isActive(scopeKey, toolId)) {
      this.deactivate(scopeKey, toolId);
    } else {
      this.activate(scopeKey, toolId);
    }
  }

  resetAll(): void {
    const scopes = new Set([...this.activeByScope.keys(), ...this.mountedByScope.keys(), ...this.scopeListeners.keys()]);
    this.activeByScope.clear();
    this.mountedByScope.clear();
    for (const s of scopes) this.emitScope(s);
  }

  getActiveTools(scopeKey: string): readonly string[] {
    return Array.from(this.activeByScope.get(scopeKey) ?? []);
  }
}
