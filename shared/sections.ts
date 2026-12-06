import type { PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import {
  readSidebarState,
  readWorkspaceProjectIcon,
  readWorkspaceSnooze,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "./metadata";
import { isEffectivelySnoozed } from "./snooze";

export type SidebarSection = "pinned" | "active" | "snoozed" | "settled" | "hidden";

const SECTION_RANK: Record<SidebarSection, number> = {
  pinned: 0,
  active: 1,
  snoozed: 2,
  settled: 3,
  hidden: 4,
};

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

export function isWorkspaceVisible(
  snapshot: Pick<PluginWorkspaceSnapshot, "background" | "archivingAt">,
): boolean {
  return !snapshot.background && snapshot.archivingAt === null;
}

export function isSettledWorkspaceResumed(input: {
  readonly state: WorkspaceSidebarState;
  readonly indicator?: WorkspaceIndicator;
  readonly lastPromptAt?: string | null;
}): boolean {
  if (!input.state.settled || input.state.hidden) return false;
  if (
    input.indicator === "running" ||
    input.indicator === "needs_input" ||
    input.indicator === "failed"
  ) {
    return true;
  }
  const settledAtMs = parseIsoMs(input.state.settledAt);
  const lastPromptMs = parseIsoMs(input.lastPromptAt);
  return lastPromptMs > 0 && lastPromptMs > settledAtMs;
}

export function resolveWorkspaceSection(input: {
  readonly snapshot: Pick<PluginWorkspaceSnapshot, "pinnedAt" | "indicator"> & {
    readonly lastPromptAt?: string | null;
  };
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze | null;
  readonly nowMs: number;
  readonly wakeOnAgentAttention?: boolean;
}): SidebarSection {
  if (input.state.hidden) return "hidden";
  if (
    isEffectivelySnoozed(input.snooze, {
      nowMs: input.nowMs,
      indicator: input.snapshot.indicator,
      lastPromptAt: input.snapshot.lastPromptAt,
      wakeOnAgentAttention: input.wakeOnAgentAttention,
    })
  ) {
    return "snoozed";
  }
  if (
    input.state.settled &&
    !isSettledWorkspaceResumed({
      state: input.state,
      indicator: input.snapshot.indicator,
      lastPromptAt: input.snapshot.lastPromptAt,
    })
  ) {
    return "settled";
  }
  if (input.snapshot.pinnedAt !== null) return "pinned";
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

function compareFastStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareFallbackIdentity(a: PluginWorkspaceSnapshot, b: PluginWorkspaceSnapshot): number {
  const nameA = (a.title ?? a.name).toLowerCase();
  const nameB = (b.title ?? b.name).toLowerCase();
  const nameCmp = compareFastStrings(nameA, nameB);
  if (nameCmp !== 0) return nameCmp;
  return compareFastStrings(a.ref.key, b.ref.key);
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

export function compareActive(a: ClassifiedWorkspace, b: ClassifiedWorkspace): number {
  const keyCmp = compareOrderKeyAsc(a.state.activeOrderKey, b.state.activeOrderKey);
  if (keyCmp !== 0) return keyCmp;
  const aAnchor = Math.max(
    parseIsoMs(a.snapshot.createdAt),
    parseIsoMs(a.state.unsettledAt),
    parseIsoMs(a.state.woke?.at),
    a.state.settled ? parseIsoMs(a.snapshot.lastPromptAt) : 0,
    a.state.settled ? parseIsoMs(a.snapshot.statusEnteredAt) : 0,
  );
  const bAnchor = Math.max(
    parseIsoMs(b.snapshot.createdAt),
    parseIsoMs(b.state.unsettledAt),
    parseIsoMs(b.state.woke?.at),
    b.state.settled ? parseIsoMs(b.snapshot.lastPromptAt) : 0,
    b.state.settled ? parseIsoMs(b.snapshot.statusEnteredAt) : 0,
  );
  const anchorCmp = compareTimestampsDesc(
    aAnchor || parseIsoMs(a.snapshot.statusEnteredAt),
    bAnchor || parseIsoMs(b.snapshot.statusEnteredAt),
  );
  if (anchorCmp !== 0) return anchorCmp;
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
    readonly wakeOnAgentAttention?: boolean;
  },
): Record<SidebarSection, ClassifiedWorkspace[]> {
  const buckets: Record<SidebarSection, ClassifiedWorkspace[]> = {
    pinned: [],
    active: [],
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
      wakeOnAgentAttention: options.wakeOnAgentAttention,
    });
    buckets[section].push({ snapshot, state, snooze, section });
  }

  buckets.pinned.sort(comparePinned);
  buckets.active.sort(compareActive);
  buckets.snoozed.sort(compareSnoozed);
  buckets.settled.sort(compareSettled);
  buckets.hidden.sort(compareHidden);

  return buckets;
}

export type SidebarGroupKey =
  | SidebarSection
  | "timed_snooze"
  | "icon_carrier"
  | "title_error";

interface CachedClassification {
  readonly section: SidebarSection;
  readonly sectionRank: number;
  readonly groupKeys: SidebarGroupKey | readonly SidebarGroupKey[];
  readonly pinOrderKey: string | null;
  readonly activeOrderKey: string | null;
  readonly pinnedAtMs: number;
  readonly activeAnchorMs: number;
  readonly snoozedUntilMs: number;
  readonly snoozedAtMs: number;
  readonly settledAtMs: number;
  readonly hiddenTimeMs: number;
  readonly fallbackNameLower: string;
  readonly refKey: string;
}

function compareCachedIdentity(a: CachedClassification, b: CachedClassification): number {
  const nameCmp = compareFastStrings(a.fallbackNameLower, b.fallbackNameLower);
  if (nameCmp !== 0) return nameCmp;
  return compareFastStrings(a.refKey, b.refKey);
}

function compareCachedInSameSection(a: CachedClassification, b: CachedClassification): number {
  switch (a.section) {
    case "pinned": {
      const keyCmp = compareOrderKeyAsc(a.pinOrderKey, b.pinOrderKey);
      if (keyCmp !== 0) return keyCmp;
      const pinCmp = compareTimestampsDesc(a.pinnedAtMs, b.pinnedAtMs);
      if (pinCmp !== 0) return pinCmp;
      return compareCachedIdentity(a, b);
    }
    case "active": {
      const keyCmp = compareOrderKeyAsc(a.activeOrderKey, b.activeOrderKey);
      if (keyCmp !== 0) return keyCmp;
      const anchorCmp = compareTimestampsDesc(a.activeAnchorMs, b.activeAnchorMs);
      if (anchorCmp !== 0) return anchorCmp;
      return compareCachedIdentity(a, b);
    }
    case "snoozed": {
      if (a.snoozedUntilMs !== b.snoozedUntilMs) return a.snoozedUntilMs - b.snoozedUntilMs;
      const snoozedCmp = compareTimestampsDesc(a.snoozedAtMs, b.snoozedAtMs);
      if (snoozedCmp !== 0) return snoozedCmp;
      return compareCachedIdentity(a, b);
    }
    case "settled": {
      const cmp = compareTimestampsDesc(a.settledAtMs, b.settledAtMs);
      if (cmp !== 0) return cmp;
      return compareCachedIdentity(a, b);
    }
    case "hidden": {
      const cmp = compareTimestampsDesc(a.hiddenTimeMs, b.hiddenTimeMs);
      if (cmp !== 0) return cmp;
      return compareCachedIdentity(a, b);
    }
  }
}

/**
 * Builds a single-pass `useWorkspaces({ where, orderBy, groupBy })` query that classifies,
 * sorts, and tags auxiliary groups (`timed_snooze`, `icon_carrier`, `title_error`) synchronously
 * inside Paseo's collection projection in one pass, memoizing per-snapshot metadata & parsed
 * timestamps in a WeakMap so unchanged snapshots stay O(1).
 */
export function createSidebarWorkspaceQuery(options: {
  readonly nowMs: number;
  readonly wakeOnAgentAttention?: boolean;
}): {
  readonly where: (snapshot: PluginWorkspaceSnapshot) => boolean;
  readonly orderBy: (a: PluginWorkspaceSnapshot, b: PluginWorkspaceSnapshot) => number;
  readonly groupBy: (snapshot: PluginWorkspaceSnapshot) => SidebarGroupKey | readonly SidebarGroupKey[];
} {
  const cache = new WeakMap<PluginWorkspaceSnapshot, CachedClassification>();

  const getClassified = (snapshot: PluginWorkspaceSnapshot): CachedClassification => {
    const existing = cache.get(snapshot);
    if (existing) return existing;

    const state = readSidebarState(snapshot.metadata);
    const snooze = readWorkspaceSnooze(snapshot.metadata);
    const section = resolveWorkspaceSection({
      snapshot,
      state,
      snooze,
      nowMs: options.nowMs,
      wakeOnAgentAttention: options.wakeOnAgentAttention,
    });

    const createdAtMs = parseIsoMs(snapshot.createdAt);
    const statusEnteredAtMs = parseIsoMs(snapshot.statusEnteredAt);
    const lastPromptAtMs = parseIsoMs(snapshot.lastPromptAt);
    const activeAnchor = Math.max(
      createdAtMs,
      parseIsoMs(state.unsettledAt),
      parseIsoMs(state.woke?.at),
      state.settled ? lastPromptAtMs : 0,
      state.settled ? statusEnteredAtMs : 0,
    );
    const snoozedUntilMs = snooze?.snoozedUntil
      ? parseIsoMs(snooze.snoozedUntil)
      : Number.POSITIVE_INFINITY;

    const isFutureTimedSnooze =
      section === "snoozed" &&
      Number.isFinite(snoozedUntilMs) &&
      snoozedUntilMs > options.nowMs;
    const isIconCarrier = readWorkspaceProjectIcon(snapshot.metadata) !== null;
    const isTitleError = state.regenerateTitleError !== null;

    let groupKeys: SidebarGroupKey | readonly SidebarGroupKey[] = section;
    if (isFutureTimedSnooze || isIconCarrier || isTitleError) {
      const keys: SidebarGroupKey[] = [section];
      if (isFutureTimedSnooze) keys.push("timed_snooze");
      if (isIconCarrier) keys.push("icon_carrier");
      if (isTitleError) keys.push("title_error");
      groupKeys = keys;
    }

    const entry: CachedClassification = {
      section,
      sectionRank: SECTION_RANK[section],
      groupKeys,
      pinOrderKey: state.pinOrderKey,
      activeOrderKey: state.activeOrderKey,
      pinnedAtMs: parseIsoMs(snapshot.pinnedAt),
      activeAnchorMs: activeAnchor || statusEnteredAtMs,
      snoozedUntilMs,
      snoozedAtMs: parseIsoMs(snooze?.snoozedAt),
      settledAtMs: parseIsoMs(state.settledAt),
      hiddenTimeMs: Math.max(
        lastPromptAtMs,
        parseIsoMs(state.hiddenAt),
        createdAtMs,
      ),
      fallbackNameLower: (snapshot.title ?? snapshot.name).toLowerCase(),
      refKey: snapshot.ref.key,
    };
    cache.set(snapshot, entry);
    return entry;
  };

  return {
    where: isWorkspaceVisible,
    orderBy: (a, b) => {
      const ca = getClassified(a);
      const cb = getClassified(b);
      if (ca.sectionRank !== cb.sectionRank) return ca.sectionRank - cb.sectionRank;
      return compareCachedInSameSection(ca, cb);
    },
    groupBy: (snapshot) => getClassified(snapshot).groupKeys,
  };
}

/**
 * Query matching only effectively-snoozed workspaces with a future timer, ordered soonest first,
 * so the sidebar can subscribe to at most 1 workspace for its wake scheduler.
 */
export function createNextTimeSnoozeQuery(options: {
  readonly nowMs: number;
  readonly wakeOnAgentAttention?: boolean;
}): {
  readonly where: (snapshot: PluginWorkspaceSnapshot) => boolean;
  readonly orderBy: (a: PluginWorkspaceSnapshot, b: PluginWorkspaceSnapshot) => number;
} {
  const wakeMsCache = new WeakMap<PluginWorkspaceSnapshot, number>();

  const getFutureWakeMs = (snapshot: PluginWorkspaceSnapshot): number => {
    const cached = wakeMsCache.get(snapshot);
    if (cached !== undefined) return cached;

    let result = Number.POSITIVE_INFINITY;
    if (isWorkspaceVisible(snapshot)) {
      const state = readSidebarState(snapshot.metadata);
      if (!state.hidden) {
        const snooze = readWorkspaceSnooze(snapshot.metadata);
        if (
          snooze?.snoozedUntil &&
          isEffectivelySnoozed(snooze, {
            nowMs: options.nowMs,
            indicator: snapshot.indicator,
            lastPromptAt: snapshot.lastPromptAt,
            wakeOnAgentAttention: options.wakeOnAgentAttention,
          })
        ) {
          const untilMs = Date.parse(snooze.snoozedUntil);
          if (Number.isFinite(untilMs) && untilMs > options.nowMs) {
            result = untilMs;
          }
        }
      }
    }
    wakeMsCache.set(snapshot, result);
    return result;
  };

  return {
    where: (snapshot) => Number.isFinite(getFutureWakeMs(snapshot)),
    orderBy: (a, b) => getFutureWakeMs(a) - getFutureWakeMs(b),
  };
}

export function hasWorkspaceProjectIcon(snapshot: PluginWorkspaceSnapshot): boolean {
  return isWorkspaceVisible(snapshot) && readWorkspaceProjectIcon(snapshot.metadata) !== null;
}

export function hasRegenerateTitleError(snapshot: PluginWorkspaceSnapshot): boolean {
  return isWorkspaceVisible(snapshot) && readSidebarState(snapshot.metadata).regenerateTitleError !== null;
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
