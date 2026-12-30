import {
  renderBabysitRebaseSection,
  renderBabysitReviewSection,
} from "../shared/babysit-template";
import { parseGitHubUrl } from "../shared/github-url";
import {
  getGitHubSnoozeWatches,
  gitHubTargetIdentity,
  resolveEffectiveBabysit,
  resolveEffectiveGitHubTarget,
  type GitHubTarget,
  type WorkspaceBabysitState,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import type { SidebarHostValues } from "../shared/settings";
import type {
  GitHubActivityActor,
  GitHubCommentEvent,
  GitHubReviewEvent,
  MergeableState,
  TargetDetailSnapshot,
  TargetProbeSnapshot,
} from "./github-client";
import { isActorIgnored, type ProbeMemoryState } from "./github-watcher";
import type { PaseoActiveAgentEntries, PaseoWorkspace } from "./monitor-types";
import { normalizeRuntimePrSummary } from "./pr-sync";

const MAX_DELIVERED_IDS = 50;
const MAX_COMMENT_BODY_CHARS = 2_000;
const MAX_TOTAL_MESSAGE_CHARS = 12_000;

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function maxIsoTimestamp(a: string, b: string | null | undefined): string {
  if (!b) return a;
  return parseMs(b) > parseMs(a) ? b : a;
}

function actorHandle(actor: GitHubActivityActor): string {
  return actor.login ? `@${actor.login}` : "someone";
}

function sanitizeInlineCode(value: string): string {
  return value.replace(/[`\r\n]+/g, " ").trim();
}

function formatBlockquote(body: string, maxChars = MAX_COMMENT_BODY_CHARS): string {
  const normalized = body.replace(/\r\n?/g, "\n").trim();
  const clipped =
    normalized.length > maxChars
      ? `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
      : normalized;
  return clipped
    .split("\n")
    .map((line) => `  > ${line}`)
    .join("\n");
}

function commentEffectiveMs(comment: GitHubCommentEvent): number {
  return Math.max(parseMs(comment.createdAt), parseMs(comment.reviewSubmittedAt));
}

function commentEffectiveIso(comment: GitHubCommentEvent): string {
  return maxIsoTimestamp(comment.createdAt, comment.reviewSubmittedAt);
}

/**
 * Resolves all snoozed open PR targets to babysit for a workspace (ordered with
 * the workspace's primary PR first), or `[]` when babysit is disabled, the
 * workspace is not snoozed on GitHub activity, is settled/hidden/background/
 * archiving, or has no watched open PRs.
 */
export function resolveBabysitPrTargets(
  workspace: PaseoWorkspace,
  state: WorkspaceSidebarState,
  snooze: WorkspaceSnooze | null,
  currentPr: WorkspacePrSummary | null,
  settings: Pick<SidebarHostValues, "babysitByDefault">,
): GitHubTarget[] {
  if (workspace.background || workspace.archivingAt != null) return [];
  if (state.settled || state.hidden) return [];
  if (!resolveEffectiveBabysit(state, settings.babysitByDefault)) return [];
  if (
    !snooze ||
    (snooze.mode !== "github" && snooze.mode !== "github+time") ||
    !snooze.github
  ) {
    return [];
  }

  const prWatches = getGitHubSnoozeWatches(snooze.github).filter(
    (watch) => watch.target.kind === "pr",
  );
  if (prWatches.length === 0) return [];

  const effectivePr = currentPr ?? normalizeRuntimePrSummary(workspace.githubRuntime?.pullRequest);
  const effectivePrTarget = effectivePr?.url ? parseGitHubUrl(effectivePr.url) : null;
  const effectivePrId =
    effectivePrTarget?.kind === "pr" ? gitHubTargetIdentity(effectivePrTarget) : null;
  const workspacePrimaryTarget = resolveEffectiveGitHubTarget(state, effectivePr);
  const workspacePrimaryId =
    workspacePrimaryTarget?.kind === "pr" ? gitHubTargetIdentity(workspacePrimaryTarget) : null;

  const openWatches = prWatches.filter((watch) => {
    if (watch.baseline && watch.baseline.prState !== "OPEN") {
      return false;
    }
    const matchesEffectivePr =
      effectivePr !== null &&
      (effectivePrId !== null
        ? gitHubTargetIdentity(watch.target) === effectivePrId
        : effectivePr.url === watch.target.url && effectivePr.number === watch.target.number);
    if (
      matchesEffectivePr &&
      (effectivePr.isMerged || effectivePr.state === "MERGED" || effectivePr.state === "CLOSED")
    ) {
      return false;
    }
    return true;
  });

  if (openWatches.length === 0) return [];
  if (!workspacePrimaryId) {
    return openWatches.map((watch) => watch.target);
  }

  const primaryIndex = openWatches.findIndex(
    (watch) => gitHubTargetIdentity(watch.target) === workspacePrimaryId,
  );
  if (primaryIndex <= 0) {
    return openWatches.map((watch) => watch.target);
  }

  const primaryWatch = openWatches[primaryIndex]!;
  return [
    primaryWatch.target,
    ...openWatches.filter((_, idx) => idx !== primaryIndex).map((watch) => watch.target),
  ];
}

/**
 * Resolves the primary snoozed PR target to babysit for a workspace, or `null`
 * when no open PR target is eligible.
 */
export function resolveBabysitPrTarget(
  workspace: PaseoWorkspace,
  state: WorkspaceSidebarState,
  snooze: WorkspaceSnooze | null,
  currentPr: WorkspacePrSummary | null,
  settings: Pick<SidebarHostValues, "babysitByDefault">,
): GitHubTarget | null {
  return resolveBabysitPrTargets(workspace, state, snooze, currentPr, settings)[0] ?? null;
}

export function isPrConflicting(snapshot: {
  readonly mergeable?: MergeableState | null;
  readonly mergeStateStatus?: string | null;
}): boolean {
  return (
    snapshot.mergeable === "CONFLICTING" ||
    snapshot.mergeStateStatus?.toUpperCase() === "DIRTY"
  );
}

export function isPrCleanlyMergeable(snapshot: {
  readonly mergeable?: MergeableState | null;
  readonly mergeStateStatus?: string | null;
}): boolean {
  return (
    snapshot.mergeable === "MERGEABLE" &&
    snapshot.mergeStateStatus?.toUpperCase() !== "DIRTY"
  );
}

export function initBabysitStateFromProbe(
  target: GitHubTarget,
  probe: Pick<TargetProbeSnapshot, "updatedAt">,
  nowIso: string,
  previousCursor?: WorkspaceBabysitState | null,
): WorkspaceBabysitState {
  const targetKey = gitHubTargetIdentity(target);
  const floorIso = maxIsoTimestamp(nowIso, probe.updatedAt);
  const reusePrevious = previousCursor && previousCursor.targetKey === targetKey;
  return {
    targetKey,
    lastReviewAt: reusePrevious ? maxIsoTimestamp(floorIso, previousCursor.lastReviewAt) : floorIso,
    lastCommentAt: reusePrevious ? maxIsoTimestamp(floorIso, previousCursor.lastCommentAt) : floorIso,
    deliveredIds: reusePrevious ? [...previousCursor.deliveredIds] : [],
    lastRebaseNotifiedHeadSha: reusePrevious ? previousCursor.lastRebaseNotifiedHeadSha : null,
  };
}

export interface BabysitDetailPlan {
  readonly includeComments: boolean;
  readonly includeReviews: boolean;
  readonly includeReviewThreads: boolean;
}

/**
 * Decides whether a Stage-1 probe for a babysat PR requires a Stage-2 detail
 * fetch (with comment/review bodies) to check for new review feedback.
 */
export function planBabysitDetailFetch(
  probe: TargetProbeSnapshot,
  previous: ProbeMemoryState | undefined,
  babysitState: WorkspaceBabysitState,
): BabysitDetailPlan | null {
  if (probe.target.kind !== "pr" || probe.state !== "OPEN") return null;

  if (!previous) {
    const floorMs = Math.min(parseMs(babysitState.lastReviewAt), parseMs(babysitState.lastCommentAt));
    const updatedMs = parseMs(probe.updatedAt);
    if (updatedMs > floorMs) {
      const includeComments = probe.commentsCount > 0;
      const includeReviews = probe.reviewsCount > 0;
      const includeReviewThreads = probe.reviewThreadsCount > 0;
      if (includeComments || includeReviews || includeReviewThreads) {
        return { includeComments, includeReviews, includeReviewThreads };
      }
    }
    return null;
  }

  const commentsChanged = probe.commentsCount !== previous.commentsCount;
  const threadsChanged = probe.reviewThreadsCount !== previous.reviewThreadsCount;
  const reviewsChanged = probe.reviewsCount !== previous.reviewsCount;
  const updatedChanged = probe.updatedAt !== previous.updatedAt;
  const headMoved =
    probe.headSha !== null && previous.headSha !== null && probe.headSha !== previous.headSha;

  const possibleThreadReply =
    probe.reviewThreadsCount > 0 &&
    updatedChanged &&
    !commentsChanged &&
    !threadsChanged &&
    !reviewsChanged &&
    !headMoved &&
    probe.state === previous.state;

  if (commentsChanged || threadsChanged || reviewsChanged || possibleThreadReply) {
    const includeComments = commentsChanged && probe.commentsCount > 0;
    // Fetch recent reviews alongside thread changes too, since review.comments
    // catches follow-up replies on older threads outside reviewThreads(last: N).
    const includeReviews =
      (reviewsChanged || threadsChanged || possibleThreadReply) && probe.reviewsCount > 0;
    // Submitting a review can add replies to an existing review thread without
    // changing reviewThreads.totalCount, so fetch threads alongside reviews too.
    const includeReviewThreads =
      (threadsChanged || possibleThreadReply || reviewsChanged) && probe.reviewThreadsCount > 0;
    if (includeComments || includeReviews || includeReviewThreads) {
      return { includeComments, includeReviews, includeReviewThreads };
    }
  }

  return null;
}

export function babysitStatesEqual(
  a: WorkspaceBabysitState | null,
  b: WorkspaceBabysitState | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.targetKey !== b.targetKey ||
    a.lastReviewAt !== b.lastReviewAt ||
    a.lastCommentAt !== b.lastCommentAt ||
    a.lastRebaseNotifiedHeadSha !== b.lastRebaseNotifiedHeadSha ||
    a.deliveredIds.length !== b.deliveredIds.length
  ) {
    return false;
  }
  for (let i = 0; i < a.deliveredIds.length; i += 1) {
    if (a.deliveredIds[i] !== b.deliveredIds[i]) return false;
  }
  return true;
}

export function formatBabysitMessage(input: {
  readonly target: GitHubTarget;
  readonly baseRefName: string | null;
  readonly reviews: ReadonlyArray<GitHubReviewEvent>;
  readonly comments: ReadonlyArray<GitHubCommentEvent>;
  readonly needsRebase: boolean;
  readonly reviewTemplate?: string;
  readonly rebaseTemplate?: string;
}): string | null {
  const { target, baseRefName, reviews, comments, needsRebase, reviewTemplate, rebaseTemplate } =
    input;
  const hasFeedback = reviews.length > 0 || comments.length > 0;
  if (!hasFeedback && !needsRebase) return null;

  const cleanBase = baseRefName ? sanitizeInlineCode(baseRefName) : "";
  const repo = `${target.owner}/${target.repo}`;
  const parts: string[] = [];

  if (needsRebase) {
    const withBase = cleanBase ? ` with \`${cleanBase}\`` : "";
    const defaultRebase = `PR #${target.number} has merge conflicts${withBase} and needs a rebase (${target.url}).`;
    parts.push(
      renderBabysitRebaseSection(rebaseTemplate, {
        prNumber: target.number,
        prUrl: target.url,
        repo,
        baseBranch: cleanBase,
        feedback: "",
        defaultMessage: defaultRebase,
      }),
    );
  }

  if (hasFeedback) {
    const header = needsRebase
      ? `PR #${target.number} also received new review feedback:`
      : `PR #${target.number} received new review feedback (${target.url}):`;

    const entries: string[] = [];
    for (const review of reviews) {
      const handle = actorHandle(review.actor);
      const body = review.body?.trim() ?? "";
      const action =
        review.state === "CHANGES_REQUESTED"
          ? "requested changes"
          : review.state === "APPROVED"
            ? "approved with comment"
            : "reviewed";
      if (body) {
        entries.push(`- **${handle}** ${action}:\n${formatBlockquote(body)}`);
      } else {
        entries.push(`- **${handle}** ${action}`);
      }
    }

    for (const comment of comments) {
      const handle = actorHandle(comment.actor);
      const body = comment.body?.trim() ?? "";
      if (!body) continue;
      const location = comment.path
        ? ` on \`${sanitizeInlineCode(comment.path)}${comment.line != null ? `:${comment.line}` : ""}\``
        : "";
      entries.push(`- **${handle}** commented${location}:\n${formatBlockquote(body)}`);
    }

    if (entries.length > 0) {
      const feedbackBody = entries.join("\n");
      const defaultReview = `${header}\n\n${feedbackBody}`;
      parts.push(
        renderBabysitReviewSection(reviewTemplate, {
          prNumber: target.number,
          prUrl: target.url,
          repo,
          baseBranch: cleanBase,
          feedback: feedbackBody,
          defaultMessage: defaultReview,
        }),
      );
    }
  }

  if (parts.length === 0) return null;
  const full = parts.join("\n\n");
  if (full.length <= MAX_TOTAL_MESSAGE_CHARS) return full;
  return `${full.slice(0, MAX_TOTAL_MESSAGE_CHARS - 20).trimEnd()}\n\n…(truncated)`;
}

export interface BabysitEvaluationResult {
  readonly message: string | null;
  readonly nextState: WorkspaceBabysitState;
  readonly stateChanged: boolean;
  readonly hasReviewFeedback: boolean;
  readonly hasRebaseNeeded: boolean;
}

export function evaluateBabysitUpdate(input: {
  readonly target: GitHubTarget;
  readonly babysitState: WorkspaceBabysitState;
  readonly probe: TargetProbeSnapshot;
  readonly detail: TargetDetailSnapshot | null;
  readonly selfLogin: string | null;
  readonly settings: Pick<SidebarHostValues, "ignoreBots" | "ignoreAllBots" | "ignoredActors"> &
    Partial<Pick<SidebarHostValues, "babysitReviewTemplate" | "babysitRebaseTemplate">>;
}): BabysitEvaluationResult {
  const { target, babysitState, probe, detail, selfLogin, settings } = input;
  const targetKey = gitHubTargetIdentity(target);
  const currentState = (detail?.state ?? probe.state).toUpperCase();
  if (currentState !== "OPEN") {
    return {
      message: null,
      nextState: babysitState,
      stateChanged: false,
      hasReviewFeedback: false,
      hasRebaseNeeded: false,
    };
  }

  const deliveredSet = new Set(babysitState.deliveredIds);
  const filterOpts = { selfLogin, settings };

  let nextLastReviewAt = babysitState.lastReviewAt;
  let nextLastCommentAt = babysitState.lastCommentAt;
  const nextDeliveredIds = [...babysitState.deliveredIds];

  const freshReviews: GitHubReviewEvent[] = [];
  const freshComments: GitHubCommentEvent[] = [];

  if (detail) {
    const reviewFloorMs = parseMs(babysitState.lastReviewAt);
    const commentFloorMs = parseMs(babysitState.lastCommentAt);

    const sortedReviews = [...detail.reviews].sort(
      (a, b) => parseMs(a.submittedAt) - parseMs(b.submittedAt),
    );
    let earliestBareApprovalMs: number | null = null;
    for (const review of sortedReviews) {
      if (review.state === "PENDING" || review.state === "DISMISSED") continue;
      const submittedMs = parseMs(review.submittedAt);
      if (submittedMs <= reviewFloorMs || deliveredSet.has(review.id)) continue;
      if (isActorIgnored(review.actor, filterOpts)) continue;

      const hasBody = Boolean(review.body?.trim());
      // Skip bare approvals (no body) and empty COMMENTED review shells (inline
      // thread comments are processed individually below).
      if (review.state === "APPROVED" && !hasBody) {
        if (earliestBareApprovalMs === null || submittedMs < earliestBareApprovalMs) {
          earliestBareApprovalMs = submittedMs;
        }
        continue;
      }
      if (review.state === "COMMENTED" && !hasBody) continue;

      nextLastReviewAt = maxIsoTimestamp(nextLastReviewAt, review.submittedAt);
      deliveredSet.add(review.id);
      nextDeliveredIds.push(review.id);
      freshReviews.push(review);
    }

    const sortedComments = [...detail.comments].sort(
      (a, b) => commentEffectiveMs(a) - commentEffectiveMs(b),
    );
    let sawResolvedComment = false;
    for (const comment of sortedComments) {
      const effectiveMs = commentEffectiveMs(comment);
      if (effectiveMs <= commentFloorMs || deliveredSet.has(comment.id)) continue;
      if (isActorIgnored(comment.actor, filterOpts)) continue;
      if (comment.isReviewThreadComment && comment.isResolved === true) {
        // Advance cursors past resolved review threads without prompting so the
        // snooze watcher does not wake the workspace on already-resolved threads.
        sawResolvedComment = true;
        nextLastCommentAt = maxIsoTimestamp(nextLastCommentAt, commentEffectiveIso(comment));
        if (
          comment.reviewSubmittedAt &&
          (earliestBareApprovalMs === null ||
            parseMs(comment.reviewSubmittedAt) < earliestBareApprovalMs)
        ) {
          nextLastReviewAt = maxIsoTimestamp(nextLastReviewAt, comment.reviewSubmittedAt);
        }
        continue;
      }
      if (!comment.body?.trim()) continue;

      nextLastCommentAt = maxIsoTimestamp(nextLastCommentAt, commentEffectiveIso(comment));
      // Inline comments belong to a parent PullRequestReview (often an empty
      // COMMENTED review shell). Advance lastReviewAt alongside them so the
      // snooze watcher does not later wake on that already-delivered shell.
      if (
        comment.reviewSubmittedAt &&
        (earliestBareApprovalMs === null ||
          parseMs(comment.reviewSubmittedAt) < earliestBareApprovalMs)
      ) {
        nextLastReviewAt = maxIsoTimestamp(nextLastReviewAt, comment.reviewSubmittedAt);
      }
      deliveredSet.add(comment.id);
      nextDeliveredIds.push(comment.id);
      freshComments.push(comment);
    }

    if (freshComments.length > 0 || sawResolvedComment) {
      const deliveredCommentCeilingMs = parseMs(nextLastCommentAt);
      for (const review of sortedReviews) {
        if (review.state !== "COMMENTED" || review.body?.trim()) continue;
        if (isActorIgnored(review.actor, filterOpts)) continue;
        const submittedMs = parseMs(review.submittedAt);
        if (
          submittedMs > reviewFloorMs &&
          submittedMs <= deliveredCommentCeilingMs &&
          (earliestBareApprovalMs === null || submittedMs < earliestBareApprovalMs)
        ) {
          nextLastReviewAt = maxIsoTimestamp(nextLastReviewAt, review.submittedAt);
        }
      }
    }
  }

  const mergeSource = detail?.mergeable !== undefined || detail?.mergeStateStatus !== undefined
    ? detail
    : probe;
  const headSha = detail?.headSha ?? probe.headSha;
  const baseRefName = detail?.baseRefName ?? probe.baseRefName ?? null;

  let hasRebaseNeeded = false;
  let nextLastRebaseNotifiedHeadSha = babysitState.lastRebaseNotifiedHeadSha;

  if (isPrConflicting(mergeSource)) {
    const conflictKey = headSha ?? "unknown-head";
    if (babysitState.lastRebaseNotifiedHeadSha !== conflictKey) {
      hasRebaseNeeded = true;
      nextLastRebaseNotifiedHeadSha = conflictKey;
    }
  } else if (isPrCleanlyMergeable(mergeSource)) {
    nextLastRebaseNotifiedHeadSha = null;
  }

  const message = formatBabysitMessage({
    target,
    baseRefName,
    reviews: freshReviews,
    comments: freshComments,
    needsRebase: hasRebaseNeeded,
    reviewTemplate: settings.babysitReviewTemplate,
    rebaseTemplate: settings.babysitRebaseTemplate,
  });

  const boundedDeliveredIds =
    nextDeliveredIds.length > MAX_DELIVERED_IDS
      ? nextDeliveredIds.slice(nextDeliveredIds.length - MAX_DELIVERED_IDS)
      : nextDeliveredIds;

  const nextState: WorkspaceBabysitState = {
    targetKey,
    lastReviewAt: nextLastReviewAt,
    lastCommentAt: nextLastCommentAt,
    deliveredIds: boundedDeliveredIds,
    lastRebaseNotifiedHeadSha: nextLastRebaseNotifiedHeadSha,
  };

  return {
    message,
    nextState,
    stateChanged: !babysitStatesEqual(babysitState, nextState),
    hasReviewFeedback: freshReviews.length > 0 || freshComments.length > 0,
    hasRebaseNeeded,
  };
}

function agentBelongsToWorkspace(
  agent: PaseoActiveAgentEntries[number]["agent"],
  workspace: PaseoWorkspace,
  cwd: string | null | undefined,
): boolean {
  if (agent.background || agent.archivedAt != null) return false;
  const agentWsId = (agent as { workspaceId?: string | null }).workspaceId ?? null;
  return agentWsId ? agentWsId === workspace.id : agent.cwd === cwd;
}

/**
 * Selects the primary active root agent belonging to a workspace so babysit can
 * feed review feedback / rebase notices directly into its thread. Includes
 * idle-evicted (`closed`) agents since Paseo transparently resumes them on send,
 * preferring live root agents over closed root agents over subagents.
 */
export function findPrimaryWorkspaceAgent(
  entries: PaseoActiveAgentEntries,
  workspace: PaseoWorkspace,
): PaseoActiveAgentEntries[number]["agent"] | null {
  const cwd = workspace.workspaceDirectory ?? workspace.projectRootPath;
  const matching = entries
    .map((entry) => entry.agent)
    .filter(
      (agent) => agent.status !== "initializing" && agentBelongsToWorkspace(agent, workspace, cwd),
    )
    .sort((a, b) => {
      const aIsRoot = a.labels?.["paseo.parent-agent-id"] ? 1 : 0;
      const bIsRoot = b.labels?.["paseo.parent-agent-id"] ? 1 : 0;
      if (aIsRoot !== bIsRoot) return aIsRoot - bIsRoot;
      const aClosed = a.status === "closed" ? 1 : 0;
      const bClosed = b.status === "closed" ? 1 : 0;
      if (aClosed !== bClosed) return aClosed - bClosed;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });

  return matching[0] ?? null;
}

/**
 * Returns true when the workspace currently has a non-archived, non-background
 * agent that is still `initializing` (so babysit may retry briefly before
 * falling back to a normal GitHub snooze wakeup).
 */
export function hasInitializingWorkspaceAgent(
  entries: PaseoActiveAgentEntries,
  workspace: PaseoWorkspace,
): boolean {
  const cwd = workspace.workspaceDirectory ?? workspace.projectRootPath;
  return entries.some(
    ({ agent }) =>
      agent.status === "initializing" && agentBelongsToWorkspace(agent, workspace, cwd),
  );
}

export function isPrTargetUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return parseGitHubUrl(url)?.kind === "pr";
}
