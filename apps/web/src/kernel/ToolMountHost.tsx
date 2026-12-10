/**
 * Reusable React Extension-Point Host Components (`ToolMountHost` & `ToolSurfaceHost`)
 *
 * Hardened (M-1, M-2, C-5):
 * - Uses `useSyncExternalStore` scoped strictly to `context.scopeKey` (zero whole-page re-renders).
 * - Honors `keepAlive` & `keepSurfaceVisibleWhenInactive`: persistent surfaces (such as stem
 *   annotation Portals) stay unhidden when inactive while interactive surfaces hide cleanly.
 */
import { type ReactNode, useCallback, useSyncExternalStore } from 'react';
import type {
  ToolActivationController,
  ToolAvailabilityContext,
  ToolMountPoint,
  ToolMountRegistry,
  ToolPlacementConfig,
} from '@ownclass/web-sdk';

export interface ToolMountHostProps<TExtra = unknown> {
  readonly mount: ToolMountPoint;
  readonly registry: ToolMountRegistry<ReactNode, TExtra>;
  readonly controller: ToolActivationController<ReactNode, TExtra>;
  readonly context: ToolAvailabilityContext;
  readonly placement?: ToolPlacementConfig | undefined;
  readonly extra?: TExtra | undefined;
  readonly className?: string | undefined;
}

function useScopeVersion<TExtra>(controller: ToolActivationController<ReactNode, TExtra>, scopeKey: string): number {
  const subscribe = useCallback(
    (onStoreChange: () => void) => controller.subscribeScope(scopeKey, onStoreChange),
    [controller, scopeKey]
  );
  const getSnapshot = useCallback(() => controller.getScopeVersion(scopeKey), [controller, scopeKey]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function ToolMountHost<TExtra = unknown>({
  mount,
  registry,
  controller,
  context,
  placement,
  extra,
  className,
}: ToolMountHostProps<TExtra>) {
  useScopeVersion(controller, context.scopeKey);
  const plugins = registry.resolveTriggersForMount(mount, context, placement);
  if (plugins.length === 0) return null;

  const renderedTriggers = plugins
    .map((plugin) => {
      const isActive = controller.isActive(context.scopeKey, plugin.toolId);
      const triggerNode = plugin.renderTrigger?.({
        ...context,
        isActive,
        toggle: () => controller.toggle(context.scopeKey, plugin.toolId),
        activate: () => controller.activate(context.scopeKey, plugin.toolId),
        deactivate: () => controller.deactivate(context.scopeKey, plugin.toolId),
        ...(extra !== undefined ? { extra } : {}),
      });
      if (triggerNode === null || triggerNode === undefined) return null;
      return (
        <div key={plugin.toolId} data-tool-trigger={plugin.toolId}>
          {triggerNode}
        </div>
      );
    })
    .filter((entry) => entry !== null);

  if (renderedTriggers.length === 0) return null;

  return (
    <div className={className ?? 'flex items-center gap-1'} data-tool-mount={mount}>
      {renderedTriggers}
    </div>
  );
}

export function ToolSurfaceHost<TExtra = unknown>({
  mount,
  registry,
  controller,
  context,
  placement,
  extra,
  className,
}: ToolMountHostProps<TExtra>) {
  useScopeVersion(controller, context.scopeKey);
  const plugins = registry.resolveSurfacesForMount(mount, context, placement);
  const mountedPlugins = plugins.filter((p) => controller.shouldMountSurface(context.scopeKey, p.toolId));
  if (mountedPlugins.length === 0) return null;

  const entries = mountedPlugins
    .map((plugin) => {
      const isActive = controller.isActive(context.scopeKey, plugin.toolId);
      const shouldHide = !isActive && plugin.keepSurfaceVisibleWhenInactive !== true;
      const surface = plugin.renderSurface({
        ...context,
        mount,
        isActive,
        toggle: () => controller.toggle(context.scopeKey, plugin.toolId),
        activate: () => controller.activate(context.scopeKey, plugin.toolId),
        deactivate: () => controller.deactivate(context.scopeKey, plugin.toolId),
        ...(extra !== undefined ? { extra } : {}),
      });
      if (surface === null) return null;
      return (
        <div key={plugin.toolId} data-tool-surface={plugin.toolId} hidden={shouldHide}>
          {surface}
        </div>
      );
    })
    .filter((node) => node !== null);

  if (entries.length === 0) return null;

  return (
    <div className={className} data-tool-surface-mount={mount}>
      {entries}
    </div>
  );
}
