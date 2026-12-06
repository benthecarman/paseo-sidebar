import { z } from "zod";
import { parseGitHubUrl } from "./github-url";
import { isSafeHttpsUrl, isSafeRasterDataUri, isSafeSvgMarkup } from "./safe-content";

export const STATE_META_KEY = "paseo-sidebar.state";
export const SNOOZE_META_KEY = "paseo-sidebar.snooze";
export const PR_META_KEY = "paseo-sidebar.pr";
export const ICON_META_KEY = "paseo-sidebar.icon";

export const GitHubTargetSchema = z.object({
  kind: z.enum(["pr", "issue"]),
  host: z.string().default("github.com"),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int().positive(),
  url: z.string(),
});
export type GitHubTarget = z.infer<typeof GitHubTargetSchema>;

export const GitHubTriggersSchema = z.object({
  comments: z.boolean().default(true),
  reviews: z.boolean().default(true),
  commits: z.boolean().default(true),
  checks: z.boolean().default(false),
  prState: z.boolean().default(false),
});
export type GitHubTriggers = z.infer<typeof GitHubTriggersSchema>;

export const DEFAULT_GITHUB_TRIGGERS: GitHubTriggers = {
  comments: true,
  reviews: true,
  commits: true,
  checks: false,
  prState: false,
};

export const GitHubBaselineSchema = z.object({
  capturedAt: z.string(),
  prState: z.string(),
  updatedAt: z.string().nullable().default(null),
  headSha: z.string().nullable().default(null),
  lastCommentAt: z.string(),
  lastReviewAt: z.string(),
  checksState: z.enum(["passed", "failed", "running"]).nullable().default(null),
});
export type GitHubBaseline = z.infer<typeof GitHubBaselineSchema>;

export const WokeReasonSchema = z.enum([
  "github_comment",
  "github_review",
  "github_commit",
  "github_checks",
  "github_pr_state",
  "timer",
  "fallback_timer",
  "agent_attention",
]);
export type WokeReason = z.infer<typeof WokeReasonSchema>;

export const WokeInfoSchema = z.object({
  at: z.string(),
  reason: WokeReasonSchema,
  summary: z.string(),
  actor: z.string().nullable().default(null),
  url: z.string().nullable().default(null),
});
export type WokeInfo = z.infer<typeof WokeInfoSchema>;

export const SettledReasonSchema = z.enum(["manual", "pr_merged", "pr_closed", "inactivity"]);
export type SettledReason = z.infer<typeof SettledReasonSchema>;

export const WorkspaceSidebarStateSchema = z.object({
  settled: z.boolean().default(false),
  settledAt: z.string().nullable().default(null),
  settledReason: SettledReasonSchema.nullable().default(null),
  unsettledAt: z.string().nullable().default(null),
  hidden: z.boolean().default(false),
  hiddenAt: z.string().nullable().default(null),
  autoSettleDisabled: z.boolean().default(false),
  pinOrderKey: z.string().nullable().default(null),
  activeOrderKey: z.string().nullable().default(null),
  woke: WokeInfoSchema.nullable().default(null),
  githubTarget: GitHubTargetSchema.nullable().default(null),
  regenerateTitleRequestedAt: z.string().nullable().default(null),
  regenerateTitleError: z.string().nullable().default(null),
});
export type WorkspaceSidebarState = z.infer<typeof WorkspaceSidebarStateSchema>;

export const DEFAULT_SIDEBAR_STATE: WorkspaceSidebarState = {
  settled: false,
  settledAt: null,
  settledReason: null,
  unsettledAt: null,
  hidden: false,
  hiddenAt: null,
  autoSettleDisabled: false,
  pinOrderKey: null,
  activeOrderKey: null,
  woke: null,
  githubTarget: null,
  regenerateTitleRequestedAt: null,
  regenerateTitleError: null,
};

export const GitHubSnoozeSchema = z.object({
  target: GitHubTargetSchema,
  triggers: GitHubTriggersSchema,
  baseline: GitHubBaselineSchema.nullable().default(null),
  status: z.enum(["pending_baseline", "watching", "error"]).default("pending_baseline"),
  checkRequestedAt: z.string().nullable().default(null),
  lastError: z.string().nullable().default(null),
});
export type GitHubSnooze = z.infer<typeof GitHubSnoozeSchema>;

export const WorkspaceSnoozeSchema = z.object({
  mode: z.enum(["time", "github", "github+time"]),
  snoozedAt: z.string(),
  snoozedUntil: z.string().nullable().default(null),
  github: GitHubSnoozeSchema.nullable().default(null),
});
export type WorkspaceSnooze = z.infer<typeof WorkspaceSnoozeSchema>;

export const ChecksStateSchema = z.enum(["passed", "failed", "running"]);
export type ChecksState = z.infer<typeof ChecksStateSchema>;

export const WorkspacePrSummarySchema = z.object({
  number: z.number().int().positive(),
  url: z.string(),
  state: z.string(),
  isDraft: z.boolean().default(false),
  isMerged: z.boolean().default(false),
  checksState: ChecksStateSchema.nullable().default(null),
  reviewDecision: z.enum(["approved", "changes_requested", "pending"]).nullable().default(null),
  repoOwner: z.string().nullable().default(null),
  repoName: z.string().nullable().default(null),
  isManualOverride: z.boolean().default(false),
});
export type WorkspacePrSummary = z.infer<typeof WorkspacePrSummarySchema>;

const VALID_WOKE_REASONS = new Set<WokeReason>([
  "github_comment",
  "github_review",
  "github_commit",
  "github_checks",
  "github_pr_state",
  "timer",
  "fallback_timer",
  "agent_attention",
]);
const VALID_SETTLED_REASONS = new Set<SettledReason>([
  "manual",
  "pr_merged",
  "pr_closed",
  "inactivity",
]);
const VALID_CHECKS_STATES = new Set<ChecksState>(["passed", "failed", "running"]);
const VALID_REVIEW_DECISIONS = new Set<"approved" | "changes_requested" | "pending">([
  "approved",
  "changes_requested",
  "pending",
]);
const VALID_SNOOZE_MODES = new Set<WorkspaceSnooze["mode"]>(["time", "github", "github+time"]);
const VALID_GITHUB_STATUSES = new Set<GitHubSnooze["status"]>([
  "pending_baseline",
  "watching",
  "error",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nullableString(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function parseGitHubTargetFast(raw: unknown): GitHubTarget | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const kind = obj.kind;
  if (kind !== "pr" && kind !== "issue") return null;
  const host = obj.host === undefined ? "github.com" : obj.host;
  if (
    typeof host !== "string" ||
    typeof obj.owner !== "string" ||
    typeof obj.repo !== "string" ||
    typeof obj.url !== "string" ||
    !isSafeHttpsUrl(obj.url) ||
    typeof obj.number !== "number" ||
    !Number.isInteger(obj.number) ||
    obj.number <= 0
  ) {
    return null;
  }
  return { kind, host, owner: obj.owner, repo: obj.repo, number: obj.number, url: obj.url };
}

function parseGitHubTriggersFast(raw: unknown): GitHubTriggers | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const comments = obj.comments === undefined ? true : obj.comments;
  const reviews = obj.reviews === undefined ? true : obj.reviews;
  const commits = obj.commits === undefined ? true : obj.commits;
  const checks = obj.checks === undefined ? false : obj.checks;
  const prState = obj.prState === undefined ? false : obj.prState;
  if (
    typeof comments !== "boolean" ||
    typeof reviews !== "boolean" ||
    typeof commits !== "boolean" ||
    typeof checks !== "boolean" ||
    typeof prState !== "boolean"
  ) {
    return null;
  }
  return { comments, reviews, commits, checks, prState };
}

function parseGitHubBaselineFast(raw: unknown): GitHubBaseline | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const updatedAt = nullableString(obj.updatedAt);
  const headSha = nullableString(obj.headSha);
  const checksState = obj.checksState === undefined ? null : obj.checksState;
  if (
    typeof obj.capturedAt !== "string" ||
    typeof obj.prState !== "string" ||
    typeof obj.lastCommentAt !== "string" ||
    typeof obj.lastReviewAt !== "string" ||
    updatedAt === undefined ||
    headSha === undefined ||
    (checksState !== null && !VALID_CHECKS_STATES.has(checksState as ChecksState))
  ) {
    return null;
  }
  return {
    capturedAt: obj.capturedAt,
    prState: obj.prState,
    updatedAt,
    headSha,
    lastCommentAt: obj.lastCommentAt,
    lastReviewAt: obj.lastReviewAt,
    checksState: checksState as ChecksState | null,
  };
}

function parseWokeInfoFast(raw: unknown): WokeInfo | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const actor = nullableString(obj.actor);
  const url = nullableString(obj.url);
  if (
    typeof obj.at !== "string" ||
    typeof obj.summary !== "string" ||
    !VALID_WOKE_REASONS.has(obj.reason as WokeReason) ||
    actor === undefined ||
    url === undefined ||
    (url !== null && !isSafeHttpsUrl(url))
  ) {
    return null;
  }
  return {
    at: obj.at,
    reason: obj.reason as WokeReason,
    summary: obj.summary,
    actor,
    url,
  };
}

const stateParseCache = new WeakMap<object, WorkspaceSidebarState>();
const snoozeParseCache = new WeakMap<object, WorkspaceSnooze | null>();
const prParseCache = new WeakMap<object, WorkspacePrSummary | null>();
const iconParseCache = new WeakMap<object, ProjectIconPayload | null>();

export function parseSidebarStateValue(raw: unknown): WorkspaceSidebarState {
  const obj = asRecord(raw);
  if (!obj) return DEFAULT_SIDEBAR_STATE;
  const cached = stateParseCache.get(obj);
  if (cached !== undefined) return cached;

  const settled = obj.settled === undefined ? false : obj.settled;
  const hidden = obj.hidden === undefined ? false : obj.hidden;
  const autoSettleDisabled = obj.autoSettleDisabled === undefined ? false : obj.autoSettleDisabled;
  const settledAt = nullableString(obj.settledAt);
  const unsettledAt = nullableString(obj.unsettledAt);
  const hiddenAt = nullableString(obj.hiddenAt);
  const pinOrderKey = nullableString(obj.pinOrderKey);
  const activeOrderKey = nullableString(obj.activeOrderKey);
  const regenerateTitleRequestedAt = nullableString(obj.regenerateTitleRequestedAt);
  const regenerateTitleError = nullableString(obj.regenerateTitleError);
  const settledReason = obj.settledReason === undefined ? null : obj.settledReason;

  let result: WorkspaceSidebarState = DEFAULT_SIDEBAR_STATE;
  if (
    typeof settled === "boolean" &&
    typeof hidden === "boolean" &&
    typeof autoSettleDisabled === "boolean" &&
    settledAt !== undefined &&
    unsettledAt !== undefined &&
    hiddenAt !== undefined &&
    pinOrderKey !== undefined &&
    activeOrderKey !== undefined &&
    regenerateTitleRequestedAt !== undefined &&
    regenerateTitleError !== undefined &&
    (settledReason === null || VALID_SETTLED_REASONS.has(settledReason as SettledReason))
  ) {
    const woke = obj.woke === undefined || obj.woke === null ? null : parseWokeInfoFast(obj.woke);
    const githubTarget =
      obj.githubTarget === undefined || obj.githubTarget === null
        ? null
        : parseGitHubTargetFast(obj.githubTarget);
    const wokeValid = obj.woke === undefined || obj.woke === null || woke !== null;
    const targetValid =
      obj.githubTarget === undefined || obj.githubTarget === null || githubTarget !== null;
    if (wokeValid && targetValid) {
      result = {
        settled,
        settledAt,
        settledReason: settledReason as SettledReason | null,
        unsettledAt,
        hidden,
        hiddenAt,
        autoSettleDisabled,
        pinOrderKey,
        activeOrderKey,
        woke,
        githubTarget,
        regenerateTitleRequestedAt,
        regenerateTitleError,
      };
    }
  }
  stateParseCache.set(obj, result);
  return result;
}

export function readSidebarState(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): WorkspaceSidebarState {
  return parseSidebarStateValue(metadata?.[STATE_META_KEY]);
}

export function parseWorkspaceSnoozeValue(raw: unknown): WorkspaceSnooze | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  if (snoozeParseCache.has(obj)) return snoozeParseCache.get(obj) ?? null;

  let result: WorkspaceSnooze | null = null;
  const snoozedUntil = nullableString(obj.snoozedUntil);
  if (
    VALID_SNOOZE_MODES.has(obj.mode as WorkspaceSnooze["mode"]) &&
    typeof obj.snoozedAt === "string" &&
    snoozedUntil !== undefined
  ) {
    if (obj.github === undefined || obj.github === null) {
      result = {
        mode: obj.mode as WorkspaceSnooze["mode"],
        snoozedAt: obj.snoozedAt,
        snoozedUntil,
        github: null,
      };
    } else {
      const ghObj = asRecord(obj.github);
      const target = ghObj ? parseGitHubTargetFast(ghObj.target) : null;
      const triggers = ghObj ? parseGitHubTriggersFast(ghObj.triggers) : null;
      const status = ghObj?.status === undefined ? "pending_baseline" : ghObj.status;
      const checkRequestedAt = ghObj ? nullableString(ghObj.checkRequestedAt) : undefined;
      const lastError = ghObj ? nullableString(ghObj.lastError) : undefined;
      const baseline =
        !ghObj || ghObj.baseline === undefined || ghObj.baseline === null
          ? null
          : parseGitHubBaselineFast(ghObj.baseline);
      const baselineValid =
        ghObj !== null &&
        (ghObj.baseline === undefined || ghObj.baseline === null || baseline !== null);
      if (
        ghObj &&
        target &&
        triggers &&
        baselineValid &&
        VALID_GITHUB_STATUSES.has(status as GitHubSnooze["status"]) &&
        checkRequestedAt !== undefined &&
        lastError !== undefined
      ) {
        result = {
          mode: obj.mode as WorkspaceSnooze["mode"],
          snoozedAt: obj.snoozedAt,
          snoozedUntil,
          github: {
            target,
            triggers,
            baseline,
            status: status as GitHubSnooze["status"],
            checkRequestedAt,
            lastError,
          },
        };
      }
    }
  }
  snoozeParseCache.set(obj, result);
  return result;
}

export function readWorkspaceSnooze(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): WorkspaceSnooze | null {
  return parseWorkspaceSnoozeValue(metadata?.[SNOOZE_META_KEY]);
}

export function parseWorkspacePrValue(raw: unknown): WorkspacePrSummary | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  if (prParseCache.has(obj)) return prParseCache.get(obj) ?? null;

  let result: WorkspacePrSummary | null = null;
  const isDraft = obj.isDraft === undefined ? false : obj.isDraft;
  const isMerged = obj.isMerged === undefined ? false : obj.isMerged;
  const isManualOverride = obj.isManualOverride === undefined ? false : obj.isManualOverride;
  const checksState = obj.checksState === undefined ? null : obj.checksState;
  const reviewDecision = obj.reviewDecision === undefined ? null : obj.reviewDecision;
  const repoOwner = nullableString(obj.repoOwner);
  const repoName = nullableString(obj.repoName);

  if (
    typeof obj.number === "number" &&
    Number.isInteger(obj.number) &&
    obj.number > 0 &&
    typeof obj.url === "string" &&
    isSafeHttpsUrl(obj.url) &&
    typeof obj.state === "string" &&
    typeof isDraft === "boolean" &&
    typeof isMerged === "boolean" &&
    typeof isManualOverride === "boolean" &&
    (checksState === null || VALID_CHECKS_STATES.has(checksState as ChecksState)) &&
    (reviewDecision === null ||
      VALID_REVIEW_DECISIONS.has(reviewDecision as "approved" | "changes_requested" | "pending")) &&
    repoOwner !== undefined &&
    repoName !== undefined
  ) {
    result = {
      number: obj.number,
      url: obj.url,
      state: obj.state,
      isDraft,
      isMerged,
      checksState: checksState as ChecksState | null,
      reviewDecision: reviewDecision as "approved" | "changes_requested" | "pending" | null,
      repoOwner,
      repoName,
      isManualOverride,
    };
  }
  prParseCache.set(obj, result);
  return result;
}

export function readWorkspacePr(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): WorkspacePrSummary | null {
  return parseWorkspacePrValue(metadata?.[PR_META_KEY]);
}

export const ProjectIconSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("svg"), rev: z.string(), svg: z.string() }),
  z.object({ kind: z.literal("image"), rev: z.string(), dataUri: z.string() }),
]);
export type ProjectIconPayload = z.infer<typeof ProjectIconSchema>;

export function parseWorkspaceProjectIconValue(raw: unknown): ProjectIconPayload | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  if (iconParseCache.has(obj)) return iconParseCache.get(obj) ?? null;

  let result: ProjectIconPayload | null = null;
  if (
    obj.kind === "svg" &&
    typeof obj.rev === "string" &&
    typeof obj.svg === "string" &&
    isSafeSvgMarkup(obj.svg)
  ) {
    result = { kind: "svg", rev: obj.rev, svg: obj.svg };
  } else if (
    obj.kind === "image" &&
    typeof obj.rev === "string" &&
    typeof obj.dataUri === "string" &&
    isSafeRasterDataUri(obj.dataUri)
  ) {
    result = { kind: "image", rev: obj.rev, dataUri: obj.dataUri };
  }
  iconParseCache.set(obj, result);
  return result;
}

export function readWorkspaceProjectIcon(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): ProjectIconPayload | null {
  return parseWorkspaceProjectIconValue(metadata?.[ICON_META_KEY]);
}

export function projectIconsEqual(
  a: ProjectIconPayload | null,
  b: ProjectIconPayload | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.rev === b.rev;
}

export function prSummariesEqual(
  a: WorkspacePrSummary | null,
  b: WorkspacePrSummary | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.number === b.number &&
    a.url === b.url &&
    a.state === b.state &&
    a.isDraft === b.isDraft &&
    a.isMerged === b.isMerged &&
    a.checksState === b.checksState &&
    a.reviewDecision === b.reviewDecision &&
    a.repoOwner === b.repoOwner &&
    a.repoName === b.repoName &&
    a.isManualOverride === b.isManualOverride
  );
}

/**
 * Resolve the GitHub PR/Issue target for a workspace: manual override first,
 * otherwise derived from the mirrored Paseo PR summary.
 */
export function resolveEffectiveGitHubTarget(
  state: WorkspaceSidebarState,
  pr: WorkspacePrSummary | null,
): GitHubTarget | null {
  if (state.githubTarget) return state.githubTarget;
  if (!pr) return null;
  const fromUrl = parseGitHubUrl(pr.url);
  if (fromUrl) return fromUrl;
  if (pr.repoOwner && pr.repoName) {
    return {
      kind: "pr",
      host: "github.com",
      owner: pr.repoOwner.toLowerCase(),
      repo: pr.repoName.toLowerCase(),
      number: pr.number,
      url: pr.url,
    };
  }
  return null;
}

export function formatTriggersSummary(triggers: GitHubTriggers): string {
  const parts: string[] = [];
  if (triggers.comments) parts.push("Comments");
  if (triggers.reviews) parts.push("reviews");
  if (triggers.commits) parts.push("commits");
  if (triggers.checks) parts.push("CI");
  if (triggers.prState) parts.push("merge/close");
  if (parts.length === 0) return "No triggers";
  const joined = parts.join(", ");
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}
