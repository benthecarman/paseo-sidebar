import { parseGitHubUrl } from "../shared/github-url";
import {
  BABYSIT_META_KEY,
  createSingleTargetSnoozeView,
  getBabysitCursorForTarget,
  getGitHubSnoozeWatches,
  gitHubTargetIdentity,
  hasPendingGitHubBaselines,
  PR_META_KEY,
  prSummariesEqual,
  readSidebarState,
  readWorkspaceBabysit,
  readWorkspacePr,
  readWorkspaceSnooze,
  SNOOZE_META_KEY,
  withoutBabysitTargetCursor,
  withUpdatedBabysitTargetCursor,
  withUpdatedGitHubWatchBaselines,
  type GitHubBaseline,
  type GitHubSnooze,
  type GitHubTarget,
  type GitHubWatchedTarget,
  type WokeInfo,
  type WorkspaceBabysitState,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import { BABYSIT_PROMPT_GRACE_MS } from "../shared/snooze";
import type { SidebarHostValues } from "../shared/settings";
import { gitHubTargetKey, runBounded } from "./async-utils";
import {
  fetchTargetsDetailBatch,
  probeTargetsBatch,
  type DetailTargetBatchItem,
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
  type PaseoActiveAgentEntries,
  type PaseoWorkspace,
  type RateLimitTelemetry,
} from "./monitor-types";
import {
  evaluateBabysitUpdate,
  findPrimaryWorkspaceAgent,
  hasInitializingWorkspaceAgent,
  initBabysitStateFromProbe,
  isPrConflicting,
  planBabysitDetailFetch,
  resolveBabysitPrTargets,
} from "./pr-babysitter";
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
  includeMergeable?: boolean;
}

interface ActiveBabysitEntry {
  readonly workspace: PaseoWorkspace;
  readonly state: WorkspaceSidebarState;
  readonly target: GitHubTarget;
  readonly babysitState: WorkspaceBabysitState | null;
  readonly watchBaseline?: GitHubBaseline | null;
}

interface Stage2BabysitTask {
  readonly workspaceId: string;
  readonly targetKey: string;
  readonly target: GitHubTarget;
  readonly babysitState: WorkspaceBabysitState;
  readonly probe: TargetProbeSnapshot;
  readonly detailOptions: TargetDetailFetchOptions;
  readonly previousMemory?: ProbeMemoryState;
}

interface PendingBaselineEntry {
  readonly workspaceId: string;
  readonly workspace: PaseoWorkspace;
  readonly snooze: WorkspaceSnooze;
  readonly github: GitHubSnooze;
  readonly target: GitHubTarget;
  readonly matchesManualPr: boolean;
}

interface ActiveGitHubSnoozeEntry {
  readonly workspace: PaseoWorkspace;
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze;
  readonly github: GitHubSnooze;
  readonly watch: GitHubWatchedTarget;
  readonly isMultiTarget: boolean;
}

function probeMemoryKey(workspaceId: string, target: GitHubTarget): string {
  return `${workspaceId}:${gitHubTargetIdentity(target)}`;
}

interface TargetCloseContext {
  readonly sameHostProbeSnapshots?: ReadonlyMap<string, TargetProbeSnapshot>;
  readonly statesByIdentity?: ReadonlyMap<string, string>;
}

/**
 * Returns true when auto-settling on a merged/closed PR is allowed:
 * - Always true for single-target snoozes.
 * - For multi-target snoozes, only true when every other watched PR/issue is already
 *   merged or closed, and no sibling PR transitioned from OPEN into a state whose
 *   auto-settle setting is disabled (preventing target-order-dependent settles).
 */
function canAutoSettleOnTargetClose(
  github: GitHubSnooze,
  closingTarget: GitHubTarget,
  settings: Pick<SidebarHostValues, "settleOnPrMerged" | "settleOnPrClosed">,
  context?: TargetCloseContext,
): boolean {
  const watches = getGitHubSnoozeWatches(github);
  if (watches.length <= 1) return true;
  const closingId = gitHubTargetIdentity(closingTarget);
  const closingHost = closingTarget.host.toLowerCase();
  for (const watch of watches) {
    const watchId = gitHubTargetIdentity(watch.target);
    if (watchId === closingId) continue;
    const sameHostState =
      watch.target.host.toLowerCase() === closingHost
        ? context?.sameHostProbeSnapshots?.get(gitHubTargetKey(watch.target))?.state
        : undefined;
    const latestState =
      context?.statesByIdentity?.get(watchId) ??
      sameHostState ??
      watch.baseline?.prState ??
      "OPEN";
    if (latestState === "OPEN") {
      return false;
    }
    if (watch.target.kind === "pr" && watch.baseline?.prState === "OPEN") {
      if (latestState === "CLOSED" && !settings.settleOnPrClosed) {
        return false;
      }
      if (latestState === "MERGED" && !settings.settleOnPrMerged) {
        return false;
      }
    }
  }
  return true;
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
    existing.includeMergeable = Boolean(existing.includeMergeable || item.includeMergeable);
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
        includeBodies: Boolean(existing.options.includeBodies || options.includeBodies),
        includeMergeable: Boolean(existing.options.includeMergeable || options.includeMergeable),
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

function seedBabysitCursorFromBaseline(
  target: GitHubTarget,
  baseline: GitHubBaseline,
): WorkspaceBabysitState {
  return {
    targetKey: gitHubTargetIdentity(target),
    lastReviewAt: baseline.lastReviewAt,
    lastCommentAt: baseline.lastCommentAt,
    deliveredIds: [],
    lastRebaseNotifiedHeadSha: null,
  };
}

/**
 * Returns the narrowed Stage-2 detail options needed to build an exact baseline
 * when `probe.updatedAt > snooze.snoozedAt`, or `null` when every enabled
 * activity connection is empty and `buildBaselineFromProbe` is already exact.
 */
function planBaselineDetailOptions(
  probe: TargetProbeSnapshot,
  github: GitHubSnooze,
  matchesManualPr: boolean,
): TargetDetailFetchOptions | null {
  const isPr = probe.target.kind === "pr";
  const includeComments = github.triggers.comments && probe.commentsCount > 0;
  const includeReviews = isPr && github.triggers.reviews && probe.reviewsCount > 0;
  const includeReviewThreads = isPr && github.triggers.comments && probe.reviewThreadsCount > 0;
  if (!includeComments && !includeReviews && !includeReviewThreads) {
    return null;
  }
  return {
    includeChecks: (isPr && github.triggers.checks) || matchesManualPr,
    includeComments,
    includeReviews,
    includeReviewThreads,
    includeCommits: false,
  };
}

interface PendingBabysitDispatch {
  readonly agentId: string;
  readonly text: string;
  readonly enqueuedAtMs: number;
}

const MAX_PENDING_BABYSIT_DISPATCHES = 10;
const PENDING_BABYSIT_DISPATCH_TTL_MS = 2 * 60 * 60_000;
const VERIFIED_BABYSIT_DISPATCH_TTL_MS = 10_000;
const LOCAL_BABYSIT_OVERLAY_TTL_MS = 30_000;
const MAX_BABYSIT_DELIVERY_RETRIES = 2;

/**
 * Owns all GitHub snooze polling, Stage-1/Stage-2 batching, baseline capture,
 * manual PR polling/runtime-deduplication, and per-host rate-limit backoff.
 */
export class GitHubPoller {
  private readonly probeMemory = new Map<string, ProbeMemoryState>();
  private readonly babysitProbeMemory = new Map<string, ProbeMemoryState>();
  private readonly babysitDeliveryFailures = new Map<string, number>();
  private readonly babysitConflictFallbackHeadShas = new Map<string, string>();
  private readonly lastCheckRequestHandled = new Map<string, string>();
  private readonly manualPrRefreshSeq = new Map<string, number>();
  private readonly baselineInFlight = new Set<string>();
  private readonly babysitInitInFlight = new Set<string>();
  private readonly babysitDeliverInFlight = new Set<string>();
  private readonly babysitDeliverChains = new Map<string, Promise<unknown>>();
  private readonly babysitSendGraceUntilMs = new Map<string, number>();
  private readonly pendingBabysitDispatches = new Map<string, PendingBabysitDispatch[]>();
  private readonly lastVerifiedBabysitDispatch = new Map<
    string,
    { readonly agentId: string; readonly text: string; readonly verifiedAtMs: number }
  >();
  private readonly localBabysitOverlay = new Map<
    string,
    { readonly value: WorkspaceBabysitState | null; readonly atMs: number }
  >();
  private readonly localSnoozeOverlay = new Map<
    string,
    {
      readonly value: WorkspaceSnooze | null;
      readonly snoozedAt: string | null;
      readonly clearedCheckRequestedAt?: string | null;
      readonly atMs: number;
    }
  >();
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
    this.clearProbeMemoryForWorkspace(workspaceId);
    this.clearBabysitTracking(workspaceId);
    this.localSnoozeOverlay.delete(workspaceId);
    this.lastCheckRequestHandled.delete(workspaceId);
    this.manualPrRefreshSeq.delete(workspaceId);
  }

  clearSnoozeTracking(workspaceId: string): void {
    this.clearProbeMemoryForWorkspace(workspaceId);
    this.clearBabysitTracking(workspaceId);
    const existingWs = this.ctx.workspaces.get(workspaceId);
    const existingSnooze = existingWs ? readWorkspaceSnooze(existingWs.metadata) : null;
    if (existingSnooze?.github) {
      // Keep a short-lived null tombstone until the daemon broadcast clears
      // `existingSnooze` so concurrent/subsequent reads cannot resurrect it.
      this.localSnoozeOverlay.set(workspaceId, {
        value: null,
        snoozedAt: existingSnooze.snoozedAt,
        atMs: Date.now(),
      });
    } else {
      this.localSnoozeOverlay.delete(workspaceId);
    }
    this.lastCheckRequestHandled.delete(workspaceId);
  }

  clearBabysitTracking(workspaceId: string): void {
    this.clearBabysitProbeMemoryForWorkspace(workspaceId);
    this.clearBabysitDeliveryFailuresForWorkspace(workspaceId);
    this.clearBabysitConflictFallbacksForWorkspace(workspaceId);
    this.babysitSendGraceUntilMs.delete(workspaceId);
    this.pendingBabysitDispatches.delete(workspaceId);
    this.lastVerifiedBabysitDispatch.delete(workspaceId);
    this.localBabysitOverlay.delete(workspaceId);
  }

  private clearBabysitProbeMemoryForWorkspace(workspaceId: string): void {
    this.babysitProbeMemory.delete(workspaceId);
    const prefix = `${workspaceId}:`;
    for (const key of this.babysitProbeMemory.keys()) {
      if (key.startsWith(prefix)) {
        this.babysitProbeMemory.delete(key);
      }
    }
  }

  private clearBabysitDeliveryFailuresForWorkspace(workspaceId: string): void {
    const prefix = `${workspaceId}:`;
    for (const key of this.babysitDeliveryFailures.keys()) {
      if (key.startsWith(prefix)) {
        this.babysitDeliveryFailures.delete(key);
      }
    }
  }

  private clearBabysitConflictFallbacksForWorkspace(workspaceId: string): void {
    const prefix = `${workspaceId}:`;
    for (const key of this.babysitConflictFallbackHeadShas.keys()) {
      if (key.startsWith(prefix)) {
        this.babysitConflictFallbackHeadShas.delete(key);
      }
    }
  }

  private recordBabysitDeliveryFailure(workspaceId: string, targetId: string): number {
    const key = `${workspaceId}:${targetId}`;
    const next = (this.babysitDeliveryFailures.get(key) ?? 0) + 1;
    this.babysitDeliveryFailures.set(key, next);
    return next;
  }

  private clearBabysitDeliveryFailure(workspaceId: string, targetId: string): void {
    this.babysitDeliveryFailures.delete(`${workspaceId}:${targetId}`);
  }

  private retryOrFallbackBabysit(
    workspaceId: string,
    targetId: string,
    reason: string,
    suppressLog = false,
  ): "retry" | "fallback" {
    const failures = this.recordBabysitDeliveryFailure(workspaceId, targetId);
    if (failures >= MAX_BABYSIT_DELIVERY_RETRIES) {
      this.clearBabysitDeliveryFailure(workspaceId, targetId);
      if (!suppressLog) {
        logError(
          `PR babysit fallback for workspace ${workspaceId} (${targetId})`,
          `${reason} after ${failures} attempts; falling back to normal GitHub snooze wakeup`,
        );
      }
      return "fallback";
    }
    return "retry";
  }

  private recordLocalSnoozeOverlay(
    workspaceId: string,
    snooze: WorkspaceSnooze,
    nowMs = Date.now(),
  ): void {
    const prevOverlay = this.localSnoozeOverlay.get(workspaceId);
    const latestWs = this.ctx.workspaces.get(workspaceId);
    const stored = latestWs ? readWorkspaceSnooze(latestWs.metadata) : null;
    const prevCheckRequestedAt =
      prevOverlay?.value?.github?.checkRequestedAt ?? stored?.github?.checkRequestedAt ?? null;
    const clearedCheckRequestedAt =
      snooze.github?.checkRequestedAt === null
        ? (prevCheckRequestedAt ?? prevOverlay?.clearedCheckRequestedAt ?? null)
        : null;
    this.localSnoozeOverlay.set(workspaceId, {
      value: snooze,
      snoozedAt: snooze.snoozedAt,
      clearedCheckRequestedAt,
      atMs: nowMs,
    });
  }

  private async writeSnoozeMetadata(
    workspaceId: string,
    snooze: WorkspaceSnooze,
    extraPatch?: Record<string, unknown>,
  ): Promise<boolean> {
    const ok = await this.ctx.safeSetMetadata(workspaceId, {
      ...(extraPatch ?? {}),
      [SNOOZE_META_KEY]: snooze,
    });
    if (ok) {
      this.recordLocalSnoozeOverlay(workspaceId, snooze);
    }
    return ok;
  }

  isWithinBabysitSendGrace(workspaceId: string, nowMs = Date.now()): boolean {
    if (this.babysitDeliverInFlight.has(workspaceId)) return true;
    const until = this.babysitSendGraceUntilMs.get(workspaceId);
    if (until === undefined) return false;
    if (until <= nowMs) {
      this.babysitSendGraceUntilMs.delete(workspaceId);
      return false;
    }
    return true;
  }

  private getLivePendingBabysitDispatches(
    workspaceId: string,
    nowMs = Date.now(),
  ): PendingBabysitDispatch[] {
    const entries = this.pendingBabysitDispatches.get(workspaceId);
    if (!entries || entries.length === 0) return [];
    const live = entries.filter((item) => nowMs - item.enqueuedAtMs <= PENDING_BABYSIT_DISPATCH_TTL_MS);
    if (live.length === 0) {
      this.pendingBabysitDispatches.delete(workspaceId);
    } else if (live.length !== entries.length) {
      this.pendingBabysitDispatches.set(workspaceId, live);
    }
    return live;
  }

  private getLiveVerifiedBabysitDispatch(
    workspaceId: string,
    nowMs = Date.now(),
  ): { readonly agentId: string; readonly text: string; readonly verifiedAtMs: number } | null {
    const entry = this.lastVerifiedBabysitDispatch.get(workspaceId);
    if (!entry) return null;
    if (nowMs - entry.verifiedAtMs > VERIFIED_BABYSIT_DISPATCH_TTL_MS) {
      this.lastVerifiedBabysitDispatch.delete(workspaceId);
      return null;
    }
    return entry;
  }

  hasPendingBabysitDispatch(workspaceId: string, nowMs = Date.now()): boolean {
    return (
      this.getLivePendingBabysitDispatches(workspaceId, nowMs).length > 0 ||
      this.getLiveVerifiedBabysitDispatch(workspaceId, nowMs) !== null
    );
  }

  private recordPendingBabysitDispatch(workspaceId: string, agentId: string, text: string): void {
    const nowMs = Date.now();
    const live = this.getLivePendingBabysitDispatches(workspaceId, nowMs);
    live.push({ agentId, text, enqueuedAtMs: nowMs });
    if (live.length > MAX_PENDING_BABYSIT_DISPATCHES) {
      live.splice(0, live.length - MAX_PENDING_BABYSIT_DISPATCHES);
    }
    this.pendingBabysitDispatches.set(workspaceId, live);
  }

  consumeOldestPendingBabysitDispatch(workspaceId: string): void {
    const live = this.getLivePendingBabysitDispatches(workspaceId);
    if (live.length <= 1) {
      this.pendingBabysitDispatches.delete(workspaceId);
    } else {
      live.shift();
      this.pendingBabysitDispatches.set(workspaceId, live);
    }
  }

  /**
   * Checks whether a delayed `lastUserMessageAt` jump (e.g. a queued babysit
   * prompt starting after an earlier turn finished, or a closed agent taking
   * longer than the immediate grace window to resume) corresponds to a pending
   * (or just-verified sibling) babysit prompt rather than a human reply.
   */
  async verifyAndConsumeBabysitDispatch(
    workspaceId: string,
    lastUserMessageAt: string,
  ): Promise<boolean> {
    const pending = this.getLivePendingBabysitDispatches(workspaceId);
    const recentlyVerified = this.getLiveVerifiedBabysitDispatch(workspaceId);
    if (pending.length === 0 && !recentlyVerified) return false;

    const agentIds = Array.from(
      new Set([
        ...pending.map((item) => item.agentId),
        ...(recentlyVerified ? [recentlyVerified.agentId] : []),
      ]),
    );
    for (const agentId of agentIds) {
      const ref = this.ctx.paseo.agents.ref(agentId);
      if (typeof ref.timeline?.refetch !== "function") continue;
      try {
        const timeline = await ref.timeline.refetch({ direction: "tail", limit: 50 });
        const raw = timeline as {
          entries?: ReadonlyArray<{ item?: unknown }>;
          items?: ReadonlyArray<unknown>;
        };
        const items = raw.entries ? raw.entries.map((entry) => entry.item) : (raw.items ?? []);
        let latestUserText: string | null = null;
        for (let i = items.length - 1; i >= 0; i -= 1) {
          const item = items[i] as { type?: unknown; text?: unknown } | null | undefined;
          if (item?.type === "user_message" && typeof item.text === "string") {
            latestUserText = item.text;
            break;
          }
        }
        if (latestUserText !== null) {
          const normalizedLatest = latestUserText.trim();
          const latestPending = this.getLivePendingBabysitDispatches(workspaceId);
          const matchIdx = latestPending.findIndex(
            (entry) => entry.agentId === agentId && entry.text.trim() === normalizedLatest,
          );
          const matchedRecentlyVerified =
            matchIdx === -1 &&
            recentlyVerified !== null &&
            recentlyVerified.agentId === agentId &&
            recentlyVerified.text.trim() === normalizedLatest;
          if (matchIdx !== -1 || matchedRecentlyVerified) {
            if (matchIdx !== -1) {
              const remaining = latestPending.slice(matchIdx + 1);
              if (remaining.length === 0) {
                this.pendingBabysitDispatches.delete(workspaceId);
              } else {
                this.pendingBabysitDispatches.set(workspaceId, remaining);
              }
              // Retain the matched babysit text briefly for one follow-up check
              // in case a sibling queued prompt arrived mid-fetch or right after.
              this.lastVerifiedBabysitDispatch.set(workspaceId, {
                agentId,
                text: normalizedLatest,
                verifiedAtMs: Date.now(),
              });
            } else {
              // Consume once rather than refreshing the window so later messages
              // to another agent in the same workspace still unsnooze immediately.
              this.lastVerifiedBabysitDispatch.delete(workspaceId);
            }
            await this.runSerializedBabysitDelivery(workspaceId, async () => {
              const latestSnooze = this.readLatestSnoozeForBabysit(workspaceId, null);
              if (!latestSnooze) return;
              const prevMs = latestSnooze.lastBabysitPromptAt
                ? Date.parse(latestSnooze.lastBabysitPromptAt)
                : 0;
              // Stamp only the triggering message timestamp so a concurrent human
              // message that arrived while timeline refetch was in flight is not
              // swallowed as part of this babysit dispatch.
              const nextMs = Date.parse(lastUserMessageAt);
              if (Number.isFinite(nextMs) && (!Number.isFinite(prevMs) || nextMs > prevMs)) {
                await this.writeSnoozeMetadata(workspaceId, {
                  ...latestSnooze,
                  lastBabysitPromptAt: lastUserMessageAt,
                });
              }
            });
            return true;
          }
        }
      } catch (error) {
        logError(`Failed to verify pending babysit prompt for workspace ${workspaceId}`, error);
      }
    }

    this.pendingBabysitDispatches.delete(workspaceId);
    this.lastVerifiedBabysitDispatch.delete(workspaceId);
    return false;
  }

  private clearProbeMemoryForWorkspace(workspaceId: string): void {
    this.probeMemory.delete(workspaceId);
    const prefix = `${workspaceId}:`;
    for (const key of this.probeMemory.keys()) {
      if (key.startsWith(prefix)) {
        this.probeMemory.delete(key);
      }
    }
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
    previous?: WorkspacePrSummary | null,
  ): WorkspacePrSummary {
    const state = runtimePr.isMerged ? "MERGED" : runtimePr.state.toUpperCase();
    const isMerged = state === "MERGED";
    // `refreshedAt` moves on every runtime refresh (and every daemon restart).
    // Keep the first observed time so an unchanged merged/closed PR isn't rewritten.
    const keepStateChangedAt =
      previous?.stateChangedAt &&
      previous.number === target.number &&
      previous.url === target.url &&
      previous.state === state &&
      previous.isMerged === isMerged;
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
      stateChangedAt:
        isMerged || state === "CLOSED"
          ? keepStateChangedAt
            ? previous.stateChangedAt
            : refreshedAt
          : null,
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
    if (!github || !runtimePr) return false;
    const watches = getGitHubSnoozeWatches(github);
    const isMultiTarget = watches.length > 1;
    const matchingWatch = watches.find(
      (watch) =>
        watch.baseline !== null &&
        watch.target.kind === "pr" &&
        this.runtimePrMatchesTarget(runtimePr, watch.target),
    );
    if (!matchingWatch) {
      return false;
    }

    const singleGithub = createSingleTargetSnoozeView(github, matchingWatch);
    const runtimeState = runtimePr.isMerged ? "MERGED" : runtimePr.state.toUpperCase();
    const nowIso = new Date().toISOString();
    const refreshedAt = workspace.githubRuntime?.refreshedAt ?? null;
    const manualPrPatch = snoozeMatchesManualPr(state, matchingWatch.target) && state.githubTarget
      ? (() => {
          const existingPr = readWorkspacePr(workspace.metadata);
          const nextSummary = this.buildManualPrSummaryFromRuntime(
            state.githubTarget,
            runtimePr,
            refreshedAt,
            existingPr,
          );
          return !prSummariesEqual(existingPr, nextSummary)
            ? { [PR_META_KEY]: nextSummary }
            : undefined;
        })()
      : undefined;

    if (runtimeState === "MERGED" || runtimeState === "CLOSED") {
      const settings = this.ctx.getSettings();
      const transition = evaluateTargetStateTransition({
        github: singleGithub,
        state,
        currentState: runtimeState,
        updatedAt: refreshedAt ?? nowIso,
        settings,
        nowIso,
        isMultiTarget,
        allowAutoSettle: canAutoSettleOnTargetClose(github, matchingWatch.target, settings),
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
        if (runtimeChecks !== null && runtimeChecks !== matchingWatch.baseline!.checksState) {
          const checksOutcome = evaluateProbeChecksTransition({
            github: singleGithub,
            probe: {
              target: matchingWatch.target,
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
            isMultiTarget,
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
   * Coalesces pending snooze baseline captures, manual PR refreshes, and
   * uninitialized PR babysit probes into a single Stage-1 GraphQL probe per
   * host (and at most one batched Stage-2 call per host if any newly snoozed
   * target has activity after `snoozedAt`).
   */
  async syncBaselinesAndManualPrsBatch(
    baselineWorkspaceIds: ReadonlyArray<string>,
    manualPrWorkspaces: ReadonlyArray<PaseoWorkspace>,
    options?: {
      readonly evaluateAutoSettle?: boolean;
      readonly ensurePlaceholderOnMiss?: boolean;
      readonly resolvedOut?: Map<string, WorkspacePrSummary>;
      readonly babysitInitWorkspaceIds?: ReadonlyArray<string>;
      readonly babysitOnlyTargetIds?: ReadonlySet<string>;
    },
  ): Promise<void> {
    const babysitInitWorkspaceIds = options?.babysitInitWorkspaceIds ?? [];
    if (
      this.ctx.isDisposed() ||
      (baselineWorkspaceIds.length === 0 &&
        manualPrWorkspaces.length === 0 &&
        babysitInitWorkspaceIds.length === 0)
    ) {
      return;
    }

    type ManualPrEntry = {
      readonly workspaceId: string;
      readonly target: GitHubTarget;
      readonly seq: number;
    };

    const settings = this.ctx.getSettings();
    const claimedBaselineIds: string[] = [];
    const claimedBabysitKeys: string[] = [];
    const byHost = new Map<
      string,
      {
        readonly baselines: PendingBaselineEntry[];
        readonly manualPrs: ManualPrEntry[];
        readonly babysits: ActiveBabysitEntry[];
        readonly probeItems: Map<string, MutableProbeItem>;
      }
    >();

    const getBucket = (host: string) => {
      const normalized = host.toLowerCase();
      let bucket = byHost.get(normalized);
      if (!bucket) {
        bucket = { baselines: [], manualPrs: [], babysits: [], probeItems: new Map() };
        byHost.set(normalized, bucket);
      }
      return bucket;
    };

    for (const workspaceId of baselineWorkspaceIds) {
      if (this.baselineInFlight.has(workspaceId)) continue;
      const workspace = this.ctx.workspaces.get(workspaceId);
      if (!workspace || workspace.background || workspace.archivingAt != null) continue;
      const snooze = this.readLatestSnoozeForBabysit(workspaceId, null);
      if (!snooze?.github || !hasPendingGitHubBaselines(snooze.github)) continue;

      this.baselineInFlight.add(workspaceId);
      claimedBaselineIds.push(workspaceId);

      const state = readSidebarState(workspace.metadata);
      const currentPr = readWorkspacePr(workspace.metadata);
      const babysitTargetIds = new Set(
        resolveBabysitPrTargets(workspace, state, snooze, currentPr, settings).map(
          gitHubTargetIdentity,
        ),
      );
      const triggers = snooze.github.triggers;
      for (const watch of getGitHubSnoozeWatches(snooze.github)) {
        if (watch.baseline !== null) continue;
        const target = watch.target;
        const targetId = gitHubTargetIdentity(target);
        const matchesManualPr = snoozeMatchesManualPr(state, target);
        const matchesBabysit = babysitTargetIds.has(targetId);

        const bucket = getBucket(target.host);
        bucket.baselines.push({
          workspaceId,
          workspace,
          snooze,
          github: snooze.github,
          target,
          matchesManualPr,
        });

        upsertProbeItem(bucket.probeItems, {
          key: gitHubTargetKey(target),
          target,
          includeChecks: triggers.checks || matchesManualPr,
          includeComments: triggers.comments || matchesBabysit,
          includeReviews: target.kind === "pr" && (triggers.reviews || matchesBabysit),
          includeHeadSha:
            target.kind === "pr" && (triggers.commits || triggers.comments || matchesBabysit),
          includeReviewDecision: matchesManualPr,
          includeMergeable: matchesBabysit,
        });
      }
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

    const onlyTargetIds = options?.babysitOnlyTargetIds;
    for (const workspaceId of babysitInitWorkspaceIds) {
      if (this.baselineInFlight.has(workspaceId)) continue;
      const workspace = this.ctx.workspaces.get(workspaceId);
      if (!workspace || workspace.background || workspace.archivingAt != null) continue;
      if (this.ctx.isLocallySettled(workspaceId)) continue;
      const state = readSidebarState(workspace.metadata);
      const snooze = this.readLatestSnoozeForBabysit(workspaceId, null);
      const currentPr = readWorkspacePr(workspace.metadata);
      const targets = resolveBabysitPrTargets(workspace, state, snooze, currentPr, settings);
      if (targets.length === 0) continue;

      const rawBabysit = this.readLatestBabysitState(workspaceId);
      const baselineByTargetId = snooze?.github
        ? new Map(
            getGitHubSnoozeWatches(snooze.github).map((watch) => [
              gitHubTargetIdentity(watch.target),
              watch.baseline,
            ]),
          )
        : new Map<string, GitHubBaseline | null>();

      const targetsToProbe: Array<{
        readonly target: GitHubTarget;
        readonly wsTargetId: string;
        readonly babysitState: WorkspaceBabysitState | null;
        readonly watchBaseline: GitHubBaseline | null;
      }> = [];
      for (const target of targets) {
        const targetId = gitHubTargetIdentity(target);
        const wsTargetId = `${workspaceId}:${targetId}`;
        if (onlyTargetIds && !onlyTargetIds.has(targetId)) continue;
        if (this.babysitInitInFlight.has(wsTargetId)) {
          continue;
        }
        const babysitState = getBabysitCursorForTarget(rawBabysit, targetId);
        // Only probe already-initialized PRs when explicitly targeted (e.g. merge conflict).
        if (!onlyTargetIds && babysitState !== null) continue;
        targetsToProbe.push({
          target,
          wsTargetId,
          babysitState,
          watchBaseline: baselineByTargetId.get(targetId) ?? null,
        });
      }
      if (targetsToProbe.length === 0) continue;

      for (const item of targetsToProbe) {
        this.babysitInitInFlight.add(item.wsTargetId);
        claimedBabysitKeys.push(item.wsTargetId);
        const bucket = getBucket(item.target.host);
        bucket.babysits.push({
          workspace,
          state,
          target: item.target,
          babysitState: item.babysitState,
          watchBaseline: item.watchBaseline,
        });
        upsertProbeItem(bucket.probeItems, {
          key: gitHubTargetKey(item.target),
          target: item.target,
          includeChecks: false,
          includeComments: true,
          includeReviews: true,
          includeHeadSha: true,
          includeReviewDecision: false,
          includeMergeable: true,
        });
      }
    }

    if (byHost.size === 0) return;

    const getWorkspaceAgents = claimedBabysitKeys.length > 0 ? this.createBabysitAgentsLookup() : null;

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

          if (bucket.babysits.length > 0 && getWorkspaceAgents) {
            const nowIso = new Date().toISOString();
            for (const entry of bucket.babysits) {
              if (this.ctx.isDisposed()) return;
              const probe = probeResult.snapshots.get(gitHubTargetKey(entry.target));
              if (!probe) continue;
              await this.applyStage1BabysitOutcome(entry, probe, nowIso, getWorkspaceAgents);
            }
          }

          for (const entry of bucket.manualPrs) {
            if (this.ctx.isDisposed()) return;
            if (this.manualPrRefreshSeq.get(entry.workspaceId) !== entry.seq) continue;
            const snapshot = probeResult.snapshots.get(gitHubTargetKey(entry.target));
            if (!snapshot) {
              if (options?.ensurePlaceholderOnMiss) {
                await this.ensureManualPrPlaceholder(entry.workspaceId, entry.target);
              }
              continue;
            }
            await this.applyManualPrSnapshot(entry.workspaceId, entry.target, snapshot, {
              evaluateAutoSettle: options?.evaluateAutoSettle ?? true,
              resolvedOut: options?.resolvedOut,
            });
          }
        }),
      );
    } finally {
      for (const workspaceId of claimedBaselineIds) {
        this.baselineInFlight.delete(workspaceId);
      }
      for (const wsTargetId of claimedBabysitKeys) {
        this.babysitInitInFlight.delete(wsTargetId);
      }
    }
  }

  async checkSingleGitHubSnooze(workspaceId: string, clearRequest: boolean): Promise<void> {
    if (this.ctx.isDisposed()) return;
    const workspace = this.ctx.workspaces.get(workspaceId);
    if (!workspace) return;
    const snooze = this.readLatestSnoozeForBabysit(workspaceId, null);
    const state = readSidebarState(workspace.metadata);
    if (!snooze?.github) return;

    if (hasPendingGitHubBaselines(snooze.github)) {
      await this.captureBaselineForWorkspace(workspaceId);
      return;
    }

    const watches = getGitHubSnoozeWatches(snooze.github);
    const isMultiTarget = watches.length > 1;
    const settings = this.ctx.getSettings();
    const currentPr = readWorkspacePr(workspace.metadata);
    const babysitTargetIds = new Set(
      resolveBabysitPrTargets(workspace, state, snooze, currentPr, settings).map(
        gitHubTargetIdentity,
      ),
    );
    const readyWatches = watches.filter((watch) => watch.baseline !== null);
    if (readyWatches.length === 0) return;

    const byHost = new Map<
      string,
      {
        readonly detailItems: Map<string, DetailTargetBatchItem>;
        needActorCheck: boolean;
      }
    >();
    let needGitEmail = false;
    const watchMeta = readyWatches.map((watch) => {
      const target = watch.target;
      const key = gitHubTargetKey(target);
      const isMergedPr = target.kind === "pr" && watch.baseline?.prState === "MERGED";
      const matchesManualPr = snoozeMatchesManualPr(state, target);
      const matchesBabysit = babysitTargetIds.has(gitHubTargetIdentity(target));
      const detailOptions: TargetDetailFetchOptions = {
        includeChecks: (!isMergedPr && snooze.github!.triggers.checks) || matchesManualPr,
        includeComments: snooze.github!.triggers.comments || matchesBabysit,
        includeReviews: target.kind === "pr" && (snooze.github!.triggers.reviews || matchesBabysit),
        includeReviewThreads:
          target.kind === "pr" && (snooze.github!.triggers.comments || matchesBabysit),
        includeCommits: target.kind === "pr" && !isMergedPr && snooze.github!.triggers.commits,
        includeBodies: matchesBabysit,
        includeMergeable: matchesBabysit,
      };
      const host = target.host.toLowerCase();
      let bucket = byHost.get(host);
      if (!bucket) {
        bucket = { detailItems: new Map(), needActorCheck: false };
        byHost.set(host, bucket);
      }
      mergeDetailBatchItem(bucket.detailItems, key, target, detailOptions);
      if (
        matchesBabysit ||
        detailOptions.includeComments !== false ||
        detailOptions.includeReviews !== false ||
        detailOptions.includeReviewThreads !== false ||
        detailOptions.includeCommits !== false
      ) {
        bucket.needActorCheck = true;
      }
      if (detailOptions.includeCommits) {
        needGitEmail = true;
      }
      return { watch, target, host, key, matchesBabysit };
    });

    const emailCwd = needGitEmail
      ? (workspace.projectRootPath || workspace.workspaceDirectory)
      : null;

    const [hostBatches, selfEmail] = await Promise.all([
      Promise.all(
        Array.from(byHost.entries(), async ([host, bucket]) => {
          const cachedSelfLogin = this.ctx.authStore.getCachedSelfLogin(host);
          const includeViewerLogin = bucket.needActorCheck && cachedSelfLogin === null;
          const batch = await fetchTargetsDetailBatch(
            host,
            Array.from(bucket.detailItems.values()),
            this.ctx.authStore,
            settings,
            { includeViewerLogin },
          );
          this.applyRateLimit(host, batch);
          const selfLogin =
            batch.viewerLogin ??
            cachedSelfLogin ??
            (bucket.needActorCheck && !this.ctx.isDisposed()
              ? await this.ctx.authStore.resolveSelfLogin(host, settings)
              : null);
          return [host, { batch, selfLogin }] as const;
        }),
      ).then((pairs) => new Map(pairs)),
      emailCwd ? this.ctx.authStore.resolveGitEmail(emailCwd) : Promise.resolve(null),
    ]);

    if (this.ctx.isDisposed()) return;
    const statesByIdentity = new Map<string, string>();
    for (const item of watchMeta) {
      const detail = hostBatches.get(item.host)?.batch.snapshots.get(item.key);
      if (detail) {
        statesByIdentity.set(gitHubTargetIdentity(item.target), detail.state);
      }
    }

    const getWorkspaceAgents = this.createBabysitAgentsLookup();

    for (let idx = 0; idx < watchMeta.length; idx += 1) {
      if (this.ctx.isDisposed()) return;
      const item = watchMeta[idx]!;
      const hostResult = hostBatches.get(item.host);
      const detail = hostResult?.batch.snapshots.get(item.key) ?? null;
      const error = detail
        ? null
        : hostResult?.batch.missingKeys.has(item.key)
          ? `${item.target.kind === "pr" ? "PR" : "Issue"} #${item.target.number} not found`
          : (hostResult?.batch.error ?? "Failed to check GitHub");
      const selfLogin = hostResult?.selfLogin ?? null;
      const isLastTarget = idx === watchMeta.length - 1;
      let babysitClearedCheckRequest = false;

      if (item.matchesBabysit && detail && detail.state === "OPEN") {
        const fallbackCursor = item.watch.baseline
          ? seedBabysitCursorFromBaseline(item.target, item.watch.baseline)
          : initBabysitStateFromProbe(
              item.target,
              { updatedAt: snooze.snoozedAt },
              snooze.snoozedAt,
              null,
            );
        const syntheticProbe: TargetProbeSnapshot = {
          target: item.target,
          state: detail.state,
          isDraft: detail.isDraft,
          updatedAt: detail.updatedAt,
          headSha: detail.headSha,
          commentsCount: detail.comments.length,
          reviewsCount: detail.reviews.length,
          reviewThreadsCount: 0,
          checksState: detail.checksState,
          mergeable: detail.mergeable,
          mergeStateStatus: detail.mergeStateStatus,
          baseRefName: detail.baseRefName,
        };
        const delivery = await this.deliverBabysitEvaluation(
          workspaceId,
          item.target,
          {
            probe: syntheticProbe,
            detail,
            selfLogin,
            fallbackCursor,
          },
          getWorkspaceAgents,
          { updatedAt: detail.updatedAt, clearCheckRequest: clearRequest && isLastTarget },
        );
        if (delivery === "retry") {
          if (clearRequest && isLastTarget) {
            await this.runSerializedBabysitDelivery(workspaceId, async () => {
              const currentSnooze = this.readLatestSnoozeForBabysit(workspaceId, null);
              if (currentSnooze?.github) {
                await this.writeSnoozeMetadata(workspaceId, {
                  ...currentSnooze,
                  github: { ...currentSnooze.github, checkRequestedAt: null },
                });
              }
            });
          }
          continue;
        }
        if (delivery === "delivered" && clearRequest && isLastTarget) {
          babysitClearedCheckRequest = true;
        }
      }

      const settledOrWoke = await this.applyStage2SnoozeOutcome(
        workspaceId,
        clearRequest && isLastTarget && !babysitClearedCheckRequest,
        item.target,
        isMultiTarget,
        detail,
        error,
        selfLogin,
        selfEmail,
        { statesByIdentity },
      );
      if (settledOrWoke) return;
    }
  }

  private listActiveGitHubSnoozes(): ActiveGitHubSnoozeEntry[] {
    const result: ActiveGitHubSnoozeEntry[] = [];
    for (const workspace of this.ctx.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      const snooze = this.readLatestSnoozeForBabysit(workspace.id, null);
      if (
        !snooze ||
        (snooze.mode !== "github" && snooze.mode !== "github+time") ||
        !snooze.github
      ) {
        continue;
      }
      const state = readSidebarState(workspace.metadata);
      const watches = getGitHubSnoozeWatches(snooze.github);
      const isMultiTarget = watches.length > 1;
      for (const watch of watches) {
        result.push({
          workspace,
          state,
          snooze,
          github: snooze.github,
          watch,
          isMultiTarget,
        });
      }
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

  private listActiveBabysitWorkspacesFromSnoozes(
    activeSnoozes: ReadonlyArray<ActiveGitHubSnoozeEntry>,
  ): ActiveBabysitEntry[] {
    if (activeSnoozes.length === 0) return [];
    const settings = this.ctx.getSettings();
    const seenWorkspaceIds = new Set<string>();
    const result: ActiveBabysitEntry[] = [];
    for (const entry of activeSnoozes) {
      const workspace = entry.workspace;
      if (seenWorkspaceIds.has(workspace.id)) continue;
      seenWorkspaceIds.add(workspace.id);
      if (this.ctx.isLocallySettled(workspace.id)) continue;
      const currentPr = readWorkspacePr(workspace.metadata);
      const targets = resolveBabysitPrTargets(
        workspace,
        entry.state,
        entry.snooze,
        currentPr,
        settings,
      );
      if (targets.length === 0) continue;
      const rawBabysit = this.readLatestBabysitState(workspace.id);
      const baselineByTargetId = new Map(
        getGitHubSnoozeWatches(entry.github).map((watch) => [
          gitHubTargetIdentity(watch.target),
          watch.baseline,
        ]),
      );
      for (const target of targets) {
        const targetId = gitHubTargetIdentity(target);
        const babysitState = getBabysitCursorForTarget(rawBabysit, targetId);
        result.push({
          workspace,
          state: entry.state,
          target,
          babysitState,
          watchBaseline: baselineByTargetId.get(targetId) ?? null,
        });
      }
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
        for (const watch of getGitHubSnoozeWatches(snooze.github)) {
          hosts.add(watch.target.host.toLowerCase());
        }
      }
      const state = readSidebarState(workspace.metadata);
      const currentPr = readWorkspacePr(workspace.metadata);
      if (state.githubTarget && this.isManualPrPollable(state, currentPr, workspace)) {
        hosts.add(state.githubTarget.host.toLowerCase());
      }
    }
    return hosts;
  }

  /**
   * Immediately probes uninitialized (or specifically targeted) GitHub-snoozed
   * babysat PRs to capture their initial cursor or check for merge conflicts.
   */
  async syncBabysitWorkspaces(
    workspaceIds: ReadonlyArray<string>,
    options?: { readonly onlyTargetIds?: ReadonlySet<string> },
  ): Promise<void> {
    await this.syncBaselinesAndManualPrsBatch([], [], {
      babysitInitWorkspaceIds: workspaceIds,
      babysitOnlyTargetIds: options?.onlyTargetIds,
    });
  }

  private createBabysitAgentsLookup(): (
    workspace: PaseoWorkspace,
  ) => Promise<PaseoActiveAgentEntries | null> {
    const cache = new Map<string, Promise<PaseoActiveAgentEntries | null>>();
    return (workspace) => {
      let pending = cache.get(workspace.id);
      if (!pending) {
        pending = this.fetchAgentsForBabysitWorkspace(workspace);
        cache.set(workspace.id, pending);
      }
      return pending;
    };
  }

  private async fetchAgentsForBabysitWorkspace(
    workspace: PaseoWorkspace,
  ): Promise<PaseoActiveAgentEntries | null> {
    try {
      // Omit `scope: "active"` so persisted/closed (idle-evicted or post-restart)
      // agents and legacy workspace-less agents are always discoverable for resume.
      const byWorkspace = await this.ctx.paseo.agents.list({
        filter: {
          workspaceId: workspace.id,
          includeArchived: false,
          includeBackground: false,
        },
      });
      if (byWorkspace.entries.length > 0) {
        return byWorkspace.entries;
      }
      const cwd = workspace.workspaceDirectory ?? workspace.projectRootPath;
      if (cwd) {
        const byCwd = await this.ctx.paseo.agents.list({
          filter: {
            cwd,
            includeArchived: false,
            includeBackground: false,
          },
        });
        return byCwd.entries;
      }
      return byWorkspace.entries;
    } catch (error) {
      logError(`Failed to list agents for PR babysit (${workspace.id})`, error);
      return null;
    }
  }

  private buildUpdatedSnoozeAfterBabysit(
    snooze: WorkspaceSnooze,
    target: GitHubTarget,
    nextBabysitState: WorkspaceBabysitState,
    sentAtIso: string | null,
    options?: {
      readonly updatedAt?: string | null;
      readonly clearCheckRequest?: boolean;
    },
  ): WorkspaceSnooze {
    if (!snooze.github) {
      return sentAtIso ? { ...snooze, lastBabysitPromptAt: sentAtIso } : snooze;
    }
    const targetId = gitHubTargetIdentity(target);
    const matchingWatch = getGitHubSnoozeWatches(snooze.github).find(
      (watch) => gitHubTargetIdentity(watch.target) === targetId,
    );
    let nextGithub = snooze.github;
    if (matchingWatch?.baseline) {
      const prev = matchingWatch.baseline;
      const nextReviewAt =
        Date.parse(nextBabysitState.lastReviewAt) > Date.parse(prev.lastReviewAt)
          ? nextBabysitState.lastReviewAt
          : prev.lastReviewAt;
      const nextCommentAt =
        Date.parse(nextBabysitState.lastCommentAt) > Date.parse(prev.lastCommentAt)
          ? nextBabysitState.lastCommentAt
          : prev.lastCommentAt;
      const nextUpdatedAt =
        options?.updatedAt &&
        (!prev.updatedAt || Date.parse(options.updatedAt) > Date.parse(prev.updatedAt))
          ? options.updatedAt
          : prev.updatedAt;
      if (
        nextReviewAt !== prev.lastReviewAt ||
        nextCommentAt !== prev.lastCommentAt ||
        nextUpdatedAt !== prev.updatedAt
      ) {
        const updates = new Map<string, GitHubBaseline>([
          [
            targetId,
            {
              ...prev,
              lastReviewAt: nextReviewAt,
              lastCommentAt: nextCommentAt,
              updatedAt: nextUpdatedAt,
            },
          ],
        ]);
        nextGithub = withUpdatedGitHubWatchBaselines(snooze.github, updates);
      }
    }
    if (options?.clearCheckRequest) {
      nextGithub = {
        ...nextGithub,
        checkRequestedAt: null,
        status: nextGithub.status === "error" ? "watching" : nextGithub.status,
        lastError: nextGithub.status === "error" ? null : nextGithub.lastError,
      };
    }
    if (nextGithub === snooze.github && !sentAtIso) {
      return snooze;
    }
    return {
      ...snooze,
      ...(sentAtIso ? { lastBabysitPromptAt: sentAtIso } : {}),
      github: nextGithub,
    };
  }

  private runSerializedBabysitDelivery<T>(
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.babysitDeliverChains.get(workspaceId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    const tracked = next.finally(() => {
      if (this.babysitDeliverChains.get(workspaceId) === tracked) {
        this.babysitDeliverChains.delete(workspaceId);
      }
    });
    this.babysitDeliverChains.set(workspaceId, tracked);
    return next;
  }

  private readLatestBabysitState(workspaceId: string): WorkspaceBabysitState | null {
    const overlay = this.localBabysitOverlay.get(workspaceId);
    if (overlay && Date.now() - overlay.atMs <= LOCAL_BABYSIT_OVERLAY_TTL_MS) {
      return overlay.value;
    }
    this.localBabysitOverlay.delete(workspaceId);
    const latestWs = this.ctx.workspaces.get(workspaceId);
    return latestWs ? readWorkspaceBabysit(latestWs.metadata) : null;
  }

  private readLatestSnoozeForBabysit(
    workspaceId: string,
    fallback: WorkspaceSnooze | null,
  ): WorkspaceSnooze | null {
    const latestWs = this.ctx.workspaces.get(workspaceId);
    const stored = latestWs ? readWorkspaceSnooze(latestWs.metadata) : null;
    if (!stored && latestWs) {
      this.localSnoozeOverlay.delete(workspaceId);
      return null;
    }
    const overlay = this.localSnoozeOverlay.get(workspaceId);
    if (overlay && Date.now() - overlay.atMs <= LOCAL_BABYSIT_OVERLAY_TTL_MS) {
      if (overlay.value === null) {
        // Tombstone for a snooze cleared locally before broadcast caught up.
        if (stored && stored.snoozedAt === overlay.snoozedAt) {
          return null;
        }
        this.localSnoozeOverlay.delete(workspaceId);
        return stored ?? fallback;
      }
      // Discard the local overlay if the workspace was re-snoozed or received a
      // newer unhandled manual check request since we wrote it.
      const snoozeReplaced = Boolean(stored && stored.snoozedAt !== overlay.snoozedAt);
      const storedCheckRequestedAt = stored?.github?.checkRequestedAt ?? null;
      const overlayCheckRequestedAt = overlay.value.github?.checkRequestedAt ?? null;
      const handledCheckRequestedAt = this.lastCheckRequestHandled.get(workspaceId) ?? null;
      const newerCheckRequested = Boolean(
        storedCheckRequestedAt &&
          storedCheckRequestedAt !== overlayCheckRequestedAt &&
          storedCheckRequestedAt !== handledCheckRequestedAt &&
          storedCheckRequestedAt !== (overlay.clearedCheckRequestedAt ?? null) &&
          (!overlayCheckRequestedAt ||
            Date.parse(storedCheckRequestedAt) > Date.parse(overlayCheckRequestedAt)),
      );
      if (!snoozeReplaced && !newerCheckRequested) {
        return overlay.value;
      }
    }
    this.localSnoozeOverlay.delete(workspaceId);
    return stored ?? fallback;
  }

  private async persistBabysitTargetCursor(
    workspaceId: string,
    nextCursor: WorkspaceBabysitState,
    activeTargetIds: ReadonlyArray<string>,
    extraPatch?: Record<string, unknown>,
  ): Promise<void> {
    const existing = this.readLatestBabysitState(workspaceId);
    const merged = withUpdatedBabysitTargetCursor(existing, nextCursor, activeTargetIds);
    const ok = await this.ctx.safeSetMetadata(workspaceId, {
      ...(extraPatch ?? {}),
      [BABYSIT_META_KEY]: merged,
    });
    if (ok) {
      const nowMs = Date.now();
      this.localBabysitOverlay.set(workspaceId, { value: merged, atMs: nowMs });
      if (extraPatch && SNOOZE_META_KEY in extraPatch && extraPatch[SNOOZE_META_KEY]) {
        this.recordLocalSnoozeOverlay(
          workspaceId,
          extraPatch[SNOOZE_META_KEY] as WorkspaceSnooze,
          nowMs,
        );
      }
    }
  }

  private async removeBabysitTargetCursor(
    workspaceId: string,
    removedTarget: GitHubTarget,
  ): Promise<void> {
    await this.runSerializedBabysitDelivery(workspaceId, async () => {
      const latestWs = this.ctx.workspaces.get(workspaceId);
      if (!latestWs) return;
      const existing = this.readLatestBabysitState(workspaceId);
      if (!existing) return;
      const removedId = gitHubTargetIdentity(removedTarget);
      const remainingIds = resolveBabysitPrTargets(
        latestWs,
        readSidebarState(latestWs.metadata),
        this.readLatestSnoozeForBabysit(workspaceId, null),
        readWorkspacePr(latestWs.metadata),
        this.ctx.getSettings(),
      )
        .map(gitHubTargetIdentity)
        .filter((id) => id !== removedId);
      const nextValue = withoutBabysitTargetCursor(existing, removedId, remainingIds);
      const ok = await this.ctx.safeSetMetadata(workspaceId, { [BABYSIT_META_KEY]: nextValue });
      if (ok) {
        this.localBabysitOverlay.set(workspaceId, { value: nextValue, atMs: Date.now() });
      }
    });
  }

  private async deliverBabysitEvaluation(
    workspaceId: string,
    target: GitHubTarget,
    input: {
      readonly probe: TargetProbeSnapshot;
      readonly detail: TargetDetailSnapshot | null;
      readonly selfLogin: string | null;
      readonly fallbackCursor: WorkspaceBabysitState;
    },
    getWorkspaceAgents: (workspace: PaseoWorkspace) => Promise<PaseoActiveAgentEntries | null>,
    options?: {
      readonly updatedAt?: string | null;
      readonly clearCheckRequest?: boolean;
    },
  ): Promise<"noop" | "delivered" | "retry" | "fallback"> {
    return this.runSerializedBabysitDelivery(workspaceId, async () => {
      if (this.ctx.isDisposed()) return "retry";
      const latestWorkspace = this.ctx.workspaces.get(workspaceId);
      if (!latestWorkspace || latestWorkspace.background || latestWorkspace.archivingAt != null) {
        return "noop";
      }
      const latestState = readSidebarState(latestWorkspace.metadata);
      const latestSnooze = this.readLatestSnoozeForBabysit(workspaceId, null);
      const latestPr = readWorkspacePr(latestWorkspace.metadata);
      const settings = this.ctx.getSettings();
      const currentTargets = resolveBabysitPrTargets(
        latestWorkspace,
        latestState,
        latestSnooze,
        latestPr,
        settings,
      );
      const currentTargetIds = currentTargets.map(gitHubTargetIdentity);
      const targetId = gitHubTargetIdentity(target);
      if (!currentTargetIds.includes(targetId)) {
        this.clearBabysitDeliveryFailure(workspaceId, targetId);
        return "noop";
      }

      // Re-read the latest cursor and evaluate inside the serialized queue so
      // overlapping polls, manual checks, or conflict events never send duplicates.
      const existingStored = this.readLatestBabysitState(workspaceId);
      const existingCursor = getBabysitCursorForTarget(existingStored, targetId);
      const effectiveCursor = existingCursor ?? input.fallbackCursor;
      const evaluation = evaluateBabysitUpdate({
        target,
        babysitState: effectiveCursor,
        probe: input.probe,
        detail: input.detail,
        selfLogin: input.selfLogin,
        settings,
      });

      const conflictFallbackKey = `${workspaceId}:${targetId}`;
      const conflictOnly = !evaluation.hasReviewFeedback && evaluation.hasRebaseNeeded;
      const conflictHeadKey =
        (input.detail?.headSha ?? input.probe.headSha) ?? "unknown-head";

      if (!evaluation.message) {
        this.clearBabysitDeliveryFailure(workspaceId, targetId);
        if (!evaluation.hasRebaseNeeded) {
          this.babysitConflictFallbackHeadShas.delete(conflictFallbackKey);
        }
        const missingStoredCursor = !existingCursor;
        if (evaluation.stateChanged || missingStoredCursor) {
          let extraPatch: Record<string, unknown> | undefined;
          if (evaluation.stateChanged && latestSnooze) {
            // Advance snooze watch baselines past silently handled items (e.g.
            // resolved review-thread comments) without moving lastBabysitPromptAt.
            const advancedSnooze = this.buildUpdatedSnoozeAfterBabysit(
              latestSnooze,
              target,
              evaluation.nextState,
              null,
            );
            if (advancedSnooze !== latestSnooze) {
              extraPatch = { [SNOOZE_META_KEY]: advancedSnooze };
            }
          }
          await this.persistBabysitTargetCursor(
            workspaceId,
            evaluation.nextState,
            currentTargetIds,
            extraPatch,
          );
        }
        return "noop";
      }

      const conflictFallbackAlreadyLogged =
        conflictOnly &&
        this.babysitConflictFallbackHeadShas.get(conflictFallbackKey) === conflictHeadKey;

      this.babysitDeliverInFlight.add(workspaceId);
      try {
        const agents = await getWorkspaceAgents(latestWorkspace);
        if (this.ctx.isDisposed()) return "retry";
        if (!agents) {
          const outcome = this.retryOrFallbackBabysit(
            workspaceId,
            targetId,
            "failed agent lookups",
            conflictFallbackAlreadyLogged,
          );
          if (outcome === "fallback" && conflictOnly) {
            this.babysitConflictFallbackHeadShas.set(conflictFallbackKey, conflictHeadKey);
          }
          return outcome;
        }
        const primaryAgent = findPrimaryWorkspaceAgent(agents, latestWorkspace);
        if (!primaryAgent) {
          if (hasInitializingWorkspaceAgent(agents, latestWorkspace)) {
            const outcome = this.retryOrFallbackBabysit(
              workspaceId,
              targetId,
              "workspace agent stayed initializing",
              conflictFallbackAlreadyLogged,
            );
            if (outcome === "fallback" && conflictOnly) {
              this.babysitConflictFallbackHeadShas.set(conflictFallbackKey, conflictHeadKey);
            }
            return outcome;
          }
          this.clearBabysitDeliveryFailure(workspaceId, targetId);
          if (conflictOnly) {
            this.babysitConflictFallbackHeadShas.set(conflictFallbackKey, conflictHeadKey);
          }
          if (!conflictFallbackAlreadyLogged) {
            logError(
              `PR babysit fallback for workspace ${workspaceId} (${targetId})`,
              "no eligible agent found; falling back to normal GitHub snooze wakeup",
            );
          }
          return "fallback";
        }

        // Stamp grace window & lastBabysitPromptAt BEFORE sending so neither the
        // daemon nor clients auto-unsnooze the workspace when lastUserMessageAt moves.
        const preSendIso = new Date().toISOString();
        const activeTurnBehavior = settings.babysitActiveTurnBehavior;
        this.babysitSendGraceUntilMs.set(workspaceId, Date.now() + BABYSIT_PROMPT_GRACE_MS);
        if (latestSnooze) {
          await this.writeSnoozeMetadata(workspaceId, {
            ...latestSnooze,
            lastBabysitPromptAt: preSendIso,
          });
        }

        const prevPromptAt =
          this.ctx.workspaces.get(workspaceId)?.lastUserMessageAt ??
          latestWorkspace.lastUserMessageAt;
        await this.ctx.paseo.agents.ref(primaryAgent.id).send(evaluation.message, {
          activeTurnBehavior,
        });
        this.clearBabysitDeliveryFailure(workspaceId, targetId);
        this.babysitConflictFallbackHeadShas.delete(conflictFallbackKey);
        if (this.ctx.isDisposed()) return "delivered";

        const postSendIso = new Date().toISOString();
        this.babysitSendGraceUntilMs.set(workspaceId, Date.now() + BABYSIT_PROMPT_GRACE_MS);
        const postSendWs = this.ctx.workspaces.get(workspaceId) ?? latestWorkspace;
        if (postSendWs.lastUserMessageAt === prevPromptAt) {
          // Queued (or still resuming): lastUserMessageAt will advance later when
          // Paseo records the user_message on the timeline. Remember this dispatch
          // so WorkspaceMonitor keeps the snooze when that delayed turn starts.
          this.recordPendingBabysitDispatch(workspaceId, primaryAgent.id, evaluation.message);
        }
        const postSendSnooze = this.readLatestSnoozeForBabysit(workspaceId, latestSnooze);
        const effectiveSentIso =
          postSendWs.lastUserMessageAt &&
          Date.parse(postSendWs.lastUserMessageAt) > Date.parse(postSendIso)
            ? postSendWs.lastUserMessageAt
            : postSendIso;
        const extraPatch: Record<string, unknown> = {};
        if (postSendSnooze) {
          // Only advance watch.baseline.updatedAt when review/comment detail was
          // inspected and delivered; a conflict-only delivery must not mask
          // concurrent review activity on cold probe memory.
          extraPatch[SNOOZE_META_KEY] = this.buildUpdatedSnoozeAfterBabysit(
            postSendSnooze,
            target,
            evaluation.nextState,
            effectiveSentIso,
            {
              clearCheckRequest: options?.clearCheckRequest,
              ...(evaluation.hasReviewFeedback ? { updatedAt: options?.updatedAt } : {}),
            },
          );
        }
        await this.persistBabysitTargetCursor(
          workspaceId,
          evaluation.nextState,
          currentTargetIds,
          extraPatch,
        );
        return "delivered";
      } catch (error) {
        logError(`Failed to deliver PR babysit update for workspace ${workspaceId}`, error);
        const outcome = this.retryOrFallbackBabysit(
          workspaceId,
          targetId,
          "failed PR babysit deliveries",
          conflictFallbackAlreadyLogged,
        );
        if (outcome === "fallback" && conflictOnly) {
          this.babysitConflictFallbackHeadShas.set(conflictFallbackKey, conflictHeadKey);
        }
        return outcome;
      } finally {
        this.babysitDeliverInFlight.delete(workspaceId);
      }
    });
  }

  private async applyStage1BabysitOutcome(
    entry: ActiveBabysitEntry,
    probe: TargetProbeSnapshot,
    nowIso: string,
    getWorkspaceAgents: (workspace: PaseoWorkspace) => Promise<PaseoActiveAgentEntries | null>,
  ): Promise<void> {
    const workspaceId = entry.workspace.id;
    const memKey = probeMemoryKey(workspaceId, entry.target);

    if (probe.state !== "OPEN") {
      this.babysitProbeMemory.delete(memKey);
      if (entry.babysitState !== null) {
        await this.removeBabysitTargetCursor(workspaceId, entry.target);
      }
      return;
    }

    const latestWs = this.ctx.workspaces.get(workspaceId) ?? entry.workspace;
    const existingStored = this.readLatestBabysitState(workspaceId);
    const targetId = gitHubTargetIdentity(entry.target);
    const existingCursor = getBabysitCursorForTarget(existingStored, targetId);
    const snooze = this.readLatestSnoozeForBabysit(workspaceId, null);
    const floorIso = snooze?.snoozedAt ?? nowIso;
    const seededFromWatchBaseline =
      !existingCursor && entry.babysitState === null && entry.watchBaseline
        ? seedBabysitCursorFromBaseline(entry.target, entry.watchBaseline)
        : null;
    const baseState =
      existingCursor ??
      entry.babysitState ??
      seededFromWatchBaseline ??
      initBabysitStateFromProbe(entry.target, probe, floorIso, null);
    const isInitial = !existingCursor && entry.babysitState === null;
    // Only seed Stage-1 probe memory during initial cursor capture when the
    // cursor floor already covers `probe.updatedAt`; if seeded from an older
    // `watchBaseline` while newer activity exists, keep probe memory unset so
    // the next poll runs Stage-2 and delivers that feedback via babysit instead
    // of letting snooze wake on it.
    if (isInitial) {
      const cursorFloorMs = Math.min(
        Date.parse(baseState.lastReviewAt) || 0,
        Date.parse(baseState.lastCommentAt) || 0,
      );
      const probeUpdatedMs = probe.updatedAt ? Date.parse(probe.updatedAt) : 0;
      if (!Number.isFinite(probeUpdatedMs) || probeUpdatedMs <= cursorFloorMs) {
        this.babysitProbeMemory.set(memKey, toProbeMemoryState(probe));
      }
    }

    const delivery = await this.deliverBabysitEvaluation(
      workspaceId,
      entry.target,
      {
        probe,
        detail: null,
        selfLogin: null,
        fallbackCursor: baseState,
      },
      getWorkspaceAgents,
    );

    // If conflict delivery did not succeed on initial capture (e.g. no active
    // agent yet), still persist the initial baseline with
    // `lastRebaseNotifiedHeadSha: null` so reviews aren't missed and the
    // conflict notice can retry once an agent is available.
    if ((delivery === "retry" || delivery === "fallback") && isInitial) {
      await this.runSerializedBabysitDelivery(workspaceId, async () => {
        const storedAfter = this.readLatestBabysitState(workspaceId);
        if (!getBabysitCursorForTarget(storedAfter, baseState.targetKey)) {
          const activeTargetIds = resolveBabysitPrTargets(
            latestWs,
            readSidebarState(latestWs.metadata),
            this.readLatestSnoozeForBabysit(workspaceId, snooze),
            readWorkspacePr(latestWs.metadata),
            this.ctx.getSettings(),
          ).map(gitHubTargetIdentity);
          await this.persistBabysitTargetCursor(workspaceId, baseState, activeTargetIds);
        }
      });
    }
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

    const baselineUpdatesByWs = new Map<string, Map<string, GitHubBaseline>>();
    const babysitInitsByWs = new Map<
      string,
      Array<{
        readonly target: GitHubTarget;
        readonly probe: TargetProbeSnapshot;
        readonly cursor: WorkspaceBabysitState;
        readonly activeTargetIds: ReadonlyArray<string>;
      }>
    >();
    const manualPrUpdatesByWs = new Map<string, WorkspacePrSummary>();
    const errorsByWs = new Map<string, string>();
    const fallbackSnoozeByWs = new Map<string, WorkspaceSnooze>();

    const recordBaseline = (
      entry: PendingBaselineEntry,
      probe: TargetProbeSnapshot,
      detail: TargetDetailSnapshot | null,
    ) => {
      const { workspaceId, workspace, snooze, target } = entry;
      const nowIso = new Date().toISOString();
      const baseline = detail
        ? buildBaselineFromDetail(detail, snooze.snoozedAt, nowIso)
        : buildBaselineFromProbe(probe, snooze.snoozedAt, nowIso);
      const prSummarySource: GitHubPrStatusSnapshot = detail ?? probe;

      let map = baselineUpdatesByWs.get(workspaceId);
      if (!map) {
        map = new Map();
        baselineUpdatesByWs.set(workspaceId, map);
      }
      const targetId = gitHubTargetIdentity(target);
      map.set(targetId, baseline);
      fallbackSnoozeByWs.set(workspaceId, snooze);

      const latestWorkspace = this.ctx.workspaces.get(workspaceId) ?? workspace;
      const latestState = readSidebarState(latestWorkspace.metadata);
      const latestPr = readWorkspacePr(latestWorkspace.metadata);
      const babysitTargets = resolveBabysitPrTargets(
        latestWorkspace,
        latestState,
        snooze,
        latestPr,
        this.ctx.getSettings(),
      );
      const activeTargetIds = babysitTargets.map(gitHubTargetIdentity);
      if (activeTargetIds.includes(targetId) && probe.state === "OPEN") {
        this.babysitProbeMemory.set(probeMemoryKey(workspaceId, target), toProbeMemoryState(probe));
        const existingStored = this.readLatestBabysitState(workspaceId);
        const existingCursor = getBabysitCursorForTarget(existingStored, targetId);
        const floorIso =
          Date.parse(baseline.lastReviewAt) > Date.parse(baseline.lastCommentAt)
            ? baseline.lastReviewAt
            : baseline.lastCommentAt;
        const initCursor = initBabysitStateFromProbe(target, probe, floorIso, existingCursor);
        let initList = babysitInitsByWs.get(workspaceId);
        if (!initList) {
          initList = [];
          babysitInitsByWs.set(workspaceId, initList);
        }
        initList.push({ target, probe, cursor: initCursor, activeTargetIds });
      }
      if (snoozeMatchesManualPr(latestState, target) && latestState.githubTarget) {
        const nextSummary = buildManualPrSummary(
          latestState.githubTarget,
          prSummarySource,
          nowIso,
        );
        const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
        if (!prSummariesEqual(currentMirrored, nextSummary)) {
          manualPrUpdatesByWs.set(workspaceId, nextSummary);
        }
      }
    };

    const flushBaselineWrites = async () => {
      const affectedIds = new Set<string>([
        ...baselineUpdatesByWs.keys(),
        ...errorsByWs.keys(),
      ]);
      const conflictChecks: Array<{
        readonly workspaceId: string;
        readonly target: GitHubTarget;
        readonly probe: TargetProbeSnapshot;
        readonly cursor: WorkspaceBabysitState;
      }> = [];
      for (const workspaceId of affectedIds) {
        if (this.ctx.isDisposed()) return;
        const updates = baselineUpdatesByWs.get(workspaceId) ?? new Map<string, GitHubBaseline>();
        const errorMessage = errorsByWs.get(workspaceId);
        const manualPr = manualPrUpdatesByWs.get(workspaceId);
        const babysitInits = babysitInitsByWs.get(workspaceId);
        const fallbackSnooze = fallbackSnoozeByWs.get(workspaceId) ?? null;

        await this.runSerializedBabysitDelivery(workspaceId, async () => {
          if (this.ctx.isDisposed()) return;
          const latestSnooze = this.readLatestSnoozeForBabysit(workspaceId, fallbackSnooze);
          if (!latestSnooze?.github) return;

          const nextGithub = withUpdatedGitHubWatchBaselines(
            latestSnooze.github,
            updates,
            errorMessage ? { status: "error", lastError: errorMessage } : undefined,
          );
          const nextSnooze: WorkspaceSnooze = {
            ...latestSnooze,
            github: nextGithub,
          };
          let mergedBabysit = this.readLatestBabysitState(workspaceId);
          if (babysitInits && babysitInits.length > 0) {
            for (const init of babysitInits) {
              mergedBabysit = withUpdatedBabysitTargetCursor(
                mergedBabysit,
                init.cursor,
                init.activeTargetIds,
              );
            }
          }
          const extraPatch: Record<string, unknown> = {
            ...(manualPr ? { [PR_META_KEY]: manualPr } : {}),
            ...(babysitInits && babysitInits.length > 0 && mergedBabysit
              ? { [BABYSIT_META_KEY]: mergedBabysit }
              : {}),
          };
          const ok = await this.writeSnoozeMetadata(workspaceId, nextSnooze, extraPatch);
          if (ok && babysitInits && babysitInits.length > 0 && mergedBabysit) {
            this.localBabysitOverlay.set(workspaceId, { value: mergedBabysit, atMs: Date.now() });
          }
          if (babysitInits) {
            for (const init of babysitInits) {
              conflictChecks.push({
                workspaceId,
                target: init.target,
                probe: init.probe,
                cursor: init.cursor,
              });
            }
          }
        });
      }
      baselineUpdatesByWs.clear();
      babysitInitsByWs.clear();
      manualPrUpdatesByWs.clear();
      errorsByWs.clear();

      if (conflictChecks.length > 0 && !this.ctx.isDisposed()) {
        const getWorkspaceAgents = this.createBabysitAgentsLookup();
        for (const item of conflictChecks) {
          if (this.ctx.isDisposed()) return;
          if (!isPrConflicting(item.probe)) continue;
          await this.deliverBabysitEvaluation(
            item.workspaceId,
            item.target,
            {
              probe: item.probe,
              detail: null,
              selfLogin: null,
              fallbackCursor: item.cursor,
            },
            getWorkspaceAgents,
          );
        }
      }
    };

    for (const entry of entries) {
      if (this.ctx.isDisposed()) return;
      const { workspaceId, snooze, github, target, matchesManualPr } = entry;
      const targetKey = gitHubTargetKey(target);
      const probe = probeResult.snapshots.get(targetKey);

      if (!probe) {
        const errorMessage = probeResult.missingKeys.has(targetKey)
          ? `${target.kind === "pr" ? "PR" : "Issue"} #${target.number} not found`
          : (probeResult.error ?? "Could not fetch GitHub target");
        errorsByWs.set(workspaceId, errorMessage);
        fallbackSnoozeByWs.set(workspaceId, snooze);
        continue;
      }

      // Seed exact Stage-1 counts into probeMemory so the next poll does zero phantom Stage-2 fetches.
      this.probeMemory.set(probeMemoryKey(workspaceId, target), toProbeMemoryState(probe));

      const detailOptions = canBuildBaselineFromProbe(probe, snooze.snoozedAt)
        ? null
        : planBaselineDetailOptions(probe, github, matchesManualPr);
      if (!detailOptions) {
        recordBaseline(entry, probe, null);
      } else {
        const detailKey = `baseline:${targetKey}`;
        const prefetched =
          prefetchedDetails?.get(detailKey) ?? prefetchedDetails?.get(targetKey) ?? null;
        if (prefetched) {
          recordBaseline(entry, probe, prefetched);
        } else {
          needsDetail.push({ entry, probe, detailKey, options: detailOptions });
        }
      }
    }

    if (needsDetail.length > 0 && !this.ctx.isDisposed()) {
      const batchItemsByKey = new Map<string, DetailTargetBatchItem>();
      for (const item of needsDetail) {
        mergeDetailBatchItem(batchItemsByKey, item.detailKey, item.entry.target, item.options);
      }

      const detailBatch = await fetchTargetsDetailBatch(
        host,
        Array.from(batchItemsByKey.values()),
        this.ctx.authStore,
        this.ctx.getSettings(),
      );
      this.applyRateLimit(host, detailBatch);

      for (const item of needsDetail) {
        if (this.ctx.isDisposed()) return;
        recordBaseline(item.entry, item.probe, detailBatch.snapshots.get(item.detailKey) ?? null);
      }
    }

    await flushBaselineWrites();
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
      const activeBabysits = this.listActiveBabysitWorkspacesFromSnoozes(activeSnoozes);
      if (
        activeSnoozes.length === 0 &&
        pollableManualPrs.length === 0 &&
        activeBabysits.length === 0
      ) {
        return;
      }

      const byHost = new Map<
        string,
        {
          readonly pendingBaselines: PendingBaselineEntry[];
          readonly snoozes: ActiveGitHubSnoozeEntry[];
          readonly manualPrs: Array<(typeof pollableManualPrs)[number]>;
          readonly babysits: ActiveBabysitEntry[];
          readonly probeItems: Map<string, MutableProbeItem>;
        }
      >();
      const getHostBucket = (host: string) => {
        const normalized = host.toLowerCase();
        let bucket = byHost.get(normalized);
        if (!bucket) {
          bucket = {
            pendingBaselines: [],
            snoozes: [],
            manualPrs: [],
            babysits: [],
            probeItems: new Map(),
          };
          byHost.set(normalized, bucket);
        }
        return bucket;
      };

      const pendingBaselineSameManualPrIds = new Set<string>();
      const pendingBaselineTargetKeys = new Set<string>();
      const babysitTargetsByWs = new Map<string, Set<string>>();
      for (const item of activeBabysits) {
        let ids = babysitTargetsByWs.get(item.workspace.id);
        if (!ids) {
          ids = new Set();
          babysitTargetsByWs.set(item.workspace.id, ids);
        }
        ids.add(gitHubTargetIdentity(item.target));
      }
      for (const entry of activeSnoozes) {
        const target = entry.watch.target;
        const triggers = entry.github.triggers;
        const isPr = target.kind === "pr";
        const key = gitHubTargetKey(target);
        const targetId = gitHubTargetIdentity(target);
        const wsTargetId = `${entry.workspace.id}:${targetId}`;

        if (!entry.watch.baseline) {
          pendingBaselineTargetKeys.add(wsTargetId);
          if (this.baselineInFlight.has(entry.workspace.id)) continue;
          const matchesManualPr = snoozeMatchesManualPr(entry.state, target);
          const matchesBabysit = babysitTargetsByWs.get(entry.workspace.id)?.has(targetId) ?? false;
          if (matchesManualPr) pendingBaselineSameManualPrIds.add(entry.workspace.id);
          const bucket = getHostBucket(target.host);
          bucket.pendingBaselines.push({
            workspaceId: entry.workspace.id,
            workspace: entry.workspace,
            snooze: entry.snooze,
            github: entry.github,
            target,
            matchesManualPr,
          });
          upsertProbeItem(bucket.probeItems, {
            key,
            target,
            includeChecks: (isPr && triggers.checks) || matchesManualPr,
            includeComments: triggers.comments || matchesBabysit,
            includeReviews: isPr && (triggers.reviews || matchesBabysit),
            includeHeadSha: isPr && (triggers.commits || triggers.comments || matchesBabysit),
            includeReviewDecision: matchesManualPr,
            includeMergeable: matchesBabysit,
          });
        } else {
          // Hold back this target's snooze check while its babysit init/conflict
          // probe is in flight so a concurrent review cannot unsnooze the workspace
          // before babysit runs (without blocking sibling PRs).
          if (this.babysitInitInFlight.has(wsTargetId)) continue;
          const isOpenPr = isPr && entry.watch.baseline.prState !== "MERGED";
          const bucket = getHostBucket(target.host);
          bucket.snoozes.push(entry);
          upsertProbeItem(bucket.probeItems, {
            key,
            target,
            includeChecks: isOpenPr && triggers.checks,
            includeComments: triggers.comments,
            includeReviews: isPr && triggers.reviews,
            includeHeadSha: isOpenPr && (triggers.commits || triggers.comments),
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

      for (const entry of activeBabysits) {
        const wsTargetId = `${entry.workspace.id}:${gitHubTargetIdentity(entry.target)}`;
        if (
          this.babysitInitInFlight.has(wsTargetId) ||
          pendingBaselineTargetKeys.has(wsTargetId)
        ) {
          continue;
        }
        const bucket = getHostBucket(entry.target.host);
        bucket.babysits.push(entry);
        upsertProbeItem(bucket.probeItems, {
          key: gitHubTargetKey(entry.target),
          target: entry.target,
          includeChecks: false,
          includeComments: true,
          includeReviews: true,
          includeHeadSha: true,
          includeReviewDecision: false,
          includeMergeable: true,
        });
      }

      if (byHost.size === 0) return;

      const getBabysitWorkspaceAgents = this.createBabysitAgentsLookup();

      const nowMs = Date.now();
      let hadTransportError = false;
      const resolvedWorkspaceIds = new Set<string>();
      // A workspace's snooze has one status for all its targets, so errors and
      // clears are collected across targets and hosts and settled after the pass.
      // Writing them per target flips a multi-target snooze between "error" and
      // "watching" on every poll when only one target is missing.
      const erroredWorkspaceIds = new Set<string>();
      const clearErrorCandidates = new Set<string>();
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
          const activeSnoozeTargetKeysByWs = new Map<string, Set<string>>();
          const stage2SnoozeTasks: Array<{
            readonly workspaceId: string;
            readonly targetKey: string;
            readonly target: GitHubTarget;
            readonly isMultiTarget: boolean;
            readonly detailOptions: TargetDetailFetchOptions;
            readonly previousMemory: ProbeMemoryState | undefined;
          }> = [];
          const stage2BaselineEntries: Array<{
            readonly entry: PendingBaselineEntry;
            readonly options: TargetDetailFetchOptions;
          }> = [];
          const stage2BabysitTasks: Stage2BabysitTask[] = [];

          const stage1OnlyBaselines: PendingBaselineEntry[] = [];
          for (const baselineEntry of bucket.pendingBaselines) {
            const targetKey = gitHubTargetKey(baselineEntry.target);
            const probe = probeResult.snapshots.get(targetKey);
            const detailOptions =
              !probe || canBuildBaselineFromProbe(probe, baselineEntry.snooze.snoozedAt)
                ? null
                : planBaselineDetailOptions(
                    probe,
                    baselineEntry.github,
                    baselineEntry.matchesManualPr,
                  );
            if (!detailOptions) {
              stage1OnlyBaselines.push(baselineEntry);
            } else {
              this.probeMemory.set(
                probeMemoryKey(baselineEntry.workspaceId, baselineEntry.target),
                toProbeMemoryState(probe!),
              );
              stage2BaselineEntries.push({
                entry: baselineEntry,
                options: detailOptions,
              });
            }
          }
          if (stage1OnlyBaselines.length > 0) {
            await this.finalizeBaselineBatchFromProbe(host, stage1OnlyBaselines, probeResult);
          }

          for (const entry of bucket.snoozes) {
            if (this.ctx.isDisposed()) return;
            const workspaceId = entry.workspace.id;
            if (resolvedWorkspaceIds.has(workspaceId)) continue;
            const target = entry.watch.target;
            const targetKey = gitHubTargetKey(target);
            let wsKeys = activeSnoozeTargetKeysByWs.get(workspaceId);
            if (!wsKeys) {
              wsKeys = new Set();
              activeSnoozeTargetKeysByWs.set(workspaceId, wsKeys);
            }
            wsKeys.add(targetKey);
            const probe = probeResult.snapshots.get(targetKey);
            if (!probe) {
              if (probeResult.missingKeys.has(targetKey)) {
                erroredWorkspaceIds.add(workspaceId);
                const lastError = `${target.kind === "pr" ? "PR" : "Issue"} #${target.number} not found`;
                await this.runSerializedBabysitDelivery(workspaceId, async () => {
                  const latestSnooze = this.readLatestSnoozeForBabysit(workspaceId, entry.snooze);
                  if (
                    latestSnooze?.github &&
                    (latestSnooze.github.status !== "error" ||
                      latestSnooze.github.lastError !== lastError)
                  ) {
                    await this.writeSnoozeMetadata(workspaceId, {
                      ...latestSnooze,
                      github: { ...latestSnooze.github, status: "error", lastError },
                    });
                  }
                });
              }
              continue;
            }

            const memKey = probeMemoryKey(workspaceId, target);
            const previous = this.probeMemory.get(memKey);
            const deltaPlan = analyzeProbeDelta(
              probe,
              previous,
              entry.watch.baseline!,
              entry.github.triggers,
            );
            this.probeMemory.set(memKey, toProbeMemoryState(probe));

            const latestWorkspace = this.ctx.workspaces.get(workspaceId) ?? entry.workspace;
            const latestState = readSidebarState(latestWorkspace.metadata);
            const matchesManualPr =
              latestState.githubTarget?.kind === "pr" &&
              gitHubTargetKey(latestState.githubTarget) === targetKey;
            const singleGithub = createSingleTargetSnoozeView(entry.github, entry.watch);

            const buildManualPrPatchIfNeeded = (nowIso: string) => {
              if (!matchesManualPr || !latestState.githubTarget) return undefined;
              const nextSummary = buildManualPrSummary(latestState.githubTarget, probe, nowIso);
              const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
              return !prSummariesEqual(currentMirrored, nextSummary)
                ? { [PR_META_KEY]: nextSummary }
                : undefined;
            };

            const clearTransientErrorIfNeeded = async () => {
              clearErrorCandidates.add(workspaceId);
            };

            const nowIso = new Date().toISOString();
            const settings = this.ctx.getSettings();
            const stateTransition = evaluateTargetStateTransition({
              github: singleGithub,
              state: latestState,
              currentState: probe.state,
              updatedAt: probe.updatedAt,
              settings,
              nowIso,
              isMultiTarget: entry.isMultiTarget,
              allowAutoSettle: canAutoSettleOnTargetClose(entry.github, target, settings, {
                sameHostProbeSnapshots: probeResult.snapshots,
              }),
            });
            if (stateTransition) {
              if (matchesManualPr) snoozeHandledManualPrIds.add(workspaceId);
              const manualPrPatch = buildManualPrPatchIfNeeded(nowIso);
              resolvedWorkspaceIds.add(workspaceId);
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
                github: singleGithub,
                probe,
                nowIso,
                isMultiTarget: entry.isMultiTarget,
              });
              if (checksOutcome.kind === "wake") {
                if (matchesManualPr) snoozeHandledManualPrIds.add(workspaceId);
                resolvedWorkspaceIds.add(workspaceId);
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
              target,
              isMultiTarget: entry.isMultiTarget,
              previousMemory: previous,
              detailOptions: {
                includeChecks: entry.github.triggers.checks || matchesManualPr,
                includeComments: deltaPlan.includeComments,
                includeReviews: deltaPlan.includeReviews,
                includeReviewThreads: deltaPlan.includeReviewThreads,
                includeCommits: deltaPlan.includeCommits,
              },
            });
          }

          for (const entry of bucket.babysits) {
            if (this.ctx.isDisposed()) return;
            const workspaceId = entry.workspace.id;
            if (resolvedWorkspaceIds.has(workspaceId)) continue;
            const targetKey = gitHubTargetKey(entry.target);
            const probe = probeResult.snapshots.get(targetKey);
            if (!probe) continue;

            const nowIso = new Date().toISOString();
            if (probe.state !== "OPEN") {
              await this.applyStage1BabysitOutcome(entry, probe, nowIso, getBabysitWorkspaceAgents);
              continue;
            }

            // If this watched PR doesn't have a babysit cursor yet (for example,
            // a secondary PR on an already-snoozed multi-PR workspace), seed it
            // from the snooze watch baseline so any new feedback in this poll is
            // handled by babysit instead of waking/unsnoozing the workspace.
            const effectiveBabysitState =
              entry.babysitState ??
              (entry.watchBaseline
                ? seedBabysitCursorFromBaseline(entry.target, entry.watchBaseline)
                : null);

            if (!effectiveBabysitState) {
              await this.applyStage1BabysitOutcome(entry, probe, nowIso, getBabysitWorkspaceAgents);
              continue;
            }

            const memKey = probeMemoryKey(workspaceId, entry.target);
            const previous = this.babysitProbeMemory.get(memKey);
            const detailPlan = planBabysitDetailFetch(probe, previous, effectiveBabysitState);
            this.babysitProbeMemory.set(memKey, toProbeMemoryState(probe));

            if (detailPlan) {
              stage2BabysitTasks.push({
                workspaceId,
                targetKey,
                target: entry.target,
                babysitState: effectiveBabysitState,
                probe,
                previousMemory: previous,
                detailOptions: {
                  includeChecks: false,
                  includeComments: detailPlan.includeComments,
                  includeReviews: detailPlan.includeReviews,
                  includeReviewThreads: detailPlan.includeReviewThreads,
                  includeCommits: false,
                  includeBodies: true,
                  includeMergeable: true,
                },
              });
            } else {
              await this.applyStage1BabysitOutcome(entry, probe, nowIso, getBabysitWorkspaceAgents);
            }
          }

          if (
            stage2SnoozeTasks.length > 0 ||
            stage2BaselineEntries.length > 0 ||
            stage2BabysitTasks.length > 0
          ) {
            await this.runStage2BatchForHost(
              host,
              probeResult,
              stage2SnoozeTasks,
              stage2BaselineEntries,
              stage2BabysitTasks,
              getBabysitWorkspaceAgents,
              resolvedWorkspaceIds,
              erroredWorkspaceIds,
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
              activeSnoozeTargetKeysByWs.get(workspaceId)?.has(targetKey) ?? false;
            await this.applyManualPrSnapshot(workspaceId, entry.target, probe, {
              evaluateAutoSettle: !isGitHubSnoozedOnSameTarget,
            });
          }
        }),
      );

      for (const workspaceId of clearErrorCandidates) {
        if (this.ctx.isDisposed()) break;
        if (erroredWorkspaceIds.has(workspaceId) || resolvedWorkspaceIds.has(workspaceId)) continue;
        await this.runSerializedBabysitDelivery(workspaceId, async () => {
          const latestSnooze = this.readLatestSnoozeForBabysit(workspaceId, null);
          if (latestSnooze?.github?.status !== "error") return;
          await this.writeSnoozeMetadata(workspaceId, {
            ...latestSnooze,
            github: { ...latestSnooze.github, status: "watching", lastError: null },
          });
        });
      }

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
      readonly isMultiTarget: boolean;
      readonly detailOptions: TargetDetailFetchOptions;
      readonly previousMemory?: ProbeMemoryState;
    }>,
    stage2BaselineEntries: ReadonlyArray<{
      readonly entry: PendingBaselineEntry;
      readonly options: TargetDetailFetchOptions;
    }>,
    stage2BabysitTasks: ReadonlyArray<Stage2BabysitTask>,
    getBabysitWorkspaceAgents: (
      workspace: PaseoWorkspace,
    ) => Promise<PaseoActiveAgentEntries | null>,
    resolvedWorkspaceIds: Set<string>,
    erroredWorkspaceIds?: Set<string>,
  ): Promise<void> {
    const detailItemsByKey = new Map<string, DetailTargetBatchItem>();
    let anyTaskNeedsActor = stage2BabysitTasks.length > 0;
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
        gitHubTargetKey(item.entry.target),
        item.entry.target,
        item.options,
      );
    }
    for (const task of stage2BabysitTasks) {
      mergeDetailBatchItem(detailItemsByKey, task.targetKey, task.target, task.detailOptions);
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

    // Run babysit BEFORE snooze evaluation so reviews/conflicts handled by babysit
    // advance the snooze watch baseline (and localSnoozeOverlay) and keep the
    // workspace snoozed without bouncing between Snoozed and Active, while still
    // letting concurrent non-babysit triggers (e.g. bare approvals, commits, CI)
    // and delivery fallbacks wake the workspace normally.
    const babysitRetryTargets = new Set<string>();

    await runBounded(stage2BabysitTasks, STARTUP_CONCURRENCY, async (task) => {
      if (this.ctx.isDisposed()) return;
      const wsTargetKey = `${task.workspaceId}:${task.targetKey}`;
      const detail = detailBatch.snapshots.get(task.targetKey) ?? null;
      if (!detail) {
        const memKey = probeMemoryKey(task.workspaceId, task.target);
        if (task.previousMemory) this.babysitProbeMemory.set(memKey, task.previousMemory);
        else this.babysitProbeMemory.delete(memKey);
        return;
      }

      if (detail.state !== "OPEN") {
        this.babysitProbeMemory.delete(probeMemoryKey(task.workspaceId, task.target));
        await this.removeBabysitTargetCursor(task.workspaceId, task.target);
        return;
      }

      const delivery = await this.deliverBabysitEvaluation(
        task.workspaceId,
        task.target,
        {
          probe: task.probe,
          detail,
          selfLogin: effectiveSelfLogin,
          fallbackCursor: task.babysitState,
        },
        getBabysitWorkspaceAgents,
        { updatedAt: detail.updatedAt },
      );
      if (delivery === "retry" || delivery === "fallback") {
        if (delivery === "retry") {
          babysitRetryTargets.add(wsTargetKey);
        }
        const memKey = probeMemoryKey(task.workspaceId, task.target);
        if (task.previousMemory) this.babysitProbeMemory.set(memKey, task.previousMemory);
        else this.babysitProbeMemory.delete(memKey);
      }
    });

    // Run targets sequentially per workspace (and concurrently across workspaces)
    // so sibling PRs in a multi-PR snooze cannot race to double-wake or resurrect
    // a snooze cleared by an earlier target.
    const stage2SnoozeByWorkspace = new Map<string, Array<(typeof stage2SnoozeTasks)[number]>>();
    for (const task of stage2SnoozeTasks) {
      let list = stage2SnoozeByWorkspace.get(task.workspaceId);
      if (!list) {
        list = [];
        stage2SnoozeByWorkspace.set(task.workspaceId, list);
      }
      list.push(task);
    }

    await runBounded(
      Array.from(stage2SnoozeByWorkspace.values()),
      STARTUP_CONCURRENCY,
      async (workspaceTasks) => {
        for (const task of workspaceTasks) {
          if (this.ctx.isDisposed() || resolvedWorkspaceIds.has(task.workspaceId)) return;
          const wsTargetKey = `${task.workspaceId}:${task.targetKey}`;
          if (babysitRetryTargets.has(wsTargetKey)) {
            const memKey = probeMemoryKey(task.workspaceId, task.target);
            if (task.previousMemory) this.probeMemory.set(memKey, task.previousMemory);
            else this.probeMemory.delete(memKey);
            continue;
          }
          const detail = detailBatch.snapshots.get(task.targetKey) ?? null;
          if (!detail) {
            erroredWorkspaceIds?.add(task.workspaceId);
            // The probe already advanced this target's memory. Roll it back so the
            // next poll sees the same delta and retries, instead of dropping the
            // activity that triggered this fetch.
            const memKey = probeMemoryKey(task.workspaceId, task.target);
            if (task.previousMemory) this.probeMemory.set(memKey, task.previousMemory);
            else this.probeMemory.delete(memKey);
          }
          const errorMessage = detail
            ? null
            : detailBatch.missingKeys.has(task.targetKey)
              ? `${task.target.kind === "pr" ? "PR" : "Issue"} #${task.target.number} not found`
              : (detailBatch.error ?? "Failed to check GitHub");
          const ws = this.ctx.workspaces.get(task.workspaceId);
          const cwd = ws ? (ws.projectRootPath || ws.workspaceDirectory) : null;
          const selfEmail = cwd ? (resolvedEmails.get(cwd) ?? null) : null;
          const resolved = await this.applyStage2SnoozeOutcome(
            task.workspaceId,
            false,
            task.target,
            task.isMultiTarget,
            detail,
            errorMessage,
            effectiveSelfLogin,
            selfEmail,
            { sameHostProbeSnapshots: probeResult.snapshots },
          );
          if (resolved) {
            resolvedWorkspaceIds.add(task.workspaceId);
            return;
          }
        }
      },
    );
  }

  private async applyStage2SnoozeOutcome(
    workspaceId: string,
    clearRequest: boolean,
    target: GitHubTarget,
    isMultiTarget: boolean,
    detail: TargetDetailSnapshot | null,
    error: string | null,
    selfLogin: string | null,
    selfEmail: string | null,
    closeContext?: TargetCloseContext,
  ): Promise<boolean> {
    if (this.ctx.isDisposed()) return false;
    const workspace = this.ctx.workspaces.get(workspaceId);
    if (!workspace) return false;
    const snooze = this.readLatestSnoozeForBabysit(workspaceId, null);
    if (!snooze?.github) return false;

    const targetId = gitHubTargetIdentity(target);
    const watch = getGitHubSnoozeWatches(snooze.github).find(
      (item) => gitHubTargetIdentity(item.target) === targetId,
    );
    if (!watch?.baseline) return false;

    if (!detail) {
      await this.runSerializedBabysitDelivery(workspaceId, async () => {
        const currentSnooze = this.readLatestSnoozeForBabysit(workspaceId, snooze);
        if (!currentSnooze?.github) return;
        await this.writeSnoozeMetadata(workspaceId, {
          ...currentSnooze,
          github: {
            ...currentSnooze.github,
            status: "error",
            checkRequestedAt: clearRequest ? null : currentSnooze.github.checkRequestedAt,
            lastError: error ?? "Failed to check GitHub",
          },
        });
      });
      return false;
    }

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

    const singleGithub = createSingleTargetSnoozeView(snooze.github, watch);
    const settings = this.ctx.getSettings();
    const outcome = evaluateGitHubActivity({
      snooze,
      github: singleGithub,
      state: latestState,
      detail,
      selfLogin,
      selfEmails,
      settings,
      nowIso,
      isMultiTarget,
      allowAutoSettle: canAutoSettleOnTargetClose(snooze.github, target, settings, closeContext),
    });

    if (outcome.kind === "wake") {
      await this.ctx.wakeWorkspace(workspaceId, latestState, outcome.woke, manualPrPatch);
      return true;
    }

    if (outcome.kind === "auto_settle") {
      await this.ctx.settleWorkspace(
        workspaceId,
        latestState,
        outcome.reason,
        Boolean(latestWorkspace.pinnedAt),
        manualPrPatch,
      );
      return true;
    }

    if (clearRequest || snooze.github.status === "error" || manualPrPatch) {
      await this.runSerializedBabysitDelivery(workspaceId, async () => {
        const currentSnooze = this.readLatestSnoozeForBabysit(workspaceId, snooze);
        if (currentSnooze?.github && (clearRequest || currentSnooze.github.status === "error")) {
          await this.writeSnoozeMetadata(
            workspaceId,
            {
              ...currentSnooze,
              github: {
                ...currentSnooze.github,
                status: "watching",
                checkRequestedAt: null,
                lastError: null,
              },
            },
            manualPrPatch,
          );
        } else if (manualPrPatch) {
          await this.ctx.safeSetMetadata(workspaceId, manualPrPatch);
        }
      });
    }
    return false;
  }
}
