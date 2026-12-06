import type { PluginTheme, PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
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
import { runningStatusColor } from "../shared/colors";
import { shouldRecedeWorkspace, type SidebarSection } from "../shared/sections";
import { DEFAULT_CARD_DISPLAY, type CardDisplaySettings } from "../shared/settings";
import { RelativeAgeText, SnoozeBadgeText, WorkingDurationText } from "./time-labels";
import {
  extractPressAnchor,
  openExternal,
  webRowContainerProps,
  type MenuAnchorPoint,
} from "./web";

export function projectInitials(displayName: string): string {
  const words = displayName
    .trim()
    .split(/[\s._/-]+/)
    .filter((w) => w.length > 0);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
}

export function statusDotColor(
  indicator: WorkspaceIndicator,
  isWoke: boolean,
  colors: PluginTheme["colors"],
): string | null {
  switch (indicator) {
    case "needs_input":
      return colors.statusWarning;
    case "failed":
      return colors.statusDanger;
    case "running":
      return runningStatusColor(colors);
    case "attention":
      return colors.statusSuccess;
    case "done":
    default:
      return isWoke ? colors.statusWarning : null;
  }
}

export function prIconAndColor(
  pr: WorkspacePrSummary,
  colors: PluginTheme["colors"],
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

export function checksMeta(
  checksState: WorkspacePrSummary["checksState"],
  colors: PluginTheme["colors"],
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
  branch: workspace.branch,
  indicator: workspace.indicator,
  indicatorLabel: workspace.indicatorLabel,
  statusEnteredAt: workspace.statusEnteredAt,
  lastPromptAt: workspace.lastPromptAt,
  createdAt: workspace.createdAt,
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
  readonly onUnhide: (ref: WorkspaceRef) => void;
  readonly onOpenMenu: (ref: WorkspaceRef, anchor: MenuAnchorPoint | null) => void;
}

export function WorkspaceRow({
  reference,
  section,
  hostLabel,
  projectIcon,
  cardDisplay = DEFAULT_CARD_DISPLAY,
  heldWorking = false,
  view,
  callbacks,
}: {
  readonly reference: WorkspaceRef;
  readonly section: SidebarSection;
  readonly hostLabel: string | null;
  readonly projectIcon: ProjectIconPayload | null;
  readonly cardDisplay?: CardDisplaySettings;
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
  const handleUnhide = useCallback(() => callbacks.onUnhide(reference), [callbacks, reference]);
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

  if (!row || !state) return null;

  const effectiveIndicator: WorkspaceIndicator =
    heldWorking && (row.indicator === "done" || row.indicator === "attention")
      ? "running"
      : row.indicator;

  const woke = section !== "snoozed" && section !== "settled" && section !== "hidden" ? state.woke : null;
  const isWoke = woke !== null;
  const isSlim = section === "snoozed" || section === "settled" || section === "hidden";
  const snoozeHasError = snooze?.github?.status === "error";
  const showQuickActions = !compact && hovered;
  const hasDiffStat =
    cardDisplay.showDiffStat &&
    row.diffStat !== null &&
    (row.diffStat.additions > 0 || row.diffStat.deletions > 0);

  const regenMs = state.regenerateTitleRequestedAt
    ? Date.parse(state.regenerateTitleRequestedAt)
    : Number.NaN;
  const isRegeneratingTitle = Number.isFinite(regenMs) && Date.now() - regenMs < 90_000;

  const shouldRecede =
    cardDisplay.recedeWorkingRows &&
    shouldRecedeWorkspace({
      indicator: effectiveIndicator,
      isWoke,
      isSelected,
    });

  // Row recession: working rows fade gently at rest (restoring on hover);
  // settled & hidden rows dim until hovered.
  const rowOpacity = hovered
    ? 1
    : section === "settled" || section === "hidden"
      ? 0.72
      : shouldRecede && effectiveIndicator === "running"
        ? 0.7
        : 1;

  const rowBgColor = isSelected ? colors.surface2 : hovered ? colors.surface1 : colors.surface0;
  const dotColor = statusDotColor(effectiveIndicator, isWoke, colors);

  const renderProjectIcon = (size: number, dimWhenSlim: boolean) => (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: 4,
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
        backgroundColor: projectIcon ? "transparent" : colors.surface2,
        borderWidth: projectIcon ? 0 : 1,
        borderColor: colors.border,
        opacity: dimWhenSlim && !isSelected && !hovered ? 0.45 : 1,
      }}
    >
      {projectIcon?.kind === "svg" ? (
        <Icon icon={{ svg: projectIcon.svg }} size={size - 2} color={colors.foreground} />
      ) : projectIcon?.kind === "image" ? (
        <Image
          source={{ uri: projectIcon.dataUri }}
          style={{ width: size - 1, height: size - 1, borderRadius: 3 }}
          resizeMode="contain"
        />
      ) : (
        <Text
          numberOfLines={1}
          style={{
            color: colors.foregroundMuted,
            fontSize: size >= 18 ? 9 : 8,
            fontWeight: "700",
            lineHeight: size >= 18 ? 11 : 10,
          }}
        >
          {projectInitials(row.projectDisplayName || row.title)}
        </Text>
      )}
    </View>
  );

  // ── Slim row for Snoozed, Settled & Hidden shelves ──
  if (isSlim) {
    return (
      <View
        {...webProps}
        style={{
          position: "relative",
          paddingHorizontal: 10,
          paddingVertical: 5,
          marginHorizontal: 4,
          borderRadius: 6,
          backgroundColor: isSelected ? colors.surface2 : hovered ? colors.surface1 : "transparent",
          opacity: rowOpacity,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={row.title}
          onPress={handleOpen}
          onLongPress={() => handleOpenMenu(null)}
          style={fullRowHitTargetStyle}
        />

        <View pointerEvents="box-none" style={slimRowLineStyle}>
          <View pointerEvents="none" style={slimPressAreaStyle}>
            {cardDisplay.showProjectIcon ? (
              <View style={fixedIconWrapStyle}>{renderProjectIcon(16, true)}</View>
            ) : null}
            <Text
              numberOfLines={1}
              style={{
                color: isSelected || hovered ? colors.foreground : colors.foregroundMuted,
                fontSize: 13,
                lineHeight: 19,
                fontWeight: isSelected ? "500" : "400",
                opacity: isRegeneratingTitle ? 0.55 : 1,
                flex: 1,
                minWidth: 0,
              }}
            >
              {row.title}
            </Text>
          </View>

          {cardDisplay.showPullRequest && pr && !showQuickActions ? (
            <Pressable
              accessibilityRole="link"
              accessibilityLabel={`Open pull request #${pr.number}`}
              onPress={handleOpenPr}
              style={metaItemStyle}
            >
              <Icon
                name={prIconAndColor(pr, colors).icon}
                size={12}
                color={prIconAndColor(pr, colors).color}
              />
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15 }}>
                #{pr.number}
              </Text>
            </Pressable>
          ) : null}

          {showQuickActions ? (
            <View style={quickActionsStyle}>
              {section === "snoozed" ? (
                <ActionIconButton
                  icon="Bell"
                  label={`Wake ${row.title}`}
                  color={colors.foregroundMuted}
                  hoverBg={colors.surface2}
                  onPress={handleWake}
                />
              ) : section === "hidden" ? (
                <ActionIconButton
                  icon="Eye"
                  label={`Unhide ${row.title}`}
                  color={colors.foregroundMuted}
                  hoverBg={colors.surface2}
                  onPress={handleUnhide}
                />
              ) : (
                <ActionIconButton
                  icon="RotateCcw"
                  label={`Un-settle ${row.title}`}
                  color={colors.foregroundMuted}
                  hoverBg={colors.surface2}
                  onPress={handleUnsettle}
                />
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
            <View pointerEvents={compact ? "box-none" : "none"} style={trailingMetaStyle}>
              <View pointerEvents="none" style={metaItemStyle}>
                {section === "snoozed" && snooze ? (
                  <View style={metaItemStyle}>
                    <Icon
                      name={snoozeHasError ? "AlertTriangle" : snooze.mode === "time" ? "Clock" : "BellOff"}
                      size={11}
                      color={snoozeHasError ? colors.statusWarning : colors.foregroundMuted}
                    />
                    <SnoozeBadgeText
                      snooze={snooze}
                      style={{
                        color: snoozeHasError ? colors.statusWarning : colors.foregroundMuted,
                        fontSize: 11,
                        lineHeight: 15,
                      }}
                    />
                  </View>
                ) : section === "hidden" ? (
                  cardDisplay.showStatusBadge && effectiveIndicator === "running" ? (
                    <Text style={{ color: runningStatusColor(colors), fontSize: 11, lineHeight: 15 }}>Working</Text>
                  ) : cardDisplay.showStatusBadge && effectiveIndicator === "needs_input" ? (
                    <Text style={{ color: colors.statusWarning, fontSize: 11, lineHeight: 15 }}>Input</Text>
                  ) : cardDisplay.showRelativeAge && (row.lastPromptAt ?? state.hiddenAt) ? (
                    <RelativeAgeText
                      isoTimestamp={(row.lastPromptAt ?? state.hiddenAt)!}
                      style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15 }}
                    />
                  ) : null
                ) : section === "settled" && cardDisplay.showRelativeAge && state.settledAt ? (
                  <RelativeAgeText
                    isoTimestamp={state.settledAt}
                    style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15 }}
                  />
                ) : null}
              </View>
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

        {section === "snoozed" && snoozeHasError && snooze?.github?.lastError ? (
          <Pressable accessibilityRole="button" onPress={handleOpenMenuFromPress} style={subLineStyle}>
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

  // ── Native Paseo-style 2-line row (auto-collapses to 1 line when meta is empty) ──
  const statusBadge: {
    readonly label: string;
    readonly color: string;
    readonly showDuration?: boolean;
  } | null = cardDisplay.showStatusBadge
    ? effectiveIndicator === "running"
      ? { label: "Working", color: runningStatusColor(colors), showDuration: true }
      : effectiveIndicator === "needs_input"
        ? { label: "Input", color: colors.statusWarning }
        : effectiveIndicator === "failed"
          ? { label: "Failed", color: colors.statusDanger }
          : isWoke
            ? { label: "Woke", color: colors.statusWarning }
            : effectiveIndicator === "attention"
              ? { label: "Done", color: colors.statusSuccess }
              : null
    : null;

  const restingAgeIso = cardDisplay.showRelativeAge
    ? (row.statusEnteredAt ?? row.lastPromptAt ?? row.createdAt)
    : null;
  const workingStartedAt = row.statusEnteredAt ?? row.lastPromptAt ?? row.createdAt;
  const showAgeOnTitleLine = Boolean(restingAgeIso) && !hasDiffStat && !statusBadge;

  // Flat `·`-separated subtitle items (mirrors Paseo's WorkspaceMetaRow).
  const metaNodes: Array<{ readonly key: string; readonly node: ReactNode }> = [];

  if (cardDisplay.showProjectName && row.projectDisplayName) {
    metaNodes.push({
      key: "project",
      node: (
        <View pointerEvents="none" style={metaShrinkStyle}>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
            {row.projectDisplayName}
          </Text>
        </View>
      ),
    });
  }

  if (statusBadge) {
    metaNodes.push({
      key: "status",
      node: (
        <View pointerEvents="none" style={metaItemStyle}>
          <Text
            numberOfLines={1}
            style={{ color: statusBadge.color, fontSize: 11.5, lineHeight: 16, fontWeight: "500" }}
          >
            {statusBadge.label}
          </Text>
          {statusBadge.showDuration && cardDisplay.showWorkingDuration ? (
            <WorkingDurationText
              startedAt={workingStartedAt}
              style={{ color: statusBadge.color, fontSize: 11.5, lineHeight: 16, fontWeight: "500" }}
            />
          ) : null}
        </View>
      ),
    });
  }

  if (cardDisplay.showBranch && row.branch) {
    metaNodes.push({
      key: "branch",
      node: (
        <View pointerEvents="none" style={branchInlineStyle}>
          <View style={fixedIconWrapStyle}>
            <Icon name="GitBranch" size={11} color={colors.foregroundMuted} />
          </View>
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{ color: colors.foregroundMuted, fontSize: 11.5, lineHeight: 16, flexShrink: 1, minWidth: 0 }}
          >
            {row.branch}
          </Text>
        </View>
      ),
    });
  }

  if (cardDisplay.showPullRequest && pr) {
    const prVisual = prIconAndColor(pr, colors);
    const checks = cardDisplay.showPrChecks ? checksMeta(pr.checksState, colors) : null;
    metaNodes.push({
      key: "pr",
      node: (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={`Open pull request #${pr.number}${checks ? `, checks ${checks.label}` : ""}`}
          onPress={handleOpenPr}
          style={metaItemStyle}
        >
          <Icon name={prVisual.icon} size={12} color={prVisual.color} />
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
            #{pr.number}
            {prVisual.suffix}
          </Text>
          {checks ? <Icon name={checks.icon} size={11} color={checks.color} /> : null}
          {cardDisplay.showPrChecks && pr.reviewDecision === "changes_requested" ? (
            <Icon name="MessageSquareWarning" size={11} color={colors.statusWarning} />
          ) : cardDisplay.showPrChecks && pr.reviewDecision === "approved" && pr.state === "OPEN" ? (
            <Icon name="Check" size={11} color={colors.statusSuccess} />
          ) : null}
        </Pressable>
      ),
    });
  } else if (cardDisplay.showPullRequest && state.githubTarget?.kind === "issue") {
    const issue = state.githubTarget;
    metaNodes.push({
      key: "issue",
      node: (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={`Open issue #${issue.number}`}
          onPress={() => void openExternal(issue.url)}
          style={metaItemStyle}
        >
          <Icon name="CircleDot" size={12} color={colors.statusSuccess} />
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
            #{issue.number}
          </Text>
        </Pressable>
      ),
    });
  }

  if (cardDisplay.showHostLabel && hostLabel) {
    metaNodes.push({
      key: "host",
      node: (
        <View pointerEvents="none" style={metaShrinkStyle}>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
            {hostLabel}
          </Text>
        </View>
      ),
    });
  }

  if (restingAgeIso && !showAgeOnTitleLine && !statusBadge) {
    metaNodes.push({
      key: "age",
      node: (
        <View pointerEvents="none">
          <RelativeAgeText
            isoTimestamp={restingAgeIso}
            style={{ color: colors.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}
          />
        </View>
      ),
    });
  }

  const hasLeadingVisual = cardDisplay.showProjectIcon || dotColor !== null;
  const hasMetaRow = metaNodes.length > 0;
  const isSingleLine = !hasMetaRow && !woke;
  const leadingWidthOffset = cardDisplay.showProjectIcon ? 26 : dotColor !== null ? 16 : 0;

  return (
    <View
      {...webProps}
      style={{
        position: "relative",
        paddingHorizontal: 10,
        paddingVertical: isSingleLine ? 5 : 6,
        marginHorizontal: 4,
        borderRadius: 6,
        backgroundColor: isSelected ? colors.surface2 : hovered ? colors.surface1 : "transparent",
        opacity: rowOpacity,
      }}
    >
      {/* Full-box hit target so clicking any pixel of the card switches to this workspace */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${row.title}${statusBadge ? `, ${statusBadge.label}` : ""}${row.projectDisplayName ? `, ${row.projectDisplayName}` : ""}`}
        onPress={handleOpen}
        onLongPress={() => handleOpenMenu(null)}
        style={fullRowHitTargetStyle}
      />

      {/* Line 1: Leading visual (icon + corner status dot) + Title + SIBLING trailing diffstat / age / hover actions */}
      <View pointerEvents="box-none" style={titleLineStyle}>
        <View pointerEvents="none" style={titlePressAreaStyle}>
          {hasLeadingVisual ? (
            cardDisplay.showProjectIcon ? (
              <View style={projectIconSlotStyle}>
                {renderProjectIcon(18, false)}
                {dotColor ? (
                  <View
                    style={{
                      position: "absolute",
                      right: -2,
                      bottom: -2,
                      width: 8,
                      height: 8,
                      borderRadius: 4,
                      backgroundColor: dotColor,
                      borderWidth: 1.5,
                      borderColor: rowBgColor,
                    }}
                  />
                ) : null}
              </View>
            ) : dotColor ? (
              <View style={standaloneDotSlotStyle}>
                <View
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 4,
                    backgroundColor: dotColor,
                  }}
                />
              </View>
            ) : null
          ) : null}

          <Text
            numberOfLines={1}
            style={{
              color: colors.foreground,
              fontSize: 13.5,
              lineHeight: 20,
              fontWeight: isSelected || isWoke || effectiveIndicator === "attention" ? "500" : "400",
              opacity: isRegeneratingTitle ? 0.55 : shouldRecede && !hovered ? 0.76 : 1,
              flex: 1,
              minWidth: 0,
            }}
          >
            {row.title}
          </Text>
        </View>

        {showQuickActions ? (
          <View style={quickActionsStyle}>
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
            <ActionIconButton
              icon="MoreHorizontal"
              label={`Actions for ${row.title}`}
              color={colors.foregroundMuted}
              hoverBg={colors.surface2}
              onPress={handleOpenMenuFromPress}
            />
          </View>
        ) : (
          <View pointerEvents={compact ? "box-none" : "none"} style={trailingMetaStyle}>
            <View pointerEvents="none" style={metaItemStyle}>
              {section === "pinned" ? (
                <Icon name="Pin" size={11} color={colors.foregroundMuted} />
              ) : null}
              {hasDiffStat && row.diffStat ? (
                <View style={diffStatStyle}>
                  <Text style={{ color: colors.statusSuccess, fontSize: 11.5, lineHeight: 16 }}>
                    +{row.diffStat.additions}
                  </Text>
                  <Text style={{ color: colors.statusDanger, fontSize: 11.5, lineHeight: 16 }}>
                    -{row.diffStat.deletions}
                  </Text>
                </View>
              ) : showAgeOnTitleLine && restingAgeIso ? (
                <RelativeAgeText
                  isoTimestamp={restingAgeIso}
                  style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}
                />
              ) : null}
            </View>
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

      {/* Line 2: Flat `·`-separated native Paseo subtitle aligned beneath the title */}
      {hasMetaRow ? (
        <View pointerEvents="box-none" style={[metaLineStyle, { paddingLeft: leadingWidthOffset }]}>
          {metaNodes.map((item, idx) => (
            <Fragment key={item.key}>
              {idx > 0 ? (
                <View pointerEvents="none">
                  <Text style={{ color: colors.foregroundMuted, fontSize: 11.5, lineHeight: 16, opacity: 0.6 }}>
                    ·
                  </Text>
                </View>
              ) : null}
              {item.node}
            </Fragment>
          ))}
        </View>
      ) : null}

      {/* Woke reason line (only while freshly woken & unvisited) */}
      {woke ? (
        <View pointerEvents="none" style={[wokeLineStyle, { paddingLeft: leadingWidthOffset }]}>
          <Icon name="Bell" size={11} color={colors.statusWarning} />
          <Text
            numberOfLines={1}
            style={{ color: colors.statusWarning, fontSize: 11, lineHeight: 15, flexShrink: 1 }}
          >
            {woke.summary}
          </Text>
        </View>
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

const fullRowHitTargetStyle = {
  position: "absolute",
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  borderRadius: 6,
} as const;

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

const projectIconSlotStyle = {
  width: 18,
  height: 18,
  marginRight: 8,
  flexShrink: 0,
  position: "relative",
} as const;

const standaloneDotSlotStyle = {
  width: 10,
  height: 18,
  marginRight: 6,
  flexShrink: 0,
  alignItems: "center",
  justifyContent: "center",
} as const;

const metaLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  flexWrap: "nowrap",
  gap: 5,
  marginTop: 2,
  minWidth: 0,
  overflow: "hidden",
} as const;

const metaShrinkStyle = {
  flexShrink: 1,
  minWidth: 0,
} as const;

const branchInlineStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 3,
  flexShrink: 2,
  minWidth: 0,
  overflow: "hidden",
} as const;

const slimRowLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  minHeight: 22,
  gap: 8,
} as const;

const slimPressAreaStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 8,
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
  flexShrink: 0,
} as const;

const quickActionsStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 2,
  marginLeft: 6,
  flexShrink: 0,
} as const;

const iconButtonStyle = {
  padding: 3,
  borderRadius: 4,
} as const;

const fixedIconWrapStyle = {
  flexShrink: 0,
} as const;

const metaItemStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 3,
  flexShrink: 0,
} as const;

const subLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 4,
  paddingLeft: 24,
  marginTop: 2,
  minWidth: 0,
} as const;

const wokeLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 4,
  marginTop: 2,
  minWidth: 0,
} as const;

export const rowLayoutStyles = {
  titleLine: titleLineStyle,
  titlePressArea: titlePressAreaStyle,
  projectIconSlot: projectIconSlotStyle,
  standaloneDotSlot: standaloneDotSlotStyle,
  metaLine: metaLineStyle,
  branchInline: branchInlineStyle,
  trailingMeta: trailingMetaStyle,
  diffStat: diffStatStyle,
  fixedIconWrap: fixedIconWrapStyle,
  metaItem: metaItemStyle,
} as const;
