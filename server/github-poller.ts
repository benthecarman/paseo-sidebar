import { parseGitHubUrl } from "../shared/github-url";
import {
  PR_META_KEY,
  prSummariesEqual,
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  SNOOZE_META_KEY,
  type GitHubSnooze,
  type GitHubTarget,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import { gitHubTargetKey, runBounded } from "./async-utils";
import {
  fetchTargetDetail,
  fetchTargetsDetailBatch,
  probeTargetsBatch,
  type DetailTargetBatchItem,
  type GraphQLCallResult,
  type ProbeTargetItem,
  type TargetDetailFetchOptions,
  type TargetDetailSnapshot,
  type TargetProbeSnapshot,
} from "./github-client";
import {
  analyzeProbeDelta,
  buildBaselineFromDetail,
  buildBaselineFromProbe,
  canBuildBaselineFromProbe,
  evaluateGitHubActivity,
  evaluateProbeChecksTransition,
  evaluateTargetStateTransition,
  toProbeMemoryState,
  type ProbeMemoryState,
} from "./github-watcher";
import {
  MAX_BACKOFF_MS,
  STARTUP_CONCURRENCY,
  type MonitorRuntimeContext,
  type PaseoWorkspace,
  type RateLimitTelemetry,
} from "./monitor-types";
import {
  buildManualPrSummary,
  buildPlaceholderManualPrSummary,
  deriveChecksState,
  doesPrSummaryMatchTarget,
  type GitHubPrStatusSnapshot,
} from "./pr-sync";
import { cancelTimer, logError, scheduleTimer, type TimerHandle } from "./runtime-globals";

type RuntimePullRequest = NonNullable<NonNullable<PaseoWorkspace["githubRuntime"]>["pullRequest"]>;

interface MutableProbeItem {
  readonly key: string;
  readonly target: GitHubTarget;
  includeChecks: boolean;
  includeComments: boolean;
  includeReviews: boolean;
  includeHeadSha: boolean;
  includeReviewDecision: boolean;
}

interface PendingBaselineEntry {
  readonly workspaceId: string;
  readonly workspace: PaseoWorkspace;
  readonly snooze: WorkspaceSnooze;
  readonly github: GitHubSnooze;
  readonly matchesManualPr: boolean;
}

interface ActiveGitHubSnoozeEntry {
  readonly workspace: PaseoWorkspace;
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze;
  readonly github: GitHubSnooze;
}

function upsertProbeItem(
  map: Map<string, MutableProbeItem>,
  item: MutableProbeItem,
): void {
  const existing = map.get(item.key);
  if (existing) {
    existing.includeChecks = existing.includeChecks || item.includeChecks;
    existing.includeComments = existing.includeComments || item.includeComments;
    existing.includeReviews = existing.includeReviews || item.includeReviews;
    existing.includeHeadSha = existing.includeHeadSha || item.includeHeadSha;
    existing.includeReviewDecision = existing.includeReviewDecision || item.includeReviewDecision;
  } else {
    map.set(item.key, { ...item });
  }
}

function mergeDetailBatchItem(
  map: Map<string, DetailTargetBatchItem>,
  key: string,
  target: GitHubTarget,
  options: TargetDetailFetchOptions,
): void {
  const existing = map.get(key);
  if (existing) {
    map.set(key, {
      key,
      target,
      options: {
        includeChecks: existing.options.includeChecks || options.includeChecks,
        includeComments:
          existing.options.includeComments !== false || options.includeComments !== false,
        includeReviews:
          existing.options.includeReviews !== false || options.includeReviews !== false,
        includeReviewThreads:
          existing.options.includeReviewThreads !== false || options.includeReviewThreads !== false,
        includeCommits:
          existing.options.includeCommits !== false || options.includeCommits !== false,
      },
    });
  } else {
    map.set(key, { key, target, options });
  }
}

function snoozeMatchesManualPr(state: WorkspaceSidebarState, target: GitHubTarget): boolean {
  return (
    state.githubTarget?.kind === "pr" &&
    target.kind === "pr" &&
    state.githubTarget.url === target.url &&
    state.githubTarget.number === target.number
  );
}

/**
 * Owns all GitHub snooze polling, Stage-1/Stage-2 batching, baseline capture,
 * manual PR polling/runtime-deduplication, and per-host rate-limit backoff.
 */
export class GitHubPoller {
  private readonly probeMemory = new Map<string, ProbeMemoryState>();
  private readonly lastCheckRequestHandled = new Map<string, string>();
  private readonly manualPrRefreshSeq = new Map<string, number>();
  private readonly baselineInFlight = new Set<string>();
  private readonly hostNextAllowedAtMs = new Map<string, number>();

  private githubPollTimer: TimerHandle | null = null;
  private pollInFlight = false;
  private consecutivePollErrors = 0;

  constructor(private readonly ctx: MonitorRuntimeContext) {}

  stop(): void {
    cancelTimer(this.githubPollTimer);
    this.githubPollTimer = null;
    this.hostNextAllowedAtMs.clear();
  }

  clearWorkspace(workspaceId: string): void {
    this.probeMemory.delete(workspaceId);
    this.lastCheckRequestHandled.delete(workspaceId);
    this.manualPrRefreshSeq.delete(workspaceId);
  }

  clearSnoozeTracking(workspaceId: string): void {
    this.probeMemory.delete(workspaceId);
    this.lastCheckRequestHandled.delete(workspaceId);
  }

  bumpManualPrRefreshSeq(workspaceId: string): number {
    const next = (this.manualPrRefreshSeq.get(workspaceId) ?? 0) + 1;
    this.manualPrRefreshSeq.set(workspaceId, next);
    return next;
  }

  runtimePrMatchesTarget(runtimePr: RuntimePullRequest, target: GitHubTarget): boolean {
    if (target.kind !== "pr" || runtimePr.number !== target.number) return false;
    const parsed = runtimePr.url ? parseGitHubUrl(runtimePr.url) : null;
    if (!parsed) return false;
    return (
      parsed.host.toLowerCase() === target.host.toLowerCase() &&
      parsed.owner.toLowerCase() === target.owner.toLowerCase() &&
      parsed.repo.toLowerCase() === target.repo.toLowerCase() &&
      parsed.number === target.number
    );
  }

  buildManualPrSummaryFromRuntime(
    target: GitHubTarget,
    runtimePr: RuntimePullRequest,
    refreshedAt: string | null,
  ): WorkspacePrSummary {
    const state = runtimePr.isMerged ? "MERGED" : runtimePr.state.toUpperCase();
    const isMerged = state === "MERGED";
    return {
      number: target.number,
      url: target.url,
      state,
      isDraft: state === "OPEN" ? Boolean(runtimePr.isDraft) : false,
      isMerged,
      checksState: deriveChecksState(runtimePr),
      reviewDecision: runtimePr.reviewDecision ?? null,
      repoOwner: target.owner,
      repoName: target.repo,
      isManualOverride: true,
      stateChangedAt: isMerged || state === "CLOSED" ? refreshedAt : null,
    };
  }

  isManualPrPollable(
    state: WorkspaceSidebarState,
    currentPr: WorkspacePrSummary | null,
    workspace?: PaseoWorkspace,
  ): boolean {
    if (state.settled || state.hidden) return false;
    const target = state.githubTarget;
    if (!target || target.kind !== "pr") return false;
    if (
      workspace?.githubRuntime?.pullRequest &&
      this.runtimePrMatchesTarget(workspace.githubRuntime.pullRequest, target)
    ) {
      return false;
    }
    if (
      doesPrSummaryMatchTarget(currentPr, target) &&
      (currentPr?.isMerged || currentPr?.state === "CLOSED")
    ) {
      return false;
    }
    return true;
  }

  /**
   * Handles zero-API fast paths for a snoozed PR when Paseo's own `githubRuntime`
   * reports a matching MERGED, CLOSED, or fresh CI check transition.
   */
  handleRuntimePrFastPath(
    workspace: PaseoWorkspace,
    state: WorkspaceSidebarState,
    snooze: WorkspaceSnooze,
  ): boolean {
    const github = snooze.github;
    const runtimePr = workspace.githubRuntime?.pullRequest;
    if (
      !github?.baseline ||
      github.target.kind !== "pr" ||
      !runtimePr ||
      !this.runtimePrMatchesTarget(runtimePr, github.target)
    ) {
      return false;
    }

    const runtimeState = runtimePr.isMerged ? "MERGED" : runtimePr.state.toUpperCase();
    const nowIso = new Date().toISOString();
    const refreshedAt = workspace.githubRuntime?.refreshedAt ?? null;
    const manualPrPatch = snoozeMatchesManualPr(state, github.target) && state.githubTarget
      ? (() => {
          const nextSummary = this.buildManualPrSummaryFromRuntime(
            state.githubTarget,
            runtimePr,
            refreshedAt,
          );
          const existingPr = readWorkspacePr(workspace.metadata);
          return !prSummariesEqual(existingPr, nextSummary)
            ? { [PR_META_KEY]: nextSummary }
            : undefined;
        })()
      : undefined;

    if (runtimeState === "MERGED" || runtimeState === "CLOSED") {
      const transition = evaluateTargetStateTransition({
        github,
        state,
        currentState: runtimeState,
        updatedAt: refreshedAt ?? nowIso,
        settings: this.ctx.getSettings(),
        nowIso,
      });
      if (transition?.kind === "auto_settle") {
        void this.ctx.settleWorkspace(
          workspace.id,
          state,
          transition.reason,
          Boolean(workspace.pinnedAt),
          manualPrPatch,
        );
        return true;
      }
      if (transition?.kind === "wake") {
        void this.ctx.wakeWorkspace(workspace.id, state, transition.woke, manualPrPatch);
        return true;
      }
      return false;
    }

    if (github.triggers.checks && refreshedAt) {
      const refreshedMs = Date.parse(refreshedAt);
      const snoozedMs = Date.parse(snooze.snoozedAt);
      if (Number.isFinite(refreshedMs) && Number.isFinite(snoozedMs) && refreshedMs > snoozedMs) {
        const runtimeChecks = deriveChecksState(runtimePr);
        if (runtimeChecks !== null && runtimeChecks !== github.baseline.checksState) {
          const checksOutcome = evaluateProbeChecksTransition({
            github,
            probe: {
              target: github.target,
              state: runtimeState,
              isDraft: Boolean(runtimePr.isDraft),
              updatedAt: refreshedAt,
              headSha: null,
              commentsCount: 0,
              reviewsCount: 0,
              reviewThreadsCount: 0,
              checksState: runtimeChecks,
            },
            nowIso,
          });
          if (checksOutcome.kind === "wake") {
            void this.ctx.wakeWorkspace(workspace.id, state, checksOutcome.woke, manualPrPatch);
            return true;
          }
        }
      }
    }

    return false;
  }

  handleCheckRequestIfNew(workspaceId: string, checkRequestedAt: string | null): boolean {
    if (!checkRequestedAt || this.lastCheckRequestHandled.get(workspaceId) === checkRequestedAt) {
      return false;
    }
    this.lastCheckRequestHandled.set(workspaceId, checkRequestedAt);
    void this.checkSingleGitHubSnooze(workspaceId, true);
    return true;
  }

  applyRateLimit(host: string, telemetry: RateLimitTelemetry): void {
    const normalizedHost = host.toLowerCase();
    const nowMs = Date.now();
    const baseMs = Math.max(30, this.ctx.getSettings().pollIntervalSeconds) * 1_000;
    let throttleMs: number | null = null;

    if (telemetry.retryAfterSeconds !== null) {
      throttleMs = telemetry.retryAfterSeconds * 1_000;
    } else if (telemetry.rateLimit) {
      const { remaining, resetAt } = telemetry.rateLimit;
      if (remaining < 50) {
        const resetMs = resetAt ? Date.parse(resetAt) - nowMs : Number.NaN;
        throttleMs = Number.isFinite(resetMs) && resetMs > 0 ? resetMs + 5_000 : MAX_BACKOFF_MS;
      } else if (remaining < 150) {
        throttleMs = baseMs * 4;
      } else if (remaining < 500) {
        throttleMs = baseMs * 2;
      } else {
        this.hostNextAllowedAtMs.delete(normalizedHost);
        return;
      }
    }

    if (throttleMs !== null) {
      const clampedDelay = Math.min(MAX_BACKOFF_MS, Math.max(baseMs, throttleMs));
      const nextAllowed = nowMs + clampedDelay;
      const existing = this.hostNextAllowedAtMs.get(normalizedHost) ?? 0;
      this.hostNextAllowedAtMs.set(normalizedHost, Math.max(existing, nextAllowed));
    }
  }

  schedulePoll(options?: { readonly reset?: boolean }): void {
    if (this.ctx.isDisposed()) {
      cancelTimer(this.githubPollTimer);
      this.githubPollTimer = null;
      return;
    }

    const activeHosts = this.listActivePollHosts();
    if (activeHosts.size === 0) {
      cancelTimer(this.githubPollTimer);
      this.githubPollTimer = null;
      this.consecutivePollErrors = 0;
      this.hostNextAllowedAtMs.clear();
      return;
    }

    if (this.pollInFlight) return;
    if (this.githubPollTimer !== null && !options?.reset) {
      return;
    }

    cancelTimer(this.githubPollTimer);
    this.githubPollTimer = null;

    const nowMs = Date.now();
    const baseMs = Math.max(30, this.ctx.getSettings().pollIntervalSeconds) * 1_000;
    const backoffMs =
      this.consecutivePollErrors > 0
        ? Math.min(MAX_BACKOFF_MS, baseMs * 2 ** Math.min(this.consecutivePollErrors, 4))
        : baseMs;

    let delayMs = MAX_BACKOFF_MS;
    for (const host of activeHosts) {
      const allowedAt = this.hostNextAllowedAtMs.get(host) ?? 0;
      const hostDelay =
        allowedAt > nowMs + backoffMs ? Math.min(MAX_BACKOFF_MS, allowedAt - nowMs) : backoffMs;
      if (hostDelay < delayMs) {
        delayMs = hostDelay;
      }
    }

    this.githubPollTimer = scheduleTimer(() => {
      this.githubPollTimer = null;
      void this.pollGitHubTargets();
    }, delayMs);
  }

  async captureBaselineForWorkspace(workspaceId: string): Promise<void> {
    await this.syncBaselinesAndManualPrsBatch([workspaceId], []);
  }

  async refreshManualPrs(
    workspaces: ReadonlyArray<PaseoWorkspace>,
    options?: {
      readonly evaluateAutoSettle?: boolean;
      readonly ensurePlaceholderOnMiss?: boolean;
      readonly resolvedOut?: Map<string, WorkspacePrSummary>;
    },
  ): Promise<void> {
    await this.syncBaselinesAndManualPrsBatch([], workspaces, options);
  }

  /**
   * Coalesces pending snooze baseline captures and manual PR refreshes into a
   * single Stage-1 GraphQL probe per host (and at most one batched Stage-2 call
   * per host if any newly snoozed target has activity after `snoozedAt`).
   */
  async syncBaselinesAndManualPrsBatch(
    baselineWorkspaceIds: ReadonlyArray<string>,
    manualPrWorkspaces: ReadonlyArray<PaseoWorkspace>,
    manualPrOptions?: {
      readonly evaluateAutoSettle?: boolean;
      readonly ensurePlaceholderOnMiss?: boolean;
      readonly resolvedOut?: Map<string, WorkspacePrSummary>;
    },
  ): Promise<void> {
    if (
      this.ctx.isDisposed() ||
      (baselineWorkspaceIds.length === 0 && manualPrWorkspaces.length === 0)
    ) {
      return;
    }

    type ManualPrEntry = {
      readonly workspaceId: string;
      readonly target: GitHubTarget;
      readonly seq: number;
    };

    const claimedIds: string[] = [];
    const byHost = new Map<
      string,
      {
        readonly baselines: PendingBaselineEntry[];
        readonly manualPrs: ManualPrEntry[];
        readonly probeItems: Map<string, MutableProbeItem>;
      }
    >();

    const getBucket = (host: string) => {
      const normalized = host.toLowerCase();
      let bucket = byHost.get(normalized);
      if (!bucket) {
        bucket = { baselines: [], manualPrs: [], probeItems: new Map() };
        byHost.set(normalized, bucket);
      }
      return bucket;
    };

    for (const workspaceId of baselineWorkspaceIds) {
      if (this.baselineInFlight.has(workspaceId)) continue;
      const workspace = this.ctx.workspaces.get(workspaceId);
      if (!workspace || workspace.background || workspace.archivingAt != null) continue;
      const snooze = readWorkspaceSnooze(workspace.metadata);
      if (!snooze?.github || snooze.github.baseline) continue;

      this.baselineInFlight.add(workspaceId);
      claimedIds.push(workspaceId);

      const state = readSidebarState(workspace.metadata);
      const target = snooze.github.target;
      const matchesManualPr = snoozeMatchesManualPr(state, target);

      const bucket = getBucket(target.host);
      bucket.baselines.push({
        workspaceId,
        workspace,
        snooze,
        github: snooze.github,
        matchesManualPr,
      });

      const triggers = snooze.github.triggers;
      upsertProbeItem(bucket.probeItems, {
        key: gitHubTargetKey(target),
        target,
        includeChecks: triggers.checks || matchesManualPr,
        includeComments: triggers.comments,
        includeReviews: target.kind === "pr" && triggers.reviews,
        includeHeadSha: target.kind === "pr" && triggers.commits,
        includeReviewDecision: matchesManualPr,
      });
    }

    for (const workspace of manualPrWorkspaces) {
      if (workspace.background || workspace.archivingAt != null) continue;
      const state = readSidebarState(workspace.metadata);
      const target = state.githubTarget;
      if (!target || target.kind !== "pr") continue;
      if (
        workspace.githubRuntime?.pullRequest &&
        this.runtimePrMatchesTarget(workspace.githubRuntime.pullRequest, target)
      ) {
        continue;
      }
      const seq = this.bumpManualPrRefreshSeq(workspace.id);
      const bucket = getBucket(target.host);
      bucket.manualPrs.push({ workspaceId: workspace.id, target, seq });
      upsertProbeItem(bucket.probeItems, {
        key: gitHubTargetKey(target),
        target,
        includeChecks: true,
        includeComments: false,
        includeReviews: false,
        includeHeadSha: false,
        includeReviewDecision: true,
      });
    }

    if (byHost.size === 0) return;

    try {
      await Promise.all(
        Array.from(byHost.entries(), async ([host, bucket]) => {
          if (this.ctx.isDisposed()) return;
          const probeResult = await probeTargetsBatch(
            host,
            Array.from(bucket.probeItems.values()),
            this.ctx.authStore,
            this.ctx.getSettings(),
          );
          this.applyRateLimit(host, probeResult);

          await this.finalizeBaselineBatchFromProbe(host, bucket.baselines, probeResult);

          for (const entry of bucket.manualPrs) {
            if (this.ctx.isDisposed()) return;
            if (this.manualPrRefreshSeq.get(entry.workspaceId) !== entry.seq) continue;
            const snapshot = probeResult.snapshots.get(gitHubTargetKey(entry.target));
            if (!snapshot) {
              if (manualPrOptions?.ensurePlaceholderOnMiss) {
                await this.ensureManualPrPlaceholder(entry.workspaceId, entry.target);
              }
              continue;
            }
            await this.applyManualPrSnapshot(entry.workspaceId, entry.target, snapshot, {
              evaluateAutoSettle: manualPrOptions?.evaluateAutoSettle ?? true,
              resolvedOut: manualPrOptions?.resolvedOut,
            });
          }
        }),
      );
    } finally {
      for (const workspaceId of claimedIds) {
        this.baselineInFlight.delete(workspaceId);
      }
    }
  }

  async checkSingleGitHubSnooze(
    workspaceId: string,
    clearRequest: boolean,
    detailCache?: Map<string, Promise<GraphQLCallResult<TargetDetailSnapshot>>>,
    detailOptions?: TargetDetailFetchOptions,
  ): Promise<void> {
    if (this.ctx.isDisposed()) return;
    const workspace = this.ctx.workspaces.get(workspaceId);
    if (!workspace) return;
    const snooze = readWorkspaceSnooze(workspace.metadata);
    const state = readSidebarState(workspace.metadata);
    if (!snooze?.github) return;

    if (!snooze.github.baseline) {
      await this.captureBaselineForWorkspace(workspaceId);
      return;
    }

    const target: GitHubTarget = snooze.github.target;
    const matchesManualPr = snoozeMatchesManualPr(state, target);
    const effectiveOptions: TargetDetailFetchOptions = detailOptions ?? {
      includeChecks: snooze.github.triggers.checks || matchesManualPr,
      includeComments: snooze.github.triggers.comments,
      includeReviews: target.kind === "pr" && snooze.github.triggers.reviews,
      includeReviewThreads: target.kind === "pr" && snooze.github.triggers.comments,
      includeCommits: target.kind === "pr" && snooze.github.triggers.commits,
    };
    const needActorCheck =
      effectiveOptions.includeComments !== false ||
      effectiveOptions.includeReviews !== false ||
      effectiveOptions.includeReviewThreads !== false ||
      effectiveOptions.includeCommits !== false;
    const needGitEmail =
      target.kind === "pr" &&
      snooze.github.triggers.commits &&
      effectiveOptions.includeCommits !== false;
    const emailCwd = needGitEmail
      ? (workspace.projectRootPath || workspace.workspaceDirectory)
      : null;

    const settings = this.ctx.getSettings();
    const fetchDetail = () => {
      if (!detailCache) {
        return fetchTargetDetail(target, effectiveOptions, this.ctx.authStore, settings);
      }
      const mask = [
        effectiveOptions.includeChecks ? "1" : "0",
        effectiveOptions.includeComments !== false ? "1" : "0",
        effectiveOptions.includeReviews !== false ? "1" : "0",
        effectiveOptions.includeReviewThreads !== false ? "1" : "0",
        effectiveOptions.includeCommits !== false ? "1" : "0",
      ].join("");
      const cacheKey = `${target.host.toLowerCase()}:${gitHubTargetKey(target)}:${mask}`;
      let promise = detailCache.get(cacheKey);
      if (!promise) {
        promise = fetchTargetDetail(target, effectiveOptions, this.ctx.authStore, settings);
        detailCache.set(cacheKey, promise);
      }
      return promise;
    };

    const [detailResult, selfLogin, selfEmail] = await Promise.all([
      fetchDetail(),
      needActorCheck
        ? this.ctx.authStore.resolveSelfLogin(target.host, settings)
        : Promise.resolve(null),
      emailCwd ? this.ctx.authStore.resolveGitEmail(emailCwd) : Promise.resolve(null),
    ]);

    this.applyRateLimit(target.host, detailResult);
    if (this.ctx.isDisposed()) return;

    await this.applyStage2SnoozeOutcome(
      workspaceId,
      clearRequest,
      detailResult.data,
      detailResult.error,
      selfLogin,
      selfEmail,
    );
  }

  private listActiveGitHubSnoozes(): ActiveGitHubSnoozeEntry[] {
    const result: ActiveGitHubSnoozeEntry[] = [];
    for (const workspace of this.ctx.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      const snooze = readWorkspaceSnooze(workspace.metadata);
      if (
        !snooze ||
        (snooze.mode !== "github" && snooze.mode !== "github+time") ||
        !snooze.github
      ) {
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
    for (const workspace of this.ctx.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      const state = readSidebarState(workspace.metadata);
      const currentPr = readWorkspacePr(workspace.metadata);
      if (!this.isManualPrPollable(state, currentPr, workspace) || !state.githubTarget) continue;
      result.push({ workspace, state, target: state.githubTarget });
    }
    return result;
  }

  private listActivePollHosts(): Set<string> {
    const hosts = new Set<string>();
    for (const workspace of this.ctx.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      if (this.ctx.isLocallySettled(workspace.id)) continue;
      const snooze = readWorkspaceSnooze(workspace.metadata);
      if (snooze && (snooze.mode === "github" || snooze.mode === "github+time") && snooze.github) {
        hosts.add(snooze.github.target.host.toLowerCase());
      }
      const state = readSidebarState(workspace.metadata);
      if (
        state.githubTarget &&
        this.isManualPrPollable(state, readWorkspacePr(workspace.metadata), workspace)
      ) {
        hosts.add(state.githubTarget.host.toLowerCase());
      }
    }
    return hosts;
  }

  private async ensureManualPrPlaceholder(
    workspaceId: string,
    target: GitHubTarget,
  ): Promise<void> {
    const latestWorkspace = this.ctx.workspaces.get(workspaceId);
    if (!latestWorkspace || latestWorkspace.background || latestWorkspace.archivingAt != null) {
      return;
    }
    const latestState = readSidebarState(latestWorkspace.metadata);
    if (
      latestState.githubTarget?.kind === "pr" &&
      latestState.githubTarget.url === target.url &&
      latestState.githubTarget.number === target.number
    ) {
      const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
      if (!doesPrSummaryMatchTarget(currentMirrored, latestState.githubTarget)) {
        const placeholder = buildPlaceholderManualPrSummary(latestState.githubTarget);
        await this.ctx.safeSetMetadata(workspaceId, { [PR_META_KEY]: placeholder });
      }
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
    if (this.ctx.isDisposed()) return;
    const latestWorkspace = this.ctx.workspaces.get(workspaceId);
    if (!latestWorkspace || latestWorkspace.background || latestWorkspace.archivingAt != null) {
      return;
    }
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
      await this.ctx.safeSetMetadata(workspaceId, { [PR_META_KEY]: nextSummary });
    }

    if (
      options?.evaluateAutoSettle !== false &&
      !latestState.settled &&
      !latestState.hidden &&
      !latestState.autoSettleDisabled &&
      (nextSummary.isMerged || nextSummary.state === "CLOSED")
    ) {
      await this.ctx.evaluateAutoSettleForWorkspace(latestWorkspace, undefined, nextSummary);
    }
  }

  private async finalizeBaselineBatchFromProbe(
    host: string,
    entries: ReadonlyArray<PendingBaselineEntry>,
    probeResult: {
      readonly snapshots: Map<string, TargetProbeSnapshot>;
      readonly missingKeys: Set<string>;
      readonly error: string | null;
    },
    prefetchedDetails?: Map<string, TargetDetailSnapshot>,
  ): Promise<void> {
    if (entries.length === 0 || this.ctx.isDisposed()) return;

    const needsDetail: Array<{
      readonly entry: PendingBaselineEntry;
      readonly probe: TargetProbeSnapshot;
      readonly detailKey: string;
      readonly options: TargetDetailFetchOptions;
    }> = [];

    const writeBaseline = async (
      entry: PendingBaselineEntry,
      probe: TargetProbeSnapshot,
      detail: TargetDetailSnapshot | null,
    ) => {
      const { workspaceId, workspace, snooze, github } = entry;
      const nowIso = new Date().toISOString();
      const baseline = detail
        ? buildBaselineFromDetail(detail, snooze.snoozedAt, nowIso)
        : buildBaselineFromProbe(probe, snooze.snoozedAt, nowIso);
      const prSummarySource: GitHubPrStatusSnapshot = detail ?? probe;

      const latestWorkspace = this.ctx.workspaces.get(workspaceId) ?? workspace;
      const latestState = readSidebarState(latestWorkspace.metadata);
      const patch: Record<string, unknown> = {
        [SNOOZE_META_KEY]: {
          ...snooze,
          github: {
            ...github,
            baseline,
            status: "watching",
            lastError: null,
          },
        } satisfies WorkspaceSnooze,
      };
      if (snoozeMatchesManualPr(latestState, github.target) && latestState.githubTarget) {
        const nextSummary = buildManualPrSummary(
          latestState.githubTarget,
          prSummarySource,
          nowIso,
        );
        const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
        if (!prSummariesEqual(currentMirrored, nextSummary)) {
          patch[PR_META_KEY] = nextSummary;
        }
      }

      await this.ctx.safeSetMetadata(workspaceId, patch);
    };

    for (const entry of entries) {
      if (this.ctx.isDisposed()) return;
      const { workspaceId, snooze, github, matchesManualPr } = entry;
      const targetKey = gitHubTargetKey(github.target);
      const probe = probeResult.snapshots.get(targetKey);

      if (!probe) {
        const errorMessage = probeResult.missingKeys.has(targetKey)
          ? `${github.target.kind === "pr" ? "PR" : "Issue"} #${github.target.number} not found`
          : (probeResult.error ?? "Could not fetch GitHub target");
        await this.ctx.safeSetMetadata(workspaceId, {
          [SNOOZE_META_KEY]: {
            ...snooze,
            github: {
              ...github,
              status: "error",
              lastError: errorMessage,
            },
          } satisfies WorkspaceSnooze,
        });
        continue;
      }

      // Seed exact Stage-1 counts into probeMemory so the next poll does zero phantom Stage-2 fetches.
      this.probeMemory.set(workspaceId, toProbeMemoryState(probe));

      if (canBuildBaselineFromProbe(probe, snooze.snoozedAt)) {
        await writeBaseline(entry, probe, null);
      } else {
        const options: TargetDetailFetchOptions = {
          includeChecks: github.triggers.checks || matchesManualPr,
          includeComments: github.triggers.comments,
          includeReviews: github.target.kind === "pr" && github.triggers.reviews,
          includeReviewThreads: github.target.kind === "pr" && github.triggers.comments,
          includeCommits: false,
        };
        const detailKey = `baseline:${targetKey}`;
        const prefetched =
          prefetchedDetails?.get(detailKey) ?? prefetchedDetails?.get(targetKey) ?? null;
        if (prefetched) {
          await writeBaseline(entry, probe, prefetched);
        } else {
          needsDetail.push({ entry, probe, detailKey, options });
        }
      }
    }

    if (needsDetail.length === 0 || this.ctx.isDisposed()) return;

    const batchItemsByKey = new Map<string, DetailTargetBatchItem>();
    for (const item of needsDetail) {
      mergeDetailBatchItem(batchItemsByKey, item.detailKey, item.entry.github.target, item.options);
    }

    const detailBatch = await fetchTargetsDetailBatch(
      host,
      Array.from(batchItemsByKey.values()),
      this.ctx.authStore,
      this.ctx.getSettings(),
    );
    this.applyRateLimit(host, detailBatch);

    await runBounded(needsDetail, STARTUP_CONCURRENCY, async (item) => {
      if (this.ctx.isDisposed()) return;
      await writeBaseline(item.entry, item.probe, detailBatch.snapshots.get(item.detailKey) ?? null);
    });
  }

  private async pollGitHubTargets(): Promise<void> {
    if (this.ctx.isDisposed() || this.pollInFlight) return;
    this.pollInFlight = true;
    const claimedBaselineIds: string[] = [];
    try {
      const activeSnoozes = this.listActiveGitHubSnoozes();
      const pollableManualPrs = this.listPollableManualPrWorkspaces().filter(
        (entry) => !this.ctx.isLocallySettled(entry.workspace.id),
      );
      if (activeSnoozes.length === 0 && pollableManualPrs.length === 0) return;

      const byHost = new Map<
        string,
        {
          readonly pendingBaselines: PendingBaselineEntry[];
          readonly snoozes: ActiveGitHubSnoozeEntry[];
          readonly manualPrs: Array<(typeof pollableManualPrs)[number]>;
          readonly probeItems: Map<string, MutableProbeItem>;
        }
      >();
      const getHostBucket = (host: string) => {
        const normalized = host.toLowerCase();
        let bucket = byHost.get(normalized);
        if (!bucket) {
          bucket = { pendingBaselines: [], snoozes: [], manualPrs: [], probeItems: new Map() };
          byHost.set(normalized, bucket);
        }
        return bucket;
      };

      const pendingBaselineSameManualPrIds = new Set<string>();
      for (const entry of activeSnoozes) {
        const target = entry.github.target;
        const triggers = entry.github.triggers;
        const isPr = target.kind === "pr";
        const key = gitHubTargetKey(target);

        if (!entry.github.baseline) {
          if (this.baselineInFlight.has(entry.workspace.id)) continue;
          const matchesManualPr = snoozeMatchesManualPr(entry.state, target);
          if (matchesManualPr) pendingBaselineSameManualPrIds.add(entry.workspace.id);
          const bucket = getHostBucket(target.host);
          bucket.pendingBaselines.push({
            workspaceId: entry.workspace.id,
            workspace: entry.workspace,
            snooze: entry.snooze,
            github: entry.github,
            matchesManualPr,
          });
          upsertProbeItem(bucket.probeItems, {
            key,
            target,
            includeChecks: (isPr && triggers.checks) || matchesManualPr,
            includeComments: triggers.comments,
            includeReviews: isPr && triggers.reviews,
            includeHeadSha: isPr && triggers.commits,
            includeReviewDecision: matchesManualPr,
          });
        } else {
          const bucket = getHostBucket(target.host);
          bucket.snoozes.push(entry);
          upsertProbeItem(bucket.probeItems, {
            key,
            target,
            includeChecks: isPr && triggers.checks,
            includeComments: triggers.comments,
            includeReviews: isPr && triggers.reviews,
            includeHeadSha: isPr && triggers.commits,
            includeReviewDecision: false,
          });
        }
      }

      for (const entry of pollableManualPrs) {
        if (pendingBaselineSameManualPrIds.has(entry.workspace.id)) continue;
        const bucket = getHostBucket(entry.target.host);
        bucket.manualPrs.push(entry);
        upsertProbeItem(bucket.probeItems, {
          key: gitHubTargetKey(entry.target),
          target: entry.target,
          includeChecks: true,
          includeComments: false,
          includeReviews: false,
          includeHeadSha: false,
          includeReviewDecision: true,
        });
      }

      if (byHost.size === 0) return;

      const nowMs = Date.now();
      let hadTransportError = false;
      await Promise.all(
        Array.from(byHost.entries(), async ([host, bucket]) => {
          if (this.ctx.isDisposed()) return;
          const allowedAt = this.hostNextAllowedAtMs.get(host) ?? 0;
          if (allowedAt > nowMs + 1_000) {
            return;
          }

          for (const baselineEntry of bucket.pendingBaselines) {
            this.baselineInFlight.add(baselineEntry.workspaceId);
            claimedBaselineIds.push(baselineEntry.workspaceId);
          }

          const probeResult = await probeTargetsBatch(
            host,
            Array.from(bucket.probeItems.values()),
            this.ctx.authStore,
            this.ctx.getSettings(),
          );
          this.applyRateLimit(host, probeResult);

          if (probeResult.error && probeResult.snapshots.size === 0) {
            hadTransportError = true;
            logError(`GitHub probe failed for ${host}`, probeResult.error);
            return;
          }

          const snoozeHandledManualPrIds = new Set<string>();
          const activeSnoozeTargetKeyByWs = new Map<string, string>();
          const stage2SnoozeTasks: Array<{
            readonly workspaceId: string;
            readonly targetKey: string;
            readonly target: GitHubTarget;
            readonly detailOptions: TargetDetailFetchOptions;
          }> = [];
          const stage2BaselineEntries: Array<{
            readonly entry: PendingBaselineEntry;
            readonly options: TargetDetailFetchOptions;
          }> = [];

          const stage1OnlyBaselines: PendingBaselineEntry[] = [];
          for (const baselineEntry of bucket.pendingBaselines) {
            const targetKey = gitHubTargetKey(baselineEntry.github.target);
            const probe = probeResult.snapshots.get(targetKey);
            if (!probe || canBuildBaselineFromProbe(probe, baselineEntry.snooze.snoozedAt)) {
              stage1OnlyBaselines.push(baselineEntry);
            } else {
              this.probeMemory.set(baselineEntry.workspaceId, toProbeMemoryState(probe));
              stage2BaselineEntries.push({
                entry: baselineEntry,
                options: {
                  includeChecks:
                    baselineEntry.github.triggers.checks || baselineEntry.matchesManualPr,
                  includeComments: baselineEntry.github.triggers.comments,
                  includeReviews:
                    baselineEntry.github.target.kind === "pr" &&
                    baselineEntry.github.triggers.reviews,
                  includeReviewThreads:
                    baselineEntry.github.target.kind === "pr" &&
                    baselineEntry.github.triggers.comments,
                  includeCommits: false,
                },
              });
            }
          }
          if (stage1OnlyBaselines.length > 0) {
            await this.finalizeBaselineBatchFromProbe(host, stage1OnlyBaselines, probeResult);
          }

          for (const entry of bucket.snoozes) {
            if (this.ctx.isDisposed()) return;
            const workspaceId = entry.workspace.id;
            const targetKey = gitHubTargetKey(entry.github.target);
            activeSnoozeTargetKeyByWs.set(workspaceId, targetKey);
            const probe = probeResult.snapshots.get(targetKey);
            if (!probe) {
              if (probeResult.missingKeys.has(targetKey) && entry.github.status !== "error") {
                await this.ctx.safeSetMetadata(workspaceId, {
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
            const deltaPlan = analyzeProbeDelta(
              probe,
              previous,
              entry.github.baseline!,
              entry.github.triggers,
            );
            this.probeMemory.set(workspaceId, toProbeMemoryState(probe));

            const latestWorkspace = this.ctx.workspaces.get(workspaceId) ?? entry.workspace;
            const latestState = readSidebarState(latestWorkspace.metadata);
            const matchesManualPr =
              latestState.githubTarget?.kind === "pr" &&
              gitHubTargetKey(latestState.githubTarget) === targetKey;

            const buildManualPrPatchIfNeeded = (nowIso: string) => {
              if (!matchesManualPr || !latestState.githubTarget) return undefined;
              const nextSummary = buildManualPrSummary(latestState.githubTarget, probe, nowIso);
              const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
              return !prSummariesEqual(currentMirrored, nextSummary)
                ? { [PR_META_KEY]: nextSummary }
                : undefined;
            };

            const clearTransientErrorIfNeeded = async () => {
              if (entry.github.status === "error") {
                await this.ctx.safeSetMetadata(workspaceId, {
                  [SNOOZE_META_KEY]: {
                    ...entry.snooze,
                    github: { ...entry.github, status: "watching", lastError: null },
                  } satisfies WorkspaceSnooze,
                });
              }
            };

            const nowIso = new Date().toISOString();
            const stateTransition = evaluateTargetStateTransition({
              github: entry.github,
              state: latestState,
              currentState: probe.state,
              updatedAt: probe.updatedAt,
              settings: this.ctx.getSettings(),
              nowIso,
            });
            if (stateTransition) {
              if (matchesManualPr) snoozeHandledManualPrIds.add(workspaceId);
              const manualPrPatch = buildManualPrPatchIfNeeded(nowIso);
              if (stateTransition.kind === "wake") {
                await this.ctx.wakeWorkspace(
                  workspaceId,
                  latestState,
                  stateTransition.woke,
                  manualPrPatch,
                );
              } else if (stateTransition.kind === "auto_settle") {
                await this.ctx.settleWorkspace(
                  workspaceId,
                  latestState,
                  stateTransition.reason,
                  Boolean(latestWorkspace.pinnedAt),
                  manualPrPatch,
                );
              }
              continue;
            }

            if (deltaPlan.kind === "none") {
              await clearTransientErrorIfNeeded();
              continue;
            }

            if (deltaPlan.kind === "checks_only") {
              const checksOutcome = evaluateProbeChecksTransition({
                github: entry.github,
                probe,
                nowIso,
              });
              if (checksOutcome.kind === "wake") {
                if (matchesManualPr) snoozeHandledManualPrIds.add(workspaceId);
                await this.ctx.wakeWorkspace(
                  workspaceId,
                  latestState,
                  checksOutcome.woke,
                  buildManualPrPatchIfNeeded(nowIso),
                );
              } else {
                await clearTransientErrorIfNeeded();
              }
              continue;
            }

            if (matchesManualPr) snoozeHandledManualPrIds.add(workspaceId);
            stage2SnoozeTasks.push({
              workspaceId,
              targetKey,
              target: entry.github.target,
              detailOptions: {
                includeChecks: entry.github.triggers.checks || matchesManualPr,
                includeComments: deltaPlan.includeComments,
                includeReviews: deltaPlan.includeReviews,
                includeReviewThreads: deltaPlan.includeReviewThreads,
                includeCommits: deltaPlan.includeCommits,
              },
            });
          }

          if (stage2SnoozeTasks.length > 0 || stage2BaselineEntries.length > 0) {
            await this.runStage2BatchForHost(
              host,
              probeResult,
              stage2SnoozeTasks,
              stage2BaselineEntries,
            );
          }

          for (const entry of bucket.manualPrs) {
            if (this.ctx.isDisposed()) return;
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
        }),
      );

      this.consecutivePollErrors = hadTransportError ? this.consecutivePollErrors + 1 : 0;
    } catch (error) {
      this.consecutivePollErrors += 1;
      logError("Unexpected error in GitHub poll loop", error);
    } finally {
      for (const workspaceId of claimedBaselineIds) {
        this.baselineInFlight.delete(workspaceId);
      }
      this.pollInFlight = false;
      this.schedulePoll();
    }
  }

  private async runStage2BatchForHost(
    host: string,
    probeResult: {
      readonly snapshots: Map<string, TargetProbeSnapshot>;
      readonly missingKeys: Set<string>;
      readonly error: string | null;
    },
    stage2SnoozeTasks: ReadonlyArray<{
      readonly workspaceId: string;
      readonly targetKey: string;
      readonly target: GitHubTarget;
      readonly detailOptions: TargetDetailFetchOptions;
    }>,
    stage2BaselineEntries: ReadonlyArray<{
      readonly entry: PendingBaselineEntry;
      readonly options: TargetDetailFetchOptions;
    }>,
  ): Promise<void> {
    const detailItemsByKey = new Map<string, DetailTargetBatchItem>();
    let anyTaskNeedsActor = false;
    const emailCwdsNeeded = new Set<string>();

    for (const task of stage2SnoozeTasks) {
      mergeDetailBatchItem(detailItemsByKey, task.targetKey, task.target, task.detailOptions);
      const opts = task.detailOptions;
      if (
        opts.includeComments !== false ||
        opts.includeReviews !== false ||
        opts.includeReviewThreads !== false ||
        opts.includeCommits !== false
      ) {
        anyTaskNeedsActor = true;
      }
      if (task.target.kind === "pr" && opts.includeCommits !== false) {
        const ws = this.ctx.workspaces.get(task.workspaceId);
        const cwd = ws ? (ws.projectRootPath || ws.workspaceDirectory) : null;
        if (cwd) emailCwdsNeeded.add(cwd);
      }
    }
    for (const item of stage2BaselineEntries) {
      mergeDetailBatchItem(
        detailItemsByKey,
        gitHubTargetKey(item.entry.github.target),
        item.entry.github.target,
        item.options,
      );
    }

    const settings = this.ctx.getSettings();
    const cachedSelfLogin = this.ctx.authStore.getCachedSelfLogin(host);
    const includeViewerLogin = anyTaskNeedsActor && cachedSelfLogin === null;

    const [detailBatch, resolvedEmails] = await Promise.all([
      fetchTargetsDetailBatch(
        host,
        Array.from(detailItemsByKey.values()),
        this.ctx.authStore,
        settings,
        { includeViewerLogin },
      ),
      emailCwdsNeeded.size > 0
        ? Promise.all(
            Array.from(
              emailCwdsNeeded,
              async (cwd) => [cwd, await this.ctx.authStore.resolveGitEmail(cwd)] as const,
            ),
          ).then((pairs) => new Map(pairs))
        : Promise.resolve(new Map<string, string | null>()),
    ]);

    this.applyRateLimit(host, detailBatch);

    if (stage2BaselineEntries.length > 0 && !this.ctx.isDisposed()) {
      await this.finalizeBaselineBatchFromProbe(
        host,
        stage2BaselineEntries.map((item) => item.entry),
        probeResult,
        detailBatch.snapshots,
      );
    }

    const effectiveSelfLogin =
      detailBatch.viewerLogin ??
      cachedSelfLogin ??
      (anyTaskNeedsActor && !this.ctx.isDisposed()
        ? await this.ctx.authStore.resolveSelfLogin(host, settings)
        : null);

    await runBounded(stage2SnoozeTasks, STARTUP_CONCURRENCY, async (task) => {
      if (this.ctx.isDisposed()) return;
      const detail = detailBatch.snapshots.get(task.targetKey) ?? null;
      const errorMessage = detail
        ? null
        : detailBatch.missingKeys.has(task.targetKey)
          ? `${task.target.kind === "pr" ? "PR" : "Issue"} #${task.target.number} not found`
          : (detailBatch.error ?? "Failed to check GitHub");
      const ws = this.ctx.workspaces.get(task.workspaceId);
      const cwd = ws ? (ws.projectRootPath || ws.workspaceDirectory) : null;
      const selfEmail = cwd ? (resolvedEmails.get(cwd) ?? null) : null;
      await this.applyStage2SnoozeOutcome(
        task.workspaceId,
        false,
        detail,
        errorMessage,
        effectiveSelfLogin,
        selfEmail,
      );
    });
  }

  private async applyStage2SnoozeOutcome(
    workspaceId: string,
    clearRequest: boolean,
    detail: TargetDetailSnapshot | null,
    error: string | null,
    selfLogin: string | null,
    selfEmail: string | null,
  ): Promise<void> {
    if (this.ctx.isDisposed()) return;
    const workspace = this.ctx.workspaces.get(workspaceId);
    if (!workspace) return;
    const snooze = readWorkspaceSnooze(workspace.metadata);
    if (!snooze?.github) return;

    if (!detail) {
      await this.ctx.safeSetMetadata(workspaceId, {
        [SNOOZE_META_KEY]: {
          ...snooze,
          github: {
            ...snooze.github,
            status: "error",
            checkRequestedAt: clearRequest ? null : snooze.github.checkRequestedAt,
            lastError: error ?? "Failed to check GitHub",
          },
        } satisfies WorkspaceSnooze,
      });
      return;
    }

    const target = snooze.github.target;
    const selfEmails = selfEmail ? new Set([selfEmail]) : undefined;
    const nowIso = new Date().toISOString();

    const latestWorkspace = this.ctx.workspaces.get(workspaceId) ?? workspace;
    const latestState = readSidebarState(latestWorkspace.metadata);
    let manualPrPatch: Record<string, unknown> | undefined;
    if (snoozeMatchesManualPr(latestState, target) && latestState.githubTarget) {
      const nextSummary = buildManualPrSummary(latestState.githubTarget, detail, nowIso);
      const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
      if (!prSummariesEqual(currentMirrored, nextSummary)) {
        manualPrPatch = { [PR_META_KEY]: nextSummary };
      }
    }

    const outcome = evaluateGitHubActivity({
      snooze,
      github: snooze.github,
      state: latestState,
      detail,
      selfLogin,
      selfEmails,
      settings: this.ctx.getSettings(),
      nowIso,
    });

    if (outcome.kind === "wake") {
      await this.ctx.wakeWorkspace(workspaceId, latestState, outcome.woke, manualPrPatch);
      return;
    }

    if (outcome.kind === "auto_settle") {
      await this.ctx.settleWorkspace(
        workspaceId,
        latestState,
        outcome.reason,
        Boolean(latestWorkspace.pinnedAt),
        manualPrPatch,
      );
      return;
    }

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
      await this.ctx.safeSetMetadata(workspaceId, patch);
    }
  }
}
