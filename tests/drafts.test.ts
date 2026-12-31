import type { PluginComposer, PluginNewWorkspace } from "@getpaseo/plugin/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withAlpha } from "../shared/colors";
import {
  DRAFT_ORIGIN_META_KEY,
  draftIdFromTargetKey,
  draftTargetKey,
  formatDraftPreview,
  isDraftTargetKey,
  removeSidebarDraft,
  restoreSidebarDraft,
  upsertSidebarDraft,
  type SidebarDraft,
} from "../shared/drafts";
import { SidebarUndoStack } from "../shared/shortcuts";
import { sidebarDraftBridge } from "../client/draft-store";

function makeDraft(overrides: Partial<SidebarDraft> = {}): SidebarDraft {
  return {
    id: overrides.id ?? "draft-1",
    hostId: overrides.hostId ?? "srv-1",
    hostLabel: overrides.hostLabel ?? "ben-ai-server",
    projectId: overrides.projectId ?? null,
    projectName: overrides.projectName ?? null,
    prompt: overrides.prompt ?? "Set up t3os for me.",
    provider: overrides.provider ?? "claude",
    model: overrides.model ?? "opus",
    mode: overrides.mode ?? "default",
    thinking: overrides.thinking ?? "medium",
    isolation: overrides.isolation ?? "local",
    baseRefName: overrides.baseRefName ?? null,
    branch: overrides.branch ?? null,
    updatedAt: overrides.updatedAt ?? "2026-12-31T10:00:00.000Z",
  };
}

function makeComposerHandle(overrides: {
  prompt?: string;
  provider?: string | null;
  model?: string | null;
  mode?: string | null;
  thinking?: string | null;
} = {}) {
  const setPrompt = vi.fn();
  const setProvider = vi.fn(async () => {});
  const setModel = vi.fn(async () => {});
  const setMode = vi.fn(async () => {});
  const setThinking = vi.fn(async () => {});
  const focus = vi.fn(async () => {});
  const handle = {
    context: "new-workspace",
    prompt: overrides.prompt ?? "",
    attachments: [],
    agent: {
      provider: overrides.provider ?? "claude",
      model: overrides.model ?? "opus",
      mode: overrides.mode ?? "default",
      thinking: overrides.thinking ?? "medium",
      options: {},
      metadata: {},
    },
    setPrompt,
    insertText: vi.fn(),
    focus,
    addAttachment: vi.fn(),
    removeAttachment: vi.fn(),
    setProvider,
    setModel,
    setMode,
    setThinking,
    setOptions: vi.fn(async () => {}),
    setMetadata: vi.fn(async () => {}),
  } as unknown as PluginComposer;
  return { handle, setPrompt, setProvider, setModel, setMode, setThinking, focus };
}

function makeSetupHandle(overrides: {
  hostId?: string;
  hostLabel?: string;
  project?: { id: string; name: string } | null;
  isolation?: "local" | "worktree";
  baseRef?: { type: "branch"; name: string } | null;
  branch?: string | null;
  metadata?: Record<string, unknown>;
} = {}) {
  const setIsolation = vi.fn(async () => {});
  const setBaseRef = vi.fn(async () => {});
  const setBranch = vi.fn(async () => {});
  const setMetadata = vi.fn(async () => {});
  const handle = {
    host: {
      id: overrides.hostId ?? "srv-1",
      label: overrides.hostLabel ?? "ben-ai-server",
    },
    project: overrides.project ?? null,
    isolation: overrides.isolation ?? "local",
    baseRef: overrides.baseRef ?? null,
    branch: overrides.branch ?? null,
    metadata: overrides.metadata ?? {},
    setIsolation,
    setBaseRef,
    setBranch,
    setMetadata,
  } as unknown as PluginNewWorkspace;
  return { handle, setIsolation, setBaseRef, setBranch, setMetadata };
}

describe("shared/drafts helpers", () => {
  it("formats single-line previews and builds/parses draft target keys", () => {
    expect(formatDraftPreview("  Set up\n\tt3os   for me  ")).toBe("Set up t3os for me");
    expect(formatDraftPreview("   ")).toBe("New draft");
    const key = draftTargetKey("draft-abc");
    expect(key).toBe("draft:draft-abc");
    expect(isDraftTargetKey(key)).toBe(true);
    expect(isDraftTargetKey("local:ws-1")).toBe(false);
    expect(draftIdFromTargetKey(key)).toBe("draft-abc");
    expect(draftIdFromTargetKey("local:ws-1")).toBeNull();
  });

  it("upserts newest-first, deduplicates by id, caps length, removes, and restores in order", () => {
    const d1 = makeDraft({ id: "d1", updatedAt: "2026-12-31T10:00:00.000Z" });
    const d2 = makeDraft({ id: "d2", updatedAt: "2026-12-31T11:00:00.000Z" });
    const d3 = makeDraft({ id: "d3", updatedAt: "2026-12-31T12:00:00.000Z" });

    let list = upsertSidebarDraft([], d1, 2);
    list = upsertSidebarDraft(list, d2, 2);
    expect(list.map((d) => d.id)).toEqual(["d2", "d1"]);

    // Updating d1 moves it to the top.
    list = upsertSidebarDraft(list, { ...d1, prompt: "Updated" }, 2);
    expect(list.map((d) => d.id)).toEqual(["d1", "d2"]);
    expect(list[0]!.prompt).toBe("Updated");

    // Capping at 2 evicts oldest.
    list = upsertSidebarDraft(list, d3, 2);
    expect(list.map((d) => d.id)).toEqual(["d3", "d1"]);

    // Remove and restore by updatedAt descending.
    const removed = removeSidebarDraft(list, "d1");
    expect(removed.map((d) => d.id)).toEqual(["d3"]);

    const restored = restoreSidebarDraft(removed, d2, 5);
    expect(restored.map((d) => d.id)).toEqual(["d3", "d2"]);
  });

  it("formats rgba colors with withAlpha", () => {
    expect(withAlpha("#f59e0b", 0.25)).toBe("rgba(245, 158, 11, 0.25)");
    expect(withAlpha("rgb(10, 20, 30)", 0.5)).toBe("rgba(10, 20, 30, 0.5)");
    expect(withAlpha("invalid", 0.5)).toBe("invalid");
  });
});

describe("SidebarDraftBridge lifecycle", () => {
  beforeEach(() => {
    sidebarDraftBridge.reset();
  });

  it("saves a draft on click-away even if setup unmounts before composer, and persists it", () => {
    const persisted: Array<readonly SidebarDraft[]> = [];
    sidebarDraftBridge.bindPersistence([], (next) => persisted.push(next));

    const setup = makeSetupHandle({
      hostId: "srv-1",
      hostLabel: "ben-ai-server",
      project: { id: "proj-1", name: "paseo-sidebar" },
      isolation: "worktree",
      baseRef: { type: "branch", name: "origin/master" },
      branch: "feat/drafts",
    });
    const comp = makeComposerHandle({ prompt: "Add sidebar drafts" });

    sidebarDraftBridge.onSetupMount();
    sidebarDraftBridge.onComposerMount();
    sidebarDraftBridge.onSetupUpdate(setup.handle);
    sidebarDraftBridge.onComposerUpdate(comp.handle, setup.handle.host);

    // Stamp origin metadata on setup for submit detection.
    expect(setup.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({ [DRAFT_ORIGIN_META_KEY]: expect.any(String) }),
    );
    // Not yet in sidebar while still on New Workspace.
    expect(sidebarDraftBridge.getSnapshot().drafts).toHaveLength(0);

    // React unmounts setup BEFORE composer in the same commit -> project/branch must survive!
    sidebarDraftBridge.onSetupUnmount();
    sidebarDraftBridge.onComposerUnmount();

    const snap = sidebarDraftBridge.getSnapshot();
    expect(snap.drafts).toHaveLength(1);
    expect(snap.drafts[0]).toMatchObject({
      hostId: "srv-1",
      projectId: "proj-1",
      projectName: "paseo-sidebar",
      prompt: "Add sidebar drafts",
      isolation: "worktree",
      baseRefName: "origin/master",
      branch: "feat/drafts",
    });
    expect(persisted).toHaveLength(1);
  });

  it("does not save empty drafts and ignores double-mount overflow unmounts", () => {
    const comp = makeComposerHandle({ prompt: "Still typing" });
    sidebarDraftBridge.onComposerMount();
    sidebarDraftBridge.onComposerMount(); // e.g., mobile overflow sheet mount
    sidebarDraftBridge.onComposerUpdate(comp.handle, { id: "srv-1", label: "host" });
    sidebarDraftBridge.onComposerUnmount(); // overflow sheet closes -> still mounted!

    expect(sidebarDraftBridge.getSnapshot().drafts).toHaveLength(0);
    expect(sidebarDraftBridge.getSnapshot().isNewWorkspaceMounted).toBe(true);

    // Clear prompt before leaving -> should NOT save a draft.
    const empty = makeComposerHandle({ prompt: "   " });
    sidebarDraftBridge.onComposerUpdate(empty.handle, { id: "srv-1", label: "host" });
    sidebarDraftBridge.onComposerUnmount();

    expect(sidebarDraftBridge.getSnapshot().drafts).toHaveLength(0);
  });

  it("prevents ghost drafts when submit batches clearDraft + navigateToWorkspace via origin metadata", () => {
    const setup = makeSetupHandle({ project: { id: "proj-1", name: "paseo" } });
    const comp = makeComposerHandle({ prompt: "Ship it" });

    sidebarDraftBridge.onSetupMount();
    sidebarDraftBridge.onComposerMount();
    sidebarDraftBridge.onSetupUpdate(setup.handle);
    sidebarDraftBridge.onComposerUpdate(comp.handle, setup.handle.host);

    const stampedPatch = setup.setMetadata.mock.calls.at(-1)?.[0] as Record<string, string>;
    const originId = stampedPatch[DRAFT_ORIGIN_META_KEY]!;
    expect(originId).toBeTruthy();

    // Case A: unmount happens first (batched before prompt cleared), then workspace snapshot arrives.
    sidebarDraftBridge.onSetupUnmount();
    sidebarDraftBridge.onComposerUnmount();
    expect(sidebarDraftBridge.getSnapshot().drafts).toHaveLength(1);
    expect(sidebarDraftBridge.getSnapshot().drafts[0]!.id).toBe(originId);

    sidebarDraftBridge.markDraftSubmitted(originId);
    expect(sidebarDraftBridge.getSnapshot().drafts).toHaveLength(0);
  });

  it("restores a project draft onto a newly mounted New Workspace screen without deleting on transient empty renders", async () => {
    const draft = makeDraft({
      id: "draft-proj",
      hostId: "srv-1",
      projectId: "proj-1",
      projectName: "paseo-sidebar",
      prompt: "Build drafts prototype",
      provider: "codex",
      model: "gpt-5",
      isolation: "worktree",
      baseRefName: "origin/main",
      branch: "feat/drafts",
    });
    sidebarDraftBridge.bindPersistence([draft], null);

    const result = sidebarDraftBridge.requestRestore(draft);
    expect(result).toEqual({ status: "pending", targetMismatch: false });

    const setup = makeSetupHandle({
      hostId: "srv-1",
      project: { id: "proj-1", name: "paseo-sidebar" },
      isolation: "local",
    });
    const comp = makeComposerHandle({ prompt: "", provider: "claude", model: "opus" });

    sidebarDraftBridge.onSetupMount();
    sidebarDraftBridge.onComposerMount();
    sidebarDraftBridge.onSetupUpdate(setup.handle);
    sidebarDraftBridge.onComposerUpdate(comp.handle, setup.handle.host);

    // Flush chained async restore calls (setProvider -> setModel -> ... and setIsolation -> setBaseRef -> setBranch).
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }

    expect(comp.setPrompt).toHaveBeenCalledWith("Build drafts prototype");
    expect(comp.setProvider).toHaveBeenCalledWith("codex");
    expect(comp.setModel).toHaveBeenCalledWith("gpt-5");
    expect(setup.setIsolation).toHaveBeenCalledWith("worktree");
    expect(setup.setBaseRef).toHaveBeenCalledWith({ type: "branch", name: "origin/main" });
    expect(setup.setBranch).toHaveBeenCalledWith("feat/drafts");

    // Transient re-render with empty prompt before setPrompt flushes MUST NOT delete the draft!
    sidebarDraftBridge.onComposerUpdate(comp.handle, setup.handle.host);
    expect(sidebarDraftBridge.getSnapshot().drafts).toHaveLength(1);

    // Once restored prompt lands, clearing it intentionally DOES remove the draft.
    const populated = makeComposerHandle({ prompt: "Build drafts prototype" });
    sidebarDraftBridge.onComposerUpdate(populated.handle, setup.handle.host);
    const cleared = makeComposerHandle({ prompt: "" });
    sidebarDraftBridge.onComposerUpdate(cleared.handle, setup.handle.host);
    expect(sidebarDraftBridge.getSnapshot().drafts).toHaveLength(0);
  });

  it("supports discarding a draft and undoing it via SidebarUndoStack", () => {
    const draft = makeDraft({ id: "draft-undo", prompt: "Keep me" });
    sidebarDraftBridge.bindPersistence([draft], null);

    const stack = new SidebarUndoStack({ windowMs: 10_000 });
    const discarded = sidebarDraftBridge.discardDraft("draft-undo");
    expect(discarded?.id).toBe("draft-undo");
    expect(sidebarDraftBridge.getSnapshot().drafts).toHaveLength(0);

    stack.push({
      kind: "draft-discard",
      draft: discarded!,
      actionLabel: "Discarded draft",
      recordedAtMs: 1_000,
    });
    const popped = stack.pop(2_000);
    expect(popped?.kind).toBe("draft-discard");
    if (popped?.kind === "draft-discard") {
      sidebarDraftBridge.restoreDiscardedDraft(popped.draft);
    }
    expect(sidebarDraftBridge.getSnapshot().drafts.map((d) => d.id)).toEqual(["draft-undo"]);
  });

  it("saves drafts on click-away even when New Workspace stays mounted underneath in Expo Router stack", async () => {
    const setup = makeSetupHandle({
      hostId: "srv-ai",
      hostLabel: "ben-ai-server",
      project: { id: "proj-1", name: "paseo-sidebar" },
    });
    const comp = makeComposerHandle({ prompt: "Draft from retained /new" });

    // User is on /new (activeWorkspaceKey === null).
    sidebarDraftBridge.setActiveWorkspaceKey(null);
    sidebarDraftBridge.onSetupMount();
    sidebarDraftBridge.onComposerMount();
    sidebarDraftBridge.onSetupUpdate(setup.handle);
    sidebarDraftBridge.onComposerUpdate(comp.handle, setup.handle.host);
    expect(sidebarDraftBridge.getSnapshot().drafts).toHaveLength(0);

    // User clicks an existing workspace: /new stays mounted underneath, activeWorkspaceKey changes!
    sidebarDraftBridge.setActiveWorkspaceKey("srv-desktop:ws-42");

    const afterLeave = sidebarDraftBridge.getSnapshot();
    expect(afterLeave.drafts).toHaveLength(1);
    expect(afterLeave.drafts[0]).toMatchObject({
      hostId: "srv-ai",
      projectId: "proj-1",
      prompt: "Draft from retained /new",
    });
    expect(afterLeave.isNewWorkspaceVisible).toBe(false);

    // Clicking the draft while on a workspace must return "pending" (so sidebar navigates back to /new).
    const restoreResult = sidebarDraftBridge.requestRestore(afterLeave.drafts[0]!);
    expect(restoreResult).toEqual({ status: "pending", targetMismatch: false });

    // Returning to retained /new (activeWorkspaceKey -> null) restores onto the existing composer!
    const freshComp = makeComposerHandle({ prompt: "" });
    sidebarDraftBridge.onComposerUpdate(freshComp.handle, setup.handle.host);
    sidebarDraftBridge.setActiveWorkspaceKey(null);
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
    }
    expect(freshComp.setPrompt).toHaveBeenCalledWith("Draft from retained /new");
    expect(sidebarDraftBridge.getSnapshot().isNewWorkspaceVisible).toBe(true);
  });

  it("shares one bridge instance on globalThis across separate host bundle evaluations", () => {
    const shared = (globalThis as Record<symbol, unknown>)[
      Symbol.for("paseo-sidebar.draftBridge.v2")
    ];
    expect(shared).toBe(sidebarDraftBridge);
  });
});
