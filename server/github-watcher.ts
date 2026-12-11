import type {
  GitHubBaseline,
  GitHubSnooze,
  GitHubTarget,
  WokeInfo,
  WorkspaceSidebarState,
  WorkspaceSnooze,
} from "../shared/metadata";
import type { SidebarHostValues } from "../shared/settings";
import type {
  GitHubActivityActor,
  TargetDetailSnapshot,
  TargetProbeSnapshot,
} from "./github-client";

export interface ProbeMemoryState {
  readonly updatedAt: string | null;
  readonly headSha: string | null;
  readonly state: string;
  readonly commentsCount: number;
  readonly reviewsCount: number;
  readonly reviewThreadsCount: number;
  readonly checksState: string | null;
}

export type GitHubActivityOutcome =
  | { readonly kind: "noop" }
  | { readonly kind: "wake"; readonly woke: WokeInfo }
  | { readonly kind: "auto_settle"; readonly reason: "pr_merged" | "pr_closed" };

export function isActorIgnored(
  actor: GitHubActivityActor,
  options: {
    readonly selfLogin: string | null;
    readonly selfEmails?: ReadonlySet<string>;
    readonly settings: Pick<SidebarHostValues, "ignoreBots" | "ignoreAllBots" | "ignoredActors">;
  },
): boolean {
  const login = actor.login?.toLowerCase() ?? null;
  if (login && options.selfLogin && login === options.selfLogin.toLowerCase()) {
    return true;
  }
  if (!login && actor.email && options.selfEmails?.has(actor.email.toLowerCase())) {
    return true;
  }
  if (options.settings.ignoreAllBots && (actor.isBot || (login !== null && login.endsWith("[bot]")))) {
    return true;
  }
  if (options.settings.ignoreBots && login) {
    const ignored = options.settings.ignoredActors.some(
      (entry) => entry.trim().toLowerCase() === login,
    );
    if (ignored) return true;
  }
  return false;
}

export function buildBaselineFromDetail(
  detail: TargetDetailSnapshot,
  snoozedAt: string,
  capturedAt: string,
): GitHubBaseline {
  const snoozedMs = Date.parse(snoozedAt);
  let maxCommentMs = Number.isNaN(snoozedMs) ? 0 : snoozedMs;
  let lastCommentAt = snoozedAt;
  for (const comment of detail.comments) {
    const ts = Date.parse(comment.createdAt);
    if (!Number.isNaN(ts) && ts > maxCommentMs) {
      maxCommentMs = ts;
      lastCommentAt = comment.createdAt;
    }
  }

  let maxReviewMs = Number.isNaN(snoozedMs) ? 0 : snoozedMs;
  let lastReviewAt = snoozedAt;
  for (const review of detail.reviews) {
    const ts = Date.parse(review.submittedAt);
    if (!Number.isNaN(ts) && ts > maxReviewMs) {
      maxReviewMs = ts;
      lastReviewAt = review.submittedAt;
    }
  }

  return {
    capturedAt,
    prState: detail.state,
    updatedAt: detail.updatedAt,
    headSha: detail.headSha,
    lastCommentAt,
    lastReviewAt,
    checksState: detail.checksState,
  };
}

export function hasProbeChanged(
  probe: TargetProbeSnapshot,
  previous: ProbeMemoryState | undefined,
  baseline: GitHubBaseline,
  includeChecks: boolean,
): boolean {
  if (!previous) {
    if (probe.state !== baseline.prState) return true;
    if (probe.headSha !== baseline.headSha) return true;
    if (probe.updatedAt && baseline.updatedAt && probe.updatedAt !== baseline.updatedAt) return true;
    if (includeChecks && probe.checksState !== baseline.checksState) return true;
    return false;
  }
  if (probe.state !== previous.state) return true;
  if (probe.headSha !== previous.headSha) return true;
  if (probe.updatedAt !== previous.updatedAt) return true;
  if (probe.commentsCount !== previous.commentsCount) return true;
  if (probe.reviewsCount !== previous.reviewsCount) return true;
  if (probe.reviewThreadsCount !== previous.reviewThreadsCount) return true;
  if (includeChecks && probe.checksState !== previous.checksState) return true;
  return false;
}

export function toProbeMemoryState(probe: TargetProbeSnapshot): ProbeMemoryState {
  return {
    updatedAt: probe.updatedAt,
    headSha: probe.headSha,
    state: probe.state,
    commentsCount: probe.commentsCount,
    reviewsCount: probe.reviewsCount,
    reviewThreadsCount: probe.reviewThreadsCount,
    checksState: probe.checksState,
  };
}

function actorHandle(actor: GitHubActivityActor): string {
  return actor.login ? `@${actor.login}` : "someone";
}

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Fast-path state transition check from Stage-1 probe or Stage-2 detail:
 * when an OPEN PR merges/closes or an OPEN issue closes, returns the final
 * auto-settle or wake outcome immediately without requiring a Stage-2 detail fetch.
 */
export function evaluateTargetStateTransition(input: {
  readonly github: GitHubSnooze;
  readonly state: WorkspaceSidebarState;
  readonly currentState: string;
  readonly updatedAt: string | null;
  readonly settings: Pick<SidebarHostValues, "settleOnPrMerged" | "settleOnPrClosed">;
  readonly nowIso: string;
}): GitHubActivityOutcome | null {
  const { github, state, currentState, updatedAt, settings, nowIso } = input;
  const baseline = github.baseline;
  if (!baseline || baseline.prState !== "OPEN") return null;

  const target: GitHubTarget = github.target;
  if (target.kind === "pr" && currentState !== "OPEN") {
    if (currentState === "MERGED") {
      if (settings.settleOnPrMerged && !state.autoSettleDisabled) {
        return { kind: "auto_settle", reason: "pr_merged" };
      }
      return {
        kind: "wake",
        woke: {
          at: updatedAt ?? nowIso,
          reason: "github_pr_state",
          summary: `PR #${target.number} merged`,
          actor: null,
          url: target.url,
        },
      };
    }
    if (currentState === "CLOSED") {
      if (settings.settleOnPrClosed && !state.autoSettleDisabled) {
        return { kind: "auto_settle", reason: "pr_closed" };
      }
      return {
        kind: "wake",
        woke: {
          at: updatedAt ?? nowIso,
          reason: "github_pr_state",
          summary: `PR #${target.number} closed`,
          actor: null,
          url: target.url,
        },
      };
    }
  }

  if (target.kind === "issue" && currentState === "CLOSED") {
    return {
      kind: "wake",
      woke: {
        at: updatedAt ?? nowIso,
        reason: "github_pr_state",
        summary: `Issue #${target.number} closed`,
        actor: null,
        url: target.url,
      },
    };
  }

  return null;
}

/**
 * Pure event-diffing engine: compares fresh Stage-2 PR/Issue detail against the
 * workspace's snooze baseline, applying self + configurable bot filters and
 * returning the highest-signal wake reason (or auto-settle on PR merge/close).
 */
export function evaluateGitHubActivity(input: {
  readonly snooze: WorkspaceSnooze;
  readonly github: GitHubSnooze;
  readonly state: WorkspaceSidebarState;
  readonly detail: TargetDetailSnapshot;
  readonly selfLogin: string | null;
  readonly selfEmails?: ReadonlySet<string>;
  readonly settings: SidebarHostValues;
  readonly nowIso: string;
}): GitHubActivityOutcome {
  const { snooze, github, state, detail, selfLogin, selfEmails, settings, nowIso } = input;
  const baseline = github.baseline;
  if (!baseline) return { kind: "noop" };

  const target: GitHubTarget = github.target;
  const triggers = github.triggers;
  const filterOpts = { selfLogin, selfEmails, settings };

  // 1. PR merged / closed and issue closed handling (interacts with auto-settle rules)
  const stateTransition = evaluateTargetStateTransition({
    github,
    state,
    currentState: detail.state,
    updatedAt: detail.updatedAt,
    settings,
    nowIso,
  });
  if (stateTransition) return stateTransition;

  const snoozedMs = parseMs(snooze.snoozedAt);
  const reviewFloorMs = Math.max(parseMs(baseline.lastReviewAt), snoozedMs);
  const commentFloorMs = Math.max(parseMs(baseline.lastCommentAt), snoozedMs);

  // 2. New PR reviews (from non-self, non-ignored actors)
  const freshReviews = triggers.reviews
    ? detail.reviews
        .filter((r) => parseMs(r.submittedAt) > reviewFloorMs && !isActorIgnored(r.actor, filterOpts))
        .sort((a, b) => parseMs(b.submittedAt) - parseMs(a.submittedAt))
    : [];

  // 3. New comments / review comments
  const freshComments = triggers.comments
    ? detail.comments
        .filter((c) => parseMs(c.createdAt) > commentFloorMs && !isActorIgnored(c.actor, filterOpts))
        .sort((a, b) => parseMs(b.createdAt) - parseMs(a.createdAt))
    : [];

  // Highest-signal priority: CHANGES_REQUESTED > APPROVED > Comments/Review comments > Commits > Checks
  const changesReq = freshReviews.find((r) => r.state === "CHANGES_REQUESTED");
  if (changesReq) {
    return {
      kind: "wake",
      woke: {
        at: changesReq.submittedAt,
        reason: "github_review",
        summary: `Changes requested by ${actorHandle(changesReq.actor)}`,
        actor: changesReq.actor.login,
        url: changesReq.url ?? target.url,
      },
    };
  }

  const approved = freshReviews.find((r) => r.state === "APPROVED");
  if (approved) {
    return {
      kind: "wake",
      woke: {
        at: approved.submittedAt,
        reason: "github_review",
        summary: `Approved by ${actorHandle(approved.actor)}`,
        actor: approved.actor.login,
        url: approved.url ?? target.url,
      },
    };
  }

  if (freshComments.length > 0) {
    const latest = freshComments[0]!;
    const summary =
      freshComments.length === 1
        ? `Comment from ${actorHandle(latest.actor)}`
        : `${freshComments.length} comments (latest ${actorHandle(latest.actor)})`;
    return {
      kind: "wake",
      woke: {
        at: latest.createdAt,
        reason: "github_comment",
        summary,
        actor: latest.actor.login,
        url: latest.url ?? target.url,
      },
    };
  }

  const commentedReview = freshReviews[0];
  if (commentedReview) {
    return {
      kind: "wake",
      woke: {
        at: commentedReview.submittedAt,
        reason: "github_review",
        summary: `Review from ${actorHandle(commentedReview.actor)}`,
        actor: commentedReview.actor.login,
        url: commentedReview.url ?? target.url,
      },
    };
  }

  // 4. New commits pushed to the PR branch (by others)
  if (triggers.commits && target.kind === "pr" && detail.headSha && detail.headSha !== baseline.headSha) {
    const freshCommits = detail.commits
      .filter((c) => c.oid !== baseline.headSha && parseMs(c.committedDate) >= snoozedMs - 60_000)
      .filter((c) => !isActorIgnored(c.actor, filterOpts))
      .sort((a, b) => parseMs(b.committedDate) - parseMs(a.committedDate));

    if (freshCommits.length > 0) {
      const latest = freshCommits[0]!;
      const summary =
        freshCommits.length === 1
          ? `New commit by ${actorHandle(latest.actor)}`
          : `${freshCommits.length} new commits (latest ${actorHandle(latest.actor)})`;
      return {
        kind: "wake",
        woke: {
          at: latest.committedDate,
          reason: "github_commit",
          summary,
          actor: latest.actor.login,
          url: latest.url ?? target.url,
        },
      };
    }
  }

  // 5. Opt-in CI / checks status transition
  if (
    triggers.checks &&
    target.kind === "pr" &&
    detail.checksState !== null &&
    detail.checksState !== baseline.checksState
  ) {
    if (detail.checksState === "failed" || detail.checksState === "passed") {
      return {
        kind: "wake",
        woke: {
          at: detail.updatedAt ?? nowIso,
          reason: "github_checks",
          summary: detail.checksState === "failed" ? "CI checks failed" : "All CI checks passed",
          actor: null,
          url: target.url,
        },
      };
    }
  }

  // 6. Opt-in explicit PR state change (e.g. draft -> ready or reopened)
  if (triggers.prState && detail.state !== baseline.prState) {
    return {
      kind: "wake",
      woke: {
        at: detail.updatedAt ?? nowIso,
        reason: "github_pr_state",
        summary: `${target.kind === "pr" ? "PR" : "Issue"} #${target.number} ${detail.state.toLowerCase()}`,
        actor: null,
        url: target.url,
      },
    };
  }

  return { kind: "noop" };
}
