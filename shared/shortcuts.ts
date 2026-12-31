import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import type { SidebarDraft } from "./drafts";
import type { WorkspaceSidebarState, WorkspaceSnooze } from "./metadata";
import { isSettledWorkspaceResumed } from "./sections";
import type { SidebarLayoutValues } from "./settings";
import { isEffectivelySnoozed } from "./snooze";

type WorkspaceRef = PluginWorkspaceSnapshot["ref"];
type CollapsedShelves = SidebarLayoutValues["collapsedShelves"];

export const SIDEBAR_SCOPE_NAME = "sidebar";

export const SIDEBAR_JUMP_ACTION_IDS = [
  "sidebar.jump.1",
  "sidebar.jump.2",
  "sidebar.jump.3",
  "sidebar.jump.4",
  "sidebar.jump.5",
  "sidebar.jump.6",
  "sidebar.jump.7",
  "sidebar.jump.8",
  "sidebar.jump.9",
] as const;

export type SidebarJumpActionId = (typeof SIDEBAR_JUMP_ACTION_IDS)[number];

export const SIDEBAR_ACTION_IDS = {
  toggleSidebarView: "toggle-sidebar-view",
  previousWorkspace: "sidebar.previous",
  nextWorkspace: "sidebar.next",
  undoLastAction: "sidebar.undo",
  toggleSettle: "toggle-settle",
  togglePin: "toggle-pin",
  toggleHide: "toggle-hide",
  toggleAction: "toggle-action",
  snoozeGitHub: "snooze-github",
  wakeWorkspace: "wake-workspace",
  toggleBabysit: "toggle-babysit",
  regenerateTitle: "regenerate-title",
} as const;

export const DEFAULT_UNDO_WINDOW_MS = 10_000;
const MAX_UNDO_ENTRIES = 10;

export interface SidebarShortcutBuckets {
  readonly pinned: readonly WorkspaceRef[];
  readonly active: readonly WorkspaceRef[];
  readonly action: readonly WorkspaceRef[];
  readonly review: readonly WorkspaceRef[];
  readonly running: readonly WorkspaceRef[];
  readonly snoozed: readonly WorkspaceRef[];
  readonly settled: readonly WorkspaceRef[];
  readonly hidden: readonly WorkspaceRef[];
}

export interface BuildVisibleShortcutTargetsInput {
  readonly buckets: SidebarShortcutBuckets;
  readonly visiblePrimaryBatch?: readonly WorkspaceRef[];
  readonly visibleSettled: readonly WorkspaceRef[];
  readonly triageShelves: boolean;
  readonly collapsedShelves: CollapsedShelves;
  readonly activeKey: string | null;
}

function activeRefIn(
  refs: readonly WorkspaceRef[],
  activeKey: string | null,
): WorkspaceRef | null {
  if (!activeKey) return null;
  return refs.find((ref) => ref.key === activeKey) ?? null;
}

function appendUnique(out: WorkspaceRef[], seen: Set<string>, refs: readonly WorkspaceRef[]): void {
  for (const ref of refs) {
    if (seen.has(ref.key)) continue;
    seen.add(ref.key);
    out.push(ref);
  }
}

function appendShelf(
  out: WorkspaceRef[],
  seen: Set<string>,
  refs: readonly WorkspaceRef[],
  collapsed: boolean,
  activeKey: string | null,
): void {
  if (!collapsed) {
    appendUnique(out, seen, refs);
    return;
  }
  const active = activeRefIn(refs, activeKey);
  if (active) {
    appendUnique(out, seen, [active]);
  }
}

/**
 * Returns workspaces in the exact top-to-bottom visual order rendered by Better Sidebar,
 * including an active row kept visible inside an otherwise collapsed shelf.
 */
export function buildVisibleShortcutTargets(
  input: BuildVisibleShortcutTargetsInput,
): WorkspaceRef[] {
  const {
    buckets,
    visiblePrimaryBatch,
    visibleSettled,
    triageShelves,
    collapsedShelves,
    activeKey,
  } = input;
  const out: WorkspaceRef[] = [];
  const seen = new Set<string>();

  appendUnique(out, seen, buckets.pinned);

  if (triageShelves) {
    appendShelf(out, seen, buckets.action, collapsedShelves.action, activeKey);
    appendShelf(
      out,
      seen,
      collapsedShelves.review ? buckets.review : (visiblePrimaryBatch ?? buckets.review),
      collapsedShelves.review,
      activeKey,
    );
    appendShelf(out, seen, buckets.running, collapsedShelves.running, activeKey);
  } else {
    appendUnique(out, seen, visiblePrimaryBatch ?? buckets.active);
  }

  appendShelf(out, seen, buckets.snoozed, collapsedShelves.snoozed, activeKey);
  appendShelf(
    out,
    seen,
    collapsedShelves.settled ? buckets.settled : visibleSettled,
    collapsedShelves.settled,
    activeKey,
  );
  appendShelf(out, seen, buckets.hidden, collapsedShelves.hidden, activeKey);

  return out;
}

/**
 * Returns primary-shelf workspaces (Pinned + Active, or Pinned + Action/Review/Running)
 * in visual order, used to advance selection after settling or hiding the open workspace.
 */
export function buildPrimaryShelfTargets(input: {
  readonly buckets: Pick<
    SidebarShortcutBuckets,
    "pinned" | "active" | "action" | "review" | "running"
  >;
  readonly triageShelves: boolean;
  readonly collapsedShelves: CollapsedShelves;
  readonly activeKey: string | null;
}): WorkspaceRef[] {
  const { buckets, triageShelves, collapsedShelves, activeKey } = input;
  const out: WorkspaceRef[] = [];
  const seen = new Set<string>();

  appendUnique(out, seen, buckets.pinned);
  if (triageShelves) {
    appendShelf(out, seen, buckets.action, collapsedShelves.action, activeKey);
    appendShelf(out, seen, buckets.review, collapsedShelves.review, activeKey);
    appendShelf(out, seen, buckets.running, collapsedShelves.running, activeKey);
  } else {
    appendUnique(out, seen, buckets.active);
  }

  return out;
}

export function resolveAdjacentWorkspace<T extends { readonly key: string }>(
  targets: readonly T[],
  activeKey: string | null,
  direction: -1 | 1,
): T | null {
  if (targets.length === 0) return null;
  const currentIndex = activeKey ? targets.findIndex((ref) => ref.key === activeKey) : -1;
  if (currentIndex === -1) {
    return direction === 1 ? targets[0]! : targets[targets.length - 1]!;
  }
  if (targets.length === 1) return null;
  const nextIndex = (currentIndex + direction + targets.length) % targets.length;
  return targets[nextIndex] ?? null;
}

export function resolveWorkspaceByIndex<T>(
  targets: readonly T[],
  oneBasedIndex: number,
): T | null {
  if (!Number.isInteger(oneBasedIndex) || oneBasedIndex < 1) return null;
  return targets[oneBasedIndex - 1] ?? null;
}

/**
 * Picks the next workspace to open when `leavingKey` is removed from the primary shelves
 * (e.g. settled or hidden). Prefers the row immediately below, falling back to the row above.
 */
export function resolveNextWorkspaceAfterLeavingPrimary(
  primaryTargets: readonly WorkspaceRef[],
  leavingKey: string,
): WorkspaceRef | null {
  const index = primaryTargets.findIndex((ref) => ref.key === leavingKey);
  if (index === -1) return null;
  for (let i = index + 1; i < primaryTargets.length; i += 1) {
    if (primaryTargets[i]!.key !== leavingKey) return primaryTargets[i]!;
  }
  for (let i = index - 1; i >= 0; i -= 1) {
    if (primaryTargets[i]!.key !== leavingKey) return primaryTargets[i]!;
  }
  return null;
}

export type ToggleSettleDecision = "wake" | "unsettle" | "settle";

/**
 * Decides what the Settle / Un-settle shortcut should do:
 * - If the workspace is currently snoozed, wake (un-snooze) it.
 * - Else if it is settled (and not resumed by new activity), un-settle it.
 * - Otherwise, settle it.
 */
export function resolveToggleSettleDecision(input: {
  readonly snapshot: Pick<PluginWorkspaceSnapshot, "indicator"> & {
    readonly lastPromptAt?: string | null;
  };
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze | null;
  readonly nowMs: number;
  readonly wakeOnAgentAttention?: boolean;
}): ToggleSettleDecision {
  if (
    isEffectivelySnoozed(input.snooze, {
      nowMs: input.nowMs,
      indicator: input.snapshot.indicator,
      lastPromptAt: input.snapshot.lastPromptAt,
      wakeOnAgentAttention: input.wakeOnAgentAttention,
    })
  ) {
    return "wake";
  }
  if (
    input.state.settled &&
    !input.state.hidden &&
    !isSettledWorkspaceResumed({
      state: input.state,
      indicator: input.snapshot.indicator,
      lastPromptAt: input.snapshot.lastPromptAt,
    })
  ) {
    return "unsettle";
  }
  return "settle";
}

export interface WorkspaceSidebarUndoEntry {
  readonly kind?: "workspace";
  readonly ref: WorkspaceRef;
  readonly title: string;
  readonly actionLabel: string;
  readonly previousPinned: boolean;
  readonly previousState: WorkspaceSidebarState;
  readonly previousSnooze: WorkspaceSnooze | null;
  readonly previousBabysit: unknown;
  readonly navigateBackOnUndo: boolean;
  readonly recordedAtMs: number;
}

export interface DraftDiscardUndoEntry {
  readonly kind: "draft-discard";
  readonly draft: SidebarDraft;
  readonly actionLabel: string;
  readonly recordedAtMs: number;
}

export type SidebarUndoEntry = WorkspaceSidebarUndoEntry | DraftDiscardUndoEntry;

export class SidebarUndoStack {
  private entries: SidebarUndoEntry[] = [];
  private readonly windowMs: number;
  private readonly maxEntries: number;

  constructor(options?: { readonly windowMs?: number; readonly maxEntries?: number }) {
    this.windowMs = options?.windowMs ?? DEFAULT_UNDO_WINDOW_MS;
    this.maxEntries = options?.maxEntries ?? MAX_UNDO_ENTRIES;
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    if (this.entries.length === 0) return;
    this.entries = this.entries.filter((entry) => entry.recordedAtMs > cutoff);
  }

  push(entry: SidebarUndoEntry, nowMs = entry.recordedAtMs): void {
    this.prune(nowMs);
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(-this.maxEntries);
    }
  }

  pop(nowMs = Date.now()): SidebarUndoEntry | null {
    this.prune(nowMs);
    return this.entries.pop() ?? null;
  }

  peek(nowMs = Date.now()): SidebarUndoEntry | null {
    this.prune(nowMs);
    return this.entries.length > 0 ? this.entries[this.entries.length - 1]! : null;
  }

  clear(): void {
    this.entries = [];
  }
}
