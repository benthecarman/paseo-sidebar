import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import path from "node:path";

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoWorkspace = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];
type PaseoProject = Awaited<ReturnType<PaseoApi["projects"]["list"]>>["projects"][number];
import { parseGitHubRemoteUrl, parseGitHubUrl } from "../shared/github-url";
import {
  ICON_META_KEY,
  PR_META_KEY,
  projectIconsEqual,
  prSummariesEqual,
  readSidebarState,
  readWorkspacePr,
  readWorkspaceProjectIcon,
  readWorkspaceSnooze,
  SNOOZE_META_KEY,
  STATE_META_KEY,
  type GitHubSnooze,
  type GitHubTarget,
  type ProjectIconPayload,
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
  resolveRemoteDefaultBranchName,
  verifyWorktreeDirectorySafety,
  type AutoArchiveReason,
  type AutoArchiveWorkspaceInput,
  type TerminalEntry,
  type VerifiedPrMergeState,
} from "./auto-archive";
import { evaluateAutoSettleCandidate } from "./auto-settle";
import { GitHubAuthStore } from "./github-auth";
import {
  BranchPrResolver,
  fetchPrMergeInfo,
  fetchTargetDetail,
  probeTargetsBatch,
  type BranchPrCandidate,
} from "./github-client";
import {
  buildBaselineFromDetail,
  evaluateGitHubActivity,
  hasProbeChanged,
  toProbeMemoryState,
  type ProbeMemoryState,
} from "./github-watcher";
import { normalizeRuntimePrSummary } from "./pr-sync";
import { getPaseoHome, ProjectIconStore } from "./project-icons";
import { generateWorkspaceTitle } from "./title-generator";
import { cancelTimer, logError, scheduleTimer, type TimerHandle } from "./runtime-globals";

const MAX_TIMER_SLEEP_MS = 60 * 60_000;
const AUTO_SETTLE_SWEEP_MS = 5 * 60_000;
const AUTO_ARCHIVE_SWEEP_MS = 60 * 60_000;
const MAX_BACKOFF_MS = 15 * 60_000;
const STARTUP_CONCURRENCY = 4;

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

export class WorkspaceMonitor {
  private readonly workspaces = new Map<string, PaseoWorkspace>();
  private readonly projects = new Map<string, PaseoProject>();
  private readonly probeMemory = new Map<string, ProbeMemoryState>();
  private readonly lastCheckRequestHandled = new Map<string, string>();
  private readonly lastTitleRegenHandled = new Map<string, string>();
  private readonly titleRegenInFlight = new Set<string>();
  private readonly unsettleInFlight = new Set<string>();
  private readonly unsnoozeInFlight = new Set<string>();
  private readonly autoSettleInFlight = new Set<string>();
  private readonly archiveInFlight = new Set<string>();
  private readonly iconSyncInFlight = new Map<string, Promise<void>>();
  private readonly iconSyncPending = new Set<string>();
  private readonly iconSyncForced = new Set<string>();
  private readonly branchResolver = new BranchPrResolver();
  private readonly projectIconStore: ProjectIconStore;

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
  private autoArchiveTimer: TimerHandle | null = null;
  private autoArchiveSweepPromise: Promise<void> | null = null;
  private autoArchiveSweepPending = false;
  private pollInFlight = false;
  private consecutivePollErrors = 0;

  constructor(
    private readonly paseo: PaseoApi,
    public readonly authStore: GitHubAuthStore,
    options?: {
      readonly paseoHome?: string;
      readonly projectIconStore?: ProjectIconStore;
    },
  ) {
    this.projectIconStore =
      options?.projectIconStore ?? new ProjectIconStore(options?.paseoHome ?? getPaseoHome());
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

  private pickRepresentativeWorkspaceIdForProject(projectId: string): string | null {
    let bestId: string | null = null;
    for (const ws of this.workspaces.values()) {
      if (ws.background || ws.archivingAt != null || ws.projectId !== projectId) continue;
      if (bestId === null || ws.id < bestId) bestId = ws.id;
    }
    return bestId;
  }

  private async syncProjectIconForProject(projectId: string, force = false): Promise<void> {
    if (this.disposed) return;
    const active = this.iconSyncInFlight.get(projectId);
    if (active) {
      this.iconSyncPending.add(projectId);
      if (force) this.iconSyncForced.add(projectId);
      return active;
    }

    const promise = (async () => {
      if (this.disposed) return;
      const repId = this.pickRepresentativeWorkspaceIdForProject(projectId);
      if (!repId) return;
      const rep = this.workspaces.get(repId);
      if (!rep) return;

      const project = this.projects.get(projectId);
      const icon: ProjectIconPayload | null = await this.projectIconStore.resolve(
        {
          projectId: rep.projectId,
          rootPath: project?.projectRootPath ?? rep.projectRootPath,
          customIconRevision: project
            ? (project.projectCustomIconRevision ?? null)
            : (rep.projectCustomIconRevision ?? null),
        },
        { force },
      );

      if (this.disposed) return;
      const latestRep = this.workspaces.get(repId);
      if (!latestRep || latestRep.background || latestRep.archivingAt != null) return;
      const currentIcon = readWorkspaceProjectIcon(latestRep.metadata);
      if (!projectIconsEqual(currentIcon, icon)) {
        await this.safeSetMetadata(latestRep.id, { [ICON_META_KEY]: icon });
      }

      // Keep icon stored on ONLY the single representative workspace per project to avoid duplication.
      for (const ws of this.workspaces.values()) {
        if (ws.id === repId || ws.projectId !== projectId || ws.background || ws.archivingAt != null) {
          continue;
        }
        if (readWorkspaceProjectIcon(ws.metadata) !== null) {
          await this.safeSetMetadata(ws.id, { [ICON_META_KEY]: null });
        }
      }
    })().finally(() => {
      this.iconSyncInFlight.delete(projectId);
      if (!this.disposed && this.iconSyncPending.delete(projectId)) {
        const nextForce = this.iconSyncForced.delete(projectId);
        void this.syncProjectIconForProject(projectId, nextForce);
      } else {
        this.iconSyncForced.delete(projectId);
      }
    });

    this.iconSyncInFlight.set(projectId, promise);
    return promise;
  }

  private onProjectUpdate(
    update: Parameters<Parameters<PaseoApi["projects"]["subscribe"]>[0]>[0],
  ): void {
    if (this.disposed) return;
    if (update.kind === "remove") {
      this.projects.delete(update.projectId);
      this.projectIconStore.invalidate(update.projectId);
      return;
    }
    const previous = this.projects.get(update.project.projectId);
    this.projects.set(update.project.projectId, update.project);
    const iconChanged =
      !previous ||
      previous.projectCustomIconRevision !== update.project.projectCustomIconRevision ||
      previous.projectIconRevision !== update.project.projectIconRevision ||
      previous.projectRootPath !== update.project.projectRootPath;
    if (iconChanged) {
      this.projectIconStore.invalidate(update.project.projectId);
      void this.syncProjectIconForProject(update.project.projectId, true);
    }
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
    this.autoArchiveTimer = null;
    this.autoArchiveSweepPending = false;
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

  private onWorkspaceRemoved(workspaceId: string): void {
    const removed = this.workspaces.get(workspaceId);
    this.workspaces.delete(workspaceId);
    this.probeMemory.delete(workspaceId);
    this.lastCheckRequestHandled.delete(workspaceId);
    this.lastTitleRegenHandled.delete(workspaceId);
    this.branchResolver.clearForWorkspace(workspaceId);
    if (removed && readWorkspaceProjectIcon(removed.metadata) !== null) {
      void this.syncProjectIconForProject(removed.projectId);
    }
    this.scheduleGitHubPoll();
    this.scheduleTimeWake();
  }

  private onWorkspaceUpsert(workspace: PaseoWorkspace): void {
    const previous = this.workspaces.get(workspace.id);
    this.workspaces.set(workspace.id, workspace);
    if (workspace.background || workspace.archivingAt != null) {
      this.probeMemory.delete(workspace.id);
      return;
    }

    const state = readSidebarState(workspace.metadata);
    const previousState = previous ? readSidebarState(previous.metadata) : null;

    const targetUnchanged =
      previousState !== null &&
      previousState.githubTarget?.url === state.githubTarget?.url &&
      previousState.githubTarget?.kind === state.githubTarget?.kind &&
      previousState.githubTarget?.number === state.githubTarget?.number;
    const prChanged =
      !previous ||
      !targetUnchanged ||
      !prSummariesEqual(readWorkspacePr(previous.metadata), readWorkspacePr(workspace.metadata)) ||
      !prSummariesEqual(
        normalizeRuntimePrSummary(previous.githubRuntime?.pullRequest),
        normalizeRuntimePrSummary(workspace.githubRuntime?.pullRequest),
      );
    if (prChanged) {
      void this.syncWorkspacePrMetadata(workspace);
    }

    const projectChanged = previous !== undefined && previous.projectId !== workspace.projectId;
    const iconRevisionChanged =
      previous !== undefined &&
      previous.projectCustomIconRevision !== workspace.projectCustomIconRevision;
    const iconRelevantChange =
      !previous ||
      projectChanged ||
      iconRevisionChanged ||
      previous.projectRootPath !== workspace.projectRootPath ||
      !projectIconsEqual(
        readWorkspaceProjectIcon(previous.metadata),
        readWorkspaceProjectIcon(workspace.metadata),
      );
    if (iconRelevantChange) {
      if (iconRevisionChanged) {
        this.projectIconStore.invalidate(workspace.projectId);
      }
      void this.syncProjectIconForProject(workspace.projectId, iconRevisionChanged);
      if (projectChanged && previous) {
        void this.syncProjectIconForProject(previous.projectId);
      }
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
        Boolean(workspace.githubRuntime?.pullRequest?.isMerged) &&
        !previous?.githubRuntime?.pullRequest?.isMerged;
      if (newlySettled || prNewlyMerged) {
        void this.triggerAutoArchiveSweep();
      }
    }

    const githubSnoozeChanged =
      !previous ||
      previousSnooze?.mode !== snooze?.mode ||
      Boolean(previousSnooze?.github) !== Boolean(snooze?.github);
    if (githubSnoozeChanged) {
      this.scheduleGitHubPoll();
    }

    const timeSnoozeChanged =
      !previous || previousSnooze?.snoozedUntil !== snooze?.snoozedUntil;
    if (timeSnoozeChanged) {
      this.scheduleTimeWake();
    }
  }

  private async runStartupSync(): Promise<void> {
    // Arm timers immediately so snooze wake/poll never waits behind disk or network work.
    this.scheduleGitHubPoll();
    this.scheduleTimeWake();

    const visibleWorkspaces: PaseoWorkspace[] = [];
    const projectIds = new Set<string>();
    const pendingBaselineIds: string[] = [];
    const resumedSettled: Array<{ readonly id: string; readonly state: WorkspaceSidebarState }> = [];
    const resumedSnoozedIds: string[] = [];

    for (const workspace of this.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      visibleWorkspaces.push(workspace);
      projectIds.add(workspace.projectId);
      const state = readSidebarState(workspace.metadata);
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
      if (snooze && isSnoozedWorkspaceResumed(snooze, workspace.lastUserMessageAt)) {
        resumedSnoozedIds.push(workspace.id);
      } else if (snooze?.github && snooze.github.status === "pending_baseline" && !snooze.github.baseline) {
        pendingBaselineIds.push(workspace.id);
      }
    }

    // Run project icons, PR metadata sync, resumed-settled/snoozed cleanup, and pending baseline captures concurrently.
    await Promise.all([
      runBounded(resumedSettled, STARTUP_CONCURRENCY, async ({ id, state }) => {
        if (this.disposed) return;
        await this.unsettleWorkspace(id, state);
      }),
      runBounded(resumedSnoozedIds, STARTUP_CONCURRENCY, async (workspaceId) => {
        if (this.disposed) return;
        await this.clearSnoozeOnResume(workspaceId);
      }),
      runBounded(Array.from(projectIds), STARTUP_CONCURRENCY, async (projectId) => {
        if (this.disposed) return;
        await this.syncProjectIconForProject(projectId);
      }),
      runBounded(visibleWorkspaces, STARTUP_CONCURRENCY, async (workspace) => {
        if (this.disposed) return;
        await this.syncWorkspacePrMetadata(workspace);
      }),
      runBounded(pendingBaselineIds, STARTUP_CONCURRENCY, async (workspaceId) => {
        if (this.disposed) return;
        await this.captureBaselineForWorkspace(workspaceId);
      }),
    ]);

    if (this.disposed) return;
    this.scheduleGitHubPoll();
    this.scheduleTimeWake();
    await this.runAutoSettleSweep();
    if (hasAnyAutoArchiveRule(this.settings)) {
      await this.triggerAutoArchiveSweep();
    }
  }

  private async syncWorkspacePrMetadata(workspace: PaseoWorkspace): Promise<void> {
    if (this.disposed || workspace.background || workspace.archivingAt != null) return;
    const state = readSidebarState(workspace.metadata);
    const currentMirrored = readWorkspacePr(workspace.metadata);

    // If user pinned a manual GitHub PR/Issue override, don't overwrite it with branch PR.
    if (state.githubTarget) {
      if (state.githubTarget.kind === "pr" && !currentMirrored?.isManualOverride) {
        const manualSummary: WorkspacePrSummary = {
          number: state.githubTarget.number,
          url: state.githubTarget.url,
          state: "OPEN",
          isDraft: false,
          isMerged: false,
          checksState: null,
          reviewDecision: null,
          repoOwner: state.githubTarget.owner,
          repoName: state.githubTarget.repo,
          isManualOverride: true,
        };
        if (!prSummariesEqual(currentMirrored, manualSummary)) {
          await this.safeSetMetadata(workspace.id, { [PR_META_KEY]: manualSummary });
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

  private hasActiveGitHubSnoozes(): boolean {
    for (const workspace of this.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      const snooze = readWorkspaceSnooze(workspace.metadata);
      if (snooze && (snooze.mode === "github" || snooze.mode === "github+time") && snooze.github) {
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

    if (!this.hasActiveGitHubSnoozes()) {
      // Zero idle work when no workspace is GitHub-snoozed.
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
      void this.pollAllGitHubSnoozes();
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
    if (this.disposed) return;
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return;
    const snooze = readWorkspaceSnooze(workspace.metadata);
    if (!snooze?.github || snooze.github.baseline) return;

    const target = snooze.github.target;
    const result = await fetchTargetDetail(
      target,
      { includeChecks: snooze.github.triggers.checks },
      this.authStore,
      this.settings,
    );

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

    await this.safeSetMetadata(workspaceId, {
      [SNOOZE_META_KEY]: {
        ...snooze,
        github: {
          ...snooze.github,
          baseline,
          status: "watching",
          lastError: null,
        },
      } satisfies WorkspaceSnooze,
    });
  }

  private async pollAllGitHubSnoozes(): Promise<void> {
    if (this.disposed || this.pollInFlight) return;
    this.pollInFlight = true;
    try {
      const active = this.listActiveGitHubSnoozes();
      if (active.length === 0) return;

      // Initialize any snoozes missing a baseline first.
      const missingBaselines: typeof active = [];
      const ready: typeof active = [];
      for (const entry of active) {
        if (!entry.github.baseline) {
          missingBaselines.push(entry);
        } else {
          ready.push(entry);
        }
      }
      if (missingBaselines.length > 0) {
        await runBounded(missingBaselines, STARTUP_CONCURRENCY, async (entry) => {
          if (this.disposed) return;
          await this.captureBaselineForWorkspace(entry.workspace.id);
        });
      }
      if (ready.length === 0) return;

      // Group ready targets by GitHub hostname for Stage-1 batched probe.
      const byHost = new Map<string, typeof ready>();
      for (const entry of ready) {
        const host = entry.github.target.host.toLowerCase();
        let list = byHost.get(host);
        if (!list) {
          list = [];
          byHost.set(host, list);
        }
        list.push(entry);
      }

      let hadTransportError = false;
      for (const [host, entries] of byHost) {
        if (this.disposed) return;
        const probeResult = await probeTargetsBatch(
          host,
          entries.map((e) => ({
            key: e.workspace.id,
            target: e.github.target,
            includeChecks: e.github.triggers.checks,
          })),
          this.authStore,
          this.settings,
        );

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

        if (probeResult.error && probeResult.snapshots.size === 0) {
          hadTransportError = true;
          logError(`GitHub probe failed for ${host}`, probeResult.error);
          continue;
        }

        for (const entry of entries) {
          if (this.disposed) return;
          const workspaceId = entry.workspace.id;
          const probe = probeResult.snapshots.get(workspaceId);
          if (!probe) {
            if (probeResult.missingKeys.has(workspaceId) && entry.github.status !== "error") {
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

          // Clear transient error status if probe succeeded.
          if (entry.github.status === "error") {
            await this.safeSetMetadata(workspaceId, {
              [SNOOZE_META_KEY]: {
                ...entry.snooze,
                github: { ...entry.github, status: "watching", lastError: null },
              } satisfies WorkspaceSnooze,
            });
          }

          const previous = this.probeMemory.get(workspaceId);
          const changed = hasProbeChanged(
            probe,
            previous,
            entry.github.baseline!,
            entry.github.triggers.checks,
          );
          this.probeMemory.set(workspaceId, toProbeMemoryState(probe));

          if (!changed) continue;

          // Stage 2: fetch detail ONLY for this workspace whose probe changed!
          await this.checkSingleGitHubSnooze(workspaceId, false);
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

  private async checkSingleGitHubSnooze(workspaceId: string, clearRequest: boolean): Promise<void> {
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
    const detailResult = await fetchTargetDetail(
      target,
      { includeChecks: snooze.github.triggers.checks },
      this.authStore,
      this.settings,
    );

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

    const selfLogin = await this.authStore.resolveSelfLogin(target.host, this.settings);
    const cwd = workspace.workspaceDirectory ?? workspace.projectRootPath;
    const selfEmail = cwd ? await this.authStore.resolveGitEmail(cwd) : null;
    const selfEmails = selfEmail ? new Set([selfEmail]) : undefined;

    const outcome = evaluateGitHubActivity({
      snooze,
      github: snooze.github,
      state,
      detail: detailResult.data,
      selfLogin,
      selfEmails,
      settings: this.settings,
      nowIso: new Date().toISOString(),
    });

    if (outcome.kind === "wake") {
      await this.wakeWorkspace(workspaceId, state, outcome.woke);
      return;
    }

    if (outcome.kind === "auto_settle") {
      await this.settleWorkspace(workspaceId, state, outcome.reason, Boolean(workspace.pinnedAt));
      return;
    }

    // No wake event (e.g. self or ignored bot): keep baseline quiet in memory; only write if clearing error/checkRequest.
    if (clearRequest || snooze.github.status === "error") {
      await this.safeSetMetadata(workspaceId, {
        [SNOOZE_META_KEY]: {
          ...snooze,
          github: {
            ...snooze.github,
            status: "watching",
            checkRequestedAt: null,
            lastError: null,
          },
        } satisfies WorkspaceSnooze,
      });
    }
  }

  private scheduleAutoSettleSweep(): void {
    cancelTimer(this.autoSettleTimer);
    this.autoSettleTimer = null;
    if (this.disposed || this.settings.inactivitySettleDays <= 0) return;
    this.autoSettleTimer = scheduleTimer(() => {
      this.autoSettleTimer = null;
      void this.runAutoSettleSweep().finally(() => this.scheduleAutoSettleSweep());
    }, AUTO_SETTLE_SWEEP_MS);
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

  private async runAutoSettleSweep(): Promise<void> {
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
      await this.evaluateAutoSettleForWorkspace(workspace, getActiveAgents);
    }
  }

  private async evaluateAutoSettleForWorkspace(
    workspace: PaseoWorkspace,
    getActiveAgents?: () => Promise<
      Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"] | null
    >,
  ): Promise<void> {
    if (this.disposed || workspace.background || workspace.archivingAt != null) return;
    if (this.autoSettleInFlight.has(workspace.id)) return;
    const state = readSidebarState(workspace.metadata);
    const snooze = readWorkspaceSnooze(workspace.metadata);
    const pr = readWorkspacePr(workspace.metadata) ?? normalizeRuntimePrSummary(workspace.githubRuntime?.pullRequest);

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
  ): Promise<void> {
    this.probeMemory.delete(workspaceId);
    this.lastCheckRequestHandled.delete(workspaceId);
    const nextState: WorkspaceSidebarState = {
      ...state,
      woke,
    };
    await this.safeSetMetadata(workspaceId, {
      [SNOOZE_META_KEY]: null,
      [STATE_META_KEY]: nextState,
    });
  }

  private async unsettleWorkspace(
    workspaceId: string,
    state: WorkspaceSidebarState,
  ): Promise<void> {
    if (this.disposed || !state.settled || this.unsettleInFlight.has(workspaceId)) return;
    this.unsettleInFlight.add(workspaceId);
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
    await this.safeSetMetadata(workspaceId, {
      [SNOOZE_META_KEY]: null,
      [STATE_META_KEY]: nextState,
    });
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

  private async runAutoArchiveSweep(nowMs: number): Promise<void> {
    if (this.disposed || !hasAnyAutoArchiveRule(this.settings)) return;

    const snapshotWorkspaces = Array.from(this.workspaces.values());
    const allProjectRoots = this.collectKnownProjectRoots();
    const repoDefaultBranchCache = new Map<
      string,
      { readonly remoteName: string; readonly defaultBranch: string } | null
    >();
    const refreshedDefaultRefs = new Map<string, Set<string>>();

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

      const [activeAgents, liveTerminals] = await Promise.all([
        getActiveAgents(),
        getLiveTerminals(),
      ]);
      if (this.disposed || activeAgents === null || liveTerminals === null) return;
      if (this.hasActiveAgentInWorkspace(activeAgents, workspace)) continue;
      if (isTerminalBlockingWorktree(liveTerminals, workspace.id, resolvedWorktreePath)) continue;

      const safety = await verifyWorktreeDirectorySafety(resolvedWorktreePath, allProjectRoots);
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
        let repoInfo = repoDefaultBranchCache.get(repositoryCwd);
        if (repoInfo === undefined) {
          const remoteName = await resolvePrimaryRemoteName(repositoryCwd);
          const defaultBranch = remoteName
            ? await resolveRemoteDefaultBranchName(repositoryCwd, remoteName)
            : null;
          repoInfo = remoteName && defaultBranch ? { remoteName, defaultBranch } : null;
          repoDefaultBranchCache.set(repositoryCwd, repoInfo);
        }
        if (!repoInfo) continue;
        const { remoteName, defaultBranch } = repoInfo;

        const defaultRef = `refs/remotes/${remoteName}/${defaultBranch}`;
        let refreshedForRepo = refreshedDefaultRefs.get(repositoryCwd);
        if (!refreshedForRepo) {
          refreshedForRepo = new Set<string>();
          refreshedDefaultRefs.set(repositoryCwd, refreshedForRepo);
        }
        if (!refreshedForRepo.has(defaultRef)) {
          const fetched = await fetchRemoteTrackingBranch(repositoryCwd, remoteName, defaultBranch);
          if (!fetched) continue;
          refreshedForRepo.add(defaultRef);
        }

        const baseSha = await resolveCommitSha(safety.realPath, defaultRef);
        if (!baseSha) continue;
        const integrated = await isCommitAncestor(safety.realPath, initialGit.headSha, baseSha);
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
      const [latestSafety, latestAgents, latestTerminals, finalGit] = await Promise.all([
        verifyWorktreeDirectorySafety(resolvedWorktreePath, latestProjectRoots),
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
  ): Promise<void> {
    if (this.disposed) return;
    try {
      await this.paseo.workspaces
        .ref(workspaceId)
        .setMetadata(patch as Parameters<ReturnType<PaseoApi["workspaces"]["ref"]>["setMetadata"]>[0]);
    } catch (error) {
      logError(`Failed to write metadata for workspace ${workspaceId}`, error);
    }
  }
}
