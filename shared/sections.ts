import type { PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import {
  readSidebarState,
  readWorkspaceSnooze,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "./metadata";
import { isEffectivelySnoozed } from "./snooze";

export type SidebarSection = "pinned" | "active" | "working" | "snoozed" | "settled" | "hidden";

/**
 * Background work and already-read ready rows recede visually so rows needing
 * a human (unread completions, input requests, failures, freshly woken, or selected)
 * stand out.
 */
export function shouldRecedeWorkspace(input: {
  readonly indicator: WorkspaceIndicator;
  readonly isWoke: boolean;
  readonly isSelected: boolean;
}): boolean {
  if (input.isSelected || input.indicator === "needs_input" || input.indicator === "failed") {
    return false;
  }
  if (input.indicator === "running") {
    return true;
  }
  if (input.indicator === "attention") {
    return false;
  }
  return !input.isWoke;
}

/**
 * Compact elapsed duration shown next to "Working" (e.g. "42s", "3m", "1h 5m").
 */
export function formatWorkingDuration(elapsedMs: number): string {
  const seconds = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export interface ClassifiedWorkspace {
  readonly snapshot: PluginWorkspaceSnapshot;
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze | null;
  readonly section: SidebarSection;
}

export function isWorkspaceVisible(snapshot: Pick<PluginWorkspaceSnapshot, "background" | "archivingAt">): boolean {
  return !snapshot.background && snapshot.archivingAt === null;
}

export function resolveWorkspaceSection(input: {
  readonly snapshot: Pick<PluginWorkspaceSnapshot, "pinnedAt" | "indicator"> & {
    readonly ref?: { readonly key: string };
  };
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze | null;
  readonly nowMs: number;
  readonly showWorkingShelf: boolean;
  readonly wakeOnAgentAttention?: boolean;
  readonly heldWorkingKeys?: ReadonlySet<string>;
}): SidebarSection {
  if (input.state.hidden) return "hidden";
  if (
    isEffectivelySnoozed(input.snooze, {
      nowMs: input.nowMs,
      indicator: input.snapshot.indicator,
      wakeOnAgentAttention: input.wakeOnAgentAttention,
    })
  ) {
    return "snoozed";
  }
  if (input.state.settled) return "settled";
  if (input.snapshot.pinnedAt !== null) return "pinned";
  const isRunningOrHeld =
    input.snapshot.indicator === "running" ||
    (input.snapshot.ref !== undefined && input.heldWorkingKeys?.has(input.snapshot.ref.key) === true);
  if (input.showWorkingShelf && isRunningOrHeld) return "working";
  return "active";
}

function parseIsoMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function compareOrderKeyAsc(a: string | null, b: string | null): number {
  if (a !== null && b !== null) {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }
  // Keyless items (newly created/unarranged) appear above manually arranged ones.
  if (a === null && b !== null) return -1;
  if (a !== null && b === null) return 1;
  return 0;
}

function compareTimestampsDesc(aMs: number, bMs: number): number {
  if (aMs !== bMs) return bMs - aMs;
  return 0;
}

function compareFallbackIdentity(a: PluginWorkspaceSnapshot, b: PluginWorkspaceSnapshot): number {
  const nameA = a.title ?? a.name;
  const nameB = b.title ?? b.name;
  const nameCmp = nameA.localeCompare(nameB);
  if (nameCmp !== 0) return nameCmp;
  return a.ref.key.localeCompare(b.ref.key);
}

export function comparePinned(a: ClassifiedWorkspace, b: ClassifiedWorkspace): number {
  const keyCmp = compareOrderKeyAsc(a.state.pinOrderKey, b.state.pinOrderKey);
  if (keyCmp !== 0) return keyCmp;
  const pinCmp = compareTimestampsDesc(
    parseIsoMs(a.snapshot.pinnedAt),
    parseIsoMs(b.snapshot.pinnedAt),
  );
  if (pinCmp !== 0) return pinCmp;
  return compareFallbackIdentity(a.snapshot, b.snapshot);
}

export function compareActive(
  a: ClassifiedWorkspace,
  b: ClassifiedWorkspace,
  options: { readonly timeOrdered: boolean },
): number {
  if (options.timeOrdered) {
    const aReturned = Math.max(
      parseIsoMs(a.state.woke?.at),
      parseIsoMs(a.snapshot.statusEnteredAt),
      parseIsoMs(a.snapshot.lastPromptAt),
      parseIsoMs(a.snapshot.createdAt),
    );
    const bReturned = Math.max(
      parseIsoMs(b.state.woke?.at),
      parseIsoMs(b.snapshot.statusEnteredAt),
      parseIsoMs(b.snapshot.lastPromptAt),
      parseIsoMs(b.snapshot.createdAt),
    );
    const cmp = compareTimestampsDesc(aReturned, bReturned);
    if (cmp !== 0) return cmp;
    return compareFallbackIdentity(a.snapshot, b.snapshot);
  }

  const keyCmp = compareOrderKeyAsc(a.state.activeOrderKey, b.state.activeOrderKey);
  if (keyCmp !== 0) return keyCmp;
  const aAnchor = Math.max(
    parseIsoMs(a.snapshot.createdAt),
    parseIsoMs(a.state.unsettledAt),
    parseIsoMs(a.state.woke?.at),
  );
  const bAnchor = Math.max(
    parseIsoMs(b.snapshot.createdAt),
    parseIsoMs(b.state.unsettledAt),
    parseIsoMs(b.state.woke?.at),
  );
  const anchorCmp = compareTimestampsDesc(
    aAnchor || parseIsoMs(a.snapshot.statusEnteredAt),
    bAnchor || parseIsoMs(b.snapshot.statusEnteredAt),
  );
  if (anchorCmp !== 0) return anchorCmp;
  return compareFallbackIdentity(a.snapshot, b.snapshot);
}

export function compareWorking(a: ClassifiedWorkspace, b: ClassifiedWorkspace): number {
  const aTime = Math.max(
    parseIsoMs(a.snapshot.lastPromptAt),
    parseIsoMs(a.snapshot.statusEnteredAt),
    parseIsoMs(a.snapshot.createdAt),
  );
  const bTime = Math.max(
    parseIsoMs(b.snapshot.lastPromptAt),
    parseIsoMs(b.snapshot.statusEnteredAt),
    parseIsoMs(b.snapshot.createdAt),
  );
  const cmp = compareTimestampsDesc(aTime, bTime);
  if (cmp !== 0) return cmp;
  return compareFallbackIdentity(a.snapshot, b.snapshot);
}

export function compareSnoozed(a: ClassifiedWorkspace, b: ClassifiedWorkspace): number {
  const aUntil = a.snooze?.snoozedUntil ? parseIsoMs(a.snooze.snoozedUntil) : Number.POSITIVE_INFINITY;
  const bUntil = b.snooze?.snoozedUntil ? parseIsoMs(b.snooze.snoozedUntil) : Number.POSITIVE_INFINITY;
  if (aUntil !== bUntil) return aUntil - bUntil;
  const snoozedCmp = compareTimestampsDesc(
    parseIsoMs(a.snooze?.snoozedAt),
    parseIsoMs(b.snooze?.snoozedAt),
  );
  if (snoozedCmp !== 0) return snoozedCmp;
  return compareFallbackIdentity(a.snapshot, b.snapshot);
}

export function compareSettled(a: ClassifiedWorkspace, b: ClassifiedWorkspace): number {
  const cmp = compareTimestampsDesc(parseIsoMs(a.state.settledAt), parseIsoMs(b.state.settledAt));
  if (cmp !== 0) return cmp;
  return compareFallbackIdentity(a.snapshot, b.snapshot);
}

export function compareHidden(a: ClassifiedWorkspace, b: ClassifiedWorkspace): number {
  const aTime = Math.max(
    parseIsoMs(a.snapshot.lastPromptAt),
    parseIsoMs(a.state.hiddenAt),
    parseIsoMs(a.snapshot.createdAt),
  );
  const bTime = Math.max(
    parseIsoMs(b.snapshot.lastPromptAt),
    parseIsoMs(b.state.hiddenAt),
    parseIsoMs(b.snapshot.createdAt),
  );
  const cmp = compareTimestampsDesc(aTime, bTime);
  if (cmp !== 0) return cmp;
  return compareFallbackIdentity(a.snapshot, b.snapshot);
}

export function classifyWorkspaces(
  snapshots: ReadonlyArray<PluginWorkspaceSnapshot>,
  options: {
    readonly nowMs: number;
    readonly showWorkingShelf: boolean;
    readonly wakeOnAgentAttention?: boolean;
    readonly heldWorkingKeys?: ReadonlySet<string>;
  },
): Record<SidebarSection, ClassifiedWorkspace[]> {
  const buckets: Record<SidebarSection, ClassifiedWorkspace[]> = {
    pinned: [],
    active: [],
    working: [],
    snoozed: [],
    settled: [],
    hidden: [],
  };

  for (const snapshot of snapshots) {
    if (!isWorkspaceVisible(snapshot)) continue;
    const state = readSidebarState(snapshot.metadata);
    const snooze = readWorkspaceSnooze(snapshot.metadata);
    const section = resolveWorkspaceSection({
      snapshot,
      state,
      snooze,
      nowMs: options.nowMs,
      showWorkingShelf: options.showWorkingShelf,
      wakeOnAgentAttention: options.wakeOnAgentAttention,
      heldWorkingKeys: options.heldWorkingKeys,
    });
    buckets[section].push({ snapshot, state, snooze, section });
  }

  buckets.pinned.sort(comparePinned);
  buckets.active.sort((a, b) => compareActive(a, b, { timeOrdered: options.showWorkingShelf }));
  buckets.working.sort(compareWorking);
  buckets.snoozed.sort(compareSnoozed);
  buckets.settled.sort(compareSettled);
  buckets.hidden.sort(compareHidden);

  return buckets;
}

/**
 * Produce clean zero-padded lexicographical order keys for every row in a section
 * when moving one row up or down. Only returns rows whose key actually changed.
 */
export function computeReorderAssignments(
  orderedItems: ReadonlyArray<{ readonly key: string; readonly currentOrderKey: string | null }>,
  fromIndex: number,
  toIndex: number,
): Array<{ readonly key: string; readonly orderKey: string }> {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= orderedItems.length ||
    toIndex >= orderedItems.length
  ) {
    return [];
  }
  const reordered = orderedItems.slice();
  const [moved] = reordered.splice(fromIndex, 1);
  if (!moved) return [];
  reordered.splice(toIndex, 0, moved);

  const assignments: Array<{ readonly key: string; readonly orderKey: string }> = [];
  for (let i = 0; i < reordered.length; i += 1) {
    const item = reordered[i]!;
    const orderKey = String((i + 1) * 1000).padStart(8, "0");
    if (item.currentOrderKey !== orderKey) {
      assignments.push({ key: item.key, orderKey });
    }
  }
  return assignments;
}
