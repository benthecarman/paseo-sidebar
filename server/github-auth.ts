import { execCommand } from "@getpaseo/plugin/server";
import { normalizeGitHubHost } from "../shared/github-url";
import type { SidebarHostValues } from "../shared/settings";
import { setBoundedMapEntry } from "./async-utils";
import { runtimeFetchWithTimeout } from "./runtime-globals";

export interface ResolvedGitHubAuth {
  readonly host: string;
  readonly token: string;
  readonly source: "pat" | "gh";
}

export interface GitHubAuthResolution {
  readonly auth: ResolvedGitHubAuth | null;
  readonly error: string | null;
}

export interface GitHubAuthCheckResult {
  readonly ok: boolean;
  readonly login: string | null;
  readonly source: "pat" | "gh" | "none";
  readonly rateLimitRemaining: number | null;
  readonly rateLimitResetAt: string | null;
  readonly error: string | null;
}

export function resolveConfiguredPatHost(
  settings: Pick<SidebarHostValues, "githubHost">,
): string | null {
  return normalizeGitHubHost(settings.githubHost.trim() || "github.com");
}

const ALWAYS_STRIPPED_GH_ENV_KEYS = new Set([
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_HOST",
]);

const NON_DOTCOM_STRIPPED_GH_ENV_KEYS = new Set([
  ...ALWAYS_STRIPPED_GH_ENV_KEYS,
  "GH_TOKEN",
  "GITHUB_TOKEN",
]);

/**
 * Build a sanitized environment for `gh auth token --hostname <host>` so ambient
 * enterprise tokens (`GH_ENTERPRISE_TOKEN` / `GITHUB_ENTERPRISE_TOKEN`) in the
 * daemon environment cannot be returned for an arbitrary workspace-supplied host.
 */
export function buildScopedGhAuthEnv(
  targetHost: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const normalizedHost = normalizeGitHubHost(targetHost);
  const blocked =
    normalizedHost === "github.com"
      ? ALWAYS_STRIPPED_GH_ENV_KEYS
      : NON_DOTCOM_STRIPPED_GH_ENV_KEYS;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (blocked.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  env.GH_PROMPT_DISABLED = "1";
  return env;
}

export function graphqlEndpointForHost(host: string): string {
  const normalized = normalizeGitHubHost(host);
  if (!normalized) {
    throw new Error(`Invalid GitHub host "${host}"`);
  }
  if (normalized === "github.com") return "https://api.github.com/graphql";
  return `https://${normalized}/api/graphql`;
}

/**
 * Defense-in-depth check called right before attaching a Bearer token to a GraphQL request.
 * Guarantees the resolved credential and endpoint match the requested host, and that a
 * configured PAT can never leave its bound `settings.githubHost`.
 */
export function assertAuthMatchesEndpoint(
  auth: ResolvedGitHubAuth,
  targetHost: string,
  settings: Pick<SidebarHostValues, "githubHost">,
): string {
  const normalizedTarget = normalizeGitHubHost(targetHost);
  const normalizedAuthHost = normalizeGitHubHost(auth.host);
  if (!normalizedTarget || !normalizedAuthHost || normalizedAuthHost !== normalizedTarget) {
    throw new Error(
      `Refusing to send GitHub credentials: target host "${targetHost}" does not match credential host "${auth.host}".`,
    );
  }
  if (auth.source === "pat") {
    const configuredHost = resolveConfiguredPatHost(settings);
    if (!configuredHost || normalizedTarget !== configuredHost) {
      throw new Error(
        `Configured GitHub token is scoped to ${configuredHost ?? "(invalid host)"} and cannot be used for ${normalizedTarget}.`,
      );
    }
  }
  const endpoint = graphqlEndpointForHost(normalizedTarget);
  const parsed = new URL(endpoint);
  const expectedApiHost = normalizedTarget === "github.com" ? "api.github.com" : normalizedTarget;
  if (parsed.protocol !== "https:" || parsed.hostname !== expectedApiHost) {
    throw new Error(`Unexpected GraphQL endpoint origin for host "${normalizedTarget}".`);
  }
  return endpoint;
}

const MAX_CACHED_GIT_EMAILS = 128;
const GH_TOKEN_FAILURE_TTL_MS = 60_000;

export class GitHubAuthStore {
  private readonly ghTokensByHost = new Map<string, string>();
  private readonly ghTokenFailureByHost = new Map<
    string,
    { readonly failedAtMs: number; readonly error: string }
  >();
  private readonly ghTokenInFlight = new Map<string, Promise<GitHubAuthResolution>>();
  private readonly viewerLoginByHost = new Map<string, string>();
  private readonly viewerLoginInFlight = new Map<string, Promise<string | null>>();
  private readonly gitEmailsByCwd = new Map<string, string | null>();
  private readonly gitEmailInFlight = new Map<string, Promise<string | null>>();
  private lastPat = "";
  private lastPatHost = "github.com";

  updateSettings(settings: SidebarHostValues): void {
    const trimmedPat = settings.githubToken.trim();
    const trimmedHost = settings.githubHost.trim().toLowerCase() || "github.com";
    if (trimmedPat !== this.lastPat || trimmedHost !== this.lastPatHost) {
      this.lastPat = trimmedPat;
      this.lastPatHost = trimmedHost;
      this.viewerLoginByHost.clear();
      this.viewerLoginInFlight.clear();
      this.ghTokenFailureByHost.clear();
    }
  }

  invalidateToken(host: string): void {
    const key = normalizeGitHubHost(host) ?? host.toLowerCase();
    this.ghTokensByHost.delete(key);
    this.ghTokenFailureByHost.delete(key);
    this.ghTokenInFlight.delete(key);
    this.viewerLoginByHost.delete(key);
    this.viewerLoginInFlight.delete(key);
  }

  getCachedSelfLogin(host: string): string | null {
    const normalizedHost = normalizeGitHubHost(host);
    if (!normalizedHost) return null;
    return this.viewerLoginByHost.get(normalizedHost) ?? null;
  }

  setCachedSelfLogin(host: string, login: string | null | undefined): void {
    const normalizedHost = normalizeGitHubHost(host);
    const trimmed = login?.trim().toLowerCase();
    if (!normalizedHost || !trimmed) return;
    this.viewerLoginByHost.set(normalizedHost, trimmed);
  }

  async resolveAuthDetailed(
    host: string,
    settings: SidebarHostValues,
  ): Promise<GitHubAuthResolution> {
    const normalizedHost = normalizeGitHubHost(host);
    if (!normalizedHost) {
      return {
        auth: null,
        error: `Invalid GitHub host "${host}".`,
      };
    }

    const pat = settings.githubToken.trim();
    if (pat) {
      const configuredHost = resolveConfiguredPatHost(settings);
      if (!configuredHost) {
        return {
          auth: null,
          error: "Configured GitHub host is invalid. Update GitHub PAT host in plugin settings.",
        };
      }
      if (normalizedHost !== configuredHost) {
        return {
          auth: null,
          error: `Configured GitHub token is scoped to ${configuredHost} and cannot be used for ${normalizedHost}.`,
        };
      }
      return {
        auth: { host: configuredHost, token: pat, source: "pat" },
        error: null,
      };
    }

    const cached = this.ghTokensByHost.get(normalizedHost);
    if (cached) {
      return {
        auth: { host: normalizedHost, token: cached, source: "gh" },
        error: null,
      };
    }

    const cachedFailure = this.ghTokenFailureByHost.get(normalizedHost);
    if (cachedFailure && Date.now() - cachedFailure.failedAtMs < GH_TOKEN_FAILURE_TTL_MS) {
      return {
        auth: null,
        error: cachedFailure.error,
      };
    }

    const inFlight = this.ghTokenInFlight.get(normalizedHost);
    if (inFlight) {
      return inFlight;
    }

    const promise: Promise<GitHubAuthResolution> = (async (): Promise<GitHubAuthResolution> => {
      try {
        const { stdout } = await execCommand(
          "gh",
          ["auth", "token", "--hostname", normalizedHost],
          {
            env: buildScopedGhAuthEnv(normalizedHost),
            timeout: 10_000,
          },
        );
        const token = stdout.trim();
        if (!token) {
          const error = `No GitHub token found for ${normalizedHost}. Run \`gh auth login --hostname ${normalizedHost}\` or configure a PAT.`;
          this.ghTokenFailureByHost.set(normalizedHost, { failedAtMs: Date.now(), error });
          return {
            auth: null,
            error,
          };
        }
        this.ghTokenFailureByHost.delete(normalizedHost);
        this.ghTokensByHost.set(normalizedHost, token);
        return {
          auth: { host: normalizedHost, token, source: "gh" },
          error: null,
        };
      } catch {
        const error = `No GitHub token found for ${normalizedHost}. Run \`gh auth login --hostname ${normalizedHost}\` or configure a PAT.`;
        this.ghTokenFailureByHost.set(normalizedHost, { failedAtMs: Date.now(), error });
        return {
          auth: null,
          error,
        };
      }
    })().finally(() => {
      if (this.ghTokenInFlight.get(normalizedHost) === promise) {
        this.ghTokenInFlight.delete(normalizedHost);
      }
    });

    this.ghTokenInFlight.set(normalizedHost, promise);
    return promise;
  }

  async resolveAuth(host: string, settings: SidebarHostValues): Promise<ResolvedGitHubAuth | null> {
    const resolved = await this.resolveAuthDetailed(host, settings);
    return resolved.auth;
  }

  async resolveSelfLogin(host: string, settings: SidebarHostValues): Promise<string | null> {
    const normalizedHost = normalizeGitHubHost(host);
    if (!normalizedHost) return null;
    const cached = this.viewerLoginByHost.get(normalizedHost);
    if (cached) return cached;

    const inFlight = this.viewerLoginInFlight.get(normalizedHost);
    if (inFlight) return inFlight;

    const promise = (async () => {
      const auth = await this.resolveAuth(normalizedHost, settings);
      if (!auth) return null;

      const check = await this.queryViewer(auth, settings);
      if (check.ok && check.login) {
        const normalizedLogin = check.login.toLowerCase();
        this.viewerLoginByHost.set(normalizedHost, normalizedLogin);
        return normalizedLogin;
      }
      return null;
    })().finally(() => {
      if (this.viewerLoginInFlight.get(normalizedHost) === promise) {
        this.viewerLoginInFlight.delete(normalizedHost);
      }
    });

    this.viewerLoginInFlight.set(normalizedHost, promise);
    return promise;
  }

  async resolveGitEmail(cwd: string): Promise<string | null> {
    if (this.gitEmailsByCwd.has(cwd)) {
      const value = this.gitEmailsByCwd.get(cwd) ?? null;
      // Refresh LRU insertion order.
      this.gitEmailsByCwd.delete(cwd);
      this.gitEmailsByCwd.set(cwd, value);
      return value;
    }
    const inFlight = this.gitEmailInFlight.get(cwd);
    if (inFlight) return inFlight;

    const promise = (async () => {
      try {
        const { stdout } = await execCommand("git", ["config", "user.email"], {
          cwd,
          timeout: 5_000,
        });
        const email = stdout.trim().toLowerCase() || null;
        this.setBoundedGitEmail(cwd, email);
        return email;
      } catch {
        this.setBoundedGitEmail(cwd, null);
        return null;
      }
    })().finally(() => {
      if (this.gitEmailInFlight.get(cwd) === promise) {
        this.gitEmailInFlight.delete(cwd);
      }
    });

    this.gitEmailInFlight.set(cwd, promise);
    return promise;
  }

  private setBoundedGitEmail(cwd: string, email: string | null): void {
    setBoundedMapEntry(this.gitEmailsByCwd, cwd, email, MAX_CACHED_GIT_EMAILS);
  }

  async checkAuth(host: string, settings: SidebarHostValues): Promise<GitHubAuthCheckResult> {
    const normalizedHost = normalizeGitHubHost(host);
    if (!normalizedHost) {
      return {
        ok: false,
        login: null,
        source: "none",
        rateLimitRemaining: null,
        rateLimitResetAt: null,
        error: `Invalid GitHub host "${host}".`,
      };
    }

    // Explicit user auth check always bypasses any negative `gh auth token` cache.
    this.ghTokenFailureByHost.delete(normalizedHost);
    const resolved = await this.resolveAuthDetailed(normalizedHost, settings);
    const auth = resolved.auth;
    if (!auth) {
      return {
        ok: false,
        login: null,
        source: "none",
        rateLimitRemaining: null,
        rateLimitResetAt: null,
        error:
          resolved.error ??
          "No GitHub token found. Run `gh auth login` on this host or configure a PAT.",
      };
    }

    const result = await this.queryViewer(auth, settings);
    if (!result.ok && auth.source === "gh" && result.status === 401) {
      this.invalidateToken(normalizedHost);
      const refreshed = await this.resolveAuth(normalizedHost, settings);
      if (refreshed) {
        const retry = await this.queryViewer(refreshed, settings);
        if (retry.ok && retry.login) {
          this.viewerLoginByHost.set(normalizedHost, retry.login.toLowerCase());
        }
        return {
          ok: retry.ok,
          login: retry.login,
          source: refreshed.source,
          rateLimitRemaining: retry.rateLimitRemaining,
          rateLimitResetAt: retry.rateLimitResetAt,
          error: retry.error,
        };
      }
    }

    if (result.ok && result.login) {
      this.viewerLoginByHost.set(normalizedHost, result.login.toLowerCase());
    }
    return {
      ok: result.ok,
      login: result.login,
      source: auth.source,
      rateLimitRemaining: result.rateLimitRemaining,
      rateLimitResetAt: result.rateLimitResetAt,
      error: result.error,
    };
  }

  private async queryViewer(
    auth: ResolvedGitHubAuth,
    settings: SidebarHostValues,
  ): Promise<{
    ok: boolean;
    status: number;
    login: string | null;
    rateLimitRemaining: number | null;
    rateLimitResetAt: string | null;
    error: string | null;
  }> {
    try {
      const endpoint = assertAuthMatchesEndpoint(auth, auth.host, settings);
      const response = await runtimeFetchWithTimeout(endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${auth.token}`,
          "Content-Type": "application/json",
          "User-Agent": "paseo-sidebar-plugin",
        },
        body: JSON.stringify({
          query: "query { viewer { login } rateLimit { remaining resetAt } }",
        }),
      });
      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          login: null,
          rateLimitRemaining: null,
          rateLimitResetAt: null,
          error: `GitHub API returned HTTP ${response.status}`,
        };
      }
      const payload = (await response.json()) as {
        data?: {
          viewer?: { login?: string };
          rateLimit?: { remaining?: number; resetAt?: string };
        };
        errors?: Array<{ message?: string }>;
      };
      if (payload.errors?.length) {
        return {
          ok: false,
          status: response.status,
          login: null,
          rateLimitRemaining: null,
          rateLimitResetAt: null,
          error: payload.errors[0]?.message ?? "GitHub GraphQL error",
        };
      }
      const login = payload.data?.viewer?.login ?? null;
      return {
        ok: login !== null,
        status: response.status,
        login,
        rateLimitRemaining: payload.data?.rateLimit?.remaining ?? null,
        rateLimitResetAt: payload.data?.rateLimit?.resetAt ?? null,
        error: login ? null : "Could not determine GitHub login",
      };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        login: null,
        rateLimitRemaining: null,
        rateLimitResetAt: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
