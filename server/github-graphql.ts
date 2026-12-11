import type { ChecksState } from "../shared/metadata";
import { isSafeHttpsUrl } from "../shared/safe-content";
import type { SidebarHostValues } from "../shared/settings";
import {
  assertAuthMatchesEndpoint,
  type GitHubAuthStore,
  type ResolvedGitHubAuth,
} from "./github-auth";
import { runtimeFetchWithTimeout } from "./runtime-globals";

export interface GitHubRateLimitInfo {
  readonly remaining: number;
  readonly resetAt: string | null;
}

export interface GraphQLCallResult<T> {
  readonly data: T | null;
  readonly rateLimit: GitHubRateLimitInfo | null;
  readonly retryAfterSeconds: number | null;
  readonly error: string | null;
}

export function gqlStr(value: string): string {
  return JSON.stringify(value);
}

export function gqlPositiveInt(value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid GitHub target number: ${String(value)}`);
  }
  return value;
}

export function safeOptionalUrl(value: unknown): string | null {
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

function parseHeaderRateLimit(
  headers: { get(name: string): string | null },
): GitHubRateLimitInfo | null {
  const remainingRaw = headers.get("x-ratelimit-remaining");
  if (!remainingRaw || !/^\d+$/.test(remainingRaw.trim())) return null;
  const remaining = Number(remainingRaw.trim());
  const resetRaw = headers.get("x-ratelimit-reset");
  const resetAt =
    resetRaw && /^\d+$/.test(resetRaw.trim())
      ? new Date(Number(resetRaw.trim()) * 1_000).toISOString()
      : null;
  return { remaining, resetAt };
}

export async function runGraphQL(
  host: string,
  query: string,
  authStore: GitHubAuthStore,
  settings: SidebarHostValues,
): Promise<GraphQLCallResult<Record<string, unknown>>> {
  const execute = async (auth: ResolvedGitHubAuth) => {
    const endpoint = assertAuthMatchesEndpoint(auth, host, settings);
    return runtimeFetchWithTimeout(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${auth.token}`,
        "Content-Type": "application/json",
        "User-Agent": "paseo-sidebar-plugin",
      },
      body: JSON.stringify({ query }),
    });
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
  const headerRateLimit = parseHeaderRateLimit(response.headers);

  if (!response.ok) {
    return {
      data: null,
      rateLimit: headerRateLimit,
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
      rateLimit: headerRateLimit,
      retryAfterSeconds,
      error: "Invalid JSON response from GitHub GraphQL API",
    };
  }

  const rawRate = payload.data?.rateLimit as { remaining?: number; resetAt?: string } | undefined;
  const rateLimit: GitHubRateLimitInfo | null =
    typeof rawRate?.remaining === "number"
      ? { remaining: rawRate.remaining, resetAt: rawRate.resetAt ?? null }
      : headerRateLimit;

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

export interface RepoGroupedItem {
  readonly key: string;
  readonly target: { readonly owner: string; readonly repo: string };
}

export interface RepoGroupedBatchResult<TValue> {
  readonly snapshots: Map<string, TValue>;
  readonly missingKeys: Set<string>;
  readonly rateLimit: GitHubRateLimitInfo | null;
  readonly retryAfterSeconds: number | null;
  readonly error: string | null;
}

/**
 * Shared repo-grouped GraphQL chunk batcher: groups items sharing `(owner, repo)`
 * under a single `repository(...)` alias per chunk and runs chunks with bounded
 * concurrency while aggregating rate-limit and `Retry-After` telemetry.
 */
export async function runRepoGroupedGraphQLBatch<TItem extends RepoGroupedItem, TValue>(input: {
  readonly host: string;
  readonly items: ReadonlyArray<TItem>;
  readonly chunkSize: number;
  readonly concurrency: number;
  readonly aliasPrefix: string;
  readonly authStore: GitHubAuthStore;
  readonly settings: SidebarHostValues;
  readonly defaultError: string;
  readonly extraRootFields?: (chunkIndex: number) => ReadonlyArray<string>;
  readonly buildMemberSelection: (alias: string, item: TItem) => string;
  readonly onChunkData?: (data: Record<string, unknown>, chunkIndex: number) => void;
  readonly extractMemberNode?: (
    data: Record<string, unknown>,
    repoNode: Record<string, Record<string, unknown> | null | undefined> | null | undefined,
    alias: string,
    item: TItem,
    chunkLength: number,
  ) => Record<string, unknown> | null | undefined;
  readonly parseMemberNode: (item: TItem, node: Record<string, unknown>) => TValue | null;
}): Promise<RepoGroupedBatchResult<TValue>> {
  const snapshots = new Map<string, TValue>();
  const missingKeys = new Set<string>();
  let latestRateLimit: GitHubRateLimitInfo | null = null;
  let maxRetryAfter: number | null = null;
  let lastError: string | null = null;

  if (input.items.length === 0) {
    return {
      snapshots,
      missingKeys,
      rateLimit: latestRateLimit,
      retryAfterSeconds: maxRetryAfter,
      error: lastError,
    };
  }

  const chunks: Array<ReadonlyArray<TItem>> = [];
  for (let offset = 0; offset < input.items.length; offset += input.chunkSize) {
    chunks.push(input.items.slice(offset, offset + input.chunkSize));
  }

  let chunkCursor = 0;
  const runChunkWorker = async () => {
    while (chunkCursor < chunks.length) {
      const chunkIndex = chunkCursor++;
      const chunk = chunks[chunkIndex]!;
      const repoGroups: Array<{
        readonly alias: string;
        readonly owner: string;
        readonly repo: string;
        readonly entries: Array<{ readonly alias: string; readonly item: TItem }>;
      }> = [];
      const groupByRepoKey = new Map<string, (typeof repoGroups)[number]>();

      for (let idx = 0; idx < chunk.length; idx += 1) {
        const item = chunk[idx]!;
        const repoKey = `${item.target.owner.toLowerCase()}/${item.target.repo.toLowerCase()}`;
        let group = groupByRepoKey.get(repoKey);
        if (!group) {
          group = {
            alias: `r${repoGroups.length}`,
            owner: item.target.owner,
            repo: item.target.repo,
            entries: [],
          };
          groupByRepoKey.set(repoKey, group);
          repoGroups.push(group);
        }
        group.entries.push({ alias: `${input.aliasPrefix}${idx}`, item });
      }

      const selections = repoGroups.map((group) => {
        const memberSelections = group.entries.map(({ alias, item }) =>
          input.buildMemberSelection(alias, item),
        );
        return `  ${group.alias}: repository(owner: ${gqlStr(group.owner)}, name: ${gqlStr(group.repo)}) {\n${memberSelections.join("\n")}\n  }`;
      });

      const rootFields = ["  rateLimit { remaining resetAt }"];
      const extra = input.extraRootFields?.(chunkIndex) ?? [];
      for (const field of extra) {
        rootFields.push(`  ${field}`);
      }
      const query = `query {\n${rootFields.join("\n")}\n${selections.join("\n")}\n}`;

      const result = await runGraphQL(input.host, query, input.authStore, input.settings);
      if (result.rateLimit) {
        latestRateLimit =
          !latestRateLimit || result.rateLimit.remaining < latestRateLimit.remaining
            ? result.rateLimit
            : latestRateLimit;
      }
      if (result.retryAfterSeconds !== null) {
        maxRetryAfter = Math.max(maxRetryAfter ?? 0, result.retryAfterSeconds);
      }
      if (result.error || !result.data) {
        lastError = result.error ?? input.defaultError;
        continue;
      }

      input.onChunkData?.(result.data, chunkIndex);

      for (const group of repoGroups) {
        const repoNode = result.data[group.alias] as
          | Record<string, Record<string, unknown> | null | undefined>
          | null
          | undefined;
        for (const { alias, item } of group.entries) {
          const node = input.extractMemberNode
            ? input.extractMemberNode(result.data, repoNode, alias, item, chunk.length)
            : repoNode?.[alias];
          if (!node) {
            missingKeys.add(item.key);
            continue;
          }
          const parsed = input.parseMemberNode(item, node);
          if (parsed !== null) {
            snapshots.set(item.key, parsed);
          }
        }
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(input.concurrency, chunks.length) }, () => runChunkWorker()),
  );

  return {
    snapshots,
    missingKeys,
    rateLimit: latestRateLimit,
    retryAfterSeconds: maxRetryAfter,
    error: lastError,
  };
}
