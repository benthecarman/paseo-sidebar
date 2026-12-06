import type { PluginTheme, PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import {
  useWorkspace,
  type PluginSidebarViewProps,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { Image, Pressable, Text, View } from "react-native";
import {
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  type ProjectIconPayload,
  type WorkspacePrSummary,
} from "../shared/metadata";
import { shouldRecedeWorkspace, type SidebarSection } from "../shared/sections";
import { DEFAULT_CARD_DISPLAY, type CardDisplaySettings } from "../shared/settings";
import { RelativeAgeText, SnoozeBadgeText, WorkingDurationText } from "./time-labels";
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

  // Row recession: working rows fade to ~70% at rest (restoring on hover),
  // and settled rows dim gently until hovered.
  const rowOpacity = hovered
    ? 1
    : section === "settled" || section === "hidden"
      ? 0.72
      : shouldRecede && effectiveIndicator === "running"
        ? 0.7
        : 1;

  const rowContainerStyle = {
    paddingHorizontal: 10,
    paddingVertical: isSlim ? 6 : 7,
    marginHorizontal: 4,
    marginVertical: isSlim ? 0 : 1,
    borderRadius: 6,
    backgroundColor: isSelected ? colors.surface2 : hovered ? colors.surface1 : "transparent",
    opacity: rowOpacity,
  } as const;

  const projectIconElement = (
    <View
      style={{
        width: 16,
        height: 16,
        borderRadius: 4,
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
        backgroundColor: projectIcon ? "transparent" : colors.surface2,
        borderWidth: projectIcon ? 0 : 1,
        borderColor: colors.border,
        opacity: isSlim && !isSelected && !hovered ? 0.45 : 1,
      }}
    >
      {projectIcon?.kind === "svg" ? (
        <Icon icon={{ svg: projectIcon.svg }} size={14} color={colors.foreground} />
      ) : projectIcon?.kind === "image" ? (
        <Image
          source={{ uri: projectIcon.dataUri }}
          style={{ width: 15, height: 15, borderRadius: 3 }}
          resizeMode="contain"
        />
      ) : (
        <Text
          numberOfLines={1}
          style={{
            color: colors.foregroundMuted,
            fontSize: 8,
            fontWeight: "700",
            lineHeight: 10,
          }}
        >
          {projectInitials(row.projectDisplayName || row.title)}
        </Text>
      )}
    </View>
  );

  // ── Slim row for Snoozed & Settled shelves ──
  if (isSlim) {
    return (
      <View {...webProps} style={rowContainerStyle}>
        <View style={slimRowLineStyle}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={row.title}
            onPress={handleOpen}
            onLongPress={() => handleOpenMenu(null)}
            style={slimPressAreaStyle}
          >
            {cardDisplay.showProjectIcon ? projectIconElement : null}
            <Text
              numberOfLines={1}
              style={{
                color: isSelected || hovered ? colors.foreground : colors.foregroundMuted,
                fontSize: 13,
                lineHeight: 18,
                fontWeight: isSelected ? "500" : "400",
                opacity: isRegeneratingTitle ? 0.55 : 1,
                flex: 1,
                minWidth: 0,
              }}
            >
              {row.title}
            </Text>
          </Pressable>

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
                  color={colors.accent}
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
            <View style={trailingMetaStyle}>
              {section === "snoozed" && snooze ? (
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
              ) : section === "hidden" ? (
                cardDisplay.showStatusBadge && effectiveIndicator === "running" ? (
                  <View style={metaItemStyle}>
                    <Icon name="CircleDashed" size={11} color={colors.accent} />
                    <Text style={{ color: colors.accent, fontSize: 11, lineHeight: 15 }}>Working</Text>
                  </View>
                ) : cardDisplay.showStatusBadge && effectiveIndicator === "needs_input" ? (
                  <View style={metaItemStyle}>
                    <Icon name="MessageCircleQuestion" size={11} color={colors.statusWarning} />
                    <Text style={{ color: colors.statusWarning, fontSize: 11, lineHeight: 15 }}>Input</Text>
                  </View>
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

  // ── Card row for Pinned & Active ──
  const rawTopStatus: {
    readonly icon: string;
    readonly label: string;
    readonly color: string;
    readonly showDuration?: boolean;
  } | null =
    effectiveIndicator === "running"
      ? {
          icon: "CircleDashed",
          label: "Working",
          color: colors.accent,
          showDuration: true,
        }
      : effectiveIndicator === "needs_input"
        ? {
            icon: "MessageCircleQuestion",
            label: "Input",
            color: colors.statusWarning,
          }
        : effectiveIndicator === "failed"
          ? {
              icon: "CircleAlert",
              label: "Failed",
              color: colors.statusDanger,
            }
          : isWoke
            ? {
                icon: "AlarmClock",
                label: "Woke",
                color: colors.statusWarning,
              }
            : effectiveIndicator === "attention"
              ? {
                  icon: "CircleCheck",
                  label: "Done",
                  color: colors.statusSuccess,
                }
              : null;

  const topStatus = cardDisplay.showStatusBadge ? rawTopStatus : null;
  const restingAgeIso = cardDisplay.showRelativeAge
    ? (row.statusEnteredAt ?? row.lastPromptAt ?? row.createdAt)
    : null;
  const workingStartedAt = row.statusEnteredAt ?? row.lastPromptAt ?? row.createdAt;

  const visibleProjectName = cardDisplay.showProjectName ? row.projectDisplayName : null;
  const visibleHostLabel = cardDisplay.showHostLabel ? hostLabel : null;
  // Only render a separate top header row when project name or host label is visible;
  // otherwise fold the icon, pin, status/age, and hover actions cleanly onto the title row.
  const showHeaderRow = Boolean(visibleProjectName) || Boolean(visibleHostLabel);

  // Bottom meta: branch (flexible, truncates cleanly) on the left; PR/issue + diffstat fixed on the right.
  const visibleBranch = cardDisplay.showBranch ? row.branch : null;
  const visiblePr = cardDisplay.showPullRequest ? pr : null;
  const visibleIssue =
    cardDisplay.showPullRequest && !visiblePr && state.githubTarget?.kind === "issue"
      ? state.githubTarget
      : null;
  const prVisual = visiblePr ? prIconAndColor(visiblePr, colors) : null;
  const checks = visiblePr && cardDisplay.showPrChecks ? checksMeta(visiblePr.checksState, colors) : null;
  const hasBottomMeta =
    Boolean(visibleBranch) || Boolean(visiblePr) || Boolean(visibleIssue) || hasDiffStat;

  const lineCount = (showHeaderRow ? 1 : 0) + 1 + (hasBottomMeta ? 1 : 0) + (woke ? 1 : 0);
  const dynamicCardContainerStyle = {
    paddingHorizontal: 10,
    paddingVertical: lineCount === 1 ? 5 : lineCount === 2 ? 6 : 7,
    marginHorizontal: 4,
    marginVertical: lineCount === 1 ? 0 : 1,
    borderRadius: 6,
    backgroundColor: isSelected ? colors.surface2 : hovered ? colors.surface1 : "transparent",
    opacity: rowOpacity,
  } as const;

  const quickActionsNode = (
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
  );

  const rightStatusSlotNode = showQuickActions ? (
    quickActionsNode
  ) : (
    <View style={trailingMetaStyle}>
      {topStatus ? (
        <Pressable accessibilityRole="button" onPress={handleOpen} style={statusPillStyle}>
          <Icon name={topStatus.icon} size={13} color={topStatus.color} />
          <Text
            numberOfLines={1}
            style={{
              color: topStatus.color,
              fontSize: 11.5,
              lineHeight: 16,
              fontWeight: "500",
            }}
          >
            {topStatus.label}
          </Text>
          {topStatus.showDuration && cardDisplay.showWorkingDuration ? (
            <WorkingDurationText
              startedAt={workingStartedAt}
              style={{
                color: topStatus.color,
                fontSize: 11.5,
                lineHeight: 16,
                fontWeight: "500",
              }}
            />
          ) : null}
        </Pressable>
      ) : restingAgeIso ? (
        <RelativeAgeText
          isoTimestamp={restingAgeIso}
          style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}
        />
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
  );

  const inlineBottomIndent = !showHeaderRow && cardDisplay.showProjectIcon ? 22 : 0;

  return (
    <View {...webProps} style={dynamicCardContainerStyle}>
      {/* Line 1 (only when project name or host label is visible) */}
      {showHeaderRow ? (
        <View style={headerLineStyle}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${row.title}${topStatus ? `, ${topStatus.label}` : ""}${visibleProjectName ? `, ${visibleProjectName}` : ""}`}
            onPress={handleOpen}
            onLongPress={() => handleOpenMenu(null)}
            style={headerLeftPressStyle}
          >
            {cardDisplay.showProjectIcon ? (
              <View style={fixedIconWrapStyle}>{projectIconElement}</View>
            ) : null}
            {visibleProjectName ? (
              <Text
                numberOfLines={1}
                style={{
                  color: colors.foregroundMuted,
                  fontSize: 11.5,
                  lineHeight: 16,
                  fontWeight: shouldRecede ? "400" : "500",
                  flexShrink: 1,
                  minWidth: 0,
                }}
              >
                {visibleProjectName}
              </Text>
            ) : null}
            {visibleHostLabel ? (
              <>
                {visibleProjectName ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 16, opacity: 0.6 }}>
                    ·
                  </Text>
                ) : null}
                <Text
                  numberOfLines={1}
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: 11,
                    lineHeight: 16,
                    opacity: 0.75,
                    flexShrink: 2,
                    minWidth: 0,
                  }}
                >
                  {visibleHostLabel}
                </Text>
              </>
            ) : null}
            {section === "pinned" ? (
              <View style={fixedIconWrapStyle}>
                <Icon name="Pin" size={11} color={colors.foregroundMuted} />
              </View>
            ) : null}
          </Pressable>

          {/* Sibling right slot: status label at rest, swaps to hover actions on hover */}
          {rightStatusSlotNode}
        </View>
      ) : null}

      {/* Title row: full-width when header is shown, or folds icon + pin + right status slot inline */}
      <View style={showHeaderRow ? titleRowStyle : titleRowCompactStyle}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${row.title}${topStatus ? `, ${topStatus.label}` : ""}`}
          onPress={handleOpen}
          onLongPress={() => handleOpenMenu(null)}
          style={showHeaderRow ? titlePressStyle : inlineTitlePressStyle}
        >
          {!showHeaderRow && cardDisplay.showProjectIcon ? (
            <View style={fixedIconWrapStyle}>{projectIconElement}</View>
          ) : null}
          <Text
            numberOfLines={1}
            style={{
              color: shouldRecede && !hovered ? colors.foregroundMuted : colors.foreground,
              fontSize: 13,
              lineHeight: 18,
              fontWeight: shouldRecede ? "400" : "500",
              opacity: isRegeneratingTitle ? 0.55 : 1,
              flex: 1,
              minWidth: 0,
            }}
          >
            {row.title}
          </Text>
          {!showHeaderRow && section === "pinned" ? (
            <View style={fixedIconWrapStyle}>
              <Icon name="Pin" size={11} color={colors.foregroundMuted} />
            </View>
          ) : null}
        </Pressable>
        {!showHeaderRow ? rightStatusSlotNode : null}
      </View>

      {/* Bottom meta: Branch (left, truncates cleanly) + PR/checks/review + diffstat (right) */}
      {hasBottomMeta ? (
        <View
          style={
            inlineBottomIndent > 0
              ? [bottomMetaLineStyle, { paddingLeft: inlineBottomIndent }]
              : bottomMetaLineStyle
          }
        >
          {visibleBranch ? (
            <Pressable accessibilityRole="button" onPress={handleOpen} style={branchItemStyle}>
              <View style={fixedIconWrapStyle}>
                <Icon name="GitBranch" size={11} color={colors.foregroundMuted} />
              </View>
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={{
                  color: colors.foregroundMuted,
                  fontSize: 11,
                  lineHeight: 15,
                  opacity: 0.85,
                  flexShrink: 1,
                  minWidth: 0,
                }}
              >
                {visibleBranch}
              </Text>
            </Pressable>
          ) : (
            <View style={{ flex: 1 }} />
          )}

          <View style={bottomMetaRightStyle}>
            {visiblePr && prVisual ? (
              <Pressable
                accessibilityRole="link"
                accessibilityLabel={`Open pull request #${visiblePr.number}${checks ? `, checks ${checks.label}` : ""}`}
                onPress={handleOpenPr}
                style={metaItemStyle}
              >
                <Icon name={prVisual.icon} size={12} color={prVisual.color} />
                <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15 }}>
                  #{visiblePr.number}
                  {prVisual.suffix}
                </Text>
                {checks ? <Icon name={checks.icon} size={11} color={checks.color} /> : null}
                {cardDisplay.showPrChecks && visiblePr.reviewDecision === "changes_requested" ? (
                  <Icon name="MessageSquareWarning" size={11} color={colors.statusWarning} />
                ) : cardDisplay.showPrChecks &&
                  visiblePr.reviewDecision === "approved" &&
                  visiblePr.state === "OPEN" ? (
                  <Icon name="Check" size={11} color={colors.statusSuccess} />
                ) : null}
              </Pressable>
            ) : visibleIssue ? (
              <Pressable
                accessibilityRole="link"
                accessibilityLabel={`Open issue #${visibleIssue.number}`}
                onPress={() => void openExternal(visibleIssue.url)}
                style={metaItemStyle}
              >
                <Icon name="CircleDot" size={12} color={colors.statusSuccess} />
                <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15 }}>
                  #{visibleIssue.number}
                </Text>
              </Pressable>
            ) : null}

            {hasDiffStat && row.diffStat ? (
              <Pressable accessibilityRole="button" onPress={handleOpen} style={diffStatStyle}>
                <Text style={{ color: colors.statusSuccess, fontSize: 11, lineHeight: 15 }}>
                  +{row.diffStat.additions}
                </Text>
                <Text style={{ color: colors.statusDanger, fontSize: 11, lineHeight: 15 }}>
                  -{row.diffStat.deletions}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* Woke reason line (only while freshly woken & unvisited) */}
      {woke ? (
        <Pressable
          accessibilityRole="button"
          onPress={handleOpen}
          style={
            inlineBottomIndent > 0
              ? [wokeLineStyle, { paddingLeft: inlineBottomIndent }]
              : wokeLineStyle
          }
        >
          <Icon name="Bell" size={11} color={colors.statusWarning} />
          <Text
            numberOfLines={1}
            style={{ color: colors.statusWarning, fontSize: 11, lineHeight: 15, flexShrink: 1 }}
          >
            {woke.summary}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const PASEO_FAVICON_SVG =
  '<svg width="48" height="48" viewBox="0 0 700 700" fill="none" xmlns="http://www.w3.org/2000/svg"><rect width="700" height="700" rx="156" fill="#000000" /><path d="M456.84 526.11C462.73 521.72 467.57 517.89 471.79 514.38C476.02 510.88 479.65 507.69 483.14 504.58C486.63 501.46 489.94 498.44 493.24 495.35C496.54 492.27 499.85 489.11 503.26 485.77C506.67 482.44 510.16 478.96 513.7 475.36C517.23 471.76 520.81 468.03 524.4 464.2C527.99 460.37 531.59 456.44 535.18 452.41C538.77 448.39 542.36 444.27 545.89 440.08C549.42 435.9 552.88 431.65 556.23 427.37C559.58 423.08 562.81 418.77 565.83 414.39C568.86 410.01 571.68 405.57 574.2 401.02C576.72 396.48 578.95 391.82 580.73 387C582.5 382.18 583.83 377.16 584.55 371.94C585.27 366.73 585.37 361.37 584.63 356.15C583.9 350.93 582.28 345.83 579.74 341.22C577.21 336.62 573.83 332.53 569.82 329.45C565.81 326.37 561.14 324.38 556.21 323.54C551.28 322.69 546.1 322.94 541.16 324.13C536.22 325.32 531.58 327.49 527.2 330.24C522.82 332.99 518.68 336.32 514.69 339.8C510.7 343.27 506.85 346.9 503.11 350.61C499.36 354.32 495.71 358.12 492.11 361.94C488.51 365.76 484.97 369.62 481.47 373.49C477.98 377.37 474.53 381.27 471.12 385.19C467.71 389.11 464.33 393.05 460.99 397C457.65 400.94 454.33 404.9 451.04 408.87C447.74 412.83 444.47 416.8 441.21 420.78C437.95 424.75 434.7 428.73 431.46 432.71C428.22 436.69 424.98 440.68 421.74 444.67C418.5 448.66 415.27 452.66 412.02 456.67C408.78 460.68 405.52 464.69 402.26 468.72C398.99 472.75 395.71 476.78 392.41 480.83C389.11 484.88 385.78 488.95 382.42 493.02C379.06 497.09 375.66 501.16 372.22 505.23C368.78 509.3 365.28 513.37 361.73 517.41C358.17 521.45 354.55 525.46 350.85 529.41C347.14 533.36 343.36 537.24 339.47 541.02C335.59 544.8 331.62 548.47 327.54 551.97C323.45 555.47 319.27 558.81 314.98 561.93C310.68 565.05 306.29 567.97 301.8 570.62C297.31 573.28 292.72 575.68 288.04 577.8C283.37 579.92 278.61 581.75 273.79 583.28C268.96 584.81 264.07 586.03 259.14 586.93C254.2 587.83 249.23 588.4 244.24 588.64C239.25 588.88 234.24 588.79 229.26 588.36C224.28 587.93 219.32 587.16 214.42 586.06C209.51 584.95 204.67 583.52 199.91 581.77C195.16 580.01 190.5 577.94 185.97 575.56C181.45 573.19 177.05 570.51 172.82 567.55C168.58 564.59 164.52 561.36 160.64 557.87C156.77 554.39 153.09 550.65 149.64 546.7C146.19 542.75 142.95 538.58 139.97 534.23C136.98 529.88 134.23 525.34 131.75 520.67C129.27 515.99 127.04 511.16 125.09 506.23C123.15 501.3 121.47 496.26 120.08 491.16C118.69 486.05 117.57 480.88 116.75 475.67C115.93 470.47 115.39 465.24 115.14 460.02C114.89 454.79 114.93 449.58 115.26 444.41C115.58 439.24 116.2 434.12 117.1 429.08C117.99 424.04 119.18 419.08 120.64 414.24C122.11 409.4 123.86 404.67 125.88 400.08C127.91 395.49 130.21 391.05 132.78 386.77C135.36 382.5 138.21 378.39 141.32 374.47C144.44 370.55 147.83 366.82 151.47 363.3C155.12 359.77 159.03 356.47 163.19 353.41C167.35 350.36 171.76 347.55 176.39 345.05C181.03 342.55 185.88 340.35 190.91 338.52C195.94 336.7 201.17 335.24 206.49 334.19C211.82 333.15 217.24 332.51 222.68 332.31C228.11 332.12 233.55 332.37 238.92 333.01C244.29 333.66 249.59 334.71 254.75 336.09C259.91 337.48 264.92 339.21 269.75 341.29C274.58 343.36 279.23 345.78 283.63 348.53C288.04 351.29 292.18 354.4 295.95 357.9C299.71 361.39 303.1 365.29 305.97 369.58C308.84 373.86 311.2 378.51 312.91 383.42C314.62 388.32 315.66 393.52 315.96 398.78C316.25 404.03 315.8 409.35 314.55 414.46C313.3 419.57 311.22 424.48 308.43 428.88C305.64 433.29 302.15 437.19 298.08 440.28C294.02 443.37 289.39 445.66 284.5 447.04C279.61 448.43 274.47 448.92 269.39 448.45C264.3 447.98 259.26 446.59 254.46 444.51C249.67 442.43 245.14 439.66 241.03 436.43C236.91 433.2 233.16 429.52 229.72 425.64C226.28 421.76 223.16 417.73 220.26 413.65C217.37 409.57 214.68 405.42 212.07 401.22C209.46 397.01 206.9 392.76 204.38 388.43C201.85 384.1 199.36 379.71 196.91 375.21C194.46 370.72 192.05 366.13 189.7 361.45C187.35 356.76 185.06 351.99 182.86 347.13C180.67 342.28 178.57 337.34 176.57 332.32C174.57 327.31 172.68 322.22 170.91 317.07C169.13 311.91 167.48 306.69 165.96 301.42C164.44 296.14 163.05 290.8 161.8 285.42C160.55 280.03 159.45 274.6 158.51 269.13C157.57 263.67 156.78 258.17 156.18 252.66C155.58 247.15 155.16 241.62 154.94 236.11C154.72 230.6 154.7 225.1 154.91 219.65C155.11 214.2 155.54 208.8 156.21 203.47C156.89 198.15 157.8 192.91 158.98 187.8C160.16 182.69 161.59 177.71 163.3 172.9C165.01 168.09 166.99 163.45 169.24 159.04C171.49 154.63 174.02 150.44 176.81 146.52C179.61 142.61 182.67 138.96 185.98 135.62C189.29 132.28 192.85 129.25 196.64 126.57C200.42 123.89 204.43 121.55 208.62 119.57C212.82 117.59 217.2 115.98 221.73 114.74C226.26 113.5 230.93 112.62 235.71 112.12C240.49 111.61 245.36 111.47 250.3 111.67C255.24 111.87 260.23 112.42 265.24 113.28C270.25 114.15 275.28 115.34 280.29 116.8C285.31 118.27 290.3 120.03 295.25 122.03C300.2 124.03 305.1 126.28 309.94 128.74C314.77 131.2 319.54 133.87 324.23 136.72C328.91 139.56 333.51 142.59 338.01 145.76C342.52 148.93 346.93 152.24 351.24 155.68C355.54 159.11 359.75 162.67 363.85 166.33C367.95 169.99 371.94 173.74 375.82 177.59C379.7 181.43 383.47 185.36 387.13 189.37C390.78 193.37 394.32 197.46 397.74 201.61C401.16 205.76 404.46 209.99 407.63 214.28C410.8 218.57 413.84 222.93 416.75 227.36C419.66 231.79 422.42 236.28 425.04 240.84C427.66 245.4 430.14 250.03 432.45 254.72C434.76 259.41 436.91 264.16 438.88 268.98C440.86 273.79 442.66 278.66 444.27 283.59C445.89 288.51 447.31 293.49 448.54 298.51C449.77 303.53 450.8 308.59 451.62 313.68C452.45 318.77 453.06 323.89 453.46 329.02C453.86 334.15 454.05 339.29 454.02 344.42C454 349.55 453.75 354.67 453.29 359.76C452.83 364.85 452.16 369.91 451.27 374.92C450.39 379.92 449.29 384.88 447.98 389.76C446.68 394.64 445.17 399.44 443.46 404.15C441.75 408.87 439.85 413.49 437.75 418C435.65 422.51 433.38 426.88 430.83 431.24C428.27 435.6 425.41 439.96 422.06 444.51C418.7 449.06 414.7 453.93 410.99 458.32C407.29 462.71 403.92 466.59 401.91 469.1" stroke="#FFFFFF" stroke-width="50" stroke-linecap="round" stroke-linejoin="round" /></svg>';

interface PreviewSampleCard {
  readonly id: string;
  readonly projectDisplayName: string;
  readonly usePaseoIcon?: boolean;
  readonly hostLabel: string;
  readonly title: string;
  readonly branch: string;
  readonly indicator: WorkspaceIndicator;
  readonly workingDurationLabel?: string;
  readonly relativeAgeLabel?: string;
  readonly pr?: WorkspacePrSummary;
  readonly diffStat?: { readonly additions: number; readonly deletions: number };
}

const PREVIEW_SAMPLE_CARDS: ReadonlyArray<PreviewSampleCard> = [
  {
    id: "done",
    projectDisplayName: "paseo",
    usePaseoIcon: true,
    hostLabel: "dev-server",
    title: "Add card display preview to settings",
    branch: "feat/card-display-preview",
    indicator: "attention",
    pr: {
      number: 1284,
      url: "https://github.com/example/paseo/pull/1284",
      state: "OPEN",
      isDraft: false,
      isMerged: false,
      checksState: "passed",
      reviewDecision: "approved",
      repoOwner: "example",
      repoName: "paseo",
      isManualOverride: false,
    },
    diffStat: { additions: 184, deletions: 42 },
  },
  {
    id: "working",
    projectDisplayName: "mesh-llm",
    hostLabel: "dev-server",
    title: "Refactor streaming response parser",
    branch: "fix/stream-parser-backoff",
    indicator: "running",
    workingDurationLabel: "3m",
    pr: {
      number: 3265,
      url: "https://github.com/example/mesh-llm/pull/3265",
      state: "OPEN",
      isDraft: false,
      isMerged: false,
      checksState: "running",
      reviewDecision: null,
      repoOwner: "example",
      repoName: "mesh-llm",
      isManualOverride: false,
    },
    diffStat: { additions: 412, deletions: 89 },
  },
  {
    id: "resting",
    projectDisplayName: "paseo",
    usePaseoIcon: true,
    hostLabel: "dev-server",
    title: "Update release notes for plugin API",
    branch: "docs/plugin-release-notes",
    indicator: "done",
    relativeAgeLabel: "1d",
  },
];

/**
 * Live sidebar card preview used in Settings so toggling any Card display
 * option immediately shows the exact resulting layout and visual hierarchy.
 */
export function CardDisplayPreview({
  cardDisplay,
  theme,
}: {
  readonly cardDisplay: CardDisplaySettings;
  readonly theme: PluginTheme;
}) {
  const { colors } = theme;

  return (
    <View style={{ gap: 6 }}>
      <Text
        style={{
          color: colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600",
          letterSpacing: 0.4,
          textTransform: "uppercase",
        }}
      >
        Live preview
      </Text>
      <View
        style={{
          maxWidth: 320,
          width: "100%",
          backgroundColor: colors.surface0,
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 10,
          paddingVertical: 6,
          paddingHorizontal: 2,
          gap: 2,
        }}
      >
        {PREVIEW_SAMPLE_CARDS.map((sample) => {
          const shouldRecede =
            cardDisplay.recedeWorkingRows &&
            shouldRecedeWorkspace({
              indicator: sample.indicator,
              isWoke: false,
              isSelected: false,
            });
          const rowOpacity = shouldRecede && sample.indicator === "running" ? 0.7 : 1;

          const topStatus = cardDisplay.showStatusBadge
            ? sample.indicator === "running"
              ? { icon: "CircleDashed", label: "Working", color: colors.accent, showDuration: true }
              : sample.indicator === "attention"
                ? { icon: "CircleCheck", label: "Done", color: colors.statusSuccess, showDuration: false }
                : null
            : null;
          const ageLabel = cardDisplay.showRelativeAge ? (sample.relativeAgeLabel ?? null) : null;
          const visibleProjectName = cardDisplay.showProjectName ? sample.projectDisplayName : null;
          const visibleHostLabel = cardDisplay.showHostLabel ? sample.hostLabel : null;
          const showHeaderRow = Boolean(visibleProjectName) || Boolean(visibleHostLabel);

          const visibleBranch = cardDisplay.showBranch ? sample.branch : null;
          const visiblePr = cardDisplay.showPullRequest ? (sample.pr ?? null) : null;
          const prVisual = visiblePr ? prIconAndColor(visiblePr, colors) : null;
          const checks =
            visiblePr && cardDisplay.showPrChecks ? checksMeta(visiblePr.checksState, colors) : null;
          const visibleDiffStat = cardDisplay.showDiffStat ? (sample.diffStat ?? null) : null;
          const hasBottomMeta =
            Boolean(visibleBranch) || Boolean(visiblePr) || Boolean(visibleDiffStat);

          const lineCount = (showHeaderRow ? 1 : 0) + 1 + (hasBottomMeta ? 1 : 0);
          const inlineBottomIndent = !showHeaderRow && cardDisplay.showProjectIcon ? 22 : 0;

          const previewIconNode = (
            <View style={fixedIconWrapStyle}>
              <View
                style={{
                  width: 16,
                  height: 16,
                  borderRadius: 4,
                  alignItems: "center",
                  justifyContent: "center",
                  overflow: "hidden",
                  backgroundColor: sample.usePaseoIcon ? "transparent" : colors.surface2,
                  borderWidth: sample.usePaseoIcon ? 0 : 1,
                  borderColor: colors.border,
                }}
              >
                {sample.usePaseoIcon ? (
                  <Icon icon={{ svg: PASEO_FAVICON_SVG }} size={16} color={colors.foreground} />
                ) : (
                  <Text
                    numberOfLines={1}
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: 8,
                      fontWeight: "700",
                      lineHeight: 10,
                    }}
                  >
                    {projectInitials(sample.projectDisplayName)}
                  </Text>
                )}
              </View>
            </View>
          );

          const previewRightSlot =
            topStatus || ageLabel ? (
              <View style={trailingMetaStyle}>
                {topStatus ? (
                  <View style={statusPillStyle}>
                    <Icon name={topStatus.icon} size={13} color={topStatus.color} />
                    <Text
                      numberOfLines={1}
                      style={{
                        color: topStatus.color,
                        fontSize: 11.5,
                        lineHeight: 16,
                        fontWeight: "500",
                      }}
                    >
                      {topStatus.label}
                    </Text>
                    {topStatus.showDuration &&
                    cardDisplay.showWorkingDuration &&
                    sample.workingDurationLabel ? (
                      <Text
                        numberOfLines={1}
                        style={{
                          color: topStatus.color,
                          fontSize: 11.5,
                          lineHeight: 16,
                          fontWeight: "500",
                        }}
                      >
                        {sample.workingDurationLabel}
                      </Text>
                    ) : null}
                  </View>
                ) : ageLabel ? (
                  <Text
                    numberOfLines={1}
                    style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}
                  >
                    {ageLabel}
                  </Text>
                ) : null}
              </View>
            ) : null;

          return (
            <View
              key={sample.id}
              style={{
                paddingHorizontal: 10,
                paddingVertical: lineCount === 1 ? 5 : lineCount === 2 ? 6 : 7,
                marginHorizontal: 4,
                marginVertical: lineCount === 1 ? 0 : 1,
                borderRadius: 6,
                backgroundColor: "transparent",
                opacity: rowOpacity,
              }}
            >
              {showHeaderRow ? (
                <View style={headerLineStyle}>
                  <View style={headerLeftPressStyle}>
                    {cardDisplay.showProjectIcon ? previewIconNode : null}
                    {visibleProjectName ? (
                      <Text
                        numberOfLines={1}
                        style={{
                          color: colors.foregroundMuted,
                          fontSize: 11.5,
                          lineHeight: 16,
                          fontWeight: shouldRecede ? "400" : "500",
                          flexShrink: 1,
                          minWidth: 0,
                        }}
                      >
                        {visibleProjectName}
                      </Text>
                    ) : null}
                    {visibleHostLabel ? (
                      <>
                        {visibleProjectName ? (
                          <Text
                            style={{
                              color: colors.foregroundMuted,
                              fontSize: 11,
                              lineHeight: 16,
                              opacity: 0.6,
                            }}
                          >
                            ·
                          </Text>
                        ) : null}
                        <Text
                          numberOfLines={1}
                          style={{
                            color: colors.foregroundMuted,
                            fontSize: 11,
                            lineHeight: 16,
                            opacity: 0.75,
                            flexShrink: 2,
                            minWidth: 0,
                          }}
                        >
                          {visibleHostLabel}
                        </Text>
                      </>
                    ) : null}
                  </View>

                  {previewRightSlot}
                </View>
              ) : null}

              <View style={showHeaderRow ? titleRowStyle : titleRowCompactStyle}>
                <View style={showHeaderRow ? titlePressStyle : inlineTitlePressStyle}>
                  {!showHeaderRow && cardDisplay.showProjectIcon ? previewIconNode : null}
                  <Text
                    numberOfLines={1}
                    style={{
                      color: shouldRecede ? colors.foregroundMuted : colors.foreground,
                      fontSize: 13,
                      lineHeight: 18,
                      fontWeight: shouldRecede ? "400" : "500",
                      flex: 1,
                      minWidth: 0,
                    }}
                  >
                    {sample.title}
                  </Text>
                </View>
                {!showHeaderRow ? previewRightSlot : null}
              </View>

              {hasBottomMeta ? (
                <View
                  style={
                    inlineBottomIndent > 0
                      ? [bottomMetaLineStyle, { paddingLeft: inlineBottomIndent }]
                      : bottomMetaLineStyle
                  }
                >
                  {visibleBranch ? (
                    <View style={branchItemStyle}>
                      <View style={fixedIconWrapStyle}>
                        <Icon name="GitBranch" size={11} color={colors.foregroundMuted} />
                      </View>
                      <Text
                        numberOfLines={1}
                        ellipsizeMode="tail"
                        style={{
                          color: colors.foregroundMuted,
                          fontSize: 11,
                          lineHeight: 15,
                          opacity: 0.85,
                          flexShrink: 1,
                          minWidth: 0,
                        }}
                      >
                        {visibleBranch}
                      </Text>
                    </View>
                  ) : (
                    <View style={{ flex: 1 }} />
                  )}

                  <View style={bottomMetaRightStyle}>
                    {visiblePr && prVisual ? (
                      <View style={metaItemStyle}>
                        <Icon name={prVisual.icon} size={12} color={prVisual.color} />
                        <Text
                          numberOfLines={1}
                          style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 15 }}
                        >
                          #{visiblePr.number}
                          {prVisual.suffix}
                        </Text>
                        {checks ? <Icon name={checks.icon} size={11} color={checks.color} /> : null}
                        {cardDisplay.showPrChecks &&
                        visiblePr.reviewDecision === "approved" &&
                        visiblePr.state === "OPEN" ? (
                          <Icon name="Check" size={11} color={colors.statusSuccess} />
                        ) : null}
                      </View>
                    ) : null}

                    {visibleDiffStat ? (
                      <View style={diffStatStyle}>
                        <Text style={{ color: colors.statusSuccess, fontSize: 11, lineHeight: 15 }}>
                          +{visibleDiffStat.additions}
                        </Text>
                        <Text style={{ color: colors.statusDanger, fontSize: 11, lineHeight: 15 }}>
                          -{visibleDiffStat.deletions}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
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

const headerLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  minHeight: 18,
  gap: 6,
} as const;

const headerLeftPressStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 6,
  flex: 1,
  minWidth: 0,
} as const;

const titleRowStyle = {
  flexDirection: "row",
  alignItems: "center",
  marginTop: 3,
  minWidth: 0,
} as const;

const titleRowCompactStyle = {
  flexDirection: "row",
  alignItems: "center",
  minHeight: 20,
  minWidth: 0,
} as const;

const titlePressStyle = {
  flexDirection: "row",
  alignItems: "center",
  flex: 1,
  minWidth: 0,
} as const;

const inlineTitlePressStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 6,
  flex: 1,
  minWidth: 0,
} as const;

const bottomMetaLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  marginTop: 3,
  minWidth: 0,
} as const;

const bottomMetaRightStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 8,
  flexShrink: 0,
} as const;

const fixedIconWrapStyle = {
  flexShrink: 0,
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
  marginLeft: 6,
  flexShrink: 0,
} as const;

const statusPillStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 4,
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

const branchItemStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 4,
  flex: 1,
  minWidth: 0,
  overflow: "hidden",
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
  marginTop: 3,
  minWidth: 0,
} as const;
