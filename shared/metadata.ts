import { z } from "zod";
import { parseGitHubUrl } from "./github-url";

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

export function readSidebarState(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): WorkspaceSidebarState {
  const raw = metadata?.[STATE_META_KEY];
  if (!raw || typeof raw !== "object") return DEFAULT_SIDEBAR_STATE;
  const parsed = WorkspaceSidebarStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : DEFAULT_SIDEBAR_STATE;
}

export function readWorkspaceSnooze(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): WorkspaceSnooze | null {
  const raw = metadata?.[SNOOZE_META_KEY];
  if (!raw || typeof raw !== "object") return null;
  const parsed = WorkspaceSnoozeSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function readWorkspacePr(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): WorkspacePrSummary | null {
  const raw = metadata?.[PR_META_KEY];
  if (!raw || typeof raw !== "object") return null;
  const parsed = WorkspacePrSummarySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export const ProjectIconSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("svg"), rev: z.string(), svg: z.string() }),
  z.object({ kind: z.literal("image"), rev: z.string(), dataUri: z.string() }),
]);
export type ProjectIconPayload = z.infer<typeof ProjectIconSchema>;

export function readWorkspaceProjectIcon(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): ProjectIconPayload | null {
  const raw = metadata?.[ICON_META_KEY];
  if (!raw || typeof raw !== "object") return null;
  const parsed = ProjectIconSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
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
