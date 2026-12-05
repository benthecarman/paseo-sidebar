import { execCommand } from "@getpaseo/plugin/server";
import type { SidebarHostValues } from "../shared/settings";
import { runtimeFetch } from "./runtime-globals";

export interface ResolvedGitHubAuth {
  readonly host: string;
  readonly token: string;
  readonly source: "pat" | "gh";
}

export interface GitHubAuthCheckResult {
  readonly ok: boolean;
  readonly login: string | null;
  readonly source: "pat" | "gh" | "none";
  readonly rateLimitRemaining: number | null;
  readonly rateLimitResetAt: string | null;
  readonly error: string | null;
}

export function graphqlEndpointForHost(host: string): string {
  const normalized = host.toLowerCase().replace(/\.$/, "");
  if (normalized === "github.com") return "https://api.github.com/graphql";
  return `https://${normalized}/api/graphql`;
}

export class GitHubAuthStore {
  private readonly ghTokensByHost = new Map<string, string>();
  private readonly viewerLoginByHost = new Map<string, string>();
  private readonly gitEmailsByCwd = new Map<string, string | null>();
  private lastPat = "";

  updateSettings(settings: SidebarHostValues): void {
    const trimmed = settings.githubToken.trim();
    if (trimmed !== this.lastPat) {
      this.lastPat = trimmed;
      this.viewerLoginByHost.clear();
    }
  }

  invalidateToken(host: string): void {
    const key = host.toLowerCase();
    this.ghTokensByHost.delete(key);
    this.viewerLoginByHost.delete(key);
  }

  async resolveAuth(host: string, settings: SidebarHostValues): Promise<ResolvedGitHubAuth | null> {
    const normalizedHost = host.toLowerCase().replace(/\.$/, "") || "github.com";
    const pat = settings.githubToken.trim();
    if (pat) {
      return { host: normalizedHost, token: pat, source: "pat" };
    }

    const cached = this.ghTokensByHost.get(normalizedHost);
    if (cached) {
      return { host: normalizedHost, token: cached, source: "gh" };
    }

    try {
      const { stdout } = await execCommand(
        "gh",
        ["auth", "token", "--hostname", normalizedHost],
        { timeout: 10_000 },
      );
      const token = stdout.trim();
      if (!token) return null;
      this.ghTokensByHost.set(normalizedHost, token);
      return { host: normalizedHost, token, source: "gh" };
    } catch {
      return null;
    }
  }

  async resolveSelfLogin(host: string, settings: SidebarHostValues): Promise<string | null> {
    const normalizedHost = host.toLowerCase().replace(/\.$/, "") || "github.com";
    const cached = this.viewerLoginByHost.get(normalizedHost);
    if (cached) return cached;

    const auth = await this.resolveAuth(normalizedHost, settings);
    if (!auth) return null;

    const check = await this.queryViewer(auth);
    if (check.ok && check.login) {
      this.viewerLoginByHost.set(normalizedHost, check.login.toLowerCase());
      return check.login.toLowerCase();
    }
    return null;
  }

  async resolveGitEmail(cwd: string): Promise<string | null> {
    if (this.gitEmailsByCwd.has(cwd)) {
      return this.gitEmailsByCwd.get(cwd) ?? null;
    }
    try {
      const { stdout } = await execCommand("git", ["config", "user.email"], {
        cwd,
        timeout: 5_000,
      });
      const email = stdout.trim().toLowerCase() || null;
      this.gitEmailsByCwd.set(cwd, email);
      return email;
    } catch {
      this.gitEmailsByCwd.set(cwd, null);
      return null;
    }
  }

  async checkAuth(host: string, settings: SidebarHostValues): Promise<GitHubAuthCheckResult> {
    const normalizedHost = host.toLowerCase().replace(/\.$/, "") || "github.com";
    const auth = await this.resolveAuth(normalizedHost, settings);
    if (!auth) {
      return {
        ok: false,
        login: null,
        source: "none",
        rateLimitRemaining: null,
        rateLimitResetAt: null,
        error: "No GitHub token found. Run `gh auth login` on this host or configure a PAT.",
      };
    }

    const result = await this.queryViewer(auth);
    if (!result.ok && auth.source === "gh" && result.status === 401) {
      this.invalidateToken(normalizedHost);
      const refreshed = await this.resolveAuth(normalizedHost, settings);
      if (refreshed) {
        const retry = await this.queryViewer(refreshed);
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

  private async queryViewer(auth: ResolvedGitHubAuth): Promise<{
    ok: boolean;
    status: number;
    login: string | null;
    rateLimitRemaining: number | null;
    rateLimitResetAt: string | null;
    error: string | null;
  }> {
    try {
      const response = await runtimeFetch(graphqlEndpointForHost(auth.host), {
        method: "POST",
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
