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
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  readSidebarState,
  readWorkspacePr,
  readWorkspaceProjectIcon,
  resolveEffectiveGitHubTarget,
  type ProjectIconPayload,
} from "../shared/metadata";
import { ensureMonitorRpc } from "../shared/rpc";
import { classifyWorkspaces, type ClassifiedWorkspace, type SidebarSection } from "../shared/sections";
import {
  DEFAULT_HOST_SETTINGS,
  DEFAULT_LAYOUT_SETTINGS,
  sidebarHostSettings,
  sidebarLayoutSettings,
} from "../shared/settings";
import { nextSnoozeWakeMs } from "../shared/snooze";
import { reconcileWorkingHolds, type WorkingHoldEntry } from "../shared/working-hold";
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
  type UndoEntry,
} from "./workspace-actions";
import { WorkspaceMenuModal } from "./workspace-menu-modal";
import { WorkspaceRow, type WorkspaceRowCallbacks } from "./workspace-row";
import type { MenuAnchorPoint } from "./web";

declare function setTimeout(handler: () => void, timeoutMs: number): unknown;
declare function clearTimeout(handle: unknown): void;

const SETTLED_PAGE_SIZE = 10;
const UNDO_BANNER_MS = 5_000;

export function InboxSidebarView(view: PluginSidebarViewProps) {
  const paseo = usePaseo();
  const toast = useToast();
  const ensureMonitor = useRpc(ensureMonitorRpc);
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

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [settledLimit, setSettledLimit] = useState(SETTLED_PAGE_SIZE);
  const [undoEntry, setUndoEntry] = useState<UndoEntry | null>(null);
  const [snoozeTarget, setSnoozeTarget] = useState<{
    readonly ref: WorkspaceRef;
    readonly anchor: MenuAnchorPoint | null;
    readonly initialMode: SnoozeModalInitialMode;
  } | null>(null);
  const [menuTarget, setMenuTarget] = useState<{
    readonly ref: WorkspaceRef;
    readonly anchor: MenuAnchorPoint | null;
  } | null>(null);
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
    for (const host of hosts) {
      map.set(host.serverId, host.label);
    }
    return map;
  }, [hosts]);

  const toggleShelf = useCallback(
    (shelf: "working" | "snoozed" | "settled" | "hidden") => {
      if (layoutSettings.status !== "ready") return;
      void layoutSettings.save(
        {
          ...layoutSettings.values,
          collapsedShelves: {
            ...layoutSettings.values.collapsedShelves,
            [shelf]: !layoutSettings.values.collapsedShelves[shelf],
          },
        },
        layoutSettings.revision,
      );
    },
    [layoutSettings],
  );

  return (
    <WorkspaceSnapshotsBridge
      refs={workspaceRefs}
      render={(snapshots) => (
        <InboxSidebarBody
          view={view}
          paseo={paseo}
          toast={toast}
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
          snoozeTarget={snoozeTarget}
          setSnoozeTarget={setSnoozeTarget}
          menuTarget={menuTarget}
          setMenuTarget={setMenuTarget}
          linkTargetRef={linkTargetRef}
          setLinkTargetRef={setLinkTargetRef}
          toggleShelf={toggleShelf}
        />
      )}
    />
  );
}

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
  snoozeTarget,
  setSnoozeTarget,
  menuTarget,
  setMenuTarget,
  linkTargetRef,
  setLinkTargetRef,
  toggleShelf,
}: {
  readonly view: PluginSidebarViewProps;
  readonly paseo: ReturnType<typeof usePaseo>;
  readonly toast: ReturnType<typeof useToast>;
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
  readonly snoozeTarget: {
    readonly ref: WorkspaceRef;
    readonly anchor: MenuAnchorPoint | null;
    readonly initialMode: SnoozeModalInitialMode;
  } | null;
  readonly setSnoozeTarget: (
    target: {
      readonly ref: WorkspaceRef;
      readonly anchor: MenuAnchorPoint | null;
      readonly initialMode: SnoozeModalInitialMode;
    } | null,
  ) => void;
  readonly menuTarget: { readonly ref: WorkspaceRef; readonly anchor: MenuAnchorPoint | null } | null;
  readonly setMenuTarget: (
    target: { readonly ref: WorkspaceRef; readonly anchor: MenuAnchorPoint | null } | null,
  ) => void;
  readonly linkTargetRef: WorkspaceRef | null;
  readonly setLinkTargetRef: (ref: WorkspaceRef | null) => void;
  readonly toggleShelf: (shelf: "working" | "snoozed" | "settled" | "hidden") => void;
}) {
  // Multi-host safe project icon map: each host's daemon stores a compact icon once per project
  // in workspace metadata, so icons work across every connected host with zero RPC flicker.
  const projectIconByKey = useMemo(() => {
    const map = new Map<string, ProjectIconPayload>();
    for (const snap of snapshots) {
      const key = `${snap.hostId}:${snap.projectId}`;
      if (map.has(key)) continue;
      const icon = readWorkspaceProjectIcon(snap.metadata);
      if (icon) map.set(key, icon);
    }
    return map;
  }, [snapshots]);

  // Only show host badge on rows when visible workspaces actually span multiple hosts.
  const showHostLabels = useMemo(() => {
    const seen = new Set<string>();
    for (const snap of snapshots) {
      seen.add(snap.hostId);
      if (seen.size > 1) return true;
    }
    return false;
  }, [snapshots]);

  // Short exit-hold when leaving "running" so subagent-to-parent handoffs don't flash
  // a workspace out of Working into Active and right back into Working.
  const holdEntriesRef = useRef<ReadonlyMap<string, WorkingHoldEntry>>(new Map());
  const [holdTick, setHoldTick] = useState(0);

  const workingHold = useMemo(() => {
    // Include holdTick so expiry timers trigger re-evaluation cleanly.
    void holdTick;
    const result = reconcileWorkingHolds(
      holdEntriesRef.current,
      snapshots.map((s) => ({ key: s.ref.key, indicator: s.indicator })),
      Date.now(),
    );
    holdEntriesRef.current = result.entries;
    return result;
  }, [snapshots, holdTick]);

  useEffect(() => {
    if (workingHold.nextExpiryMs === null) return;
    const delayMs = Math.max(50, workingHold.nextExpiryMs - Date.now() + 25);
    const handle = setTimeout(() => setHoldTick((n) => n + 1), delayMs);
    return () => clearTimeout(handle);
  }, [workingHold.nextExpiryMs]);

  // No separate Working shelf: working workspaces stay in place in Active/Pinned
  // and visually recede until they need attention.
  const buckets = useMemo(
    () =>
      classifyWorkspaces(snapshots, {
        nowMs,
        showWorkingShelf: false,
        wakeOnAgentAttention: hostValues.wakeOnAgentAttention,
        heldWorkingKeys: workingHold.heldKeys,
      }),
    [snapshots, nowMs, hostValues.wakeOnAgentAttention, workingHold.heldKeys],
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
      onSnooze: (ref, anchor) => setSnoozeTarget({ ref, anchor, initialMode: "menu" }),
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
      onUnhide: (ref) => {
        const entry = byKey.get(ref.key);
        if (!entry) return;
        void runAction(() =>
          unhideWorkspace(
            paseo,
            ref,
            entry.state,
            entry.snapshot.title ?? entry.snapshot.name,
          ),
        );
      },
      onOpenMenu: (ref, anchor) => setMenuTarget({ ref, anchor }),
    }),
    [byKey, paseo, view.navigation, runAction, setSnoozeTarget, setMenuTarget],
  );

  const { colors } = view.theme;

  const snoozeEntry = snoozeTarget ? (byKey.get(snoozeTarget.ref.key) ?? null) : null;
  const menuEntry = menuTarget ? (byKey.get(menuTarget.ref.key) ?? null) : null;
  const linkEntry = linkTargetRef ? (byKey.get(linkTargetRef.key) ?? null) : null;

  const snoozeDetectedTarget = snoozeEntry
    ? resolveEffectiveGitHubTarget(snoozeEntry.state, readWorkspacePr(snoozeEntry.snapshot.metadata))
    : null;
  const menuPr = menuEntry ? readWorkspacePr(menuEntry.snapshot.metadata) : null;
  const menuDetectedTarget = menuEntry ? resolveEffectiveGitHubTarget(menuEntry.state, menuPr) : null;

  const menuSectionList =
    menuEntry?.section === "pinned"
      ? buckets.pinned
      : menuEntry?.section === "active"
        ? buckets.active
        : [];
  const menuIndex = menuEntry
    ? menuSectionList.findIndex((item) => item.snapshot.ref.key === menuEntry.snapshot.ref.key)
    : -1;
  const canReorderMenuSection = menuEntry?.section === "pinned" || menuEntry?.section === "active";

  const visibleSettled = buckets.settled.slice(0, settledLimit);
  const remainingSettled = buckets.settled.length - visibleSettled.length;

  const renderRow = (item: ClassifiedWorkspace, section: SidebarSection) => (
    <WorkspaceRow
      key={item.snapshot.ref.key}
      reference={item.snapshot.ref}
      section={section}
      hostLabel={showHostLabels ? (hostLabelsById.get(item.snapshot.hostId) ?? null) : null}
      projectIcon={projectIconByKey.get(`${item.snapshot.hostId}:${item.snapshot.projectId}`) ?? null}
      heldWorking={workingHold.heldKeys.has(item.snapshot.ref.key)}
      view={view}
      callbacks={callbacks}
    />
  );

  return (
    <View style={{ flex: 1 }}>
      {/* Inline 5-second Undo banner (only visible briefly after an action) */}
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

        {/* 3. Snoozed (collapsible shelf) */}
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

        {/* 4. Settled (collapsible, paged shelf) */}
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

        {/* 5. Hidden (collapsible shelf for long-running background threads) */}
        {buckets.hidden.length > 0 ? (
          <View style={{ marginTop: 8 }}>
            <ShelfHeader
              title="Hidden"
              count={buckets.hidden.length}
              collapsed={layoutValues.collapsedShelves.hidden}
              color={colors.foregroundMuted}
              theme={view.theme}
              onPress={() => toggleShelf("hidden")}
            />
            {layoutValues.collapsedShelves.hidden
              ? null
              : buckets.hidden.map((item) => renderRow(item, "hidden"))}
          </View>
        ) : null}
      </ScrollView>

      {/* Snooze floating dropdown / modal */}
      <SnoozeModal
        open={snoozeEntry !== null}
        onOpenChange={(open) => {
          if (!open) setSnoozeTarget(null);
        }}
        initialMode={snoozeTarget?.initialMode ?? "menu"}
        anchor={snoozeTarget?.anchor ?? null}
        compact={view.layout.compact}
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

      {/* Row action / right-click floating context menu */}
      <WorkspaceMenuModal
        open={menuEntry !== null}
        onOpenChange={(open) => {
          if (!open) setMenuTarget(null);
        }}
        anchor={menuTarget?.anchor ?? null}
        compact={view.layout.compact}
        workspaceTitle={menuEntry ? (menuEntry.snapshot.title ?? menuEntry.snapshot.name) : ""}
        branch={menuEntry?.snapshot.branch ?? null}
        directory={menuEntry?.snapshot.directory ?? ""}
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
          const reorderSection = menuEntry.section;
          void runAction(() =>
            moveWorkspaceInSection(paseo, menuSectionList, reorderSection, menuIndex, -1),
          );
        }}
        onMoveDown={() => {
          if (!menuEntry || (menuEntry.section !== "pinned" && menuEntry.section !== "active")) {
            return;
          }
          const reorderSection = menuEntry.section;
          void runAction(() =>
            moveWorkspaceInSection(paseo, menuSectionList, reorderSection, menuIndex, 1),
          );
        }}
        onSnoozeGitHubQuick={() => {
          if (!menuEntry) return;
          if (!menuDetectedTarget) {
            setSnoozeTarget({
              ref: menuEntry.snapshot.ref,
              anchor: null,
              initialMode: "custom-github",
            });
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
        onSnoozeTimePreset={(snoozedUntil) => {
          if (!menuEntry) return;
          void runAction(() =>
            snoozeWorkspaceTime(
              paseo,
              menuEntry.snapshot.ref,
              menuEntry.snooze,
              menuEntry.state,
              snoozedUntil,
              menuEntry.snapshot.title ?? menuEntry.snapshot.name,
            ),
          );
        }}
        onOpenCustomSnooze={() => {
          if (menuEntry) {
            setSnoozeTarget({
              ref: menuEntry.snapshot.ref,
              anchor: null,
              initialMode: "custom-time",
            });
          }
        }}
        onOpenSnoozeSheet={() => {
          if (menuEntry) {
            setSnoozeTarget({
              ref: menuEntry.snapshot.ref,
              anchor: null,
              initialMode: "menu",
            });
          }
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
        onHide={() => {
          if (!menuEntry) return;
          void runAction(() =>
            hideWorkspace(
              paseo,
              menuEntry.snapshot.ref,
              menuEntry.snapshot.pinnedAt !== null,
              menuEntry.snooze,
              menuEntry.state,
              menuEntry.snapshot.title ?? menuEntry.snapshot.name,
            ),
          );
        }}
        onUnhide={() => {
          if (!menuEntry) return;
          void runAction(() =>
            unhideWorkspace(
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
        onRename={async (nextTitle) => {
          if (!menuEntry) return;
          await runAction(async () => {
            await paseo.workspaces.ref(menuEntry.snapshot.ref).setTitle(nextTitle);
            toast.show(nextTitle ? `Renamed to "${nextTitle}"` : "Reset title to branch name");
          });
        }}
        onRegenerateTitle={() => {
          if (!menuEntry) return;
          void runAction(async () => {
            await requestRegenerateTitle(paseo, menuEntry.snapshot.ref, menuEntry.state);
            toast.show("Regenerating workspace title…");
          });
        }}
        onCopyBranch={() => {
          const branch = menuEntry?.snapshot.branch;
          if (!branch) return;
          void copyText(branch)
            .then(() => toast.show(`Copied branch "${branch}"`))
            .catch(() => toast.error("Could not copy branch name"));
        }}
        onCopyPath={() => {
          const dir = menuEntry?.snapshot.directory;
          if (!dir) return;
          void copyText(dir)
            .then(() => toast.show("Copied workspace path"))
            .catch(() => toast.error("Could not copy workspace path"));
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
          toast.show(
            target
              ? `Linked ${target.kind === "pr" ? "PR" : "Issue"} #${target.number}`
              : "Restored PR auto-detection",
          );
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
