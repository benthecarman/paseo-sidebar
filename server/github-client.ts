import { execCommand } from "@getpaseo/plugin/server";
import { parseGitHubRemoteUrl } from "../shared/github-url";
import type { ChecksState, GitHubTarget } from "../shared/metadata";
import { isSafeHttpsUrl } from "../shared/safe-content";
import type { SidebarHostValues } from "../shared/settings";
import {
  assertAuthMatchesEndpoint,
  type GitHubAuthStore,
  type ResolvedGitHubAuth,
} from "./github-auth";
import { runtimeFetch } from "./runtime-globals";

export interface GitHubRateLimitInfo {
  readonly remaining: number;
  readonly resetAt: string | null;
}

export interface TargetProbeSnapshot {
  readonly target: GitHubTarget;
  readonly state: string;
  readonly isDraft: boolean;
  readonly updatedAt: string | null;
  readonly mergedAt?: string | null;
  readonly closedAt?: string | null;
  readonly headSha: string | null;
  readonly commentsCount: number;
  readonly reviewsCount: number;
  readonly reviewThreadsCount: number;
  readonly checksState: ChecksState | null;
  readonly reviewDecision?: "approved" | "changes_requested" | "pending" | null;
}

export interface GitHubActivityActor {
  readonly login: string | null;
  readonly isBot: boolean;
  readonly email: string | null;
}

export interface GitHubCommentEvent {
  readonly id: string;
  readonly createdAt: string;
  readonly url: string | null;
  readonly actor: GitHubActivityActor;
}

export interface GitHubReviewEvent {
  readonly id: string;
  readonly state: string;
  readonly submittedAt: string;
  readonly url: string | null;
  readonly actor: GitHubActivityActor;
}

export interface GitHubCommitEvent {
  readonly oid: string;
  readonly committedDate: string;
  readonly url: string | null;
  readonly actor: GitHubActivityActor;
}

export interface TargetDetailSnapshot {
  readonly target: GitHubTarget;
  readonly state: string;
  readonly isDraft: boolean;
  readonly updatedAt: string | null;
  readonly mergedAt?: string | null;
  readonly closedAt?: string | null;
  readonly headSha: string | null;
  readonly headRefName?: string | null;
  readonly baseRefName?: string | null;
  readonly checksState: ChecksState | null;
  readonly reviewDecision: "approved" | "changes_requested" | "pending" | null;
  readonly comments: ReadonlyArray<GitHubCommentEvent>;
  readonly reviews: ReadonlyArray<GitHubReviewEvent>;
  readonly commits: ReadonlyArray<GitHubCommitEvent>;
}

export interface BranchPrCandidate {
  readonly number: number;
  readonly url: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft: boolean;
  readonly updatedAt: string;
  readonly headRefOid: string | null;
  readonly headRefName?: string | null;
  readonly baseRefName?: string | null;
  readonly headRepositoryOwner: string | null;
  readonly checksState: ChecksState | null;
  readonly reviewDecision: "approved" | "changes_requested" | "pending" | null;
}

export interface GraphQLCallResult<T> {
  readonly data: T | null;
  readonly rateLimit: GitHubRateLimitInfo | null;
  readonly retryAfterSeconds: number | null;
  readonly error: string | null;
}

function gqlStr(value: string): string {
  return JSON.stringify(value);
}

function gqlPositiveInt(value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid GitHub target number: ${String(value)}`);
  }
  return value;
}

function safeOptionalUrl(value: unknown): string | null {
  return typeof value === "string" && isSafeHttpsUrl(value) ? value : null;
}

export function normalizeRollupState(state: string | null | undefined): ChecksState | null {
  if (!state) return null;
  const upper = state.toUpperCase();
  if (upper === "SUCCESS") return "passed";
  if (upper === "FAILURE" || upper === "ERROR") return "failed";
  if (upper === "PENDING" || upper === "EXPECTED") return "running";
  return null;
}

export function normalizeReviewDecision(
  decision: string | null | undefined,
): "approved" | "changes_requested" | "pending" | null {
  if (!decision) return null;
  const upper = decision.toUpperCase();
  if (upper === "APPROVED") return "approved";
  if (upper === "CHANGES_REQUESTED") return "changes_requested";
  if (upper === "REVIEW_REQUIRED") return "pending";
  return null;
}

function parseActor(raw: unknown): GitHubActivityActor {
  if (!raw || typeof raw !== "object") {
    return { login: null, isBot: false, email: null };
  }
  const obj = raw as {
    __typename?: string;
    login?: string;
    email?: string | null;
    user?: { __typename?: string; login?: string } | null;
  };
  const login = obj.user?.login ?? obj.login ?? null;
  const typeName = obj.user?.__typename ?? obj.__typename;
  const isBot = typeName === "Bot" || (login !== null && login.toLowerCase().endsWith("[bot]"));
  const email = typeof obj.email === "string" && obj.email.trim() ? obj.email.trim().toLowerCase() : null;
  return { login, isBot, email };
}

async function runGraphQL(
  host: string,
  query: string,
  authStore: GitHubAuthStore,
  settings: SidebarHostValues,
): Promise<GraphQLCallResult<Record<string, unknown>>> {
  const execute = async (auth: ResolvedGitHubAuth) => {
    const endpoint = assertAuthMatchesEndpoint(auth, host, settings);
    const response = await runtimeFetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${auth.token}`,
        "Content-Type": "application/json",
        "User-Agent": "paseo-sidebar-plugin",
      },
      body: JSON.stringify({ query }),
    });
    return response;
  };

  const resolved = await authStore.resolveAuthDetailed(host, settings);
  let auth = resolved.auth;
  if (!auth) {
    return {
      data: null,
      rateLimit: null,
      retryAfterSeconds: null,
      error:
        resolved.error ??
        "GitHub authentication unavailable. Run `gh auth login` or set a PAT in plugin settings.",
    };
  }

  let response;
  try {
    response = await execute(auth);
    if (response.status === 401 && auth.source === "gh") {
      authStore.invalidateToken(host);
      auth = await authStore.resolveAuth(host, settings);
      if (auth) response = await execute(auth);
    }
  } catch (error) {
    return {
      data: null,
      rateLimit: null,
      retryAfterSeconds: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const retryAfterRaw = response.headers.get("retry-after");
  const retryAfterSeconds =
    retryAfterRaw && /^\d+$/.test(retryAfterRaw.trim()) ? Number(retryAfterRaw.trim()) : null;

  if (!response.ok) {
    return {
      data: null,
      rateLimit: null,
      retryAfterSeconds,
      error: `GitHub API returned HTTP ${response.status}`,
    };
  }

  let payload: {
    data?: Record<string, unknown>;
    errors?: Array<{ message?: string; type?: string }>;
  };
  try {
    payload = (await response.json()) as typeof payload;
  } catch {
    return {
      data: null,
      rateLimit: null,
      retryAfterSeconds,
      error: "Invalid JSON response from GitHub GraphQL API",
    };
  }

  const rawRate = payload.data?.rateLimit as { remaining?: number; resetAt?: string } | undefined;
  const rateLimit: GitHubRateLimitInfo | null =
    typeof rawRate?.remaining === "number"
      ? { remaining: rawRate.remaining, resetAt: rawRate.resetAt ?? null }
      : null;

  // GitHub GraphQL can return partial data alongside errors for one missing PR.
  // Only fail the whole call if no data came back at all.
  if (!payload.data && payload.errors?.length) {
    return {
      data: null,
      rateLimit,
      retryAfterSeconds,
      error: payload.errors[0]?.message ?? "GitHub GraphQL error",
    };
  }

  return {
    data: payload.data ?? null,
    rateLimit,
    retryAfterSeconds,
    error: payload.errors?.length && !payload.data ? (payload.errors[0]?.message ?? null) : null,
  };
}

/**
 * Stage 1 cheap probe: 1 batched GraphQL query across up to 25 targets on the same host,
 * requesting only scalar fields and totalCount (~1 GraphQL point total).
 */
export async function probeTargetsBatch(
  host: string,
  items: ReadonlyArray<{ readonly key: string; readonly target: GitHubTarget; readonly includeChecks: boolean }>,
  authStore: GitHubAuthStore,
  settings: SidebarHostValues,
): Promise<{
  readonly snapshots: Map<string, TargetProbeSnapshot>;
  readonly missingKeys: Set<string>;
  readonly rateLimit: GitHubRateLimitInfo | null;
  readonly retryAfterSeconds: number | null;
  readonly error: string | null;
}> {
  const snapshots = new Map<string, TargetProbeSnapshot>();
  const missingKeys = new Set<string>();
  let latestRateLimit: GitHubRateLimitInfo | null = null;
  let maxRetryAfter: number | null = null;
  let lastError: string | null = null;

  const CHUNK_SIZE = 25;
  for (let offset = 0; offset < items.length; offset += CHUNK_SIZE) {
    const chunk = items.slice(offset, offset + CHUNK_SIZE);
    const selections = chunk.map((item, idx) => {
      const alias = `t${idx}`;
      const { owner, repo, kind } = item.target;
      const number = gqlPositiveInt(item.target.number);
      if (kind === "issue") {
        return `  ${alias}: repository(owner: ${gqlStr(owner)}, name: ${gqlStr(repo)}) {
    issue(number: ${number}) {
      state
      updatedAt
      comments { totalCount }
    }
  }`;
      }
      const checksSelection = item.includeChecks
        ? `\n      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`
        : "";
      return `  ${alias}: repository(owner: ${gqlStr(owner)}, name: ${gqlStr(repo)}) {
    pullRequest(number: ${number}) {
      state
      isDraft
      updatedAt
      mergedAt
      closedAt
      reviewDecision
      headRefOid
      comments { totalCount }
      reviews { totalCount }
      reviewThreads { totalCount }${checksSelection}
    }
  }`;
    });

    const query = `query {\n  rateLimit { remaining resetAt }\n${selections.join("\n")}\n}`;
    const result = await runGraphQL(host, query, authStore, settings);
    if (result.rateLimit) latestRateLimit = result.rateLimit;
    if (result.retryAfterSeconds !== null) {
      maxRetryAfter = Math.max(maxRetryAfter ?? 0, result.retryAfterSeconds);
    }
    if (result.error || !result.data) {
      lastError = result.error ?? "GitHub probe failed";
      continue;
    }

    for (let idx = 0; idx < chunk.length; idx += 1) {
      const item = chunk[idx]!;
      const repoNode = result.data[`t${idx}`] as
        | { pullRequest?: Record<string, unknown> | null; issue?: Record<string, unknown> | null }
        | null
        | undefined;
      if (item.target.kind === "issue") {
        const issue = repoNode?.issue;
        if (!issue) {
          missingKeys.add(item.key);
          continue;
        }
        snapshots.set(item.key, {
          target: item.target,
          state: String(issue.state ?? "OPEN").toUpperCase(),
          isDraft: false,
          updatedAt: typeof issue.updatedAt === "string" ? issue.updatedAt : null,
          headSha: null,
          commentsCount: Number((issue.comments as { totalCount?: number } | undefined)?.totalCount ?? 0),
          reviewsCount: 0,
          reviewThreadsCount: 0,
          checksState: null,
        });
      } else {
        const pr = repoNode?.pullRequest;
        if (!pr) {
          missingKeys.add(item.key);
          continue;
        }
        const commitNodes = (pr.commits as { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string } | null } }> } | undefined)
          ?.nodes;
        const rollupState = commitNodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
        snapshots.set(item.key, {
          target: item.target,
          state: String(pr.state ?? "OPEN").toUpperCase(),
          isDraft: Boolean(pr.isDraft),
          updatedAt: typeof pr.updatedAt === "string" ? pr.updatedAt : null,
          mergedAt: typeof pr.mergedAt === "string" ? pr.mergedAt : null,
          closedAt: typeof pr.closedAt === "string" ? pr.closedAt : null,
          headSha: typeof pr.headRefOid === "string" ? pr.headRefOid : null,
          commentsCount: Number((pr.comments as { totalCount?: number } | undefined)?.totalCount ?? 0),
          reviewsCount: Number((pr.reviews as { totalCount?: number } | undefined)?.totalCount ?? 0),
          reviewThreadsCount: Number(
            (pr.reviewThreads as { totalCount?: number } | undefined)?.totalCount ?? 0,
          ),
          checksState: normalizeRollupState(rollupState),
          reviewDecision: normalizeReviewDecision(
            typeof pr.reviewDecision === "string" ? pr.reviewDecision : null,
          ),
        });
      }
    }
  }

  return {
    snapshots,
    missingKeys,
    rateLimit: latestRateLimit,
    retryAfterSeconds: maxRetryAfter,
    error: lastError,
  };
}

/**
 * Stage 2 detail fetch: called ONLY on initial baseline capture or when Stage 1 detects a delta.
 */
export async function fetchTargetDetail(
  target: GitHubTarget,
  options: { readonly includeChecks: boolean },
  authStore: GitHubAuthStore,
  settings: SidebarHostValues,
): Promise<GraphQLCallResult<TargetDetailSnapshot>> {
  const { host, owner, repo, kind } = target;
  const number = gqlPositiveInt(target.number);
  const query =
    kind === "issue"
      ? `query {
  rateLimit { remaining resetAt }
  repository(owner: ${gqlStr(owner)}, name: ${gqlStr(repo)}) {
    issue(number: ${number}) {
      state
      updatedAt
      comments(last: 10) {
        nodes { id createdAt url author { __typename login } }
      }
    }
  }
}`
      : `query {
  rateLimit { remaining resetAt }
  repository(owner: ${gqlStr(owner)}, name: ${gqlStr(repo)}) {
    pullRequest(number: ${number}) {
      state
      isDraft
      updatedAt
      mergedAt
      closedAt
      headRefOid
      headRefName
      baseRefName
      reviewDecision
      commits(last: 5) {
        nodes {
          url
          commit {
            oid
            committedDate
            author { email user { __typename login } }
            ${options.includeChecks ? "statusCheckRollup { state }" : ""}
          }
        }
      }
      comments(last: 10) {
        nodes { id createdAt url author { __typename login } }
      }
      reviews(last: 10) {
        nodes { id state submittedAt url author { __typename login } }
      }
      reviewThreads(last: 15) {
        nodes {
          comments(last: 5) {
            nodes { id createdAt url author { __typename login } }
          }
        }
      }
    }
  }
}`;

  const result = await runGraphQL(host, query, authStore, settings);
  if (result.error || !result.data) {
    return {
      data: null,
      rateLimit: result.rateLimit,
      retryAfterSeconds: result.retryAfterSeconds,
      error: result.error ?? "Failed to fetch GitHub target detail",
    };
  }

  const repoNode = result.data.repository as
    | { pullRequest?: Record<string, unknown> | null; issue?: Record<string, unknown> | null }
    | null
    | undefined;

  if (kind === "issue") {
    const issue = repoNode?.issue;
    if (!issue) {
      return {
        data: null,
        rateLimit: result.rateLimit,
        retryAfterSeconds: result.retryAfterSeconds,
        error: `Issue #${number} not found in ${owner}/${repo}`,
      };
    }
    const rawComments =
      (issue.comments as { nodes?: Array<Record<string, unknown>> } | undefined)?.nodes ?? [];
    const comments: GitHubCommentEvent[] = rawComments
      .filter((c) => typeof c.id === "string" && typeof c.createdAt === "string")
      .map((c) => ({
        id: String(c.id),
        createdAt: String(c.createdAt),
        url: safeOptionalUrl(c.url),
        actor: parseActor(c.author),
      }));
    return {
      data: {
        target,
        state: String(issue.state ?? "OPEN").toUpperCase(),
        isDraft: false,
        updatedAt: typeof issue.updatedAt === "string" ? issue.updatedAt : null,
        headSha: null,
        checksState: null,
        reviewDecision: null,
        comments,
        reviews: [],
        commits: [],
      },
      rateLimit: result.rateLimit,
      retryAfterSeconds: result.retryAfterSeconds,
      error: null,
    };
  }

  const pr = repoNode?.pullRequest;
  if (!pr) {
    return {
      data: null,
      rateLimit: result.rateLimit,
      retryAfterSeconds: result.retryAfterSeconds,
      error: `PR #${number} not found in ${owner}/${repo}`,
    };
  }

  const comments: GitHubCommentEvent[] = [];
  const rawIssueComments =
    (pr.comments as { nodes?: Array<Record<string, unknown>> } | undefined)?.nodes ?? [];
  for (const c of rawIssueComments) {
    if (typeof c.id === "string" && typeof c.createdAt === "string") {
      comments.push({
        id: c.id,
        createdAt: c.createdAt,
        url: safeOptionalUrl(c.url),
        actor: parseActor(c.author),
      });
    }
  }
  const rawThreads =
    (
      pr.reviewThreads as
        | { nodes?: Array<{ comments?: { nodes?: Array<Record<string, unknown>> } }> }
        | undefined
    )?.nodes ?? [];
  for (const thread of rawThreads) {
    const threadComments = thread.comments?.nodes ?? [];
    for (const c of threadComments) {
      if (typeof c.id === "string" && typeof c.createdAt === "string") {
        comments.push({
          id: c.id,
          createdAt: c.createdAt,
          url: safeOptionalUrl(c.url),
          actor: parseActor(c.author),
        });
      }
    }
  }

  const rawReviews =
    (pr.reviews as { nodes?: Array<Record<string, unknown>> } | undefined)?.nodes ?? [];
  const reviews: GitHubReviewEvent[] = rawReviews
    .filter((r) => typeof r.id === "string" && typeof r.submittedAt === "string")
    .map((r) => ({
      id: String(r.id),
      state: String(r.state ?? "COMMENTED").toUpperCase(),
      submittedAt: String(r.submittedAt),
      url: safeOptionalUrl(r.url),
      actor: parseActor(r.author),
    }));

  const rawCommits =
    (
      pr.commits as
        | {
            nodes?: Array<{
              url?: string;
              commit?: {
                oid?: string;
                committedDate?: string;
                author?: unknown;
                statusCheckRollup?: { state?: string } | null;
              };
            }>;
          }
        | undefined
    )?.nodes ?? [];

  const commits: GitHubCommitEvent[] = [];
  let checksState: ChecksState | null = null;
  for (const node of rawCommits) {
    const commit = node.commit;
    if (!commit?.oid || !commit.committedDate) continue;
    if (commit.statusCheckRollup?.state) {
      checksState = normalizeRollupState(commit.statusCheckRollup.state);
    }
    commits.push({
      oid: commit.oid,
      committedDate: commit.committedDate,
      url: safeOptionalUrl(node.url),
      actor: parseActor(commit.author),
    });
  }

  return {
    data: {
      target,
      state: String(pr.state ?? "OPEN").toUpperCase(),
      isDraft: Boolean(pr.isDraft),
      updatedAt: typeof pr.updatedAt === "string" ? pr.updatedAt : null,
      mergedAt: typeof pr.mergedAt === "string" ? pr.mergedAt : null,
      closedAt: typeof pr.closedAt === "string" ? pr.closedAt : null,
      headSha: typeof pr.headRefOid === "string" ? pr.headRefOid : null,
      headRefName: typeof pr.headRefName === "string" ? pr.headRefName : null,
      baseRefName: typeof pr.baseRefName === "string" ? pr.baseRefName : null,
      checksState,
      reviewDecision: normalizeReviewDecision(
        typeof pr.reviewDecision === "string" ? pr.reviewDecision : null,
      ),
      comments,
      reviews,
      commits,
    },
    rateLimit: result.rateLimit,
    retryAfterSeconds: result.retryAfterSeconds,
    error: null,
  };
}

/**
 * Pure selector implementing the getpaseo/paseo#11644 fix:
 * Prefer an OPEN PR across checkout-owned head owners (primary remote owner,
 * base repo owner, and other configured non-ephemeral remotes on the same host)
 * so a closed fork-head PR never masks an open upstream-head PR (or vice versa).
 * Keeps primary-owner precedence when multiple owners have an OPEN PR, and
 * ignores unrelated strangers' forks.
 */
export function selectPreferredBranchPr(
  candidates: ReadonlyArray<BranchPrCandidate>,
  options: {
    readonly primaryOwner: string | null;
    readonly allowedOwners: ReadonlySet<string>;
  },
): BranchPrCandidate | null {
  const primary = options.primaryOwner?.toLowerCase() ?? null;
  const eligible = candidates.filter((candidate) => {
    const owner = candidate.headRepositoryOwner?.toLowerCase() ?? null;
    if (!owner) return false;
    return options.allowedOwners.has(owner);
  });
  if (eligible.length === 0) return null;

  const byRecency = (a: BranchPrCandidate, b: BranchPrCandidate) =>
    Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.number - a.number;

  const openCandidates = eligible.filter((c) => c.state === "OPEN");
  if (openCandidates.length > 0) {
    if (primary) {
      const primaryOpen = openCandidates
        .filter((c) => c.headRepositoryOwner?.toLowerCase() === primary)
        .sort(byRecency);
      if (primaryOpen[0]) return primaryOpen[0];
    }
    return openCandidates.sort(byRecency)[0] ?? null;
  }

  // No open PRs: prefer primary owner's most recent merged/closed PR, else any allowed owner's.
  if (primary) {
    const primaryClosed = eligible
      .filter((c) => c.headRepositoryOwner?.toLowerCase() === primary)
      .sort(byRecency);
    if (primaryClosed[0]) return primaryClosed[0];
  }
  return eligible.sort(byRecency)[0] ?? null;
}

/**
 * Parse `git remote -v` output and return all non-ephemeral remote owners on `targetHost`,
 * ignoring Paseo's temporary `paseo-pr-*` review remotes.
 */
export function extractCheckoutGitHubRemotes(
  gitRemoteOutput: string,
  targetHost: string,
): {
  readonly remotes: Map<string, { readonly host: string; readonly owner: string; readonly repo: string }>;
  readonly allowedOwners: Set<string>;
} {
  const normalizedHost = targetHost.toLowerCase().replace(/\.$/, "");
  const remotes = new Map<string, { host: string; owner: string; repo: string }>();
  const allowedOwners = new Set<string>();

  for (const line of gitRemoteOutput.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
    if (!match) continue;
    const [, remoteName, remoteUrl] = match;
    if (!remoteName || !remoteUrl) continue;
    if (remoteName.startsWith("paseo-pr-")) continue;
    const parsed = parseGitHubRemoteUrl(remoteUrl);
    if (!parsed || parsed.host !== normalizedHost) continue;
    if (!remotes.has(remoteName)) {
      remotes.set(remoteName, parsed);
    }
    allowedOwners.add(parsed.owner);
  }

  return { remotes, allowedOwners };
}

interface BranchLookupCacheEntry {
  readonly resolvedAtMs: number;
  readonly pr: BranchPrCandidate | null;
}

interface CheckoutRemotesCacheEntry {
  readonly resolvedAtMs: number;
  readonly primaryOwner: string;
  readonly allowedOwners: ReadonlySet<string>;
}

const BRANCH_LOOKUP_CACHE_TTL_MS = 10 * 60_000;
const MAX_BRANCH_CACHE_ENTRIES = 128;

function setBoundedTimedEntry<T extends { readonly resolvedAtMs: number }>(
  map: Map<string, T>,
  key: string,
  value: T,
  nowMs: number,
  ttlMs: number,
  maxEntries: number,
): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= maxEntries) return;
  for (const [k, entry] of map) {
    if (nowMs - entry.resolvedAtMs >= ttlMs) {
      map.delete(k);
    }
  }
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export class BranchPrResolver {
  private readonly cache = new Map<string, BranchLookupCacheEntry>();
  private readonly inFlight = new Map<string, Promise<BranchPrCandidate | null>>();
  private readonly remotesCache = new Map<string, CheckoutRemotesCacheEntry>();

  clearForWorkspace(workspaceId: string): void {
    const prefix = `${workspaceId}:`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
    for (const key of this.inFlight.keys()) {
      if (key.startsWith(prefix)) this.inFlight.delete(key);
    }
  }

  private async resolveCheckoutOwners(
    cwd: string,
    host: string,
    baseOwner: string,
    nowMs: number,
  ): Promise<{ readonly primaryOwner: string; readonly allowedOwners: ReadonlySet<string> }> {
    const normalizedBase = baseOwner.toLowerCase();
    const remotesKey = `${cwd}:${host.toLowerCase()}:${normalizedBase}`;
    const cached = this.remotesCache.get(remotesKey);
    if (cached && nowMs - cached.resolvedAtMs < BRANCH_LOOKUP_CACHE_TTL_MS) {
      return cached;
    }

    const allowedOwners = new Set<string>([normalizedBase]);
    let primaryOwner = normalizedBase;
    try {
      const { stdout } = await execCommand("git", ["remote", "-v"], {
        cwd,
        timeout: 5_000,
      });
      const { remotes, allowedOwners: remoteOwners } = extractCheckoutGitHubRemotes(stdout, host);
      for (const owner of remoteOwners) allowedOwners.add(owner);
      primaryOwner = remotes.get("origin")?.owner ?? normalizedBase;
    } catch {
      primaryOwner = normalizedBase;
    }

    const entry: CheckoutRemotesCacheEntry = {
      resolvedAtMs: nowMs,
      primaryOwner,
      allowedOwners,
    };
    setBoundedTimedEntry(
      this.remotesCache,
      remotesKey,
      entry,
      nowMs,
      BRANCH_LOOKUP_CACHE_TTL_MS,
      MAX_BRANCH_CACHE_ENTRIES,
    );
    return entry;
  }

  /**
   * Look up the preferred PR for a branch on the base repository, guarding against #11644.
   * Queries OPEN PRs separately from CLOSED/MERGED PRs before slicing so >20 closed attempts
   * can never push an open PR out of the window.
   */
  async resolvePreferredPr(input: {
    readonly workspaceId: string;
    readonly cwd: string;
    readonly branch: string;
    readonly host: string;
    readonly baseOwner: string;
    readonly baseRepo: string;
    readonly closedPrNumber?: number | null;
    readonly forceRefresh?: boolean;
    readonly authStore: GitHubAuthStore;
    readonly settings: SidebarHostValues;
    readonly nowMs?: number;
  }): Promise<BranchPrCandidate | null> {
    const nowMs = input.nowMs ?? Date.now();
    const cacheKey = `${input.workspaceId}:${input.branch}:${input.closedPrNumber ?? "none"}`;
    const cached = this.cache.get(cacheKey);
    if (!input.forceRefresh && cached && nowMs - cached.resolvedAtMs < BRANCH_LOOKUP_CACHE_TTL_MS) {
      return cached.pr;
    }

    const existing = this.inFlight.get(cacheKey);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      const { primaryOwner, allowedOwners } = await this.resolveCheckoutOwners(
        input.cwd,
        input.host,
        input.baseOwner,
        nowMs,
      );

      const prFields = `number url state isDraft updatedAt headRefOid headRefName baseRefName reviewDecision headRepositoryOwner { login } commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;
      const query = `query {
  rateLimit { remaining resetAt }
  repository(owner: ${gqlStr(input.baseOwner)}, name: ${gqlStr(input.baseRepo)}) {
    openPrs: pullRequests(headRefName: ${gqlStr(input.branch)}, states: [OPEN], last: 20) {
      nodes { ${prFields} }
    }
    closedPrs: pullRequests(headRefName: ${gqlStr(input.branch)}, states: [MERGED, CLOSED], last: 20) {
      nodes { ${prFields} }
    }
  }
}`;

      const result = await runGraphQL(input.host, query, input.authStore, input.settings);
      if (result.error || !result.data) {
        return null;
      }

      const repoNode = result.data.repository as
        | {
            openPrs?: { nodes?: Array<Record<string, unknown>> };
            closedPrs?: { nodes?: Array<Record<string, unknown>> };
          }
        | null
        | undefined;

      const rawNodes = [
        ...(repoNode?.openPrs?.nodes ?? []),
        ...(repoNode?.closedPrs?.nodes ?? []),
      ];

      const candidates: BranchPrCandidate[] = [];
      for (const node of rawNodes) {
        const number = Number(node.number);
        const url = safeOptionalUrl(node.url);
        const state = String(node.state ?? "").toUpperCase();
        if (
          !Number.isInteger(number) ||
          number <= 0 ||
          !url ||
          (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED")
        ) {
          continue;
        }
        const commitNodes = (
          node.commits as
            | { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string } | null } }> }
            | undefined
        )?.nodes;
        const rollup = commitNodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
        const headOwner =
          (node.headRepositoryOwner as { login?: string } | null | undefined)?.login ?? null;
        candidates.push({
          number,
          url,
          state,
          isDraft: Boolean(node.isDraft),
          updatedAt: typeof node.updatedAt === "string" ? node.updatedAt : "",
          headRefOid: typeof node.headRefOid === "string" ? node.headRefOid : null,
          headRefName: typeof node.headRefName === "string" ? node.headRefName : null,
          baseRefName: typeof node.baseRefName === "string" ? node.baseRefName : null,
          headRepositoryOwner: headOwner,
          checksState: normalizeRollupState(rollup),
          reviewDecision: normalizeReviewDecision(
            typeof node.reviewDecision === "string" ? node.reviewDecision : null,
          ),
        });
      }

      const selected = selectPreferredBranchPr(candidates, { primaryOwner, allowedOwners });
      setBoundedTimedEntry(
        this.cache,
        cacheKey,
        { resolvedAtMs: nowMs, pr: selected },
        nowMs,
        BRANCH_LOOKUP_CACHE_TTL_MS,
        MAX_BRANCH_CACHE_ENTRIES,
      );
      return selected;
    })().finally(() => {
      if (this.inFlight.get(cacheKey) === promise) {
        this.inFlight.delete(cacheKey);
      }
    });

    this.inFlight.set(cacheKey, promise);
    return promise;
  }
}

export interface PrMergeInfo {
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly headRefName: string | null;
  readonly baseRefName: string | null;
  readonly headRefOid: string | null;
}

/**
 * Lightweight fresh lookup of a pull request's merge state and head/base refs,
 * used by worktree auto-archive to verify squash/rebase merges by exact HEAD SHA.
 */
export async function fetchPrMergeInfo(
  target: Pick<GitHubTarget, "host" | "owner" | "repo" | "number">,
  authStore: GitHubAuthStore,
  settings: SidebarHostValues,
): Promise<PrMergeInfo | null> {
  const number = gqlPositiveInt(target.number);
  const query = `query {
  rateLimit { remaining resetAt }
  repository(owner: ${gqlStr(target.owner)}, name: ${gqlStr(target.repo)}) {
    pullRequest(number: ${number}) {
      state
      headRefName
      baseRefName
      headRefOid
    }
  }
}`;
  const result = await runGraphQL(target.host, query, authStore, settings);
  if (result.error || !result.data) return null;
  const repoNode = result.data.repository as
    | { pullRequest?: Record<string, unknown> | null }
    | null
    | undefined;
  const pr = repoNode?.pullRequest;
  if (!pr) return null;
  const state = String(pr.state ?? "").toUpperCase();
  if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") return null;
  return {
    state,
    headRefName: typeof pr.headRefName === "string" ? pr.headRefName : null,
    baseRefName: typeof pr.baseRefName === "string" ? pr.baseRefName : null,
    headRefOid: typeof pr.headRefOid === "string" ? pr.headRefOid : null,
  };
}
