import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import {
  useHosts,
  usePaseo,
  useRpc,
  useSettings,
  useWorkspace,
  useWorkspaces,
  type PluginSidebarViewProps,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  resolveEffectiveGitHubTarget,
} from "../shared/metadata";
import { ensureMonitorRpc, projectIconsRpc, type ProjectIconPayload } from "../shared/rpc";
import { classifyWorkspaces, type ClassifiedWorkspace, type SidebarSection } from "../shared/sections";
import {
  DEFAULT_HOST_SETTINGS,
  DEFAULT_LAYOUT_SETTINGS,
  sidebarHostSettings,
  sidebarLayoutSettings,
} from "../shared/settings";
import { nextSnoozeWakeMs } from "../shared/snooze";
import { LinkGitHubModal } from "./link-github-modal";
import { SnoozeModal } from "./snooze-modal";
import {
  clearWorkspaceWoke,
  moveWorkspaceInSection,
  requestImmediateGitHubCheck,
  setManualGitHubTarget,
  settleWorkspace,
  snoozeWorkspaceGitHub,
  snoozeWorkspaceTime,
  toggleAutoSettleWorkspace,
  togglePinWorkspace,
  unsettleWorkspace,
  wakeWorkspace,
  type UndoEntry,
} from "./workspace-actions";
import { WorkspaceMenuModal } from "./workspace-menu-modal";
import { WorkspaceRow, type WorkspaceRowCallbacks } from "./workspace-row";

declare function setTimeout(handler: () => void, timeoutMs: number): unknown;
declare function clearTimeout(handle: unknown): void;

const SETTLED_PAGE_SIZE = 10;
const UNDO_BANNER_MS = 5_000;

export function InboxSidebarView(view: PluginSidebarViewProps) {
  const paseo = usePaseo();
  const toast = useToast();
  const ensureMonitor = useRpc(ensureMonitorRpc);
  const fetchProjectIcons = useRpc(projectIconsRpc);
  const hosts = useHosts();
  const layoutSettings = useSettings(sidebarLayoutSettings);
  const hostSettings = useSettings(sidebarHostSettings);

  const layoutValues =
    layoutSettings.status === "ready" ? layoutSettings.values : DEFAULT_LAYOUT_SETTINGS;
  const hostValues =
    hostSettings.status === "ready" ? hostSettings.values : DEFAULT_HOST_SETTINGS;

  // Boot the daemon's WorkspaceMonitor once when the sidebar view mounts.
  useEffect(() => {
    void ensureMonitor({}).catch(() => {});
  }, [ensureMonitor]);

  // Query all non-background, non-archiving workspaces across connected hosts.
  const workspaceRefs = useWorkspaces({
    where: (ws) => !ws.background && ws.archivingAt === null,
  });

  // Collect snapshots cleanly via a ref-keyed snapshot reader component or map.
  // Because `useWorkspaces` returns refs only, we subscribe cleanly through our collector.
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [settledLimit, setSettledLimit] = useState(SETTLED_PAGE_SIZE);
  const [undoEntry, setUndoEntry] = useState<UndoEntry | null>(null);
  const [snoozeTargetRef, setSnoozeTargetRef] = useState<WorkspaceRef | null>(null);
  const [menuTargetRef, setMenuTargetRef] = useState<WorkspaceRef | null>(null);
  const [linkTargetRef, setLinkTargetRef] = useState<WorkspaceRef | null>(null);
  const undoTimerRef = useRef<unknown>(null);

  const showUndo = useCallback((entry: UndoEntry) => {
    if (undoTimerRef.current != null) clearTimeout(undoTimerRef.current);
    setUndoEntry(entry);
    undoTimerRef.current = setTimeout(() => {
      undoTimerRef.current = null;
      setUndoEntry(null);
    }, UNDO_BANNER_MS);
  }, []);

  useEffect(() => {
    return () => {
      if (undoTimerRef.current != null) clearTimeout(undoTimerRef.current);
    };
  }, []);

  const hostLabelsById = useMemo(() => {
    const map = new Map<string, string>();
    if (hosts.length <= 1) return map;
    for (const host of hosts) {
      map.set(host.serverId, host.label);
    }
    return map;
  }, [hosts]);

  const updateLayout = useCallback(
    (updater: (current: typeof layoutValues) => typeof layoutValues) => {
      if (layoutSettings.status !== "ready") return;
      void layoutSettings.save(updater(layoutSettings.values), layoutSettings.revision);
    },
    [layoutSettings],
  );

  const toggleShelf = useCallback(
    (shelf: "working" | "snoozed" | "settled") => {
      updateLayout((current) => ({
        ...current,
        collapsedShelves: {
          ...current.collapsedShelves,
          [shelf]: !current.collapsedShelves[shelf],
        },
      }));
    },
    [updateLayout],
  );

  const toggleWorkingShelfEnabled = useCallback(() => {
    updateLayout((current) => ({
      ...current,
      showWorkingShelf: !current.showWorkingShelf,
    }));
  }, [updateLayout]);

  const toggleShowProjectName = useCallback(() => {
    updateLayout((current) => ({
      ...current,
      hideProjectName: !current.hideProjectName,
    }));
  }, [updateLayout]);

  return (
    <WorkspaceSnapshotsBridge
      refs={workspaceRefs}
      render={(snapshots) => (
        <InboxSidebarBody
          view={view}
          paseo={paseo}
          toast={toast}
          fetchProjectIcons={fetchProjectIcons}
          snapshots={snapshots}
          nowMs={nowMs}
          setNowMs={setNowMs}
          layoutValues={layoutValues}
          hostValues={hostValues}
          hostLabelsById={hostLabelsById}
          settledLimit={settledLimit}
          setSettledLimit={setSettledLimit}
          undoEntry={undoEntry}
          setUndoEntry={setUndoEntry}
          showUndo={showUndo}
          snoozeTargetRef={snoozeTargetRef}
          setSnoozeTargetRef={setSnoozeTargetRef}
          menuTargetRef={menuTargetRef}
          setMenuTargetRef={setMenuTargetRef}
          linkTargetRef={linkTargetRef}
          setLinkTargetRef={setLinkTargetRef}
          toggleShelf={toggleShelf}
          toggleWorkingShelfEnabled={toggleWorkingShelfEnabled}
          toggleShowProjectName={toggleShowProjectName}
        />
      )}
    />
  );
}

/**
 * Subscribe to workspace snapshots cleanly through Paseo's ref hooks without
 * violating React's rules of hooks.
 */
function WorkspaceSnapshotsBridge({
  refs,
  render,
}: {
  readonly refs: ReadonlyArray<WorkspaceRef>;
  readonly render: (snapshots: ReadonlyArray<PluginWorkspaceSnapshot>) => import("react").ReactNode;
}) {
  const [map, setMap] = useState<ReadonlyMap<string, PluginWorkspaceSnapshot>>(() => new Map());

  const handleUpdate = useCallback((key: string, snapshot: PluginWorkspaceSnapshot | null) => {
    setMap((current) => {
      const existing = current.get(key) ?? null;
      if (existing === snapshot) return current;
      const next = new Map(current);
      if (snapshot === null) next.delete(key);
      else next.set(key, snapshot);
      return next;
    });
  }, []);

  const orderedSnapshots = useMemo(() => {
    const out: PluginWorkspaceSnapshot[] = [];
    for (const ref of refs) {
      const snap = map.get(ref.key);
      if (snap) out.push(snap);
    }
    return out;
  }, [refs, map]);

  return (
    <>
      {refs.map((ref) => (
        <WorkspaceSnapshotObserver key={ref.key} reference={ref} onSnapshot={handleUpdate} />
      ))}
      {render(orderedSnapshots)}
    </>
  );
}

const selectClassificationFields = (ws: PluginWorkspaceSnapshot) => ws;

function WorkspaceSnapshotObserver({
  reference,
  onSnapshot,
}: {
  readonly reference: WorkspaceRef;
  readonly onSnapshot: (key: string, snapshot: PluginWorkspaceSnapshot | null) => void;
}) {
  const snapshot = useWorkspace(reference, selectClassificationFields);
  useEffect(() => {
    onSnapshot(reference.key, snapshot);
  }, [reference.key, snapshot, onSnapshot]);
  useEffect(() => {
    return () => onSnapshot(reference.key, null);
  }, [reference.key, onSnapshot]);
  return null;
}

function InboxSidebarBody({
  view,
  paseo,
  toast,
  fetchProjectIcons,
  snapshots,
  nowMs,
  setNowMs,
  layoutValues,
  hostValues,
  hostLabelsById,
  settledLimit,
  setSettledLimit,
  undoEntry,
  setUndoEntry,
  showUndo,
  snoozeTargetRef,
  setSnoozeTargetRef,
  menuTargetRef,
  setMenuTargetRef,
  linkTargetRef,
  setLinkTargetRef,
  toggleShelf,
  toggleWorkingShelfEnabled,
  toggleShowProjectName,
}: {
  readonly view: PluginSidebarViewProps;
  readonly paseo: ReturnType<typeof usePaseo>;
  readonly toast: ReturnType<typeof useToast>;
  readonly fetchProjectIcons: (input: Record<string, never>) => Promise<{ icons: Record<string, ProjectIconPayload> }>;
  readonly snapshots: ReadonlyArray<PluginWorkspaceSnapshot>;
  readonly nowMs: number;
  readonly setNowMs: (ms: number) => void;
  readonly layoutValues: typeof DEFAULT_LAYOUT_SETTINGS;
  readonly hostValues: typeof DEFAULT_HOST_SETTINGS;
  readonly hostLabelsById: ReadonlyMap<string, string>;
  readonly settledLimit: number;
  readonly setSettledLimit: (fn: (n: number) => number) => void;
  readonly undoEntry: UndoEntry | null;
  readonly setUndoEntry: (entry: UndoEntry | null) => void;
  readonly showUndo: (entry: UndoEntry) => void;
  readonly snoozeTargetRef: WorkspaceRef | null;
  readonly setSnoozeTargetRef: (ref: WorkspaceRef | null) => void;
  readonly menuTargetRef: WorkspaceRef | null;
  readonly setMenuTargetRef: (ref: WorkspaceRef | null) => void;
  readonly linkTargetRef: WorkspaceRef | null;
  readonly setLinkTargetRef: (ref: WorkspaceRef | null) => void;
  readonly toggleShelf: (shelf: "working" | "snoozed" | "settled") => void;
  readonly toggleWorkingShelfEnabled: () => void;
  readonly toggleShowProjectName: () => void;
}) {
  const projectIdsKey = useMemo(() => {
    const ids = Array.from(new Set(snapshots.map((s) => s.projectId))).sort();
    return ids.join(",");
  }, [snapshots]);

  const projectIconsQuery = useQuery({
    queryKey: ["paseo-sidebar.project-icons", projectIdsKey],
    queryFn: () => fetchProjectIcons({}),
    enabled: projectIdsKey.length > 0,
    staleTime: 5 * 60_000,
  });
  const projectIcons = projectIconsQuery.data?.icons ?? null;

  const buckets = useMemo(
    () =>
      classifyWorkspaces(snapshots, {
        nowMs,
        showWorkingShelf: layoutValues.showWorkingShelf,
        wakeOnAgentAttention: hostValues.wakeOnAgentAttention,
      }),
    [snapshots, nowMs, layoutValues.showWorkingShelf, hostValues.wakeOnAgentAttention],
  );

  // Zero-idle exact wake scheduler: only sets a single setTimeout aimed at the soonest snoozedUntil.
  const soonestWakeMs = useMemo(
    () => nextSnoozeWakeMs(buckets.snoozed.map((c) => c.snooze), nowMs),
    [buckets.snoozed, nowMs],
  );

  useEffect(() => {
    if (soonestWakeMs === null) return;
    const delayMs = Math.max(250, Math.min(60 * 60_000, soonestWakeMs - Date.now() + 250));
    const handle = setTimeout(() => setNowMs(Date.now()), delayMs);
    return () => clearTimeout(handle);
  }, [soonestWakeMs, setNowMs]);

  const byKey = useMemo(() => {
    const map = new Map<string, ClassifiedWorkspace>();
    for (const list of Object.values(buckets)) {
      for (const item of list) map.set(item.snapshot.ref.key, item);
    }
    return map;
  }, [buckets]);

  // Automatically clear woke badge if user switches to a woken workspace from outside the sidebar.
  const activeKey = view.active.workspace?.key ?? null;
  useEffect(() => {
    if (!activeKey) return;
    const entry = byKey.get(activeKey);
    if (entry?.state.woke) {
      void clearWorkspaceWoke(paseo, entry.snapshot.ref, entry.state).catch(() => {});
    }
  }, [activeKey, byKey, paseo]);

  const runAction = useCallback(
    async (fn: () => Promise<UndoEntry | void>) => {
      try {
        const entry = await fn();
        if (entry) showUndo(entry);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      }
    },
    [showUndo, toast],
  );

  const callbacks = useMemo<WorkspaceRowCallbacks>(
    () => ({
      onOpen: (ref) => {
        const entry = byKey.get(ref.key);
        if (entry?.state.woke) {
          void clearWorkspaceWoke(paseo, ref, entry.state).catch(() => {});
        }
        view.navigation.openWorkspace(ref);
      },
      onSnooze: (ref) => setSnoozeTargetRef(ref),
      onWake: (ref) => {
        const entry = byKey.get(ref.key);
        if (!entry) return;
        void runAction(() =>
          wakeWorkspace(
            paseo,
            ref,
            entry.snooze,
            entry.state,
            entry.snapshot.title ?? entry.snapshot.name,
          ),
        );
      },
      onSettle: (ref) => {
        const entry = byKey.get(ref.key);
        if (!entry) return;
        void runAction(() =>
          settleWorkspace(
            paseo,
            ref,
            entry.snapshot.pinnedAt !== null,
            entry.snooze,
            entry.state,
            entry.snapshot.title ?? entry.snapshot.name,
          ),
        );
      },
      onUnsettle: (ref) => {
        const entry = byKey.get(ref.key);
        if (!entry) return;
        void runAction(() =>
          unsettleWorkspace(
            paseo,
            ref,
            entry.state,
            entry.snapshot.title ?? entry.snapshot.name,
          ),
        );
      },
      onOpenMenu: (ref) => setMenuTargetRef(ref),
    }),
    [byKey, paseo, view.navigation, runAction, setSnoozeTargetRef, setMenuTargetRef],
  );

  const { colors } = view.theme;

  const snoozeEntry = snoozeTargetRef ? (byKey.get(snoozeTargetRef.key) ?? null) : null;
  const menuEntry = menuTargetRef ? (byKey.get(menuTargetRef.key) ?? null) : null;
  const linkEntry = linkTargetRef ? (byKey.get(linkTargetRef.key) ?? null) : null;

  const snoozeDetectedTarget = snoozeEntry
    ? resolveEffectiveGitHubTarget(snoozeEntry.state, readWorkspacePr(snoozeEntry.snapshot.metadata))
    : null;
  const menuPr = menuEntry ? readWorkspacePr(menuEntry.snapshot.metadata) : null;
  const menuDetectedTarget = menuEntry ? resolveEffectiveGitHubTarget(menuEntry.state, menuPr) : null;

  const menuSectionList =
    menuEntry && (menuEntry.section === "pinned" || menuEntry.section === "active")
      ? buckets[menuEntry.section]
      : [];
  const menuIndex = menuEntry
    ? menuSectionList.findIndex((item) => item.snapshot.ref.key === menuEntry.snapshot.ref.key)
    : -1;
  const canReorderMenuSection =
    menuEntry !== null &&
    (menuEntry.section === "pinned" ||
      (menuEntry.section === "active" && !layoutValues.showWorkingShelf));

  const visibleSettled = buckets.settled.slice(0, settledLimit);
  const remainingSettled = buckets.settled.length - visibleSettled.length;

  const showProjectName = !layoutValues.hideProjectName;

  const renderRow = (item: ClassifiedWorkspace, section: SidebarSection) => (
    <WorkspaceRow
      key={item.snapshot.ref.key}
      reference={item.snapshot.ref}
      section={section}
      hostLabel={hostLabelsById.get(item.snapshot.hostId) ?? null}
      projectIcon={projectIcons?.[item.snapshot.projectId] ?? null}
      showProjectName={showProjectName}
      view={view}
      callbacks={callbacks}
    />
  );

  return (
    <View style={{ flex: 1 }}>
      {/* Minimal top utility strip */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
          Inbox
          {buckets.pinned.length + buckets.active.length > 0
            ? ` · ${buckets.pinned.length + buckets.active.length}`
            : ""}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              layoutValues.showWorkingShelf
                ? "Unfold working workspaces into Active"
                : "Fold working workspaces into Working shelf"
            }
            onPress={toggleWorkingShelfEnabled}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 6,
              paddingVertical: 3,
              borderRadius: 4,
              backgroundColor: layoutValues.showWorkingShelf ? colors.surface2 : "transparent",
            }}
          >
            <Icon
              name="Layers"
              size={12}
              color={layoutValues.showWorkingShelf ? colors.accent : colors.foregroundMuted}
            />
            <Text
              style={{
                color: layoutValues.showWorkingShelf ? colors.accent : colors.foregroundMuted,
                fontSize: 11,
              }}
            >
              Working
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={showProjectName ? "Hide project names" : "Show project names"}
            onPress={toggleShowProjectName}
            style={{
              paddingHorizontal: 6,
              paddingVertical: 3,
              borderRadius: 4,
              backgroundColor: showProjectName ? colors.surface2 : "transparent",
            }}
          >
            <Icon
              name="Folder"
              size={12}
              color={showProjectName ? colors.accent : colors.foregroundMuted}
            />
          </Pressable>
        </View>
      </View>

      {/* Inline 5-second Undo banner */}
      {undoEntry ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 10,
            paddingVertical: 6,
            backgroundColor: colors.surface2,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            gap: 8,
          }}
        >
          <Text
            numberOfLines={1}
            style={{ color: colors.foreground, fontSize: 11, flex: 1, minWidth: 0 }}
          >
            {undoEntry.label}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Undo last action"
            onPress={() => {
              const fn = undoEntry.undo;
              setUndoEntry(null);
              void fn().catch((err) =>
                toast.error(err instanceof Error ? err.message : String(err)),
              );
            }}
            style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 4 }}
          >
            <Text style={{ color: colors.accent, fontSize: 11, fontWeight: "600" }}>Undo</Text>
          </Pressable>
        </View>
      ) : null}

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingVertical: 6 }}>
        {/* 1. Pinned (no header, subtle bottom divider when followed by Active) */}
        {buckets.pinned.map((item) => renderRow(item, "pinned"))}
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
        {buckets.active.map((item) => renderRow(item, "active"))}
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

        {/* 3. Working (optional collapsible shelf) */}
        {layoutValues.showWorkingShelf && buckets.working.length > 0 ? (
          <View style={{ marginTop: 8 }}>
            <ShelfHeader
              title="Working"
              count={buckets.working.length}
              collapsed={layoutValues.collapsedShelves.working}
              color={colors.accent}
              theme={view.theme}
              onPress={() => toggleShelf("working")}
            />
            {layoutValues.collapsedShelves.working
              ? null
              : buckets.working.map((item) => renderRow(item, "working"))}
          </View>
        ) : null}

        {/* 4. Snoozed (collapsible shelf) */}
        {buckets.snoozed.length > 0 ? (
          <View style={{ marginTop: 8 }}>
            <ShelfHeader
              title="Snoozed"
              count={buckets.snoozed.length}
              collapsed={layoutValues.collapsedShelves.snoozed}
              color={colors.accent}
              theme={view.theme}
              onPress={() => toggleShelf("snoozed")}
            />
            {layoutValues.collapsedShelves.snoozed
              ? null
              : buckets.snoozed.map((item) => renderRow(item, "snoozed"))}
          </View>
        ) : null}

        {/* 5. Settled (collapsible, paged shelf) */}
        {buckets.settled.length > 0 ? (
          <View style={{ marginTop: 8 }}>
            <ShelfHeader
              title="Settled"
              count={buckets.settled.length}
              collapsed={layoutValues.collapsedShelves.settled}
              color={colors.foregroundMuted}
              theme={view.theme}
              onPress={() => toggleShelf("settled")}
            />
            {layoutValues.collapsedShelves.settled ? null : (
              <>
                {visibleSettled.map((item) => renderRow(item, "settled"))}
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
      </ScrollView>

      {/* Snooze modal */}
      <SnoozeModal
        open={snoozeEntry !== null}
        onOpenChange={(open) => {
          if (!open) setSnoozeTargetRef(null);
        }}
        workspaceTitle={snoozeEntry ? (snoozeEntry.snapshot.title ?? snoozeEntry.snapshot.name) : ""}
        detectedTarget={snoozeDetectedTarget}
        defaultTriggers={hostValues.defaultTriggers}
        theme={view.theme}
        onSnoozeTime={async (snoozedUntil) => {
          if (!snoozeEntry) return;
          await runAction(() =>
            snoozeWorkspaceTime(
              paseo,
              snoozeEntry.snapshot.ref,
              snoozeEntry.snooze,
              snoozeEntry.state,
              snoozedUntil,
              snoozeEntry.snapshot.title ?? snoozeEntry.snapshot.name,
            ),
          );
        }}
        onSnoozeGitHub={async (input) => {
          if (!snoozeEntry) return;
          await runAction(() =>
            snoozeWorkspaceGitHub(
              paseo,
              snoozeEntry.snapshot.ref,
              snoozeEntry.snooze,
              snoozeEntry.state,
              input,
              snoozeEntry.snapshot.title ?? snoozeEntry.snapshot.name,
            ),
          );
        }}
      />

      {/* Row action menu modal */}
      <WorkspaceMenuModal
        open={menuEntry !== null}
        onOpenChange={(open) => {
          if (!open) setMenuTargetRef(null);
        }}
        workspaceTitle={menuEntry ? (menuEntry.snapshot.title ?? menuEntry.snapshot.name) : ""}
        section={menuEntry?.section ?? "active"}
        isPinned={menuEntry?.snapshot.pinnedAt !== null}
        canMoveUp={canReorderMenuSection && menuIndex > 0}
        canMoveDown={canReorderMenuSection && menuIndex >= 0 && menuIndex < menuSectionList.length - 1}
        state={menuEntry?.state ?? readSidebarState(null)}
        snooze={menuEntry?.snooze ?? null}
        pr={menuPr}
        detectedTarget={menuDetectedTarget}
        theme={view.theme}
        onTogglePin={() => {
          if (!menuEntry) return;
          void runAction(() =>
            togglePinWorkspace(
              paseo,
              menuEntry.snapshot.ref,
              menuEntry.snapshot.pinnedAt !== null,
              menuEntry.state,
              menuEntry.snapshot.title ?? menuEntry.snapshot.name,
            ),
          );
        }}
        onMoveUp={() => {
          if (!menuEntry || (menuEntry.section !== "pinned" && menuEntry.section !== "active")) {
            return;
          }
          void runAction(() =>
            moveWorkspaceInSection(paseo, menuSectionList, menuEntry.section as "pinned" | "active", menuIndex, -1),
          );
        }}
        onMoveDown={() => {
          if (!menuEntry || (menuEntry.section !== "pinned" && menuEntry.section !== "active")) {
            return;
          }
          void runAction(() =>
            moveWorkspaceInSection(paseo, menuSectionList, menuEntry.section as "pinned" | "active", menuIndex, 1),
          );
        }}
        onQuickGitHubSnooze={() => {
          if (!menuEntry) return;
          if (!menuDetectedTarget) {
            setSnoozeTargetRef(menuEntry.snapshot.ref);
            return;
          }
          void runAction(() =>
            snoozeWorkspaceGitHub(
              paseo,
              menuEntry.snapshot.ref,
              menuEntry.snooze,
              menuEntry.state,
              {
                target: menuDetectedTarget,
                triggers: hostValues.defaultTriggers,
                fallbackUntil: null,
              },
              menuEntry.snapshot.title ?? menuEntry.snapshot.name,
            ),
          );
        }}
        onOpenSnoozeModal={() => {
          if (menuEntry) setSnoozeTargetRef(menuEntry.snapshot.ref);
        }}
        onWake={() => {
          if (!menuEntry) return;
          void runAction(() =>
            wakeWorkspace(
              paseo,
              menuEntry.snapshot.ref,
              menuEntry.snooze,
              menuEntry.state,
              menuEntry.snapshot.title ?? menuEntry.snapshot.name,
            ),
          );
        }}
        onCheckGitHubNow={() => {
          if (!menuEntry?.snooze) return;
          void runAction(async () => {
            await requestImmediateGitHubCheck(paseo, menuEntry.snapshot.ref, menuEntry.snooze!);
            toast.show("Checking GitHub for activity…");
          });
        }}
        onSettle={() => {
          if (!menuEntry) return;
          void runAction(() =>
            settleWorkspace(
              paseo,
              menuEntry.snapshot.ref,
              menuEntry.snapshot.pinnedAt !== null,
              menuEntry.snooze,
              menuEntry.state,
              menuEntry.snapshot.title ?? menuEntry.snapshot.name,
            ),
          );
        }}
        onUnsettle={() => {
          if (!menuEntry) return;
          void runAction(() =>
            unsettleWorkspace(
              paseo,
              menuEntry.snapshot.ref,
              menuEntry.state,
              menuEntry.snapshot.title ?? menuEntry.snapshot.name,
            ),
          );
        }}
        onToggleAutoSettle={() => {
          if (!menuEntry) return;
          void runAction(async () => {
            await toggleAutoSettleWorkspace(paseo, menuEntry.snapshot.ref, menuEntry.state);
            toast.show(
              menuEntry.state.autoSettleDisabled
                ? "Auto-settle enabled for workspace"
                : "Auto-settle disabled for workspace",
            );
          });
        }}
        onOpenLinkModal={() => {
          if (menuEntry) setLinkTargetRef(menuEntry.snapshot.ref);
        }}
        onArchive={() => {
          if (!menuEntry) return;
          void runAction(async () => {
            const res = await paseo.workspaces.ref(menuEntry.snapshot.ref).archive();
            if (res.error) throw new Error(res.error);
            toast.show(`Archived "${menuEntry.snapshot.title ?? menuEntry.snapshot.name}"`);
          });
        }}
      />

      {/* Manual PR / Issue link override modal */}
      <LinkGitHubModal
        open={linkEntry !== null}
        onOpenChange={(open) => {
          if (!open) setLinkTargetRef(null);
        }}
        workspaceTitle={linkEntry ? (linkEntry.snapshot.title ?? linkEntry.snapshot.name) : ""}
        currentTarget={linkEntry?.state.githubTarget ?? null}
        theme={view.theme}
        onSave={async (target) => {
          if (!linkEntry) return;
          await setManualGitHubTarget(paseo, linkEntry.snapshot.ref, linkEntry.state, target);
          toast.show(target ? `Linked ${target.kind === "pr" ? "PR" : "Issue"} #${target.number}` : "Restored PR auto-detection");
        }}
      />
    </View>
  );
}

function ShelfHeader({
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
  readonly theme: PluginSidebarViewProps["theme"];
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${collapsed ? "Expand" : "Collapse"} ${title} (${count})`}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 5,
      }}
    >
      <Icon
        name={collapsed ? "ChevronRight" : "ChevronDown"}
        size={12}
        color={theme.colors.foregroundMuted}
      />
      <Text style={{ color, fontSize: 11, fontWeight: "600" }}>{title}</Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{count}</Text>
    </Pressable>
  );
}
