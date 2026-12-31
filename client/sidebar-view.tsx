import type { PluginTheme, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import {
  openExternalUrl,
  useActionHandler,
  useActionScope,
  useHosts,
  usePaseo,
  useProjects,
  useRpc,
  useSettings,
  useWorkspaces,
  type PluginSidebarViewProps,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import {
  type ComponentRef,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Platform, Pressable, ScrollView, Text, View } from "react-native";
import {
  DRAFT_ORIGIN_META_KEY,
  draftTargetKey,
  formatDraftPreview,
  sidebarDraftsSettings,
  type SidebarDraft,
} from "../shared/drafts";
import {
  BABYSIT_META_KEY,
  DEFAULT_SIDEBAR_STATE,
  SNOOZE_META_KEY,
  STATE_META_KEY,
  parseSidebarStateValue,
  parseWorkspaceSnoozeValue,
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  resolveEffectiveBabysit,
  resolveEffectiveGitHubTarget,
  resolveEffectiveGitHubTargets,
  type WorkspaceSidebarState,
} from "../shared/metadata";
import { ensureMonitorRpc } from "../shared/rpc";
import {
  createSidebarWorkspaceQuery,
  type SidebarSection,
} from "../shared/sections";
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
import {
  DEFAULT_HOST_SETTINGS,
  DEFAULT_LAYOUT_SETTINGS,
  sidebarHostSettings,
  sidebarLayoutSettings,
  type CardDisplaySettings,
  type SidebarHostValues,
} from "../shared/settings";
import { rowHighlightColors } from "../shared/colors";
import { resolveSidebarTypography, sameThemeFontSizes } from "../shared/typography";
import { DraftRow } from "./draft-row";
import { sidebarDraftBridge, useSidebarDrafts } from "./draft-store";
import { LinkGitHubModal } from "./link-github-modal";
import { SnoozeModal, type SnoozeModalInitialMode } from "./snooze-modal";
import {
  clearWorkspaceWoke,
  hideWorkspace,
  moveToActionWorkspace,
  moveToReviewWorkspace,
  moveWorkspaceInSection,
  requestImmediateGitHubCheck,
  requestRegenerateTitle,
  restoreWorkspaceSidebarSnapshot,
  setManualGitHubTarget,
  settleWorkspace,
  snoozeWorkspaceGitHub,
  snoozeWorkspaceTime,
  toggleAutoSettleWorkspace,
  toggleBabysitWorkspace,
  togglePinWorkspace,
  unhideWorkspace,
  unsettleWorkspace,
  wakeWorkspace,
} from "./workspace-actions";
import { SidebarHoverTracker } from "./hover-tracker";
import { WorkspaceMenuModal } from "./workspace-menu-modal";
import { optimisticMetadata } from "../shared/optimistic-metadata";
import { overlayWorkspaceSnapshot, useOptimisticMetadataVersion, useOverlaidWorkspace } from "./optimistic-workspace";
import { WorkspaceRow, type WorkspaceRowCallbacks } from "./workspace-row";
import {
  getWebHoverEnvironment,
  useShortcutBadgesVisible,
  webHoverProps,
  type MenuAnchorPoint,
} from "./web";

declare function setTimeout(handler: () => void, timeoutMs: number): unknown;
declare function clearTimeout(handle: unknown): void;

const SETTLED_PAGE_SIZE = 10;
const INITIAL_ACTIVE_BATCH = 24;
const ACTIVE_BATCH_STEP = 32;
const EMPTY_REFS: readonly WorkspaceRef[] = Object.freeze([]);

const selectSidebarStateRaw = (ws: PluginWorkspaceSnapshot) => ws.metadata?.[STATE_META_KEY] ?? null;
const selectSnoozeRaw = (ws: PluginWorkspaceSnapshot) => ws.metadata?.[SNOOZE_META_KEY] ?? null;

function sameThemeColors(a: PluginTheme["colors"], b: PluginTheme["colors"]): boolean {
  return (
    a === b ||
    (a.surface0 === b.surface0 &&
      a.surface1 === b.surface1 &&
      a.surface2 === b.surface2 &&
      a.border === b.border &&
      a.foreground === b.foreground &&
      a.foregroundMuted === b.foregroundMuted &&
      a.accent === b.accent &&
      a.accentForeground === b.accentForeground &&
      a.statusSuccess === b.statusSuccess &&
      a.statusWarning === b.statusWarning &&
      a.statusDanger === b.statusDanger)
  );
}

/**
 * Paseo's `toPluginTheme(theme)` allocates a fresh `{ colors, fontSize }` object on every SidebarView render.
 * Stabilizing by color and fontSize values lets `React.memo(WorkspaceRow)` skip unrelated rows when selection changes.
 */
function useStableTheme(theme: PluginTheme): PluginTheme {
  const ref = useRef<PluginTheme>(theme);
  if (
    !sameThemeColors(ref.current.colors, theme.colors) ||
    !sameThemeFontSizes(ref.current.fontSize, theme.fontSize)
  ) {
    ref.current = theme;
  }
  return ref.current;
}

function sameCardDisplay(a: CardDisplaySettings, b: CardDisplaySettings): boolean {
  return (
    a === b ||
    (a.showProjectIcon === b.showProjectIcon &&
      a.showProjectName === b.showProjectName &&
      a.showHostLabel === b.showHostLabel &&
      a.showStatusBadge === b.showStatusBadge &&
      a.showWorkingDuration === b.showWorkingDuration &&
      a.showRelativeAge === b.showRelativeAge &&
      a.showBranch === b.showBranch &&
      a.showPullRequest === b.showPullRequest &&
      a.showPrChecks === b.showPrChecks &&
      a.showDiffStat === b.showDiffStat &&
      a.recedeWorkingRows === b.recedeWorkingRows)
  );
}

/**
 * Stabilizes `cardDisplay` by field values so saving unrelated layout settings
 * (like collapsing/expanding Snoozed, Settled, or Hidden shelves) never
 * re-renders memoized WorkspaceRows in Pinned or Active.
 */
function useStableCardDisplay(cardDisplay: CardDisplaySettings): CardDisplaySettings {
  const ref = useRef<CardDisplaySettings>(cardDisplay);
  if (!sameCardDisplay(ref.current, cardDisplay)) {
    ref.current = cardDisplay;
  }
  return ref.current;
}

export function InboxSidebarView(view: PluginSidebarViewProps) {
  const paseo = usePaseo();
  const toast = useToast();
  const ensureMonitor = useRpc(ensureMonitorRpc);
  const hosts = useHosts();
  const projects = useProjects();
  const layoutSettings = useSettings(sidebarLayoutSettings);
  const hostSettings = useSettings(sidebarHostSettings);
  const draftsSettings = useSettings(sidebarDraftsSettings);
  const draftStore = useSidebarDrafts();
  const stableTheme = useStableTheme(view.theme);

  const layoutValues =
    layoutSettings.status === "ready" ? layoutSettings.values : DEFAULT_LAYOUT_SETTINGS;
  const stableCardDisplay = useStableCardDisplay(layoutValues.cardDisplay);
  const triageShelves = layoutValues.triageShelves;
  const stickyReview = layoutValues.stickyReview;
  const hostValues =
    hostSettings.status === "ready" ? hostSettings.values : DEFAULT_HOST_SETTINGS;

  // Boot the daemon's WorkspaceMonitor once when the sidebar view mounts.
  useEffect(() => {
    void ensureMonitor({}).catch(() => {});
  }, [ensureMonitor]);

  // Serialize per-device draft persistence so rapid edits never conflict on revision.
  const draftsSettingsRef = useRef(draftsSettings);
  draftsSettingsRef.current = draftsSettings;
  const pendingDraftsSaveRef = useRef<readonly SidebarDraft[] | null>(null);
  const isSavingDraftsRef = useRef(false);

  const flushPendingDraftsSave = useCallback(() => {
    if (isSavingDraftsRef.current) return;
    const next = pendingDraftsSaveRef.current;
    const current = draftsSettingsRef.current;
    if (!next || current.status !== "ready") return;
    pendingDraftsSaveRef.current = null;
    isSavingDraftsRef.current = true;
    void current
      .save({ drafts: [...next] }, current.revision)
      .catch(() => {})
      .finally(() => {
        isSavingDraftsRef.current = false;
        if (pendingDraftsSaveRef.current) {
          setTimeout(flushPendingDraftsSave, 0);
        }
      });
  }, []);

  useEffect(() => {
    if (draftsSettings.status !== "ready") return;
    sidebarDraftBridge.bindPersistence(draftsSettings.values.drafts, (nextDrafts) => {
      pendingDraftsSaveRef.current = nextDrafts;
      flushPendingDraftsSave();
    });
    flushPendingDraftsSave();
  }, [
    draftsSettings.status,
    draftsSettings.status === "ready" ? draftsSettings.revision : null,
    flushPendingDraftsSave,
  ]);

  useEffect(() => {
    return () => {
      sidebarDraftBridge.bindPersistence(null, null);
    };
  }, []);

  const projectRefByHostAndId = useMemo(() => {
    const map = new Map<string, ProjectRef>();
    for (const ref of projects) {
      map.set(`${ref.hostId}:${ref.id}`, ref);
    }
    return map;
  }, [projects]);
  const projectRefByHostAndIdRef = useRef(projectRefByHostAndId);
  projectRefByHostAndIdRef.current = projectRefByHostAndId;

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [settledLimit, setSettledLimit] = useState(SETTLED_PAGE_SIZE);
  const [activeRenderLimit, setActiveRenderLimit] = useState(INITIAL_ACTIVE_BATCH);
  const [snoozeTarget, setSnoozeTarget] = useState<{
    readonly ref: WorkspaceRef;
    readonly anchor: MenuAnchorPoint | null;
    readonly initialMode: SnoozeModalInitialMode;
  } | null>(null);
  const [menuTarget, setMenuTarget] = useState<{
    readonly ref: WorkspaceRef;
    readonly section: SidebarSection;
    readonly anchor: MenuAnchorPoint | null;
  } | null>(null);
  const [linkTargetRef, setLinkTargetRef] = useState<WorkspaceRef | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const sidebarContainerRef = useRef<ComponentRef<typeof View>>(null);
  const hoverTrackerRef = useRef<SidebarHoverTracker | null>(null);
  if (hoverTrackerRef.current === null) {
    hoverTrackerRef.current = new SidebarHoverTracker(setHoveredKey);
  }

  // Re-run the query when local metadata writes start, land, or roll back.
  const optimisticVersion = useOptimisticMetadataVersion();

  // Single unified collection query: computes all shelves + auxiliary groups in 1 pass & 1 subscription.
  const sidebarQuery = useMemo(
    () =>
      createSidebarWorkspaceQuery({
        nowMs,
        wakeOnAgentAttention: hostValues.wakeOnAgentAttention,
        triageShelves,
        overlay: overlayWorkspaceSnapshot,
      }),
    [nowMs, hostValues.wakeOnAgentAttention, triageShelves, optimisticVersion],
  );
  const groups = useWorkspaces(sidebarQuery);

  const buckets = useMemo(() => {
    let pinned: readonly WorkspaceRef[] = EMPTY_REFS;
    let active: readonly WorkspaceRef[] = EMPTY_REFS;
    let action: readonly WorkspaceRef[] = EMPTY_REFS;
    let review: readonly WorkspaceRef[] = EMPTY_REFS;
    let running: readonly WorkspaceRef[] = EMPTY_REFS;
    let snoozed: readonly WorkspaceRef[] = EMPTY_REFS;
    let settled: readonly WorkspaceRef[] = EMPTY_REFS;
    let hidden: readonly WorkspaceRef[] = EMPTY_REFS;
    let timedSnoozes: readonly WorkspaceRef[] = EMPTY_REFS;
    let titleErrors: readonly WorkspaceRef[] = EMPTY_REFS;
    for (const group of groups) {
      switch (group.key) {
        case "pinned":
          pinned = group.items;
          break;
        case "active":
          active = group.items;
          break;
        case "action":
          action = group.items;
          break;
        case "review":
          review = group.items;
          break;
        case "running":
          running = group.items;
          break;
        case "snoozed":
          snoozed = group.items;
          break;
        case "settled":
          settled = group.items;
          break;
        case "hidden":
          hidden = group.items;
          break;
        case "timed_snooze":
          timedSnoozes = group.items;
          break;
        case "title_error":
          titleErrors = group.items;
          break;
      }
    }
    return {
      pinned,
      active,
      action,
      review,
      running,
      snoozed,
      settled,
      hidden,
      timedSnoozes,
      titleErrors,
    };
  }, [groups]);

  const soonestTimeSnoozeRef = buckets.timedSnoozes[0] ?? null;

  // Progressive initial mount when Active/Review has more rows than fit in the viewport,
  // painting the first screenful immediately and mounting off-screen rows right after.
  const primaryBatchSource = triageShelves ? buckets.review : buckets.active;
  const needsMoreActive = primaryBatchSource.length > activeRenderLimit;
  useEffect(() => {
    if (!needsMoreActive) return;
    const handle = setTimeout(() => {
      setActiveRenderLimit((current) => current + ACTIVE_BATCH_STEP);
    }, 0);
    return () => clearTimeout(handle);
  }, [needsMoreActive, activeRenderLimit]);

  const visiblePrimaryBatch = useMemo(
    () =>
      primaryBatchSource.length > activeRenderLimit
        ? primaryBatchSource.slice(0, activeRenderLimit)
        : primaryBatchSource,
    [primaryBatchSource, activeRenderLimit],
  );

  const hostLabelsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const host of hosts) {
      map.set(host.serverId, host.label);
    }
    return map;
  }, [hosts]);

  // Only show host badge on rows when visible workspaces or drafts span multiple hosts.
  const showHostLabels = useMemo(() => {
    let firstHostId: string | null = null;
    for (const draft of draftStore.drafts) {
      if (firstHostId === null) {
        firstHostId = draft.hostId;
      } else if (draft.hostId !== firstHostId) {
        return true;
      }
    }
    const shelves = [
      buckets.pinned,
      buckets.active,
      buckets.action,
      buckets.review,
      buckets.running,
      buckets.snoozed,
      buckets.settled,
      buckets.hidden,
    ];
    for (const refs of shelves) {
      for (const ref of refs) {
        if (firstHostId === null) {
          firstHostId = ref.hostId;
        } else if (ref.hostId !== firstHostId) {
          return true;
        }
      }
    }
    return false;
  }, [buckets, draftStore.drafts]);

  const layoutSettingsRef = useRef(layoutSettings);
  layoutSettingsRef.current = layoutSettings;

  const toggleShelf = useCallback(
    (shelf: "action" | "review" | "running" | "snoozed" | "settled" | "hidden") => {
      const current = layoutSettingsRef.current;
      if (current.status !== "ready") return;
      void current.save(
        {
          ...current.values,
          collapsedShelves: {
            ...current.values.collapsedShelves,
            [shelf]: !current.values.collapsedShelves[shelf],
          },
        },
        current.revision,
      );
    },
    [],
  );
  const toggleActionShelf = useCallback(() => toggleShelf("action"), [toggleShelf]);
  const toggleReviewShelf = useCallback(() => toggleShelf("review"), [toggleShelf]);
  const toggleRunningShelf = useCallback(() => toggleShelf("running"), [toggleShelf]);
  const toggleSnoozedShelf = useCallback(() => toggleShelf("snoozed"), [toggleShelf]);
  const toggleSettledShelf = useCallback(() => toggleShelf("settled"), [toggleShelf]);
  const toggleHiddenShelf = useCallback(() => toggleShelf("hidden"), [toggleShelf]);

  const actionDepsRef = useRef({
    paseo,
    navigation: view.navigation,
    toast,
    stickyReview,
    wakeOnAgentAttention: hostValues.wakeOnAgentAttention,
  });
  actionDepsRef.current = {
    paseo,
    navigation: view.navigation,
    toast,
    stickyReview,
    wakeOnAgentAttention: hostValues.wakeOnAgentAttention,
  };

  const undoStackRef = useRef<SidebarUndoStack | null>(null);
  if (undoStackRef.current === null) {
    undoStackRef.current = new SidebarUndoStack();
  }

  type SidebarNavTarget =
    | { readonly kind: "draft"; readonly key: string; readonly draft: SidebarDraft }
    | { readonly kind: "workspace"; readonly key: string; readonly ref: WorkspaceRef };

  const shortcutStateRef = useRef<{
    activeWorkspace: WorkspaceRef | null;
    activeKey: string | null;
    activeNavKey: string | null;
    visibleNavTargets: readonly SidebarNavTarget[];
    primaryTargets: readonly WorkspaceRef[];
  }>({
    activeWorkspace: null,
    activeKey: null,
    activeNavKey: null,
    visibleNavTargets: [],
    primaryTargets: EMPTY_REFS,
  });

  const activeSnapshotRef = useRef<PluginWorkspaceSnapshot | null>(null);

  const runAction = useCallback(async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (error) {
      actionDepsRef.current.toast.error(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const readUndoSourceForRef = useCallback((ref: WorkspaceRef) => {
    if (activeSnapshotRef.current?.ref.key === ref.key) {
      const snap = activeSnapshotRef.current;
      return {
        ref: snap.ref,
        title: snap.title ?? snap.name,
        pinnedAt: snap.pinnedAt,
        metadata: snap.metadata,
      };
    }
    const raw = actionDepsRef.current.paseo.workspaces.ref(ref).current();
    if (!raw) return null;
    return {
      ref,
      title: raw.title ?? raw.name,
      pinnedAt: raw.pinnedAt ?? null,
      metadata: optimisticMetadata.apply(ref.key, raw.metadata) ?? raw.metadata,
    };
  }, []);

  const readCurrentPinnedForRef = useCallback(
    async (ref: WorkspaceRef): Promise<boolean | undefined> => {
      if (activeSnapshotRef.current?.ref.key === ref.key) {
        return activeSnapshotRef.current.pinnedAt !== null;
      }
      const handle = actionDepsRef.current.paseo.workspaces.ref(ref);
      const raw = handle.current() ?? (await handle.refresh().catch(() => null));
      return raw ? raw.pinnedAt !== null : undefined;
    },
    [],
  );

  const loadActiveOverlaidSnapshot = useCallback(
    async (ref: WorkspaceRef): Promise<PluginWorkspaceSnapshot | null> => {
      if (activeSnapshotRef.current?.ref.key === ref.key) {
        return overlayWorkspaceSnapshot(activeSnapshotRef.current);
      }
      const handle = actionDepsRef.current.paseo.workspaces.ref(ref);
      const raw = handle.current() ?? (await handle.refresh().catch(() => null));
      if (!raw) return null;
      const metadata = optimisticMetadata.apply(ref.key, raw.metadata) ?? raw.metadata;
      return {
        ref,
        id: raw.id,
        hostId: ref.hostId,
        name: raw.name,
        title: raw.title,
        branch: raw.branch,
        directory: raw.workspaceDirectory,
        pinnedAt: raw.pinnedAt,
        indicator: "idle",
        lastPromptAt: null,
        metadata,
      } as unknown as PluginWorkspaceSnapshot;
    },
    [],
  );

  const planNextAfterLeavingPrimary = useCallback((ref: WorkspaceRef): WorkspaceRef | null => {
    if (ref.key !== shortcutStateRef.current.activeKey) return null;
    return resolveNextWorkspaceAfterLeavingPrimary(
      shortcutStateRef.current.primaryTargets,
      ref.key,
    );
  }, []);

  const recordUndoSnapshot = useCallback(
    (
      snapshot: {
        readonly ref: WorkspaceRef;
        readonly title: string | null;
        readonly name?: string;
        readonly pinnedAt: string | null | undefined;
        readonly metadata?: Readonly<Record<string, unknown>> | null;
      } | null,
      actionLabel: string,
      navigateBackOnUndo = false,
    ) => {
      if (!snapshot) return;
      undoStackRef.current?.push({
        ref: snapshot.ref,
        title: snapshot.title ?? snapshot.name ?? snapshot.ref.id,
        actionLabel,
        previousPinned: snapshot.pinnedAt !== null,
        previousState: readSidebarState(snapshot.metadata),
        previousSnooze: readWorkspaceSnooze(snapshot.metadata),
        previousBabysit: snapshot.metadata?.[BABYSIT_META_KEY] ?? null,
        navigateBackOnUndo,
        recordedAtMs: Date.now(),
      });
    },
    [],
  );

  // Permanently stable row callbacks so memoized WorkspaceRows never re-render on unrelated updates.
  const callbacks = useMemo<WorkspaceRowCallbacks>(
    () => ({
      onOpen: (ref, state) => {
        if (state.woke && !actionDepsRef.current.stickyReview) {
          void clearWorkspaceWoke(actionDepsRef.current.paseo, ref, state).catch(() => {});
        }
        actionDepsRef.current.navigation.openWorkspace(ref);
      },
      onMoveToAction: (ref, isPinned, state) => {
        void runAction(async () => {
          const before = readUndoSourceForRef(ref);
          await moveToActionWorkspace(actionDepsRef.current.paseo, ref, isPinned, state);
          recordUndoSnapshot(before, "Moved to Action");
        });
      },
      onMoveToReview: (ref, state) => {
        void runAction(async () => {
          const before = readUndoSourceForRef(ref);
          await moveToReviewWorkspace(actionDepsRef.current.paseo, ref, state);
          recordUndoSnapshot(before, "Moved to Review");
        });
      },
      onSnooze: (ref, anchor) => setSnoozeTarget({ ref, anchor, initialMode: "menu" }),
      onWake: (ref, state) => {
        void runAction(async () => {
          const before = readUndoSourceForRef(ref);
          await wakeWorkspace(actionDepsRef.current.paseo, ref, state);
          recordUndoSnapshot(before, "Woke");
        });
      },
      onSettle: (ref, isPinned, state) => {
        void runAction(async () => {
          const before = readUndoSourceForRef(ref);
          const nextRef = planNextAfterLeavingPrimary(ref);
          await settleWorkspace(actionDepsRef.current.paseo, ref, isPinned, state);
          recordUndoSnapshot(before, "Settled", nextRef !== null);
          if (nextRef) {
            actionDepsRef.current.navigation.openWorkspace(nextRef);
          }
        });
      },
      onUnsettle: (ref, state) => {
        void runAction(async () => {
          const before = readUndoSourceForRef(ref);
          await unsettleWorkspace(actionDepsRef.current.paseo, ref, state);
          recordUndoSnapshot(before, "Un-settled");
        });
      },
      onUnhide: (ref, state) => {
        void runAction(async () => {
          const before = readUndoSourceForRef(ref);
          await unhideWorkspace(actionDepsRef.current.paseo, ref, state);
          recordUndoSnapshot(before, "Unhid");
        });
      },
      onOpenMenu: (ref, section, anchor) => setMenuTarget({ ref, section, anchor }),
      onRowNode: (key, node) => {
        hoverTrackerRef.current?.registerRowNode(key, node);
      },
    }),
    [planNextAfterLeavingPrimary, readUndoSourceForRef, recordUndoSnapshot, runAction],
  );

  const { colors } = stableTheme;
  const typography = useMemo(
    () => resolveSidebarTypography(stableTheme.fontSize),
    [stableTheme.fontSize],
  );
  const activeWorkspace = view.active.workspace;
  const activeKey = activeWorkspace?.key ?? null;
  const hasOpenModal = snoozeTarget !== null || menuTarget !== null || linkTargetRef !== null;

  useEffect(() => {
    sidebarDraftBridge.setActiveWorkspaceKey(activeKey);
  }, [activeKey]);

  useEffect(() => {
    if (Platform.OS !== "web" || view.layout.compact) {
      hoverTrackerRef.current?.clearHover();
      return;
    }
    const tracker = hoverTrackerRef.current;
    const container = sidebarContainerRef.current;
    if (!tracker || !container) return;
    const { win, doc } = getWebHoverEnvironment();
    return tracker.attach(container, win, doc);
  }, [view.layout.compact]);

  useLayoutEffect(() => {
    if (Platform.OS !== "web") return;
    hoverTrackerRef.current?.syncAfterLayout(view.layout.compact || hasOpenModal);
  }, [
    groups,
    optimisticVersion,
    layoutValues.collapsedShelves,
    triageShelves,
    settledLimit,
    activeRenderLimit,
    stableCardDisplay,
    activeKey,
    view.layout.compact,
    hasOpenModal,
  ]);

  const activeActionRef = activeKey
    ? (buckets.action.find((ref) => ref.key === activeKey) ?? null)
    : null;
  const activeReviewRef = activeKey
    ? (buckets.review.find((ref) => ref.key === activeKey) ?? null)
    : null;
  const activeRunningRef = activeKey
    ? (buckets.running.find((ref) => ref.key === activeKey) ?? null)
    : null;
  const activeSnoozedRef = activeKey
    ? (buckets.snoozed.find((ref) => ref.key === activeKey) ?? null)
    : null;
  const activeSettledRef = activeKey
    ? (buckets.settled.find((ref) => ref.key === activeKey) ?? null)
    : null;
  const activeHiddenRef = activeKey
    ? (buckets.hidden.find((ref) => ref.key === activeKey) ?? null)
    : null;

  const visibleSettledBase = useMemo(
    () => buckets.settled.slice(0, settledLimit),
    [buckets.settled, settledLimit],
  );
  const visibleSettled = useMemo(
    () =>
      activeSettledRef && !visibleSettledBase.some((ref) => ref.key === activeSettledRef.key)
        ? [...visibleSettledBase, activeSettledRef]
        : visibleSettledBase,
    [visibleSettledBase, activeSettledRef],
  );
  const remainingSettled = Math.max(0, buckets.settled.length - visibleSettled.length);

  const visibleShortcutTargets = useMemo(
    () =>
      buildVisibleShortcutTargets({
        buckets,
        visiblePrimaryBatch,
        visibleSettled,
        triageShelves,
        collapsedShelves: layoutValues.collapsedShelves,
        activeKey,
      }),
    [buckets, visiblePrimaryBatch, visibleSettled, triageShelves, layoutValues.collapsedShelves, activeKey],
  );

  const visibleNavTargets = useMemo<readonly SidebarNavTarget[]>(() => {
    const out: SidebarNavTarget[] = [];
    for (const draft of draftStore.drafts) {
      out.push({ kind: "draft", key: draftTargetKey(draft.id), draft });
    }
    for (const ref of visibleShortcutTargets) {
      out.push({ kind: "workspace", key: ref.key, ref });
    }
    return out;
  }, [draftStore.drafts, visibleShortcutTargets]);

  const activeNavKey =
    draftStore.isNewWorkspaceVisible && draftStore.activeDraftId
      ? draftTargetKey(draftStore.activeDraftId)
      : activeKey;

  const showShortcutBadges = useShortcutBadgesVisible(!view.layout.compact && !hasOpenModal);
  const shortcutNumberByKey = useMemo(() => {
    if (!showShortcutBadges) return null;
    const map = new Map<string, number>();
    const limit = Math.min(9, visibleNavTargets.length);
    for (let index = 0; index < limit; index += 1) {
      map.set(visibleNavTargets[index]!.key, index + 1);
    }
    return map;
  }, [showShortcutBadges, visibleNavTargets]);

  const primaryShelfTargets = useMemo(
    () =>
      buildPrimaryShelfTargets({
        buckets,
        triageShelves,
        collapsedShelves: layoutValues.collapsedShelves,
        activeKey,
      }),
    [buckets, triageShelves, layoutValues.collapsedShelves, activeKey],
  );

  shortcutStateRef.current = {
    activeWorkspace,
    activeKey,
    activeNavKey,
    visibleNavTargets,
    primaryTargets: primaryShelfTargets,
  };

  // Activate the Better Sidebar scope while mounted (and no modal is open) so scoped
  // keybindings walk Better Sidebar's shelf order and overtake Paseo's default sidebar keys.
  const sidebarScope = useActionScope(SIDEBAR_SCOPE_NAME, { active: !hasOpenModal });

  const handleOpenDraft = useCallback((draft: SidebarDraft) => {
    const result = sidebarDraftBridge.requestRestore(draft);
    if (result.status === "restored-live") {
      if (result.targetMismatch) {
        actionDepsRef.current.toast.show(
          'Restored draft — switch project to "No project" if needed',
          { durationMs: 4000 },
        );
      }
      return;
    }

    if (draft.projectId) {
      const projectRef = projectRefByHostAndIdRef.current.get(
        `${draft.hostId}:${draft.projectId}`,
      );
      if (projectRef) {
        actionDepsRef.current.navigation.openProject(projectRef);
        return;
      }
      actionDepsRef.current.toast.error(
        `Project "${draft.projectName ?? draft.projectId}" is unavailable (host may be offline).`,
      );
      return;
    }

    void openExternalUrl("paseo://new").catch(() => {
      actionDepsRef.current.toast.show(
        "Press Ctrl+N to open New Workspace and restore this draft",
        { durationMs: 4500 },
      );
    });
  }, []);

  const handleDiscardDraft = useCallback((draftId: string) => {
    const discarded = sidebarDraftBridge.discardDraft(draftId);
    if (!discarded) return;
    undoStackRef.current?.push({
      kind: "draft-discard",
      draft: discarded,
      actionLabel: "Discarded draft",
      recordedAtMs: Date.now(),
    });
    const label = formatDraftPreview(discarded.prompt).slice(0, 48);
    actionDepsRef.current.toast.show(`Discarded draft "${label}"`, { durationMs: 4500 });
  }, []);

  const openNavTarget = useCallback(
    (target: SidebarNavTarget) => {
      if (target.kind === "draft") {
        handleOpenDraft(target.draft);
      } else {
        actionDepsRef.current.navigation.openWorkspace(target.ref);
      }
    },
    [handleOpenDraft],
  );

  const handleNavigateAdjacent = useCallback(
    (direction: -1 | 1) => {
      const { visibleNavTargets: targets, activeNavKey: currentKey } = shortcutStateRef.current;
      const target = resolveAdjacentWorkspace(targets, currentKey, direction);
      if (target) {
        openNavTarget(target);
      }
    },
    [openNavTarget],
  );

  const handleJumpIndex = useCallback(
    (oneBasedIndex: number) => {
      const { visibleNavTargets: targets, activeNavKey: currentKey } = shortcutStateRef.current;
      const target = resolveWorkspaceByIndex(targets, oneBasedIndex);
      if (target && target.key !== currentKey) {
        openNavTarget(target);
      }
    },
    [openNavTarget],
  );

  useActionHandler(
    SIDEBAR_ACTION_IDS.previousWorkspace,
    () => handleNavigateAdjacent(-1),
    { scope: sidebarScope },
  );
  useActionHandler(
    SIDEBAR_ACTION_IDS.nextWorkspace,
    () => handleNavigateAdjacent(1),
    { scope: sidebarScope },
  );
  useActionHandler(SIDEBAR_JUMP_ACTION_IDS[0], () => handleJumpIndex(1), { scope: sidebarScope });
  useActionHandler(SIDEBAR_JUMP_ACTION_IDS[1], () => handleJumpIndex(2), { scope: sidebarScope });
  useActionHandler(SIDEBAR_JUMP_ACTION_IDS[2], () => handleJumpIndex(3), { scope: sidebarScope });
  useActionHandler(SIDEBAR_JUMP_ACTION_IDS[3], () => handleJumpIndex(4), { scope: sidebarScope });
  useActionHandler(SIDEBAR_JUMP_ACTION_IDS[4], () => handleJumpIndex(5), { scope: sidebarScope });
  useActionHandler(SIDEBAR_JUMP_ACTION_IDS[5], () => handleJumpIndex(6), { scope: sidebarScope });
  useActionHandler(SIDEBAR_JUMP_ACTION_IDS[6], () => handleJumpIndex(7), { scope: sidebarScope });
  useActionHandler(SIDEBAR_JUMP_ACTION_IDS[7], () => handleJumpIndex(8), { scope: sidebarScope });
  useActionHandler(SIDEBAR_JUMP_ACTION_IDS[8], () => handleJumpIndex(9), { scope: sidebarScope });

  useActionHandler(
    SIDEBAR_ACTION_IDS.toggleSettle,
    () => {
      const targetRef = shortcutStateRef.current.activeWorkspace;
      if (!targetRef) return { handled: false } as const;
      return runAction(async () => {
        const snapshot = await loadActiveOverlaidSnapshot(targetRef);
        if (!snapshot) return;
        const state = readSidebarState(snapshot.metadata);
        const snooze = readWorkspaceSnooze(snapshot.metadata);
        const title = snapshot.title ?? snapshot.name;
        const decision = resolveToggleSettleDecision({
          snapshot,
          state,
          snooze,
          nowMs: Date.now(),
          wakeOnAgentAttention: actionDepsRef.current.wakeOnAgentAttention,
        });
        if (decision === "wake") {
          await wakeWorkspace(actionDepsRef.current.paseo, snapshot.ref, state);
          recordUndoSnapshot(snapshot, "Woke");
          actionDepsRef.current.toast.show(`Woke "${title}"`, { durationMs: 4500 });
          return;
        }
        if (decision === "unsettle") {
          await unsettleWorkspace(actionDepsRef.current.paseo, snapshot.ref, state);
          recordUndoSnapshot(snapshot, "Un-settled");
          actionDepsRef.current.toast.show(`Un-settled "${title}"`, { durationMs: 4500 });
          return;
        }
        const nextRef = planNextAfterLeavingPrimary(snapshot.ref);
        await settleWorkspace(
          actionDepsRef.current.paseo,
          snapshot.ref,
          snapshot.pinnedAt !== null,
          state,
        );
        recordUndoSnapshot(snapshot, "Settled", nextRef !== null);
        if (nextRef) {
          actionDepsRef.current.navigation.openWorkspace(nextRef);
        }
        actionDepsRef.current.toast.show(`Settled "${title}"`, { durationMs: 4500 });
      });
    },
    { scope: sidebarScope },
  );

  useActionHandler(
    SIDEBAR_ACTION_IDS.togglePin,
    () => {
      const targetRef = shortcutStateRef.current.activeWorkspace;
      if (!targetRef) return { handled: false } as const;
      return runAction(async () => {
        const snapshot = await loadActiveOverlaidSnapshot(targetRef);
        if (!snapshot) return;
        const state = readSidebarState(snapshot.metadata);
        const wasPinned = snapshot.pinnedAt !== null;
        const title = snapshot.title ?? snapshot.name;
        await togglePinWorkspace(actionDepsRef.current.paseo, snapshot.ref, wasPinned, state);
        const label = wasPinned ? "Unpinned" : "Pinned";
        recordUndoSnapshot(snapshot, label);
        actionDepsRef.current.toast.show(`${label} "${title}"`, { durationMs: 4500 });
      });
    },
    { scope: sidebarScope },
  );

  useActionHandler(
    SIDEBAR_ACTION_IDS.toggleHide,
    () => {
      const targetRef = shortcutStateRef.current.activeWorkspace;
      if (!targetRef) return { handled: false } as const;
      return runAction(async () => {
        const snapshot = await loadActiveOverlaidSnapshot(targetRef);
        if (!snapshot) return;
        const state = readSidebarState(snapshot.metadata);
        const title = snapshot.title ?? snapshot.name;
        if (state.hidden) {
          await unhideWorkspace(actionDepsRef.current.paseo, snapshot.ref, state);
          recordUndoSnapshot(snapshot, "Unhid");
          actionDepsRef.current.toast.show(`Unhid "${title}"`, { durationMs: 4500 });
          return;
        }
        const nextRef = planNextAfterLeavingPrimary(snapshot.ref);
        await hideWorkspace(
          actionDepsRef.current.paseo,
          snapshot.ref,
          snapshot.pinnedAt !== null,
          state,
        );
        recordUndoSnapshot(snapshot, "Hid", nextRef !== null);
        if (nextRef) {
          actionDepsRef.current.navigation.openWorkspace(nextRef);
        }
        actionDepsRef.current.toast.show(`Hid "${title}"`, { durationMs: 4500 });
      });
    },
    { scope: sidebarScope },
  );

  useActionHandler(
    SIDEBAR_ACTION_IDS.toggleAction,
    () => {
      const targetRef = shortcutStateRef.current.activeWorkspace;
      if (!targetRef) return { handled: false } as const;
      return runAction(async () => {
        const snapshot = await loadActiveOverlaidSnapshot(targetRef);
        if (!snapshot) return;
        const state = readSidebarState(snapshot.metadata);
        const title = snapshot.title ?? snapshot.name;
        if (state.action) {
          await moveToReviewWorkspace(actionDepsRef.current.paseo, snapshot.ref, state);
          recordUndoSnapshot(snapshot, "Moved to Review");
          actionDepsRef.current.toast.show(`Moved "${title}" to Review`, { durationMs: 4500 });
          return;
        }
        await moveToActionWorkspace(
          actionDepsRef.current.paseo,
          snapshot.ref,
          snapshot.pinnedAt !== null,
          state,
        );
        recordUndoSnapshot(snapshot, "Moved to Action");
        actionDepsRef.current.toast.show(`Moved "${title}" to Action`, { durationMs: 4500 });
      });
    },
    { scope: sidebarScope },
  );

  useActionHandler(
    SIDEBAR_ACTION_IDS.undoLastAction,
    () => {
      const entry = undoStackRef.current?.pop(Date.now()) ?? null;
      if (!entry) {
        actionDepsRef.current.toast.show("Nothing to undo", { durationMs: 2500 });
        return;
      }
      if (entry.kind === "draft-discard") {
        sidebarDraftBridge.restoreDiscardedDraft(entry.draft);
        const label = formatDraftPreview(entry.draft.prompt).slice(0, 48);
        actionDepsRef.current.toast.show(`Restored draft "${label}"`, { durationMs: 4000 });
        return;
      }
      return runAction(async () => {
        const currentPinned = await readCurrentPinnedForRef(entry.ref);
        await restoreWorkspaceSidebarSnapshot(
          actionDepsRef.current.paseo,
          entry.ref,
          entry,
          currentPinned,
        );
        if (entry.navigateBackOnUndo) {
          actionDepsRef.current.navigation.openWorkspace(entry.ref);
        }
        actionDepsRef.current.toast.show(`Undid: ${entry.actionLabel} "${entry.title}"`, {
          durationMs: 4000,
        });
      });
    },
    { scope: sidebarScope },
  );

  const hasBelowPinned = triageShelves
    ? buckets.action.length > 0 || buckets.review.length > 0 || buckets.running.length > 0
    : buckets.active.length > 0;
  const hasPrimaryWorkspaces = buckets.pinned.length > 0 || hasBelowPinned;

  const renderRow = (ref: WorkspaceRef, section: SidebarSection) => (
    <WorkspaceRow
      key={ref.key}
      reference={ref}
      section={section}
      isSelected={activeKey === ref.key}
      isHovered={hoveredKey === ref.key}
      compact={view.layout.compact}
      theme={stableTheme}
      hostLabel={showHostLabels ? (hostLabelsById.get(ref.hostId) ?? null) : null}
      cardDisplay={stableCardDisplay}
      triageShelves={triageShelves}
      stickyReview={stickyReview}
      babysitByDefault={hostValues.babysitByDefault}
      shortcutNumber={shortcutNumberByKey?.get(ref.key) ?? null}
      callbacks={callbacks}
    />
  );

  return (
    <View ref={sidebarContainerRef} style={{ flex: 1 }}>
      {/* Targeted lightweight background observers (active workspace, 1 timer, title errors) */}
      {soonestTimeSnoozeRef ? (
        <SnoozeWakeScheduler reference={soonestTimeSnoozeRef} nowMs={nowMs} onWake={setNowMs} />
      ) : null}
      {activeWorkspace ? (
        <ActiveSnapshotObserver reference={activeWorkspace} snapshotRef={activeSnapshotRef} />
      ) : null}
      {activeWorkspace && !stickyReview ? (
        <ActiveWokeClearer reference={activeWorkspace} paseo={paseo} />
      ) : null}
      {draftStore.drafts.length > 0 ? (
        <DraftSubmissionWatcher drafts={draftStore.drafts} paseo={paseo} />
      ) : null}
      <TitleErrorToaster refs={buckets.titleErrors} toast={toast} />

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingVertical: 6 }}>
        {/* 0. Saved New Workspace Drafts (amber T3-style cards at top) */}
        {draftStore.drafts.length > 0 ? (
          <View style={{ marginBottom: 4 }}>
            {draftStore.drafts.map((draft) => {
              const projectRef = draft.projectId
                ? (projectRefByHostAndId.get(`${draft.hostId}:${draft.projectId}`) ?? null)
                : null;
              const draftKey = draftTargetKey(draft.id);
              return (
                <DraftRow
                  key={draft.id}
                  draft={draft}
                  projectRef={projectRef}
                  hostLabel={
                    showHostLabels
                      ? (hostLabelsById.get(draft.hostId) ?? (draft.hostLabel || null))
                      : null
                  }
                  isSelected={
                    draftStore.isNewWorkspaceVisible && draftStore.activeDraftId === draft.id
                  }
                  compact={view.layout.compact}
                  theme={stableTheme}
                  shortcutNumber={shortcutNumberByKey?.get(draftKey) ?? null}
                  onOpen={handleOpenDraft}
                  onDiscard={handleDiscardDraft}
                />
              );
            })}
          </View>
        ) : null}

        {/* 1. Pinned (no header, subtle bottom divider when followed by primary shelves) */}
        {buckets.pinned.map((ref) => renderRow(ref, "pinned"))}
        {buckets.pinned.length > 0 && hasBelowPinned ? (
          <View
            style={{
              height: 1,
              backgroundColor: colors.border,
              marginHorizontal: 12,
              marginVertical: 6,
            }}
          />
        ) : null}

        {triageShelves ? (
          <>
            {/* 2a. Action (explicitly flagged items needing user action) */}
            {buckets.action.length > 0 ? (
              <View style={{ marginTop: buckets.pinned.length > 0 ? 2 : 0 }}>
                <ShelfHeader
                  title="Action"
                  count={buckets.action.length}
                  collapsed={layoutValues.collapsedShelves.action}
                  color={colors.foregroundMuted}
                  theme={stableTheme}
                  onPress={toggleActionShelf}
                />
                {layoutValues.collapsedShelves.action
                  ? activeActionRef
                    ? renderRow(activeActionRef, "action")
                    : null
                  : buckets.action.map((ref) => renderRow(ref, "action"))}
              </View>
            ) : null}

            {/* 2b. Review (finished, woken, needs input, failed, or untriaged workspaces) */}
            {buckets.review.length > 0 ? (
              <View
                style={{
                  marginTop:
                    buckets.action.length > 0 ? 8 : buckets.pinned.length > 0 ? 2 : 0,
                }}
              >
                <ShelfHeader
                  title="Review"
                  count={buckets.review.length}
                  collapsed={layoutValues.collapsedShelves.review}
                  color={colors.foregroundMuted}
                  theme={stableTheme}
                  onPress={toggleReviewShelf}
                />
                {layoutValues.collapsedShelves.review
                  ? activeReviewRef
                    ? renderRow(activeReviewRef, "review")
                    : null
                  : visiblePrimaryBatch.map((ref) => renderRow(ref, "review"))}
              </View>
            ) : null}

            {/* 2c. Running (actively working or waiting agents) */}
            {buckets.running.length > 0 ? (
              <View
                style={{
                  marginTop:
                    buckets.action.length > 0 || buckets.review.length > 0
                      ? 8
                      : buckets.pinned.length > 0
                        ? 2
                        : 0,
                }}
              >
                <ShelfHeader
                  title="Running"
                  count={buckets.running.length}
                  collapsed={layoutValues.collapsedShelves.running}
                  color={colors.foregroundMuted}
                  theme={stableTheme}
                  onPress={toggleRunningShelf}
                />
                {layoutValues.collapsedShelves.running
                  ? activeRunningRef
                    ? renderRow(activeRunningRef, "running")
                    : null
                  : buckets.running.map((ref) => renderRow(ref, "running"))}
              </View>
            ) : null}

            {!hasPrimaryWorkspaces ? (
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: typography.bodySize,
                  lineHeight: typography.bodyLineHeight,
                  paddingHorizontal: 14,
                  paddingVertical: 14,
                }}
              >
                All clear — nothing to review.
              </Text>
            ) : null}
          </>
        ) : (
          <>
            {/* 2. Active (the default inbox) */}
            {visiblePrimaryBatch.map((ref) => renderRow(ref, "active"))}
            {!hasPrimaryWorkspaces ? (
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: typography.bodySize,
                  lineHeight: typography.bodyLineHeight,
                  paddingHorizontal: 14,
                  paddingVertical: 14,
                }}
              >
                All clear — no active workspaces.
              </Text>
            ) : null}
          </>
        )}

        {/* 3. Snoozed (collapsible shelf; keeps currently open row visible when collapsed) */}
        {buckets.snoozed.length > 0 ? (
          <View style={{ marginTop: 8 }}>
            <ShelfHeader
              title="Snoozed"
              count={buckets.snoozed.length}
              collapsed={layoutValues.collapsedShelves.snoozed}
              color={colors.foregroundMuted}
              theme={stableTheme}
              onPress={toggleSnoozedShelf}
            />
            {layoutValues.collapsedShelves.snoozed
              ? activeSnoozedRef
                ? renderRow(activeSnoozedRef, "snoozed")
                : null
              : buckets.snoozed.map((ref) => renderRow(ref, "snoozed"))}
          </View>
        ) : null}

        {/* 4. Settled (collapsible, paged shelf; keeps currently open row visible when collapsed) */}
        {buckets.settled.length > 0 ? (
          <View style={{ marginTop: 8 }}>
            <ShelfHeader
              title="Settled"
              count={buckets.settled.length}
              collapsed={layoutValues.collapsedShelves.settled}
              color={colors.foregroundMuted}
              theme={stableTheme}
              onPress={toggleSettledShelf}
            />
            {layoutValues.collapsedShelves.settled ? (
              activeSettledRef ? (
                renderRow(activeSettledRef, "settled")
              ) : null
            ) : (
              <>
                {visibleSettled.map((ref) => renderRow(ref, "settled"))}
                {remainingSettled > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setSettledLimit((n) => n + SETTLED_PAGE_SIZE)}
                    style={{ paddingHorizontal: 14, paddingVertical: 8 }}
                  >
                    <Text
                      style={{
                        color: colors.foregroundMuted,
                        fontSize: typography.captionSize,
                        lineHeight: typography.captionLineHeight,
                      }}
                    >
                      Show {Math.min(SETTLED_PAGE_SIZE, remainingSettled)} more ({remainingSettled}{" "}
                      remaining)
                    </Text>
                  </Pressable>
                ) : null}
              </>
            )}
          </View>
        ) : null}

        {/* 5. Hidden (collapsible shelf for long-running background threads) */}
        {buckets.hidden.length > 0 ? (
          <View style={{ marginTop: 8 }}>
            <ShelfHeader
              title="Hidden"
              count={buckets.hidden.length}
              collapsed={layoutValues.collapsedShelves.hidden}
              color={colors.foregroundMuted}
              theme={stableTheme}
              onPress={toggleHiddenShelf}
            />
            {layoutValues.collapsedShelves.hidden
              ? activeHiddenRef
                ? renderRow(activeHiddenRef, "hidden")
                : null
              : buckets.hidden.map((ref) => renderRow(ref, "hidden"))}
          </View>
        ) : null}
      </ScrollView>

      {/* Modals mount lazily only when opened so startup pays zero modal mount cost */}
      {snoozeTarget ? (
        <SnoozeModalHost
          target={snoozeTarget}
          compact={view.layout.compact}
          hostValues={hostValues}
          theme={stableTheme}
          paseo={paseo}
          navigation={view.navigation}
          runAction={runAction}
          recordUndo={recordUndoSnapshot}
          planNextAfterLeavingPrimary={planNextAfterLeavingPrimary}
          onClose={() => setSnoozeTarget(null)}
        />
      ) : null}

      {menuTarget ? (
        <WorkspaceMenuModalHost
          target={menuTarget}
          sectionRefs={
            menuTarget.section === "pinned"
              ? buckets.pinned
              : menuTarget.section === "active"
                ? buckets.active
                : menuTarget.section === "action"
                  ? buckets.action
                  : menuTarget.section === "review"
                    ? buckets.review
                    : EMPTY_REFS
          }
          triageShelves={triageShelves}
          compact={view.layout.compact}
          hostValues={hostValues}
          theme={stableTheme}
          paseo={paseo}
          navigation={view.navigation}
          toast={toast}
          runAction={runAction}
          recordUndo={recordUndoSnapshot}
          planNextAfterLeavingPrimary={planNextAfterLeavingPrimary}
          onClose={() => setMenuTarget(null)}
          onOpenSnooze={(ref, initialMode) =>
            setSnoozeTarget({ ref, anchor: null, initialMode })
          }
          onOpenLinkModal={(ref) => setLinkTargetRef(ref)}
        />
      ) : null}

      {linkTargetRef ? (
        <LinkGitHubModalHost
          targetRef={linkTargetRef}
          theme={stableTheme}
          paseo={paseo}
          toast={toast}
          onClose={() => setLinkTargetRef(null)}
        />
      ) : null}
    </View>
  );
}

/**
 * Schedules a single setTimeout for the single soonest-expiring time snooze.
 */
const SnoozeWakeScheduler = memo(function SnoozeWakeScheduler({
  reference,
  nowMs,
  onWake,
}: {
  readonly reference: WorkspaceRef;
  readonly nowMs: number;
  readonly onWake: (nextNowMs: number) => void;
}) {
  const snoozeRaw = useOverlaidWorkspace(reference, selectSnoozeRaw);
  const snooze = parseWorkspaceSnoozeValue(snoozeRaw);
  const untilMs = snooze?.snoozedUntil ? Date.parse(snooze.snoozedUntil) : Number.NaN;

  useEffect(() => {
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) return;
    const delayMs = Math.max(250, Math.min(60 * 60_000, untilMs - Date.now() + 250));
    const handle = setTimeout(() => onWake(Date.now()), delayMs);
    return () => clearTimeout(handle);
  }, [untilMs, nowMs, onWake]);

  return null;
});

/**
 * Keeps a ref to the currently active workspace's live overlaid snapshot without re-rendering
 * the full sidebar when only that workspace updates.
 */
const ActiveSnapshotObserver = memo(function ActiveSnapshotObserver({
  reference,
  snapshotRef,
}: {
  readonly reference: WorkspaceRef;
  readonly snapshotRef: { current: PluginWorkspaceSnapshot | null };
}) {
  const snapshot = useOverlaidWorkspace(reference);
  snapshotRef.current = snapshot;
  const submittedOriginId =
    typeof snapshot?.metadata?.[DRAFT_ORIGIN_META_KEY] === "string"
      ? (snapshot.metadata[DRAFT_ORIGIN_META_KEY] as string)
      : null;

  useEffect(() => {
    if (submittedOriginId) {
      sidebarDraftBridge.markDraftSubmitted(submittedOriginId);
    }
  }, [submittedOriginId]);

  useEffect(() => {
    snapshotRef.current = snapshot;
    return () => {
      if (snapshotRef.current?.ref.key === reference.key) {
        snapshotRef.current = null;
      }
    };
  }, [reference.key, snapshot, snapshotRef]);
  return null;
});

/**
 * Watches for any newly created workspace carrying a saved draft's origin ID (including
 * background submissions when the user clicked away before creation finished) and clears
 * the corresponding draft automatically. Mounted only while saved drafts exist.
 */
const DraftSubmissionWatcher = memo(function DraftSubmissionWatcher({
  drafts,
  paseo,
}: {
  readonly drafts: readonly SidebarDraft[];
  readonly paseo: ReturnType<typeof usePaseo>;
}) {
  const draftIdsKey = drafts.map((d) => d.id).join("\0");
  const matchedRefs = useWorkspaces(
    useMemo(() => {
      const idSet = new Set(drafts.map((d) => d.id));
      return {
        where: (ws: PluginWorkspaceSnapshot) => {
          const origin = ws.metadata?.[DRAFT_ORIGIN_META_KEY];
          return typeof origin === "string" && idSet.has(origin);
        },
      };
    }, [draftIdsKey]),
  );

  useEffect(() => {
    for (const ref of matchedRefs) {
      const current = paseo.workspaces.ref(ref).current();
      const origin = current?.metadata?.[DRAFT_ORIGIN_META_KEY];
      if (typeof origin === "string") {
        sidebarDraftBridge.markDraftSubmitted(origin);
      }
    }
  }, [matchedRefs, paseo]);

  return null;
});

/**
 * Clears the woke badge if the user switches to a woken workspace from outside the sidebar.
 */
const ActiveWokeClearer = memo(function ActiveWokeClearer({
  reference,
  paseo,
}: {
  readonly reference: WorkspaceRef;
  readonly paseo: ReturnType<typeof usePaseo>;
}) {
  const stateRaw = useOverlaidWorkspace(reference, selectSidebarStateRaw);
  const state = parseSidebarStateValue(stateRaw);

  useEffect(() => {
    if (state.woke) {
      void clearWorkspaceWoke(paseo, reference, state).catch(() => {});
    }
  }, [paseo, reference, state]);

  return null;
});

/**
 * Toasts new title-regeneration failures once while ignoring pre-existing errors on mount.
 */
const TitleErrorToaster = memo(function TitleErrorToaster({
  refs,
  toast,
}: {
  readonly refs: ReadonlyArray<WorkspaceRef>;
  readonly toast: ReturnType<typeof useToast>;
}) {
  const initialKeysRef = useRef<Set<string> | null>(null);
  if (initialKeysRef.current === null) {
    initialKeysRef.current = new Set(refs.map((r) => r.key));
  }
  const seenRef = useRef<Map<string, string>>(new Map());

  const handleError = useCallback(
    (refKey: string, errorMessage: string | null) => {
      if (!errorMessage) {
        seenRef.current.delete(refKey);
        initialKeysRef.current?.delete(refKey);
        return;
      }
      const prev = seenRef.current.get(refKey);
      if (prev === errorMessage) return;
      seenRef.current.set(refKey, errorMessage);
      if (initialKeysRef.current?.has(refKey)) {
        initialKeysRef.current.delete(refKey);
        return;
      }
      toast.error(`Title regeneration failed: ${errorMessage}`);
    },
    [toast],
  );

  if (refs.length === 0) return null;

  return (
    <>
      {refs.map((ref) => (
        <TitleErrorObserver key={ref.key} reference={ref} onError={handleError} />
      ))}
    </>
  );
});

const TitleErrorObserver = memo(function TitleErrorObserver({
  reference,
  onError,
}: {
  readonly reference: WorkspaceRef;
  readonly onError: (refKey: string, errorMessage: string | null) => void;
}) {
  const stateRaw = useOverlaidWorkspace(reference, selectSidebarStateRaw);
  const errorMessage = parseSidebarStateValue(stateRaw).regenerateTitleError;

  useEffect(() => {
    onError(reference.key, errorMessage);
  }, [reference.key, errorMessage, onError]);

  useEffect(() => {
    return () => onError(reference.key, null);
  }, [reference.key, onError]);

  return null;
});

function SnoozeModalHost({
  target,
  compact,
  hostValues,
  theme,
  paseo,
  navigation,
  runAction,
  recordUndo,
  planNextAfterLeavingPrimary,
  onClose,
}: {
  readonly target: {
    readonly ref: WorkspaceRef;
    readonly anchor: MenuAnchorPoint | null;
    readonly initialMode: SnoozeModalInitialMode;
  };
  readonly compact: boolean;
  readonly hostValues: SidebarHostValues;
  readonly theme: PluginTheme;
  readonly paseo: ReturnType<typeof usePaseo>;
  readonly navigation: PluginSidebarViewProps["navigation"];
  readonly runAction: (fn: () => Promise<void>) => Promise<void>;
  readonly recordUndo: (
    snapshot: PluginWorkspaceSnapshot | null,
    actionLabel: string,
    navigateBackOnUndo?: boolean,
  ) => void;
  readonly planNextAfterLeavingPrimary: (ref: WorkspaceRef) => WorkspaceRef | null;
  readonly onClose: () => void;
}) {
  const snapshot = useOverlaidWorkspace(target.ref);
  const state = snapshot ? readSidebarState(snapshot.metadata) : DEFAULT_SIDEBAR_STATE;
  const pr = snapshot ? readWorkspacePr(snapshot.metadata) : null;
  const detectedTarget = snapshot ? resolveEffectiveGitHubTarget(state, pr) : null;
  const detectedTargets = snapshot ? resolveEffectiveGitHubTargets(state, pr) : [];

  return (
    <SnoozeModal
      open={snapshot !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      initialMode={target.initialMode}
      anchor={target.anchor}
      compact={compact}
      workspaceTitle={snapshot ? (snapshot.title ?? snapshot.name) : ""}
      detectedTarget={detectedTarget}
      detectedTargets={detectedTargets}
      defaultTriggers={hostValues.defaultTriggers}
      babysitEnabled={resolveEffectiveBabysit(state, hostValues.babysitByDefault)}
      babysitByDefault={hostValues.babysitByDefault}
      theme={theme}
      onSnoozeTime={async (snoozedUntil) => {
        if (!snapshot) return;
        await runAction(async () => {
          const nextRef = planNextAfterLeavingPrimary(snapshot.ref);
          await snoozeWorkspaceTime(paseo, snapshot.ref, state, snoozedUntil);
          recordUndo(snapshot, "Snoozed", nextRef !== null);
          if (nextRef) navigation.openWorkspace(nextRef);
        });
      }}
      onSnoozeGitHub={async (input) => {
        if (!snapshot) return;
        await runAction(async () => {
          const nextRef = planNextAfterLeavingPrimary(snapshot.ref);
          await snoozeWorkspaceGitHub(paseo, snapshot.ref, state, input);
          recordUndo(snapshot, "Snoozed", nextRef !== null);
          if (nextRef) navigation.openWorkspace(nextRef);
        });
      }}
    />
  );
}

function WorkspaceMenuModalHost({
  target,
  sectionRefs,
  triageShelves,
  compact,
  hostValues,
  theme,
  paseo,
  navigation,
  toast,
  runAction,
  recordUndo,
  planNextAfterLeavingPrimary,
  onClose,
  onOpenSnooze,
  onOpenLinkModal,
}: {
  readonly target: {
    readonly ref: WorkspaceRef;
    readonly section: SidebarSection;
    readonly anchor: MenuAnchorPoint | null;
  };
  readonly sectionRefs: ReadonlyArray<WorkspaceRef>;
  readonly triageShelves: boolean;
  readonly compact: boolean;
  readonly hostValues: SidebarHostValues;
  readonly theme: PluginTheme;
  readonly paseo: ReturnType<typeof usePaseo>;
  readonly navigation: PluginSidebarViewProps["navigation"];
  readonly toast: ReturnType<typeof useToast>;
  readonly runAction: (fn: () => Promise<void>) => Promise<void>;
  readonly recordUndo: (
    snapshot: PluginWorkspaceSnapshot | null,
    actionLabel: string,
    navigateBackOnUndo?: boolean,
  ) => void;
  readonly planNextAfterLeavingPrimary: (ref: WorkspaceRef) => WorkspaceRef | null;
  readonly onClose: () => void;
  readonly onOpenSnooze: (ref: WorkspaceRef, initialMode: SnoozeModalInitialMode) => void;
  readonly onOpenLinkModal: (ref: WorkspaceRef) => void;
}) {
  const snapshot = useOverlaidWorkspace(target.ref);
  const canReorderSection =
    target.section === "pinned" ||
    target.section === "active" ||
    target.section === "action" ||
    target.section === "review";

  const state = snapshot ? readSidebarState(snapshot.metadata) : DEFAULT_SIDEBAR_STATE;
  const snooze = snapshot ? readWorkspaceSnooze(snapshot.metadata) : null;
  const pr = snapshot ? readWorkspacePr(snapshot.metadata) : null;
  const detectedTarget = snapshot ? resolveEffectiveGitHubTarget(state, pr) : null;
  const detectedTargets = snapshot ? resolveEffectiveGitHubTargets(state, pr) : [];
  const menuIndex = canReorderSection
    ? sectionRefs.findIndex((ref) => ref.key === target.ref.key)
    : -1;

  // Read section metadata lazily only when the user actually triggers Move up / Move down,
  // avoiding mounting N workspace subscriptions whenever the context menu opens.
  const loadSectionItems = async () =>
    Promise.all(
      sectionRefs.map(async (ref) => {
        if (ref.key === target.ref.key) {
          return { ref, state };
        }
        const handle = paseo.workspaces.ref(ref);
        const ws = handle.current() ?? (await handle.refresh().catch(() => null));
        return {
          ref,
          state: ws
            ? readSidebarState(optimisticMetadata.apply(ref.key, ws.metadata) ?? null)
            : DEFAULT_SIDEBAR_STATE,
        };
      }),
    );

  return (
    <WorkspaceMenuModal
        open={snapshot !== null}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        anchor={target.anchor}
        compact={compact}
        workspaceTitle={snapshot ? (snapshot.title ?? snapshot.name) : ""}
        branch={snapshot?.branch ?? null}
        directory={snapshot?.directory ?? ""}
        section={target.section}
        triageShelves={triageShelves}
        babysitByDefault={hostValues.babysitByDefault}
        isPinned={snapshot ? snapshot.pinnedAt !== null : false}
        canMoveUp={canReorderSection && menuIndex > 0}
        canMoveDown={canReorderSection && menuIndex >= 0 && menuIndex < sectionRefs.length - 1}
        state={state}
        snooze={snooze}
        pr={pr}
        detectedTarget={detectedTarget}
        detectedTargets={detectedTargets}
        theme={theme}
        onTogglePin={() => {
          if (!snapshot) return;
          void runAction(async () => {
            const wasPinned = snapshot.pinnedAt !== null;
            await togglePinWorkspace(paseo, snapshot.ref, wasPinned, state);
            recordUndo(snapshot, wasPinned ? "Unpinned" : "Pinned");
          });
        }}
        onMoveToAction={() => {
          if (!snapshot) return;
          void runAction(async () => {
            await moveToActionWorkspace(paseo, snapshot.ref, snapshot.pinnedAt !== null, state);
            recordUndo(snapshot, "Moved to Action");
          });
        }}
        onMoveToReview={() => {
          if (!snapshot) return;
          void runAction(async () => {
            await moveToReviewWorkspace(paseo, snapshot.ref, state);
            recordUndo(snapshot, "Moved to Review");
          });
        }}
        onMoveUp={() => {
          if (
            !snapshot ||
            (target.section !== "pinned" &&
              target.section !== "active" &&
              target.section !== "action" &&
              target.section !== "review")
          ) {
            return;
          }
          const reorderSection = target.section;
          void runAction(async () => {
            const items = await loadSectionItems();
            await moveWorkspaceInSection(paseo, items, reorderSection, menuIndex, -1);
          });
        }}
        onMoveDown={() => {
          if (
            !snapshot ||
            (target.section !== "pinned" &&
              target.section !== "active" &&
              target.section !== "action" &&
              target.section !== "review")
          ) {
            return;
          }
          const reorderSection = target.section;
          void runAction(async () => {
            const items = await loadSectionItems();
            await moveWorkspaceInSection(paseo, items, reorderSection, menuIndex, 1);
          });
        }}
        onSnoozeGitHubQuick={() => {
          if (!snapshot) return;
          if (detectedTargets.length === 0) {
            onOpenSnooze(snapshot.ref, "custom-github");
            return;
          }
          void runAction(async () => {
            const nextRef = planNextAfterLeavingPrimary(snapshot.ref);
            await snoozeWorkspaceGitHub(paseo, snapshot.ref, state, {
              target: detectedTargets[0]!,
              targets: detectedTargets,
              triggers: hostValues.defaultTriggers,
              fallbackUntil: null,
            });
            recordUndo(snapshot, "Snoozed", nextRef !== null);
            if (nextRef) navigation.openWorkspace(nextRef);
          });
        }}
        onOpenCustomGitHubSnooze={() => {
          if (snapshot) onOpenSnooze(snapshot.ref, "custom-github");
        }}
        onSnoozeTimePreset={(snoozedUntil) => {
          if (!snapshot) return;
          void runAction(async () => {
            const nextRef = planNextAfterLeavingPrimary(snapshot.ref);
            await snoozeWorkspaceTime(paseo, snapshot.ref, state, snoozedUntil);
            recordUndo(snapshot, "Snoozed", nextRef !== null);
            if (nextRef) navigation.openWorkspace(nextRef);
          });
        }}
        onOpenCustomSnooze={() => {
          if (snapshot) onOpenSnooze(snapshot.ref, "custom-time");
        }}
        onOpenSnoozeSheet={() => {
          if (snapshot) onOpenSnooze(snapshot.ref, "menu");
        }}
        onWake={() => {
          if (!snapshot) return;
          void runAction(async () => {
            await wakeWorkspace(paseo, snapshot.ref, state);
            recordUndo(snapshot, "Woke");
          });
        }}
        onCheckGitHubNow={() => {
          if (!snapshot || !snooze) return;
          void runAction(async () => {
            await requestImmediateGitHubCheck(paseo, snapshot.ref, snooze);
            toast.show("Checking GitHub for activity…");
          });
        }}
        onSettle={() => {
          if (!snapshot) return;
          void runAction(async () => {
            const nextRef = planNextAfterLeavingPrimary(snapshot.ref);
            await settleWorkspace(paseo, snapshot.ref, snapshot.pinnedAt !== null, state);
            recordUndo(snapshot, "Settled", nextRef !== null);
            if (nextRef) navigation.openWorkspace(nextRef);
          });
        }}
        onUnsettle={() => {
          if (!snapshot) return;
          void runAction(async () => {
            await unsettleWorkspace(paseo, snapshot.ref, state);
            recordUndo(snapshot, "Un-settled");
          });
        }}
        onHide={() => {
          if (!snapshot) return;
          void runAction(async () => {
            const nextRef = planNextAfterLeavingPrimary(snapshot.ref);
            await hideWorkspace(paseo, snapshot.ref, snapshot.pinnedAt !== null, state);
            recordUndo(snapshot, "Hid", nextRef !== null);
            if (nextRef) navigation.openWorkspace(nextRef);
          });
        }}
        onUnhide={() => {
          if (!snapshot) return;
          void runAction(async () => {
            await unhideWorkspace(paseo, snapshot.ref, state);
            recordUndo(snapshot, "Unhid");
          });
        }}
        onToggleBabysit={() => {
          if (!snapshot) return;
          void runAction(async () => {
            const enabled = await toggleBabysitWorkspace(
              paseo,
              snapshot.ref,
              state,
              hostValues.babysitByDefault,
            );
            toast.show(
              enabled ? "PR babysit enabled for workspace" : "PR babysit disabled for workspace",
            );
          });
        }}
        onToggleAutoSettle={() => {
          if (!snapshot) return;
          void runAction(async () => {
            await toggleAutoSettleWorkspace(paseo, snapshot.ref, state);
            toast.show(
              state.autoSettleDisabled
                ? "Auto-settle enabled for workspace"
                : "Auto-settle disabled for workspace",
            );
          });
        }}
        onOpenLinkModal={() => {
          if (snapshot) onOpenLinkModal(snapshot.ref);
        }}
        onRename={async (nextTitle) => {
          if (!snapshot) return;
          await runAction(async () => {
            await paseo.workspaces.ref(snapshot.ref).setTitle(nextTitle);
            toast.show(nextTitle ? `Renamed to "${nextTitle}"` : "Reset title to branch name");
          });
        }}
        onRegenerateTitle={() => {
          if (!snapshot) return;
          void runAction(async () => {
            await requestRegenerateTitle(paseo, snapshot.ref, state);
            toast.show("Regenerating workspace title…");
          });
        }}
        onCopyBranch={() => {
          const branch = snapshot?.branch;
          if (!branch) return;
          void copyText(branch)
            .then(() => toast.show(`Copied branch "${branch}"`))
            .catch(() => toast.error("Could not copy branch name"));
        }}
        onCopyPath={() => {
          const dir = snapshot?.directory;
          if (!dir) return;
          void copyText(dir)
            .then(() => toast.show("Copied workspace path"))
            .catch(() => toast.error("Could not copy workspace path"));
        }}
        onArchive={() => {
          if (!snapshot) return;
          void runAction(async () => {
            const res = await paseo.workspaces.ref(snapshot.ref).archive();
            if (res.error) throw new Error(res.error);
            toast.show(`Archived "${snapshot.title ?? snapshot.name}"`);
          });
        }}
      />
  );
}

function LinkGitHubModalHost({
  targetRef,
  theme,
  paseo,
  toast,
  onClose,
}: {
  readonly targetRef: WorkspaceRef;
  readonly theme: PluginTheme;
  readonly paseo: ReturnType<typeof usePaseo>;
  readonly toast: ReturnType<typeof useToast>;
  readonly onClose: () => void;
}) {
  const snapshot = useOverlaidWorkspace(targetRef);
  const state = snapshot ? readSidebarState(snapshot.metadata) : DEFAULT_SIDEBAR_STATE;

  return (
    <LinkGitHubModal
      open={snapshot !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      workspaceTitle={snapshot ? (snapshot.title ?? snapshot.name) : ""}
      currentTarget={state.githubTarget}
      currentTargets={state.githubTargets}
      theme={theme}
      onSave={async (target, targets) => {
        if (!snapshot) return;
        await setManualGitHubTarget(paseo, snapshot.ref, state, target, targets);
        toast.show(
          targets && targets.length > 1
            ? `Linked ${targets.length} GitHub targets`
            : target
              ? `Linked ${target.kind === "pr" ? "PR" : "Issue"} #${target.number}`
              : "Restored PR auto-detection",
        );
      }}
    />
  );
}

const ShelfHeader = memo(function ShelfHeader({
  title,
  count,
  collapsed,
  color,
  theme,
  onPress,
}: {
  readonly title: string;
  readonly count: number;
  readonly collapsed: boolean;
  readonly color: string;
  readonly theme: PluginTheme;
  readonly onPress: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const hoverProps = useMemo(() => webHoverProps(setHovered), []);
  const typography = useMemo(() => resolveSidebarTypography(theme.fontSize), [theme.fontSize]);
  const highlight = rowHighlightColors(theme.colors);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${collapsed ? "Expand" : "Collapse"} ${title} (${count})`}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        marginHorizontal: 4,
        paddingHorizontal: 6,
        paddingVertical: 5,
        borderRadius: 6,
        backgroundColor: pressed
          ? highlight.selectedBg
          : hovered
            ? highlight.hoverBg
            : "transparent",
      })}
    >
      <Icon
        name={collapsed ? "ChevronRight" : "ChevronDown"}
        size={12}
        color={hovered ? theme.colors.foreground : theme.colors.foregroundMuted}
      />
      <Text
        style={{
          color: hovered ? theme.colors.foreground : color,
          fontSize: typography.captionSize,
          lineHeight: typography.captionLineHeight,
          fontWeight: "600",
        }}
      >
        {title}
      </Text>
      <Text
        style={{
          color: hovered ? theme.colors.foreground : theme.colors.foregroundMuted,
          fontSize: typography.captionSize,
          lineHeight: typography.captionLineHeight,
        }}
      >
        {count}
      </Text>
    </Pressable>
  );
});
