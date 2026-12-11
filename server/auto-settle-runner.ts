import { parseGitHubUrl } from "../shared/github-url";
import {
  PR_META_KEY,
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  type WokeInfo,
  type WorkspacePrSummary,
  type WorkspaceSnooze,
} from "../shared/metadata";
import { isTimerElapsed, nextSnoozeWakeMs } from "../shared/snooze";
import { computeNextInactivitySettleMs, evaluateAutoSettleCandidate } from "./auto-settle";
import type { BranchPrCandidate } from "./branch-pr-resolver";
import {
  MAX_TIMER_SLEEP_MS,
  type MonitorRuntimeContext,
  type PaseoActiveAgentEntries,
  type PaseoWorkspace,
} from "./monitor-types";
import { normalizeRuntimePrSummary } from "./pr-sync";
import { cancelTimer, logError, scheduleTimer, type TimerHandle } from "./runtime-globals";

const AUTO_SETTLE_SWEEP_MS = 5 * 60_000;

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

  async runAutoSettleSweep(prOverrides?: ReadonlyMap<string, WorkspacePrSummary>): Promise<void> {
    if (this.ctx.isDisposed()) return;
    let activeAgentsPromise: Promise<PaseoActiveAgentEntries | null> | null = null;
    const getActiveAgents = () => {
      if (!activeAgentsPromise) {
        activeAgentsPromise = this.fetchActiveAgents();
      }
      return activeAgentsPromise;
    };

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
      settings: this.ctx.getSettings(),
      nowMs: Date.now(),
    });

    if (!decision.shouldSettle || !decision.reason) return;

    this.autoSettleInFlight.add(workspace.id);
    try {
      // Safeguard against #11644 before settling on a closed PR.
      if (decision.verifyClosedPrNotMasked && pr && !state.githubTarget) {
        const openReplacement = await this.findOpenPrGuard(workspace, pr);
        if (openReplacement) {
          await this.ctx.safeSetMetadata(workspace.id, { [PR_META_KEY]: openReplacement });
          return;
        }
      }

      const activeAgents = getActiveAgents
        ? await getActiveAgents()
        : await this.fetchActiveAgents();
      if (activeAgents === null) return;
      if (hasActiveAgentInWorkspace(activeAgents, workspace)) return;

      await this.ctx.settleWorkspace(
        workspace.id,
        state,
        decision.reason,
        Boolean(workspace.pinnedAt),
      );
    } finally {
      this.autoSettleInFlight.delete(workspace.id);
    }
  }
}
