import type {
  PluginHandlerContext,
  PluginNotificationSendInput,
  PluginNotifications,
} from "@getpaseo/plugin/server";
import path from "node:path";

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoWorkspace = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];
type PaseoProject = Awaited<ReturnType<PaseoApi["projects"]["list"]>>["projects"][number];
import { parseGitHubRemoteUrl, parseGitHubUrl } from "../shared/github-url";
import {
  ICON_META_KEY,
  PR_META_KEY,
  prSummariesEqual,
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  SNOOZE_META_KEY,
  STATE_META_KEY,
  type GitHubSnooze,
  type GitHubTarget,
  type SettledReason,
  type WokeInfo,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import { isSettledWorkspaceResumed } from "../shared/sections";
import { DEFAULT_HOST_SETTINGS, type SidebarHostValues } from "../shared/settings";
import { isSnoozedWorkspaceResumed, isTimerElapsed, nextSnoozeWakeMs } from "../shared/snooze";
import {
  computeAutoArchiveActivityAtMs,
  fetchRemoteTrackingBranch,
  hasAnyAutoArchiveRule,
  inspectLocalWorktreeGitState,
  isAutoArchiveEligiblePrecheck,
  isAutoArchiveInactivityEligible,
  isCommitAncestor,
  isPullRequestVerifiedMerged,
  isTerminalBlockingWorktree,
  resolveCommitSha,
  resolvePrimaryRemoteName,
  resolveProjectRootEntries,
  resolveRemoteDefaultBranchName,
  verifyWorktreeDirectorySafety,
  type AutoArchiveReason,
  type AutoArchiveWorkspaceInput,
  type ResolvedProjectRoot,
  type TerminalEntry,
  type VerifiedPrMergeState,
} from "./auto-archive";
import { computeNextInactivitySettleMs, evaluateAutoSettleCandidate } from "./auto-settle";
import { GitHubAuthStore } from "./github-auth";
import {
  BranchPrResolver,
  fetchPrMergeInfo,
  fetchTargetDetail,
  probeTargetsBatch,
  type BranchPrCandidate,
  type GraphQLCallResult,
  type TargetDetailSnapshot,
} from "./github-client";
import {
  buildBaselineFromDetail,
  evaluateGitHubActivity,
  evaluateTargetStateTransition,
  hasProbeChanged,
  toProbeMemoryState,
  type ProbeMemoryState,
} from "./github-watcher";
import {
  buildManualPrSummary,
  buildPlaceholderManualPrSummary,
  doesPrSummaryMatchTarget,
  normalizeRuntimePrSummary,
  type GitHubPrStatusSnapshot,
} from "./pr-sync";
import { generateWorkspaceTitle } from "./title-generator";
import { cancelTimer, logError, scheduleTimer, type TimerHandle } from "./runtime-globals";

const MAX_TIMER_SLEEP_MS = 60 * 60_000;
const AUTO_SETTLE_SWEEP_MS = 5 * 60_000;
const AUTO_ARCHIVE_SWEEP_MS = 60 * 60_000;
const MAX_BACKOFF_MS = 15 * 60_000;
const STARTUP_CONCURRENCY = 4;
const REPO_BRANCH_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_REF_FETCH_COOLDOWN_MS = 2 * 60_000;
const MAX_REPO_CACHE_ENTRIES = 64;

async function runBounded<T>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const runWorker = async () => {
    while (index < items.length) {
      const current = items[index++]!;
      await worker(current);
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
}

const MAX_NOTIFICATION_TITLE_CHARS = 160;
const MAX_NOTIFICATION_BODY_CHARS = 500;
const MAX_NOTIFICATION_KEY_CHARS = 128;

function truncateNotificationText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function buildSnoozeWakeNotification(
  workspace: { readonly id: string; readonly title?: string | null; readonly name?: string | null },
  woke: WokeInfo,
): PluginNotificationSendInput {
  const rawTitle = workspace.title?.trim() || workspace.name?.trim() || "Snoozed workspace";
  const rawBody = woke.summary.trim() || "Snooze ended";
  const key = `wake:${workspace.id}:${woke.reason}:${woke.at}`.slice(0, MAX_NOTIFICATION_KEY_CHARS);
  return {
    title: truncateNotificationText(rawTitle, MAX_NOTIFICATION_TITLE_CHARS),
    body: truncateNotificationText(rawBody, MAX_NOTIFICATION_BODY_CHARS),
    key,
    open: { type: "workspace", workspaceId: workspace.id },
  };
}

function gitHubTargetKey(target: GitHubTarget): string {
  return `${target.kind}:${target.owner.toLowerCase()}/${target.repo.toLowerCase()}#${target.number}`;
}

export class WorkspaceMonitor {
  private readonly workspaces = new Map<string, PaseoWorkspace>();
  private readonly projects = new Map<string, PaseoProject>();
  private readonly probeMemory = new Map<string, ProbeMemoryState>();
  private readonly lastCheckRequestHandled = new Map<string, string>();
  private readonly lastTitleRegenHandled = new Map<string, string>();
  private readonly manualPrRefreshSeq = new Map<string, number>();
  private readonly titleRegenInFlight = new Set<string>();
  private readonly baselineInFlight = new Set<string>();
  private readonly unsettleInFlight = new Set<string>();
  private readonly unsnoozeInFlight = new Set<string>();
  private readonly autoSettleInFlight = new Set<string>();
  private readonly locallySettledIds = new Set<string>();
  private readonly archiveInFlight = new Set<string>();
  private readonly branchResolver = new BranchPrResolver();
  private readonly repoDefaultBranchCache = new Map<
    string,
    {
      readonly resolvedAtMs: number;
      readonly info: { readonly remoteName: string; readonly defaultBranch: string } | null;
    }
  >();
  private readonly lastDefaultRefFetchMs = new Map<string, number>();

  private settings: SidebarHostValues = DEFAULT_HOST_SETTINGS;
  private disposed = false;
  private unsubscribeDirectory: (() => void) | null = null;
  private unsubscribeUpdates: (() => void) | null = null;
  private unsubscribeProjects: (() => void) | null = null;
  private githubPollTimer: TimerHandle | null = null;
  private nextPollDelayOverrideMs: number | null = null;
  private timeWakeTimer: TimerHandle | null = null;
  private scheduledTimeWakeTargetMs: number | null = null;
  private autoSettleTimer: TimerHandle | null = null;
  private scheduledAutoSettleTargetMs: number | null = null;
  private autoArchiveTimer: TimerHandle | null = null;
  private autoArchiveSweepPromise: Promise<void> | null = null;
  private autoArchiveSweepPending = false;
  private pollInFlight = false;
  private consecutivePollErrors = 0;

  private readonly notifications: PluginNotifications | null;

  constructor(
    private readonly paseo: PaseoApi,
    public readonly authStore: GitHubAuthStore,
    options?: { readonly notifications?: PluginNotifications },
  ) {
    this.notifications = options?.notifications ?? null;
  }

  updateSettings(next: SidebarHostValues): void {
    const previous = this.settings;
    this.settings = next;
    this.authStore.updateSettings(next);
    if (previous.pollIntervalSeconds !== next.pollIntervalSeconds) {
      this.scheduleGitHubPoll({ reset: true });
    } else {
      this.scheduleGitHubPoll();
    }
    this.scheduleTimeWake();
    if (previous.inactivitySettleDays !== next.inactivitySettleDays) {
      this.scheduleAutoSettleSweep();
    }
    const autoArchiveSettingsChanged =
      previous.archiveSettledOnPrMerged !== next.archiveSettledOnPrMerged ||
      previous.archiveSettledAfterDays !== next.archiveSettledAfterDays ||
      previous.archiveSettledUnchanged !== next.archiveSettledUnchanged;
    if (autoArchiveSettingsChanged) {
      this.scheduleAutoArchiveSweep();
      if (hasAnyAutoArchiveRule(next)) {
        void this.triggerAutoArchiveSweep();
      }
    }
  }

  getSettings(): SidebarHostValues {
    return this.settings;
  }

  private onProjectUpdate(
    update: Parameters<Parameters<PaseoApi["projects"]["subscribe"]>[0]>[0],
  ): void {
    if (this.disposed) return;
    if (update.kind === "remove") {
      this.projects.delete(update.projectId);
      return;
    }
    this.projects.set(update.project.projectId, update.project);
  }

  async start(): Promise<void> {
    if (this.disposed) return;

    this.unsubscribeUpdates = this.paseo.workspaces.subscribe((update) => {
      if (this.disposed) return;
      if (update.kind === "remove") {
        this.onWorkspaceRemoved(update.id);
        return;
      }
      this.onWorkspaceUpsert(update.workspace);
    });

    if (this.paseo.projects?.subscribe) {
      this.unsubscribeProjects = this.paseo.projects.subscribe((update) => {
        this.onProjectUpdate(update);
      });
    }

    try {
      const [result, projectResult] = await Promise.all([
        this.paseo.workspaces.list({ subscribe: {} }),
        this.paseo.projects?.list ? this.paseo.projects.list().catch(() => null) : Promise.resolve(null),
      ]);
      if (this.disposed) {
        await result.subscription?.release().catch(() => {});
        return;
      }
      this.unsubscribeDirectory = () => {
        void result.subscription?.release().catch(() => {});
      };
      if (projectResult?.projects) {
        for (const project of projectResult.projects) {
          this.projects.set(project.projectId, project);
        }
      }
      for (const workspace of result.entries) {
        this.workspaces.set(workspace.id, workspace);
      }
      // Coalesced startup pass: sync PR pills gently, initialize any pending snoozes, schedule timers.
      void this.runStartupSync();
    } catch (error) {
      logError("Failed to subscribe to workspaces", error);
    }

    this.scheduleAutoSettleSweep();
    this.scheduleAutoArchiveSweep();
  }

  async stop(): Promise<void> {
    this.disposed = true;
    cancelTimer(this.githubPollTimer);
    cancelTimer(this.timeWakeTimer);
    cancelTimer(this.autoSettleTimer);
    cancelTimer(this.autoArchiveTimer);
    this.githubPollTimer = null;
    this.nextPollDelayOverrideMs = null;
    this.timeWakeTimer = null;
    this.scheduledTimeWakeTargetMs = null;
    this.autoSettleTimer = null;
    this.scheduledAutoSettleTargetMs = null;
    this.autoArchiveTimer = null;
    this.autoArchiveSweepPending = false;
    this.repoDefaultBranchCache.clear();
    this.lastDefaultRefFetchMs.clear();
    this.unsubscribeProjects?.();
    this.unsubscribeProjects = null;
    this.unsubscribeUpdates?.();
    this.unsubscribeUpdates = null;
    this.unsubscribeDirectory?.();
    this.unsubscribeDirectory = null;
  }

  onWorkspaceArchived(workspaceId: string): void {
    this.onWorkspaceRemoved(workspaceId);
  }

  onAgentTurnStarted(workspaceId: string): void {
    if (this.disposed) return;
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace || workspace.background || workspace.archivingAt != null) return;
    const state = readSidebarState(workspace.metadata);
    if (state.settled && !state.hidden) {
      void this.unsettleWorkspace(workspaceId, state);
    }
  }

  private bumpManualPrRefreshSeq(workspaceId: string): number {
    const next = (this.manualPrRefreshSeq.get(workspaceId) ?? 0) + 1;
    this.manualPrRefreshSeq.set(workspaceId, next);
    return next;
  }

  private onWorkspaceRemoved(workspaceId: string): void {
    this.workspaces.delete(workspaceId);
    this.probeMemory.delete(workspaceId);
    this.lastCheckRequestHandled.delete(workspaceId);
    this.lastTitleRegenHandled.delete(workspaceId);
    this.manualPrRefreshSeq.delete(workspaceId);
    this.locallySettledIds.delete(workspaceId);
    this.branchResolver.clearForWorkspace(workspaceId);
    this.scheduleGitHubPoll();
    this.scheduleTimeWake();
    this.scheduleAutoSettleSweep();
  }

  private onWorkspaceUpsert(workspace: PaseoWorkspace): void {
    const previous = this.workspaces.get(workspace.id);
    this.workspaces.set(workspace.id, workspace);
    if (workspace.background || workspace.archivingAt != null) {
      this.probeMemory.delete(workspace.id);
      this.locallySettledIds.delete(workspace.id);
      return;
    }

    const state = readSidebarState(workspace.metadata);
    const previousState = previous ? readSidebarState(previous.metadata) : null;
    const currentPr = readWorkspacePr(workspace.metadata);
    const previousPr = previous ? readWorkspacePr(previous.metadata) : null;

    if (state.settled || (previousState && previousState.unsettledAt !== state.unsettledAt)) {
      this.locallySettledIds.delete(workspace.id);
    }

    const targetChanged =
      !previous ||
      previousState?.githubTarget?.url !== state.githubTarget?.url ||
      previousState?.githubTarget?.kind !== state.githubTarget?.kind ||
      previousState?.githubTarget?.number !== state.githubTarget?.number;
    if (targetChanged) {
      this.bumpManualPrRefreshSeq(workspace.id);
    }
    const prChanged =
      !previous ||
      targetChanged ||
      !prSummariesEqual(previousPr, currentPr) ||
      !prSummariesEqual(
        normalizeRuntimePrSummary(previous.githubRuntime?.pullRequest),
        normalizeRuntimePrSummary(workspace.githubRuntime?.pullRequest),
      );
    if (prChanged) {
      void this.syncWorkspacePrMetadata(workspace, { refreshManualPr: targetChanged });
    }

    if (
      isSettledWorkspaceResumed({
        state,
        indicator: workspace.status,
        lastPromptAt: workspace.lastUserMessageAt,
      })
    ) {
      void this.unsettleWorkspace(workspace.id, state);
    }

    if (
      state.regenerateTitleRequestedAt &&
      this.lastTitleRegenHandled.get(workspace.id) !== state.regenerateTitleRequestedAt &&
      !this.titleRegenInFlight.has(workspace.id)
    ) {
      this.lastTitleRegenHandled.set(workspace.id, state.regenerateTitleRequestedAt);
      const requestedMs = Date.parse(state.regenerateTitleRequestedAt);
      if (!Number.isFinite(requestedMs) || Date.now() - requestedMs > 120_000) {
        void this.safeSetMetadata(workspace.id, {
          [STATE_META_KEY]: {
            ...state,
            regenerateTitleRequestedAt: null,
          } satisfies WorkspaceSidebarState,
        });
      } else {
        void this.handleRegenerateTitle(workspace.id, state.regenerateTitleRequestedAt);
      }
    }

    const snooze = readWorkspaceSnooze(workspace.metadata);
    const previousSnooze = previous ? readWorkspaceSnooze(previous.metadata) : null;
    const prevPromptMs = previous?.lastUserMessageAt ? Date.parse(previous.lastUserMessageAt) : 0;
    const nextPromptMs = workspace.lastUserMessageAt ? Date.parse(workspace.lastUserMessageAt) : 0;
    const promptAdvancedWhileSnoozed =
      previousSnooze !== null &&
      Number.isFinite(nextPromptMs) &&
      nextPromptMs > 0 &&
      nextPromptMs > (Number.isFinite(prevPromptMs) ? prevPromptMs : 0);

    if (snooze && (isSnoozedWorkspaceResumed(snooze, workspace.lastUserMessageAt) || promptAdvancedWhileSnoozed)) {
      void this.clearSnoozeOnResume(workspace.id);
    } else if (!snooze || !snooze.github) {
      this.probeMemory.delete(workspace.id);
      this.lastCheckRequestHandled.delete(workspace.id);
    } else if (snooze.github.status === "pending_baseline" && !snooze.github.baseline) {
      void this.captureBaselineForWorkspace(workspace.id);
    } else if (
      snooze.github.checkRequestedAt &&
      this.lastCheckRequestHandled.get(workspace.id) !== snooze.github.checkRequestedAt
    ) {
      this.lastCheckRequestHandled.set(workspace.id, snooze.github.checkRequestedAt);
      void this.checkSingleGitHubSnooze(workspace.id, true);
    }

    if (!state.settled && !state.hidden && !state.autoSettleDisabled) {
      void this.evaluateAutoSettleForWorkspace(workspace);
    } else if (state.settled && !state.hidden && !state.autoSettleDisabled && hasAnyAutoArchiveRule(this.settings)) {
      const newlySettled = !previousState?.settled;
      const prNewlyMerged =
        (Boolean(workspace.githubRuntime?.pullRequest?.isMerged) &&
          !previous?.githubRuntime?.pullRequest?.isMerged) ||
        (Boolean(currentPr?.isMerged) && !previousPr?.isMerged);
      if (newlySettled || prNewlyMerged) {
        void this.triggerAutoArchiveSweep();
      }
    }

    const wasManualPrPollable = previousState
      ? this.isManualPrPollable(previousState, previousPr)
      : false;
    const isManualPrPollable = this.isManualPrPollable(state, currentPr);
    if (!wasManualPrPollable && isManualPrPollable && !targetChanged) {
      void this.refreshManualPrs([workspace]);
    }

    const githubSnoozeChanged =
      !previous ||
      previousSnooze?.mode !== snooze?.mode ||
      Boolean(previousSnooze?.github) !== Boolean(snooze?.github);
    if (githubSnoozeChanged || targetChanged || wasManualPrPollable !== isManualPrPollable) {
      this.scheduleGitHubPoll();
    }

    const timeSnoozeChanged =
      !previous || previousSnooze?.snoozedUntil !== snooze?.snoozedUntil;
    if (timeSnoozeChanged) {
      this.scheduleTimeWake();
    }
    this.scheduleAutoSettleSweep();
  }

  private async runStartupSync(): Promise<void> {
    // Arm timers immediately so snooze wake/poll never waits behind disk or network work.
    this.scheduleGitHubPoll();
    this.scheduleTimeWake();

    const visibleWorkspaces: PaseoWorkspace[] = [];
    const syncMetadataWorkspaces: PaseoWorkspace[] = [];
    const startupManualPrWorkspaces: PaseoWorkspace[] = [];
    const legacyIconWorkspaceIds: string[] = [];
    const pendingBaselineIds: string[] = [];
    const resumedSettled: Array<{ readonly id: string; readonly state: WorkspaceSidebarState }> = [];
    const resumedSnoozedIds: string[] = [];

    for (const workspace of this.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      visibleWorkspaces.push(workspace);
      if (workspace.metadata?.[ICON_META_KEY] != null) {
        legacyIconWorkspaceIds.push(workspace.id);
      }
      const state = readSidebarState(workspace.metadata);
      const currentPr = readWorkspacePr(workspace.metadata);
      if (
        isSettledWorkspaceResumed({
          state,
          indicator: workspace.status,
          lastPromptAt: workspace.lastUserMessageAt,
        })
      ) {
        resumedSettled.push({ id: workspace.id, state });
      }
      const snooze = readWorkspaceSnooze(workspace.metadata);
      let pendingBaselineSameManualPr = false;
      if (snooze && isSnoozedWorkspaceResumed(snooze, workspace.lastUserMessageAt)) {
        resumedSnoozedIds.push(workspace.id);
      } else if (snooze?.github && snooze.github.status === "pending_baseline" && !snooze.github.baseline) {
        pendingBaselineIds.push(workspace.id);
        pendingBaselineSameManualPr =
          state.githubTarget?.kind === "pr" &&
          snooze.github.target.kind === "pr" &&
          snooze.github.target.url === state.githubTarget.url &&
          snooze.github.target.number === state.githubTarget.number;
      }

      if (
        state.githubTarget?.kind === "pr" &&
        !state.hidden &&
        !pendingBaselineSameManualPr &&
        !(doesPrSummaryMatchTarget(currentPr, state.githubTarget) && currentPr?.isMerged)
      ) {
        startupManualPrWorkspaces.push(workspace);
      } else {
        syncMetadataWorkspaces.push(workspace);
      }
    }

    const manualPrOverrides = new Map<string, WorkspacePrSummary>();

    // Run legacy icon cleanup, PR metadata sync, resumed-settled/snoozed cleanup, pending baseline captures,
    // and batched manual PR refresh concurrently.
    await Promise.all([
      runBounded(resumedSettled, STARTUP_CONCURRENCY, async ({ id, state }) => {
        if (this.disposed) return;
        await this.unsettleWorkspace(id, state);
      }),
      runBounded(resumedSnoozedIds, STARTUP_CONCURRENCY, async (workspaceId) => {
        if (this.disposed) return;
        await this.clearSnoozeOnResume(workspaceId);
      }),
      runBounded(legacyIconWorkspaceIds, STARTUP_CONCURRENCY, async (workspaceId) => {
        if (this.disposed) return;
        await this.safeSetMetadata(workspaceId, { [ICON_META_KEY]: null });
      }),
      runBounded(syncMetadataWorkspaces, STARTUP_CONCURRENCY, async (workspace) => {
        if (this.disposed) return;
        await this.syncWorkspacePrMetadata(workspace, { refreshManualPr: false });
      }),
      runBounded(pendingBaselineIds, STARTUP_CONCURRENCY, async (workspaceId) => {
        if (this.disposed) return;
        await this.captureBaselineForWorkspace(workspaceId);
      }),
      this.refreshManualPrs(startupManualPrWorkspaces, {
        evaluateAutoSettle: false,
        ensurePlaceholderOnMiss: true,
        resolvedOut: manualPrOverrides,
      }),
    ]);

    if (this.disposed) return;
    this.scheduleTimeWake();
    await this.runAutoSettleSweep(manualPrOverrides);
    this.scheduleAutoSettleSweep({ afterSweep: true });
    this.scheduleGitHubPoll();
    if (hasAnyAutoArchiveRule(this.settings)) {
      await this.triggerAutoArchiveSweep();
    }
  }

  private async syncWorkspacePrMetadata(
    workspace: PaseoWorkspace,
    options?: { readonly refreshManualPr?: boolean },
  ): Promise<void> {
    if (this.disposed || workspace.background || workspace.archivingAt != null) return;
    const state = readSidebarState(workspace.metadata);
    const currentMirrored = readWorkspacePr(workspace.metadata);

    // If user pinned a manual GitHub PR/Issue override, don't overwrite it with branch PR.
    if (state.githubTarget) {
      if (state.githubTarget.kind === "issue") {
        if (currentMirrored !== null) {
          await this.safeSetMetadata(workspace.id, { [PR_META_KEY]: null });
        }
        return;
      }

      const target = state.githubTarget;
      const matchesTarget = doesPrSummaryMatchTarget(currentMirrored, target);
      if (!matchesTarget) {
        const manualSummary = buildPlaceholderManualPrSummary(target);
        if (!prSummariesEqual(currentMirrored, manualSummary)) {
          await this.safeSetMetadata(workspace.id, { [PR_META_KEY]: manualSummary });
        }
      }

      if (options?.refreshManualPr && !(matchesTarget && currentMirrored?.isMerged)) {
        const snooze = readWorkspaceSnooze(workspace.metadata);
        const pendingBaselineOnSamePr =
          snooze?.github?.status === "pending_baseline" &&
          !snooze.github.baseline &&
          snooze.github.target.kind === "pr" &&
          snooze.github.target.url === target.url &&
          snooze.github.target.number === target.number;
        if (!pendingBaselineOnSamePr) {
          await this.refreshManualPrs([workspace]);
        }
      }
      return;
    }

    let nextPr = normalizeRuntimePrSummary(workspace.githubRuntime?.pullRequest);

    // Guard against getpaseo/paseo#11644: if Paseo reports a CLOSED unmerged PR,
    // check whether another checkout-owned head (e.g. upstream vs fork) has an OPEN PR.
    if (nextPr && !nextPr.isMerged && nextPr.state === "CLOSED") {
      const openReplacement = await this.findOpenPrGuard(workspace, nextPr);
      if (openReplacement) {
        nextPr = openReplacement;
      }
    }

    if (prSummariesEqual(currentMirrored, nextPr)) return;
    await this.safeSetMetadata(workspace.id, { [PR_META_KEY]: nextPr });
  }

  private isManualPrPollable(
    state: WorkspaceSidebarState,
    currentPr: WorkspacePrSummary | null,
  ): boolean {
    if (state.settled || state.hidden) return false;
    const target = state.githubTarget;
    if (!target || target.kind !== "pr") return false;
    if (doesPrSummaryMatchTarget(currentPr, target) && currentPr?.isMerged) {
      return false;
    }
    return true;
  }

  private listPollableManualPrWorkspaces(): Array<{
    readonly workspace: PaseoWorkspace;
    readonly state: WorkspaceSidebarState;
    readonly target: GitHubTarget;
  }> {
    const result: Array<{
      workspace: PaseoWorkspace;
      state: WorkspaceSidebarState;
      target: GitHubTarget;
    }> = [];
    for (const workspace of this.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      const state = readSidebarState(workspace.metadata);
      const currentPr = readWorkspacePr(workspace.metadata);
      if (!this.isManualPrPollable(state, currentPr) || !state.githubTarget) continue;
      result.push({ workspace, state, target: state.githubTarget });
    }
    return result;
  }

  private async refreshManualPrs(
    workspaces: ReadonlyArray<PaseoWorkspace>,
    options?: {
      readonly evaluateAutoSettle?: boolean;
      readonly ensurePlaceholderOnMiss?: boolean;
      readonly resolvedOut?: Map<string, WorkspacePrSummary>;
    },
  ): Promise<void> {
    if (this.disposed || workspaces.length === 0) return;

    const entries: Array<{
      readonly workspaceId: string;
      readonly target: GitHubTarget;
      readonly seq: number;
    }> = [];
    const byHost = new Map<string, Map<string, GitHubTarget>>();

    for (const workspace of workspaces) {
      if (workspace.background || workspace.archivingAt != null) continue;
      const state = readSidebarState(workspace.metadata);
      const target = state.githubTarget;
      if (!target || target.kind !== "pr") continue;
      const seq = this.bumpManualPrRefreshSeq(workspace.id);
      entries.push({ workspaceId: workspace.id, target, seq });

      const host = target.host.toLowerCase();
      let targetsForHost = byHost.get(host);
      if (!targetsForHost) {
        targetsForHost = new Map();
        byHost.set(host, targetsForHost);
      }
      targetsForHost.set(gitHubTargetKey(target), target);
    }
    if (entries.length === 0) return;

    const snapshotsByHostAndKey = new Map<string, GitHubPrStatusSnapshot>();
    for (const [host, targetsMap] of byHost) {
      if (this.disposed) return;
      const probeResult = await probeTargetsBatch(
        host,
        Array.from(targetsMap.entries()).map(([key, target]) => ({
          key,
          target,
          includeChecks: true,
        })),
        this.authStore,
        this.settings,
      );
      this.applyProbeRateLimitOverrides(probeResult);
      for (const [key, snapshot] of probeResult.snapshots) {
        snapshotsByHostAndKey.set(`${host}:${key}`, snapshot);
      }
    }

    for (const entry of entries) {
      if (this.disposed) return;
      if (this.manualPrRefreshSeq.get(entry.workspaceId) !== entry.seq) continue;
      const lookupKey = `${entry.target.host.toLowerCase()}:${gitHubTargetKey(entry.target)}`;
      const snapshot = snapshotsByHostAndKey.get(lookupKey);
      if (!snapshot) {
        if (options?.ensurePlaceholderOnMiss) {
          const latestWorkspace = this.workspaces.get(entry.workspaceId);
          if (!latestWorkspace || latestWorkspace.background || latestWorkspace.archivingAt != null) continue;
          const latestState = readSidebarState(latestWorkspace.metadata);
          if (
            latestState.githubTarget?.kind === "pr" &&
            latestState.githubTarget.url === entry.target.url &&
            latestState.githubTarget.number === entry.target.number
          ) {
            const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
            if (!doesPrSummaryMatchTarget(currentMirrored, latestState.githubTarget)) {
              const placeholder = buildPlaceholderManualPrSummary(latestState.githubTarget);
              await this.safeSetMetadata(entry.workspaceId, { [PR_META_KEY]: placeholder });
            }
          }
        }
        continue;
      }
      await this.applyManualPrSnapshot(entry.workspaceId, entry.target, snapshot, {
        evaluateAutoSettle: options?.evaluateAutoSettle ?? true,
        resolvedOut: options?.resolvedOut,
      });
    }
  }

  private async applyManualPrSnapshot(
    workspaceId: string,
    target: GitHubTarget,
    snapshot: GitHubPrStatusSnapshot,
    options?: {
      readonly evaluateAutoSettle?: boolean;
      readonly resolvedOut?: Map<string, WorkspacePrSummary>;
    },
  ): Promise<void> {
    if (this.disposed) return;
    const latestWorkspace = this.workspaces.get(workspaceId);
    if (!latestWorkspace || latestWorkspace.background || latestWorkspace.archivingAt != null) return;
    const latestState = readSidebarState(latestWorkspace.metadata);
    if (
      latestState.githubTarget?.kind !== "pr" ||
      latestState.githubTarget.url !== target.url ||
      latestState.githubTarget.number !== target.number
    ) {
      return;
    }

    const nextSummary = buildManualPrSummary(
      latestState.githubTarget,
      snapshot,
      new Date().toISOString(),
    );
    options?.resolvedOut?.set(workspaceId, nextSummary);

    const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
    if (!prSummariesEqual(currentMirrored, nextSummary)) {
      await this.safeSetMetadata(workspaceId, { [PR_META_KEY]: nextSummary });
    }

    if (
      options?.evaluateAutoSettle !== false &&
      !latestState.settled &&
      !latestState.hidden &&
      !latestState.autoSettleDisabled &&
      (nextSummary.isMerged || nextSummary.state === "CLOSED")
    ) {
      await this.evaluateAutoSettleForWorkspace(latestWorkspace, undefined, nextSummary);
    }
  }

  private applyProbeRateLimitOverrides(probeResult: {
    readonly retryAfterSeconds: number | null;
    readonly rateLimit: { readonly remaining: number; readonly resetAt: string | null } | null;
  }): void {
    if (probeResult.retryAfterSeconds !== null) {
      const retryMs = probeResult.retryAfterSeconds * 1_000;
      this.nextPollDelayOverrideMs = Math.max(this.nextPollDelayOverrideMs ?? 0, retryMs);
    } else if (probeResult.rateLimit && probeResult.rateLimit.remaining < 50) {
      const resetMs = probeResult.rateLimit.resetAt
        ? Date.parse(probeResult.rateLimit.resetAt) - Date.now()
        : Number.NaN;
      if (Number.isFinite(resetMs) && resetMs > 0) {
        this.nextPollDelayOverrideMs = Math.max(
          this.nextPollDelayOverrideMs ?? 0,
          resetMs + 5_000,
        );
      }
    }
  }

  private async findOpenPrGuard(
    workspace: PaseoWorkspace,
    closedPr: WorkspacePrSummary,
  ): Promise<WorkspacePrSummary | null> {
    const branch = workspace.gitRuntime?.currentBranch ?? null;
    const cwd = workspace.workspaceDirectory ?? workspace.projectRootPath;
    if (!branch || !cwd || workspace.projectKind !== "git") return null;

    const parsed = parseGitHubUrl(closedPr.url);
    const host = parsed?.host ?? "github.com";
    const baseOwner = parsed?.owner ?? closedPr.repoOwner;
    const baseRepo = parsed?.repo ?? closedPr.repoName;
    if (!baseOwner || !baseRepo) return null;

    const preferred = await this.branchResolver.resolvePreferredPr({
      workspaceId: workspace.id,
      cwd,
      branch,
      host,
      baseOwner,
      baseRepo,
      closedPrNumber: closedPr.number,
      authStore: this.authStore,
      settings: this.settings,
    });
    if (!preferred || preferred.state !== "OPEN") return null;
    return this.candidateToPrSummary(preferred, baseOwner, baseRepo);
  }

  private candidateToPrSummary(
    candidate: BranchPrCandidate,
    baseOwner: string,
    baseRepo: string,
  ): WorkspacePrSummary {
    return {
      number: candidate.number,
      url: candidate.url,
      state: candidate.state,
      isDraft: candidate.isDraft,
      isMerged: candidate.state === "MERGED",
      checksState: candidate.checksState,
      reviewDecision: candidate.reviewDecision,
      repoOwner: baseOwner,
      repoName: baseRepo,
      isManualOverride: false,
    };
  }

  private listActiveGitHubSnoozes(): Array<{
    readonly workspace: PaseoWorkspace;
    readonly state: WorkspaceSidebarState;
    readonly snooze: WorkspaceSnooze;
    readonly github: GitHubSnooze;
  }> {
    const result: Array<{
      workspace: PaseoWorkspace;
      state: WorkspaceSidebarState;
      snooze: WorkspaceSnooze;
      github: GitHubSnooze;
    }> = [];
    for (const workspace of this.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      const snooze = readWorkspaceSnooze(workspace.metadata);
      if (!snooze || (snooze.mode !== "github" && snooze.mode !== "github+time") || !snooze.github) {
        continue;
      }
      result.push({
        workspace,
        state: readSidebarState(workspace.metadata),
        snooze,
        github: snooze.github,
      });
    }
    return result;
  }

  private hasGitHubPollTargets(): boolean {
    for (const workspace of this.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      if (this.locallySettledIds.has(workspace.id)) continue;
      const snooze = readWorkspaceSnooze(workspace.metadata);
      if (snooze && (snooze.mode === "github" || snooze.mode === "github+time") && snooze.github) {
        return true;
      }
      const state = readSidebarState(workspace.metadata);
      if (this.isManualPrPollable(state, readWorkspacePr(workspace.metadata))) {
        return true;
      }
    }
    return false;
  }

  private scheduleGitHubPoll(options?: { readonly reset?: boolean }): void {
    if (this.disposed) {
      cancelTimer(this.githubPollTimer);
      this.githubPollTimer = null;
      return;
    }

    if (!this.hasGitHubPollTargets()) {
      // Zero idle work when no workspace is GitHub-snoozed or watching a manually linked PR.
      cancelTimer(this.githubPollTimer);
      this.githubPollTimer = null;
      this.consecutivePollErrors = 0;
      this.nextPollDelayOverrideMs = null;
      return;
    }

    if (this.pollInFlight) return;
    if (this.githubPollTimer !== null && !options?.reset) {
      // Keep the existing countdown running so unrelated workspace updates never starve polling.
      return;
    }

    cancelTimer(this.githubPollTimer);
    this.githubPollTimer = null;

    const baseMs = Math.max(30, this.settings.pollIntervalSeconds) * 1_000;
    const backoffMs =
      this.consecutivePollErrors > 0
        ? Math.min(MAX_BACKOFF_MS, baseMs * 2 ** Math.min(this.consecutivePollErrors, 4))
        : baseMs;
    const delayMs =
      this.nextPollDelayOverrideMs !== null
        ? Math.min(MAX_BACKOFF_MS, Math.max(backoffMs, this.nextPollDelayOverrideMs))
        : backoffMs;
    this.nextPollDelayOverrideMs = null;

    this.githubPollTimer = scheduleTimer(() => {
      this.githubPollTimer = null;
      void this.pollGitHubTargets();
    }, delayMs);
  }

  private scheduleTimeWake(): void {
    if (this.disposed) {
      cancelTimer(this.timeWakeTimer);
      this.timeWakeTimer = null;
      this.scheduledTimeWakeTargetMs = null;
      return;
    }

    const nowMs = Date.now();
    const snoozes: Array<WorkspaceSnooze | null> = [];
    let hasAlreadyElapsed = false;

    for (const workspace of this.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      const snooze = readWorkspaceSnooze(workspace.metadata);
      if (!snooze?.snoozedUntil) continue;
      if (isTimerElapsed(snooze, nowMs)) {
        hasAlreadyElapsed = true;
      } else {
        snoozes.push(snooze);
      }
    }

    const nextTargetMs = hasAlreadyElapsed ? 0 : nextSnoozeWakeMs(snoozes, nowMs);
    if (nextTargetMs === null) {
      cancelTimer(this.timeWakeTimer);
      this.timeWakeTimer = null;
      this.scheduledTimeWakeTargetMs = null;
      return;
    }

    if (this.timeWakeTimer !== null && this.scheduledTimeWakeTargetMs === nextTargetMs) {
      return;
    }

    cancelTimer(this.timeWakeTimer);
    this.scheduledTimeWakeTargetMs = nextTargetMs;
    const delayMs =
      nextTargetMs === 0
        ? 250
        : Math.min(MAX_TIMER_SLEEP_MS, Math.max(500, nextTargetMs - nowMs + 250));
    this.timeWakeTimer = scheduleTimer(() => {
      this.timeWakeTimer = null;
      this.scheduledTimeWakeTargetMs = null;
      void this.processElapsedTimeSnoozes();
    }, delayMs);
  }

  private async processElapsedTimeSnoozes(): Promise<void> {
    if (this.disposed) return;
    const nowMs = Date.now();

    for (const workspace of this.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      const snooze = readWorkspaceSnooze(workspace.metadata);
      if (!snooze || !isTimerElapsed(snooze, nowMs)) continue;

      const state = readSidebarState(workspace.metadata);
      const isFallback = snooze.mode === "github+time";
      const woke: WokeInfo = {
        at: snooze.snoozedUntil ?? new Date(nowMs).toISOString(),
        reason: isFallback ? "fallback_timer" : "timer",
        summary: isFallback ? "No GitHub activity (timer ended)" : "Snooze ended",
        actor: null,
        url: snooze.github?.target.url ?? null,
      };
      await this.wakeWorkspace(workspace.id, state, woke);
    }

    this.scheduleTimeWake();
    this.scheduleGitHubPoll();
  }

  private async captureBaselineForWorkspace(workspaceId: string): Promise<void> {
    if (this.disposed || this.baselineInFlight.has(workspaceId)) return;
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return;
    const snooze = readWorkspaceSnooze(workspace.metadata);
    if (!snooze?.github || snooze.github.baseline) return;

    this.baselineInFlight.add(workspaceId);
    try {
      const state = readSidebarState(workspace.metadata);
      const target = snooze.github.target;
      const matchesManualPr =
        state.githubTarget?.kind === "pr" &&
        target.kind === "pr" &&
        state.githubTarget.url === target.url &&
        state.githubTarget.number === target.number;
      const result = await fetchTargetDetail(
        target,
        { includeChecks: snooze.github.triggers.checks || matchesManualPr },
        this.authStore,
        this.settings,
      );

      if (this.disposed) return;

      if (!result.data) {
        await this.safeSetMetadata(workspaceId, {
          [SNOOZE_META_KEY]: {
            ...snooze,
            github: {
              ...snooze.github,
              status: "error",
              lastError: result.error ?? "Could not fetch GitHub target",
            },
          } satisfies WorkspaceSnooze,
        });
        return;
      }

      const nowIso = new Date().toISOString();
      const baseline = buildBaselineFromDetail(result.data, snooze.snoozedAt, nowIso);
      this.probeMemory.set(workspaceId, {
        updatedAt: result.data.updatedAt,
        headSha: result.data.headSha,
        state: result.data.state,
        commentsCount: result.data.comments.length,
        reviewsCount: result.data.reviews.length,
        reviewThreadsCount: 0,
        checksState: result.data.checksState,
      });

      const latestWorkspace = this.workspaces.get(workspaceId) ?? workspace;
      const latestState = readSidebarState(latestWorkspace.metadata);
      const patch: Record<string, unknown> = {
        [SNOOZE_META_KEY]: {
          ...snooze,
          github: {
            ...snooze.github,
            baseline,
            status: "watching",
            lastError: null,
          },
        } satisfies WorkspaceSnooze,
      };
      if (
        latestState.githubTarget?.kind === "pr" &&
        target.kind === "pr" &&
        latestState.githubTarget.url === target.url &&
        latestState.githubTarget.number === target.number
      ) {
        const nextSummary = buildManualPrSummary(latestState.githubTarget, result.data, nowIso);
        const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
        if (!prSummariesEqual(currentMirrored, nextSummary)) {
          patch[PR_META_KEY] = nextSummary;
        }
      }

      await this.safeSetMetadata(workspaceId, patch);
    } finally {
      this.baselineInFlight.delete(workspaceId);
    }
  }

  private async pollGitHubTargets(): Promise<void> {
    if (this.disposed || this.pollInFlight) return;
    this.pollInFlight = true;
    try {
      const activeSnoozes = this.listActiveGitHubSnoozes();
      const pollableManualPrs = this.listPollableManualPrWorkspaces().filter(
        (entry) => !this.locallySettledIds.has(entry.workspace.id),
      );
      if (activeSnoozes.length === 0 && pollableManualPrs.length === 0) return;

      // Initialize any snoozes missing a baseline first.
      const missingBaselines: typeof activeSnoozes = [];
      const readySnoozes: typeof activeSnoozes = [];
      for (const entry of activeSnoozes) {
        if (!entry.github.baseline) {
          missingBaselines.push(entry);
        } else {
          readySnoozes.push(entry);
        }
      }
      if (missingBaselines.length > 0) {
        await runBounded(missingBaselines, STARTUP_CONCURRENCY, async (entry) => {
          if (this.disposed) return;
          await this.captureBaselineForWorkspace(entry.workspace.id);
        });
      }

      const missingBaselineSameManualPrIds = new Set<string>();
      for (const entry of missingBaselines) {
        if (
          entry.state.githubTarget?.kind === "pr" &&
          entry.github.target.kind === "pr" &&
          entry.state.githubTarget.url === entry.github.target.url &&
          entry.state.githubTarget.number === entry.github.target.number
        ) {
          missingBaselineSameManualPrIds.add(entry.workspace.id);
        }
      }
      const readyManualPrs = pollableManualPrs.filter(
        (entry) => !missingBaselineSameManualPrIds.has(entry.workspace.id),
      );

      if (readySnoozes.length === 0 && readyManualPrs.length === 0) return;

      // Group unique targets by GitHub hostname for Stage-1 batched probe.
      const byHost = new Map<
        string,
        {
          readonly snoozes: Array<(typeof readySnoozes)[number]>;
          readonly manualPrs: Array<(typeof readyManualPrs)[number]>;
          readonly probeItems: Map<
            string,
            { readonly key: string; readonly target: GitHubTarget; includeChecks: boolean }
          >;
        }
      >();
      const getHostBucket = (host: string) => {
        const normalized = host.toLowerCase();
        let bucket = byHost.get(normalized);
        if (!bucket) {
          bucket = { snoozes: [], manualPrs: [], probeItems: new Map() };
          byHost.set(normalized, bucket);
        }
        return bucket;
      };

      for (const entry of readySnoozes) {
        const bucket = getHostBucket(entry.github.target.host);
        bucket.snoozes.push(entry);
        const key = gitHubTargetKey(entry.github.target);
        const existing = bucket.probeItems.get(key);
        if (existing) {
          existing.includeChecks = existing.includeChecks || entry.github.triggers.checks;
        } else {
          bucket.probeItems.set(key, {
            key,
            target: entry.github.target,
            includeChecks: entry.github.triggers.checks,
          });
        }
      }

      for (const entry of readyManualPrs) {
        const bucket = getHostBucket(entry.target.host);
        bucket.manualPrs.push(entry);
        const key = gitHubTargetKey(entry.target);
        const existing = bucket.probeItems.get(key);
        if (existing) {
          existing.includeChecks = true;
        } else {
          bucket.probeItems.set(key, {
            key,
            target: entry.target,
            includeChecks: true,
          });
        }
      }

      let hadTransportError = false;
      for (const [host, bucket] of byHost) {
        if (this.disposed) return;
        const probeResult = await probeTargetsBatch(
          host,
          Array.from(bucket.probeItems.values()),
          this.authStore,
          this.settings,
        );

        this.applyProbeRateLimitOverrides(probeResult);

        if (probeResult.error && probeResult.snapshots.size === 0) {
          hadTransportError = true;
          logError(`GitHub probe failed for ${host}`, probeResult.error);
          continue;
        }

        const snoozeHandledManualPrIds = new Set<string>();
        const activeSnoozeTargetKeyByWs = new Map<string, string>();
        const stage2WorkspaceIds: string[] = [];
        const stage2DetailCache = new Map<string, Promise<GraphQLCallResult<TargetDetailSnapshot>>>();

        for (const entry of bucket.snoozes) {
          if (this.disposed) return;
          const workspaceId = entry.workspace.id;
          const targetKey = gitHubTargetKey(entry.github.target);
          activeSnoozeTargetKeyByWs.set(workspaceId, targetKey);
          const probe = probeResult.snapshots.get(targetKey);
          if (!probe) {
            if (probeResult.missingKeys.has(targetKey) && entry.github.status !== "error") {
              await this.safeSetMetadata(workspaceId, {
                [SNOOZE_META_KEY]: {
                  ...entry.snooze,
                  github: {
                    ...entry.github,
                    status: "error",
                    lastError: `${entry.github.target.kind === "pr" ? "PR" : "Issue"} #${entry.github.target.number} not found`,
                  },
                } satisfies WorkspaceSnooze,
              });
            }
            continue;
          }

          const previous = this.probeMemory.get(workspaceId);
          const changed = hasProbeChanged(
            probe,
            previous,
            entry.github.baseline!,
            entry.github.triggers.checks,
          );
          this.probeMemory.set(workspaceId, toProbeMemoryState(probe));

          if (!changed) {
            // Clear transient error status if probe succeeded with no new delta.
            if (entry.github.status === "error") {
              await this.safeSetMetadata(workspaceId, {
                [SNOOZE_META_KEY]: {
                  ...entry.snooze,
                  github: { ...entry.github, status: "watching", lastError: null },
                } satisfies WorkspaceSnooze,
              });
            }
            continue;
          }

          const latestWorkspace = this.workspaces.get(workspaceId) ?? entry.workspace;
          const latestState = readSidebarState(latestWorkspace.metadata);
          const matchesManualPr =
            latestState.githubTarget?.kind === "pr" &&
            gitHubTargetKey(latestState.githubTarget) === targetKey;
          if (matchesManualPr) {
            snoozeHandledManualPrIds.add(workspaceId);
          }

          // Fast path: PR merge/close and Issue close can be resolved directly from Stage-1 probe
          // without fetching full comments/reviews/commits in Stage 2.
          const nowIso = new Date().toISOString();
          const stateTransition = evaluateTargetStateTransition({
            github: entry.github,
            state: latestState,
            currentState: probe.state,
            updatedAt: probe.updatedAt,
            settings: this.settings,
            nowIso,
          });
          if (stateTransition) {
            let manualPrPatch: Record<string, unknown> | undefined;
            if (matchesManualPr && latestState.githubTarget) {
              const nextSummary = buildManualPrSummary(latestState.githubTarget, probe, nowIso);
              const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
              if (!prSummariesEqual(currentMirrored, nextSummary)) {
                manualPrPatch = { [PR_META_KEY]: nextSummary };
              }
            }
            if (stateTransition.kind === "wake") {
              await this.wakeWorkspace(workspaceId, latestState, stateTransition.woke, manualPrPatch);
            } else if (stateTransition.kind === "auto_settle") {
              await this.settleWorkspace(
                workspaceId,
                latestState,
                stateTransition.reason,
                Boolean(latestWorkspace.pinnedAt),
                manualPrPatch,
              );
            }
            continue;
          }

          // Queue Stage-2 detail fetch (which also clears any transient error in one write).
          stage2WorkspaceIds.push(workspaceId);
        }

        if (stage2WorkspaceIds.length > 0) {
          await runBounded(stage2WorkspaceIds, STARTUP_CONCURRENCY, async (workspaceId) => {
            if (this.disposed) return;
            await this.checkSingleGitHubSnooze(workspaceId, false, stage2DetailCache);
          });
        }

        for (const entry of bucket.manualPrs) {
          if (this.disposed) return;
          const workspaceId = entry.workspace.id;
          if (snoozeHandledManualPrIds.has(workspaceId)) continue;
          const targetKey = gitHubTargetKey(entry.target);
          const probe = probeResult.snapshots.get(targetKey);
          if (!probe) continue;
          const isGitHubSnoozedOnSameTarget =
            activeSnoozeTargetKeyByWs.get(workspaceId) === targetKey;
          await this.applyManualPrSnapshot(workspaceId, entry.target, probe, {
            evaluateAutoSettle: !isGitHubSnoozedOnSameTarget,
          });
        }
      }

      this.consecutivePollErrors = hadTransportError ? this.consecutivePollErrors + 1 : 0;
    } catch (error) {
      this.consecutivePollErrors += 1;
      logError("Unexpected error in GitHub poll loop", error);
    } finally {
      this.pollInFlight = false;
      this.scheduleGitHubPoll();
    }
  }

  private async checkSingleGitHubSnooze(
    workspaceId: string,
    clearRequest: boolean,
    detailCache?: Map<string, Promise<GraphQLCallResult<TargetDetailSnapshot>>>,
  ): Promise<void> {
    if (this.disposed) return;
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return;
    const snooze = readWorkspaceSnooze(workspace.metadata);
    const state = readSidebarState(workspace.metadata);
    if (!snooze?.github) return;

    if (!snooze.github.baseline) {
      await this.captureBaselineForWorkspace(workspaceId);
      return;
    }

    const target: GitHubTarget = snooze.github.target;
    const matchesManualPr =
      state.githubTarget?.kind === "pr" &&
      target.kind === "pr" &&
      state.githubTarget.url === target.url &&
      state.githubTarget.number === target.number;
    const includeChecks = snooze.github.triggers.checks || matchesManualPr;
    const needGitEmail = target.kind === "pr" && snooze.github.triggers.commits;
    const emailCwd = needGitEmail ? (workspace.projectRootPath || workspace.workspaceDirectory) : null;

    const fetchDetail = () => {
      if (!detailCache) {
        return fetchTargetDetail(target, { includeChecks }, this.authStore, this.settings);
      }
      const cacheKey = `${target.host.toLowerCase()}:${gitHubTargetKey(target)}:${includeChecks ? "1" : "0"}`;
      let promise = detailCache.get(cacheKey);
      if (!promise) {
        promise = fetchTargetDetail(target, { includeChecks }, this.authStore, this.settings);
        detailCache.set(cacheKey, promise);
      }
      return promise;
    };

    const [detailResult, selfLogin, selfEmail] = await Promise.all([
      fetchDetail(),
      this.authStore.resolveSelfLogin(target.host, this.settings),
      emailCwd ? this.authStore.resolveGitEmail(emailCwd) : Promise.resolve(null),
    ]);

    if (this.disposed) return;

    if (!detailResult.data) {
      await this.safeSetMetadata(workspaceId, {
        [SNOOZE_META_KEY]: {
          ...snooze,
          github: {
            ...snooze.github,
            status: "error",
            checkRequestedAt: clearRequest ? null : snooze.github.checkRequestedAt,
            lastError: detailResult.error ?? "Failed to check GitHub",
          },
        } satisfies WorkspaceSnooze,
      });
      return;
    }

    const selfEmails = selfEmail ? new Set([selfEmail]) : undefined;
    const nowIso = new Date().toISOString();

    const latestWorkspace = this.workspaces.get(workspaceId) ?? workspace;
    const latestState = readSidebarState(latestWorkspace.metadata);
    let manualPrPatch: Record<string, unknown> | undefined;
    if (
      latestState.githubTarget?.kind === "pr" &&
      target.kind === "pr" &&
      latestState.githubTarget.url === target.url &&
      latestState.githubTarget.number === target.number
    ) {
      const nextSummary = buildManualPrSummary(latestState.githubTarget, detailResult.data, nowIso);
      const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
      if (!prSummariesEqual(currentMirrored, nextSummary)) {
        manualPrPatch = { [PR_META_KEY]: nextSummary };
      }
    }

    const outcome = evaluateGitHubActivity({
      snooze,
      github: snooze.github,
      state: latestState,
      detail: detailResult.data,
      selfLogin,
      selfEmails,
      settings: this.settings,
      nowIso,
    });

    if (outcome.kind === "wake") {
      await this.wakeWorkspace(workspaceId, latestState, outcome.woke, manualPrPatch);
      return;
    }

    if (outcome.kind === "auto_settle") {
      await this.settleWorkspace(
        workspaceId,
        latestState,
        outcome.reason,
        Boolean(latestWorkspace.pinnedAt),
        manualPrPatch,
      );
      return;
    }

    // No wake event (e.g. self or ignored bot): keep baseline quiet in memory; only write if clearing error/checkRequest or syncing manual PR pill.
    if (clearRequest || snooze.github.status === "error" || manualPrPatch) {
      const patch: Record<string, unknown> = { ...(manualPrPatch ?? {}) };
      if (clearRequest || snooze.github.status === "error") {
        patch[SNOOZE_META_KEY] = {
          ...snooze,
          github: {
            ...snooze.github,
            status: "watching",
            checkRequestedAt: null,
            lastError: null,
          },
        } satisfies WorkspaceSnooze;
      }
      await this.safeSetMetadata(workspaceId, patch);
    }
  }

  private scheduleAutoSettleSweep(options?: { readonly afterSweep?: boolean }): void {
    if (this.disposed || this.settings.inactivitySettleDays <= 0) {
      cancelTimer(this.autoSettleTimer);
      this.autoSettleTimer = null;
      this.scheduledAutoSettleTargetMs = null;
      return;
    }

    let soonestDueMs: number | null = null;
    for (const workspace of this.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      if (this.locallySettledIds.has(workspace.id)) continue;
      const dueMs = computeNextInactivitySettleMs({
        workspace: {
          id: workspace.id,
          status: workspace.status,
          background: workspace.background,
          archivingAt: workspace.archivingAt,
          createdAt: workspace.createdAt,
          lastPromptAt: workspace.lastUserMessageAt,
          statusEnteredAt: workspace.statusEnteredAt,
          activityAt: workspace.activityAt,
        },
        state: readSidebarState(workspace.metadata),
        snooze: readWorkspaceSnooze(workspace.metadata),
        settings: this.settings,
      });
      if (dueMs !== null && (soonestDueMs === null || dueMs < soonestDueMs)) {
        soonestDueMs = dueMs;
      }
    }

    if (soonestDueMs === null) {
      cancelTimer(this.autoSettleTimer);
      this.autoSettleTimer = null;
      this.scheduledAutoSettleTargetMs = null;
      return;
    }

    const nowMs = Date.now();
    const targetMs =
      soonestDueMs <= nowMs
        ? options?.afterSweep
          ? nowMs + AUTO_SETTLE_SWEEP_MS
          : nowMs + 1_000
        : soonestDueMs;

    if (this.autoSettleTimer !== null && this.scheduledAutoSettleTargetMs === targetMs) {
      return;
    }

    cancelTimer(this.autoSettleTimer);
    this.scheduledAutoSettleTargetMs = targetMs;
    const delayMs = Math.min(MAX_TIMER_SLEEP_MS, Math.max(500, targetMs - nowMs + 250));
    this.autoSettleTimer = scheduleTimer(() => {
      this.autoSettleTimer = null;
      this.scheduledAutoSettleTargetMs = null;
      void this.runAutoSettleSweep().finally(() =>
        this.scheduleAutoSettleSweep({ afterSweep: true }),
      );
    }, delayMs);
  }

  private async fetchActiveAgentsForAutoSettle(): Promise<
    Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"] | null
  > {
    try {
      const agentsResult = await this.paseo.agents.list({
        scope: "active",
        filter: { includeArchived: false, includeBackground: false },
      });
      return agentsResult.entries;
    } catch (error) {
      logError("Skipped auto-settle agent check", error);
      return null;
    }
  }

  private async runAutoSettleSweep(
    prOverrides?: ReadonlyMap<string, WorkspacePrSummary>,
  ): Promise<void> {
    if (this.disposed) return;
    let activeAgentsPromise: Promise<
      Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"] | null
    > | null = null;
    const getActiveAgents = () => {
      if (!activeAgentsPromise) {
        activeAgentsPromise = this.fetchActiveAgentsForAutoSettle();
      }
      return activeAgentsPromise;
    };

    for (const workspace of this.workspaces.values()) {
      if (this.disposed) return;
      await this.evaluateAutoSettleForWorkspace(
        workspace,
        getActiveAgents,
        prOverrides?.get(workspace.id),
      );
    }
  }

  private async evaluateAutoSettleForWorkspace(
    workspace: PaseoWorkspace,
    getActiveAgents?: () => Promise<
      Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"] | null
    >,
    overridePr?: WorkspacePrSummary | null,
  ): Promise<void> {
    if (this.disposed || workspace.background || workspace.archivingAt != null) return;
    if (this.autoSettleInFlight.has(workspace.id) || this.locallySettledIds.has(workspace.id)) return;
    const state = readSidebarState(workspace.metadata);
    const snooze = readWorkspaceSnooze(workspace.metadata);
    const pr =
      overridePr !== undefined
        ? overridePr
        : (readWorkspacePr(workspace.metadata) ??
          normalizeRuntimePrSummary(workspace.githubRuntime?.pullRequest));

    const decision = evaluateAutoSettleCandidate({
      workspace: {
        id: workspace.id,
        status: workspace.status,
        background: workspace.background,
        archivingAt: workspace.archivingAt,
        createdAt: workspace.createdAt,
        lastPromptAt: workspace.lastUserMessageAt,
        statusEnteredAt: workspace.statusEnteredAt,
        activityAt: workspace.activityAt,
        prRefreshedAt: workspace.githubRuntime?.refreshedAt ?? null,
      },
      state,
      snooze,
      pr,
      settings: this.settings,
      nowMs: Date.now(),
    });

    if (!decision.shouldSettle || !decision.reason) return;

    this.autoSettleInFlight.add(workspace.id);
    try {
      // Safeguard against #11644 before settling on a closed PR.
      if (decision.verifyClosedPrNotMasked && pr && !state.githubTarget) {
        const openReplacement = await this.findOpenPrGuard(workspace, pr);
        if (openReplacement) {
          await this.safeSetMetadata(workspace.id, { [PR_META_KEY]: openReplacement });
          return;
        }
      }

      // Lazy backgroundWork check: only query agents when a workspace passes all other auto-settle rules,
      // and reuse one agents.list() snapshot across an entire sweep.
      const activeAgents = getActiveAgents
        ? await getActiveAgents()
        : await this.fetchActiveAgentsForAutoSettle();
      if (activeAgents === null) return;

      const wsDir = workspace.workspaceDirectory ?? workspace.projectRootPath;
      const hasLiveBackgroundWork = activeAgents.some(({ agent }) => {
        if (agent.background || agent.archivedAt != null) return false;
        const agentWsId = (agent as { workspaceId?: string | null }).workspaceId ?? null;
        const belongsToWorkspace = agentWsId ? agentWsId === workspace.id : agent.cwd === wsDir;
        if (!belongsToWorkspace) return false;
        const count =
          (agent as { backgroundWork?: { count?: number } }).backgroundWork?.count ?? 0;
        return count > 0 || agent.status === "running" || agent.status === "initializing";
      });
      if (hasLiveBackgroundWork) return;

      await this.settleWorkspace(workspace.id, state, decision.reason, Boolean(workspace.pinnedAt));
    } finally {
      this.autoSettleInFlight.delete(workspace.id);
    }
  }

  private async clearSnoozeOnResume(workspaceId: string): Promise<void> {
    if (this.disposed || this.unsnoozeInFlight.has(workspaceId)) return;
    this.unsnoozeInFlight.add(workspaceId);
    try {
      this.probeMemory.delete(workspaceId);
      this.lastCheckRequestHandled.delete(workspaceId);
      await this.safeSetMetadata(workspaceId, { [SNOOZE_META_KEY]: null });
    } finally {
      this.unsnoozeInFlight.delete(workspaceId);
    }
  }

  private async wakeWorkspace(
    workspaceId: string,
    state: WorkspaceSidebarState,
    woke: WokeInfo,
    extraPatch?: Record<string, unknown>,
  ): Promise<void> {
    this.probeMemory.delete(workspaceId);
    this.lastCheckRequestHandled.delete(workspaceId);
    const workspace = this.workspaces.get(workspaceId);
    const nextState: WorkspaceSidebarState = {
      ...state,
      woke,
    };
    await this.safeSetMetadata(workspaceId, {
      ...(extraPatch ?? {}),
      [SNOOZE_META_KEY]: null,
      [STATE_META_KEY]: nextState,
    });
    if (this.disposed || !this.settings.notifyOnSnoozeWake || !this.notifications?.send) {
      return;
    }
    try {
      await this.notifications.send(
        buildSnoozeWakeNotification(
          workspace ?? { id: workspaceId, title: null, name: null },
          woke,
        ),
      );
    } catch (error) {
      logError(`Failed to send wake notification for workspace ${workspaceId}`, error);
    }
  }

  private async unsettleWorkspace(
    workspaceId: string,
    state: WorkspaceSidebarState,
  ): Promise<void> {
    if (this.disposed || !state.settled || this.unsettleInFlight.has(workspaceId)) return;
    this.unsettleInFlight.add(workspaceId);
    this.locallySettledIds.delete(workspaceId);
    try {
      const nextState: WorkspaceSidebarState = {
        ...state,
        settled: false,
        settledAt: null,
        settledReason: null,
        unsettledAt: new Date().toISOString(),
        activeOrderKey: null,
      };
      await this.safeSetMetadata(workspaceId, { [STATE_META_KEY]: nextState });
    } finally {
      this.unsettleInFlight.delete(workspaceId);
    }
  }

  private async settleWorkspace(
    workspaceId: string,
    state: WorkspaceSidebarState,
    reason: Exclude<SettledReason, "manual">,
    isPinned: boolean,
    extraPatch?: Record<string, unknown>,
  ): Promise<void> {
    this.probeMemory.delete(workspaceId);
    this.lastCheckRequestHandled.delete(workspaceId);
    if (isPinned) {
      try {
        await this.paseo.workspaces.ref(workspaceId).setPinned(false);
      } catch (error) {
        logError(`Failed to unpin workspace ${workspaceId} on auto-settle`, error);
      }
    }
    const nextState: WorkspaceSidebarState = {
      ...state,
      settled: true,
      settledAt: new Date().toISOString(),
      settledReason: reason,
      pinOrderKey: null,
      activeOrderKey: null,
      woke: null,
    };
    this.locallySettledIds.add(workspaceId);
    const ok = await this.safeSetMetadata(workspaceId, {
      ...(extraPatch ?? {}),
      [SNOOZE_META_KEY]: null,
      [STATE_META_KEY]: nextState,
    });
    if (!ok) {
      this.locallySettledIds.delete(workspaceId);
      return;
    }
    this.scheduleGitHubPoll();
    if (hasAnyAutoArchiveRule(this.settings)) {
      void this.triggerAutoArchiveSweep();
    }
  }

  private scheduleAutoArchiveSweep(): void {
    cancelTimer(this.autoArchiveTimer);
    this.autoArchiveTimer = null;
    if (this.disposed || !hasAnyAutoArchiveRule(this.settings)) return;
    this.autoArchiveTimer = scheduleTimer(() => {
      this.autoArchiveTimer = null;
      void this.triggerAutoArchiveSweep().finally(() => this.scheduleAutoArchiveSweep());
    }, AUTO_ARCHIVE_SWEEP_MS);
  }

  private async fetchLiveTerminalsForAutoArchive(): Promise<ReadonlyArray<TerminalEntry> | null> {
    if (typeof this.paseo.terminals?.list !== "function") return null;
    try {
      const result = await this.paseo.terminals.list();
      return result.entries.map((entry) => ({
        workspaceId: entry.workspaceId,
        cwd: entry.cwd,
      }));
    } catch (error) {
      logError("Skipped auto-archive terminal check", error);
      return null;
    }
  }

  private toAutoArchiveWorkspaceInput(workspace: PaseoWorkspace): AutoArchiveWorkspaceInput {
    const scripts = workspace.scripts ?? [];
    return {
      id: workspace.id,
      status: workspace.status,
      projectKind: workspace.projectKind,
      workspaceKind: workspace.workspaceKind,
      workspaceDirectory: workspace.workspaceDirectory ?? null,
      projectRootPath: workspace.projectRootPath ?? null,
      branch: workspace.gitRuntime?.currentBranch ?? null,
      isPaseoOwnedWorktree: workspace.gitRuntime?.isPaseoOwnedWorktree === true,
      hasRunningScripts: scripts.some((s) => s.lifecycle === "running"),
      pinnedAt: workspace.pinnedAt ?? null,
      background: workspace.background,
      archivingAt: workspace.archivingAt,
      createdAt: workspace.createdAt ?? null,
      lastPromptAt: workspace.lastUserMessageAt ?? null,
      statusEnteredAt: workspace.statusEnteredAt ?? null,
    };
  }

  private collectKnownProjectRoots(): string[] {
    const roots = new Set<string>();
    for (const project of this.projects.values()) {
      if (project.projectRootPath) roots.add(project.projectRootPath);
    }
    for (const ws of this.workspaces.values()) {
      if (ws.projectRootPath) roots.add(ws.projectRootPath);
    }
    return Array.from(roots);
  }

  private isWorkspaceDirectoryUnique(workspaceId: string, resolvedWorktreePath: string): boolean {
    let count = 0;
    for (const ws of this.workspaces.values()) {
      if (ws.background || ws.archivingAt != null || !ws.workspaceDirectory) continue;
      if (path.resolve(ws.workspaceDirectory) === resolvedWorktreePath) {
        if (ws.id !== workspaceId) return false;
        count += 1;
      }
    }
    return count === 1;
  }

  private hasActiveAgentInWorkspace(
    activeAgents: NonNullable<Awaited<ReturnType<WorkspaceMonitor["fetchActiveAgentsForAutoSettle"]>>>,
    workspace: PaseoWorkspace,
  ): boolean {
    const wsDir = workspace.workspaceDirectory ?? workspace.projectRootPath;
    return activeAgents.some(({ agent }) => {
      if (agent.background || agent.archivedAt != null) return false;
      const agentWsId = (agent as { workspaceId?: string | null }).workspaceId ?? null;
      const belongsToWorkspace = agentWsId ? agentWsId === workspace.id : agent.cwd === wsDir;
      if (!belongsToWorkspace) return false;
      const count =
        (agent as { backgroundWork?: { count?: number } }).backgroundWork?.count ?? 0;
      return count > 0 || agent.status === "running" || agent.status === "initializing";
    });
  }

  private async resolvePrMergeStateForArchive(
    workspace: PaseoWorkspace,
    state: WorkspaceSidebarState,
    worktreePath: string,
    branch: string,
    integrated: boolean,
  ): Promise<VerifiedPrMergeState | null> {
    if (state.githubTarget) {
      if (state.githubTarget.kind !== "pr") return null;
      return fetchPrMergeInfo(state.githubTarget, this.authStore, this.settings);
    }

    const runtimePr = workspace.githubRuntime?.pullRequest ?? null;
    // Fast path: when git ancestry already proved HEAD is in the default branch
    // and Paseo's runtime PR reports merged on this branch, no extra GraphQL round-trip is needed.
    if (runtimePr && runtimePr.isMerged && integrated && runtimePr.headRefName === branch) {
      return {
        state: "MERGED",
        headRefName: runtimePr.headRefName,
        baseRefName: runtimePr.baseRefName,
        headRefOid: null,
      };
    }

    if (runtimePr?.url) {
      const parsed = parseGitHubUrl(runtimePr.url);
      if (parsed && parsed.kind === "pr") {
        const fresh = await fetchPrMergeInfo(parsed, this.authStore, this.settings);
        if (fresh) return fresh;
      }
    }

    const mirroredPr = readWorkspacePr(workspace.metadata);
    const parsedFromPr = mirroredPr?.url ? parseGitHubUrl(mirroredPr.url) : null;
    const parsedFromRemote = workspace.gitRuntime?.remoteUrl
      ? parseGitHubRemoteUrl(workspace.gitRuntime.remoteUrl)
      : null;

    const host = parsedFromPr?.host ?? parsedFromRemote?.host ?? null;
    const baseOwner = parsedFromPr?.owner ?? mirroredPr?.repoOwner ?? parsedFromRemote?.owner ?? null;
    const baseRepo = parsedFromPr?.repo ?? mirroredPr?.repoName ?? parsedFromRemote?.repo ?? null;
    if (!host || !baseOwner || !baseRepo) return null;

    const preferred = await this.branchResolver.resolvePreferredPr({
      workspaceId: workspace.id,
      cwd: worktreePath,
      branch,
      host,
      baseOwner,
      baseRepo,
      forceRefresh: true,
      authStore: this.authStore,
      settings: this.settings,
    });
    if (!preferred) return null;
    return {
      state: preferred.state,
      headRefName: preferred.headRefName ?? null,
      baseRefName: preferred.baseRefName ?? null,
      headRefOid: preferred.headRefOid,
    };
  }

  private isRuleEnabledForReason(reason: AutoArchiveReason, settings: SidebarHostValues): boolean {
    switch (reason) {
      case "inactivity":
        return settings.archiveSettledAfterDays > 0;
      case "unchanged":
        return settings.archiveSettledUnchanged;
      case "pr_merged":
        return settings.archiveSettledOnPrMerged;
    }
  }

  async triggerAutoArchiveSweep(nowMs?: number): Promise<void> {
    if (this.disposed || !hasAnyAutoArchiveRule(this.settings)) return;
    if (this.autoArchiveSweepPromise) {
      this.autoArchiveSweepPending = true;
      return this.autoArchiveSweepPromise;
    }
    let promise: Promise<void> | null = null;
    promise = (async () => {
      try {
        do {
          this.autoArchiveSweepPending = false;
          await this.runAutoArchiveSweep(nowMs ?? Date.now());
        } while (
          !this.disposed &&
          this.autoArchiveSweepPending &&
          hasAnyAutoArchiveRule(this.settings)
        );
      } finally {
        if (this.autoArchiveSweepPromise === promise) {
          this.autoArchiveSweepPromise = null;
        }
      }
    })();
    this.autoArchiveSweepPromise = promise;
    return promise;
  }

  private async getRepoDefaultBranch(
    repositoryCwd: string,
    nowMs: number,
  ): Promise<{ readonly remoteName: string; readonly defaultBranch: string } | null> {
    const cached = this.repoDefaultBranchCache.get(repositoryCwd);
    if (cached && nowMs - cached.resolvedAtMs < REPO_BRANCH_CACHE_TTL_MS) {
      return cached.info;
    }
    const remoteName = await resolvePrimaryRemoteName(repositoryCwd);
    const defaultBranch = remoteName
      ? await resolveRemoteDefaultBranchName(repositoryCwd, remoteName)
      : null;
    const info = remoteName && defaultBranch ? { remoteName, defaultBranch } : null;
    this.repoDefaultBranchCache.delete(repositoryCwd);
    this.repoDefaultBranchCache.set(repositoryCwd, { resolvedAtMs: nowMs, info });
    while (this.repoDefaultBranchCache.size > MAX_REPO_CACHE_ENTRIES) {
      const oldest = this.repoDefaultBranchCache.keys().next().value;
      if (oldest === undefined) break;
      this.repoDefaultBranchCache.delete(oldest);
    }
    return info;
  }

  private async ensureDefaultRefFetched(
    repositoryCwd: string,
    remoteName: string,
    defaultBranch: string,
    nowMs: number,
  ): Promise<boolean> {
    const key = `${repositoryCwd}\0refs/remotes/${remoteName}/${defaultBranch}`;
    const lastFetched = this.lastDefaultRefFetchMs.get(key);
    if (lastFetched !== undefined && nowMs - lastFetched < DEFAULT_REF_FETCH_COOLDOWN_MS) {
      return true;
    }
    const fetched = await fetchRemoteTrackingBranch(repositoryCwd, remoteName, defaultBranch);
    if (!fetched) return false;
    this.lastDefaultRefFetchMs.delete(key);
    this.lastDefaultRefFetchMs.set(key, nowMs);
    while (this.lastDefaultRefFetchMs.size > MAX_REPO_CACHE_ENTRIES) {
      const oldest = this.lastDefaultRefFetchMs.keys().next().value;
      if (oldest === undefined) break;
      this.lastDefaultRefFetchMs.delete(oldest);
    }
    return true;
  }

  private async runAutoArchiveSweep(nowMs: number): Promise<void> {
    if (this.disposed || !hasAnyAutoArchiveRule(this.settings)) return;

    const snapshotWorkspaces = Array.from(this.workspaces.values());
    const allProjectRoots = this.collectKnownProjectRoots();
    let resolvedProjectRootsPromise: Promise<ReadonlyArray<ResolvedProjectRoot>> | null = null;
    const getResolvedProjectRoots = () => {
      if (!resolvedProjectRootsPromise) {
        resolvedProjectRootsPromise = resolveProjectRootEntries(allProjectRoots);
      }
      return resolvedProjectRootsPromise;
    };

    let activeAgentsPromise: Promise<
      Awaited<ReturnType<WorkspaceMonitor["fetchActiveAgentsForAutoSettle"]>>
    > | null = null;
    const getActiveAgents = () => {
      if (!activeAgentsPromise) {
        activeAgentsPromise = this.fetchActiveAgentsForAutoSettle();
      }
      return activeAgentsPromise;
    };

    let liveTerminalsPromise: Promise<ReadonlyArray<TerminalEntry> | null> | null = null;
    const getLiveTerminals = () => {
      if (!liveTerminalsPromise) {
        liveTerminalsPromise = this.fetchLiveTerminalsForAutoArchive();
      }
      return liveTerminalsPromise;
    };

    for (const workspace of snapshotWorkspaces) {
      if (this.disposed || !hasAnyAutoArchiveRule(this.settings)) return;
      if (this.archiveInFlight.has(workspace.id)) continue;

      const settings = this.settings;
      const state = readSidebarState(workspace.metadata);
      const snooze = readWorkspaceSnooze(workspace.metadata);
      const archiveInput = this.toAutoArchiveWorkspaceInput(workspace);

      if (
        !isAutoArchiveEligiblePrecheck({
          workspace: archiveInput,
          state,
          snooze,
          settings,
        })
      ) {
        continue;
      }

      const activityAtMs = computeAutoArchiveActivityAtMs({
        createdAt: workspace.createdAt,
        lastPromptAt: workspace.lastUserMessageAt,
        statusEnteredAt: workspace.statusEnteredAt,
        settledAt: state.settledAt,
      });
      const inactivityEligible = isAutoArchiveInactivityEligible({
        activityAtMs,
        archiveSettledAfterDays: settings.archiveSettledAfterDays,
        nowMs,
      });

      // Short-circuit in O(1) with zero RPC/fs/git work when no enabled rule can match.
      if (!inactivityEligible) {
        if (!settings.archiveSettledUnchanged && !settings.archiveSettledOnPrMerged) {
          continue;
        }
        if (!settings.archiveSettledUnchanged && settings.archiveSettledOnPrMerged) {
          const hasPrLookupSource =
            state.githubTarget?.kind === "pr" ||
            Boolean(workspace.githubRuntime?.pullRequest) ||
            Boolean(readWorkspacePr(workspace.metadata)) ||
            Boolean(workspace.gitRuntime?.remoteUrl);
          if (!hasPrLookupSource) continue;
        }
      }

      const worktreePath = archiveInput.workspaceDirectory!;
      const expectedBranch = archiveInput.branch!;
      const resolvedWorktreePath = path.resolve(worktreePath);
      if (!this.isWorkspaceDirectoryUnique(workspace.id, resolvedWorktreePath)) continue;

      const [activeAgents, liveTerminals, resolvedProjectRoots] = await Promise.all([
        getActiveAgents(),
        getLiveTerminals(),
        getResolvedProjectRoots(),
      ]);
      if (this.disposed || activeAgents === null || liveTerminals === null) return;
      if (this.hasActiveAgentInWorkspace(activeAgents, workspace)) continue;
      if (isTerminalBlockingWorktree(liveTerminals, workspace.id, resolvedWorktreePath)) continue;

      const safety = await verifyWorktreeDirectorySafety(resolvedWorktreePath, resolvedProjectRoots);
      if (!safety.ok) continue;

      const initialGit = await inspectLocalWorktreeGitState(safety.realPath);
      if (
        !initialGit ||
        !initialGit.isRepo ||
        initialGit.branch !== expectedBranch ||
        initialGit.hasWorkingTreeChanges ||
        !initialGit.headSha ||
        initialGit.hasDisallowedIgnoredFiles
      ) {
        continue;
      }

      let reason: AutoArchiveReason | null = null;
      if (inactivityEligible) {
        reason = "inactivity";
      } else if (settings.archiveSettledUnchanged || settings.archiveSettledOnPrMerged) {
        const repositoryCwd = path.resolve(workspace.projectRootPath ?? safety.realPath);
        const repoInfo = await this.getRepoDefaultBranch(repositoryCwd, nowMs);
        if (!repoInfo) continue;
        const { remoteName, defaultBranch } = repoInfo;
        const defaultRef = `refs/remotes/${remoteName}/${defaultBranch}`;

        const checkIntegrated = async (): Promise<boolean | null> => {
          const fetched = await this.ensureDefaultRefFetched(
            repositoryCwd,
            remoteName,
            defaultBranch,
            nowMs,
          );
          if (!fetched) return null;
          const baseSha = await resolveCommitSha(safety.realPath, defaultRef);
          if (!baseSha) return null;
          return isCommitAncestor(safety.realPath, initialGit.headSha!, baseSha);
        };

        const prOnlyNotRuntimeMerged =
          !settings.archiveSettledUnchanged &&
          settings.archiveSettledOnPrMerged &&
          workspace.githubRuntime?.pullRequest?.isMerged !== true;

        if (prOnlyNotRuntimeMerged) {
          // Check PR merge state before running `git fetch`; skip network fetch entirely if not merged
          // or if exact branch/base/headSha already verifies the merge.
          const prMergeState = await this.resolvePrMergeStateForArchive(
            workspace,
            state,
            safety.realPath,
            expectedBranch,
            false,
          );
          if (prMergeState?.state === "MERGED") {
            if (
              isPullRequestVerifiedMerged(prMergeState, {
                branch: expectedBranch,
                defaultBranch,
                headSha: initialGit.headSha,
                integrated: false,
              })
            ) {
              reason = "pr_merged";
            } else {
              const integrated = await checkIntegrated();
              if (
                integrated === true &&
                isPullRequestVerifiedMerged(prMergeState, {
                  branch: expectedBranch,
                  defaultBranch,
                  headSha: initialGit.headSha,
                  integrated: true,
                })
              ) {
                reason = "pr_merged";
              }
            }
          }
        } else {
          const integrated = await checkIntegrated();
          if (integrated === null) continue;

          if (integrated && settings.archiveSettledUnchanged) {
            reason = "unchanged";
          } else if (settings.archiveSettledOnPrMerged) {
            const prMergeState = await this.resolvePrMergeStateForArchive(
              workspace,
              state,
              safety.realPath,
              expectedBranch,
              integrated,
            );
            if (
              isPullRequestVerifiedMerged(prMergeState, {
                branch: expectedBranch,
                defaultBranch,
                headSha: initialGit.headSha,
                integrated,
              })
            ) {
              reason = "pr_merged";
            }
          }
        }
      }

      if (!reason) continue;

      // Re-verify all invariants after network/git I/O before archiving.
      if (this.disposed || this.archiveInFlight.has(workspace.id)) continue;
      const latestWorkspace = this.workspaces.get(workspace.id);
      if (!latestWorkspace) continue;
      const latestSettings = this.settings;
      if (!this.isRuleEnabledForReason(reason, latestSettings)) continue;
      if (
        reason === "inactivity" &&
        !isAutoArchiveInactivityEligible({
          activityAtMs,
          archiveSettledAfterDays: latestSettings.archiveSettledAfterDays,
          nowMs,
        })
      ) {
        continue;
      }

      const latestState = readSidebarState(latestWorkspace.metadata);
      const latestSnooze = readWorkspaceSnooze(latestWorkspace.metadata);
      const latestInput = this.toAutoArchiveWorkspaceInput(latestWorkspace);
      if (
        !isAutoArchiveEligiblePrecheck({
          workspace: latestInput,
          state: latestState,
          snooze: latestSnooze,
          settings: latestSettings,
        })
      ) {
        continue;
      }
      if (
        !latestInput.workspaceDirectory ||
        path.resolve(latestInput.workspaceDirectory) !== resolvedWorktreePath ||
        latestInput.branch !== expectedBranch
      ) {
        continue;
      }
      if (
        computeAutoArchiveActivityAtMs({
          createdAt: latestWorkspace.createdAt,
          lastPromptAt: latestWorkspace.lastUserMessageAt,
          statusEnteredAt: latestWorkspace.statusEnteredAt,
          settledAt: latestState.settledAt,
        }) !== activityAtMs
      ) {
        continue;
      }
      if (!this.isWorkspaceDirectoryUnique(workspace.id, resolvedWorktreePath)) continue;

      const latestProjectRoots = this.collectKnownProjectRoots();
      const rootsUnchanged =
        latestProjectRoots.length === allProjectRoots.length &&
        latestProjectRoots.every((root, idx) => root === allProjectRoots[idx]);
      const latestResolvedRoots = rootsUnchanged
        ? resolvedProjectRoots
        : await resolveProjectRootEntries(latestProjectRoots);
      const [latestSafety, latestAgents, latestTerminals, finalGit] = await Promise.all([
        verifyWorktreeDirectorySafety(resolvedWorktreePath, latestResolvedRoots),
        this.fetchActiveAgentsForAutoSettle(),
        this.fetchLiveTerminalsForAutoArchive(),
        inspectLocalWorktreeGitState(safety.realPath),
      ]);
      if (
        this.disposed ||
        !latestSafety.ok ||
        latestSafety.realPath !== safety.realPath ||
        latestAgents === null ||
        latestTerminals === null ||
        this.hasActiveAgentInWorkspace(latestAgents, latestWorkspace) ||
        isTerminalBlockingWorktree(latestTerminals, workspace.id, resolvedWorktreePath) ||
        !finalGit ||
        !finalGit.isRepo ||
        finalGit.branch !== expectedBranch ||
        finalGit.hasWorkingTreeChanges ||
        finalGit.headSha !== initialGit.headSha ||
        finalGit.hasDisallowedIgnoredFiles
      ) {
        continue;
      }

      this.archiveInFlight.add(workspace.id);
      try {
        const res = await this.paseo.workspaces.ref(workspace.id).archive();
        if (res?.error) {
          logError(`Auto-archive failed for workspace ${workspace.id} (${reason})`, res.error);
        }
      } catch (error) {
        logError(`Auto-archive threw for workspace ${workspace.id} (${reason})`, error);
      } finally {
        this.archiveInFlight.delete(workspace.id);
      }
    }
  }

  private async handleRegenerateTitle(workspaceId: string, requestedAt: string): Promise<void> {
    if (this.disposed || this.titleRegenInFlight.has(workspaceId)) return;
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return;

    this.titleRegenInFlight.add(workspaceId);
    try {
      const result = await generateWorkspaceTitle(this.paseo, workspace);
      if (this.disposed) return;

      const latestWorkspace = this.workspaces.get(workspaceId) ?? workspace;
      const latestState = readSidebarState(latestWorkspace.metadata);

      if ("title" in result) {
        await this.paseo.workspaces.ref(workspaceId).setTitle(result.title);
        await this.safeSetMetadata(workspaceId, {
          [STATE_META_KEY]: {
            ...latestState,
            regenerateTitleRequestedAt:
              latestState.regenerateTitleRequestedAt === requestedAt
                ? null
                : latestState.regenerateTitleRequestedAt,
            regenerateTitleError: null,
          } satisfies WorkspaceSidebarState,
        });
      } else {
        await this.safeSetMetadata(workspaceId, {
          [STATE_META_KEY]: {
            ...latestState,
            regenerateTitleRequestedAt:
              latestState.regenerateTitleRequestedAt === requestedAt
                ? null
                : latestState.regenerateTitleRequestedAt,
            regenerateTitleError: result.error,
          } satisfies WorkspaceSidebarState,
        });
      }
    } catch (error) {
      logError(`Unexpected error regenerating title for ${workspaceId}`, error);
      const latestWorkspace = this.workspaces.get(workspaceId);
      if (latestWorkspace) {
        const latestState = readSidebarState(latestWorkspace.metadata);
        await this.safeSetMetadata(workspaceId, {
          [STATE_META_KEY]: {
            ...latestState,
            regenerateTitleRequestedAt: null,
            regenerateTitleError: error instanceof Error ? error.message : String(error),
          } satisfies WorkspaceSidebarState,
        });
      }
    } finally {
      this.titleRegenInFlight.delete(workspaceId);
    }
  }

  private async safeSetMetadata(
    workspaceId: string,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    if (this.disposed) return false;
    try {
      await this.paseo.workspaces
        .ref(workspaceId)
        .setMetadata(patch as Parameters<ReturnType<PaseoApi["workspaces"]["ref"]>["setMetadata"]>[0]);
      return true;
    } catch (error) {
      logError(`Failed to write metadata for workspace ${workspaceId}`, error);
      return false;
    }
  }
}
