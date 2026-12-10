import type { ChecksState, GitHubTarget, WorkspacePrSummary } from "../shared/metadata";
import { isSafeHttpsUrl } from "../shared/safe-content";

interface RuntimeCheck {
  readonly status?: string;
}

export interface PaseoRuntimePullRequest {
  readonly number?: number;
  readonly url: string;
  readonly title?: string;
  readonly state: string;
  readonly isMerged: boolean;
  readonly isDraft?: boolean;
  readonly checks?: ReadonlyArray<RuntimeCheck>;
  readonly checksStatus?: "none" | "pending" | "success" | "failure";
  readonly reviewDecision?: "approved" | "changes_requested" | "pending" | null;
  readonly repoOwner?: string;
  readonly repoName?: string;
}

/**
 * Derive Paseo's exact 3-state CI summary ("passed" | "failed" | "running" | null)
 * without storing per-check completed/total counts that churn metadata on every CI step.
 */
export function deriveChecksState(pr: Pick<PaseoRuntimePullRequest, "checks" | "checksStatus">): ChecksState | null {
  const checks = pr.checks;
  if (checks && checks.length > 0) {
    let hasFailure = false;
    let hasPending = false;
    let hasSuccess = false;
    for (const check of checks) {
      if (check.status === "failure" || check.status === "cancelled") hasFailure = true;
      else if (check.status === "pending") hasPending = true;
      else if (check.status === "success") hasSuccess = true;
    }
    if (hasFailure) return "failed";
    if (hasPending) return "running";
    if (hasSuccess) return "passed";
    return null;
  }

  if (pr.checksStatus === "failure") return "failed";
  if (pr.checksStatus === "pending") return "running";
  if (pr.checksStatus === "success") return "passed";
  return null;
}

export function extractPrNumberFromUrl(url: string): number | null {
  const match = /\/pull\/(\d+)\b/.exec(url);
  if (!match?.[1]) return null;
  const num = Number(match[1]);
  return Number.isInteger(num) && num > 0 ? num : null;
}

export function normalizeRuntimePrSummary(
  pr: PaseoRuntimePullRequest | null | undefined,
): WorkspacePrSummary | null {
  if (!pr) return null;
  const number = pr.number ?? extractPrNumberFromUrl(pr.url);
  if (!number || !pr.url || !isSafeHttpsUrl(pr.url)) return null;

  return {
    number,
    url: pr.url,
    state: pr.state.toUpperCase(),
    isDraft: Boolean(pr.isDraft),
    isMerged: Boolean(pr.isMerged),
    checksState: deriveChecksState(pr),
    reviewDecision: pr.reviewDecision ?? null,
    repoOwner: pr.repoOwner ?? null,
    repoName: pr.repoName ?? null,
    isManualOverride: false,
    stateChangedAt: null,
  };
}

export interface GitHubPrStatusSnapshot {
  readonly state: string;
  readonly isDraft: boolean;
  readonly updatedAt: string | null;
  readonly mergedAt?: string | null;
  readonly closedAt?: string | null;
  readonly checksState: ChecksState | null;
  readonly reviewDecision?: "approved" | "changes_requested" | "pending" | null;
}

export function doesPrSummaryMatchTarget(
  summary: WorkspacePrSummary | null,
  target: GitHubTarget,
): boolean {
  return (
    summary !== null &&
    summary.isManualOverride &&
    summary.url === target.url &&
    summary.number === target.number
  );
}

export function buildPlaceholderManualPrSummary(target: GitHubTarget): WorkspacePrSummary {
  return {
    number: target.number,
    url: target.url,
    state: "OPEN",
    isDraft: false,
    isMerged: false,
    checksState: null,
    reviewDecision: null,
    repoOwner: target.owner,
    repoName: target.repo,
    isManualOverride: true,
    stateChangedAt: null,
  };
}

export function buildManualPrSummary(
  target: GitHubTarget,
  snapshot: GitHubPrStatusSnapshot,
  fallbackNowIso?: string,
): WorkspacePrSummary {
  const state = snapshot.state.toUpperCase();
  const isMerged = state === "MERGED";
  const stateChangedAt = isMerged
    ? (snapshot.mergedAt ?? snapshot.closedAt ?? snapshot.updatedAt ?? fallbackNowIso ?? null)
    : state === "CLOSED"
      ? (snapshot.closedAt ?? snapshot.updatedAt ?? fallbackNowIso ?? null)
      : null;

  return {
    number: target.number,
    url: target.url,
    state,
    isDraft: state === "OPEN" ? Boolean(snapshot.isDraft) : false,
    isMerged,
    checksState: snapshot.checksState ?? null,
    reviewDecision: snapshot.reviewDecision ?? null,
    repoOwner: target.owner,
    repoName: target.repo,
    isManualOverride: true,
    stateChangedAt,
  };
}
