import type { WorkspaceIndicator } from "@getpaseo/plugin";
import { execCommand } from "@getpaseo/plugin/server";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type { WorkspaceSidebarState, WorkspaceSnooze } from "../shared/metadata";
import { isSettledWorkspaceResumed } from "../shared/sections";
import type { SidebarHostValues } from "../shared/settings";

const DAY_MS = 24 * 60 * 60_000;
const GIT_TIMEOUT_MS = 10_000;
const GIT_FETCH_TIMEOUT_MS = 20_000;
const IGNORED_FILES_MAX_BYTES = 64 * 1024;
const ALLOWED_IGNORED_ENTRY_RE = /(^|\/)node_modules\/$/;

export type AutoArchiveReason = "pr_merged" | "inactivity" | "unchanged";

export interface AutoArchiveWorkspaceInput {
  readonly id: string;
  readonly status: WorkspaceIndicator;
  readonly projectKind: "directory" | "git" | "non_git" | null;
  readonly workspaceKind: "directory" | "worktree" | "checkout" | "local_checkout";
  readonly workspaceDirectory: string | null;
  readonly projectRootPath: string | null;
  readonly branch: string | null;
  readonly isPaseoOwnedWorktree: boolean;
  readonly hasRunningScripts: boolean;
  readonly pinnedAt?: string | null;
  readonly background?: boolean;
  readonly archivingAt?: string | null;
  readonly createdAt?: string | null;
  readonly lastPromptAt?: string | null;
  readonly statusEnteredAt?: string | null;
}

export interface VerifiedPrMergeState {
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly headRefName: string | null;
  readonly baseRefName: string | null;
  readonly headRefOid: string | null;
}

export interface LocalWorktreeGitState {
  readonly isRepo: boolean;
  readonly branch: string | null;
  readonly hasWorkingTreeChanges: boolean;
  readonly headSha: string | null;
  readonly hasDisallowedIgnoredFiles: boolean;
}

export interface TerminalEntry {
  readonly workspaceId: string;
  readonly cwd: string;
}

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function buildNonInteractiveGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
  };
}

export function hasAnyAutoArchiveRule(
  settings: Pick<
    SidebarHostValues,
    "archiveSettledOnPrMerged" | "archiveSettledAfterDays" | "archiveSettledUnchanged"
  >,
): boolean {
  return (
    settings.archiveSettledOnPrMerged ||
    settings.archiveSettledAfterDays > 0 ||
    settings.archiveSettledUnchanged
  );
}

/**
 * Compute the inactivity anchor for a settled workspace.
 * PR metadata refreshes must never reset the inactivity clock; settledAt is
 * included so "after N days" guarantees the workspace stays settled for at
 * least N days after settling.
 */
export function computeAutoArchiveActivityAtMs(input: {
  readonly createdAt?: string | null;
  readonly lastPromptAt?: string | null;
  readonly statusEnteredAt?: string | null;
  readonly settledAt?: string | null;
}): number {
  return Math.max(
    parseMs(input.createdAt),
    parseMs(input.lastPromptAt),
    parseMs(input.statusEnteredAt),
    parseMs(input.settledAt),
  );
}

/**
 * Pure cheap pre-check enforcing worktree auto-archive guards, scoped to
 * settled Paseo-owned git worktrees.
 */
export function isAutoArchiveEligiblePrecheck(input: {
  readonly workspace: AutoArchiveWorkspaceInput;
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze | null;
  readonly settings: Pick<
    SidebarHostValues,
    "archiveSettledOnPrMerged" | "archiveSettledAfterDays" | "archiveSettledUnchanged"
  >;
}): boolean {
  const { workspace, state, snooze, settings } = input;
  if (!hasAnyAutoArchiveRule(settings)) return false;
  if (workspace.background || workspace.archivingAt != null) return false;
  if (!state.settled || state.hidden || state.autoSettleDisabled) return false;
  if (workspace.pinnedAt != null || snooze !== null) return false;
  if (
    workspace.status === "running" ||
    workspace.status === "waiting" ||
    workspace.status === "needs_input" ||
    workspace.status === "failed"
  ) {
    return false;
  }
  if (
    isSettledWorkspaceResumed({
      state,
      indicator: workspace.status,
      lastPromptAt: workspace.lastPromptAt ?? null,
    })
  ) {
    return false;
  }
  if (workspace.hasRunningScripts) return false;
  if (workspace.projectKind !== "git" || workspace.workspaceKind !== "worktree") return false;
  if (!workspace.isPaseoOwnedWorktree) return false;
  if (!workspace.workspaceDirectory || !workspace.branch) return false;
  return true;
}

export function isAutoArchiveInactivityEligible(input: {
  readonly activityAtMs: number;
  readonly archiveSettledAfterDays: number;
  readonly nowMs: number;
}): boolean {
  if (input.archiveSettledAfterDays <= 0 || input.activityAtMs <= 0) return false;
  return input.nowMs - input.activityAtMs >= input.archiveSettledAfterDays * DAY_MS;
}

/**
 * Whether the host's pull request proves this worktree's HEAD was merged.
 * A squash or rebase merge leaves HEAD outside the default branch, so the
 * merged pull request then has to name this exact branch, base, and commit SHA.
 */
export function isPullRequestVerifiedMerged(
  pullRequest: VerifiedPrMergeState | null,
  worktree: {
    readonly branch: string;
    readonly defaultBranch: string;
    readonly headSha: string;
    readonly integrated: boolean;
  },
): boolean {
  return (
    pullRequest?.state === "MERGED" &&
    (worktree.integrated ||
      (pullRequest.headRefName === worktree.branch &&
        pullRequest.baseRefName === worktree.defaultBranch &&
        pullRequest.headRefOid === worktree.headSha))
  );
}

/**
 * Whether every assigned pull request is merged AND at least one of them
 * proves this worktree's HEAD was merged (by git ancestry or exact
 * branch/base/HEAD SHA match). Fails closed if any PR is missing or not MERGED.
 */
export function areAllPullRequestsVerifiedMerged(
  pullRequests: ReadonlyArray<VerifiedPrMergeState | null>,
  worktree: {
    readonly branch: string;
    readonly defaultBranch: string;
    readonly headSha: string;
    readonly integrated: boolean;
  },
): boolean {
  if (pullRequests.length === 0) return false;
  if (!pullRequests.every((pr) => pr?.state === "MERGED")) return false;
  return pullRequests.some((pr) => isPullRequestVerifiedMerged(pr, worktree));
}

/**
 * Whether every assigned pull request is confirmed MERGED or CLOSED (none OPEN
 * or missing). Prevents `archiveSettledUnchanged` from archiving a multi-PR
 * worktree after one of its PRs is regular-merged into the default branch while
 * another assigned PR is still open.
 */
export function areAllPullRequestsFinished(
  pullRequests: ReadonlyArray<VerifiedPrMergeState | null>,
): boolean {
  return (
    pullRequests.length > 0 &&
    pullRequests.every((pr) => pr?.state === "MERGED" || pr?.state === "CLOSED")
  );
}

/**
 * True when `target` is strictly inside `root` (not equal, not outside).
 */
export function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * True if git's NUL-delimited ignored file listing contains anything other than
 * reproducible `node_modules/` directories (or was truncated).
 * Ignored files can contain `.env` secrets or local datasets and block auto-archive.
 */
export function hasDisallowedIgnoredEntries(stdout: string, truncated = false): boolean {
  if (truncated) return true;
  return stdout
    .split("\0")
    .some((entry) => entry !== "" && !ALLOWED_IGNORED_ENTRY_RE.test(entry));
}

export function isTerminalBlockingWorktree(
  terminals: ReadonlyArray<TerminalEntry>,
  workspaceId: string,
  worktreePath: string,
): boolean {
  const resolvedWorktree = path.resolve(worktreePath);
  return terminals.some((terminal) => {
    if (terminal.workspaceId === workspaceId) return true;
    if (!terminal.cwd) return false;
    const resolvedCwd = path.resolve(terminal.cwd);
    return resolvedCwd === resolvedWorktree || isPathInside(resolvedWorktree, resolvedCwd);
  });
}

export function parseDefaultBranchFromRemoteHeadRef(
  stdout: string,
  remoteName: string,
): string | null {
  const ref = stdout.trim();
  const prefix = `refs/remotes/${remoteName}/`;
  if (!ref.startsWith(prefix)) return null;
  const branch = ref.slice(prefix.length).trim();
  return branch.length > 0 ? branch : null;
}

export interface ResolvedProjectRoot {
  readonly resolved: string;
  readonly real: string | null;
}

/**
 * Resolve each project root path (logical + canonical realpath) once per sweep
 * so `verifyWorktreeDirectorySafety` avoids O(workspaces × projects) realpath syscalls.
 */
export async function resolveProjectRootEntries(
  projectRoots: ReadonlyArray<string>,
): Promise<ReadonlyArray<ResolvedProjectRoot>> {
  const unique = new Set<string>();
  for (const projectRoot of projectRoots) {
    if (!projectRoot) continue;
    unique.add(path.resolve(projectRoot));
  }
  return Promise.all(
    Array.from(unique, async (resolved): Promise<ResolvedProjectRoot> => {
      try {
        return { resolved, real: await realpath(resolved) };
      } catch {
        return { resolved, real: null };
      }
    }),
  );
}

/**
 * Verify the on-disk worktree directory is a real, non-symlinked linked git
 * worktree that does not equal or contain any known project root.
 */
export async function verifyWorktreeDirectorySafety(
  worktreePath: string,
  projectRoots: ReadonlyArray<string | ResolvedProjectRoot>,
): Promise<{ readonly ok: true; readonly realPath: string } | { readonly ok: false }> {
  const resolved = path.resolve(worktreePath);
  let realPath: string;
  let realParent: string;
  try {
    realPath = await realpath(resolved);
    realParent = await realpath(path.dirname(resolved));
  } catch {
    return { ok: false };
  }

  // Reject symlinked worktree directory itself (a symlinked parent mount is fine).
  if (realPath !== path.join(realParent, path.basename(resolved))) {
    return { ok: false };
  }
  // Never operate on a filesystem root.
  if (path.parse(realPath).root === realPath) {
    return { ok: false };
  }

  // Never touch a directory equal to or containing any project root.
  for (const entry of projectRoots) {
    if (!entry) continue;
    const resolvedProject = typeof entry === "string" ? path.resolve(entry) : entry.resolved;
    if (
      resolvedProject === resolved ||
      isPathInside(resolved, resolvedProject) ||
      resolvedProject === realPath ||
      isPathInside(realPath, resolvedProject)
    ) {
      return { ok: false };
    }
    let realProject: string | null;
    if (typeof entry === "string") {
      try {
        realProject = await realpath(resolvedProject);
      } catch {
        realProject = null;
      }
    } else {
      realProject = entry.real;
    }
    if (realProject && (realProject === realPath || isPathInside(realPath, realProject))) {
      return { ok: false };
    }
  }

  // A linked git worktree has a `.git` regular file (never a directory or symlink).
  try {
    const gitEntry = await lstat(path.join(realPath, ".git"));
    if (!gitEntry.isFile()) return { ok: false };
  } catch {
    return { ok: false };
  }

  return { ok: true, realPath };
}

/**
 * Parse `git status --porcelain=v2 --branch --ignored=matching -z` output into
 * branch, HEAD commit SHA, cleanliness, and disallowed ignored files in one pass.
 */
export function parsePorcelainV2WorktreeStatus(stdout: string): LocalWorktreeGitState {
  let branch: string | null = null;
  let headSha: string | null = null;
  let hasWorkingTreeChanges = false;
  let hasDisallowedIgnoredFiles = false;

  for (const entry of stdout.split("\0")) {
    if (entry === "") continue;
    if (entry.startsWith("# ")) {
      if (entry.startsWith("# branch.oid ")) {
        const oid = entry.slice("# branch.oid ".length).trim();
        headSha = oid && !oid.startsWith("(") ? oid : null;
      } else if (entry.startsWith("# branch.head ")) {
        const head = entry.slice("# branch.head ".length).trim();
        branch = head && !head.startsWith("(") ? head : null;
      }
      continue;
    }
    if (entry.startsWith("! ")) {
      const ignoredPath = entry.slice(2);
      if (ignoredPath !== "" && !ALLOWED_IGNORED_ENTRY_RE.test(ignoredPath)) {
        hasDisallowedIgnoredFiles = true;
      }
      continue;
    }
    // Any other entry (1/2/u/?) is a staged, unstaged, unmerged, or untracked change.
    hasWorkingTreeChanges = true;
    break;
  }

  return {
    isRepo: true,
    branch,
    hasWorkingTreeChanges,
    headSha,
    hasDisallowedIgnoredFiles,
  };
}

/**
 * Inspect local git cleanliness, checked-out branch, HEAD commit, and ignored
 * files in a linked worktree using a single git subprocess. Fails closed on error
 * or buffer overflow (>64 KB).
 */
export async function inspectLocalWorktreeGitState(
  worktreePath: string,
): Promise<LocalWorktreeGitState | null> {
  const env = buildNonInteractiveGitEnv();
  try {
    const { stdout } = await execCommand(
      "git",
      ["status", "--porcelain=v2", "--branch", "--ignored=matching", "-z"],
      {
        cwd: worktreePath,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: IGNORED_FILES_MAX_BYTES,
        env,
      },
    );
    return parsePorcelainV2WorktreeStatus(stdout);
  } catch {
    return null;
  }
}

export async function resolvePrimaryRemoteName(repositoryCwd: string): Promise<string | null> {
  const env = buildNonInteractiveGitEnv();
  try {
    const { stdout } = await execCommand("git", ["remote"], {
      cwd: repositoryCwd,
      timeout: GIT_TIMEOUT_MS,
      env,
    });
    const remotes = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (remotes.length === 0) return null;
    if (remotes.includes("origin")) return "origin";
    return remotes[0] ?? null;
  } catch {
    return null;
  }
}

export async function resolveRemoteDefaultBranchName(
  repositoryCwd: string,
  remoteName: string,
): Promise<string | null> {
  const env = buildNonInteractiveGitEnv();
  try {
    const { stdout } = await execCommand("git", ["symbolic-ref", `refs/remotes/${remoteName}/HEAD`], {
      cwd: repositoryCwd,
      timeout: GIT_TIMEOUT_MS,
      env,
    });
    const parsed = parseDefaultBranchFromRemoteHeadRef(stdout, remoteName);
    if (parsed) return parsed;
  } catch {
    // Fall through to unambiguous main/master remote ref check.
  }

  const found: string[] = [];
  for (const candidate of ["main", "master"]) {
    try {
      await execCommand(
        "git",
        ["show-ref", "--verify", "--quiet", `refs/remotes/${remoteName}/${candidate}`],
        {
          cwd: repositoryCwd,
          timeout: GIT_TIMEOUT_MS,
          env,
        },
      );
      found.push(candidate);
    } catch {
      // Not present
    }
  }
  return found.length === 1 ? found[0]! : null;
}

export async function fetchRemoteTrackingBranch(
  repositoryCwd: string,
  remoteName: string,
  remoteBranch: string,
): Promise<boolean> {
  const env = buildNonInteractiveGitEnv();
  try {
    await execCommand(
      "git",
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--",
        remoteName,
        `+refs/heads/${remoteBranch}:refs/remotes/${remoteName}/${remoteBranch}`,
      ],
      {
        cwd: repositoryCwd,
        timeout: GIT_FETCH_TIMEOUT_MS,
        env,
      },
    );
    return true;
  } catch {
    return false;
  }
}

export async function resolveCommitSha(cwd: string, revision: string): Promise<string | null> {
  const env = buildNonInteractiveGitEnv();
  try {
    const { stdout } = await execCommand("git", ["rev-parse", "--verify", `${revision}^{commit}`], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      env,
    });
    const sha = stdout.trim();
    return sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Returns `true` if `headSha` is an ancestor of `baseSha`, `false` if not,
 * or `null` if git could not determine ancestry (fail-closed).
 */
export async function isCommitAncestor(
  cwd: string,
  headSha: string,
  baseSha: string,
): Promise<boolean | null> {
  const env = buildNonInteractiveGitEnv();
  try {
    await execCommand("git", ["merge-base", "--is-ancestor", headSha, baseSha], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      env,
    });
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 1) {
      return false;
    }
    return null;
  }
}
