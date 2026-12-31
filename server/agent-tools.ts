import {
  defineAgentTool,
  type AgentToolContext,
  type AgentToolDefinition,
  type AgentToolResult,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { formatGitHubTargetShort, parseGitHubUrl } from "../shared/github-url";
import {
  BABYSIT_META_KEY,
  dedupeGitHubTargets,
  formatTriggersSummary,
  getGitHubSnoozeWatches,
  gitHubTargetIdentity,
  PR_META_KEY,
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  resolveEffectiveBabysit,
  resolveEffectiveGitHubTarget,
  resolveEffectiveGitHubTargets,
  SNOOZE_META_KEY,
  STATE_META_KEY,
  type GitHubTarget,
  type GitHubTriggers,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import { isActionWorkspaceResumed, resolveWorkspaceSection } from "../shared/sections";
import type { SidebarHostValues } from "../shared/settings";
import { resolveSnoozePresets, type SnoozePresetId } from "../shared/snooze";
import type { PaseoWorkspace } from "./monitor-types";
import {
  buildPlaceholderManualPrSummary,
  doesPrSummaryMatchTarget,
  normalizeRuntimePrSummary,
} from "./pr-sync";
import { errorMessage } from "./runtime-globals";
import type { WorkspaceMonitor } from "./workspace-monitor";

const MAX_SNOOZE_MINUTES = 365 * 24 * 60;
const ISO_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const CLEAR_SHELF_FLAGS = {
  settled: false,
  settledAt: null,
  settledReason: null,
  action: false,
  actionAt: null,
  actionOrderKey: null,
  hidden: false,
  hiddenAt: null,
  woke: null,
} as const;
const BUSY_STATUSES = new Set(["running", "waiting", "needs_input", "failed"]);

export const SIDEBAR_AGENT_TOOL_NAMES = [
  "sidebar_get_state",
  "sidebar_snooze",
  "sidebar_settle",
  "sidebar_shelf",
  "sidebar_configure",
] as const;

export interface SidebarAgentToolsDeps {
  ensureMonitor(): WorkspaceMonitor;
  waitForSettingsReady(): Promise<void>;
  getSettings(): SidebarHostValues;
  now?: () => Date;
}

const workspaceIdField = z.string().optional().describe("Workspace ID (defaults to current).");

const getStateInputSchema = z.object({ workspaceId: workspaceIdField });

const snoozeInputSchema = z.object({
  workspaceId: workspaceIdField,
  github: z
    .boolean()
    .optional()
    .describe("Wake on GitHub activity for linked/detected PRs or issues (implied by githubUrls, triggers, or babysit=true)."),
  githubUrls: z.array(z.string()).max(20).optional().describe("GitHub PR/issue URLs to watch (wakes on any)."),
  triggers: z
    .object({
      comments: z.boolean().optional().describe("Comments and inline review comments."),
      reviews: z.boolean().optional().describe("PR reviews."),
      commits: z.boolean().optional().describe("New commits pushed by others."),
      checks: z.boolean().optional().describe("CI check status changes."),
      prState: z.boolean().optional().describe("PR/issue merged or closed."),
    })
    .optional()
    .describe("Override host GitHub wake triggers (at least one must stay enabled)."),
  babysit: z
    .boolean()
    .optional()
    .describe("Override PR babysit while snoozed (true implies GitHub snooze and feeds reviews/conflicts into this thread without unsnoozing)."),
  preset: z
    .enum(["hour", "three-hours", "evening", "tomorrow", "next-week"])
    .optional()
    .describe("Time preset or fallback timer (mutually exclusive with durationMinutes and until)."),
  durationMinutes: z.number().positive().optional().describe("Minutes from now to wake (or fallback timer)."),
  until: z.string().optional().describe("Future ISO-8601 timestamp with timezone offset (or fallback timer)."),
});

const settleInputSchema = z.object({ workspaceId: workspaceIdField });

const shelfInputSchema = z.object({
  action: z
    .enum(["wake", "unsettle", "pin", "unpin", "hide", "unhide", "move_to_action", "move_to_review"])
    .describe("Target shelf action to perform."),
  workspaceId: workspaceIdField,
});

const configureInputSchema = z.object({
  workspaceId: workspaceIdField,
  githubUrls: z
    .array(z.string())
    .max(20)
    .optional()
    .describe("Manually linked GitHub PR/issue URLs ([] clears the override)."),
  babysit: z.enum(["on", "off", "default"]).optional().describe("PR babysit override: on, off, or default."),
  autoSettle: z.boolean().optional().describe("Enable or disable auto-settle for this workspace."),
  checkGitHubNow: z.boolean().optional().describe("Trigger an immediate GitHub poll if snoozed on GitHub."),
  regenerateTitle: z.boolean().optional().describe("Request regenerating the workspace title."),
});

const err = (text: string): AgentToolResult => ({
  isError: true,
  text,
  structuredContent: { status: "error", message: text },
});

const writeErr = (text: string, result: { readonly error: string }) => err(`${text}: ${result.error}`);

const ok = (text: string, structured: Record<string, unknown>): AgentToolResult => ({
  text,
  structuredContent: { message: text, ...structured },
});

const wsName = (ws: PaseoWorkspace) => ws.title?.trim() || ws.name?.trim() || ws.id;
const fmtTargets = (targets: ReadonlyArray<GitHubTarget>) =>
  targets.map((t) => `${t.owner}/${t.repo}#${t.number} (${formatGitHubTargetShort(t)})`).join(", ");

function parseUrls(urls: ReadonlyArray<string>): GitHubTarget[] | string {
  const out: GitHubTarget[] = [];
  for (const raw of urls) {
    const target = parseGitHubUrl(raw.trim());
    if (!target) {
      return `Invalid GitHub PR or issue URL: "${raw}". Expected https://github.com/owner/repo/pull/123 or /issues/123.`;
    }
    out.push(target);
  }
  return dedupeGitHubTargets(out);
}

function resolveTimer(
  input: { readonly preset?: SnoozePresetId; readonly durationMinutes?: number; readonly until?: string },
  now: Date,
): string | null | { readonly error: string } {
  const count = Number(input.preset !== undefined) + Number(input.durationMinutes !== undefined) + Number(input.until !== undefined);
  if (count > 1) return { error: "Specify at most one of preset, durationMinutes, or until." };
  if (count === 0) return null;

  if (input.preset) {
    const presets = resolveSnoozePresets(now);
    const match =
      presets.find((p) => p.id === input.preset) ??
      (input.preset === "next-week" ? presets.find((p) => p.id === "tomorrow") : undefined);
    return match
      ? match.snoozedUntil
      : { error: `Preset '${input.preset}' is unavailable right now. Pass durationMinutes, until, or another preset.` };
  }

  if (input.durationMinutes !== undefined) {
    const ms = Math.round(input.durationMinutes * 60_000);
    if (!Number.isFinite(input.durationMinutes) || ms < 1_000 || input.durationMinutes > MAX_SNOOZE_MINUTES) {
      return { error: `durationMinutes must be between 1 second and ${MAX_SNOOZE_MINUTES} minutes (1 year).` };
    }
    return new Date(now.getTime() + ms).toISOString();
  }

  const trimmed = (input.until ?? "").trim();
  if (!ISO_OFFSET_RE.test(trimmed)) {
    return { error: `until must be an ISO-8601 timestamp with timezone offset or Z (got "${input.until}").` };
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= now.getTime() || ms - now.getTime() > MAX_SNOOZE_MINUTES * 60_000) {
    return { error: `until must be a valid future ISO-8601 timestamp within 1 year (got "${input.until}").` };
  }
  return new Date(ms).toISOString();
}

interface ResolvedTarget {
  readonly monitor: WorkspaceMonitor;
  readonly workspace: PaseoWorkspace;
  readonly meta: Readonly<Record<string, unknown>>;
}

async function resolveWorkspace(
  deps: SidebarAgentToolsDeps,
  context: AgentToolContext,
  requestedId?: string,
): Promise<ResolvedTarget | AgentToolResult> {
  await deps.waitForSettingsReady();
  const monitor = deps.ensureMonitor();
  const workspaceId = requestedId?.trim() || context.agent.workspaceId;
  if (!workspaceId) {
    return err("No workspace is associated with this agent. Pass workspaceId to target a specific workspace.");
  }
  let workspace = monitor.getWorkspace(workspaceId) ?? null;
  if (!workspace) {
    workspace = await context.paseo.workspaces.ref(workspaceId).refresh().catch(() => null);
    if (workspace) monitor.seedWorkspaceIfMissing(workspace);
  }
  if (!workspace) return err(`Workspace "${workspaceId}" was not found.`);
  if (workspace.background || workspace.archivingAt != null) {
    return err(`Workspace "${wsName(workspace)}" is a background or archiving workspace and cannot be managed in the sidebar.`);
  }
  return { monitor, workspace, meta: workspace.metadata ?? {} };
}

async function withWorkspace(
  deps: SidebarAgentToolsDeps,
  context: AgentToolContext,
  requestedId: string | undefined,
  fn: (target: ResolvedTarget) => Promise<AgentToolResult>,
): Promise<AgentToolResult> {
  const resolved = await resolveWorkspace(deps, context, requestedId);
  return "workspace" in resolved ? fn(resolved) : resolved;
}

function summarizeSnooze(snooze: WorkspaceSnooze | null) {
  if (!snooze) return null;
  return {
    mode: snooze.mode,
    snoozedAt: snooze.snoozedAt,
    snoozedUntil: snooze.snoozedUntil,
    ...(snooze.github
      ? {
          watchedTargets: getGitHubSnoozeWatches(snooze.github).map((w) => w.target),
          triggers: snooze.github.triggers,
          pollStatus: snooze.github.status,
          lastError: snooze.github.lastError,
        }
      : {}),
  };
}

export function createSidebarAgentTools(deps: SidebarAgentToolsDeps): AgentToolDefinition[] {
  const getNow = () => deps.now?.() ?? new Date();

  const getStateTool = defineAgentTool({
    name: "sidebar_get_state",
    title: "Sidebar: Get workspace state",
    description:
      "Read a workspace's sidebar shelf, snooze, linked PRs/issues, and babysit/auto-settle state. Defaults to the current workspace.",
    input: getStateInputSchema,
    async execute(input, context) {
      const resolved = await resolveWorkspace(deps, context, input.workspaceId);
      if (!("workspace" in resolved)) return resolved;
      const { monitor, workspace, meta } = resolved;
      const settings = deps.getSettings();
      const state = readSidebarState(meta);
      const snooze = readWorkspaceSnooze(meta);
      const pr = readWorkspacePr(meta) ?? normalizeRuntimePrSummary(workspace.githubRuntime?.pullRequest);
      const targets = resolveEffectiveGitHubTargets(state, pr);
      const pendingPostTurn = monitor.getPendingPostTurnAction(workspace.id);
      const pinnedAt = workspace.pinnedAt ?? null;
      // triageShelves is a device-scoped client layout setting; resolve canonical shelf and expose action separately.
      const shelf = resolveWorkspaceSection({
        snapshot: { pinnedAt, indicator: workspace.status, lastPromptAt: workspace.lastUserMessageAt ?? null },
        state,
        snooze,
        nowMs: getNow().getTime(),
        wakeOnAgentAttention: settings.wakeOnAgentAttention,
        triageShelves: false,
      });
      const inAction =
        shelf === "active" &&
        state.action &&
        !isActionWorkspaceResumed({ state, indicator: workspace.status, lastPromptAt: workspace.lastUserMessageAt ?? null });
      const effectiveBabysit = resolveEffectiveBabysit(state, settings.babysitByDefault);
      const hasManualGitHubOverride = state.githubTarget !== null || Boolean(state.githubTargets?.length);

      const summary = [
        `${wsName(workspace)} (${workspace.id}): shelf=${shelf}${shelf !== "pinned" && pinnedAt ? " (pinned)" : ""}${inAction ? " [Action]" : ""}`,
        `status=${workspace.status}`,
        `targets=${targets.length ? fmtTargets(targets) : "none"}`,
        `babysit=${effectiveBabysit ? "on" : "off"}`,
        `autoSettle=${state.autoSettleDisabled ? "off" : "on"}`,
        ...(pendingPostTurn ? [`pending=${pendingPostTurn.action}`] : []),
      ].join(", ");

      return ok(summary, {
        workspaceId: workspace.id,
        name: wsName(workspace),
        shelf,
        action: inAction,
        status: workspace.status,
        pinned: pinnedAt != null,
        settled: state.settled,
        settledReason: state.settledReason,
        hidden: state.hidden,
        lastWake: state.woke,
        snooze: summarizeSnooze(snooze),
        linkedGitHubTargets: targets,
        hasManualGitHubOverride,
        babysit: { effective: effectiveBabysit, override: state.babysit ?? null, hostDefault: settings.babysitByDefault },
        autoSettleEnabled: !state.autoSettleDisabled,
        regenerateTitleError: state.regenerateTitleError,
        pendingPostTurnAction: pendingPostTurn,
      });
    },
  });

  const snoozeTool = defineAgentTool({
    name: "sidebar_snooze",
    title: "Sidebar: Snooze workspace",
    description:
      "Snooze a workspace in the sidebar until GitHub activity, a time/duration, or both. Only call when explicitly instructed by the user—never on your own.",
    input: snoozeInputSchema,
    async execute(input, context) {
      if (input.githubUrls?.length === 0) {
        return err("githubUrls must contain at least one GitHub PR or issue URL, or omit githubUrls.");
      }
      const hasGhOpts = Boolean(input.githubUrls?.length) || input.triggers !== undefined || input.babysit === true;
      if (input.github === false && hasGhOpts) {
        return err("Cannot combine github: false with githubUrls, triggers, or babysit: true.");
      }
      const now = getNow();
      const timer = resolveTimer(input, now);
      if (timer && typeof timer === "object") return err(timer.error);
      const wantsGitHub = input.github === true || hasGhOpts;
      if (!wantsGitHub && timer === null) {
        return err("Specify GitHub snooze (github: true or githubUrls) and/or a wake timer (preset, durationMinutes, or until).");
      }
      let explicitTargets: GitHubTarget[] | null = null;
      if (input.githubUrls?.length) {
        const parsed = parseUrls(input.githubUrls);
        if (typeof parsed === "string") return err(parsed);
        explicitTargets = parsed;
      }

      return withWorkspace(deps, context, input.workspaceId, async ({ monitor, workspace, meta }) => {
        const settings = deps.getSettings();
        const prev = readSidebarState(meta);
        const pr = readWorkspacePr(meta) ?? normalizeRuntimePrSummary(workspace.githubRuntime?.pullRequest);
        const label = wsName(workspace);
        const nowIso = now.toISOString();

        if (!wantsGitHub) {
          const babysitOverride = input.babysit === false ? (settings.babysitByDefault ? false : null) : undefined;
          const patch: Record<string, unknown> = {
            [SNOOZE_META_KEY]: { mode: "time", snoozedAt: nowIso, snoozedUntil: timer, github: null } satisfies WorkspaceSnooze,
            ...(input.babysit === false ? { [BABYSIT_META_KEY]: null } : {}),
            ...(prev.woke || prev.hidden || prev.action || prev.settled || babysitOverride !== undefined
              ? {
                  [STATE_META_KEY]: {
                    ...prev,
                    ...CLEAR_SHELF_FLAGS,
                    ...(babysitOverride !== undefined ? { babysit: babysitOverride } : {}),
                  } satisfies WorkspaceSidebarState,
                }
              : {}),
          };
          monitor.cancelPendingPostTurnAction(workspace.id);
          const wrote = await monitor.writeMetadata(workspace.id, patch);
          if (!wrote.ok) return writeErr(`Failed to snooze "${label}"`, wrote);
          return ok(`Snoozed "${label}" until ${timer}${input.babysit === false ? " (PR babysit: off)" : ""}.`, {
            workspaceId: workspace.id,
            mode: "time",
            snoozedUntil: timer,
            ...(input.babysit === false ? { babysitEnabled: false } : {}),
          });
        }

        const detectedTarget = resolveEffectiveGitHubTarget(prev, pr);
        const targets = explicitTargets ?? resolveEffectiveGitHubTargets(prev, pr);
        if (!targets.length) {
          return err(`No PR or issue is linked or detected for "${label}". Pass githubUrls or link a PR first.`);
        }
        const triggers: GitHubTriggers = {
          comments: input.triggers?.comments ?? settings.defaultTriggers.comments,
          reviews: input.triggers?.reviews ?? settings.defaultTriggers.reviews,
          commits: input.triggers?.commits ?? settings.defaultTriggers.commits,
          checks: input.triggers?.checks ?? settings.defaultTriggers.checks,
          prState: input.triggers?.prState ?? settings.defaultTriggers.prState,
        };
        if (!Object.values(triggers).some(Boolean)) return err("At least one GitHub wake trigger must be enabled.");

        const primary = targets[0]!;
        const isMulti = targets.length > 1;
        const saveOverride = Boolean(explicitTargets && !isMulti && (!detectedTarget || primary.url !== detectedTarget.url));
        const ids = new Set(targets.map(gitHubTargetIdentity));
        const keepPrevManual = prev.githubTarget !== null && ids.has(gitHubTargetIdentity(prev.githubTarget));
        const babysitOverride =
          input.babysit !== undefined ? (input.babysit === settings.babysitByDefault ? null : input.babysit) : undefined;
        const effectiveBabysit = resolveEffectiveBabysit(
          { babysit: babysitOverride !== undefined ? babysitOverride : prev.babysit },
          settings.babysitByDefault,
        );
        const snooze: WorkspaceSnooze = {
          mode: timer ? "github+time" : "github",
          snoozedAt: nowIso,
          snoozedUntil: timer,
          github: {
            target: primary,
            triggers,
            baseline: null,
            ...(isMulti ? { targets: targets.map((t) => ({ target: t, baseline: null })) } : {}),
            status: "pending_baseline",
            checkRequestedAt: null,
            lastError: null,
          },
        };
        const patch: Record<string, unknown> = {
          [SNOOZE_META_KEY]: snooze,
          [STATE_META_KEY]: {
            ...prev,
            ...CLEAR_SHELF_FLAGS,
            githubTarget: saveOverride ? primary : keepPrevManual ? prev.githubTarget : null,
            githubTargets: isMulti ? targets : null,
            ...(babysitOverride !== undefined ? { babysit: babysitOverride } : {}),
          } satisfies WorkspaceSidebarState,
          ...(input.babysit === false ? { [BABYSIT_META_KEY]: null } : {}),
        };
        monitor.cancelPendingPostTurnAction(workspace.id);
        const wrote = await monitor.writeMetadata(workspace.id, patch);
        if (!wrote.ok) return writeErr(`Failed to snooze "${label}" on GitHub`, wrote);
        const details = [
          `watching ${fmtTargets(targets)}`,
          `triggers: ${formatTriggersSummary(triggers)}`,
          ...(timer ? [`fallback: ${timer}`] : []),
          ...(input.babysit !== undefined ? [`PR babysit: ${effectiveBabysit ? "on" : "off"}`] : []),
        ].join("; ");
        return ok(`Snoozed "${label}" until GitHub activity (${details}).`, {
          workspaceId: workspace.id,
          mode: snooze.mode,
          snoozedUntil: timer,
          targets,
          triggers,
          babysitEnabled: effectiveBabysit,
        });
      });
    },
  });

  const settleTool = defineAgentTool({
    name: "sidebar_settle",
    title: "Sidebar: Settle workspace",
    description:
      "Move a workspace to the sidebar's Settled shelf; does not itself archive the workspace or modify GitHub (applies after your turn ends for the current workspace). Only call when explicitly instructed by the user—never on your own.",
    input: settleInputSchema,
    async execute(input, context) {
      return withWorkspace(deps, context, input.workspaceId, async ({ monitor, workspace, meta }) => {
        const label = wsName(workspace);
        if (workspace.id === context.agent.workspaceId) {
          const pending = monitor.schedulePostTurnAction(workspace.id, context.agent.id, "settle", workspace);
          return ok(`Scheduled "${label}" to be settled once this turn completes and the workspace is idle.`, {
            workspaceId: workspace.id,
            status: "scheduled",
            deferredUntilTurnComplete: true,
            requestedAt: pending.requestedAt,
          });
        }
        if (BUSY_STATUSES.has(workspace.status)) {
          return err(`Workspace "${label}" is currently ${workspace.status} and cannot be settled until it finishes.`);
        }
        const state = readSidebarState(meta);
        if (state.settled && !state.hidden && workspace.pinnedAt == null && !readWorkspaceSnooze(meta)) {
          return ok(`Workspace "${label}" is already settled.`, {
            workspaceId: workspace.id,
            status: "already_settled",
            deferredUntilTurnComplete: false,
          });
        }
        const wrote = await monitor.applyManualSettle(workspace);
        if (!wrote.ok) return writeErr(`Failed to settle "${label}"`, wrote);
        return ok(`Settled "${label}".`, { workspaceId: workspace.id, status: "settled", deferredUntilTurnComplete: false });
      });
    },
  });

  const shelfTool = defineAgentTool({
    name: "sidebar_shelf",
    title: "Sidebar: Move workspace shelf",
    description:
      "Move a workspace to another sidebar shelf (wake, unsettle, pin/unpin, hide/unhide, move_to_action, move_to_review). Only call when explicitly instructed by the user—never on your own.",
    input: shelfInputSchema,
    async execute(input, context) {
      return withWorkspace(deps, context, input.workspaceId, async ({ monitor, workspace, meta }) => {
        const state = readSidebarState(meta);
        const label = wsName(workspace);
        const nowIso = getNow().toISOString();
        const tryPin = async (pinned: boolean) => {
          try {
            await context.paseo.workspaces.ref(workspace.id).setPinned(pinned);
            return null;
          } catch (error) {
            return err(`Failed to ${pinned ? "pin" : "unpin"} "${label}": ${errorMessage(error)}`);
          }
        };

        if (input.action === "move_to_action") {
          if (workspace.id === context.agent.workspaceId) {
            const pending = monitor.schedulePostTurnAction(workspace.id, context.agent.id, "move_to_action", workspace);
            return ok(`Scheduled "${label}" to move to Action once this turn completes and the workspace is idle.`, {
              workspaceId: workspace.id,
              action: input.action,
              status: "scheduled",
              deferredUntilTurnComplete: true,
              requestedAt: pending.requestedAt,
            });
          }
          if (BUSY_STATUSES.has(workspace.status)) {
            return err(`Workspace "${label}" is currently ${workspace.status} and cannot move to Action until it finishes.`);
          }
          const moved = await monitor.applyMoveToAction(workspace);
          return moved.ok
            ? ok(`Moved "${label}" to Action.`, { workspaceId: workspace.id, action: input.action, status: "moved", deferredUntilTurnComplete: false })
            : writeErr(`Failed to move "${label}" to Action`, moved);
        }

        if (input.action === "pin" || input.action === "unpin") {
          const pinErr = await tryPin(input.action === "pin");
          if (pinErr) return pinErr;
          if (input.action === "pin") {
            monitor.cancelPendingPostTurnAction(workspace.id);
            if (state.settled || state.hidden) {
              const wrote = await monitor.writeMetadata(workspace.id, {
                [STATE_META_KEY]: { ...state, settled: false, settledAt: null, settledReason: null, hidden: false, hiddenAt: null, unsettledAt: nowIso },
              });
              if (!wrote.ok) return writeErr(`Pinned "${label}", but failed to update sidebar state`, wrote);
            }
          }
          return ok(`${input.action === "pin" ? "Pinned" : "Unpinned"} "${label}".`, {
            workspaceId: workspace.id,
            action: input.action,
            status: "moved",
          });
        }

        if (input.action === "hide" && workspace.pinnedAt != null) {
          const pinErr = await tryPin(false);
          if (pinErr) return pinErr;
        }

        monitor.cancelPendingPostTurnAction(workspace.id);
        const patches: Record<Exclude<typeof input.action, "move_to_action" | "pin" | "unpin">, { patch: Record<string, unknown>; msg: string }> = {
          wake: {
            patch: {
              [SNOOZE_META_KEY]: null,
              ...(state.woke || state.action || state.settled
                ? { [STATE_META_KEY]: { ...state, ...CLEAR_SHELF_FLAGS, hidden: state.hidden, hiddenAt: state.hiddenAt, unsettledAt: nowIso } }
                : {}),
            },
            msg: `Woke "${label}" back to Active.`,
          },
          unsettle: {
            patch: {
              [STATE_META_KEY]: { ...state, ...CLEAR_SHELF_FLAGS, hidden: state.hidden, hiddenAt: state.hiddenAt, woke: state.woke, unsettledAt: nowIso, activeOrderKey: null },
            },
            msg: `Un-settled "${label}" back to Active.`,
          },
          hide: {
            patch: {
              [SNOOZE_META_KEY]: null,
              [BABYSIT_META_KEY]: null,
              [STATE_META_KEY]: { ...state, ...CLEAR_SHELF_FLAGS, hidden: true, hiddenAt: nowIso, pinOrderKey: null, activeOrderKey: null },
            },
            msg: `Moved "${label}" to Hidden.`,
          },
          unhide: {
            patch: { [STATE_META_KEY]: { ...state, hidden: false, hiddenAt: null, unsettledAt: nowIso, activeOrderKey: null } },
            msg: `Unhid "${label}" back to Active.`,
          },
          move_to_review: {
            patch: {
              [SNOOZE_META_KEY]: null,
              [STATE_META_KEY]: { ...state, ...CLEAR_SHELF_FLAGS, woke: state.woke, unsettledAt: nowIso, activeOrderKey: null },
            },
            msg: `Moved "${label}" to Review/Active.`,
          },
        };
        const { patch, msg } = patches[input.action];
        const wrote = await monitor.writeMetadata(workspace.id, patch);
        return wrote.ok
          ? ok(msg, { workspaceId: workspace.id, action: input.action, status: "moved" })
          : writeErr(`Failed to apply "${input.action}" to "${label}"`, wrote);
      });
    },
  });

  const configureTool = defineAgentTool({
    name: "sidebar_configure",
    title: "Sidebar: Configure workspace options",
    description:
      "Update sidebar options on a workspace (link/clear GitHub URLs, PR babysit, auto-settle, poll GitHub now, or regenerate title). Only call when explicitly instructed by the user—never on your own.",
    input: configureInputSchema,
    async execute(input, context) {
      if (
        input.githubUrls === undefined &&
        input.babysit === undefined &&
        input.autoSettle === undefined &&
        input.checkGitHubNow !== true &&
        input.regenerateTitle !== true
      ) {
        return err("Provide at least one option: githubUrls, babysit, autoSettle, checkGitHubNow, or regenerateTitle.");
      }
      let parsedTargets: GitHubTarget[] | null = null;
      if (input.githubUrls !== undefined) {
        const parsed = parseUrls(input.githubUrls);
        if (typeof parsed === "string") return err(parsed);
        parsedTargets = parsed;
      }

      return withWorkspace(deps, context, input.workspaceId, async ({ monitor, workspace, meta }) => {
        const settings = deps.getSettings();
        const state = readSidebarState(meta);
        const snooze = readWorkspaceSnooze(meta);
        const currentPr = readWorkspacePr(meta);
        const label = wsName(workspace);
        const nowIso = getNow().toISOString();

        if (input.checkGitHubNow === true && !snooze?.github) {
          return err(`Workspace "${label}" is not currently snoozed on GitHub activity.`);
        }

        let nextState: WorkspaceSidebarState = { ...state };
        const patch: Record<string, unknown> = {};
        const changes: string[] = [];
        let stateChanged = false;

        if (parsedTargets !== null) {
          const nextPrimary = parsedTargets[0] ?? null;
          const nextList = parsedTargets.length > 1 ? parsedTargets : null;
          const primaryUnchanged =
            state.githubTarget?.kind === nextPrimary?.kind &&
            state.githubTarget?.url === nextPrimary?.url &&
            state.githubTarget?.number === nextPrimary?.number;
          const listUnchanged =
            (state.githubTargets ?? []).map(gitHubTargetIdentity).join("|") ===
            (nextList ?? []).map(gitHubTargetIdentity).join("|");
          if (!primaryUnchanged || !listUnchanged) {
            nextState = { ...nextState, githubTarget: nextPrimary, githubTargets: nextList };
            stateChanged = true;
          }
          const hadManual = state.githubTarget !== null || Boolean(state.githubTargets?.length);
          if (nextPrimary?.kind === "pr") {
            if (!primaryUnchanged || !doesPrSummaryMatchTarget(currentPr, nextPrimary)) {
              patch[PR_META_KEY] = buildPlaceholderManualPrSummary(nextPrimary);
            }
          } else if (nextPrimary?.kind === "issue" || (nextPrimary === null && hadManual)) {
            patch[PR_META_KEY] = null;
          }
          changes.push(parsedTargets.length ? `linked ${fmtTargets(parsedTargets)}` : "cleared manual GitHub link");
        }

        if (input.babysit !== undefined) {
          const nextOverride = input.babysit === "default" ? null : input.babysit === "on";
          const effective = resolveEffectiveBabysit({ babysit: nextOverride }, settings.babysitByDefault);
          nextState = { ...nextState, babysit: nextOverride };
          stateChanged = true;
          if (!effective) patch[BABYSIT_META_KEY] = null;
          changes.push(input.babysit === "default" ? `PR babysit default (${effective ? "on" : "off"})` : `PR babysit ${input.babysit}`);
        }

        if (input.autoSettle !== undefined) {
          nextState = { ...nextState, autoSettleDisabled: !input.autoSettle };
          stateChanged = true;
          changes.push(`auto-settle ${input.autoSettle ? "enabled" : "disabled"}`);
        }

        if (input.regenerateTitle === true) {
          nextState = { ...nextState, regenerateTitleRequestedAt: nowIso, regenerateTitleError: null };
          stateChanged = true;
          changes.push("requested title regeneration");
        }

        if (stateChanged) patch[STATE_META_KEY] = nextState;
        if (input.checkGitHubNow === true && snooze?.github) {
          patch[SNOOZE_META_KEY] = { ...snooze, github: { ...snooze.github, checkRequestedAt: nowIso } } satisfies WorkspaceSnooze;
          changes.push("triggered immediate GitHub poll");
        }

        const wrote = await monitor.writeMetadata(workspace.id, patch);
        if (!wrote.ok) return writeErr(`Failed to update options for "${label}"`, wrote);
        return ok(`Updated sidebar options for "${label}": ${changes.join("; ")}.`, { workspaceId: workspace.id, changes });
      });
    },
  });

  return [getStateTool, snoozeTool, settleTool, shelfTool, configureTool];
}
