import {
  useComposer,
  useNewWorkspace,
  type PluginComposer,
  type PluginComposerItemProps,
  type PluginNewWorkspace,
  type PluginNewWorkspaceItemProps,
} from "@getpaseo/plugin/client";
import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  DRAFT_ORIGIN_META_KEY,
  removeSidebarDraft,
  restoreSidebarDraft,
  upsertSidebarDraft,
  type SidebarDraft,
} from "../shared/drafts";

interface LiveSetupSnapshot {
  readonly hostId: string;
  readonly hostLabel: string;
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly isolation: "local" | "worktree";
  readonly baseRefName: string | null;
  readonly branch: string | null;
}

interface LiveComposerSnapshot {
  readonly hostId: string;
  readonly hostLabel: string;
  readonly prompt: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly mode: string | null;
  readonly thinking: string | null;
}

export interface DraftStoreSnapshot {
  readonly drafts: readonly SidebarDraft[];
  readonly activeDraftId: string | null;
  readonly isNewWorkspaceMounted: boolean;
  readonly isNewWorkspaceVisible: boolean;
}

export interface RequestRestoreResult {
  readonly status: "restored-live" | "pending";
  readonly targetMismatch: boolean;
}

type DraftPersistenceWriter = (nextDrafts: readonly SidebarDraft[]) => void;

const EMPTY_DRAFTS: readonly SidebarDraft[] = Object.freeze([]);
const PENDING_RESTORE_TTL_MS = 10_000;
const RESTORE_PROMPT_SETTLE_MS = 2_000;
const MAX_TRACKED_SUBMITTED_IDS = 100;
const GLOBAL_DRAFT_BRIDGE_SYMBOL = Symbol.for("paseo-sidebar.draftBridge.v2");
let draftIdCounter = 0;

function generateDraftId(): string {
  draftIdCounter += 1;
  return `draft-${Date.now().toString(36)}-${draftIdCounter.toString(36)}`;
}

/**
 * Coordinates the New Workspace composer observer, New Workspace setup observer,
 * and Better Sidebar's draft list across all connected host plugin bundles.
 *
 * Stored on `globalThis` via a shared Symbol because Paseo evaluates each host's
 * plugin client bundle in its own module closure: Better Sidebar may run from
 * host A while New Workspace targets host B.
 */
class SidebarDraftBridge {
  private drafts: readonly SidebarDraft[] = EMPTY_DRAFTS;
  private hydrated = false;
  private persistWriter: DraftPersistenceWriter | null = null;

  private activeWorkspaceKey: string | null = null;
  private composerMountCount = 0;
  private setupMountCount = 0;
  private liveComposer: LiveComposerSnapshot | null = null;
  private liveSetup: LiveSetupSnapshot | null = null;
  private activeComposerHandle: PluginComposer | null = null;
  private activeSetupHandle: PluginNewWorkspace | null = null;

  private activeDraftId: string | null = null;
  private sessionDraftId: string | null = null;
  private committedSessionDraftId: string | null = null;
  private stampedOriginId: string | null = null;
  private readonly submittedDraftIds = new Set<string>();
  private pendingRestore: {
    readonly draft: SidebarDraft;
    readonly armedAtMs: number;
    composerApplied: boolean;
    setupApplied: boolean;
  } | null = null;
  private awaitingRestoredPrompt: {
    readonly draftId: string;
    readonly untilMs: number;
  } | null = null;

  private snapshot: DraftStoreSnapshot = {
    drafts: EMPTY_DRAFTS,
    activeDraftId: null,
    isNewWorkspaceMounted: false,
    isNewWorkspaceVisible: false,
  };
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): DraftStoreSnapshot => this.snapshot;

  private isNewWorkspaceVisibleNow(): boolean {
    return this.composerMountCount > 0 && this.activeWorkspaceKey === null;
  }

  private emit(): void {
    this.snapshot = {
      drafts: this.drafts,
      activeDraftId: this.activeDraftId,
      isNewWorkspaceMounted: this.composerMountCount > 0,
      isNewWorkspaceVisible: this.isNewWorkspaceVisibleNow(),
    };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private setDrafts(next: readonly SidebarDraft[], persist = true): void {
    this.drafts = next;
    this.emit();
    if (persist) {
      this.persistWriter?.(next);
    }
  }

  /** Connects device-settings persistence owned by InboxSidebarView. */
  bindPersistence(
    initialDrafts: readonly SidebarDraft[] | null,
    writer: DraftPersistenceWriter | null,
  ): void {
    this.persistWriter = writer;
    if (!this.hydrated && initialDrafts !== null) {
      this.hydrated = true;
      const filteredInitial = initialDrafts.filter((d) => !this.submittedDraftIds.has(d.id));
      if (this.drafts.length === 0 && filteredInitial.length > 0) {
        this.drafts = filteredInitial;
        this.emit();
      } else if (this.drafts.length > 0) {
        // Merge any in-session drafts created before device settings finished hydrating.
        let merged = [...filteredInitial];
        for (const inMemory of this.drafts) {
          merged = upsertSidebarDraft(merged, inMemory);
        }
        this.setDrafts(merged, true);
      }
    }
  }

  /**
   * Tracks whether the user is currently viewing a workspace vs. a non-workspace route like `/new`.
   *
   * Expo Router can keep `/new` mounted underneath when pushing a workspace route on top, so
   * `activeWorkspaceKey` transitioning `null -> <workspace>` is the reliable click-away signal,
   * and `<workspace> -> null` signals returning to a retained `/new` screen.
   */
  setActiveWorkspaceKey(nextKey: string | null): void {
    const prevKey = this.activeWorkspaceKey;
    if (prevKey === nextKey) return;

    const wasVisibleOnNewWorkspace = prevKey === null && this.composerMountCount > 0;
    this.activeWorkspaceKey = nextKey;

    if (wasVisibleOnNewWorkspace && nextKey !== null) {
      this.commitLiveDraftOnLeave();
      this.emit();
      return;
    }

    if (nextKey === null && this.composerMountCount > 0) {
      const pending = this.getActivePendingRestore();
      if (pending) {
        this.tryApplyPendingSetup();
        this.tryApplyPendingComposer();
      } else if (this.liveComposer && this.liveComposer.prompt.trim().length > 0) {
        const id = this.sessionDraftId ?? generateDraftId();
        this.sessionDraftId = id;
        this.stampOriginMetadata(id);
        if (this.drafts.some((item) => item.id === id)) {
          this.activeDraftId = id;
        }
      }
      this.emit();
      return;
    }

    this.emit();
  }

  private commitLiveDraftOnLeave(): void {
    if (this.getActivePendingRestore() !== null) return;

    const prompt = this.liveComposer?.prompt ?? "";
    const awaitingPromptFlush =
      this.awaitingRestoredPrompt !== null &&
      this.awaitingRestoredPrompt.draftId === this.activeDraftId &&
      Date.now() < this.awaitingRestoredPrompt.untilMs;

    const id = this.activeDraftId ?? this.sessionDraftId ?? generateDraftId();
    if (this.submittedDraftIds.has(id)) {
      if (this.drafts.some((item) => item.id === id)) {
        this.setDrafts(removeSidebarDraft(this.drafts, id));
      }
    } else if (prompt.trim().length > 0) {
      if (this.committedSessionDraftId !== id) {
        const saved = this.buildDraftFromLive(id);
        if (saved) {
          this.sessionDraftId = id;
          this.committedSessionDraftId = id;
          this.setDrafts(upsertSidebarDraft(this.drafts, saved));
        }
      }
    } else if (this.activeDraftId && !awaitingPromptFlush) {
      this.setDrafts(removeSidebarDraft(this.drafts, this.activeDraftId));
    }

    this.activeDraftId = null;
    this.awaitingRestoredPrompt = null;
  }

  private stampOriginMetadata(nextId: string | null): void {
    const setup = this.activeSetupHandle;
    if (!setup) return;
    const currentInMeta =
      typeof setup.metadata?.[DRAFT_ORIGIN_META_KEY] === "string"
        ? (setup.metadata[DRAFT_ORIGIN_META_KEY] as string)
        : null;
    if (currentInMeta === nextId && this.stampedOriginId === nextId) return;
    this.stampedOriginId = nextId;
    void setup.setMetadata({ [DRAFT_ORIGIN_META_KEY]: nextId }).catch(() => {});
  }

  private buildDraftFromLive(id: string): SidebarDraft | null {
    const comp = this.liveComposer;
    if (!comp || comp.prompt.trim().length === 0) return null;
    const setup = this.liveSetup;
    const hostId = setup?.hostId || comp.hostId;
    if (!hostId) return null;
    return {
      id,
      hostId,
      hostLabel: setup?.hostLabel || comp.hostLabel,
      projectId: setup?.projectId ?? null,
      projectName: setup?.projectName ?? null,
      prompt: comp.prompt,
      provider: comp.provider,
      model: comp.model,
      mode: comp.mode,
      thinking: comp.thinking,
      isolation: setup?.isolation ?? "local",
      baseRefName: setup?.baseRefName ?? null,
      branch: setup?.branch ?? null,
      updatedAt: new Date().toISOString(),
    };
  }

  private getActivePendingRestore() {
    if (!this.pendingRestore) return null;
    if (Date.now() - this.pendingRestore.armedAtMs > PENDING_RESTORE_TTL_MS) {
      this.pendingRestore = null;
      return null;
    }
    return this.pendingRestore;
  }

  /**
   * Arms a draft to be restored onto the New Workspace screen. Returns `"restored-live"` if
   * the New Workspace screen is currently visible and restored immediately, or `"pending"` if
   * the caller should navigate to open it.
   */
  requestRestore(draft: SidebarDraft): RequestRestoreResult {
    const isVisible = this.isNewWorkspaceVisibleNow();

    // Save any unsaved work on the currently visible New Workspace screen before switching drafts.
    if (
      isVisible &&
      this.activeDraftId !== draft.id &&
      this.liveComposer &&
      this.liveComposer.prompt.trim().length > 0
    ) {
      const saveId = this.activeDraftId ?? this.sessionDraftId ?? generateDraftId();
      if (!this.submittedDraftIds.has(saveId)) {
        const saved = this.buildDraftFromLive(saveId);
        if (saved) {
          this.setDrafts(upsertSidebarDraft(this.drafts, saved));
        }
      }
    }

    this.activeDraftId = draft.id;
    this.sessionDraftId = draft.id;
    this.committedSessionDraftId = null;
    this.pendingRestore = {
      draft,
      armedAtMs: Date.now(),
      composerApplied: false,
      setupApplied: false,
    };
    this.emit();

    const currentHostId = this.liveSetup?.hostId ?? this.liveComposer?.hostId ?? null;
    const currentProjectId = this.liveSetup?.projectId ?? null;
    const exactMatch =
      isVisible &&
      this.activeComposerHandle !== null &&
      currentHostId === draft.hostId &&
      currentProjectId === draft.projectId;

    if (exactMatch) {
      this.tryApplyPendingSetup();
      this.tryApplyPendingComposer();
      return { status: "restored-live", targetMismatch: false };
    }

    // For a "No project" draft when New Workspace is already on screen, navigating to `paseo://new`
    // is a no-op, so restore the prompt live and let the caller show a gentle note if the picker differs.
    if (draft.projectId === null && isVisible && this.activeComposerHandle !== null) {
      this.tryApplyPendingSetup();
      this.tryApplyPendingComposer();
      return { status: "restored-live", targetMismatch: true };
    }

    return { status: "pending", targetMismatch: false };
  }

  /**
   * Marks a draft origin ID as submitted (detected from a newly created workspace carrying
   * `DRAFT_ORIGIN_META_KEY`), immediately removing any saved or ghost draft.
   */
  markDraftSubmitted(originId: string): void {
    if (!originId) return;
    if (!this.submittedDraftIds.has(originId)) {
      this.submittedDraftIds.add(originId);
      if (this.submittedDraftIds.size > MAX_TRACKED_SUBMITTED_IDS) {
        const oldest = this.submittedDraftIds.values().next().value;
        if (oldest !== undefined) this.submittedDraftIds.delete(oldest);
      }
    }
    let stateChanged = false;
    if (this.sessionDraftId === originId) {
      this.sessionDraftId = null;
    }
    if (this.committedSessionDraftId === originId) {
      this.committedSessionDraftId = null;
    }
    if (this.stampedOriginId === originId) {
      this.stampedOriginId = null;
    }
    if (this.activeDraftId === originId) {
      this.activeDraftId = null;
      stateChanged = true;
    }
    if (this.pendingRestore?.draft.id === originId) {
      this.pendingRestore = null;
    }
    if (this.awaitingRestoredPrompt?.draftId === originId) {
      this.awaitingRestoredPrompt = null;
    }
    if (this.drafts.some((item) => item.id === originId)) {
      this.setDrafts(removeSidebarDraft(this.drafts, originId));
    } else if (stateChanged) {
      this.emit();
    }
  }

  discardDraft(draftId: string): SidebarDraft | null {
    const existing = this.drafts.find((item) => item.id === draftId) ?? null;
    if (!existing) return null;
    if (this.pendingRestore?.draft.id === draftId) {
      this.pendingRestore = null;
    }
    if (this.awaitingRestoredPrompt?.draftId === draftId) {
      this.awaitingRestoredPrompt = null;
    }
    if (this.sessionDraftId === draftId) {
      this.sessionDraftId = null;
    }
    if (this.committedSessionDraftId === draftId) {
      this.committedSessionDraftId = null;
    }
    if (this.activeDraftId === draftId) {
      this.activeDraftId = null;
      this.stampOriginMetadata(null);
      if (this.activeComposerHandle && this.composerMountCount > 0) {
        try {
          this.activeComposerHandle.setPrompt("");
        } catch {
          // Ignore if composer unmounted concurrently.
        }
      }
    }
    this.setDrafts(removeSidebarDraft(this.drafts, draftId));
    return existing;
  }

  restoreDiscardedDraft(draft: SidebarDraft): void {
    this.submittedDraftIds.delete(draft.id);
    this.setDrafts(restoreSidebarDraft(this.drafts, draft));
  }

  onComposerMount(): void {
    this.composerMountCount += 1;
    if (this.composerMountCount === 1) {
      this.emit();
    }
  }

  onComposerUpdate(handle: PluginComposer, host: { id: string; label: string }): void {
    this.activeComposerHandle = handle;
    const prevPrompt = this.liveComposer?.prompt ?? "";
    this.liveComposer = {
      hostId: host.id,
      hostLabel: host.label,
      prompt: handle.prompt,
      provider: handle.agent.provider,
      model: handle.agent.model,
      mode: handle.agent.mode,
      thinking: handle.agent.thinking,
    };

    const pending = this.getActivePendingRestore();
    if (pending && !pending.composerApplied && this.activeWorkspaceKey === null) {
      this.tryApplyPendingComposer();
      return;
    }

    // Ignore background re-renders while `/new` is retained underneath an open workspace.
    if (this.activeWorkspaceKey !== null) {
      return;
    }

    const trimmed = handle.prompt.trim();
    if (trimmed.length > 0) {
      this.awaitingRestoredPrompt = null;
      if (handle.prompt !== prevPrompt) {
        this.committedSessionDraftId = null;
      }
      const id = this.activeDraftId ?? this.sessionDraftId ?? generateDraftId();
      this.sessionDraftId = id;
      this.stampOriginMetadata(id);

      // If editing an existing saved draft, keep its sidebar card preview updated live.
      if (this.activeDraftId) {
        const existing = this.drafts.find((item) => item.id === this.activeDraftId);
        if (existing && existing.prompt !== handle.prompt) {
          const updated = this.buildDraftFromLive(this.activeDraftId);
          if (updated) {
            this.setDrafts(upsertSidebarDraft(this.drafts, updated));
          }
        }
      }
    } else {
      // Ignore transient empty renders right after `setPrompt(...)` was issued during restore.
      if (
        this.awaitingRestoredPrompt &&
        this.awaitingRestoredPrompt.draftId === this.activeDraftId &&
        Date.now() < this.awaitingRestoredPrompt.untilMs
      ) {
        return;
      }
      this.awaitingRestoredPrompt = null;
      this.stampOriginMetadata(null);
      this.sessionDraftId = null;
      this.committedSessionDraftId = null;
      if (this.activeDraftId) {
        const idToRemove = this.activeDraftId;
        this.activeDraftId = null;
        this.setDrafts(removeSidebarDraft(this.drafts, idToRemove));
      }
    }
  }

  onComposerUnmount(): void {
    this.composerMountCount = Math.max(0, this.composerMountCount - 1);
    if (this.composerMountCount > 0) return;

    this.commitLiveDraftOnLeave();
    if (this.getActivePendingRestore() === null) {
      this.sessionDraftId = null;
      this.committedSessionDraftId = null;
      this.stampedOriginId = null;
    }

    this.activeComposerHandle = null;
    this.liveComposer = null;
    if (this.setupMountCount === 0) {
      this.liveSetup = null;
    }
    this.emit();
  }

  onSetupMount(): void {
    this.setupMountCount += 1;
  }

  onSetupUpdate(handle: PluginNewWorkspace): void {
    this.activeSetupHandle = handle;
    this.liveSetup = {
      hostId: handle.host.id,
      hostLabel: handle.host.label,
      projectId: handle.project?.id ?? null,
      projectName: handle.project?.name ?? null,
      isolation: handle.isolation,
      baseRefName: handle.baseRef?.type === "branch" ? handle.baseRef.name : null,
      branch: handle.branch,
    };

    const pending = this.getActivePendingRestore();
    if (pending && this.activeWorkspaceKey === null) {
      if (!pending.setupApplied) {
        this.tryApplyPendingSetup();
      }
      if (!pending.composerApplied) {
        this.tryApplyPendingComposer();
      }
      return;
    }

    if (this.activeWorkspaceKey !== null) {
      return;
    }

    if (this.sessionDraftId && this.liveComposer && this.liveComposer.prompt.trim().length > 0) {
      this.stampOriginMetadata(this.sessionDraftId);
    }

    // Keep an actively edited saved draft's project/host label synchronized if the user changes pickers.
    if (this.activeDraftId) {
      const existing = this.drafts.find((item) => item.id === this.activeDraftId);
      if (
        existing &&
        (existing.hostId !== this.liveSetup.hostId ||
          existing.projectId !== this.liveSetup.projectId ||
          existing.projectName !== this.liveSetup.projectName)
      ) {
        const updated = this.buildDraftFromLive(this.activeDraftId);
        if (updated) {
          this.setDrafts(upsertSidebarDraft(this.drafts, updated));
        }
      }
    }
  }

  onSetupUnmount(): void {
    this.setupMountCount = Math.max(0, this.setupMountCount - 1);
    if (this.setupMountCount > 0) return;
    this.activeSetupHandle = null;
    this.stampedOriginId = null;
    // Preserve `liveSetup` until composer unmount finishes when React unmounts setup before composer.
    if (this.composerMountCount === 0) {
      this.liveSetup = null;
    }
  }

  private tryApplyPendingComposer(): void {
    const pending = this.getActivePendingRestore();
    const handle = this.activeComposerHandle;
    if (!pending || pending.composerApplied || !handle) return;

    const { draft } = pending;
    // For project-scoped drafts, wait until the target host & project are active so we never
    // overwrite another project's composer during route transition.
    if (draft.projectId !== null) {
      const currentHost = this.liveSetup?.hostId ?? this.liveComposer?.hostId;
      if (currentHost && currentHost !== draft.hostId) return;
      if (this.liveSetup && this.liveSetup.projectId !== draft.projectId) return;
      if (this.setupMountCount > 0 && !this.liveSetup) return;
    }

    pending.composerApplied = true;
    this.sessionDraftId = draft.id;
    this.committedSessionDraftId = null;
    this.awaitingRestoredPrompt = {
      draftId: draft.id,
      untilMs: Date.now() + RESTORE_PROMPT_SETTLE_MS,
    };
    this.stampOriginMetadata(draft.id);

    try {
      handle.setPrompt(draft.prompt);
    } catch {
      // Ignore if composer rejected.
    }

    void (async () => {
      try {
        if (draft.provider && draft.provider !== handle.agent.provider) {
          await handle.setProvider(draft.provider).catch(() => {});
        }
        if (draft.model && draft.model !== handle.agent.model) {
          await handle.setModel(draft.model).catch(() => {});
        }
        if (draft.mode && draft.mode !== handle.agent.mode) {
          await handle.setMode(draft.mode).catch(() => {});
        }
        if (draft.thinking && draft.thinking !== handle.agent.thinking) {
          await handle.setThinking(draft.thinking).catch(() => {});
        }
        await handle.focus().catch(() => {});
      } catch {
        // Best-effort agent config restore.
      }
    })();

    const setupSatisfied =
      pending.setupApplied ||
      this.setupMountCount === 0 ||
      (draft.projectId === null &&
        this.liveSetup !== null &&
        (this.liveSetup.hostId !== draft.hostId || this.liveSetup.projectId !== null));
    if (setupSatisfied) {
      this.pendingRestore = null;
    }
  }

  private tryApplyPendingSetup(): void {
    const pending = this.getActivePendingRestore();
    const handle = this.activeSetupHandle;
    if (!pending || pending.setupApplied || !handle) return;

    const { draft } = pending;
    if (handle.host.id !== draft.hostId) return;
    if ((handle.project?.id ?? null) !== draft.projectId) return;

    pending.setupApplied = true;
    this.stampOriginMetadata(draft.id);

    void (async () => {
      try {
        if (draft.isolation !== handle.isolation) {
          await handle.setIsolation(draft.isolation).catch(() => {});
        }
        if (
          draft.baseRefName &&
          (handle.baseRef?.type !== "branch" || handle.baseRef.name !== draft.baseRefName)
        ) {
          await handle.setBaseRef({ type: "branch", name: draft.baseRefName }).catch(() => {});
        }
        if (draft.branch !== handle.branch) {
          await handle.setBranch(draft.branch).catch(() => {});
        }
      } catch {
        // Best-effort setup restore.
      }
    })();

    if (pending.composerApplied) {
      this.pendingRestore = null;
    }
  }

  /** Test-only reset helper. */
  reset(): void {
    this.drafts = EMPTY_DRAFTS;
    this.hydrated = false;
    this.persistWriter = null;
    this.activeWorkspaceKey = null;
    this.composerMountCount = 0;
    this.setupMountCount = 0;
    this.liveComposer = null;
    this.liveSetup = null;
    this.activeComposerHandle = null;
    this.activeSetupHandle = null;
    this.activeDraftId = null;
    this.sessionDraftId = null;
    this.committedSessionDraftId = null;
    this.stampedOriginId = null;
    this.submittedDraftIds.clear();
    this.pendingRestore = null;
    this.awaitingRestoredPrompt = null;
    this.emit();
  }
}

function resolveSharedDraftBridge(): SidebarDraftBridge {
  const hostGlobal = globalThis as Record<symbol, unknown>;
  const existing = hostGlobal[GLOBAL_DRAFT_BRIDGE_SYMBOL];
  if (existing && typeof existing === "object" && "setActiveWorkspaceKey" in existing) {
    return existing as SidebarDraftBridge;
  }
  const created = new SidebarDraftBridge();
  hostGlobal[GLOBAL_DRAFT_BRIDGE_SYMBOL] = created;
  return created;
}

export const sidebarDraftBridge = resolveSharedDraftBridge();

export function useSidebarDrafts(): DraftStoreSnapshot {
  return useSyncExternalStore(sidebarDraftBridge.subscribe, sidebarDraftBridge.getSnapshot);
}

/**
 * Invisible composer item mounted by Paseo on composer surfaces. Only observes
 * `context === "new-workspace"` so running agents pay zero cost.
 */
export function NewWorkspaceComposerObserver({ host }: PluginComposerItemProps) {
  const composer = useComposer();
  const isNewWorkspace = composer.context === "new-workspace";
  const mountedRef = useRef(false);

  useEffect(() => {
    if (!isNewWorkspace) return;
    mountedRef.current = true;
    sidebarDraftBridge.onComposerMount();
    return () => {
      if (mountedRef.current) {
        mountedRef.current = false;
        sidebarDraftBridge.onComposerUnmount();
      }
    };
  }, [isNewWorkspace]);

  useEffect(() => {
    if (!isNewWorkspace) return;
    sidebarDraftBridge.onComposerUpdate(composer, host);
  }, [isNewWorkspace, composer, host]);

  return null;
}

/**
 * Invisible New Workspace setup item that tracks project, host, isolation, base branch,
 * and branch name alongside NewWorkspaceComposerObserver.
 */
export function NewWorkspaceSetupObserver(_props: PluginNewWorkspaceItemProps) {
  const setup = useNewWorkspace();

  useEffect(() => {
    sidebarDraftBridge.onSetupMount();
    return () => {
      sidebarDraftBridge.onSetupUnmount();
    };
  }, []);

  useEffect(() => {
    sidebarDraftBridge.onSetupUpdate(setup);
  }, [setup]);

  return null;
}
