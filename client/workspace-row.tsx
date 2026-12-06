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
  const hasHeaderLeft =
    cardDisplay.showProjectIcon ||
    Boolean(visibleProjectName) ||
    Boolean(visibleHostLabel) ||
    section === "pinned";
  const hasHeaderRight = Boolean(topStatus) || Boolean(restingAgeIso);
  const showHeaderRow = hasHeaderLeft || hasHeaderRight;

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

  return (
    <View {...webProps} style={rowContainerStyle}>
      {/* Line 1: Project icon + project name (+ host in multi-host) + Pin + SIBLING top-right status / hover actions */}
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
          {showQuickActions ? (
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
          )}
        </View>
      ) : null}

      {/* Line 2: Full-width workspace title (with inline quick actions when header row is hidden) */}
      <View style={showHeaderRow ? titleRowStyle : titleRowCompactStyle}>
        <Pressable
          accessibilityRole="button"
          onPress={handleOpen}
          onLongPress={() => handleOpenMenu(null)}
          style={titlePressStyle}
        >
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
        </Pressable>
        {!showHeaderRow && showQuickActions ? quickActionsNode : null}
        {!showHeaderRow && compact ? (
          <ActionIconButton
            icon="MoreHorizontal"
            label={`Actions for ${row.title}`}
            color={colors.foregroundMuted}
            hoverBg={colors.surface2}
            onPress={handleOpenMenuFromPress}
          />
        ) : null}
      </View>

      {/* Line 3: Branch (left, truncates cleanly) + PR/checks/review + diffstat (right, never squished) */}
      {hasBottomMeta ? (
        <View style={bottomMetaLineStyle}>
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
        <Pressable accessibilityRole="button" onPress={handleOpen} style={wokeLineStyle}>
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

interface PreviewSampleCard {
  readonly id: string;
  readonly projectDisplayName: string;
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
          const hasHeaderLeft =
            cardDisplay.showProjectIcon || Boolean(visibleProjectName) || Boolean(visibleHostLabel);
          const hasHeaderRight = Boolean(topStatus) || Boolean(ageLabel);
          const showHeaderRow = hasHeaderLeft || hasHeaderRight;

          const visibleBranch = cardDisplay.showBranch ? sample.branch : null;
          const visiblePr = cardDisplay.showPullRequest ? (sample.pr ?? null) : null;
          const prVisual = visiblePr ? prIconAndColor(visiblePr, colors) : null;
          const checks =
            visiblePr && cardDisplay.showPrChecks ? checksMeta(visiblePr.checksState, colors) : null;
          const visibleDiffStat = cardDisplay.showDiffStat ? (sample.diffStat ?? null) : null;
          const hasBottomMeta =
            Boolean(visibleBranch) || Boolean(visiblePr) || Boolean(visibleDiffStat);

          return (
            <View
              key={sample.id}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 7,
                marginHorizontal: 4,
                marginVertical: 1,
                borderRadius: 6,
                backgroundColor: "transparent",
                opacity: rowOpacity,
              }}
            >
              {showHeaderRow ? (
                <View style={headerLineStyle}>
                  <View style={headerLeftPressStyle}>
                    {cardDisplay.showProjectIcon ? (
                      <View style={fixedIconWrapStyle}>
                        <View
                          style={{
                            width: 16,
                            height: 16,
                            borderRadius: 4,
                            alignItems: "center",
                            justifyContent: "center",
                            backgroundColor: colors.surface2,
                            borderWidth: 1,
                            borderColor: colors.border,
                          }}
                        >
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
                        </View>
                      </View>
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
                </View>
              ) : null}

              <View style={showHeaderRow ? titleRowStyle : titleRowCompactStyle}>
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

              {hasBottomMeta ? (
                <View style={bottomMetaLineStyle}>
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
