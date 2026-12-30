import type { WorkspaceIndicator } from "@getpaseo/plugin";
import {
  getGitHubSnoozeWatches,
  gitHubTargetIdentity,
  resolveEffectiveGitHubTargets,
  type GitHubTarget,
  type SettledReason,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import type { SidebarHostValues } from "../shared/settings";

const DAY_MS = 24 * 60 * 60_000;

export interface AutoSettleWorkspaceInput {
  readonly id: string;
  readonly status: WorkspaceIndicator;
  readonly background?: boolean;
  readonly archivingAt?: string | null;
  readonly pinned?: boolean;
  readonly createdAt?: string | null;
  readonly lastPromptAt?: string | null;
  readonly statusEnteredAt?: string | null;
  readonly activityAt?: string | null;
  readonly prRefreshedAt?: string | null;
}

export interface AutoSettleDecision {
  readonly shouldSettle: boolean;
  readonly reason: Exclude<SettledReason, "manual"> | null;
  /** True when the candidate settled due to an unmerged CLOSED PR and should run the #11644 check first. */
  readonly verifyClosedPrNotMasked: boolean;
}

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function isAutoSettleEligibleWorkspace(
  workspace: AutoSettleWorkspaceInput,
  state: WorkspaceSidebarState,
): boolean {
  if (workspace.background || workspace.archivingAt != null || workspace.pinned) return false;
  if (state.settled || state.hidden || state.autoSettleDisabled) return false;
  return (
    workspace.status !== "running" &&
    workspace.status !== "waiting" &&
    workspace.status !== "needs_input" &&
    workspace.status !== "failed"
  );
}

/**
 * Whether a single target's resolved GitHub state permits auto-settling a
 * multi-target workspace under the host's PR auto-settle settings.
 */
export function isAssignedTargetStateAllowed(
  target: Pick<GitHubTarget, "kind">,
  rawState: string | null | undefined,
  settings: Pick<SidebarHostValues, "settleOnPrMerged" | "settleOnPrClosed">,
): boolean {
  const state = rawState?.toUpperCase();
  if (!state || state === "OPEN") return false;
  if (target.kind === "pr") {
    if (state === "CLOSED" && !settings.settleOnPrClosed) return false;
    if (state === "MERGED" && !settings.settleOnPrMerged) return false;
  }
  return true;
}

/**
 * Whether all assigned GitHub targets on a multi-target workspace are closed/merged
 * and compatible with the host's PR auto-settle settings. Fails closed when any
 * target state is unknown or still OPEN.
 */
export function canAutoSettleAssignedTargets(
  targets: ReadonlyArray<GitHubTarget>,
  statesByIdentity: ReadonlyMap<string, string> | null | undefined,
  settings: Pick<SidebarHostValues, "settleOnPrMerged" | "settleOnPrClosed">,
): boolean {
  if (targets.length <= 1) return true;
  if (!statesByIdentity) return false;
  return targets.every((target) =>
    isAssignedTargetStateAllowed(
      target,
      statesByIdentity.get(gitHubTargetIdentity(target)),
      settings,
    ),
  );
}

function resolvePrAutoSettleTrigger(input: {
  readonly workspace: AutoSettleWorkspaceInput;
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze | null;
  readonly pr: WorkspacePrSummary | null;
  readonly settings: Pick<SidebarHostValues, "settleOnPrMerged" | "settleOnPrClosed">;
}): "pr_merged" | "pr_closed" | null {
  const { workspace, state, snooze, pr, settings } = input;
  const isMultiTargetSnoozed = Boolean(
    snooze?.github && getGitHubSnoozeWatches(snooze.github).length > 1,
  );
  if (isMultiTargetSnoozed || state.woke?.reason === "github_pr_state") return null;

  const resumedAtMs = Math.max(
    parseMs(state.unsettledAt),
    parseMs(state.actionAt),
    parseMs(workspace.lastPromptAt),
  );
  const prStateChangedAtMs = parseMs(pr?.stateChangedAt);
  const prEventMs =
    pr?.isManualOverride && prStateChangedAtMs > 0
      ? prStateChangedAtMs
      : Math.max(prStateChangedAtMs, parseMs(workspace.prRefreshedAt), parseMs(workspace.activityAt));

  if (settings.settleOnPrMerged && pr?.isMerged) {
    if (resumedAtMs === 0 || prEventMs > resumedAtMs) {
      return "pr_merged";
    }
  }
  if (settings.settleOnPrClosed && pr && !pr.isMerged && pr.state === "CLOSED") {
    if (resumedAtMs === 0 || prEventMs > resumedAtMs) {
      return "pr_closed";
    }
  }
  return null;
}

/**
 * Pure cheap pre-check indicating whether an unsnoozed multi-target workspace
 * has a merged/closed primary PR that requires checking sibling target states
 * before deciding whether to auto-settle.
 */
export function needsMultiTargetAutoSettleCheck(input: {
  readonly workspace: AutoSettleWorkspaceInput;
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze | null;
  readonly pr: WorkspacePrSummary | null;
  readonly settings: Pick<SidebarHostValues, "settleOnPrMerged" | "settleOnPrClosed">;
  readonly assignedTargets?: ReadonlyArray<GitHubTarget>;
}): boolean {
  if (!isAutoSettleEligibleWorkspace(input.workspace, input.state)) return false;
  const assignedTargets = input.assignedTargets ?? resolveEffectiveGitHubTargets(input.state, input.pr);
  if (assignedTargets.length <= 1) return false;
  return resolvePrAutoSettleTrigger(input) !== null;
}

/**
 * Pure auto-settle evaluator with safety guards:
 * - Never auto-settles when disabled, already settled, background/archiving,
 *   running, waiting, needs_input, or failed.
 * - Never re-settles immediately after manual un-settle or a user prompt newer than the PR close/merge.
 * - Never auto-settles a multi-target workspace on a single PR merge/close unless all
 *   assigned targets are confirmed closed/merged.
 * - Inactivity auto-settle never settles an actively snoozed workspace.
 */
export function evaluateAutoSettleCandidate(input: {
  readonly workspace: AutoSettleWorkspaceInput;
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze | null;
  readonly pr: WorkspacePrSummary | null;
  readonly settings: SidebarHostValues;
  readonly nowMs: number;
  readonly assignedTargets?: ReadonlyArray<GitHubTarget>;
  readonly assignedTargetStates?: ReadonlyMap<string, string> | null;
}): AutoSettleDecision {
  const { workspace, state, snooze, pr, settings, nowMs, assignedTargetStates } = input;
  const no: AutoSettleDecision = {
    shouldSettle: false,
    reason: null,
    verifyClosedPrNotMasked: false,
  };

  if (!isAutoSettleEligibleWorkspace(workspace, state)) return no;

  const assignedTargets = input.assignedTargets ?? resolveEffectiveGitHubTargets(state, pr);
  const allAssignedTargetsAllowSettle = canAutoSettleAssignedTargets(
    assignedTargets,
    assignedTargetStates,
    settings,
  );

  // 1 & 2. PR merged / PR closed (unmerged)
  if (allAssignedTargetsAllowSettle) {
    const prReason = resolvePrAutoSettleTrigger({ workspace, state, snooze, pr, settings });
    if (prReason === "pr_merged") {
      return { shouldSettle: true, reason: "pr_merged", verifyClosedPrNotMasked: false };
    }
    if (prReason === "pr_closed") {
      return { shouldSettle: true, reason: "pr_closed", verifyClosedPrNotMasked: true };
    }
  }

  // 3. Inactivity (never auto-settle a snoozed or Action workspace for inactivity)
  if (settings.inactivitySettleDays > 0 && !snooze && !state.action) {
    const latestActivityMs = computeAutoSettleActivityAtMs(workspace, state);
    if (latestActivityMs > 0 && nowMs - latestActivityMs >= settings.inactivitySettleDays * DAY_MS) {
      return { shouldSettle: true, reason: "inactivity", verifyClosedPrNotMasked: false };
    }
  }

  return no;
}

function computeAutoSettleActivityAtMs(
  workspace: AutoSettleWorkspaceInput,
  state: WorkspaceSidebarState,
): number {
  return Math.max(
    parseMs(workspace.lastPromptAt),
    parseMs(workspace.statusEnteredAt),
    parseMs(workspace.activityAt),
    parseMs(state.unsettledAt),
    parseMs(state.actionAt),
    parseMs(state.woke?.at),
    parseMs(workspace.createdAt),
  );
}

/**
 * Compute the epoch timestamp (ms) when a workspace becomes eligible for
 * inactivity auto-settle, or `null` if it is not a candidate. Used to drive
 * zero-idle event-driven scheduling instead of fixed-interval polling.
 */
export function computeNextInactivitySettleMs(input: {
  readonly workspace: AutoSettleWorkspaceInput;
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze | null;
  readonly settings: Pick<SidebarHostValues, "inactivitySettleDays">;
}): number | null {
  const { workspace, state, snooze, settings } = input;
  if (settings.inactivitySettleDays <= 0) return null;
  if (state.action || snooze !== null || !isAutoSettleEligibleWorkspace(workspace, state)) {
    return null;
  }
  const latestActivityMs = computeAutoSettleActivityAtMs(workspace, state);
  if (latestActivityMs <= 0) return null;
  return latestActivityMs + settings.inactivitySettleDays * DAY_MS;
}
