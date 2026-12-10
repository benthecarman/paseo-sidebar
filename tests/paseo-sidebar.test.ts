import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import {
  isDarkSurface,
  RUNNING_STATUS_COLOR_DARK,
  RUNNING_STATUS_COLOR_LIGHT,
  runningStatusColor,
} from "../shared/colors";
import {
  normalizeGitHubHost,
  parseGitHubRemoteUrl,
  parseGitHubUrl,
} from "../shared/github-url";
import {
  DEFAULT_GITHUB_TRIGGERS,
  DEFAULT_SIDEBAR_STATE,
  ICON_META_KEY,
  parseSidebarStateValue,
  parseWorkspacePrValue,
  parseWorkspaceProjectIconValue,
  PR_META_KEY,
  prSummariesEqual,
  readSidebarState,
  readWorkspaceProjectIcon,
  readWorkspaceSnooze,
  SNOOZE_META_KEY,
  STATE_META_KEY,
  type GitHubSnooze,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import {
  classifyWorkspaces,
  computeReorderAssignments,
  createSidebarWorkspaceQuery,
  formatWorkingDuration,
  isSettledWorkspaceResumed,
  resolveWorkspaceSection,
  shouldRecedeWorkspace,
  type SidebarGroupKey,
} from "../shared/sections";
import { DEFAULT_HOST_SETTINGS } from "../shared/settings";
import {
  formatSnoozeBadge,
  formatSnoozeCountdown,
  formatTimeAmPm,
  nextSnoozeWakeMs,
  relativeAgeTickIntervalMs,
  resolveCustomSnooze,
  resolveSnoozePresets,
  snoozeBadgeTickIntervalMs,
} from "../shared/snooze";
import {
  computeAutoArchiveActivityAtMs,
  hasDisallowedIgnoredEntries,
  isAutoArchiveEligiblePrecheck,
  isAutoArchiveInactivityEligible,
  isPullRequestVerifiedMerged,
  isTerminalBlockingWorktree,
  parseDefaultBranchFromRemoteHeadRef,
  parsePorcelainV2WorktreeStatus,
  verifyWorktreeDirectorySafety,
  type AutoArchiveWorkspaceInput,
} from "../server/auto-archive";
import { evaluateAutoSettleCandidate } from "../server/auto-settle";
import {
  assertAuthMatchesEndpoint,
  buildScopedGhAuthEnv,
  GitHubAuthStore,
} from "../server/github-auth";
import {
  extractCheckoutGitHubRemotes,
  fetchTargetDetail,
  probeTargetsBatch,
  selectPreferredBranchPr,
  type BranchPrCandidate,
  type TargetDetailSnapshot,
} from "../server/github-client";
import {
  buildBaselineFromDetail,
  evaluateGitHubActivity,
  hasProbeChanged,
  isActorIgnored,
} from "../server/github-watcher";
import {
  buildManualPrSummary,
  deriveChecksState,
  normalizeRuntimePrSummary,
} from "../server/pr-sync";
import { ProjectIconStore } from "../server/project-icons";
import { WorkspaceMonitor } from "../server/workspace-monitor";
import {
  buildTextOnlyTitleAgentConfig,
  resolveTitleGenerationCandidates,
  sanitizeGeneratedTitle,
  supportsEnforcedTextOnlyTitleGeneration,
  type ProviderSnapshotLike,
} from "../server/title-generator";
import {
  isSafeHttpsUrl,
  isSafeRasterDataUri,
  isSafeSvgMarkup,
  normalizeAndValidateSvg,
} from "../shared/safe-content";
import { reconcileWorkingHolds } from "../shared/working-hold";

function makeWorkspace(
  id: string,
  overrides: Partial<PluginWorkspaceSnapshot> = {},
): PluginWorkspaceSnapshot {
  return {
    ref: { kind: "workspace", hostId: "host-1", id, key: `host-1:${id}` },
    hostId: "host-1",
    project: { kind: "project", hostId: "host-1", id: "proj-1", key: "host-1:proj-1" },
    pinnedAt: null,
    labels: [],
    background: false,
    branch: "feat/test",
    createdAt: "2026-12-01T10:00:00.000Z",
    lastPromptAt: "2026-12-01T10:05:00.000Z",
    parentAgent: null,
    parentWorkspace: null,
    indicator: "done",
    indicatorLabel: "Done",
    id,
    projectId: "proj-1",
    projectDisplayName: "paseo",
    projectRootPath: "/repo",
    directory: "/repo",
    projectKind: "git",
    kind: "worktree",
    name: id,
    title: id,
    status: "done",
    statusEnteredAt: "2026-12-01T10:10:00.000Z",
    archivingAt: null,
    diffStat: null,
    metadata: {},
    ...overrides,
  };
}

describe("GitHub URL & remote parsing", () => {
  it("parses PR and issue URLs including enterprise hosts and strips query/hash", () => {
    expect(parseGitHubUrl("https://github.com/GetPaseo/Paseo/pull/11644?w=1#discussion")).toEqual({
      kind: "pr",
      host: "github.com",
      owner: "getpaseo",
      repo: "paseo",
      number: 11644,
      url: "https://github.com/getpaseo/paseo/pull/11644",
    });

    expect(parseGitHubUrl("https://git.corp.example/Org/Repo/issues/42")).toEqual({
      kind: "issue",
      host: "git.corp.example",
      owner: "org",
      repo: "repo",
      number: 42,
      url: "https://git.corp.example/org/repo/issues/42",
    });

    expect(parseGitHubUrl("https://github.com/owner/repo/commits/main")).toBeNull();
    expect(parseGitHubUrl("not a url")).toBeNull();
  });

  it("parses SSH, SCP, and HTTPS git remotes", () => {
    expect(parseGitHubRemoteUrl("git@github.com:benthecarman/paseo.git")).toEqual({
      host: "github.com",
      owner: "benthecarman",
      repo: "paseo",
    });
    expect(parseGitHubRemoteUrl("https://github.com/getpaseo/paseo.git")).toEqual({
      host: "github.com",
      owner: "getpaseo",
      repo: "paseo",
    });
    expect(parseGitHubRemoteUrl("ssh://git@git.corp.example:22/team/app.git")).toEqual({
      host: "git.corp.example",
      owner: "team",
      repo: "app",
    });
  });
});

describe("Snooze presets, AM/PM formatting, and countdowns", () => {
  it("formats AM/PM times and collapses Next week on Sunday when identical to Tomorrow", () => {
    // 2026-12-06 is a Sunday at 10:00 AM local time
    const sunday = new Date(2026, 11, 6, 10, 0, 0);
    const presets = resolveSnoozePresets(sunday);
    expect(presets.map((p) => p.id)).toEqual(["hour", "three-hours", "evening", "tomorrow"]);
    expect(formatTimeAmPm(new Date(2026, 11, 6, 0, 5))).toBe("12:05 AM");
    expect(formatTimeAmPm(new Date(2026, 11, 6, 18, 0))).toBe("6:00 PM");
  });

  it("hides This evening when less than 1 hour before 6:00 PM", () => {
    const wednesday530 = new Date(2026, 11, 2, 17, 30, 0);
    const presets = resolveSnoozePresets(wednesday530);
    expect(presets.map((p) => p.id)).toEqual(["hour", "three-hours", "tomorrow", "next-week"]);
  });

  it("validates custom snooze durations and rejects past dates", () => {
    const now = new Date(2026, 11, 5, 16, 0, 0);
    const plus2h = resolveCustomSnooze({ mode: "duration", amount: "2", unit: "hours" }, now);
    expect(plus2h).toBe(new Date(now.getTime() + 2 * 3_600_000).toISOString());
    expect(resolveCustomSnooze({ mode: "duration", amount: "0", unit: "hours" }, now)).toBeNull();
    expect(resolveCustomSnooze({ mode: "date", date: "2020-01-01", time: "09:00" }, now)).toBeNull();
  });

  it("computes countdowns, badges, and soonest wake time cleanly", () => {
    const nowMs = Date.parse("2026-12-05T16:00:00.000Z");
    expect(formatSnoozeCountdown("2026-12-05T16:00:10.000Z", nowMs)).toBe("1m");
    expect(formatSnoozeCountdown("2026-12-05T18:00:00.000Z", nowMs)).toBe("2h");

    const ghSnooze: WorkspaceSnooze = {
      mode: "github+time",
      snoozedAt: "2026-12-05T15:00:00.000Z",
      snoozedUntil: "2026-12-07T16:00:00.000Z",
      github: {
        target: {
          kind: "pr",
          host: "github.com",
          owner: "o",
          repo: "r",
          number: 266,
          url: "https://github.com/o/r/pull/266",
        },
        triggers: DEFAULT_GITHUB_TRIGGERS,
        baseline: null,
        status: "watching",
        checkRequestedAt: null,
        lastError: null,
      },
    };
    expect(formatSnoozeBadge(ghSnooze, nowMs)).toBe("#266 · 2d");
    expect(
      nextSnoozeWakeMs(
        [
          ghSnooze,
          { mode: "time", snoozedAt: "2026-12-05T15:00:00.000Z", snoozedUntil: "2026-12-05T17:00:00.000Z", github: null },
        ],
        nowMs,
      ),
    ).toBe(Date.parse("2026-12-05T17:00:00.000Z"));
  });
});

describe("Section classification & ordering", () => {
  it("enforces hidden > snoozed > settled > pinned > active precedence", () => {
    const nowMs = Date.parse("2026-12-05T16:00:00.000Z");
    const futureSnooze: WorkspaceSnooze = {
      mode: "time",
      snoozedAt: "2026-12-05T15:00:00.000Z",
      snoozedUntil: "2026-12-05T18:00:00.000Z",
      github: null,
    };

    // Snoozed wins over pinned & running
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: "2026-12-01T00:00:00.000Z", indicator: "running" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: futureSnooze,
        nowMs,
      }),
    ).toBe("snoozed");

    // Pinned stays in Pinned even when running
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: "2026-12-01T00:00:00.000Z", indicator: "running" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        nowMs,
      }),
    ).toBe("pinned");

    // Unpinned running stays in Active (receded inline, no Working shelf)
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "running" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        nowMs,
      }),
    ).toBe("active");
  });

  it("filters background/archiving workspaces and computes minimal reorder assignments", () => {
    const nowMs = Date.parse("2026-12-05T16:00:00.000Z");
    const buckets = classifyWorkspaces(
      [
        makeWorkspace("bg", { background: true }),
        makeWorkspace("arch", { archivingAt: "2026-12-05T15:00:00.000Z" }),
        makeWorkspace("a", {
          metadata: { [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, activeOrderKey: "00001000" } },
        }),
        makeWorkspace("b", {
          metadata: { [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, activeOrderKey: "00002000" } },
        }),
        makeWorkspace("settled", {
          metadata: {
            [STATE_META_KEY]: {
              ...DEFAULT_SIDEBAR_STATE,
              settled: true,
              settledAt: "2026-12-05T12:00:00.000Z",
            },
          },
        }),
      ],
      { nowMs },
    );

    expect(buckets.active.map((x) => x.snapshot.id)).toEqual(["a", "b"]);
    expect(buckets.settled.map((x) => x.snapshot.id)).toEqual(["settled"]);

    const assignments = computeReorderAssignments(
      [
        { key: "host-1:a", currentOrderKey: "00001000" },
        { key: "host-1:b", currentOrderKey: "00002000" },
      ],
      1,
      0,
    );
    expect(assignments).toEqual([
      { key: "host-1:b", orderKey: "00001000" },
      { key: "host-1:a", orderKey: "00002000" },
    ]);
  });
});

describe("getpaseo/paseo#11644 regression guard — multi-owner open PR preference", () => {
  const mkCandidate = (overrides: Partial<BranchPrCandidate>): BranchPrCandidate => ({
    number: 1,
    url: "https://github.com/upstream/repo/pull/1",
    state: "OPEN",
    isDraft: false,
    updatedAt: "2026-12-05T10:00:00.000Z",
    headRefOid: "abc",
    headRepositoryOwner: "forkowner",
    checksState: "passed",
    reviewDecision: null,
    ...overrides,
  });

  it("prefers open upstream PR when primary fork owner only has a closed PR", () => {
    const selected = selectPreferredBranchPr(
      [
        mkCandidate({ number: 10, state: "CLOSED", headRepositoryOwner: "forkowner", updatedAt: "2026-12-05T12:00:00.000Z" }),
        mkCandidate({ number: 11, state: "OPEN", headRepositoryOwner: "upstream", updatedAt: "2026-12-05T11:00:00.000Z" }),
      ],
      { primaryOwner: "forkowner", allowedOwners: new Set(["forkowner", "upstream"]) },
    );
    expect(selected?.number).toBe(11);
  });

  it("keeps primary owner precedence when both owners have open PRs and ignores strangers", () => {
    const selected = selectPreferredBranchPr(
      [
        mkCandidate({ number: 12, state: "OPEN", headRepositoryOwner: "stranger", updatedAt: "2026-12-05T15:00:00.000Z" }),
        mkCandidate({ number: 11, state: "OPEN", headRepositoryOwner: "upstream", updatedAt: "2026-12-05T14:00:00.000Z" }),
        mkCandidate({ number: 10, state: "OPEN", headRepositoryOwner: "forkowner", updatedAt: "2026-12-05T13:00:00.000Z" }),
      ],
      { primaryOwner: "forkowner", allowedOwners: new Set(["forkowner", "upstream"]) },
    );
    expect(selected?.number).toBe(10);
  });

  it("excludes ephemeral paseo-pr-* remotes when collecting checkout owners", () => {
    const remoteOut = [
      "origin\tgit@github.com:benthecarman/paseo.git (fetch)",
      "upstream\thttps://github.com/getpaseo/paseo.git (fetch)",
      "paseo-pr-999\thttps://github.com/stranger/paseo.git (fetch)",
    ].join("\n");
    const { allowedOwners } = extractCheckoutGitHubRemotes(remoteOut, "github.com");
    expect([...allowedOwners].sort()).toEqual(["benthecarman", "getpaseo"]);
  });
});

describe("GitHub watcher activity diffing, bot filtering, and 2-stage probe", () => {
  const target = {
    kind: "pr" as const,
    host: "github.com",
    owner: "getpaseo",
    repo: "paseo",
    number: 266,
    url: "https://github.com/getpaseo/paseo/pull/266",
  };

  const baseDetail: TargetDetailSnapshot = {
    target,
    state: "OPEN",
    isDraft: false,
    updatedAt: "2026-12-05T15:00:00.000Z",
    headSha: "sha-1",
    checksState: "passed",
    reviewDecision: null,
    comments: [
      {
        id: "c0",
        createdAt: "2026-12-05T14:50:00.000Z",
        url: "https://github.com/getpaseo/paseo/pull/266#issuecomment-0",
        actor: { login: "alice", isBot: false, email: null },
      },
    ],
    reviews: [],
    commits: [
      {
        oid: "sha-1",
        committedDate: "2026-12-05T14:00:00.000Z",
        url: null,
        actor: { login: "benthecarman", isBot: false, email: "ben@example.com" },
      },
    ],
  };

  const baseline = buildBaselineFromDetail(
    baseDetail,
    "2026-12-05T15:00:00.000Z",
    "2026-12-05T15:00:05.000Z",
  );

  const githubSnooze: GitHubSnooze = {
    target,
    triggers: DEFAULT_GITHUB_TRIGGERS,
    baseline,
    status: "watching",
    checkRequestedAt: null,
    lastError: null,
  };

  const snooze: WorkspaceSnooze = {
    mode: "github",
    snoozedAt: "2026-12-05T15:00:00.000Z",
    snoozedUntil: null,
    github: githubSnooze,
  };

  it("ignores self activity and configured bots, but wakes on non-ignored review bots unless ignoreAllBots is on", () => {
    expect(
      isActorIgnored(
        { login: "benthecarman", isBot: false, email: null },
        { selfLogin: "benthecarman", settings: DEFAULT_HOST_SETTINGS },
      ),
    ).toBe(true);
    expect(
      isActorIgnored(
        { login: "dependabot[bot]", isBot: true, email: null },
        { selfLogin: "benthecarman", settings: DEFAULT_HOST_SETTINGS },
      ),
    ).toBe(true);
    expect(
      isActorIgnored(
        { login: "coderabbitai[bot]", isBot: true, email: null },
        { selfLogin: "benthecarman", settings: DEFAULT_HOST_SETTINGS },
      ),
    ).toBe(false);
    expect(
      isActorIgnored(
        { login: "coderabbitai[bot]", isBot: true, email: null },
        {
          selfLogin: "benthecarman",
          settings: { ...DEFAULT_HOST_SETTINGS, ignoreAllBots: true },
        },
      ),
    ).toBe(true);
  });

  it("wakes with highest-signal summary on changes requested over comment", () => {
    const outcome = evaluateGitHubActivity({
      snooze,
      github: githubSnooze,
      state: DEFAULT_SIDEBAR_STATE,
      detail: {
        ...baseDetail,
        updatedAt: "2026-12-05T15:10:00.000Z",
        comments: [
          ...baseDetail.comments,
          {
            id: "c1",
            createdAt: "2026-12-05T15:09:00.000Z",
            url: null,
            actor: { login: "alice", isBot: false, email: null },
          },
        ],
        reviews: [
          {
            id: "r1",
            state: "CHANGES_REQUESTED",
            submittedAt: "2026-12-05T15:10:00.000Z",
            url: "https://github.com/getpaseo/paseo/pull/266#pullrequestreview-1",
            actor: { login: "bob", isBot: false, email: null },
          },
        ],
      },
      selfLogin: "benthecarman",
      settings: DEFAULT_HOST_SETTINGS,
      nowIso: "2026-12-05T15:11:00.000Z",
    });

    expect(outcome).toEqual({
      kind: "wake",
      woke: {
        at: "2026-12-05T15:10:00.000Z",
        reason: "github_review",
        summary: "Changes requested by @bob",
        actor: "bob",
        url: "https://github.com/getpaseo/paseo/pull/266#pullrequestreview-1",
      },
    });
  });

  it("wakes on new commits from others, ignores commits matching self email", () => {
    const selfCommitOutcome = evaluateGitHubActivity({
      snooze,
      github: githubSnooze,
      state: DEFAULT_SIDEBAR_STATE,
      detail: {
        ...baseDetail,
        headSha: "sha-2",
        commits: [
          ...baseDetail.commits,
          {
            oid: "sha-2",
            committedDate: "2026-12-05T15:05:00.000Z",
            url: null,
            actor: { login: null, isBot: false, email: "ben@example.com" },
          },
        ],
      },
      selfLogin: "benthecarman",
      selfEmails: new Set(["ben@example.com"]),
      settings: DEFAULT_HOST_SETTINGS,
      nowIso: "2026-12-05T15:06:00.000Z",
    });
    expect(selfCommitOutcome).toEqual({ kind: "noop" });

    const otherCommitOutcome = evaluateGitHubActivity({
      snooze,
      github: githubSnooze,
      state: DEFAULT_SIDEBAR_STATE,
      detail: {
        ...baseDetail,
        headSha: "sha-3",
        commits: [
          ...baseDetail.commits,
          {
            oid: "sha-3",
            committedDate: "2026-12-05T15:07:00.000Z",
            url: null,
            actor: { login: "carol", isBot: false, email: "carol@example.com" },
          },
        ],
      },
      selfLogin: "benthecarman",
      selfEmails: new Set(["ben@example.com"]),
      settings: DEFAULT_HOST_SETTINGS,
      nowIso: "2026-12-05T15:08:00.000Z",
    });
    expect(otherCommitOutcome.kind).toBe("wake");
    if (otherCommitOutcome.kind === "wake") {
      expect(otherCommitOutcome.woke.summary).toBe("New commit by @carol");
    }
  });

  it("auto-settles when snoozed PR merges (or wakes if auto-settle disabled)", () => {
    const mergedDetail: TargetDetailSnapshot = {
      ...baseDetail,
      state: "MERGED",
      updatedAt: "2026-12-05T16:00:00.000Z",
    };
    expect(
      evaluateGitHubActivity({
        snooze,
        github: githubSnooze,
        state: DEFAULT_SIDEBAR_STATE,
        detail: mergedDetail,
        selfLogin: "benthecarman",
        settings: DEFAULT_HOST_SETTINGS,
        nowIso: "2026-12-05T16:01:00.000Z",
      }),
    ).toEqual({ kind: "auto_settle", reason: "pr_merged" });

    const wakeInstead = evaluateGitHubActivity({
      snooze,
      github: githubSnooze,
      state: { ...DEFAULT_SIDEBAR_STATE, autoSettleDisabled: true },
      detail: mergedDetail,
      selfLogin: "benthecarman",
      settings: DEFAULT_HOST_SETTINGS,
      nowIso: "2026-12-05T16:01:00.000Z",
    });
    expect(wakeInstead.kind).toBe("wake");
  });

  it("detects Stage-1 probe deltas accurately", () => {
    const unchanged = {
      target,
      state: "OPEN",
      isDraft: false,
      updatedAt: "2026-12-05T15:00:00.000Z",
      headSha: "sha-1",
      commentsCount: 1,
      reviewsCount: 0,
      reviewThreadsCount: 0,
      checksState: "passed" as const,
    };
    expect(hasProbeChanged(unchanged, undefined, baseline, false)).toBe(false);
    expect(
      hasProbeChanged({ ...unchanged, updatedAt: "2026-12-05T15:05:00.000Z" }, undefined, baseline, false),
    ).toBe(true);
  });
});

describe("Auto-settle guards & PR summary normalization", () => {
  it("never settles running/needs_input/failed/disabled or snoozed-inactivity workspaces", () => {
    const nowMs = Date.parse("2026-12-10T16:00:00.000Z");
    const mergedPr: WorkspacePrSummary = {
      number: 266,
      url: "https://github.com/o/r/pull/266",
      state: "MERGED",
      isDraft: false,
      isMerged: true,
      checksState: "passed",
      reviewDecision: "approved",
      repoOwner: "o",
      repoName: "r",
      isManualOverride: false,
    };

    expect(
      evaluateAutoSettleCandidate({
        workspace: { id: "1", status: "running" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        pr: mergedPr,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }).shouldSettle,
    ).toBe(false);

    expect(
      evaluateAutoSettleCandidate({
        workspace: { id: "1", status: "done", prRefreshedAt: "2026-12-10T15:00:00.000Z" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        pr: mergedPr,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }),
    ).toEqual({ shouldSettle: true, reason: "pr_merged", verifyClosedPrNotMasked: false });

    expect(
      evaluateAutoSettleCandidate({
        workspace: { id: "1", status: "done", prRefreshedAt: "2026-12-10T15:00:00.000Z" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        pr: { ...mergedPr, isMerged: false, state: "CLOSED" },
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }),
    ).toEqual({ shouldSettle: true, reason: "pr_closed", verifyClosedPrNotMasked: true });

    // Snoozed workspace must NOT auto-settle for inactivity
    const activeSnooze: WorkspaceSnooze = {
      mode: "github",
      snoozedAt: "2026-12-01T00:00:00.000Z",
      snoozedUntil: null,
      github: null,
    };
    expect(
      evaluateAutoSettleCandidate({
        workspace: { id: "1", status: "done", createdAt: "2026-12-01T00:00:00.000Z" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: activeSnooze,
        pr: null,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }).shouldSettle,
    ).toBe(false);
  });

  it("normalizes Paseo runtime PR checks without churning on individual check counts", () => {
    expect(
      deriveChecksState({
        checks: [{ status: "success" }, { status: "pending" }],
        checksStatus: "pending",
      }),
    ).toBe("running");

    const pr1 = normalizeRuntimePrSummary({
      number: 266,
      url: "https://github.com/o/r/pull/266",
      state: "open",
      isMerged: false,
      checks: [{ status: "success" }, { status: "pending" }],
      checksStatus: "pending",
      repoOwner: "o",
      repoName: "r",
    });
    const pr2 = normalizeRuntimePrSummary({
      number: 266,
      url: "https://github.com/o/r/pull/266",
      state: "open",
      isMerged: false,
      checks: [{ status: "success" }, { status: "success" }, { status: "pending" }],
      checksStatus: "pending",
      repoOwner: "o",
      repoName: "r",
    });
    expect(prSummariesEqual(pr1, pr2)).toBe(true);
    expect(PR_META_KEY).toBe("paseo-sidebar.pr");
    expect(SNOOZE_META_KEY).toBe("paseo-sidebar.snooze");
  });
});

describe("ProjectIconStore", () => {
  it("resolves automatic repo SVG icons and custom cached Paseo icons", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "paseo-sidebar-icons-"));
    try {
      const repoDir = join(tempRoot, "repo");
      await mkdir(join(repoDir, "public"), { recursive: true });
      const svgMarkup = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>';
      await writeFile(join(repoDir, "public", "favicon.svg"), svgMarkup, "utf8");

      const paseoHome = join(tempRoot, "paseo-home");
      await mkdir(join(paseoHome, "projects", "icons"), { recursive: true });
      const customProjectId = "proj-custom";
      const hash = createHash("sha256").update(customProjectId).digest("hex");
      // Minimal valid 1x1 PNG bytes
      const pngBytes = Buffer.from(
        "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489",
        "hex",
      );
      await writeFile(join(paseoHome, "projects", "icons", `${hash}.bin`), pngBytes);

      const store = new ProjectIconStore(paseoHome);
      const autoIcon = await store.resolve({
        projectId: "proj-auto",
        rootPath: repoDir,
        customIconRevision: null,
      });
      const customIcon = await store.resolve({
        projectId: customProjectId,
        rootPath: "/nonexistent",
        customIconRevision: "rev-1",
      });

      expect(autoIcon?.kind).toBe("svg");
      if (autoIcon?.kind === "svg") {
        expect(autoIcon.svg).toBe(svgMarkup);
        expect(autoIcon.rev.length).toBeGreaterThan(0);
      }
      expect(customIcon?.kind).toBe("image");
      if (customIcon?.kind === "image") {
        expect(customIcon.dataUri.startsWith("data:image/png;base64,")).toBe(true);
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("re-resolves when custom icon files are added, replaced atomically, or removed without revision change", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "paseo-sidebar-icon-updates-"));
    try {
      const repoDir = join(tempRoot, "repo");
      await mkdir(join(repoDir, "public"), { recursive: true });
      const repoSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';
      await writeFile(join(repoDir, "public", "favicon.svg"), repoSvg, "utf8");

      const paseoHome = join(tempRoot, "paseo-home");
      const iconsDir = join(paseoHome, "projects", "icons");
      await mkdir(iconsDir, { recursive: true });
      const projectId = "proj-live";
      const hash = createHash("sha256").update(projectId).digest("hex");
      const iconPath = join(iconsDir, `${hash}.bin`);

      const store = new ProjectIconStore(paseoHome);

      // Starts with auto-discovered repo SVG.
      const initial = await store.resolve({ projectId, rootPath: repoDir, customIconRevision: null });
      expect(initial?.kind).toBe("svg");

      // Custom icon written on disk overrides auto icon even if customIconRevision is still null.
      const customSvgA = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';
      await writeFile(iconPath, customSvgA, "utf8");
      const withCustomA = await store.resolve({ projectId, rootPath: repoDir, customIconRevision: null });
      expect(withCustomA?.kind).toBe("svg");
      expect(withCustomA?.kind === "svg" && withCustomA.svg).toBe(customSvgA);

      // Atomic replace (same length, different content, new inode) updates immediately.
      const customSvgB = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="7" cy="7" r="5"/></svg>';
      const tmpPath = join(iconsDir, `${hash}.tmp`);
      await writeFile(tmpPath, customSvgB, "utf8");
      await rename(tmpPath, iconPath);
      const withCustomB = await store.resolve({ projectId, rootPath: repoDir, customIconRevision: null });
      expect(withCustomB?.kind).toBe("svg");
      expect(withCustomB?.kind === "svg" && withCustomB.svg).toBe(customSvgB);
      expect(withCustomB?.rev).not.toBe(withCustomA?.rev);

      // Removing the custom icon falls back cleanly to the repo SVG.
      await unlink(iconPath);
      const reverted = await store.resolve({ projectId, rootPath: repoDir, customIconRevision: null });
      expect(reverted?.kind).toBe("svg");
      expect(reverted?.kind === "svg" && reverted.svg).toBe(repoSvg);

      // Updating the repo SVG is picked up after invalidation.
      const repoSvg2 = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></svg>';
      await writeFile(join(repoDir, "public", "favicon.svg"), repoSvg2, "utf8");
      store.invalidate(projectId);
      const refreshedAuto = await store.resolve({ projectId, rootPath: repoDir, customIconRevision: null });
      expect(refreshedAuto?.kind).toBe("svg");
      expect(refreshedAuto?.kind === "svg" && refreshedAuto.svg).toBe(repoSvg2);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("WorkspaceMonitor syncs project icon updates automatically via project.update", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "paseo-sidebar-monitor-icons-"));
    const paseoHome = join(tempRoot, "paseo-home");
    const iconsDir = join(paseoHome, "projects", "icons");
    const repoDir = join(tempRoot, "repo");
    await mkdir(iconsDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });

    const projectId = "prj_live_icon";
    const hash = createHash("sha256").update(projectId).digest("hex");
    const iconPath = join(iconsDir, `${hash}.bin`);

    const metadataByWorkspace = new Map<string, Record<string, unknown>>([["ws_1", {}]]);
    let projectListener: ((update: unknown) => void) | null = null;
    let workspaceListener: ((update: unknown) => void) | null = null;

    const makeWorkspace = () => ({
      id: "ws_1",
      projectId,
      projectDisplayName: "demo",
      projectRootPath: repoDir,
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: repoDir,
      name: "demo-ws",
      title: "Demo",
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: new Date().toISOString(),
      lastUserMessageAt: null,
      statusEnteredAt: new Date().toISOString(),
      activityAt: new Date().toISOString(),
      projectCustomIconRevision: null,
      metadata: metadataByWorkspace.get("ws_1") ?? {},
    });

    const fakePaseo = {
      workspaces: {
        subscribe: (cb: (update: unknown) => void) => {
          workspaceListener = cb;
          return () => {
            workspaceListener = null;
          };
        },
        list: async () => ({
          entries: [makeWorkspace()],
          subscription: { release: async () => {} },
        }),
        ref: (id: string) => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            const next = { ...(metadataByWorkspace.get(id) ?? {}), ...patch };
            metadataByWorkspace.set(id, next);
            workspaceListener?.({ kind: "upsert", workspace: makeWorkspace() });
          },
        }),
      },
      agents: {
        list: async () => ({ entries: [] }),
      },
      projects: {
        list: async () => ({
          projects: [
            {
              projectId,
              projectDisplayName: "demo",
              projectRootPath: repoDir,
              projectKind: "git" as const,
              projectCustomIconRevision: null,
            },
          ],
        }),
        subscribe: (cb: (update: unknown) => void) => {
          projectListener = cb;
          return () => {
            projectListener = null;
          };
        },
      },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
      { paseoHome },
    );

    try {
      await monitor.start();
      await new Promise((r) => setTimeout(r, 20));
      expect(readWorkspaceProjectIcon(metadataByWorkspace.get("ws_1"))).toBeNull();

      // Simulate Paseo saving a custom icon and emitting project.update.
      const svgV1 = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5"/></svg>';
      await writeFile(iconPath, svgV1, "utf8");
      projectListener?.({
        kind: "upsert",
        project: {
          projectId,
          projectDisplayName: "demo",
          projectRootPath: repoDir,
          projectKind: "git",
          projectCustomIconRevision: "rev-1",
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      const iconAfterV1 = readWorkspaceProjectIcon(metadataByWorkspace.get("ws_1"));
      expect(iconAfterV1?.kind).toBe("svg");
      expect(iconAfterV1?.kind === "svg" && iconAfterV1.svg).toBe(svgV1);

      // Simulate replacing the icon and emitting another project.update with a new revision.
      const svgV2 = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12"/></svg>';
      const tmpPath = join(iconsDir, `${hash}.tmp`);
      await writeFile(tmpPath, svgV2, "utf8");
      await rename(tmpPath, iconPath);
      projectListener?.({
        kind: "upsert",
        project: {
          projectId,
          projectDisplayName: "demo",
          projectRootPath: repoDir,
          projectKind: "git",
          projectCustomIconRevision: "rev-2",
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      const iconAfterV2 = readWorkspaceProjectIcon(metadataByWorkspace.get("ws_1"));
      expect(iconAfterV2?.kind).toBe("svg");
      expect(iconAfterV2?.kind === "svg" && iconAfterV2.svg).toBe(svgV2);

      // Simulate removing custom icon and emitting project.update with null revision.
      await unlink(iconPath);
      projectListener?.({
        kind: "upsert",
        project: {
          projectId,
          projectDisplayName: "demo",
          projectRootPath: repoDir,
          projectKind: "git",
          projectCustomIconRevision: null,
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(readWorkspaceProjectIcon(metadataByWorkspace.get("ws_1"))).toBeNull();
    } finally {
      await monitor.stop();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("Working shelf exit-hold hysteresis", () => {
  it("holds a briefly-done workspace in Working across subagent handoffs and releases after hold window", () => {
    const t0 = 100_000;
    const step1 = reconcileWorkingHolds(new Map(), [{ key: "w1", indicator: "running" }], t0, 3_500);
    expect(step1.heldKeys.has("w1")).toBe(false);

    // Subagent finishes: workspace briefly drops to "done"
    const step2 = reconcileWorkingHolds(step1.entries, [{ key: "w1", indicator: "done" }], t0 + 100, 3_500);
    expect(step2.heldKeys.has("w1")).toBe(true);
    expect(step2.nextExpiryMs).toBe(t0 + 3_600);

    // Parent wakes up 500ms later: hold clears cleanly without ever leaving Working
    const step3 = reconcileWorkingHolds(step2.entries, [{ key: "w1", indicator: "running" }], t0 + 600, 3_500);
    expect(step3.heldKeys.has("w1")).toBe(false);
    expect(step3.nextExpiryMs).toBeNull();

    // Truly finishes: stays held for 3.5s, then releases to Active
    const step4 = reconcileWorkingHolds(step3.entries, [{ key: "w1", indicator: "attention" }], t0 + 1_000, 3_500);
    expect(step4.heldKeys.has("w1")).toBe(true);
    const step5 = reconcileWorkingHolds(step4.entries, [{ key: "w1", indicator: "attention" }], t0 + 4_500, 3_500);
    expect(step5.heldKeys.has("w1")).toBe(false);
  });

  it("releases immediately on needs_input or failed without waiting for hold", () => {
    const t0 = 200_000;
    const step1 = reconcileWorkingHolds(
      new Map(),
      [
        { key: "w1", indicator: "running" },
        { key: "w2", indicator: "running" },
      ],
      t0,
      3_500,
    );
    const step2 = reconcileWorkingHolds(
      step1.entries,
      [
        { key: "w1", indicator: "needs_input" },
        { key: "w2", indicator: "failed" },
      ],
      t0 + 100,
      3_500,
    );
    expect(step2.heldKeys.size).toBe(0);
    expect(step2.nextExpiryMs).toBeNull();
  });
});

describe("Title regeneration provider selection & output cleanup", () => {
  const sampleProviders: ProviderSnapshotLike[] = [
    {
      provider: "claude",
      enabled: true,
      models: [
        { id: "claude-sonnet-4-6", isDefault: true },
        { id: "claude-haiku-4-5" },
      ],
    },
    {
      provider: "opencode",
      enabled: true,
      models: [
        { id: "anthropic/claude-haiku-4-5" },
        { id: "openai/gpt-5.4-mini", isDefault: true },
      ],
    },
    {
      provider: "codex",
      enabled: true,
      models: [
        { id: "gpt-5.4", isDefault: true },
        { id: "gpt-5.4-mini" },
      ],
    },
    {
      provider: "disabled-prov",
      enabled: false,
      models: [{ id: "disabled-haiku" }],
    },
  ];

  it("honors manual metadataGeneration.providers order, skipping disabled and non-text-only providers", () => {
    const candidates = resolveTitleGenerationCandidates({
      metadataGeneration: {
        providers: [
          { provider: "disabled-prov", model: "disabled-haiku" },
          { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: "low" },
          { provider: "opencode", model: "gpt-5.4-mini" },
          { provider: "claude" },
          { provider: "opencode", model: "openai/gpt-5.4-mini" },
        ],
      },
      providers: sampleProviders,
      fallbackSelection: { provider: "claude", model: "claude-sonnet-4-6" },
    });

    expect(candidates).toEqual([
      { provider: "opencode", model: "openai/gpt-5.4-mini" },
      { provider: "claude", model: "claude-sonnet-4-6" },
    ]);
  });

  it("uses automatic defaults strictly over enforced text-only providers and returns empty when none are enabled", () => {
    const candidates = resolveTitleGenerationCandidates({
      metadataGeneration: { providers: [] },
      providers: sampleProviders,
      fallbackSelection: { provider: "codex", model: "gpt-5.4" },
    });

    expect(candidates).toEqual([
      { provider: "claude", model: "claude-haiku-4-5" },
      { provider: "opencode", model: "openai/gpt-5.4-mini", thinkingOptionId: "low" },
    ]);

    const codexOnly = resolveTitleGenerationCandidates({
      metadataGeneration: { providers: [] },
      providers: [sampleProviders[2]!],
      fallbackSelection: { provider: "codex", model: "gpt-5.4" },
    });
    expect(codexOnly).toEqual([]);
  });

  it("builds enforced no-tool configs for claude and opencode and rejects unsupported providers", () => {
    expect(supportsEnforcedTextOnlyTitleGeneration("claude")).toBe(true);
    expect(supportsEnforcedTextOnlyTitleGeneration("opencode")).toBe(true);
    expect(supportsEnforcedTextOnlyTitleGeneration("codex")).toBe(false);

    const claudeCfg = buildTextOnlyTitleAgentConfig({
      provider: "claude",
      model: "claude-haiku-4-5",
    });
    expect(claudeCfg?.provider).toBe("claude/claude-haiku-4-5");
    expect(claudeCfg?.modeId).toBe("default");
    expect(claudeCfg?.mcpServers).toEqual({});
    expect(claudeCfg?.options?.allowedTools).toEqual([]);
    expect(claudeCfg?.options?.extraArgs).toEqual({
      tools: "",
      "disable-slash-commands": null,
      "strict-mcp-config": null,
    });
    expect(Array.isArray(claudeCfg?.options?.disallowedTools)).toBe(true);
    expect(
      (claudeCfg?.options?.settings as { permissions?: { deny?: string[] } } | undefined)?.permissions
        ?.deny,
    ).toContain("Bash(*)");

    const openCodeCfg = buildTextOnlyTitleAgentConfig({
      provider: "opencode",
      model: "openai/gpt-5.4-mini",
    });
    expect(openCodeCfg?.provider).toBe("opencode/openai/gpt-5.4-mini");
    expect(openCodeCfg?.mcpServers).toEqual({});
    expect(openCodeCfg?.options).toEqual({
      auto_accept: false,
      permission: "deny",
    });

    expect(
      buildTextOnlyTitleAgentConfig({ provider: "codex", model: "gpt-5.4-mini" }),
    ).toBeNull();
  });

  it("sanitizes quotes, code fences, JSON payloads, markdown prefixes, and trailing periods", () => {
    expect(sanitizeGeneratedTitle('  "Refactor PR #2638 specs."  ')).toBe("Refactor PR #2638 specs");
    expect(sanitizeGeneratedTitle('```json\n{"title": "Fix sidebar snooze flyout"}\n```')).toBe(
      "Fix sidebar snooze flyout",
    );
    expect(sanitizeGeneratedTitle("Title: **Add regenerate title**\nExtra explanation")).toBe(
      "Add regenerate title",
    );
    expect(sanitizeGeneratedTitle("# - Clean up watcher state...")).toBe("Clean up watcher state");
    expect(sanitizeGeneratedTitle("   \n  ")).toBeNull();
    expect(sanitizeGeneratedTitle("a".repeat(100))?.length).toBe(80);
  });
});

describe("Row recession & working duration formatting", () => {
  it("recedes unselected working and read-done rows while keeping attention/input/failed/woke prominent", () => {
    expect(shouldRecedeWorkspace({ indicator: "running", isWoke: false, isSelected: false })).toBe(true);
    expect(shouldRecedeWorkspace({ indicator: "running", isWoke: true, isSelected: false })).toBe(true);
    expect(shouldRecedeWorkspace({ indicator: "running", isWoke: false, isSelected: true })).toBe(false);
    expect(shouldRecedeWorkspace({ indicator: "done", isWoke: false, isSelected: false })).toBe(true);
    expect(shouldRecedeWorkspace({ indicator: "done", isWoke: true, isSelected: false })).toBe(false);
    expect(shouldRecedeWorkspace({ indicator: "attention", isWoke: false, isSelected: false })).toBe(false);
    expect(shouldRecedeWorkspace({ indicator: "needs_input", isWoke: false, isSelected: false })).toBe(false);
    expect(shouldRecedeWorkspace({ indicator: "failed", isWoke: false, isSelected: false })).toBe(false);
  });

  it("formats elapsed working duration cleanly in seconds, minutes, and hours", () => {
    expect(formatWorkingDuration(0)).toBe("0s");
    expect(formatWorkingDuration(42_900)).toBe("42s");
    expect(formatWorkingDuration(60_000)).toBe("1m");
    expect(formatWorkingDuration(5 * 60_000 + 20_000)).toBe("5m");
    expect(formatWorkingDuration(75 * 60_000)).toBe("1h 15m");
  });
});

describe("Hidden shelf classification & auto-settle guard", () => {
  it("routes hidden workspaces to the hidden shelf and never auto-settles them", () => {
    const nowMs = Date.parse("2026-12-10T16:00:00.000Z");
    const hiddenState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      hidden: true,
      hiddenAt: "2026-12-01T10:00:00.000Z",
    };

    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: "2026-12-01T00:00:00.000Z", indicator: "running" },
        state: hiddenState,
        snooze: null,
        nowMs,
      }),
    ).toBe("hidden");

    expect(
      evaluateAutoSettleCandidate({
        workspace: { id: "1", status: "done", createdAt: "2026-12-01T00:00:00.000Z" },
        state: hiddenState,
        snooze: null,
        pr: null,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }).shouldSettle,
    ).toBe(false);
  });
});

describe("Theme running status color", () => {
  it("detects dark vs light surfaces across hex and rgb formats", () => {
    expect(isDarkSurface("#181B1A")).toBe(true);
    expect(isDarkSurface("#000000")).toBe(true);
    expect(isDarkSurface("#282c34")).toBe(true);
    expect(isDarkSurface("#111")).toBe(true);
    expect(isDarkSurface("rgb(24, 27, 26)")).toBe(true);
    expect(isDarkSurface("#ffffff")).toBe(false);
    expect(isDarkSurface("#fff")).toBe(false);
    expect(isDarkSurface("#f4f4f5ff")).toBe(false);
    expect(isDarkSurface("rgba(255, 255, 255, 0.9)")).toBe(false);
    expect(isDarkSurface("not-a-color")).toBe(true);
  });

  it("picks Paseo running blue matching the active theme brightness", () => {
    expect(runningStatusColor({ surface0: "#181B1A" })).toBe(RUNNING_STATUS_COLOR_DARK);
    expect(runningStatusColor({ surface0: "#ffffff" })).toBe(RUNNING_STATUS_COLOR_LIGHT);
  });
});

describe("Single-pass sidebar collection queries & metadata caching", () => {
  it("matches classifyWorkspaces section membership and ordering across all shelves", () => {
    const nowMs = Date.parse("2026-12-06T12:00:00.000Z");
    const fixtures = [
      makeWorkspace("bg", { background: true }),
      makeWorkspace("arch", { archivingAt: "2026-12-06T11:00:00.000Z" }),
      makeWorkspace("pin-2", {
        pinnedAt: "2026-12-06T09:00:00.000Z",
        metadata: { [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, pinOrderKey: "00002000" } },
      }),
      makeWorkspace("pin-1", {
        pinnedAt: "2026-12-06T08:00:00.000Z",
        metadata: { [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, pinOrderKey: "00001000" } },
      }),
      makeWorkspace("pin-new", { pinnedAt: "2026-12-06T11:30:00.000Z" }),
      makeWorkspace("active-old", { createdAt: "2026-12-05T08:00:00.000Z" }),
      makeWorkspace("active-new", { createdAt: "2026-12-06T10:00:00.000Z" }),
      makeWorkspace("active-ordered", {
        createdAt: "2026-12-06T11:00:00.000Z",
        metadata: { [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, activeOrderKey: "00001000" } },
      }),
      makeWorkspace("snooze-later", {
        metadata: {
          [SNOOZE_META_KEY]: {
            mode: "time",
            snoozedAt: "2026-12-06T10:00:00.000Z",
            snoozedUntil: "2026-12-06T18:00:00.000Z",
            github: null,
          } satisfies WorkspaceSnooze,
        },
      }),
      makeWorkspace("snooze-sooner", {
        metadata: {
          [SNOOZE_META_KEY]: {
            mode: "time",
            snoozedAt: "2026-12-06T11:00:00.000Z",
            snoozedUntil: "2026-12-06T14:00:00.000Z",
            github: null,
          } satisfies WorkspaceSnooze,
        },
      }),
      makeWorkspace("snooze-gh", {
        metadata: {
          [SNOOZE_META_KEY]: {
            mode: "github",
            snoozedAt: "2026-12-06T11:30:00.000Z",
            snoozedUntil: null,
            github: {
              target: {
                kind: "pr",
                host: "github.com",
                owner: "org",
                repo: "repo",
                number: 1,
                url: "https://github.com/org/repo/pull/1",
              },
              triggers: DEFAULT_GITHUB_TRIGGERS,
              baseline: null,
              status: "watching",
              checkRequestedAt: null,
              lastError: null,
            },
          } satisfies WorkspaceSnooze,
        },
      }),
      makeWorkspace("settled-1", {
        metadata: {
          [STATE_META_KEY]: {
            ...DEFAULT_SIDEBAR_STATE,
            settled: true,
            settledAt: "2026-12-06T07:00:00.000Z",
          },
        },
      }),
      makeWorkspace("settled-2", {
        metadata: {
          [STATE_META_KEY]: {
            ...DEFAULT_SIDEBAR_STATE,
            settled: true,
            settledAt: "2026-12-06T09:00:00.000Z",
          },
        },
      }),
      makeWorkspace("hidden-1", {
        lastPromptAt: "2026-12-06T05:00:00.000Z",
        metadata: {
          [STATE_META_KEY]: {
            ...DEFAULT_SIDEBAR_STATE,
            hidden: true,
            hiddenAt: "2026-12-06T06:00:00.000Z",
          },
        },
      }),
    ];

    const expected = classifyWorkspaces(fixtures, { nowMs, wakeOnAgentAttention: false });
    const query = createSidebarWorkspaceQuery({ nowMs, wakeOnAgentAttention: false });

    const filtered = fixtures.filter(query.where);
    filtered.sort(query.orderBy);
    const grouped: Record<SidebarGroupKey, string[]> = {
      pinned: [],
      active: [],
      snoozed: [],
      settled: [],
      hidden: [],
      timed_snooze: [],
      icon_carrier: [],
      title_error: [],
    };
    for (const item of filtered) {
      const rawKeys = query.groupBy(item);
      const keys = typeof rawKeys === "string" ? [rawKeys] : rawKeys;
      for (const k of keys) grouped[k].push(item.id);
    }

    expect(grouped.pinned).toEqual(expected.pinned.map((x) => x.snapshot.id));
    expect(grouped.active).toEqual(expected.active.map((x) => x.snapshot.id));
    expect(grouped.snoozed).toEqual(expected.snoozed.map((x) => x.snapshot.id));
    expect(grouped.settled).toEqual(expected.settled.map((x) => x.snapshot.id));
    expect(grouped.hidden).toEqual(expected.hidden.map((x) => x.snapshot.id));
    expect(grouped.timed_snooze).toEqual(["snooze-sooner", "snooze-later"]);
  });

  it("identifies icon carriers and title-error rows and caches parsed metadata by reference", () => {
    const rawState = { ...DEFAULT_SIDEBAR_STATE, regenerateTitleError: "Provider timeout" };
    const rawSnooze: WorkspaceSnooze = {
      mode: "time",
      snoozedAt: "2026-12-06T10:00:00.000Z",
      snoozedUntil: "2026-12-06T15:00:00.000Z",
      github: null,
    };
    const rawIcon = { kind: "svg" as const, rev: "abc", svg: "<svg></svg>" };
    const ws = makeWorkspace("cached", {
      metadata: {
        [STATE_META_KEY]: rawState,
        [SNOOZE_META_KEY]: rawSnooze,
        [ICON_META_KEY]: rawIcon,
      },
    });
    const plain = makeWorkspace("plain");
    const query = createSidebarWorkspaceQuery({
      nowMs: Date.parse("2026-12-06T12:00:00.000Z"),
      wakeOnAgentAttention: false,
    });

    expect(query.groupBy(ws)).toEqual(["snoozed", "timed_snooze", "icon_carrier", "title_error"]);
    expect(query.groupBy(plain)).toBe("active");

    expect(readSidebarState(ws.metadata)).toBe(readSidebarState(ws.metadata));
    expect(readWorkspaceSnooze(ws.metadata)).toBe(readWorkspaceSnooze(ws.metadata));
    expect(readWorkspaceProjectIcon(ws.metadata)).toBe(readWorkspaceProjectIcon(ws.metadata));

    // Malformed metadata safely falls back to defaults / null without throwing
    const badMeta = {
      [STATE_META_KEY]: { settled: "yes" },
      [SNOOZE_META_KEY]: { mode: "bogus", snoozedAt: 123 },
      [PR_META_KEY]: { number: -5, url: 42 },
      [ICON_META_KEY]: { kind: "gif", rev: "1" },
    };
    expect(readSidebarState(badMeta)).toEqual(DEFAULT_SIDEBAR_STATE);
    expect(readWorkspaceSnooze(badMeta)).toBeNull();
    expect(readWorkspaceProjectIcon(badMeta)).toBeNull();
  });
});

describe("Auto-unsettle when resuming a settled thread", () => {
  it("moves a settled workspace back to active when running or prompted after settledAt, without affecting hidden", () => {
    const nowMs = Date.parse("2026-12-06T12:00:00.000Z");
    const settledState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      settled: true,
      settledAt: "2026-12-06T10:00:00.000Z",
    };

    // Idle settled workspace with older prompt stays settled
    expect(
      isSettledWorkspaceResumed({
        state: settledState,
        indicator: "done",
        lastPromptAt: "2026-12-06T09:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "done", lastPromptAt: "2026-12-06T09:00:00.000Z" },
        state: settledState,
        snooze: null,
        nowMs,
      }),
    ).toBe("settled");

    // Running settled workspace immediately returns to active
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "running", lastPromptAt: "2026-12-06T09:00:00.000Z" },
        state: settledState,
        snooze: null,
        nowMs,
      }),
    ).toBe("active");

    // New prompt after settledAt returns to active even once idle/attention
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "attention", lastPromptAt: "2026-12-06T11:00:00.000Z" },
        state: settledState,
        snooze: null,
        nowMs,
      }),
    ).toBe("active");

    // Hidden running threads stay in Hidden
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "running", lastPromptAt: "2026-12-06T11:00:00.000Z" },
        state: { ...settledState, hidden: true, hiddenAt: "2026-12-06T10:30:00.000Z" },
        snooze: null,
        nowMs,
      }),
    ).toBe("hidden");
  });

  it("wakes a snoozed workspace into active/pinned when prompted after snoozedAt, while keeping snoozed running threads snoozed", () => {
    const nowMs = Date.parse("2026-12-06T12:00:00.000Z");
    const snooze: WorkspaceSnooze = {
      mode: "time",
      snoozedAt: "2026-12-06T10:00:00.000Z",
      snoozedUntil: "2026-12-06T18:00:00.000Z",
      github: null,
    };

    // Already-running workspace snoozed after its last prompt stays snoozed
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "running", lastPromptAt: "2026-12-06T09:55:00.000Z" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze,
        nowMs,
      }),
    ).toBe("snoozed");

    // Sending a new prompt after snoozedAt immediately returns it to active (or pinned)
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "running", lastPromptAt: "2026-12-06T10:05:00.000Z" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze,
        nowMs,
      }),
    ).toBe("active");
    expect(
      resolveWorkspaceSection({
        snapshot: {
          pinnedAt: "2026-12-01T00:00:00.000Z",
          indicator: "running",
          lastPromptAt: "2026-12-06T10:05:00.000Z",
        },
        state: DEFAULT_SIDEBAR_STATE,
        snooze,
        nowMs,
      }),
    ).toBe("pinned");
  });
});

describe("GitHub PAT host scoping & origin checks", () => {
  it("normalizes valid GitHub hostnames and rejects malformed or flag-like hosts", () => {
    expect(normalizeGitHubHost("github.com")).toBe("github.com");
    expect(normalizeGitHubHost("GitHub.com.")).toBe("github.com");
    expect(normalizeGitHubHost("https://ghe.example.com/")).toBe("ghe.example.com");
    expect(normalizeGitHubHost("http://ghe.example.com")).toBeNull();
    expect(normalizeGitHubHost("ghe.example.com/path")).toBeNull();
    expect(normalizeGitHubHost("ghe.example.com:8443")).toBeNull();
    expect(normalizeGitHubHost("user@github.com")).toBeNull();
    expect(normalizeGitHubHost("--hostname")).toBeNull();
    expect(normalizeGitHubHost("localhost")).toBeNull();
    expect(normalizeGitHubHost("")).toBeNull();
  });

  it("binds a saved PAT strictly to its configured githubHost and never sends it to other hosts", async () => {
    const authStore = new GitHubAuthStore();
    const defaultHostSettings = {
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_secret_token",
      githubHost: "github.com",
    };

    const allowed = await authStore.resolveAuthDetailed("GitHub.com", defaultHostSettings);
    expect(allowed.error).toBeNull();
    expect(allowed.auth).toEqual({
      host: "github.com",
      token: "ghp_secret_token",
      source: "pat",
    });
    expect(assertAuthMatchesEndpoint(allowed.auth!, "github.com", defaultHostSettings)).toBe(
      "https://api.github.com/graphql",
    );

    // Non-matching host supplied via workspace link must be rejected
    const rejected = await authStore.resolveAuthDetailed("evil.example", defaultHostSettings);
    expect(rejected.auth).toBeNull();
    expect(rejected.error).toContain("scoped to github.com");
    expect(rejected.error).toContain("evil.example");

    // Defense-in-depth assertion rejects mismatched host even if called directly
    expect(() =>
      assertAuthMatchesEndpoint(
        { host: "evil.example", token: "ghp_secret_token", source: "pat" },
        "evil.example",
        defaultHostSettings,
      ),
    ).toThrow(/scoped to github\.com/);

    // Custom GitHub Enterprise host works when configured, and rejects github.com
    const gheSettings = {
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_ghe_token",
      githubHost: "ghe.corp.example",
    };
    const gheAllowed = await authStore.resolveAuthDetailed("ghe.corp.example", gheSettings);
    expect(gheAllowed.auth).toEqual({
      host: "ghe.corp.example",
      token: "ghp_ghe_token",
      source: "pat",
    });
    expect(assertAuthMatchesEndpoint(gheAllowed.auth!, "ghe.corp.example", gheSettings)).toBe(
      "https://ghe.corp.example/api/graphql",
    );
    expect((await authStore.resolveAuthDetailed("github.com", gheSettings)).auth).toBeNull();

    // End-to-end GraphQL calls must never invoke fetch for a mismatched host
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("fetch should not be called for mismatched PAT host");
    }) as typeof globalThis.fetch;
    try {
      const evilTarget = {
        kind: "pr" as const,
        host: "evil.example",
        owner: "attacker",
        repo: "repo",
        number: 1,
        url: "https://evil.example/attacker/repo/pull/1",
      };
      const detail = await fetchTargetDetail(
        evilTarget,
        { includeChecks: false },
        authStore,
        defaultHostSettings,
      );
      expect(detail.data).toBeNull();
      expect(detail.error).toContain("scoped to github.com");

      const probe = await probeTargetsBatch(
        "evil.example",
        [{ key: "ws-1", target: evilTarget, includeChecks: false }],
        authStore,
        defaultHostSettings,
      );
      expect(probe.snapshots.size).toBe(0);
      expect(probe.error).toContain("scoped to github.com");
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("strips ambient enterprise token env vars when invoking gh auth token", () => {
    const sampleEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/home/test",
      GH_ENTERPRISE_TOKEN: "ghp_ambient_ghe_1",
      GITHUB_ENTERPRISE_TOKEN: "ghp_ambient_ghe_2",
      gh_enterprise_token: "ghp_ambient_ghe_lower",
      GH_HOST: "ghe.corp.example",
      GH_TOKEN: "ghp_ambient_dotcom_1",
      GITHUB_TOKEN: "ghp_ambient_dotcom_2",
    };

    const gheEnv = buildScopedGhAuthEnv("evil.example", sampleEnv);
    expect(gheEnv.PATH).toBe("/usr/bin");
    expect(gheEnv.HOME).toBe("/home/test");
    expect(gheEnv.GH_PROMPT_DISABLED).toBe("1");
    expect(gheEnv.GH_ENTERPRISE_TOKEN).toBeUndefined();
    expect(gheEnv.GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
    expect(gheEnv.gh_enterprise_token).toBeUndefined();
    expect(gheEnv.GH_HOST).toBeUndefined();
    expect(gheEnv.GH_TOKEN).toBeUndefined();
    expect(gheEnv.GITHUB_TOKEN).toBeUndefined();

    const dotcomEnv = buildScopedGhAuthEnv("github.com", sampleEnv);
    expect(dotcomEnv.GH_ENTERPRISE_TOKEN).toBeUndefined();
    expect(dotcomEnv.GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
    expect(dotcomEnv.gh_enterprise_token).toBeUndefined();
    expect(dotcomEnv.GH_HOST).toBeUndefined();
    expect(dotcomEnv.GH_TOKEN).toBe("ghp_ambient_dotcom_1");
    expect(dotcomEnv.GITHUB_TOKEN).toBe("ghp_ambient_dotcom_2");
    expect(dotcomEnv.GH_PROMPT_DISABLED).toBe("1");
  });
});

describe("SVG, symlink, and URL content hardening", () => {
  it("validates self-contained SVG markup and rejects scripts, handlers, entities, and external refs", () => {
    const cleanWithXml =
      '<?xml version="1.0" encoding="UTF-8"?>\n<!-- logo -->\n<svg viewBox="0 0 16 16"><defs><linearGradient id="g"/></defs><rect fill="url(#g)" width="16" height="16"/><use href="#g"/></svg>';
    const normalized = normalizeAndValidateSvg(cleanWithXml);
    expect(normalized?.startsWith("<svg")).toBe(true);
    expect(isSafeSvgMarkup(normalized!)).toBe(true);

    expect(isSafeSvgMarkup('<svg><script>alert(1)</script></svg>')).toBe(false);
    expect(isSafeSvgMarkup('<svg onload="alert(1)"><circle r="4"/></svg>')).toBe(false);
    expect(isSafeSvgMarkup('<svg><foreignObject><div/></foreignObject></svg>')).toBe(false);
    expect(isSafeSvgMarkup('<svg><style>svg{background:url(https://evil.example)}</style></svg>')).toBe(false);
    expect(isSafeSvgMarkup('<svg><use href="https://evil.example/a.svg#x"/></svg>')).toBe(false);
    expect(
      isSafeSvgMarkup(
        '<svg xmlns:x="http://www.w3.org/1999/xlink"><use x:href="https://evil.example/a.svg#x"/></svg>',
      ),
    ).toBe(false);
    expect(isSafeSvgMarkup('<svg><rect style="fill:\\75rl(https://evil.example/bg)"/></svg>')).toBe(
      false,
    );
    expect(isSafeSvgMarkup('<svg><rect fill="url(https://evil.example/bg)"/></svg>')).toBe(false);
    expect(isSafeSvgMarkup('<!DOCTYPE svg [<!ENTITY xxe "bad">]><svg/>')).toBe(false);
    expect(isSafeSvgMarkup('<svg><a href="javascript:alert(1)"><rect/></a></svg>')).toBe(false);
  });

  it("rejects unsafe raster data URIs and non-HTTPS URLs in metadata parsers", () => {
    expect(isSafeRasterDataUri("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    expect(isSafeRasterDataUri("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);
    expect(isSafeRasterDataUri("data:text/html;base64,PHNjcmlwdD4=")).toBe(false);

    expect(isSafeHttpsUrl("https://github.com/getpaseo/paseo/pull/1")).toBe(true);
    expect(isSafeHttpsUrl("http://github.com/getpaseo/paseo/pull/1")).toBe(false);
    expect(isSafeHttpsUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpsUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeHttpsUrl("https://user:pass@github.com/org/repo/pull/1")).toBe(false);

    expect(
      parseWorkspacePrValue({
        number: 1,
        url: "javascript:alert(1)",
        state: "OPEN",
      }),
    ).toBeNull();
    expect(
      parseWorkspaceProjectIconValue({
        kind: "svg",
        rev: "abc",
        svg: "<svg><script>alert(1)</script></svg>",
      }),
    ).toBeNull();
    expect(
      parseWorkspaceProjectIconValue({
        kind: "image",
        rev: "abc",
        dataUri: "data:image/svg+xml;base64,PHN2Zz4=",
      }),
    ).toBeNull();

    const parsedState = parseSidebarStateValue({
      settled: false,
      githubTarget: {
        kind: "pr",
        host: "github.com",
        owner: "org",
        repo: "repo",
        number: 1,
        url: "file:///etc/passwd",
      },
    });
    expect(parsedState).toEqual(DEFAULT_SIDEBAR_STATE);
  });

  it("rejects symlinked icon files, symlinked directories, and unsafe SVGs in ProjectIconStore", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "paseo-sidebar-sec-icon-"));
    try {
      const outsideDir = join(tempRoot, "outside");
      const repoA = join(tempRoot, "repo-symlink-file");
      const repoB = join(tempRoot, "repo-symlink-dir");
      const repoC = join(tempRoot, "repo-unsafe-svg");
      const fakeHome = join(tempRoot, "paseo-home");
      await mkdir(outsideDir, { recursive: true });
      await mkdir(join(repoA, "public"), { recursive: true });
      await mkdir(repoB, { recursive: true });
      await mkdir(join(repoC, "public"), { recursive: true });

      const secretSvg = join(outsideDir, "secret.svg");
      await writeFile(secretSvg, '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>');
      await symlink(secretSvg, join(repoA, "public", "favicon.svg"));
      await symlink(outsideDir, join(repoB, "public"));
      await writeFile(
        join(repoC, "public", "favicon.svg"),
        '<svg viewBox="0 0 16 16"><script>alert(1)</script></svg>',
      );

      const store = new ProjectIconStore(fakeHome);
      expect(
        await store.resolve({ projectId: "proj-a", rootPath: repoA, customIconRevision: null }),
      ).toBeNull();
      expect(
        await store.resolve({ projectId: "proj-b", rootPath: repoB, customIconRevision: null }),
      ).toBeNull();
    expect(
      await store.resolve({ projectId: "proj-c", rootPath: repoC, customIconRevision: null }),
    ).toBeNull();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("Performance & scheduling optimizations", () => {
  it("adapts relative age and snooze badge tick intervals to elapsed/remaining duration", () => {
    expect(relativeAgeTickIntervalMs(5 * 60_000)).toBe(60_000);
    expect(relativeAgeTickIntervalMs(3 * 60 * 60_000)).toBe(5 * 60_000);
    expect(relativeAgeTickIntervalMs(2 * 24 * 60 * 60_000)).toBe(30 * 60_000);

    expect(snoozeBadgeTickIntervalMs(0)).toBeNull();
    expect(snoozeBadgeTickIntervalMs(-5_000)).toBeNull();
    expect(snoozeBadgeTickIntervalMs(20 * 60_000)).toBe(30_000);
    expect(snoozeBadgeTickIntervalMs(4 * 60 * 60_000)).toBe(5 * 60_000);
    expect(snoozeBadgeTickIntervalMs(3 * 24 * 60 * 60_000)).toBe(30 * 60_000);
  });

  it("batches agents.list() to a single RPC per auto-settle sweep across multiple idle workspaces", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "paseo-sidebar-sweep-"));
    const oldIso = new Date(Date.now() - 10 * 24 * 60 * 60_000).toISOString();
    const settledIds: string[] = [];
    let agentsListCalls = 0;

    const makeIdleWorkspace = (id: string) => ({
      id,
      projectId: "prj_1",
      projectDisplayName: "demo",
      projectRootPath: tempRoot,
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: tempRoot,
      name: id,
      title: id,
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: oldIso,
      lastUserMessageAt: oldIso,
      statusEnteredAt: oldIso,
      activityAt: oldIso,
      projectCustomIconRevision: null,
      metadata: {},
    });

    const fakePaseo = {
      workspaces: {
        subscribe: () => () => {},
        list: async () => ({
          entries: [makeIdleWorkspace("ws_a"), makeIdleWorkspace("ws_b"), makeIdleWorkspace("ws_c")],
          subscription: { release: async () => {} },
        }),
        ref: (id: string) => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            const state = patch[STATE_META_KEY] as { settled?: boolean } | undefined;
            if (state?.settled) settledIds.push(id);
          },
        }),
      },
      agents: {
        list: async () => {
          agentsListCalls += 1;
          return { entries: [] };
        },
      },
      projects: {
        list: async () => ({ projects: [] }),
        subscribe: () => () => {},
      },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
      { paseoHome: tempRoot },
    );

    try {
      await monitor.start();
      await new Promise((r) => setTimeout(r, 40));
      expect(settledIds.sort()).toEqual(["ws_a", "ws_b", "ws_c"]);
      expect(agentsListCalls).toBe(1);
    } finally {
      await monitor.stop();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not starve GitHub snooze polling when unrelated workspaces emit frequent updates", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          data: {
            rateLimit: { remaining: 4999, resetAt: "2026-12-08T00:00:00Z" },
            t0: {
              pullRequest: {
                state: "OPEN",
                isDraft: false,
                updatedAt: "2026-12-07T00:00:00Z",
                headRefOid: "sha-1",
                comments: { totalCount: 0 },
                reviews: { totalCount: 0 },
                reviewThreads: { totalCount: 0 },
              },
            },
          },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const nowIso = new Date().toISOString();
    let workspaceListener: ((update: unknown) => void) | null = null;
    const snoozedWs = {
      id: "ws_snoozed",
      projectId: "prj_1",
      projectDisplayName: "demo",
      projectRootPath: "/nonexistent",
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: "/nonexistent",
      name: "snoozed",
      title: "Snoozed",
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: nowIso,
      lastUserMessageAt: null,
      statusEnteredAt: nowIso,
      activityAt: nowIso,
      projectCustomIconRevision: null,
      metadata: {
        [SNOOZE_META_KEY]: {
          mode: "github",
          snoozedAt: nowIso,
          snoozedUntil: null,
          github: {
            target: {
              kind: "pr",
              host: "github.com",
              owner: "org",
              repo: "repo",
              number: 42,
              url: "https://github.com/org/repo/pull/42",
            },
            triggers: DEFAULT_GITHUB_TRIGGERS,
            baseline: {
              capturedAt: nowIso,
              prState: "OPEN",
              updatedAt: "2026-12-07T00:00:00Z",
              headSha: "sha-1",
              lastCommentAt: nowIso,
              lastReviewAt: nowIso,
              checksState: null,
            },
            status: "watching",
            checkRequestedAt: null,
            lastError: null,
          },
        },
      },
    };
    const activeWs = {
      ...snoozedWs,
      id: "ws_active",
      name: "active",
      title: "Active",
      status: "running" as const,
      metadata: {},
    };

    const fakePaseo = {
      workspaces: {
        subscribe: (cb: (update: unknown) => void) => {
          workspaceListener = cb;
          return () => {
            workspaceListener = null;
          };
        },
        list: async () => ({
          entries: [snoozedWs, activeWs],
          subscription: { release: async () => {} },
        }),
        ref: () => ({ setMetadata: async () => {} }),
      },
      agents: { list: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
      { paseoHome: "/nonexistent-paseo-home" },
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_test_token",
      pollIntervalSeconds: 60,
      inactivitySettleDays: 0,
    });

    try {
      await monitor.start();
      // Emit unrelated updates on ws_active every 20s across 70s.
      await vi.advanceTimersByTimeAsync(20_000);
      workspaceListener?.({ kind: "upsert", workspace: { ...activeWs, title: "Active 1" } });
      await vi.advanceTimersByTimeAsync(20_000);
      workspaceListener?.({ kind: "upsert", workspace: { ...activeWs, title: "Active 2" } });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(fetchCalls).toBe(1);
    } finally {
      await monitor.stop();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("coalesces concurrent GitHubAuthStore.resolveSelfLogin calls into a single GraphQL request", async () => {
    const originalFetch = globalThis.fetch;
    let viewerCalls = 0;
    globalThis.fetch = (async () => {
      viewerCalls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          data: {
            viewer: { login: "BenTheCarman" },
            rateLimit: { remaining: 5000, resetAt: "2026-12-08T00:00:00Z" },
          },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    try {
      const store = new GitHubAuthStore();
      const settings = { ...DEFAULT_HOST_SETTINGS, githubToken: "ghp_test_token" };
      const results = await Promise.all([
        store.resolveSelfLogin("github.com", settings),
        store.resolveSelfLogin("github.com", settings),
        store.resolveSelfLogin("github.com", settings),
      ]);
      expect(results).toEqual(["benthecarman", "benthecarman", "benthecarman"]);
      expect(viewerCalls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout.trim();
}

async function createGitWorktreeFixture(root: string): Promise<{
  bareRepo: string;
  mainRepo: string;
  addWorktree: (name: string, branch: string) => Promise<string>;
}> {
  const bareRepo = join(root, "remote.git");
  const mainRepo = join(root, "main-repo");
  const worktreesDir = join(root, "worktrees");
  await mkdir(worktreesDir, { recursive: true });
  await runGit(root, ["init", "--bare", "--initial-branch=main", bareRepo]);
  await runGit(root, ["clone", bareRepo, mainRepo]);
  await writeFile(join(mainRepo, ".gitignore"), "node_modules/\n.env\n", "utf8");
  await writeFile(join(mainRepo, "README.md"), "# demo\n", "utf8");
  await runGit(mainRepo, ["add", "."]);
  await runGit(mainRepo, ["commit", "-m", "Initial commit"]);
  await runGit(mainRepo, ["push", "-u", "origin", "main"]);
  await runGit(mainRepo, ["remote", "set-head", "origin", "main"]);

  return {
    bareRepo,
    mainRepo,
    addWorktree: async (name: string, branch: string) => {
      const wtPath = join(worktreesDir, name);
      await runGit(mainRepo, ["worktree", "add", "-b", branch, wtPath, "origin/main"]);
      return wtPath;
    },
  };
}

describe("Auto-archive settled worktrees (guards & rules)", () => {
  it("enforces precheck, inactivity clock, ignored-file allowlist, terminal checks, and merged PR verification", () => {
    const baseWs: AutoArchiveWorkspaceInput = {
      id: "ws_1",
      status: "done",
      projectKind: "git",
      workspaceKind: "worktree",
      workspaceDirectory: "/home/ben/.paseo/worktrees/wt-1",
      projectRootPath: "/home/ben/projects/demo",
      branch: "feat/demo",
      isPaseoOwnedWorktree: true,
      hasRunningScripts: false,
      pinnedAt: null,
      background: false,
      archivingAt: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      lastPromptAt: "2026-12-02T10:00:00.000Z",
      statusEnteredAt: "2026-12-02T10:05:00.000Z",
    };
    const settledState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      settled: true,
      settledAt: "2026-12-03T10:00:00.000Z",
      settledReason: "pr_merged",
    };
    const enabled = {
      archiveSettledOnPrMerged: true,
      archiveSettledAfterDays: 0,
      archiveSettledUnchanged: false,
    };

    // Off by default
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: baseWs,
        state: settledState,
        snooze: null,
        settings: DEFAULT_HOST_SETTINGS,
      }),
    ).toBe(false);

    // Eligible when enabled & settled Paseo-owned worktree
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: baseWs,
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(true);

    // Rejects unsettled, hidden, pinned, disabled, running/input/failed, running scripts, non-Paseo, non-worktree
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: baseWs,
        state: { ...settledState, settled: false },
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: baseWs,
        state: { ...settledState, hidden: true },
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: baseWs,
        state: { ...settledState, autoSettleDisabled: true },
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: { ...baseWs, pinnedAt: "2026-12-03T10:00:00.000Z" },
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: { ...baseWs, status: "running" },
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: { ...baseWs, hasRunningScripts: true },
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: { ...baseWs, isPaseoOwnedWorktree: false },
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: { ...baseWs, workspaceKind: "local_checkout" },
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    // Rejects a settled thread that just got a new prompt after settledAt
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: { ...baseWs, lastPromptAt: "2026-12-03T11:00:00.000Z" },
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);

    // Inactivity clock includes settledAt so settling starts the N-day grace period
    const activityAtMs = computeAutoArchiveActivityAtMs({
      createdAt: "2026-12-01T10:00:00.000Z",
      lastPromptAt: "2026-12-02T10:00:00.000Z",
      statusEnteredAt: "2026-12-02T10:05:00.000Z",
      settledAt: "2026-12-05T10:00:00.000Z",
    });
    expect(activityAtMs).toBe(Date.parse("2026-12-05T10:00:00.000Z"));
    expect(
      isAutoArchiveInactivityEligible({
        activityAtMs,
        archiveSettledAfterDays: 7,
        nowMs: Date.parse("2026-12-11T10:00:00.000Z"),
      }),
    ).toBe(false);
    expect(
      isAutoArchiveInactivityEligible({
        activityAtMs,
        archiveSettledAfterDays: 7,
        nowMs: Date.parse("2026-12-12T10:00:00.000Z"),
      }),
    ).toBe(true);

    // Merged PR verification: integrated ancestry OR exact squash/rebase match
    expect(
      isPullRequestVerifiedMerged(
        { state: "MERGED", headRefName: "feat/demo", baseRefName: "main", headRefOid: "old-sha" },
        { branch: "feat/demo", defaultBranch: "main", headSha: "new-sha", integrated: true },
      ),
    ).toBe(true);
    expect(
      isPullRequestVerifiedMerged(
        { state: "MERGED", headRefName: "feat/demo", baseRefName: "main", headRefOid: "abc123" },
        { branch: "feat/demo", defaultBranch: "main", headSha: "abc123", integrated: false },
      ),
    ).toBe(true);
    // Rejects squash merge if worktree has an extra unpushed local commit (SHA mismatch)
    expect(
      isPullRequestVerifiedMerged(
        { state: "MERGED", headRefName: "feat/demo", baseRefName: "main", headRefOid: "abc123" },
        { branch: "feat/demo", defaultBranch: "main", headSha: "def456", integrated: false },
      ),
    ).toBe(false);
    // Rejects squash merge into a non-default base branch
    expect(
      isPullRequestVerifiedMerged(
        { state: "MERGED", headRefName: "feat/demo", baseRefName: "develop", headRefOid: "abc123" },
        { branch: "feat/demo", defaultBranch: "main", headSha: "abc123", integrated: false },
      ),
    ).toBe(false);

    // Ignored files: only node_modules/ is allowed
    expect(hasDisallowedIgnoredEntries("", false)).toBe(false);
    expect(hasDisallowedIgnoredEntries("node_modules/\0packages/web/node_modules/\0", false)).toBe(
      false,
    );
    expect(hasDisallowedIgnoredEntries("node_modules/\0.env\0", false)).toBe(true);
    expect(hasDisallowedIgnoredEntries("", true)).toBe(true);

    // Terminal checks: matching workspaceId, exact cwd, or nested cwd block archive
    expect(
      isTerminalBlockingWorktree(
        [{ workspaceId: "ws_other", cwd: "/tmp/other" }],
        "ws_1",
        "/tmp/wt-1",
      ),
    ).toBe(false);
    expect(
      isTerminalBlockingWorktree([{ workspaceId: "ws_1", cwd: "/tmp/elsewhere" }], "ws_1", "/tmp/wt-1"),
    ).toBe(true);
    expect(
      isTerminalBlockingWorktree(
        [{ workspaceId: "ws_other", cwd: "/tmp/wt-1/packages/app" }],
        "ws_1",
        "/tmp/wt-1",
      ),
    ).toBe(true);

    expect(parseDefaultBranchFromRemoteHeadRef("refs/remotes/origin/main\n", "origin")).toBe("main");
    expect(parseDefaultBranchFromRemoteHeadRef("refs/remotes/upstream/main\n", "origin")).toBeNull();

    // Single-call porcelain v2 status parsing (branch, HEAD SHA, cleanliness, ignored files)
    expect(
      parsePorcelainV2WorktreeStatus(
        "# branch.oid 0123456789abcdef\0# branch.head feat/demo\0! node_modules/\0! packages/web/node_modules/\0",
      ),
    ).toEqual({
      isRepo: true,
      branch: "feat/demo",
      headSha: "0123456789abcdef",
      hasWorkingTreeChanges: false,
      hasDisallowedIgnoredFiles: false,
    });
    expect(
      parsePorcelainV2WorktreeStatus(
        "# branch.oid 0123456789abcdef\0# branch.head (detached)\0! .env\0",
      ),
    ).toEqual({
      isRepo: true,
      branch: null,
      headSha: "0123456789abcdef",
      hasWorkingTreeChanges: false,
      hasDisallowedIgnoredFiles: true,
    });
    expect(
      parsePorcelainV2WorktreeStatus(
        "# branch.oid 0123456789abcdef\0# branch.head feat/demo\0? untracked.txt\0",
      ),
    ).toEqual({
      isRepo: true,
      branch: "feat/demo",
      headSha: "0123456789abcdef",
      hasWorkingTreeChanges: true,
      hasDisallowedIgnoredFiles: false,
    });
  });

  it("verifies worktree directory safety (rejects main checkout, symlinks, and project root containment)", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-wt-safety-"));
    try {
      const fixture = await createGitWorktreeFixture(root);
      const wtPath = await fixture.addWorktree("wt-clean", "feat/clean");
      const wtSymlink = join(root, "worktrees", "wt-link");
      await symlink(wtPath, wtSymlink);

      const safe = await verifyWorktreeDirectorySafety(wtPath, [fixture.mainRepo]);
      expect(safe.ok).toBe(true);

      // Main checkout has a .git directory, not a file
      expect((await verifyWorktreeDirectorySafety(fixture.mainRepo, [fixture.mainRepo])).ok).toBe(
        false,
      );
      // Symlinked worktree directory is rejected
      expect((await verifyWorktreeDirectorySafety(wtSymlink, [fixture.mainRepo])).ok).toBe(false);
      // Worktree containing a project root is rejected
      expect((await verifyWorktreeDirectorySafety(wtPath, [join(wtPath, "nested")])).ok).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("archives settled worktrees end-to-end on merged PR (ancestry & squash SHA), inactivity, and unchanged rules while enforcing all safety guards", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-auto-archive-"));
    const originalFetch = globalThis.fetch;
    try {
      const fixture = await createGitWorktreeFixture(root);

      // 1. Regular merged PR (HEAD is ancestor of origin/main)
      const wtMerged = await fixture.addWorktree("wt-merged", "feat/merged");
      await writeFile(join(wtMerged, "merged.txt"), "ok\n", "utf8");
      await runGit(wtMerged, ["add", "."]);
      await runGit(wtMerged, ["commit", "-m", "Merged feature"]);
      await runGit(fixture.mainRepo, ["merge", "--no-ff", "feat/merged", "-m", "Merge feat/merged"]);
      await runGit(fixture.mainRepo, ["push", "origin", "main"]);
      // Reproducible node_modules/ ignored dir is allowed
      await mkdir(join(wtMerged, "node_modules", "pkg"), { recursive: true });
      await writeFile(join(wtMerged, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");

      // 2. Squash-merged PR (HEAD NOT ancestor of origin/main, exact SHA matches GitHub GraphQL)
      const wtSquashed = await fixture.addWorktree("wt-squashed", "feat/squashed");
      await writeFile(join(wtSquashed, "squashed.txt"), "squash\n", "utf8");
      await runGit(wtSquashed, ["add", "."]);
      await runGit(wtSquashed, ["commit", "-m", "Squashed feature"]);
      const squashedHeadSha = await runGit(wtSquashed, ["rev-parse", "HEAD"]);

      // 3. Squash-merged PR with an extra unpushed commit (SHA mismatch -> must NOT archive)
      const wtUnpushed = await fixture.addWorktree("wt-unpushed", "feat/unpushed");
      await writeFile(join(wtUnpushed, "unpushed.txt"), "v1\n", "utf8");
      await runGit(wtUnpushed, ["add", "."]);
      await runGit(wtUnpushed, ["commit", "-m", "Pushed commit"]);
      const pushedSha = await runGit(wtUnpushed, ["rev-parse", "HEAD"]);
      await writeFile(join(wtUnpushed, "unpushed.txt"), "v2\n", "utf8");
      await runGit(wtUnpushed, ["add", "."]);
      await runGit(wtUnpushed, ["commit", "-m", "Local unpushed commit"]);

      // 4. Dirty worktree (uncommitted change -> must NOT archive even on inactivity)
      const wtDirty = await fixture.addWorktree("wt-dirty", "feat/dirty");
      await writeFile(join(wtDirty, "README.md"), "# dirty\n", "utf8");

      // 5. Worktree with gitignored .env (must NOT archive even on inactivity)
      const wtEnv = await fixture.addWorktree("wt-env", "feat/env");
      await writeFile(join(wtEnv, ".env"), "SECRET=123\n", "utf8");

      // 6. Clean inactive worktree (settled 10 days ago -> archives on inactivity)
      const wtInactive = await fixture.addWorktree("wt-inactive", "feat/inactive");
      await writeFile(join(wtInactive, "wip.txt"), "wip\n", "utf8");
      await runGit(wtInactive, ["add", "."]);
      await runGit(wtInactive, ["commit", "-m", "Old commit"]);

      // 7. Clean unchanged worktree (settled recently, no commits beyond origin/main -> archives on unchanged)
      const wtUnchanged = await fixture.addWorktree("wt-unchanged", "feat/unchanged");

      // 8. Clean worktree with an open terminal (must NOT archive)
      const wtTerminal = await fixture.addWorktree("wt-terminal", "feat/terminal");

      // 9. Shared worktree path (2 workspaces pointing at same directory -> must NOT archive)
      const wtShared = await fixture.addWorktree("wt-shared", "feat/shared");

      // Mock GitHub GraphQL for squash-merged PR checks
      globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        const q = body.query ?? "";
        if (q.includes("pullRequest(number: 102)")) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({
              data: {
                rateLimit: { remaining: 5000, resetAt: "2026-12-08T00:00:00Z" },
                repository: {
                  pullRequest: {
                    state: "MERGED",
                    headRefName: "feat/squashed",
                    baseRefName: "main",
                    headRefOid: squashedHeadSha,
                  },
                },
              },
            }),
          } as unknown as Response;
        }
        if (q.includes("pullRequest(number: 103)")) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({
              data: {
                rateLimit: { remaining: 5000, resetAt: "2026-12-08T00:00:00Z" },
                repository: {
                  pullRequest: {
                    state: "MERGED",
                    headRefName: "feat/unpushed",
                    baseRefName: "main",
                    headRefOid: pushedSha,
                  },
                },
              },
            }),
          } as unknown as Response;
        }
        throw new Error(`Unexpected GraphQL query: ${q}`);
      }) as unknown as typeof fetch;

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const recentIso = new Date(nowMs - 60 * 60_000).toISOString();
      const oldIso = new Date(nowMs - 10 * 24 * 60 * 60_000).toISOString();

      const makeSettledWs = (
        id: string,
        wtDir: string,
        branch: string,
        opts?: {
          settledAt?: string;
          prNumber?: number;
          prMerged?: boolean;
        },
      ) => ({
        id,
        projectId: "prj_1",
        projectDisplayName: "demo",
        projectRootPath: fixture.mainRepo,
        projectKind: "git" as const,
        workspaceKind: "worktree" as const,
        workspaceDirectory: wtDir,
        name: id,
        title: id,
        status: "done" as const,
        background: false,
        archivingAt: null,
        pinnedAt: null,
        createdAt: opts?.settledAt ?? recentIso,
        lastUserMessageAt: opts?.settledAt ?? recentIso,
        statusEnteredAt: opts?.settledAt ?? recentIso,
        activityAt: opts?.settledAt ?? recentIso,
        projectCustomIconRevision: null,
        scripts: [],
        gitRuntime: {
          currentBranch: branch,
          remoteUrl: "https://github.com/org/repo.git",
          isPaseoOwnedWorktree: true,
        },
        githubRuntime: opts?.prNumber
          ? {
              featuresEnabled: true,
              pullRequest: {
                number: opts.prNumber,
                url: `https://github.com/org/repo/pull/${opts.prNumber}`,
                title: `PR #${opts.prNumber}`,
                state: opts.prMerged ? "MERGED" : "OPEN",
                baseRefName: "main",
                headRefName: branch,
                isMerged: Boolean(opts.prMerged),
              },
              refreshedAt: recentIso,
            }
          : null,
        metadata: {
          [STATE_META_KEY]: {
            ...DEFAULT_SIDEBAR_STATE,
            settled: true,
            settledAt: opts?.settledAt ?? recentIso,
            settledReason: "manual",
          },
        },
      });

      const entries = [
        makeSettledWs("ws_merged", wtMerged, "feat/merged", { prNumber: 101, prMerged: true }),
        makeSettledWs("ws_squashed", wtSquashed, "feat/squashed", {
          prNumber: 102,
          prMerged: true,
        }),
        makeSettledWs("ws_unpushed", wtUnpushed, "feat/unpushed", {
          prNumber: 103,
          prMerged: true,
        }),
        makeSettledWs("ws_dirty", wtDirty, "feat/dirty", { settledAt: oldIso }),
        makeSettledWs("ws_env", wtEnv, "feat/env", { settledAt: oldIso }),
        makeSettledWs("ws_inactive", wtInactive, "feat/inactive", { settledAt: oldIso }),
        makeSettledWs("ws_unchanged", wtUnchanged, "feat/unchanged", { settledAt: recentIso }),
        makeSettledWs("ws_terminal", wtTerminal, "feat/terminal", { settledAt: oldIso }),
        makeSettledWs("ws_shared_a", wtShared, "feat/shared", { settledAt: oldIso }),
        makeSettledWs("ws_shared_b", wtShared, "feat/shared", { settledAt: oldIso }),
      ];

      const archivedIds: string[] = [];
      let monitorRef: WorkspaceMonitor | null = null;
      const fakePaseo = {
        workspaces: {
          subscribe: () => () => {},
          list: async () => ({
            entries,
            subscription: { release: async () => {} },
          }),
          ref: (id: string) => ({
            setMetadata: async () => {},
            setPinned: async () => ({ pinnedAt: null }),
            archive: async () => {
              archivedIds.push(id);
              monitorRef?.onWorkspaceArchived(id);
              return { requestId: "req", workspaceId: id, archivedAt: nowIso, error: null };
            },
          }),
        },
        agents: { list: async () => ({ entries: [] }) },
        terminals: {
          list: async () => ({
            requestId: "req",
            entries: [
              {
                id: "term_1",
                workspaceId: "ws_terminal",
                cwd: wtTerminal,
                name: "zsh",
              },
            ],
          }),
        },
        projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
      };

      const monitor = new WorkspaceMonitor(
        fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
        new GitHubAuthStore(),
        { paseoHome: join(root, "paseo-home") },
      );
      monitorRef = monitor;

      // Start with defaults (all auto-archive rules off) -> nothing archived
      await monitor.start();
      await monitor.triggerAutoArchiveSweep(nowMs);
      expect(archivedIds).toEqual([]);

      // Enable all three opt-in rules and wait for sweep to finish
      monitor.updateSettings({
        ...DEFAULT_HOST_SETTINGS,
        githubToken: "ghp_test_token",
        inactivitySettleDays: 0,
        archiveSettledOnPrMerged: true,
        archiveSettledAfterDays: 7,
        archiveSettledUnchanged: true,
      });
      await monitor.triggerAutoArchiveSweep(nowMs);

      expect(archivedIds.sort()).toEqual([
        "ws_inactive",
        "ws_merged",
        "ws_squashed",
        "ws_unchanged",
      ]);

      await monitor.stop();
    } finally {
      globalThis.fetch = originalFetch;
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it("short-circuits non-expired settled worktrees with zero RPCs when only inactivity auto-archive is enabled", async () => {
    const nowMs = Date.now();
    const recentIso = new Date(nowMs - 60 * 60_000).toISOString();
    let agentListCalls = 0;
    let terminalListCalls = 0;

    const fakePaseo = {
      workspaces: {
        subscribe: () => () => {},
        list: async () => ({
          entries: [
            {
              id: "ws_recent",
              projectId: "prj_1",
              projectDisplayName: "demo",
              projectRootPath: "/nonexistent/repo",
              projectKind: "git" as const,
              workspaceKind: "worktree" as const,
              workspaceDirectory: "/nonexistent/wt",
              name: "ws_recent",
              title: "Recent",
              status: "done" as const,
              background: false,
              archivingAt: null,
              pinnedAt: null,
              createdAt: recentIso,
              lastUserMessageAt: recentIso,
              statusEnteredAt: recentIso,
              activityAt: recentIso,
              projectCustomIconRevision: null,
              scripts: [],
              gitRuntime: {
                currentBranch: "feat/recent",
                isPaseoOwnedWorktree: true,
              },
              metadata: {
                [STATE_META_KEY]: {
                  ...DEFAULT_SIDEBAR_STATE,
                  settled: true,
                  settledAt: recentIso,
                  settledReason: "manual",
                },
              },
            },
          ],
          subscription: { release: async () => {} },
        }),
        ref: () => ({
          setMetadata: async () => {},
          archive: async () => ({ requestId: "r", workspaceId: "ws_recent", archivedAt: recentIso, error: null }),
        }),
      },
      agents: {
        list: async () => {
          agentListCalls += 1;
          return { entries: [] };
        },
      },
      terminals: {
        list: async () => {
          terminalListCalls += 1;
          return { requestId: "r", entries: [] };
        },
      },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
      { paseoHome: "/nonexistent-paseo-home" },
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      inactivitySettleDays: 0,
      archiveSettledAfterDays: 7,
      archiveSettledOnPrMerged: false,
      archiveSettledUnchanged: false,
    });

    try {
      await monitor.start();
      await monitor.triggerAutoArchiveSweep(nowMs);
      expect(agentListCalls).toBe(0);
      expect(terminalListCalls).toBe(0);
    } finally {
      await monitor.stop();
    }
  });
});

describe("Manually linked PR syncing and auto-settle", () => {
  it("builds manual PR summaries and respects merge/close timestamps for auto-settle", () => {
    const target = parseGitHubUrl("https://github.com/getpaseo/plugins/pull/5156/")!;
    expect(target.url).toBe("https://github.com/getpaseo/plugins/pull/5156");

    const openSummary = buildManualPrSummary(target, {
      state: "OPEN",
      isDraft: true,
      updatedAt: "2026-12-09T18:00:00.000Z",
      mergedAt: null,
      closedAt: null,
      checksState: "running",
      reviewDecision: "pending",
    });
    expect(openSummary).toEqual({
      number: 5156,
      url: "https://github.com/getpaseo/plugins/pull/5156",
      state: "OPEN",
      isDraft: true,
      isMerged: false,
      checksState: "running",
      reviewDecision: "pending",
      repoOwner: "getpaseo",
      repoName: "plugins",
      isManualOverride: true,
      stateChangedAt: null,
    });

    const mergedSummary = buildManualPrSummary(target, {
      state: "MERGED",
      isDraft: false,
      updatedAt: "2026-12-09T19:05:00.000Z",
      mergedAt: "2026-12-09T19:00:00.000Z",
      closedAt: "2026-12-09T19:00:00.000Z",
      checksState: "passed",
      reviewDecision: "approved",
    });
    expect(mergedSummary.isMerged).toBe(true);
    expect(mergedSummary.state).toBe("MERGED");
    expect(mergedSummary.stateChangedAt).toBe("2026-12-09T19:00:00.000Z");

    const nowMs = Date.parse("2026-12-09T20:00:00.000Z");
    // Auto-settles even when githubRuntime.refreshedAt is null and activityAt equals lastPromptAt
    expect(
      evaluateAutoSettleCandidate({
        workspace: {
          id: "ws-manual",
          status: "done",
          lastPromptAt: "2026-12-09T17:00:00.000Z",
          activityAt: "2026-12-09T17:00:00.000Z",
          prRefreshedAt: null,
        },
        state: { ...DEFAULT_SIDEBAR_STATE, githubTarget: target },
        snooze: null,
        pr: mergedSummary,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }),
    ).toEqual({ shouldSettle: true, reason: "pr_merged", verifyClosedPrNotMasked: false });

    // Does NOT re-settle after manual un-settle even if an unrelated runtime prRefreshedAt is newer
    expect(
      evaluateAutoSettleCandidate({
        workspace: {
          id: "ws-manual",
          status: "done",
          lastPromptAt: "2026-12-09T17:00:00.000Z",
          activityAt: "2026-12-09T17:00:00.000Z",
          prRefreshedAt: "2026-12-09T19:45:00.000Z",
        },
        state: {
          ...DEFAULT_SIDEBAR_STATE,
          githubTarget: target,
          unsettledAt: "2026-12-09T19:30:00.000Z",
        },
        snooze: null,
        pr: mergedSummary,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }).shouldSettle,
    ).toBe(false);

    // Does NOT settle if the user prompted the thread after the PR was merged
    expect(
      evaluateAutoSettleCandidate({
        workspace: {
          id: "ws-manual",
          status: "done",
          lastPromptAt: "2026-12-09T19:15:00.000Z",
          activityAt: "2026-12-09T19:15:00.000Z",
          prRefreshedAt: null,
        },
        state: { ...DEFAULT_SIDEBAR_STATE, githubTarget: target },
        snooze: null,
        pr: mergedSummary,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }).shouldSettle,
    ).toBe(false);
  });

  it("syncs stale manually linked PRs on startup and auto-settles when merged", async () => {
    const originalFetch = globalThis.fetch;
    const target = parseGitHubUrl("https://github.com/getpaseo/plugins/pull/5156/")!;
    let fetchCalls = 0;

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          data: {
            rateLimit: { remaining: 4999, resetAt: "2026-12-10T00:00:00Z" },
            t0: {
              pullRequest: {
                state: "MERGED",
                isDraft: false,
                updatedAt: "2026-12-09T19:00:00.000Z",
                mergedAt: "2026-12-09T19:00:00.000Z",
                closedAt: "2026-12-09T19:00:00.000Z",
                reviewDecision: "APPROVED",
                headRefOid: "sha-merged",
                comments: { totalCount: 1 },
                reviews: { totalCount: 1 },
                reviewThreads: { totalCount: 0 },
                commits: {
                  nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }],
                },
              },
            },
          },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    let workspaceListener: ((update: unknown) => void) | null = null;
    const ws = {
      id: "ws_5156",
      projectId: "prj_1",
      projectDisplayName: "paseo-private-input",
      projectRootPath: "/nonexistent/repo",
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: "/nonexistent/wt",
      name: "paseo-private-input",
      title: "Add secret input tool to Paseo",
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: "2026-12-09T16:00:00.000Z",
      lastUserMessageAt: "2026-12-09T17:00:00.000Z",
      statusEnteredAt: "2026-12-09T17:05:00.000Z",
      activityAt: "2026-12-09T17:05:00.000Z",
      projectCustomIconRevision: null,
      metadata: {
        [STATE_META_KEY]: {
          ...DEFAULT_SIDEBAR_STATE,
          githubTarget: target,
        },
        [PR_META_KEY]: {
          number: 5156,
          url: target.url,
          state: "OPEN",
          isDraft: false,
          isMerged: false,
          checksState: null,
          reviewDecision: null,
          repoOwner: "getpaseo",
          repoName: "plugins",
          isManualOverride: true,
        },
      } as Record<string, unknown>,
    };

    const fakePaseo = {
      workspaces: {
        subscribe: (cb: (update: unknown) => void) => {
          workspaceListener = cb;
          return () => {
            workspaceListener = null;
          };
        },
        list: async () => ({
          entries: [{ ...ws, metadata: { ...ws.metadata } }],
          subscription: { release: async () => {} },
        }),
        ref: () => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            ws.metadata = { ...ws.metadata, ...patch };
            workspaceListener?.({ kind: "upsert", workspace: { ...ws, metadata: { ...ws.metadata } } });
          },
          setPinned: async () => ({ pinnedAt: null }),
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
      { paseoHome: "/nonexistent-paseo-home" },
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_test_token",
      inactivitySettleDays: 0,
    });

    try {
      await monitor.start();
      await new Promise((r) => setTimeout(r, 40));

      expect(fetchCalls).toBe(1);
      const syncedPr = parseWorkspacePrValue(ws.metadata[PR_META_KEY]);
      expect(syncedPr).toEqual({
        number: 5156,
        url: "https://github.com/getpaseo/plugins/pull/5156",
        state: "MERGED",
        isDraft: false,
        isMerged: true,
        checksState: "passed",
        reviewDecision: "approved",
        repoOwner: "getpaseo",
        repoName: "plugins",
        isManualOverride: true,
        stateChangedAt: "2026-12-09T19:00:00.000Z",
      });
      const finalState = readSidebarState(ws.metadata);
      expect(finalState.settled).toBe(true);
      expect(finalState.settledReason).toBe("pr_merged");
    } finally {
      await monitor.stop();
      globalThis.fetch = originalFetch;
    }
  });

  it("polls manually linked open PRs until merged, settles them, and stops idle polling", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const target = parseGitHubUrl("https://github.com/getpaseo/plugins/pull/5156")!;
    let prState: "OPEN" | "MERGED" = "OPEN";
    let fetchCalls = 0;

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      const merged = prState === "MERGED";
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          data: {
            rateLimit: { remaining: 4999, resetAt: "2026-12-10T00:00:00Z" },
            t0: {
              pullRequest: {
                state: prState,
                isDraft: false,
                updatedAt: merged ? "2026-12-09T19:00:00.000Z" : "2026-12-09T18:00:00.000Z",
                mergedAt: merged ? "2026-12-09T19:00:00.000Z" : null,
                closedAt: merged ? "2026-12-09T19:00:00.000Z" : null,
                reviewDecision: merged ? "APPROVED" : "REVIEW_REQUIRED",
                headRefOid: "sha-1",
                comments: { totalCount: 0 },
                reviews: { totalCount: merged ? 1 : 0 },
                reviewThreads: { totalCount: 0 },
                commits: {
                  nodes: [
                    { commit: { statusCheckRollup: { state: merged ? "SUCCESS" : "PENDING" } } },
                  ],
                },
              },
            },
          },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    let workspaceListener: ((update: unknown) => void) | null = null;
    const ws = {
      id: "ws_live_manual",
      projectId: "prj_1",
      projectDisplayName: "demo",
      projectRootPath: "/nonexistent/repo",
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: "/nonexistent/wt",
      name: "demo",
      title: "Demo",
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: "2026-12-09T16:00:00.000Z",
      lastUserMessageAt: "2026-12-09T17:00:00.000Z",
      statusEnteredAt: "2026-12-09T17:05:00.000Z",
      activityAt: "2026-12-09T17:05:00.000Z",
      projectCustomIconRevision: null,
      metadata: {} as Record<string, unknown>,
    };

    const fakePaseo = {
      workspaces: {
        subscribe: (cb: (update: unknown) => void) => {
          workspaceListener = cb;
          return () => {
            workspaceListener = null;
          };
        },
        list: async () => ({
          entries: [{ ...ws, metadata: { ...ws.metadata } }],
          subscription: { release: async () => {} },
        }),
        ref: () => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            ws.metadata = { ...ws.metadata, ...patch };
            workspaceListener?.({ kind: "upsert", workspace: { ...ws, metadata: { ...ws.metadata } } });
          },
          setPinned: async () => ({ pinnedAt: null }),
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
      { paseoHome: "/nonexistent-paseo-home" },
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_test_token",
      pollIntervalSeconds: 60,
      inactivitySettleDays: 0,
    });

    try {
      await monitor.start();
      await vi.advanceTimersByTimeAsync(100);
      expect(fetchCalls).toBe(0);

      // User manually links PR #5156 while it is still OPEN
      ws.metadata = {
        ...ws.metadata,
        [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, githubTarget: target },
        [PR_META_KEY]: {
          number: 5156,
          url: target.url,
          state: "OPEN",
          isDraft: false,
          isMerged: false,
          checksState: null,
          reviewDecision: null,
          repoOwner: "getpaseo",
          repoName: "plugins",
          isManualOverride: true,
        },
      };
      workspaceListener?.({ kind: "upsert", workspace: { ...ws, metadata: { ...ws.metadata } } });
      await vi.advanceTimersByTimeAsync(100);

      expect(fetchCalls).toBe(1);
      expect(parseWorkspacePrValue(ws.metadata[PR_META_KEY])).toMatchObject({
        state: "OPEN",
        isMerged: false,
        checksState: "running",
        reviewDecision: "pending",
      });
      expect(readSidebarState(ws.metadata).settled).toBe(false);

      // PR merges on GitHub; next 60s poll detects merge, updates PR pill, and settles workspace
      prState = "MERGED";
      await vi.advanceTimersByTimeAsync(60_500);

      expect(fetchCalls).toBe(2);
      expect(parseWorkspacePrValue(ws.metadata[PR_META_KEY])).toMatchObject({
        state: "MERGED",
        isMerged: true,
        checksState: "passed",
        reviewDecision: "approved",
        stateChangedAt: "2026-12-09T19:00:00.000Z",
      });
      expect(readSidebarState(ws.metadata)).toMatchObject({
        settled: true,
        settledReason: "pr_merged",
      });

      // Zero idle polling once settled and merged
      await vi.advanceTimersByTimeAsync(180_000);
      expect(fetchCalls).toBe(2);
    } finally {
      await monitor.stop();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("updates manually linked PR metadata when a GitHub-snoozed PR merges and clears stale PR when switching to an issue", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const prTarget = parseGitHubUrl("https://github.com/getpaseo/plugins/pull/5156")!;
    const issueTarget = parseGitHubUrl("https://github.com/getpaseo/plugins/issues/99")!;
    const queries: string[] = [];

    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : { query: "" };
      const query = String(body.query ?? "");
      queries.push(query);

      if (query.includes("viewer { login }")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({
            data: {
              viewer: { login: "benthecarman" },
              rateLimit: { remaining: 4999, resetAt: "2026-12-10T00:00:00Z" },
            },
          }),
        } as unknown as Response;
      }

      if (query.includes("t0:")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({
            data: {
              rateLimit: { remaining: 4999, resetAt: "2026-12-10T00:00:00Z" },
              t0: {
                pullRequest: {
                  state: "MERGED",
                  isDraft: false,
                  updatedAt: "2026-12-09T19:00:00.000Z",
                  mergedAt: "2026-12-09T19:00:00.000Z",
                  closedAt: "2026-12-09T19:00:00.000Z",
                  reviewDecision: "APPROVED",
                  headRefOid: "sha-1",
                  comments: { totalCount: 0 },
                  reviews: { totalCount: 1 },
                  reviewThreads: { totalCount: 0 },
                  commits: {
                    nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }],
                  },
                },
              },
            },
          }),
        } as unknown as Response;
      }

      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          data: {
            rateLimit: { remaining: 4999, resetAt: "2026-12-10T00:00:00Z" },
            repository: {
              pullRequest: {
                state: "MERGED",
                isDraft: false,
                updatedAt: "2026-12-09T19:00:00.000Z",
                mergedAt: "2026-12-09T19:00:00.000Z",
                closedAt: "2026-12-09T19:00:00.000Z",
                headRefOid: "sha-1",
                headRefName: "feat/x",
                baseRefName: "main",
                reviewDecision: "APPROVED",
                commits: {
                  nodes: [
                    {
                      url: "https://github.com/getpaseo/plugins/pull/5156/commits/sha-1",
                      commit: {
                        oid: "sha-1",
                        committedDate: "2026-12-09T17:00:00.000Z",
                        author: { email: "ben@example.com", user: { __typename: "User", login: "benthecarman" } },
                        statusCheckRollup: { state: "SUCCESS" },
                      },
                    },
                  ],
                },
                comments: { nodes: [] },
                reviews: { nodes: [] },
                reviewThreads: { nodes: [] },
              },
            },
          },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    let workspaceListener: ((update: unknown) => void) | null = null;
    const ws = {
      id: "ws_snoozed_manual",
      projectId: "prj_1",
      projectDisplayName: "demo",
      projectRootPath: "/nonexistent/repo",
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: "/nonexistent/wt",
      name: "demo",
      title: "Demo",
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: "2026-12-09T16:00:00.000Z",
      lastUserMessageAt: "2026-12-09T17:00:00.000Z",
      statusEnteredAt: "2026-12-09T17:05:00.000Z",
      activityAt: "2026-12-09T17:05:00.000Z",
      projectCustomIconRevision: null,
      metadata: {
        [STATE_META_KEY]: {
          ...DEFAULT_SIDEBAR_STATE,
          autoSettleDisabled: true,
          githubTarget: prTarget,
        },
        [PR_META_KEY]: {
          number: 5156,
          url: prTarget.url,
          state: "OPEN",
          isDraft: false,
          isMerged: false,
          checksState: null,
          reviewDecision: null,
          repoOwner: "getpaseo",
          repoName: "plugins",
          isManualOverride: true,
        },
        [SNOOZE_META_KEY]: {
          mode: "github",
          snoozedAt: "2026-12-09T18:00:00.000Z",
          snoozedUntil: null,
          github: {
            target: prTarget,
            triggers: DEFAULT_GITHUB_TRIGGERS,
            baseline: {
              capturedAt: "2026-12-09T18:00:00.000Z",
              prState: "OPEN",
              updatedAt: "2026-12-09T18:00:00.000Z",
              headSha: "sha-1",
              lastCommentAt: "2026-12-09T18:00:00.000Z",
              lastReviewAt: "2026-12-09T18:00:00.000Z",
              checksState: null,
            },
            status: "watching",
            checkRequestedAt: null,
            lastError: null,
          },
        },
      } as Record<string, unknown>,
    };

    const fakePaseo = {
      workspaces: {
        subscribe: (cb: (update: unknown) => void) => {
          workspaceListener = cb;
          return () => {
            workspaceListener = null;
          };
        },
        list: async () => ({
          entries: [{ ...ws, metadata: { ...ws.metadata } }],
          subscription: { release: async () => {} },
        }),
        ref: () => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            ws.metadata = { ...ws.metadata, ...patch };
            workspaceListener?.({ kind: "upsert", workspace: { ...ws, metadata: { ...ws.metadata } } });
          },
          setPinned: async () => ({ pinnedAt: null }),
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
      { paseoHome: "/nonexistent-paseo-home" },
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_test_token",
      pollIntervalSeconds: 60,
      inactivitySettleDays: 0,
    });

    try {
      await monitor.start();
      await vi.advanceTimersByTimeAsync(60_500);

      // Should have deduplicated PR #5156 into a single alias `t0` (never `t1`)
      const probeQuery = queries.find((q) => q.includes("t0:"));
      expect(probeQuery).toBeDefined();
      expect(probeQuery).not.toContain("t1:");

      // With autoSettleDisabled: true, wakes on merge AND updates manual PR summary to MERGED
      expect(readWorkspaceSnooze(ws.metadata)).toBeNull();
      expect(readSidebarState(ws.metadata).woke?.summary).toBe("PR #5156 merged");
      expect(parseWorkspacePrValue(ws.metadata[PR_META_KEY])).toMatchObject({
        state: "MERGED",
        isMerged: true,
        checksState: "passed",
        reviewDecision: "approved",
      });

      // Switching manual target from PR to an Issue clears the stale PR_META_KEY
      ws.metadata = {
        ...ws.metadata,
        [STATE_META_KEY]: {
          ...readSidebarState(ws.metadata),
          githubTarget: issueTarget,
        },
      };
      workspaceListener?.({ kind: "upsert", workspace: { ...ws, metadata: { ...ws.metadata } } });
      await vi.advanceTimersByTimeAsync(100);
      expect(ws.metadata[PR_META_KEY]).toBeNull();
    } finally {
      await monitor.stop();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });
});
