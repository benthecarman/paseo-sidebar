import { parseGitHubUrl } from "../shared/github-url";
import {
  gitHubTargetIdentity,
  PR_META_KEY,
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  resolveEffectiveGitHubTargets,
  type GitHubTarget,
  type WokeInfo,
  type WorkspacePrSummary,
  type WorkspaceSnooze,
} from "../shared/metadata";
import type { SidebarHostValues } from "../shared/settings";
import { isTimerElapsed, nextSnoozeWakeMs } from "../shared/snooze";
import { gitHubTargetKey, setBoundedMapEntry } from "./async-utils";
import {
  computeNextInactivitySettleMs,
  evaluateAutoSettleCandidate,
  isAssignedTargetStateAllowed,
  needsMultiTargetAutoSettleCheck,
  type AutoSettleWorkspaceInput,
} from "./auto-settle";
import type { BranchPrCandidate } from "./branch-pr-resolver";
import { probeTargetsBatch, type ProbeTargetItem } from "./github-client";
import {
  MAX_TIMER_SLEEP_MS,
  type MonitorRuntimeContext,
  type PaseoActiveAgentEntries,
  type PaseoWorkspace,
} from "./monitor-types";
import { normalizeRuntimePrSummary } from "./pr-sync";
import { cancelTimer, logError, scheduleTimer, type TimerHandle } from "./runtime-globals";

const AUTO_SETTLE_SWEEP_MS = 5 * 60_000;
const MULTI_TARGET_STATE_TTL_MS = 2 * 60_000;
const MULTI_TARGET_ERROR_TTL_MS = 60_000;
const MAX_TARGET_STATE_CACHE_ENTRIES = 256;

function toAutoSettleWorkspaceInput(workspace: PaseoWorkspace): AutoSettleWorkspaceInput {
  return {
    id: workspace.id,
    status: workspace.status,
    background: workspace.background,
    archivingAt: workspace.archivingAt,
    pinned: Boolean(workspace.pinnedAt),
    createdAt: workspace.createdAt,
    lastPromptAt: workspace.lastUserMessageAt,
    statusEnteredAt: workspace.statusEnteredAt,
    activityAt: workspace.activityAt,
    prRefreshedAt: workspace.githubRuntime?.refreshedAt ?? null,
  };
}

export function hasActiveAgentInWorkspace(
  activeAgents: PaseoActiveAgentEntries,
  workspace: PaseoWorkspace,
): boolean {
  const wsDir = workspace.workspaceDirectory ?? workspace.projectRootPath;
  return activeAgents.some(({ agent }) => {
    if (agent.background || agent.archivedAt != null) return false;
    const agentWsId = (agent as { workspaceId?: string | null }).workspaceId ?? null;
    const belongsToWorkspace = agentWsId ? agentWsId === workspace.id : agent.cwd === wsDir;
    if (!belongsToWorkspace) return false;
    const count = (agent as { backgroundWork?: { count?: number } }).backgroundWork?.count ?? 0;
    return count > 0 || agent.status === "running" || agent.status === "initializing";
  });
}

function candidateToPrSummary(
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

/**
 * Owns event-driven timed snooze wakeups, inactivity/PR auto-settle sweeps,
 * and the #11644 multi-owner open-PR guard.
 */
export class AutoSettleRunner {
  private readonly autoSettleInFlight = new Set<string>();
  private readonly targetStateCache = new Map<
    string,
    { readonly state: string | null; readonly resolvedAtMs: number }
  >();
  private timeWakeTimer: TimerHandle | null = null;
  private scheduledTimeWakeTargetMs: number | null = null;
  private autoSettleTimer: TimerHandle | null = null;
  private scheduledAutoSettleTargetMs: number | null = null;

  constructor(private readonly ctx: MonitorRuntimeContext) {}

  stop(): void {
    cancelTimer(this.timeWakeTimer);
    cancelTimer(this.autoSettleTimer);
    this.timeWakeTimer = null;
    this.scheduledTimeWakeTargetMs = null;
    this.autoSettleTimer = null;
    this.scheduledAutoSettleTargetMs = null;
    this.targetStateCache.clear();
  }

  async findOpenPrGuard(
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

    const preferred = await this.ctx.branchResolver.resolvePreferredPr({
      workspaceId: workspace.id,
      cwd,
      branch,
      host,
      baseOwner,
      baseRepo,
      closedPrNumber: closedPr.number,
      authStore: this.ctx.authStore,
      settings: this.ctx.getSettings(),
    });
    if (!preferred || preferred.state !== "OPEN") return null;
    return candidateToPrSummary(preferred, baseOwner, baseRepo);
  }

  async fetchActiveAgents(): Promise<PaseoActiveAgentEntries | null> {
    try {
      const agentsResult = await this.ctx.paseo.agents.list({
        scope: "active",
        filter: { includeArchived: false, includeBackground: false },
      });
      return agentsResult.entries;
    } catch (error) {
      logError("Skipped auto-settle agent check", error);
      return null;
    }
  }

  scheduleTimeWake(): void {
    if (this.ctx.isDisposed()) {
      cancelTimer(this.timeWakeTimer);
      this.timeWakeTimer = null;
      this.scheduledTimeWakeTargetMs = null;
      return;
    }

    const nowMs = Date.now();
    const snoozes: Array<WorkspaceSnooze | null> = [];
    let hasAlreadyElapsed = false;

    for (const workspace of this.ctx.workspaces.values()) {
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
    if (this.ctx.isDisposed()) return;
    const nowMs = Date.now();

    for (const workspace of this.ctx.workspaces.values()) {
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
      await this.ctx.wakeWorkspace(workspace.id, state, woke);
    }

    this.scheduleTimeWake();
    this.ctx.scheduleGitHubPoll();
  }

  scheduleAutoSettleSweep(options?: { readonly afterSweep?: boolean }): void {
    const settings = this.ctx.getSettings();
    if (this.ctx.isDisposed() || settings.inactivitySettleDays <= 0) {
      cancelTimer(this.autoSettleTimer);
      this.autoSettleTimer = null;
      this.scheduledAutoSettleTargetMs = null;
      return;
    }

    let soonestDueMs: number | null = null;
    for (const workspace of this.ctx.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      if (this.ctx.isLocallySettled(workspace.id)) continue;
      const dueMs = computeNextInactivitySettleMs({
        workspace: toAutoSettleWorkspaceInput(workspace),
        state: readSidebarState(workspace.metadata),
        snooze: readWorkspaceSnooze(workspace.metadata),
        settings,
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

  private getCachedTargetState(
    id: string,
    nowMs: number,
  ): { readonly hit: true; readonly state: string | null } | { readonly hit: false } {
    const cached = this.targetStateCache.get(id);
    if (!cached) return { hit: false };
    if (cached.state === "MERGED") return { hit: true, state: cached.state };
    const ttl = cached.state === null ? MULTI_TARGET_ERROR_TTL_MS : MULTI_TARGET_STATE_TTL_MS;
    if (nowMs - cached.resolvedAtMs < ttl) return { hit: true, state: cached.state };
    return { hit: false };
  }

  private collectUncachedTargetsForCheck(
    targets: ReadonlyArray<GitHubTarget>,
    pr: WorkspacePrSummary | null,
    nowMs: number,
    settings: Pick<SidebarHostValues, "settleOnPrMerged" | "settleOnPrClosed">,
  ): {
    readonly statesByIdentity: Map<string, string>;
    readonly uncached: GitHubTarget[];
    readonly blockedByCache: boolean;
  } {
    const statesByIdentity = new Map<string, string>();
    const uncached: GitHubTarget[] = [];
    const parsedPr = pr?.url ? parseGitHubUrl(pr.url) : null;
    const prIdentity = parsedPr ? gitHubTargetIdentity(parsedPr) : null;
    const prState = pr ? (pr.isMerged ? "MERGED" : pr.state.toUpperCase()) : null;

    for (const target of targets) {
      const id = gitHubTargetIdentity(target);
      if (prIdentity && id === prIdentity && prState) {
        statesByIdentity.set(id, prState);
        if (prState === "MERGED") {
          setBoundedMapEntry(
            this.targetStateCache,
            id,
            { state: prState, resolvedAtMs: nowMs },
            MAX_TARGET_STATE_CACHE_ENTRIES,
          );
        }
        if (!isAssignedTargetStateAllowed(target, prState, settings)) {
          return { statesByIdentity, uncached: [], blockedByCache: true };
        }
        continue;
      }

      const cached = this.getCachedTargetState(id, nowMs);
      if (cached.hit) {
        if (cached.state !== null) statesByIdentity.set(id, cached.state);
        if (!isAssignedTargetStateAllowed(target, cached.state, settings)) {
          return { statesByIdentity, uncached: [], blockedByCache: true };
        }
        continue;
      }

      uncached.push(target);
    }

    return { statesByIdentity, uncached, blockedByCache: false };
  }

  private async fetchAndCacheTargetStates(
    targets: ReadonlyArray<GitHubTarget>,
    nowMs: number,
  ): Promise<void> {
    if (targets.length === 0 || this.ctx.isDisposed()) return;
    const byHost = new Map<string, Map<string, { readonly item: ProbeTargetItem; readonly id: string }>>();
    for (const target of targets) {
      const id = gitHubTargetIdentity(target);
      const host = target.host.toLowerCase();
      const key = gitHubTargetKey(target);
      let hostMap = byHost.get(host);
      if (!hostMap) {
        hostMap = new Map();
        byHost.set(host, hostMap);
      }
      if (!hostMap.has(key)) {
        hostMap.set(key, {
          id,
          item: {
            key,
            target,
            includeChecks: false,
            includeComments: false,
            includeReviews: false,
            includeHeadSha: false,
            includeReviewDecision: false,
          },
        });
      }
    }

    const settings = this.ctx.getSettings();
    await Promise.all(
      Array.from(byHost.entries(), async ([host, entries]) => {
        if (this.ctx.isDisposed()) return;
        const probeResult = await probeTargetsBatch(
          host,
          Array.from(entries.values(), (entry) => entry.item),
          this.ctx.authStore,
          settings,
        );
        this.ctx.applyRateLimit(host, probeResult);
        for (const [key, entry] of entries) {
          const snapshot = probeResult.snapshots.get(key);
          const normalizedState = snapshot ? snapshot.state.toUpperCase() : null;
          setBoundedMapEntry(
            this.targetStateCache,
            entry.id,
            { state: normalizedState, resolvedAtMs: nowMs },
            MAX_TARGET_STATE_CACHE_ENTRIES,
          );
        }
      }),
    );
  }

  async runAutoSettleSweep(prOverrides?: ReadonlyMap<string, WorkspacePrSummary>): Promise<void> {
    if (this.ctx.isDisposed()) return;
    let activeAgentsPromise: Promise<PaseoActiveAgentEntries | null> | null = null;
    const getActiveAgents = () => {
      if (!activeAgentsPromise) {
        activeAgentsPromise = this.fetchActiveAgents();
      }
      return activeAgentsPromise;
    };

    // Batch uncached sibling target probes across all multi-target workspaces in one call per host.
    const settings = this.ctx.getSettings();
    const nowMs = Date.now();
    const sweepTargetsToProbe: GitHubTarget[] = [];
    for (const workspace of this.ctx.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      if (this.autoSettleInFlight.has(workspace.id) || this.ctx.isLocallySettled(workspace.id)) {
        continue;
      }
      const state = readSidebarState(workspace.metadata);
      const snooze = readWorkspaceSnooze(workspace.metadata);
      const overridePr = prOverrides?.get(workspace.id);
      const pr =
        overridePr !== undefined
          ? overridePr
          : (readWorkspacePr(workspace.metadata) ??
            normalizeRuntimePrSummary(workspace.githubRuntime?.pullRequest));
      const assignedTargets = resolveEffectiveGitHubTargets(state, pr);
      if (
        !needsMultiTargetAutoSettleCheck({
          workspace: toAutoSettleWorkspaceInput(workspace),
          state,
          snooze,
          pr,
          settings,
          assignedTargets,
        })
      ) {
        continue;
      }
      const collected = this.collectUncachedTargetsForCheck(assignedTargets, pr, nowMs, settings);
      if (!collected.blockedByCache && collected.uncached.length > 0) {
        sweepTargetsToProbe.push(...collected.uncached);
      }
    }
    if (sweepTargetsToProbe.length > 0) {
      await this.fetchAndCacheTargetStates(sweepTargetsToProbe, nowMs);
      if (this.ctx.isDisposed()) return;
    }

    for (const workspace of this.ctx.workspaces.values()) {
      if (this.ctx.isDisposed()) return;
      await this.evaluateForWorkspace(
        workspace,
        getActiveAgents,
        prOverrides?.get(workspace.id),
      );
    }
  }

  async evaluateForWorkspace(
    workspace: PaseoWorkspace,
    getActiveAgents?: () => Promise<PaseoActiveAgentEntries | null>,
    overridePr?: WorkspacePrSummary | null,
  ): Promise<void> {
    if (this.ctx.isDisposed() || workspace.background || workspace.archivingAt != null) return;
    if (this.autoSettleInFlight.has(workspace.id) || this.ctx.isLocallySettled(workspace.id)) {
      return;
    }
    const state = readSidebarState(workspace.metadata);
    const snooze = readWorkspaceSnooze(workspace.metadata);
    const pr =
      overridePr !== undefined
        ? overridePr
        : (readWorkspacePr(workspace.metadata) ??
          normalizeRuntimePrSummary(workspace.githubRuntime?.pullRequest));

    const settings = this.ctx.getSettings();
    const nowMs = Date.now();
    const wsInput = toAutoSettleWorkspaceInput(workspace);
    const assignedTargets = resolveEffectiveGitHubTargets(state, pr);

    let decision = evaluateAutoSettleCandidate({
      workspace: wsInput,
      state,
      snooze,
      pr,
      settings,
      nowMs,
      assignedTargets,
    });

    const needsMultiTargetCheck =
      !decision.shouldSettle &&
      needsMultiTargetAutoSettleCheck({
        workspace: wsInput,
        state,
        snooze,
        pr,
        settings,
        assignedTargets,
      });

    if (!decision.shouldSettle && !needsMultiTargetCheck) return;

    this.autoSettleInFlight.add(workspace.id);
    try {
      let effectiveWorkspace = workspace;
      let effectiveState = state;
      let effectivePr = pr;

      if (needsMultiTargetCheck) {
        const collected = this.collectUncachedTargetsForCheck(
          assignedTargets,
          pr,
          nowMs,
          settings,
        );
        if (collected.blockedByCache) return;

        if (collected.uncached.length > 0) {
          await this.fetchAndCacheTargetStates(collected.uncached, nowMs);
          if (this.ctx.isDisposed() || this.ctx.isLocallySettled(workspace.id)) return;
          const latestWorkspace = this.ctx.workspaces.get(workspace.id);
          if (!latestWorkspace || latestWorkspace.background || latestWorkspace.archivingAt != null) {
            return;
          }
          effectiveWorkspace = latestWorkspace;
          effectiveState = readSidebarState(latestWorkspace.metadata);
          effectivePr =
            overridePr !== undefined
              ? overridePr
              : (readWorkspacePr(latestWorkspace.metadata) ??
                normalizeRuntimePrSummary(latestWorkspace.githubRuntime?.pullRequest));
        }

        const effectiveSettings = this.ctx.getSettings();
        const effectiveTargets =
          effectiveWorkspace === workspace
            ? assignedTargets
            : resolveEffectiveGitHubTargets(effectiveState, effectivePr);
        const latestCollected = this.collectUncachedTargetsForCheck(
          effectiveTargets,
          effectivePr,
          nowMs,
          effectiveSettings,
        );
        if (latestCollected.blockedByCache || latestCollected.uncached.length > 0) return;

        decision = evaluateAutoSettleCandidate({
          workspace: toAutoSettleWorkspaceInput(effectiveWorkspace),
          state: effectiveState,
          snooze: readWorkspaceSnooze(effectiveWorkspace.metadata),
          pr: effectivePr,
          settings: effectiveSettings,
          nowMs: Date.now(),
          assignedTargets: effectiveTargets,
          assignedTargetStates: latestCollected.statesByIdentity,
        });
        if (!decision.shouldSettle || !decision.reason) return;
      }

      if (!decision.reason) return;

      // Safeguard against #11644 before settling on a closed PR.
      if (decision.verifyClosedPrNotMasked && effectivePr && !effectiveState.githubTarget) {
        const openReplacement = await this.findOpenPrGuard(effectiveWorkspace, effectivePr);
        if (openReplacement) {
          await this.ctx.safeSetMetadata(effectiveWorkspace.id, { [PR_META_KEY]: openReplacement });
          return;
        }
      }

      const activeAgents = getActiveAgents
        ? await getActiveAgents()
        : await this.fetchActiveAgents();
      if (activeAgents === null) return;
      if (hasActiveAgentInWorkspace(activeAgents, effectiveWorkspace)) return;

      await this.ctx.settleWorkspace(
        effectiveWorkspace.id,
        effectiveState,
        decision.reason,
        Boolean(effectiveWorkspace.pinnedAt),
      );
    } finally {
      this.autoSettleInFlight.delete(workspace.id);
    }
  }
}
