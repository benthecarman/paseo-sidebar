import type { PluginProjectSnapshot, PluginTheme, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import {
  useHosts,
  usePaseo,
  useProject,
  useProjects,
  useRpc,
  useSettings,
  useWorkspace,
  useWorkspaces,
  type PluginSidebarViewProps,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  DEFAULT_SIDEBAR_STATE,
  ICON_META_KEY,
  SNOOZE_META_KEY,
  STATE_META_KEY,
  parseSidebarStateValue,
  parseWorkspaceProjectIconValue,
  parseWorkspaceSnoozeValue,
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  resolveEffectiveGitHubTarget,
  type WorkspaceSidebarState,
} from "../shared/metadata";
import { ensureMonitorRpc, refreshProjectIconRpc } from "../shared/rpc";
import {
  createSidebarWorkspaceQuery,
  type SidebarSection,
} from "../shared/sections";
import {
  DEFAULT_HOST_SETTINGS,
  DEFAULT_LAYOUT_SETTINGS,
  sidebarHostSettings,
  sidebarLayoutSettings,
  type SidebarHostValues,
} from "../shared/settings";
import { reportWorkspaceProjectIcon } from "./icon-store";
import { LinkGitHubModal } from "./link-github-modal";
import { SnoozeModal, type SnoozeModalInitialMode } from "./snooze-modal";
import {
  clearWorkspaceWoke,
  hideWorkspace,
  moveWorkspaceInSection,
  requestImmediateGitHubCheck,
  requestRegenerateTitle,
  setManualGitHubTarget,
  settleWorkspace,
  snoozeWorkspaceGitHub,
  snoozeWorkspaceTime,
  toggleAutoSettleWorkspace,
  togglePinWorkspace,
  unhideWorkspace,
  unsettleWorkspace,
  wakeWorkspace,
} from "./workspace-actions";
import { WorkspaceMenuModal } from "./workspace-menu-modal";
import { WorkspaceRow, type WorkspaceRowCallbacks } from "./workspace-row";
import { webHoverProps, type MenuAnchorPoint } from "./web";

declare function setTimeout(handler: () => void, timeoutMs: number): unknown;
declare function clearTimeout(handle: unknown): void;

const SETTLED_PAGE_SIZE = 10;
const INITIAL_ACTIVE_BATCH = 24;
const ACTIVE_BATCH_STEP = 32;
const EMPTY_REFS: readonly WorkspaceRef[] = Object.freeze([]);

const selectSidebarStateRaw = (ws: PluginWorkspaceSnapshot) => ws.metadata?.[STATE_META_KEY] ?? null;
const selectSnoozeRaw = (ws: PluginWorkspaceSnapshot) => ws.metadata?.[SNOOZE_META_KEY] ?? null;
const selectProjectIconRaw = (ws: PluginWorkspaceSnapshot) => ({
  hostId: ws.hostId,
  projectId: ws.projectId,
  raw: ws.metadata?.[ICON_META_KEY] ?? null,
});
const selectProjectIconRevision = (project: PluginProjectSnapshot) => project.iconRevision;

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
 * Paseo's `toPluginTheme(theme)` allocates a fresh `{ colors }` object on every SidebarView render.
 * Stabilizing by color values lets `React.memo(WorkspaceRow)` skip unrelated rows when selection changes.
 */
function useStableTheme(theme: PluginTheme): PluginTheme {
  const ref = useRef<PluginTheme>(theme);
  if (!sameThemeColors(ref.current.colors, theme.colors)) {
    ref.current = theme;
  }
  return ref.current;
}

export function InboxSidebarView(view: PluginSidebarViewProps) {
  const paseo = usePaseo();
  const toast = useToast();
  const ensureMonitor = useRpc(ensureMonitorRpc);
  const refreshProjectIcon = useRpc(refreshProjectIconRpc);
  const hosts = useHosts();
  const layoutSettings = useSettings(sidebarLayoutSettings);
  const hostSettings = useSettings(sidebarHostSettings);
  const stableTheme = useStableTheme(view.theme);

  const layoutValues =
    layoutSettings.status === "ready" ? layoutSettings.values : DEFAULT_LAYOUT_SETTINGS;
  const hostValues =
    hostSettings.status === "ready" ? hostSettings.values : DEFAULT_HOST_SETTINGS;

  const handleProjectIconRevisionChange = useCallback(
    (projectId: string) => {
      void refreshProjectIcon({ projectId }).catch(() => {});
    },
    [refreshProjectIcon],
  );

  // Boot the daemon's WorkspaceMonitor once when the sidebar view mounts.
  useEffect(() => {
    void ensureMonitor({}).catch(() => {});
  }, [ensureMonitor]);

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

  // Single unified collection query: computes all 5 shelves + auxiliary groups in 1 pass & 1 subscription.
  const sidebarQuery = useMemo(
    () =>
      createSidebarWorkspaceQuery({
        nowMs,
        wakeOnAgentAttention: hostValues.wakeOnAgentAttention,
      }),
    [nowMs, hostValues.wakeOnAgentAttention],
  );
  const groups = useWorkspaces(sidebarQuery);

  const buckets = useMemo(() => {
    let pinned: readonly WorkspaceRef[] = EMPTY_REFS;
    let active: readonly WorkspaceRef[] = EMPTY_REFS;
    let snoozed: readonly WorkspaceRef[] = EMPTY_REFS;
    let settled: readonly WorkspaceRef[] = EMPTY_REFS;
    let hidden: readonly WorkspaceRef[] = EMPTY_REFS;
    let timedSnoozes: readonly WorkspaceRef[] = EMPTY_REFS;
    let iconCarriers: readonly WorkspaceRef[] = EMPTY_REFS;
    let titleErrors: readonly WorkspaceRef[] = EMPTY_REFS;
    for (const group of groups) {
      switch (group.key) {
        case "pinned":
          pinned = group.items;
          break;
        case "active":
          active = group.items;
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
        case "icon_carrier":
          iconCarriers = group.items;
          break;
        case "title_error":
          titleErrors = group.items;
          break;
      }
    }
    return { pinned, active, snoozed, settled, hidden, timedSnoozes, iconCarriers, titleErrors };
  }, [groups]);

  const soonestTimeSnoozeRef = buckets.timedSnoozes[0] ?? null;

  // Progressive initial mount when Active has more rows than fit in the viewport,
  // painting the first screenful immediately and mounting off-screen rows right after.
  const needsMoreActive = buckets.active.length > activeRenderLimit;
  useEffect(() => {
    if (!needsMoreActive) return;
    const handle = setTimeout(() => {
      setActiveRenderLimit((current) => current + ACTIVE_BATCH_STEP);
    }, 0);
    return () => clearTimeout(handle);
  }, [needsMoreActive, activeRenderLimit]);

  const visibleActive = useMemo(
    () =>
      buckets.active.length > activeRenderLimit
        ? buckets.active.slice(0, activeRenderLimit)
        : buckets.active,
    [buckets.active, activeRenderLimit],
  );

  const hostLabelsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const host of hosts) {
      map.set(host.serverId, host.label);
    }
    return map;
  }, [hosts]);

  // Only show host badge on rows when visible workspaces actually span multiple hosts.
  const showHostLabels = useMemo(() => {
    let firstHostId: string | null = null;
    for (const group of groups) {
      for (const ref of group.items) {
        if (firstHostId === null) {
          firstHostId = ref.hostId;
        } else if (ref.hostId !== firstHostId) {
          return true;
        }
      }
    }
    return false;
  }, [groups]);

  const layoutSettingsRef = useRef(layoutSettings);
  layoutSettingsRef.current = layoutSettings;

  const toggleShelf = useCallback((shelf: "snoozed" | "settled" | "hidden") => {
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
  }, []);

  const actionDepsRef = useRef({ paseo, navigation: view.navigation, toast });
  actionDepsRef.current = { paseo, navigation: view.navigation, toast };

  const runAction = useCallback(async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (error) {
      actionDepsRef.current.toast.error(error instanceof Error ? error.message : String(error));
    }
  }, []);

  // Permanently stable row callbacks so memoized WorkspaceRows never re-render on unrelated updates.
  const callbacks = useMemo<WorkspaceRowCallbacks>(
    () => ({
      onOpen: (ref, state) => {
        if (state.woke) {
          void clearWorkspaceWoke(actionDepsRef.current.paseo, ref, state).catch(() => {});
        }
        actionDepsRef.current.navigation.openWorkspace(ref);
      },
      onSnooze: (ref, anchor) => setSnoozeTarget({ ref, anchor, initialMode: "menu" }),
      onWake: (ref, state) => {
        void runAction(() => wakeWorkspace(actionDepsRef.current.paseo, ref, state));
      },
      onSettle: (ref, isPinned, state) => {
        void runAction(() => settleWorkspace(actionDepsRef.current.paseo, ref, isPinned, state));
      },
      onUnsettle: (ref, state) => {
        void runAction(() => unsettleWorkspace(actionDepsRef.current.paseo, ref, state));
      },
      onUnhide: (ref, state) => {
        void runAction(() => unhideWorkspace(actionDepsRef.current.paseo, ref, state));
      },
      onOpenMenu: (ref, section, anchor) => setMenuTarget({ ref, section, anchor }),
    }),
    [runAction],
  );

  const { colors } = stableTheme;
  const activeWorkspace = view.active.workspace;
  const activeKey = activeWorkspace?.key ?? null;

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

  const renderRow = (ref: WorkspaceRef, section: SidebarSection) => (
    <WorkspaceRow
      key={ref.key}
      reference={ref}
      section={section}
      isSelected={activeKey === ref.key}
      compact={view.layout.compact}
      theme={stableTheme}
      hostLabel={showHostLabels ? (hostLabelsById.get(ref.hostId) ?? null) : null}
      cardDisplay={layoutValues.cardDisplay}
      callbacks={callbacks}
    />
  );

  return (
    <View style={{ flex: 1 }}>
      {/* Targeted lightweight background observers (only for icon carriers, active workspace, 1 timer, errors) */}
      {layoutValues.cardDisplay.showProjectIcon && buckets.iconCarriers.length > 0 ? (
        <ProjectIconBridge refs={buckets.iconCarriers} />
      ) : null}
      {layoutValues.cardDisplay.showProjectIcon ? (
        <ProjectIconRevisionBridge onRevisionChange={handleProjectIconRevisionChange} />
      ) : null}
      {soonestTimeSnoozeRef ? (
        <SnoozeWakeScheduler reference={soonestTimeSnoozeRef} nowMs={nowMs} onWake={setNowMs} />
      ) : null}
      {activeWorkspace ? <ActiveWokeClearer reference={activeWorkspace} paseo={paseo} /> : null}
      <TitleErrorToaster refs={buckets.titleErrors} toast={toast} />

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingVertical: 6 }}>
        {/* 1. Pinned (no header, subtle bottom divider when followed by Active) */}
        {buckets.pinned.map((ref) => renderRow(ref, "pinned"))}
        {buckets.pinned.length > 0 && buckets.active.length > 0 ? (
          <View
            style={{
              height: 1,
              backgroundColor: colors.border,
              marginHorizontal: 12,
              marginVertical: 6,
            }}
          />
        ) : null}

        {/* 2. Active (the inbox) */}
        {visibleActive.map((ref) => renderRow(ref, "active"))}
        {buckets.pinned.length === 0 && buckets.active.length === 0 ? (
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: 12,
              paddingHorizontal: 14,
              paddingVertical: 14,
            }}
          >
            All clear — no active workspaces.
          </Text>
        ) : null}

        {/* 3. Snoozed (collapsible shelf; keeps currently open row visible when collapsed) */}
        {buckets.snoozed.length > 0 ? (
          <View style={{ marginTop: 8 }}>
            <ShelfHeader
              title="Snoozed"
              count={buckets.snoozed.length}
              collapsed={layoutValues.collapsedShelves.snoozed}
              color={colors.foregroundMuted}
              theme={stableTheme}
              onPress={() => toggleShelf("snoozed")}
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
              onPress={() => toggleShelf("settled")}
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
                    <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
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
              onPress={() => toggleShelf("hidden")}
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
          runAction={runAction}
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
                : EMPTY_REFS
          }
          compact={view.layout.compact}
          hostValues={hostValues}
          theme={stableTheme}
          paseo={paseo}
          toast={toast}
          runAction={runAction}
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
 * Observes ONLY the ~1 representative workspace per project carrying a cached icon,
 * pushing updates into the per-project icon store so InboxSidebarView never re-renders.
 */
const ProjectIconBridge = memo(function ProjectIconBridge({
  refs,
}: {
  readonly refs: ReadonlyArray<WorkspaceRef>;
}) {
  return (
    <>
      {refs.map((ref) => (
        <ProjectIconObserver key={ref.key} reference={ref} />
      ))}
    </>
  );
});

const ProjectIconObserver = memo(function ProjectIconObserver({
  reference,
}: {
  readonly reference: WorkspaceRef;
}) {
  const data = useWorkspace(reference, selectProjectIconRaw);

  useEffect(() => {
    if (!data) {
      reportWorkspaceProjectIcon(reference.key, null, null);
      return;
    }
    const icon = parseWorkspaceProjectIconValue(data.raw);
    reportWorkspaceProjectIcon(reference.key, icon ? `${data.hostId}:${data.projectId}` : null, icon);
  }, [reference.key, data]);

  useEffect(() => {
    return () => reportWorkspaceProjectIcon(reference.key, null, null);
  }, [reference.key]);

  return null;
});

/**
 * Watches each project's live `iconRevision` from Paseo's client state and notifies
 * the server monitor immediately whenever a project icon is set, changed, or reset.
 */
const ProjectIconRevisionBridge = memo(function ProjectIconRevisionBridge({
  onRevisionChange,
}: {
  readonly onRevisionChange: (projectId: string) => void;
}) {
  const projectRefs = useProjects();
  return (
    <>
      {projectRefs.map((ref) => (
        <ProjectIconRevisionObserver
          key={ref.key}
          reference={ref}
          onRevisionChange={onRevisionChange}
        />
      ))}
    </>
  );
});

const ProjectIconRevisionObserver = memo(function ProjectIconRevisionObserver({
  reference,
  onRevisionChange,
}: {
  readonly reference: ProjectRef;
  readonly onRevisionChange: (projectId: string) => void;
}) {
  const iconRevision = useProject(reference, selectProjectIconRevision);
  const previousRevisionRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    if (previousRevisionRef.current === undefined) {
      previousRevisionRef.current = iconRevision;
      return;
    }
    if (previousRevisionRef.current !== iconRevision) {
      previousRevisionRef.current = iconRevision;
      onRevisionChange(reference.id);
    }
  }, [iconRevision, onRevisionChange, reference.id]);

  return null;
});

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
  const snoozeRaw = useWorkspace(reference, selectSnoozeRaw);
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
 * Clears the woke badge if the user switches to a woken workspace from outside the sidebar.
 */
const ActiveWokeClearer = memo(function ActiveWokeClearer({
  reference,
  paseo,
}: {
  readonly reference: WorkspaceRef;
  readonly paseo: ReturnType<typeof usePaseo>;
}) {
  const stateRaw = useWorkspace(reference, selectSidebarStateRaw);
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
  const stateRaw = useWorkspace(reference, selectSidebarStateRaw);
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
  runAction,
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
  readonly runAction: (fn: () => Promise<void>) => Promise<void>;
  readonly onClose: () => void;
}) {
  const snapshot = useWorkspace(target.ref);
  const state = snapshot ? readSidebarState(snapshot.metadata) : DEFAULT_SIDEBAR_STATE;
  const detectedTarget = snapshot
    ? resolveEffectiveGitHubTarget(state, readWorkspacePr(snapshot.metadata))
    : null;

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
      defaultTriggers={hostValues.defaultTriggers}
      theme={theme}
      onSnoozeTime={async (snoozedUntil) => {
        if (!snapshot) return;
        await runAction(() => snoozeWorkspaceTime(paseo, snapshot.ref, state, snoozedUntil));
      }}
      onSnoozeGitHub={async (input) => {
        if (!snapshot) return;
        await runAction(() => snoozeWorkspaceGitHub(paseo, snapshot.ref, state, input));
      }}
    />
  );
}

const SectionStateObserver = memo(function SectionStateObserver({
  reference,
  statesRef,
}: {
  readonly reference: WorkspaceRef;
  readonly statesRef: { current: Map<string, WorkspaceSidebarState> };
}) {
  const stateRaw = useWorkspace(reference, selectSidebarStateRaw);
  const state = parseSidebarStateValue(stateRaw);
  statesRef.current.set(reference.key, state);
  useEffect(() => {
    statesRef.current.set(reference.key, state);
  }, [reference.key, state, statesRef]);
  return null;
});

function WorkspaceMenuModalHost({
  target,
  sectionRefs,
  compact,
  hostValues,
  theme,
  paseo,
  toast,
  runAction,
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
  readonly compact: boolean;
  readonly hostValues: SidebarHostValues;
  readonly theme: PluginTheme;
  readonly paseo: ReturnType<typeof usePaseo>;
  readonly toast: ReturnType<typeof useToast>;
  readonly runAction: (fn: () => Promise<void>) => Promise<void>;
  readonly onClose: () => void;
  readonly onOpenSnooze: (ref: WorkspaceRef, initialMode: SnoozeModalInitialMode) => void;
  readonly onOpenLinkModal: (ref: WorkspaceRef) => void;
}) {
  const snapshot = useWorkspace(target.ref);
  const sectionStatesRef = useRef<Map<string, WorkspaceSidebarState>>(new Map());
  const canReorderSection = target.section === "pinned" || target.section === "active";

  const state = snapshot ? readSidebarState(snapshot.metadata) : DEFAULT_SIDEBAR_STATE;
  const snooze = snapshot ? readWorkspaceSnooze(snapshot.metadata) : null;
  const pr = snapshot ? readWorkspacePr(snapshot.metadata) : null;
  const detectedTarget = snapshot ? resolveEffectiveGitHubTarget(state, pr) : null;
  const menuIndex = canReorderSection
    ? sectionRefs.findIndex((ref) => ref.key === target.ref.key)
    : -1;

  const buildSectionItems = () =>
    sectionRefs.map((ref) => ({
      ref,
      state: sectionStatesRef.current.get(ref.key) ?? DEFAULT_SIDEBAR_STATE,
    }));

  return (
    <>
      {canReorderSection
        ? sectionRefs.map((ref) => (
            <SectionStateObserver key={ref.key} reference={ref} statesRef={sectionStatesRef} />
          ))
        : null}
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
        isPinned={snapshot ? snapshot.pinnedAt !== null : false}
        canMoveUp={canReorderSection && menuIndex > 0}
        canMoveDown={canReorderSection && menuIndex >= 0 && menuIndex < sectionRefs.length - 1}
        state={state}
        snooze={snooze}
        pr={pr}
        detectedTarget={detectedTarget}
        theme={theme}
        onTogglePin={() => {
          if (!snapshot) return;
          void runAction(() =>
            togglePinWorkspace(paseo, snapshot.ref, snapshot.pinnedAt !== null, state),
          );
        }}
        onMoveUp={() => {
          if (!snapshot || (target.section !== "pinned" && target.section !== "active")) return;
          const reorderSection = target.section;
          void runAction(() =>
            moveWorkspaceInSection(paseo, buildSectionItems(), reorderSection, menuIndex, -1),
          );
        }}
        onMoveDown={() => {
          if (!snapshot || (target.section !== "pinned" && target.section !== "active")) return;
          const reorderSection = target.section;
          void runAction(() =>
            moveWorkspaceInSection(paseo, buildSectionItems(), reorderSection, menuIndex, 1),
          );
        }}
        onSnoozeGitHubQuick={() => {
          if (!snapshot) return;
          if (!detectedTarget) {
            onOpenSnooze(snapshot.ref, "custom-github");
            return;
          }
          void runAction(() =>
            snoozeWorkspaceGitHub(paseo, snapshot.ref, state, {
              target: detectedTarget,
              triggers: hostValues.defaultTriggers,
              fallbackUntil: null,
            }),
          );
        }}
        onSnoozeTimePreset={(snoozedUntil) => {
          if (!snapshot) return;
          void runAction(() => snoozeWorkspaceTime(paseo, snapshot.ref, state, snoozedUntil));
        }}
        onOpenCustomSnooze={() => {
          if (snapshot) onOpenSnooze(snapshot.ref, "custom-time");
        }}
        onOpenSnoozeSheet={() => {
          if (snapshot) onOpenSnooze(snapshot.ref, "menu");
        }}
        onWake={() => {
          if (!snapshot) return;
          void runAction(() => wakeWorkspace(paseo, snapshot.ref, state));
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
          void runAction(() =>
            settleWorkspace(paseo, snapshot.ref, snapshot.pinnedAt !== null, state),
          );
        }}
        onUnsettle={() => {
          if (!snapshot) return;
          void runAction(() => unsettleWorkspace(paseo, snapshot.ref, state));
        }}
        onHide={() => {
          if (!snapshot) return;
          void runAction(() =>
            hideWorkspace(paseo, snapshot.ref, snapshot.pinnedAt !== null, state),
          );
        }}
        onUnhide={() => {
          if (!snapshot) return;
          void runAction(() => unhideWorkspace(paseo, snapshot.ref, state));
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
    </>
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
  const snapshot = useWorkspace(targetRef);
  const state = snapshot ? readSidebarState(snapshot.metadata) : DEFAULT_SIDEBAR_STATE;

  return (
    <LinkGitHubModal
      open={snapshot !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      workspaceTitle={snapshot ? (snapshot.title ?? snapshot.name) : ""}
      currentTarget={state.githubTarget}
      theme={theme}
      onSave={async (target) => {
        if (!snapshot) return;
        await setManualGitHubTarget(paseo, snapshot.ref, state, target);
        toast.show(
          target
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
          ? theme.colors.surface2
          : hovered
            ? theme.colors.surface1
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
          fontSize: 11,
          fontWeight: "600",
        }}
      >
        {title}
      </Text>
      <Text
        style={{
          color: hovered ? theme.colors.foreground : theme.colors.foregroundMuted,
          fontSize: 11,
        }}
      >
        {count}
      </Text>
    </Pressable>
  );
});
