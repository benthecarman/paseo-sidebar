import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import type { PluginClientContext, WorkspaceRef } from "@getpaseo/plugin/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("../client/settings-screen", () => ({
  INBOX_SIDEBAR_VIEW_ID: "inbox",
  createInboxSidebarSettingsScreen: () => () => null,
}));
vi.mock("../client/sidebar-view", () => ({
  InboxSidebarView: () => null,
}));
vi.mock("../client/draft-store", () => ({
  NewWorkspaceComposerObserver: () => null,
  NewWorkspaceSetupObserver: () => null,
}));
vi.mock("react-native", () => ({
  Platform: { OS: "web" },
}));

import contribute from "../index.client";
import { nextShortcutBadgesVisible } from "../client/web";
import { restoreWorkspaceSidebarSnapshot } from "../client/workspace-actions";
import {
  BABYSIT_META_KEY,
  DEFAULT_SIDEBAR_STATE,
  SNOOZE_META_KEY,
  STATE_META_KEY,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import { isActionWorkspaceResumed, isSettledWorkspaceResumed } from "../shared/sections";
import type { SidebarLayoutValues } from "../shared/settings";

type CollapsedShelves = SidebarLayoutValues["collapsedShelves"];
import {
  buildPrimaryShelfTargets,
  buildVisibleShortcutTargets,
  resolveAdjacentWorkspace,
  resolveNextWorkspaceAfterLeavingPrimary,
  resolveToggleSettleDecision,
  resolveWorkspaceByIndex,
  SIDEBAR_ACTION_IDS,
  SIDEBAR_JUMP_ACTION_IDS,
  SIDEBAR_SCOPE_NAME,
  SidebarUndoStack,
} from "../shared/shortcuts";

function makeRef(id: string, hostId = "local"): WorkspaceRef {
  return { kind: "workspace", hostId, id, key: `${hostId}:${id}` };
}

const ALL_COLLAPSED: CollapsedShelves = {
  action: true,
  review: true,
  running: true,
  snoozed: true,
  settled: true,
  hidden: true,
};

const ALL_EXPANDED: CollapsedShelves = {
  action: false,
  review: false,
  running: false,
  snoozed: false,
  settled: false,
  hidden: false,
};

describe("sidebar shortcut navigation helpers", () => {
  const p1 = makeRef("p1");
  const a1 = makeRef("a1");
  const a2 = makeRef("a2");
  const act1 = makeRef("act1");
  const rev1 = makeRef("rev1");
  const run1 = makeRef("run1");
  const snz1 = makeRef("snz1");
  const snz2 = makeRef("snz2");
  const set1 = makeRef("set1");
  const set2 = makeRef("set2");
  const hid1 = makeRef("hid1");

  const buckets = {
    pinned: [p1],
    active: [a1, a2],
    action: [act1],
    review: [rev1],
    running: [run1],
    snoozed: [snz1, snz2],
    settled: [set1, set2],
    hidden: [hid1],
  };

  it("builds visible targets in default inbox shelf order and includes active item in collapsed shelf", () => {
    const collapsedTargets = buildVisibleShortcutTargets({
      buckets,
      visibleSettled: [set1],
      triageShelves: false,
      collapsedShelves: { ...ALL_COLLAPSED },
      activeKey: snz2.key,
    });
    expect(collapsedTargets.map((r) => r.id)).toEqual(["p1", "a1", "a2", "snz2"]);

    const expandedTargets = buildVisibleShortcutTargets({
      buckets,
      visibleSettled: [set1],
      triageShelves: false,
      collapsedShelves: ALL_EXPANDED,
      activeKey: a1.key,
    });
    expect(expandedTargets.map((r) => r.id)).toEqual([
      "p1",
      "a1",
      "a2",
      "snz1",
      "snz2",
      "set1",
      "hid1",
    ]);
  });

  it("builds visible targets in triage shelf order respecting collapsed shelves", () => {
    const targets = buildVisibleShortcutTargets({
      buckets,
      visibleSettled: [set1, set2],
      triageShelves: true,
      collapsedShelves: {
        action: false,
        review: true,
        running: false,
        snoozed: true,
        settled: true,
        hidden: true,
      },
      activeKey: rev1.key,
    });
    expect(targets.map((r) => r.id)).toEqual(["p1", "act1", "rev1", "run1"]);
  });

  it("steps adjacent workspaces in sidebar order and wraps around at the ends", () => {
    const list = [p1, a1, a2];
    expect(resolveAdjacentWorkspace(list, p1.key, 1)?.id).toBe("a1");
    expect(resolveAdjacentWorkspace(list, a1.key, 1)?.id).toBe("a2");
    expect(resolveAdjacentWorkspace(list, a2.key, 1)?.id).toBe("p1");
    expect(resolveAdjacentWorkspace(list, a2.key, -1)?.id).toBe("a1");
    expect(resolveAdjacentWorkspace(list, p1.key, -1)?.id).toBe("a2");
    expect(resolveAdjacentWorkspace(list, null, 1)?.id).toBe("p1");
    expect(resolveAdjacentWorkspace(list, null, -1)?.id).toBe("a2");
    expect(resolveAdjacentWorkspace([p1], p1.key, 1)).toBeNull();
    expect(resolveAdjacentWorkspace([], null, 1)).toBeNull();
  });

  it("matches rendered primary batch when active rows are progressively mounted", () => {
    const targets = buildVisibleShortcutTargets({
      buckets,
      visiblePrimaryBatch: [a1],
      visibleSettled: [set1],
      triageShelves: false,
      collapsedShelves: ALL_COLLAPSED,
      activeKey: a1.key,
    });
    expect(targets.map((r) => r.id)).toEqual(["p1", "a1"]);
  });

  it("jumps to 1-indexed workspace targets", () => {
    const list = [p1, a1, a2];
    expect(resolveWorkspaceByIndex(list, 1)?.id).toBe("p1");
    expect(resolveWorkspaceByIndex(list, 3)?.id).toBe("a2");
    expect(resolveWorkspaceByIndex(list, 4)).toBeNull();
    expect(resolveWorkspaceByIndex(list, 0)).toBeNull();
  });

  it("advances to next primary workspace when settling/hiding the open workspace", () => {
    const primary = buildPrimaryShelfTargets({
      buckets,
      triageShelves: false,
      collapsedShelves: ALL_COLLAPSED,
      activeKey: a1.key,
    });
    expect(primary.map((r) => r.id)).toEqual(["p1", "a1", "a2"]);
    expect(resolveNextWorkspaceAfterLeavingPrimary(primary, p1.key)?.id).toBe("a1");
    expect(resolveNextWorkspaceAfterLeavingPrimary(primary, a1.key)?.id).toBe("a2");
    expect(resolveNextWorkspaceAfterLeavingPrimary(primary, a2.key)?.id).toBe("a1");
    expect(resolveNextWorkspaceAfterLeavingPrimary([a1], a1.key)).toBeNull();
    expect(resolveNextWorkspaceAfterLeavingPrimary(primary, snz1.key)).toBeNull();
  });
});

describe("resolveToggleSettleDecision", () => {
  const nowMs = Date.parse("2026-12-31T12:00:00.000Z");

  it("wakes an effectively snoozed workspace instead of settling it", () => {
    const snooze: WorkspaceSnooze = {
      mode: "time",
      snoozedAt: "2026-12-31T10:00:00.000Z",
      snoozedUntil: "2026-12-31T18:00:00.000Z",
      github: null,
    };
    expect(
      resolveToggleSettleDecision({
        snapshot: { indicator: "idle", lastPromptAt: null },
        state: DEFAULT_SIDEBAR_STATE,
        snooze,
        nowMs,
      }),
    ).toBe("wake");
  });

  it("settles a workspace whose time snooze has already expired", () => {
    const expiredSnooze: WorkspaceSnooze = {
      mode: "time",
      snoozedAt: "2026-12-31T08:00:00.000Z",
      snoozedUntil: "2026-12-31T11:00:00.000Z",
      github: null,
    };
    expect(
      resolveToggleSettleDecision({
        snapshot: { indicator: "idle", lastPromptAt: null },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: expiredSnooze,
        nowMs,
      }),
    ).toBe("settle");
  });

  it("unsettles a settled workspace and settles a resumed or active workspace", () => {
    const settledState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      settled: true,
      settledAt: "2026-12-31T10:00:00.000Z",
      settledReason: "manual",
    };

    expect(
      resolveToggleSettleDecision({
        snapshot: { indicator: "idle", lastPromptAt: "2026-12-31T09:00:00.000Z" },
        state: settledState,
        snooze: null,
        nowMs,
      }),
    ).toBe("unsettle");

    // Resumed by a newer prompt -> currently on active shelf, so settle it again.
    expect(
      resolveToggleSettleDecision({
        snapshot: { indicator: "idle", lastPromptAt: "2026-12-31T11:00:00.000Z" },
        state: settledState,
        snooze: null,
        nowMs,
      }),
    ).toBe("settle");

    expect(
      resolveToggleSettleDecision({
        snapshot: { indicator: "done", lastPromptAt: null },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        nowMs,
      }),
    ).toBe("settle");
  });

  it("does not unsettle or remove from Action when viewing an old failed session without a new prompt", () => {
    const settledState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      settled: true,
      settledAt: "2026-12-31T10:00:00.000Z",
      settledReason: "manual",
    };
    const actionState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      action: true,
      actionAt: "2026-12-31T10:00:00.000Z",
    };

    expect(
      isSettledWorkspaceResumed({
        state: settledState,
        indicator: "failed",
        lastPromptAt: "2026-12-30T10:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      isActionWorkspaceResumed({
        state: actionState,
        indicator: "failed",
        lastPromptAt: "2026-12-30T10:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      resolveToggleSettleDecision({
        snapshot: { indicator: "failed", lastPromptAt: "2026-12-30T10:00:00.000Z" },
        state: settledState,
        snooze: null,
        nowMs,
      }),
    ).toBe("unsettle");
  });
});

describe("nextShortcutBadgesVisible", () => {
  it("shows badges while holding Ctrl on Windows/Linux and hides on Shift, other keys, release, or blur", () => {
    expect(
      nextShortcutBadgesVisible("keydown", { key: "Control", ctrlKey: true }, false),
    ).toBe(true);
    expect(
      nextShortcutBadgesVisible("keydown", { key: "7", ctrlKey: true }, false),
    ).toBe(true);
    expect(
      nextShortcutBadgesVisible("keydown", { key: "Shift", ctrlKey: true, shiftKey: true }, false),
    ).toBe(false);
    expect(
      nextShortcutBadgesVisible("keydown", { key: "k", ctrlKey: true }, false),
    ).toBe(false);
    expect(
      nextShortcutBadgesVisible("keyup", { key: "Control", ctrlKey: false }, false),
    ).toBe(false);
    expect(nextShortcutBadgesVisible("blur", null, false)).toBe(false);
  });

  it("uses Cmd on macOS", () => {
    expect(
      nextShortcutBadgesVisible("keydown", { key: "Meta", metaKey: true }, true),
    ).toBe(true);
    expect(
      nextShortcutBadgesVisible("keydown", { key: "Control", ctrlKey: true }, true),
    ).toBe(false);
  });
});

describe("SidebarUndoStack & restoreWorkspaceSidebarSnapshot", () => {
  it("pops entries LIFO within the undo window and drops expired entries", () => {
    const stack = new SidebarUndoStack({ windowMs: 5_000, maxEntries: 3 });
    const ref1 = makeRef("w1");
    const ref2 = makeRef("w2");

    stack.push({
      ref: ref1,
      title: "First",
      actionLabel: "Settled",
      previousPinned: false,
      previousState: DEFAULT_SIDEBAR_STATE,
      previousSnooze: null,
      previousBabysit: null,
      navigateBackOnUndo: true,
      recordedAtMs: 1_000,
    });
    stack.push({
      ref: ref2,
      title: "Second",
      actionLabel: "Hid",
      previousPinned: true,
      previousState: DEFAULT_SIDEBAR_STATE,
      previousSnooze: null,
      previousBabysit: null,
      navigateBackOnUndo: false,
      recordedAtMs: 3_000,
    });

    expect(stack.pop(4_000)?.title).toBe("Second");
    expect(stack.pop(5_500)?.title).toBe("First");
    expect(stack.pop(5_500)).toBeNull();

    stack.push({
      ref: ref1,
      title: "Expired",
      actionLabel: "Settled",
      previousPinned: false,
      previousState: DEFAULT_SIDEBAR_STATE,
      previousSnooze: null,
      previousBabysit: null,
      navigateBackOnUndo: false,
      recordedAtMs: 10_000,
    });
    expect(stack.pop(15_000)).toBeNull();
  });

  it("restores pinned flag, sidebar state, snooze, and babysit metadata", async () => {
    const setPinned = vi.fn(async () => {});
    const setMetadata = vi.fn(async () => {});
    const ref = makeRef("ws-undo");
    const paseo = {
      workspaces: {
        ref: () => ({ setPinned, setMetadata }),
      },
    } as unknown as Parameters<typeof restoreWorkspaceSidebarSnapshot>[0];

    const previousSnooze: WorkspaceSnooze = {
      mode: "time",
      snoozedAt: "2026-12-31T10:00:00.000Z",
      snoozedUntil: "2026-12-31T18:00:00.000Z",
      github: null,
    };
    const previousState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      action: true,
      actionAt: "2026-12-31T09:00:00.000Z",
    };

    await restoreWorkspaceSidebarSnapshot(
      paseo,
      ref,
      {
        previousPinned: true,
        previousState,
        previousSnooze,
        previousBabysit: { lastCheckedAt: "2026-12-31T10:00:00.000Z" },
      },
      false,
    );

    expect(setPinned).toHaveBeenCalledWith(true);
    expect(setMetadata).toHaveBeenCalledWith({
      [STATE_META_KEY]: previousState,
      [SNOOZE_META_KEY]: previousSnooze,
      [BABYSIT_META_KEY]: { lastCheckedAt: "2026-12-31T10:00:00.000Z" },
    });

    setPinned.mockClear();
    await restoreWorkspaceSidebarSnapshot(
      paseo,
      ref,
      {
        previousPinned: true,
        previousState,
        previousSnooze: null,
        previousBabysit: null,
      },
      true,
    );
    expect(setPinned).not.toHaveBeenCalled();
  });
});

describe("index.client contribute registrations", () => {
  it("registers all sidebar actions, scoped default keybindings, and Command Center entries, and cleans up", async () => {
    const actions: Array<{ id: string; run?: (ctx: unknown) => unknown }> = [];
    const keybindings: Array<{ action: string; combo: string; when?: { scope?: string } }> = [];
    const commands: Array<{ id: string; action?: string }> = [];
    const removed: string[] = [];

    const mockClient = {
      addSidebarView: vi.fn(() => () => removed.push("view")),
      addSettingsScreen: vi.fn(() => () => removed.push("settings")),
      addComposerItem: vi.fn(() => () => removed.push("composer-item")),
      addNewWorkspaceItem: vi.fn(() => () => removed.push("new-workspace-item")),
      addAction: vi.fn((entry) => {
        actions.push(entry);
        return () => removed.push(`action:${entry.id}`);
      }),
      addKeybinding: vi.fn((entry) => {
        keybindings.push(entry);
        return () => removed.push(`key:${entry.action}`);
      }),
      addCommandCenterItem: vi.fn((entry) => {
        commands.push(entry);
        return () => removed.push(`cmd:${entry.id}`);
      }),
      sidebarView: {
        toggle: vi.fn(async () => {}),
      },
    } as unknown as PluginClientContext;

    const cleanup = contribute(mockClient);

    expect(keybindings).toEqual([
      { action: SIDEBAR_ACTION_IDS.previousWorkspace, combo: "Mod+Shift+[", when: { scope: SIDEBAR_SCOPE_NAME } },
      {
        id: "sidebar.previous.bracket",
        action: SIDEBAR_ACTION_IDS.previousWorkspace,
        combo: "Mod+[",
        when: { scope: SIDEBAR_SCOPE_NAME },
      },
      { action: SIDEBAR_ACTION_IDS.nextWorkspace, combo: "Mod+Shift+]", when: { scope: SIDEBAR_SCOPE_NAME } },
      {
        id: "sidebar.next.bracket",
        action: SIDEBAR_ACTION_IDS.nextWorkspace,
        combo: "Mod+]",
        when: { scope: SIDEBAR_SCOPE_NAME },
      },
      ...SIDEBAR_JUMP_ACTION_IDS.map((action, idx) => ({
        action,
        combo: `Mod+${idx + 1}`,
        when: { scope: SIDEBAR_SCOPE_NAME },
      })),
      { action: SIDEBAR_ACTION_IDS.undoLastAction, combo: "Mod+Alt+Z", when: { scope: SIDEBAR_SCOPE_NAME } },
      { action: SIDEBAR_ACTION_IDS.toggleSettle, combo: "Mod+Shift+S", when: { scope: SIDEBAR_SCOPE_NAME } },
      { action: SIDEBAR_ACTION_IDS.togglePin, combo: "Mod+Shift+P", when: { scope: SIDEBAR_SCOPE_NAME } },
      { action: SIDEBAR_ACTION_IDS.toggleHide, combo: "Mod+Shift+H", when: { scope: SIDEBAR_SCOPE_NAME } },
      { action: SIDEBAR_ACTION_IDS.toggleAction, combo: "Mod+Shift+X", when: { scope: SIDEBAR_SCOPE_NAME } },
    ]);

    // Verify fallback run of toggle-settle wakes a snoozed workspace.
    const toggleSettle = actions.find((a) => a.id === SIDEBAR_ACTION_IDS.toggleSettle);
    expect(toggleSettle?.run).toBeTypeOf("function");
    const setMetadata = vi.fn(async () => {});
    const ref = makeRef("ws-snoozed");
    const snoozedWs = {
      ref,
      pinnedAt: null,
      indicator: "idle",
      lastPromptAt: null,
      metadata: {
        [SNOOZE_META_KEY]: {
          mode: "time",
          snoozedAt: new Date(Date.now() - 60_000).toISOString(),
          snoozedUntil: new Date(Date.now() + 3_600_000).toISOString(),
          github: null,
        } satisfies WorkspaceSnooze,
      },
    } as unknown as PluginWorkspaceSnapshot;

    await toggleSettle!.run!({
      paseo: { workspaces: { ref: () => ({ setMetadata, setPinned: vi.fn() }) } },
      workspace: snoozedWs,
    });
    expect(setMetadata).toHaveBeenCalledWith({ [SNOOZE_META_KEY]: null });

    expect(commands.some((c) => c.id === "undo-sidebar-action")).toBe(true);

    cleanup();
    expect(removed).toContain("view");
    expect(removed).toContain("settings");
    expect(removed).toContain("composer-item");
    expect(removed).toContain("new-workspace-item");
    expect(removed).toContain(`key:${SIDEBAR_ACTION_IDS.toggleSettle}`);
    expect(removed).toContain(`action:${SIDEBAR_ACTION_IDS.undoLastAction}`);
  });
});
