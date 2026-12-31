import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type {
  SettledReason,
  WokeInfo,
  WorkspacePrSummary,
  WorkspaceSidebarState,
} from "../shared/metadata";
import type { SidebarHostValues } from "../shared/settings";
import type { BranchPrResolver } from "./branch-pr-resolver";
import type { GitHubAuthStore } from "./github-auth";

export type PaseoApi = PluginHandlerContext["paseo"];

export type WriteResult = { readonly ok: true } | { readonly ok: false; readonly error: string };
export type PaseoWorkspace = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];
export type PaseoProject = Awaited<ReturnType<PaseoApi["projects"]["list"]>>["projects"][number];
export type PaseoActiveAgentEntries = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"];

export interface RateLimitTelemetry {
  readonly retryAfterSeconds: number | null;
  readonly rateLimit: { readonly remaining: number; readonly resetAt: string | null } | null;
}

export const STARTUP_CONCURRENCY = 4;
export const MAX_TIMER_SLEEP_MS = 60 * 60_000;
export const MAX_BACKOFF_MS = 15 * 60_000;

export interface MonitorRuntimeContext {
  readonly paseo: PaseoApi;
  readonly authStore: GitHubAuthStore;
  readonly branchResolver: BranchPrResolver;
  readonly workspaces: ReadonlyMap<string, PaseoWorkspace>;
  readonly projects: ReadonlyMap<string, PaseoProject>;
  isDisposed(): boolean;
  getSettings(): SidebarHostValues;
  isLocallySettled(workspaceId: string): boolean;
  safeSetMetadata(workspaceId: string, patch: Record<string, unknown>): Promise<boolean>;
  wakeWorkspace(
    workspaceId: string,
    state: WorkspaceSidebarState,
    woke: WokeInfo,
    extraPatch?: Record<string, unknown>,
  ): Promise<void>;
  settleWorkspace(
    workspaceId: string,
    state: WorkspaceSidebarState,
    reason: SettledReason,
    isPinned: boolean,
    extraPatch?: Record<string, unknown>,
  ): Promise<boolean>;
  evaluateAutoSettleForWorkspace(
    workspace: PaseoWorkspace,
    getActiveAgents?: () => Promise<PaseoActiveAgentEntries | null>,
    overridePr?: WorkspacePrSummary | null,
  ): Promise<void>;
  fetchActiveAgentsForAutoSettle(): Promise<PaseoActiveAgentEntries | null>;
  applyRateLimit(host: string, telemetry: RateLimitTelemetry): void;
  scheduleGitHubPoll(options?: { readonly reset?: boolean }): void;
}
