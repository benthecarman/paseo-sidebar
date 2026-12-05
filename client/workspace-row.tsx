import type { PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import {
  useWorkspace,
  type PluginSidebarViewProps,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Fragment, useCallback, useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import {
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  type WorkspacePrSummary,
} from "../shared/metadata";
import type { SidebarSection } from "../shared/sections";
import { RelativeAgeText, SnoozeBadgeText } from "./time-labels";
import { openExternal } from "./web";

function indicatorColor(
  indicator: WorkspaceIndicator,
  colors: PluginSidebarViewProps["theme"]["colors"],
): string {
  switch (indicator) {
    case "needs_input":
      return colors.statusWarning;
    case "failed":
      return colors.statusDanger;
    case "attention":
      return colors.statusSuccess;
    case "running":
      return colors.accent;
    case "done":
    default:
      return colors.foregroundMuted;
  }
}

function prIconAndColor(
  pr: WorkspacePrSummary,
  colors: PluginSidebarViewProps["theme"]["colors"],
): { readonly icon: string; readonly color: string; readonly suffix: string } {
  if (pr.isMerged || pr.state === "MERGED") {
    return { icon: "GitMerge", color: colors.accent, suffix: " merged" };
  }
  if (pr.state === "CLOSED") {
    return { icon: "GitPullRequestClosed", color: colors.statusDanger, suffix: " closed" };
  }
  if (pr.isDraft) {
    return { icon: "GitPullRequestDraft", color: colors.foregroundMuted, suffix: " draft" };
  }
  return { icon: "GitPullRequest", color: colors.statusSuccess, suffix: "" };
}

function checksMeta(
  checksState: WorkspacePrSummary["checksState"],
  colors: PluginSidebarViewProps["theme"]["colors"],
): { readonly icon: string; readonly color: string; readonly label: string } | null {
  if (checksState === "passed") {
    return { icon: "CircleCheck", color: colors.statusSuccess, label: "passed" };
  }
  if (checksState === "failed") {
    return { icon: "CircleX", color: colors.statusDanger, label: "failed" };
  }
  if (checksState === "running") {
    return { icon: "Clock", color: colors.foregroundMuted, label: "running" };
  }
  return null;
}

const selectRowData = (workspace: PluginWorkspaceSnapshot) => ({
  title: workspace.title ?? workspace.name,
  indicator: workspace.indicator,
  indicatorLabel: workspace.indicatorLabel,
  diffStat: workspace.diffStat,
  pinnedAt: workspace.pinnedAt,
  projectDisplayName: workspace.projectDisplayName,
  metadata: workspace.metadata,
});

export interface WorkspaceRowCallbacks {
  readonly onOpen: (ref: WorkspaceRef) => void;
  readonly onSnooze: (ref: WorkspaceRef) => void;
  readonly onWake: (ref: WorkspaceRef) => void;
  readonly onSettle: (ref: WorkspaceRef) => void;
  readonly onUnsettle: (ref: WorkspaceRef) => void;
  readonly onOpenMenu: (ref: WorkspaceRef) => void;
}

export function WorkspaceRow({
  reference,
  section,
  hostLabel,
  showProjectName,
  view,
  callbacks,
}: {
  readonly reference: WorkspaceRef;
  readonly section: SidebarSection;
  readonly hostLabel: string | null;
  readonly showProjectName: boolean;
  readonly view: PluginSidebarViewProps;
  readonly callbacks: WorkspaceRowCallbacks;
}) {
  const row = useWorkspace(reference, selectRowData);
  const [hovered, setHovered] = useState(false);

  const isSelected = view.active.workspace?.key === reference.key;
  const { colors } = view.theme;
  const compact = view.layout.compact;

  const state = useMemo(() => (row ? readSidebarState(row.metadata) : null), [row]);
  const snooze = useMemo(() => (row ? readWorkspaceSnooze(row.metadata) : null), [row]);
  const pr = useMemo(() => (row ? readWorkspacePr(row.metadata) : null), [row]);

  const handleOpen = useCallback(() => callbacks.onOpen(reference), [callbacks, reference]);
  const handleSnooze = useCallback(() => callbacks.onSnooze(reference), [callbacks, reference]);
  const handleWake = useCallback(() => callbacks.onWake(reference), [callbacks, reference]);
  const handleSettle = useCallback(() => callbacks.onSettle(reference), [callbacks, reference]);
  const handleUnsettle = useCallback(() => callbacks.onUnsettle(reference), [callbacks, reference]);
  const handleOpenMenu = useCallback(() => callbacks.onOpenMenu(reference), [callbacks, reference]);
  const handleOpenPr = useCallback(() => {
    if (pr?.url) void openExternal(pr.url);
  }, [pr?.url]);
  const handleHoverIn = useCallback(() => setHovered(true), []);
  const handleHoverOut = useCallback(() => setHovered(false), []);

  const rowContainerStyle = useMemo(
    () => ({
      paddingHorizontal: 10,
      paddingVertical: 6,
      marginHorizontal: 4,
      borderRadius: 6,
      backgroundColor: isSelected ? colors.surface2 : hovered ? colors.surface1 : "transparent",
      opacity: section === "settled" ? 0.78 : 1,
    }),
    [isSelected, hovered, colors.surface2, colors.surface1, section],
  );

  if (!row || !state) return null;

  const dotColor = indicatorColor(row.indicator, colors);
  const showQuickActions = !compact && hovered;
  const hasDiffStat =
    row.diffStat !== null && (row.diffStat.additions > 0 || row.diffStat.deletions > 0);
  const woke = state.woke;
  const snoozeHasError = snooze?.github?.status === "error";

  // Build flat Paseo-native meta row items separated by "·"
  const metaNodes: Array<{ readonly key: string; readonly node: ReactNode }> = [];

  if (pr) {
    const prVisual = prIconAndColor(pr, colors);
    metaNodes.push({
      key: "pr",
      node: (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={`Open pull request #${pr.number}`}
          onPress={handleOpenPr}
          style={metaItemStyle}
        >
          <Icon name={prVisual.icon} size={12} color={prVisual.color} />
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15 }}>
            {pr.number}
            {prVisual.suffix}
          </Text>
        </Pressable>
      ),
    });

    const checks = checksMeta(pr.checksState, colors);
    if (checks) {
      metaNodes.push({
        key: "checks",
        node: (
          <View style={metaItemStyle}>
            <Icon name={checks.icon} size={12} color={checks.color} />
            <Text numberOfLines={1} style={{ color: checks.color, fontSize: 11, lineHeight: 15 }}>
              {checks.label}
            </Text>
          </View>
        ),
      });
    }

    if (pr.reviewDecision === "changes_requested") {
      metaNodes.push({
        key: "review",
        node: (
          <Text numberOfLines={1} style={{ color: colors.statusWarning, fontSize: 11, lineHeight: 15 }}>
            changes requested
          </Text>
        ),
      });
    } else if (pr.reviewDecision === "approved" && pr.state === "OPEN") {
      metaNodes.push({
        key: "review",
        node: (
          <Text numberOfLines={1} style={{ color: colors.statusSuccess, fontSize: 11, lineHeight: 15 }}>
            approved
          </Text>
        ),
      });
    }
  } else if (state.githubTarget && state.githubTarget.kind === "issue") {
    metaNodes.push({
      key: "issue",
      node: (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={`Open issue #${state.githubTarget.number}`}
          onPress={() => void openExternal(state.githubTarget!.url)}
          style={metaItemStyle}
        >
          <Icon name="CircleDot" size={12} color={colors.statusSuccess} />
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15 }}>
            #{state.githubTarget.number}
          </Text>
        </Pressable>
      ),
    });
  }

  if (section === "snoozed" && snooze) {
    metaNodes.push({
      key: "snooze",
      node: (
        <View style={metaItemStyle}>
          <Icon
            name={snoozeHasError ? "AlertTriangle" : snooze.mode === "time" ? "Clock" : "BellOff"}
            size={11}
            color={snoozeHasError ? colors.statusWarning : colors.accent}
          />
          <SnoozeBadgeText
            snooze={snooze}
            style={{
              color: snoozeHasError ? colors.statusWarning : colors.accent,
              fontSize: 11,
              lineHeight: 15,
            }}
          />
        </View>
      ),
    });
  }

  if (showProjectName && row.projectDisplayName) {
    metaNodes.push({
      key: "project",
      node: (
        <Text
          numberOfLines={1}
          style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15, flexShrink: 1 }}
        >
          {row.projectDisplayName}
        </Text>
      ),
    });
  }

  if (hostLabel) {
    metaNodes.push({
      key: "host",
      node: (
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15 }}>
          {hostLabel}
        </Text>
      ),
    });
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${row.title}${row.indicatorLabel ? `, ${row.indicatorLabel}` : ""}`}
      onPress={handleOpen}
      onLongPress={handleOpenMenu}
      onHoverIn={handleHoverIn}
      onHoverOut={handleHoverOut}
      style={rowContainerStyle}
    >
      {/* Line 1: status dot + title + right-aligned diffstat / hover actions */}
      <View style={titleLineStyle}>
        <View
          style={{
            width: 7,
            height: 7,
            borderRadius: 4,
            backgroundColor: dotColor,
            marginRight: 8,
            flexShrink: 0,
          }}
        />
        <Text
          numberOfLines={1}
          style={{
            color: colors.foreground,
            fontSize: 13,
            lineHeight: 18,
            fontWeight: isSelected || woke ? "600" : "400",
            flex: 1,
            minWidth: 0,
          }}
        >
          {row.title}
        </Text>

        {/* Trailing slot */}
        {showQuickActions ? (
          <View style={quickActionsStyle}>
            {section === "snoozed" ? (
              <ActionIconButton
                icon="Bell"
                label={`Wake ${row.title}`}
                color={colors.accent}
                onPress={handleWake}
              />
            ) : section === "settled" ? (
              <ActionIconButton
                icon="RotateCcw"
                label={`Un-settle ${row.title}`}
                color={colors.foregroundMuted}
                onPress={handleUnsettle}
              />
            ) : (
              <>
                <ActionIconButton
                  icon="BellOff"
                  label={`Snooze ${row.title}`}
                  color={colors.foregroundMuted}
                  onPress={handleSnooze}
                />
                <ActionIconButton
                  icon="CheckCheck"
                  label={`Settle ${row.title}`}
                  color={colors.foregroundMuted}
                  onPress={handleSettle}
                />
              </>
            )}
            <ActionIconButton
              icon="MoreHorizontal"
              label={`Actions for ${row.title}`}
              color={colors.foregroundMuted}
              onPress={handleOpenMenu}
            />
          </View>
        ) : (
          <View style={trailingMetaStyle}>
            {section === "pinned" ? (
              <Icon name="Pin" size={11} color={colors.foregroundMuted} />
            ) : null}
            {section === "settled" && state.settledAt ? (
              <RelativeAgeText
                isoTimestamp={state.settledAt}
                style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15 }}
              />
            ) : hasDiffStat && row.diffStat ? (
              <View style={diffStatStyle}>
                <Text style={{ color: colors.statusSuccess, fontSize: 11, lineHeight: 15 }}>
                  +{row.diffStat.additions}
                </Text>
                <Text style={{ color: colors.statusDanger, fontSize: 11, lineHeight: 15 }}>
                  -{row.diffStat.deletions}
                </Text>
              </View>
            ) : null}
            {compact ? (
              <ActionIconButton
                icon="MoreHorizontal"
                label={`Actions for ${row.title}`}
                color={colors.foregroundMuted}
                onPress={handleOpenMenu}
              />
            ) : null}
          </View>
        )}
      </View>

      {/* Line 2: Paseo native-style flat meta line */}
      {metaNodes.length > 0 ? (
        <View style={metaLineStyle}>
          {metaNodes.map((item, idx) => (
            <Fragment key={item.key}>
              {idx > 0 ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15 }}>·</Text>
              ) : null}
              {item.node}
            </Fragment>
          ))}
        </View>
      ) : null}

      {/* Woke reason line (only while freshly woken & unvisited) */}
      {woke && section !== "snoozed" && section !== "settled" ? (
        <View style={wokeLineStyle}>
          <Icon name="Bell" size={11} color={colors.accent} />
          <Text
            numberOfLines={1}
            style={{ color: colors.accent, fontSize: 11, lineHeight: 15, flexShrink: 1 }}
          >
            {woke.summary}
          </Text>
        </View>
      ) : null}

      {/* GitHub snooze error detail when expanded in Snoozed */}
      {section === "snoozed" && snoozeHasError && snooze?.github?.lastError ? (
        <View style={wokeLineStyle}>
          <Text
            numberOfLines={1}
            style={{ color: colors.statusWarning, fontSize: 11, lineHeight: 15, flexShrink: 1 }}
          >
            {snooze.github.lastError}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
}

function ActionIconButton({
  icon,
  label,
  color,
  onPress,
}: {
  readonly icon: string;
  readonly label: string;
  readonly color: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={4}
      onPress={onPress}
      style={iconButtonStyle}
    >
      <Icon name={icon} size={13} color={color} />
    </Pressable>
  );
}

const titleLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  minHeight: 20,
} as const;

const trailingMetaStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 6,
  marginLeft: 8,
  flexShrink: 0,
} as const;

const diffStatStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 4,
} as const;

const quickActionsStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 2,
  marginLeft: 6,
  flexShrink: 0,
} as const;

const iconButtonStyle = {
  padding: 4,
  borderRadius: 4,
} as const;

const metaLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  flexWrap: "nowrap",
  gap: 5,
  paddingLeft: 15,
  marginTop: 2,
  minWidth: 0,
} as const;

const metaItemStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 3,
  flexShrink: 0,
} as const;

const wokeLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 4,
  paddingLeft: 15,
  marginTop: 2,
  minWidth: 0,
} as const;
