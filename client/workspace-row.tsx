import type { PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import {
  useWorkspace,
  type PluginSidebarViewProps,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Fragment, useCallback, useMemo, useState, type ReactNode } from "react";
import { Image, Pressable, Text, View } from "react-native";
import {
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  type ProjectIconPayload,
  type WorkspacePrSummary,
} from "../shared/metadata";
import type { SidebarSection } from "../shared/sections";
import { RelativeAgeText, SnoozeBadgeText } from "./time-labels";
import {
  extractPressAnchor,
  openExternal,
  webRowContainerProps,
  type MenuAnchorPoint,
} from "./web";

function projectInitials(displayName: string): string {
  const words = displayName
    .trim()
    .split(/[\s._/-]+/)
    .filter((w) => w.length > 0);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
}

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
  readonly onSnooze: (ref: WorkspaceRef, anchor: MenuAnchorPoint | null) => void;
  readonly onWake: (ref: WorkspaceRef) => void;
  readonly onSettle: (ref: WorkspaceRef) => void;
  readonly onUnsettle: (ref: WorkspaceRef) => void;
  readonly onOpenMenu: (ref: WorkspaceRef, anchor: MenuAnchorPoint | null) => void;
}

export function WorkspaceRow({
  reference,
  section,
  hostLabel,
  projectIcon,
  heldWorking = false,
  view,
  callbacks,
}: {
  readonly reference: WorkspaceRef;
  readonly section: SidebarSection;
  readonly hostLabel: string | null;
  readonly projectIcon: ProjectIconPayload | null;
  readonly heldWorking?: boolean;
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
  const handleSnooze = useCallback(
    (event?: unknown) => callbacks.onSnooze(reference, extractPressAnchor(event)),
    [callbacks, reference],
  );
  const handleWake = useCallback(() => callbacks.onWake(reference), [callbacks, reference]);
  const handleSettle = useCallback(() => callbacks.onSettle(reference), [callbacks, reference]);
  const handleUnsettle = useCallback(() => callbacks.onUnsettle(reference), [callbacks, reference]);
  const handleOpenMenu = useCallback(
    (anchor: MenuAnchorPoint | null = null) => callbacks.onOpenMenu(reference, anchor),
    [callbacks, reference],
  );
  const handleOpenMenuFromPress = useCallback(
    (event?: unknown) => callbacks.onOpenMenu(reference, extractPressAnchor(event)),
    [callbacks, reference],
  );
  const handleOpenPr = useCallback(() => {
    if (pr?.url) void openExternal(pr.url);
  }, [pr?.url]);

  const webProps = useMemo(
    () =>
      webRowContainerProps({
        onHoverChange: setHovered,
        onContextMenu: (anchor) => handleOpenMenu(anchor),
      }),
    [handleOpenMenu],
  );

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

  const effectiveIndicator: WorkspaceIndicator =
    heldWorking && (row.indicator === "done" || row.indicator === "attention")
      ? "running"
      : row.indicator;
  const dotColor = indicatorColor(effectiveIndicator, colors);
  const showStatusCornerDot = effectiveIndicator !== "done";
  const rowBgColor = isSelected ? colors.surface2 : hovered ? colors.surface1 : colors.surface0;
  const showQuickActions = !compact && hovered;
  const hasDiffStat =
    row.diffStat !== null && (row.diffStat.additions > 0 || row.diffStat.deletions > 0);
  const woke = state.woke;
  const snoozeHasError = snooze?.github?.status === "error";

  // Build flat Paseo-native meta row items separated by "·" (project name always first).
  const metaNodes: Array<{ readonly key: string; readonly node: ReactNode }> = [];

  if (row.projectDisplayName) {
    metaNodes.push({
      key: "project",
      node: (
        <Pressable accessibilityRole="button" onPress={handleOpen} style={{ flexShrink: 1, minWidth: 0 }}>
          <Text
            numberOfLines={1}
            style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15 }}
          >
            {row.projectDisplayName}
          </Text>
        </Pressable>
      ),
    });
  }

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
          <Pressable accessibilityRole="button" onPress={handleOpen} style={metaItemStyle}>
            <Icon name={checks.icon} size={12} color={checks.color} />
            <Text numberOfLines={1} style={{ color: checks.color, fontSize: 11, lineHeight: 15 }}>
              {checks.label}
            </Text>
          </Pressable>
        ),
      });
    }

    if (pr.reviewDecision === "changes_requested") {
      metaNodes.push({
        key: "review",
        node: (
          <Pressable accessibilityRole="button" onPress={handleOpen}>
            <Text numberOfLines={1} style={{ color: colors.statusWarning, fontSize: 11, lineHeight: 15 }}>
              changes requested
            </Text>
          </Pressable>
        ),
      });
    } else if (pr.reviewDecision === "approved" && pr.state === "OPEN") {
      metaNodes.push({
        key: "review",
        node: (
          <Pressable accessibilityRole="button" onPress={handleOpen}>
            <Text numberOfLines={1} style={{ color: colors.statusSuccess, fontSize: 11, lineHeight: 15 }}>
              approved
            </Text>
          </Pressable>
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
        <Pressable accessibilityRole="button" onPress={handleOpen} style={metaItemStyle}>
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
        </Pressable>
      ),
    });
  }

  if (hostLabel) {
    metaNodes.push({
      key: "host",
      node: (
        <Pressable accessibilityRole="button" onPress={handleOpen}>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15 }}>
            {hostLabel}
          </Text>
        </Pressable>
      ),
    });
  }

  return (
    <View {...webProps} style={rowContainerStyle}>
      {/* Line 1: clickable left area + SIBLING trailing action slot (never nested Pressables!) */}
      <View style={titleLineStyle}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${row.title}${row.indicatorLabel ? `, ${row.indicatorLabel}` : ""}`}
          onPress={handleOpen}
          onLongPress={() => handleOpenMenu(null)}
          style={titlePressAreaStyle}
        >
          <View style={projectIconSlotStyle}>
            <View
              style={{
                width: 18,
                height: 18,
                borderRadius: 4,
                alignItems: "center",
                justifyContent: "center",
                overflow: "hidden",
                backgroundColor: projectIcon ? "transparent" : colors.surface2,
                borderWidth: projectIcon ? 0 : 1,
                borderColor: colors.border,
              }}
            >
              {projectIcon?.kind === "svg" ? (
                <Icon icon={{ svg: projectIcon.svg }} size={16} color={colors.foreground} />
              ) : projectIcon?.kind === "image" ? (
                <Image
                  source={{ uri: projectIcon.dataUri }}
                  style={{ width: 16, height: 16, borderRadius: 3 }}
                  resizeMode="contain"
                />
              ) : (
                <Text
                  numberOfLines={1}
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: 9,
                    fontWeight: "700",
                    lineHeight: 11,
                  }}
                >
                  {projectInitials(row.projectDisplayName || row.title)}
                </Text>
              )}
            </View>
            {showStatusCornerDot ? (
              <View
                style={{
                  position: "absolute",
                  right: -3,
                  bottom: -3,
                  width: 9,
                  height: 9,
                  borderRadius: 5,
                  backgroundColor: dotColor,
                  borderWidth: 1.5,
                  borderColor: rowBgColor,
                }}
              />
            ) : null}
          </View>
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
        </Pressable>

        {/* Sibling trailing slot: action buttons press independently without fighting the row */}
        {showQuickActions ? (
          <View style={quickActionsStyle}>
            {section === "snoozed" ? (
              <ActionIconButton
                icon="Bell"
                label={`Wake ${row.title}`}
                color={colors.accent}
                hoverBg={colors.surface2}
                onPress={handleWake}
              />
            ) : section === "settled" ? (
              <ActionIconButton
                icon="RotateCcw"
                label={`Un-settle ${row.title}`}
                color={colors.foregroundMuted}
                hoverBg={colors.surface2}
                onPress={handleUnsettle}
              />
            ) : (
              <>
                <ActionIconButton
                  icon="BellOff"
                  label={`Snooze ${row.title}`}
                  color={colors.foregroundMuted}
                  hoverBg={colors.surface2}
                  onPress={handleSnooze}
                />
                <ActionIconButton
                  icon="CheckCheck"
                  label={`Settle ${row.title}`}
                  color={colors.foregroundMuted}
                  hoverBg={colors.surface2}
                  onPress={handleSettle}
                />
              </>
            )}
            <ActionIconButton
              icon="MoreHorizontal"
              label={`Actions for ${row.title}`}
              color={colors.foregroundMuted}
              hoverBg={colors.surface2}
              onPress={handleOpenMenuFromPress}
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
              <Pressable accessibilityRole="button" onPress={handleOpen} style={diffStatStyle}>
                <Text style={{ color: colors.statusSuccess, fontSize: 11, lineHeight: 15 }}>
                  +{row.diffStat.additions}
                </Text>
                <Text style={{ color: colors.statusDanger, fontSize: 11, lineHeight: 15 }}>
                  -{row.diffStat.deletions}
                </Text>
              </Pressable>
            ) : null}
            {compact ? (
              <ActionIconButton
                icon="MoreHorizontal"
                label={`Actions for ${row.title}`}
                color={colors.foregroundMuted}
                hoverBg={colors.surface2}
                onPress={handleOpenMenuFromPress}
              />
            ) : null}
          </View>
        )}
      </View>

      {/* Line 2: Paseo native-style flat meta line (project name always visible first) */}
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
        <Pressable accessibilityRole="button" onPress={handleOpen} style={wokeLineStyle}>
          <Icon name="Bell" size={11} color={colors.accent} />
          <Text
            numberOfLines={1}
            style={{ color: colors.accent, fontSize: 11, lineHeight: 15, flexShrink: 1 }}
          >
            {woke.summary}
          </Text>
        </Pressable>
      ) : null}

      {/* GitHub snooze error detail when expanded in Snoozed */}
      {section === "snoozed" && snoozeHasError && snooze?.github?.lastError ? (
        <Pressable accessibilityRole="button" onPress={handleOpenMenuFromPress} style={wokeLineStyle}>
          <Text
            numberOfLines={1}
            style={{ color: colors.statusWarning, fontSize: 11, lineHeight: 15, flexShrink: 1 }}
          >
            {snooze.github.lastError}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function ActionIconButton({
  icon,
  label,
  color,
  hoverBg,
  onPress,
}: {
  readonly icon: string;
  readonly label: string;
  readonly color: string;
  readonly hoverBg: string;
  readonly onPress: (event?: unknown) => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => [
        iconButtonStyle,
        pressed ? { backgroundColor: hoverBg, opacity: 0.8 } : null,
      ]}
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

const titlePressAreaStyle = {
  flexDirection: "row",
  alignItems: "center",
  flex: 1,
  minWidth: 0,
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

const projectIconSlotStyle = {
  width: 18,
  height: 18,
  marginRight: 8,
  flexShrink: 0,
  position: "relative",
} as const;

const metaLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  flexWrap: "nowrap",
  gap: 5,
  paddingLeft: 26,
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
  paddingLeft: 26,
  marginTop: 2,
  minWidth: 0,
} as const;
