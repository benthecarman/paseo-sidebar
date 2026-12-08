import { useCallback, useSyncExternalStore } from "react";
import { projectIconsEqual, type ProjectIconPayload } from "../shared/metadata";

const iconsByRefKey = new Map<
  string,
  { readonly projectKey: string; readonly icon: ProjectIconPayload }
>();
const iconsByProjectKey = new Map<string, ProjectIconPayload>();
const listenersByProjectKey = new Map<string, Set<() => void>>();

function notifyProjectKey(projectKey: string): void {
  const listeners = listenersByProjectKey.get(projectKey);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function recomputeProjectKey(projectKey: string): void {
  let nextIcon: ProjectIconPayload | null = null;
  for (const entry of iconsByRefKey.values()) {
    if (entry.projectKey === projectKey) {
      nextIcon = entry.icon;
      break;
    }
  }
  const prevIcon = iconsByProjectKey.get(projectKey) ?? null;
  if (projectIconsEqual(prevIcon, nextIcon)) return;
  if (nextIcon) {
    iconsByProjectKey.set(projectKey, nextIcon);
  } else {
    iconsByProjectKey.delete(projectKey);
  }
  notifyProjectKey(projectKey);
}

/**
 * Updates the icon carried by a single workspace ref, notifying ONLY rows
 * belonging to the affected project(s) without re-rendering the sidebar container.
 */
export function reportWorkspaceProjectIcon(
  refKey: string,
  projectKey: string | null,
  icon: ProjectIconPayload | null,
): void {
  const existing = iconsByRefKey.get(refKey);
  if (!projectKey || !icon) {
    if (!existing) return;
    iconsByRefKey.delete(refKey);
    recomputeProjectKey(existing.projectKey);
    return;
  }

  if (existing && existing.projectKey === projectKey && projectIconsEqual(existing.icon, icon)) {
    return;
  }

  const previousProjectKey = existing?.projectKey ?? null;
  iconsByRefKey.set(refKey, { projectKey, icon });

  if (previousProjectKey && previousProjectKey !== projectKey) {
    recomputeProjectKey(previousProjectKey);
  }

  const prevIcon = iconsByProjectKey.get(projectKey) ?? null;
  if (!projectIconsEqual(prevIcon, icon)) {
    iconsByProjectKey.set(projectKey, icon);
    notifyProjectKey(projectKey);
  }
}

const noopUnsubscribe = () => {};

/**
 * Per-project icon subscription: a WorkspaceRow only re-renders if its own
 * project's icon arrives or changes.
 */
export function useProjectIcon(projectKey: string | null): ProjectIconPayload | null {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!projectKey) return noopUnsubscribe;
      let listeners = listenersByProjectKey.get(projectKey);
      if (!listeners) {
        listeners = new Set();
        listenersByProjectKey.set(projectKey, listeners);
      }
      listeners.add(listener);
      return () => {
        const active = listenersByProjectKey.get(projectKey);
        if (!active) return;
        active.delete(listener);
        if (active.size === 0) listenersByProjectKey.delete(projectKey);
      };
    },
    [projectKey],
  );

  const getSnapshot = useCallback(
    () => (projectKey ? (iconsByProjectKey.get(projectKey) ?? null) : null),
    [projectKey],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const svgPropCache = new WeakMap<Extract<ProjectIconPayload, { kind: "svg" }>, { readonly svg: string }>();
const imageSourceCache = new WeakMap<
  Extract<ProjectIconPayload, { kind: "image" }>,
  { readonly uri: string }
>();

/** Stable `{ svg }` prop object per icon payload so hover/selection re-renders avoid SVG churn. */
export function getCachedSvgIconProp(
  icon: Extract<ProjectIconPayload, { kind: "svg" }>,
): { readonly svg: string } {
  let cached = svgPropCache.get(icon);
  if (!cached) {
    cached = { svg: icon.svg };
    svgPropCache.set(icon, cached);
  }
  return cached;
}

/** Stable `{ uri }` source object per icon payload so React Native <Image> does not flicker on re-renders. */
export function getCachedImageSource(
  icon: Extract<ProjectIconPayload, { kind: "image" }>,
): { readonly uri: string } {
  let cached = imageSourceCache.get(icon);
  if (!cached) {
    cached = { uri: icon.dataUri };
    imageSourceCache.set(icon, cached);
  }
  return cached;
}
