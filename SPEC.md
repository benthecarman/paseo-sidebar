# Better Sidebar (`paseo-sidebar`) — Specification

## 1. Summary

`paseo-sidebar` (**Better Sidebar**) is a Paseo plugin that adds an inbox-style sidebar view replacing Paseo's default status-bucket sidebar with a calmer, lifecycle-driven workflow — plus a **Snooze until GitHub activity** mode.

Instead of workspaces constantly jumping between status buckets (`Needs input` / `Failed` / `Ready to review` / `Working` / `Done`), workspaces stay in stable workflow shelves:

1. **Pinned** — important workspaces kept at the top
2. **Active** — your inbox of live work
3. **Working** *(optional collapsible shelf)* — folds actively running workspaces out of Active until they finish, fail, or need input
4. **Snoozed** *(collapsible shelf)* — parked workspaces waiting on a timer, GitHub activity, or both
5. **Settled** *(collapsible shelf)* — completed work cleared out of Active without archiving or deleting the worktree

Each row preserves **Paseo's native workspace row design** (status dot, title, right-aligned `+add -del` diffstat, and flat `·`-separated meta line like `⑂ 266 · ✓ passed`) and sources its PR data directly from Paseo's own `githubRuntime.pullRequest` feed.

---

## 2. Paseo Platform Constraints & Architecture

Designed against Paseo `>=0.19.2` and its plugin runtime boundaries:

| Surface | Runtime | Responsibilities |
| --- | --- | --- |
| `index.client.tsx` + `client/` | Paseo app (Electron, web, iOS, Android) | Registers `addSidebarView`, `addSettingsScreen`, and workspace `addCommandCenterItem` actions. Uses React Native primitives + `theme.colors` only (cross-platform, no DOM globals outside `client/web.ts`). |
| `index.server.ts` + `server/` | Daemon subprocess (per host) | Subscribes to `paseo.workspaces.list({ subscribe: {} })`, mirrors lightweight PR summaries into workspace metadata, polls GitHub for workspaces snoozed on GitHub activity, evaluates snooze timers and auto-settle rules, and exposes utility RPCs. |
| `shared/` | Both | Zod schemas for workspace metadata, settings (`host` and `device`), RPC contracts, and pure section/snooze/auto-settle logic. |

### Why workspace `metadata` is the source of truth

A Paseo `addSidebarView` renders once across **all connected hosts**, while `usePaseo().workspaces.ref(ref).setMetadata(...)` automatically routes writes to each workspace's own host and syncs them to every connected client (desktop, web, mobile).

Storing sidebar lifecycle state, snooze specs, wake reasons, and mirrored PR summaries in namespaced workspace metadata (`paseo-sidebar.*`) gives:
- **Multi-host support automatically**: each host's plugin subprocess manages its own workspaces' GitHub polling, PR summaries, and auto-settle rules.
- **Cross-device sync automatically**: snoozing/settling on desktop reflects immediately on web/mobile with no extra client polling.
- **Zero extra render round-trips**: every sidebar row reads only `useWorkspace(ref)`.

Per-device UI preferences (collapsed shelves, Working shelf toggle, last-visited timestamps for clearing Woke badges) live in `scope: "device"` plugin settings.

---

## 3. Sidebar Layout & Section Model

### 3.1 Filtering

A workspace is omitted from the sidebar view if:
- `workspace.background === true`
- `workspace.archivingAt !== null`

### 3.2 Section Precedence

Each visible workspace maps to exactly one section:

1. **`snoozed`** — if the workspace has an active snooze (timer not yet elapsed, or GitHub snooze not yet woken). Snooze is a temporary overlay: waking restores the workspace's underlying pinned/active state.
2. **`settled`** — if `state.settled === true` (manual or auto-settled). Settling clears any pin.
3. **`pinned`** — if `workspace.pinnedAt !== null`.
4. **`working`** — if the device setting `showWorkingShelf` is `true` AND `workspace.indicator === "running"`.
5. **`active`** — everything else.

### 3.3 Section Behavior & Ordering

| Section | Header | Default State | Ordering |
| --- | --- | --- | --- |
| **Pinned** | None (subtle bottom divider when active items follow) | Always expanded | Manual order (`orderKey`, via Move Up / Move Down in row menu), falling back to `pinnedAt` desc |
| **Active** | None | Always expanded | When `showWorkingShelf` is **off**: manual order (`orderKey`), with newly created workspaces appearing at top. When `showWorkingShelf` is **on**: sorted by most-recently-returned-to-user (`woke.at` / `statusEnteredAt` / `lastPromptAt` / `createdAt` desc) |
| **Working** *(optional)* | Collapsible header with count (`Working · 3`) | Collapsed | Most recent prompt/activity (`lastPromptAt ?? statusEnteredAt ?? createdAt` desc) |
| **Snoozed** | Collapsible header with count (`Snoozed · 4`) | Collapsed | Soonest wake time first; GitHub-only snoozes without a fallback timer follow, ordered by `snoozedAt` desc |
| **Settled** | Collapsible header with count (`Settled · 12`) | Collapsed | `settledAt` desc; paged (initial 10 rows + "Show more" button) |

### 3.4 Top Controls Bar (Minimal)

A compact single-line header strip inside the sidebar view (below Paseo's own header) providing:
- Quick toggle icon for **Working shelf** (folds/unfolds running workspaces)
- Optional quick filter toggle (e.g., All / Needs attention) or inline Undo banner (shown for 5 seconds after Pin/Unpin, Snooze, Settle, Wake, or Un-settle, since Paseo's `useToast()` is text-only without action buttons)

### 3.5 Row Anatomy (Matching Paseo's Native Workspace Row)

> **SDK note:** Paseo's `@getpaseo/plugin` SDK does not export Paseo's internal `SidebarWorkspaceRow` / `WorkspaceMetaRow` components to `addSidebarView` (per Paseo's sidebar-views docs, plugins render with React Native primitives and `theme.colors`). We therefore match Paseo's native row geometry, typography, and flat meta-row style 1:1.

- **Line 1 (Title line)**:
  - **Left status dot** driven by `workspace.indicator`:
    - `needs_input` → `colors.statusWarning`
    - `failed` → `colors.statusDanger`
    - `attention` → `colors.statusSuccess`
    - `running` → `colors.accent`
    - `done` → `colors.foregroundMuted`
  - **Title**: `workspace.title ?? workspace.name` (`numberOfLines={1}`)
  - **Right-aligned trailing slot** (matching Paseo's `SidebarWorkspaceTrailingContent`):
    - Default: `+additions -deletions` diffstat from `workspace.diffStat` (`+N` in `colors.statusSuccess`, `-M` in `colors.statusDanger`)
    - In **Snoozed**: compact snooze tag (`GH` / `2h` / `3d`, or warning tint on poll error) when no diffstat or beside it
    - In **Settled**: relative settled age (`3h`, `2d`)
    - In **Pinned**: subtle pin icon beside trailing slot
    - **Hover / compact quick actions**: on desktop/web hover, action buttons overlay the trailing slot (just like Paseo's kebab overlay) so title & diffstat widths never jump:
      - Active / Pinned / Working: **Snooze**, **Settle**, **`⋯`**
      - Snoozed: **Wake**, **`⋯`**
      - Settled: **Un-settle**, **`⋯`**
    - On compact/touch layouts, a subtle `⋯` button (plus long-press on the row) opens the row action sheet.
- **Line 2 (Native-style flat meta row — peer items separated by `·`)**:
  - **Change request / PR** (from `paseo-sidebar.pr`, mirrored from Paseo's `githubRuntime.pullRequest`):
    - State-tinted icon (`GitPullRequest` for open, `GitPullRequestDraft` for draft, `GitMerge` for merged, `GitPullRequestClosed` for closed) + PR number (e.g., `266` for open; `266 merged`, `266 closed`, `266 draft` when non-open). Clicking opens the PR URL via `ExternalLink`.
  - **CI Checks** (matching Paseo's `ChecksItem` copy & icon):
    - Outcome glyph + short word: `✓ passed` (`colors.statusSuccess`), `✕ failed` (`colors.statusDanger`), or `◔ running` (`colors.foregroundMuted`). Computed with the same state rules as Paseo's native meta row (`checks` array / `checksStatus`).
  - **Review state** *(when actionable)*: `changes requested` (`colors.statusWarning`) or `approved` (`colors.statusSuccess`).
  - **Woke badge & reason** *(only while woken and unvisited)*: accent dot + short summary (e.g., `Comment from @alice`, `Changes requested by @bob`, `New commit by @carol`, `Snooze ended`).
  - **Project / Host context**: optional project name (toggleable in device settings, off or compact if you prefer the clean native look) and host label when multiple hosts are connected.

### 3.6 Row Action Menu (`⋯`)

Available via button click or long-press (renders in a Paseo `Modal` sheet so it works identically on desktop, web, iOS, and Android):
- **Pin** / **Unpin**
- **Move up** / **Move down** *(when in Pinned, or Active with Working shelf off)*
- **Snooze until GitHub activity** *(one-click default)*
- **Snooze…** *(opens Snooze modal with time presets + custom GitHub snooze options)*
- **Wake now** *(when snoozed)*
- **Check GitHub now** *(when snoozed on GitHub — triggers immediate poll via RPC)*
- **Settle** / **Un-settle**
- **Auto-settle: Enabled / Disabled** *(per-workspace override)*
- **Link PR / Issue URL…** *(set or clear manual GitHub target override)*
- **Archive workspace** *(calls `paseo.workspaces.ref(ref).archive()` with confirmation)*

---

## 4. Snooze System

### 4.1 Snooze Modes

A workspace snooze record supports three modes:
1. **`github`** — snoozed until matching GitHub activity occurs (no expiration timer).
2. **`time`** — snoozed until `snoozedUntil` (ISO timestamp).
3. **`github+time`** — snoozed until matching GitHub activity occurs **or** the fallback `snoozedUntil` timer expires, whichever comes first.

### 4.2 Snooze UX

Clicking **Snooze** on a workspace opens the Snooze modal/popover with:

1. **Primary one-click action at the top**:
   - **`Until GitHub activity`**
   - Subtitle shows the resolved target & active defaults, e.g.: `PR #42 · Comments, reviews, commits`
   - Clicking immediately snoozes the workspace using default triggers and no fallback timer.
   - If no PR is detected for the workspace yet, clicking opens the **Configure GitHub snooze** view directly so the user can paste a PR or issue URL.
2. **Secondary action right below it**:
   - **`Until GitHub activity (custom)…`** — expands or switches to the configuration view:
     - **Target**: Auto-detected branch PR (read-only preview) or **Override PR / Issue URL** text input (`https://github.com/owner/repo/pull/123` or `.../issues/456`)
     - **Wake triggers** (checkboxes, pre-checked from host defaults):
       - [x] New PR comments & review comments (from others)
       - [x] New PR reviews (approved, changes requested, commented)
       - [x] New commits pushed to the PR branch (by others)
       - [ ] CI / check status changes (failure or all checks passing) *(opt-in)*
       - [ ] PR merged or closed *(opt-in; note: auto-settle handles merges by default)*
     - **Fallback timer** *(optional)*: `None` (default), `4 hours`, `Tomorrow 9:00 AM`, `2 days`, `1 week`, or `Custom…`
3. **Time presets**:
   - **In 1 hour** (shows local AM/PM time)
   - **In 3 hours**
   - **This evening** (6:00 PM — hidden when less than 1 hour away)
   - **Tomorrow** (9:00 AM)
   - **Next week** (Monday 9:00 AM — omitted on Sunday when identical to Tomorrow)
   - **Custom…** (local date + time, or relative duration in minutes / hours / days)

### 4.3 Waking Behavior

- **When GitHub activity matches** (daemon detects event newer than baseline):
  1. Daemon clears `paseo-sidebar.snooze` (`null`).
  2. Daemon writes `woke` onto `paseo-sidebar.state`:
     ```ts
     {
       at: string,         // ISO timestamp of triggering event (or wake time)
       reason: "github_comment" | "github_review" | "github_commit" | "github_checks" | "github_pr_state" | "timer" | "fallback_timer",
       summary: string,    // e.g. "Comment from @alice", "Changes requested by @bob", "New commit by @carol"
       actor?: string,     // GitHub login, if applicable
       url?: string,       // Direct link to comment/review/commit/PR
     }
     ```
  3. Workspace returns to **Pinned** (if `pinnedAt` is still set) or **Active** (or **Working** if `showWorkingShelf` is on and agent is running) with the **Woke** badge and wake summary.
- **Clearing the Woke badge**:
  - Opening or viewing a workspace that has `state.woke != null` clears `woke: null` directly on `paseo-sidebar.state` via `setMetadata`.
  - This requires **zero writes** when clicking normal workspaces, syncs badge clearing across devices automatically, and avoids maintaining a per-device visited map.
- **When a timer elapses**:
  - Client schedules a single exact `setTimeout` aimed at the soonest `snoozedUntil` among visible time-snoozed workspaces (no idle root polling interval). Relative countdown labels (`2h`, `3d`) live in tiny leaf `<Text>` components that only tick while the Snoozed/Settled shelf is expanded.
  - Daemon schedules a single exact `setTimeout` aimed at the soonest `snoozedUntil` (capped at 60 minutes for sleep/clock resilience) and clears `paseo-sidebar.snooze` + writes `woke: { at: snoozedUntil, reason: "timer" | "fallback_timer", summary: ... }`.
- **Manual Wake**:
  - Clears `paseo-sidebar.snooze` and clears `woke` (no Woke badge needed for a user-initiated wake).
- **Agent "raised hand" early wake**:
  - **Off by default** (so a snoozed workspace stays snoozed until GitHub activity or timer). Available as an opt-in host setting (`wakeOnAgentAttention: boolean`, default `false`) if desired later.
- **No push notifications or auto-prompting in v1**:
  - Waking only surfaces the workspace in the sidebar with its Woke badge; it does not send OS notifications or message any agent.

### 4.4 Interaction Between Snooze and PR Merge / Close

- If a workspace is snoozed (GitHub or time) and its PR **merges** or **closes**:
  - If **auto-settle** is enabled for that transition (and not disabled on that workspace) → clear the snooze and transition the workspace straight to **Settled** (`settledReason: "pr_merged"` or `"pr_closed"`).
  - Otherwise, if the snooze was a **GitHub snooze** watching that PR → wake the workspace with `"PR #42 merged"` / `"PR #42 closed"` so a GitHub snooze never hangs indefinitely on a closed PR.

---

## 5. GitHub Data & Monitoring Engine (`index.server.ts`)

### 5.1 Reusing Paseo's Own PR Data & `gh` GraphQL Pipeline

Paseo's daemon already polls PR status for every workspace using batched `gh api graphql` queries (supporting `GH_HOST` for GitHub Enterprise as well as `github.com`) and publishes the live result on `PaseoWorkspace.githubRuntime.pullRequest`.

Our plugin follows Paseo's exact same pipeline so we **never duplicate PR polling** for regular workspaces:

1. **Row PR & CI display + auto-settle + default snooze target** → consumed directly from Paseo's `paseo.workspaces.list({ subscribe: {} })` stream (`workspace.githubRuntime.pullRequest`).
   - Because `PluginWorkspaceSnapshot` on the client does not expose `githubRuntime`, the server mirrors a compact `PrSummary` (omitting noisy per-check `completed`/`total` counts and `title`) into its own top-level `metadata["paseo-sidebar.pr"]` key only when values actually change (shallow-equal guard prevents write loops, and keeping `pr` separate from `state`/`snooze` prevents write races).
2. **GitHub snooze activity polling** (comments, review comments, reviews, and new commits — fields not carried on `githubRuntime.pullRequest`) → resolves an auth token once via `gh auth token --hostname <host>` (cached in memory, refreshed on HTTP 401; or optional PAT override from host settings) and uses Node `fetch()` with HTTP keep-alive against `https://api.github.com/graphql` (or `https://<ghe-host>/api/graphql`). This keeps Paseo's zero-config `gh` auth & GHE support while avoiding subprocess forks on every poll cycle.

### 5.2 Authentication & Identity

1. **Default (`gh` CLI token + `fetch()`, matching Paseo's auth & `GH_HOST` support)**:
   - Calls `gh auth token --hostname <host>` once per GitHub hostname via `execCommand`, caches the token in memory, and refreshes once on HTTP 401.
   - Resolves authenticated GitHub username via GraphQL `viewer { login }` (cached per hostname in memory).
2. **Optional PAT override** (host setting `githubToken` for daemons without `gh`):
   - Uses `Authorization: Bearer <token>` against `https://api.github.com/graphql` (or GHE API endpoint).
   - Never logs tokens or writes them into workspace metadata.
3. **Self-commit matching**:
   - Compares commit `author.user.login` against `selfLogin`, and falls back to matching local `git config user.email` when GitHub cannot map a commit email to a GitHub user.

### 5.3 PR / Target Resolution (Open-PR Precedence Across Fork & Upstream Heads)

For each non-background, non-archived workspace on the daemon host:
1. **Manual override** (`metadata["paseo-sidebar.githubTarget"]`):
   - Parsed directly from a pasted URL (`https://<host>/<owner>/<repo>/pull/<number>` or `/issues/<number>`) on the client and written via `setMetadata`, so it works cleanly across any connected host.
2. **Paseo `workspace.githubRuntime.pullRequest`** *(primary)*:
   - Used directly from Paseo's workspace directory subscription — zero extra `gh` calls when `state === "OPEN"` or `isMerged === true`.
3. **Open-PR preference across fork & upstream heads (guarding against `getpaseo/paseo#11644`)**:
   - Whenever we perform a branch-based PR lookup (either as an on-demand fallback when Paseo has no PR yet, or as a safeguard when Paseo reports a `CLOSED` unmerged PR on a daemon without `#11644`), we **never** rely on single-owner `gh pr view <branch>` filtering alone.
   - Instead, we resolve the workspace's allowed head owners on the same GitHub host:
     - The primary head owner (from the branch's push/origin remote)
     - The base repository owner (`upstream` / base repo)
     - Any other non-ephemeral git remote configured in `workspace.directory` on the same host (explicitly ignoring temporary `paseo-pr-*` review remotes and unrelated strangers' forks)
   - We query candidate PRs on the base repository for `headRefName: <branch>` (prioritizing `OPEN` PRs ahead of `CLOSED`/`MERGED` before any result slicing) and pick by:
     1. `OPEN` PR from the primary head owner
     2. `OPEN` PR from another allowed checkout owner (e.g. upstream head when the fork-head PR was closed, or vice versa)
     3. Otherwise, the most recent `MERGED`/`CLOSED` PR from an allowed owner
   - This same check protects **auto-settle on PR closed**: a closed fork PR will never auto-settle a workspace that has an active open PR from the upstream/alternate remote head (or vice versa).
   - Lookup results are cached in daemon memory keyed by `(workspaceId, branch, closedPrNumber)` with a 10-minute TTL so periodic sweeps don't repeatedly spawn `git remote -v` + GraphQL for genuinely closed PRs.

### 5.4 Baseline Capture on Snooze

When the server observes a new GitHub snooze (`baseline === null`):
1. Fetch current target state from GitHub GraphQL API.
2. Persist `baseline` into `metadata["paseo-sidebar.snooze"]`:
   - `capturedAt`: ISO timestamp
   - `prState`: `"OPEN" | "CLOSED" | "MERGED"` (or issue `"OPEN" | "CLOSED"`)
   - `headSha`: current PR `headRefOid` (null for issues)
   - `lastCommentAt`: max `createdAt` across existing issue comments + review comments (or `snoozedAt` if none)
   - `lastReviewAt`: max `submittedAt` across existing submitted reviews (or `snoozedAt` if none)
   - `checksStatus`: current rollup state (`"none" | "pending" | "success" | "failure"`)
3. Mark `status: "watching"`. If target fetch fails (e.g., auth missing, 404, rate limit), set `status: "error"` and `lastError` so the snoozed row surfaces the issue cleanly.

### 5.5 Two-Stage Batched GraphQL Polling (Minimal Rate-Limit Cost)

- **Zero idle work**: The poll timer runs **only** while at least one workspace has an active GitHub snooze (`mode: "github" | "github+time"`). When 0 workspaces are GitHub-snoozed, polling stops completely.
- Poll interval: configurable in host settings, default **60 seconds** (minimum 30 seconds).
- **Stage 1 — Cheap probe (every poll cycle)**:
  - All active GitHub-snoozed targets on the same GitHub host are batched into a **single aliased GraphQL query** (chunked in groups of 25) requesting **only scalar fields & total counts** (zero nested connections — ~1 GraphQL point total):
    - For PRs: `state`, `isDraft`, `updatedAt`, `headRefOid`, `comments { totalCount }`, `reviews { totalCount }`, `reviewThreads { totalCount }` (plus `statusCheckRollup { state }` only when `checks` trigger is enabled).
    - For Issues: `state`, `updatedAt`, `comments { totalCount }`.
- **Stage 2 — Detail fetch (only on delta)**:
  - Only for targets whose `updatedAt`, `headRefOid`, `state`, or counts actually changed since the in-memory `lastSeenUpdatedAt` / baseline, fetch recent `commits(last: 5)`, `comments(last: 10)`, `reviews(last: 10)`, and `reviewThreads(last: 15) { comments(last: 5) }` to inspect authors, apply self & bot filters, and construct the wake summary.
  - If all new events were filtered out (self or ignored bot), advance `lastSeenUpdatedAt` in daemon memory without writing to workspace metadata.
- **No metadata write churn**: `lastCheckedAt` is tracked in daemon memory only — `paseo-sidebar.snooze` metadata is written only on state transitions (`pending_baseline → watching`, `watching ↔ error`, or wake/clear).
- **Rate-limit handling**:
  - Reads `rateLimit { remaining, resetAt }` from GraphQL responses and `Retry-After` / `X-RateLimit-Reset` HTTP headers.
  - On secondary rate limit / 403 / 429 / network error, applies exponential backoff (up to 15 minutes) without waking workspaces spuriously.

### 5.6 Event Detection & Deduplication Rules

An event triggers wake only if:
1. Its timestamp is strictly newer than `max(baseline watermark, snoozedAt)` (or `headRefOid !== baseline.headSha` for commits).
2. Its actor is **not** `selfLogin` (and for commits, email does not match local git user email when `author.user` is null).
3. Bot filtering rules (configurable in host settings) do **not** exclude the actor:
   - If `ignoreAllBots` is `true` and the actor is a GitHub bot (`login.endsWith("[bot]")` or GraphQL `__typename === "Bot"`), ignore it.
   - Otherwise, if `ignoreBots` is `true` and `actor.login` (case-insensitive) is in `ignoredActors` (default: `["dependabot[bot]", "renovate[bot]", "github-actions[bot]"]`), ignore it.
4. Its event kind is enabled in the snooze's `triggers`.

**Summary formatting priority** (when multiple events arrive in one poll window, pick the highest-signal summary):
1. Review with `CHANGES_REQUESTED` → `"Changes requested by @<login>"`
2. Review with `APPROVED` → `"Approved by @<login>"`
3. Review comments / issue comments → `"Comment from @<login>"` (or `"<N> comments (latest @<login>)"`)
4. New commits → `"New commit by @<login>"` (or `"<N> new commits"`)
5. *(Opt-in)* Checks → `"CI failed"` / `"All checks passed"`
6. *(Fallback on non-auto-settled closed/merged)* → `"PR #<n> merged"` / `"PR #<n> closed"`

---

## 6. Auto-Settle Rules (`index.server.ts`)

Evaluated on workspace updates and on a periodic 5-minute sweep on the daemon host.

### 6.1 Safety Guards (Never Auto-Settle When)
- Workspace has `state.autoSettleDisabled === true`
- Workspace is already settled
- Workspace `status` is `"running"`, `"needs_input"`, or `"failed"`
- Any non-background agent in the workspace has `backgroundWork.count > 0` (checked lazily via `paseo.agents.list({ workspaceId })` only when a workspace passes all other auto-settle conditions — no permanent daemon-wide agent subscription)
- Workspace was manually unsettled (`state.unsettledAt`) and no newer merge/close/inactivity threshold has passed since `unsettledAt`

### 6.2 Rules (Configurable in Host Settings)
1. **Settle on PR merged** *(default: `true`)* — settles when linked/detected PR has `isMerged === true` and was not already merged before the user's latest `unsettledAt` or `lastPromptAt`.
2. **Settle on PR closed** *(default: `true`)* — settles when PR `state === "CLOSED"` (unmerged) under the same guard.
3. **Settle on inactivity** *(default: `3` days; `0` disables)* — settles when the latest of `(lastPromptAt, statusEnteredAt, unsettledAt, woke.at, createdAt)` is older than `inactivityDays` and the workspace is not snoozed.

When auto-settling a workspace:
- Call `paseo.workspaces.ref(id).setPinned(false)` if pinned.
- Clear any active snooze.
- Set `paseo-sidebar.state` with `settled: true`, `settledAt: now`, `settledReason: "pr_merged" | "pr_closed" | "inactivity"`.

---

## 7. Data Schemas (`shared/`)

### 7.1 Workspace Metadata Keys

All keys are top-level JSON keys on Paseo workspace metadata, prefixed with `paseo-sidebar.` so they never collide with Paseo or other plugins:

```ts
// key: "paseo-sidebar.state"
const WorkspaceSidebarStateSchema = z.object({
  settled: z.boolean().default(false),
  settledAt: z.string().nullable().default(null),
  settledReason: z.enum(["manual", "pr_merged", "pr_closed", "inactivity"]).nullable().default(null),
  unsettledAt: z.string().nullable().default(null),
  autoSettleDisabled: z.boolean().default(false),
  /** Lexicographical key for manual ordering within Pinned or Active. */
  pinOrderKey: z.string().nullable().default(null),
  activeOrderKey: z.string().nullable().default(null),
  woke: z.object({
    at: z.string(),
    reason: z.enum([
      "github_comment",
      "github_review",
      "github_commit",
      "github_checks",
      "github_pr_state",
      "timer",
      "fallback_timer",
      "agent_attention",
    ]),
    summary: z.string(),
    actor: z.string().nullable().default(null),
    url: z.string().nullable().default(null),
  }).nullable().default(null),
});

// key: "paseo-sidebar.githubTarget" (manual override only; null = auto-detect)
const GitHubTargetSchema = z.object({
  kind: z.enum(["pr", "issue"]),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int().positive(),
  url: z.string().url(),
});

// key: "paseo-sidebar.snooze" (null when not snoozed)
const WorkspaceSnoozeSchema = z.object({
  mode: z.enum(["time", "github", "github+time"]),
  snoozedAt: z.string(),
  snoozedUntil: z.string().nullable().default(null),
  github: z.object({
    target: GitHubTargetSchema,
    triggers: z.object({
      comments: z.boolean(),
      reviews: z.boolean(),
      commits: z.boolean(),
      checks: z.boolean().default(false),
      prState: z.boolean().default(false),
    }),
    baseline: z.object({
      capturedAt: z.string(),
      prState: z.string(),
      headSha: z.string().nullable(),
      lastCommentAt: z.string(),
      lastReviewAt: z.string(),
      checksStatus: z.string().nullable(),
    }).nullable().default(null),
    status: z.enum(["pending_baseline", "watching", "error"]).default("pending_baseline"),
    /** Client bumps this ISO timestamp to trigger an immediate poll on the workspace's own host. */
    checkRequestedAt: z.string().nullable().default(null),
    lastError: z.string().nullable().default(null),
  }).nullable().default(null),
});

// key: "paseo-sidebar.pr" (server-mirrored from Paseo's githubRuntime.pullRequest; omits noisy fields)
const WorkspacePrSummarySchema = z.object({
  number: z.number().int().positive(),
  url: z.string(),
  state: z.string(),
  isDraft: z.boolean().default(false),
  isMerged: z.boolean().default(false),
  checksState: z.enum(["passed", "failed", "running"]).nullable().default(null),
  reviewDecision: z.enum(["approved", "changes_requested", "pending"]).nullable().default(null),
  repoOwner: z.string().nullable().default(null),
  repoName: z.string().nullable().default(null),
  isManualOverride: z.boolean().default(false),
});
```

### 7.2 Settings Definitions

**Device settings** (`id: "sidebar-layout"`, `scope: "device"`):
- `showWorkingShelf: boolean` (default `false`)
- `showProjectName: boolean` (default `false`)
- `collapsedShelves: { working: boolean; snoozed: boolean; settled: boolean }` (all default `true`)

**Host settings** (`id: "sidebar-host"`, `scope: "host"`, surfaced via `addSettingsScreen`):
- **GitHub**:
  - `githubToken: string` (default `""` — empty means use `gh` CLI)
  - `pollIntervalSeconds: number` (default `60`, min `30`, max `600`)
  - `defaultTriggers`: `{ comments: true, reviews: true, commits: true, checks: false, prState: false }`
  - `ignoreBots: boolean` (default `true` — enables the `ignoredActors` filter)
  - `ignoreAllBots: boolean` (default `false` — when on, ignores all GitHub `[bot]` accounts)
  - `ignoredActors: string[]` (default `["dependabot[bot]", "renovate[bot]", "github-actions[bot]"]` — editable list in settings)
- **Auto-settle**:
  - `settleOnPrMerged: boolean` (default `true`)
  - `settleOnPrClosed: boolean` (default `true`)
  - `inactivitySettleDays: number` (default `3`, `0` = disabled)
- **Snooze**:
  - `wakeOnAgentAttention: boolean` (default `false`)

### 7.3 RPC Contracts (`shared/rpc.ts`) & Multi-Host Action Routing

All per-workspace actions (**Snooze**, **Wake**, **Settle / Un-settle**, **Link PR / Issue URL**, and **Check GitHub now**) write to that workspace's metadata via `paseo.workspaces.ref(ref).setMetadata(...)`, which Paseo automatically routes to the workspace's owning host. Each host's daemon subprocess watches its own workspaces and immediately reacts (for example, bumping `snooze.github.checkRequestedAt` triggers an immediate GitHub poll on that workspace's host).

As a result, `useRpc` is only needed inside **Settings → Plugins** (which already has Paseo's host picker):

| RPC Name | Input | Output | Purpose |
| --- | --- | --- | --- |
| `monitor.ensure_started` | `{}` | `{ started }` | Idempotent startup ping on sidebar mount so the daemon monitor boots immediately |
| `github.check_auth` | `{ host }` | `{ ok, login, source: "pat" \| "gh" \| "none", rateLimitRemaining, rateLimitResetAt, error? }` | Test GitHub auth and show connected user + rate limit in Settings |

---

## 8. Plugin Contributions & File Layout

```text
paseo-sidebar/
  paseo-plugin.json
  OVERVIEW.md
  package.json
  tsconfig.json
  SPEC.md
  index.client.tsx              # Registers addSidebarView, addSettingsScreen, addCommandCenterItem
  index.server.ts               # Registers settings, RPCs, lifecycle hooks, background watchers
  shared/
    metadata.ts                 # Zod schemas & helpers for paseo-sidebar.* metadata keys
    settings.ts                 # defineSettings for device + host scopes
    rpc.ts                      # defineRpc contract (github.checkAuth for Settings)
    sections.ts                 # Pure section classification, sorting, order-key helpers
    snooze.ts                   # Time presets, custom snooze parser, countdown labels, wake checks
  client/
    sidebar-view.tsx            # Root SidebarView component (shelves, undo bar, tick timer)
    workspace-row.tsx           # Dense row: status dot, title, PR pill, woke/snooze badges, actions
    snooze-modal.tsx            # One-click GitHub snooze + custom triggers/URL/fallback + time presets
    workspace-menu-modal.tsx    # Row action sheet (pin, move, snooze, settle, link PR, archive)
    link-github-modal.tsx       # Paste/clear PR or issue URL override
    settings-screen.tsx         # Settings > Plugins UI (GitHub auth test, triggers, auto-settle)
    icons.ts                    # Shared Lucide icon names & status color mapping
  server/
    github-auth.ts              # Token resolution (PAT / gh auth token) + self login/email detection
    github-client.ts            # Batched GraphQL fetcher, URL parser, multi-owner open-PR lookup
    github-watcher.ts           # Snooze baseline capture, polling loop, event diffing, wake writer
    pr-sync.ts                  # Mirrors Paseo githubRuntime.pullRequest -> paseo-sidebar.pr metadata
    auto-settle.ts              # Guarded auto-settle evaluator (PR merged/closed + inactivity)
    workspace-monitor.ts        # Owns Paseo workspaces subscription & dispatches to sync/watcher/settle
```

### Command Center Items (`context: "workspace"`)
- **Snooze until GitHub activity** — immediately snoozes the active workspace using default triggers (or opens the GitHub snooze modal if no PR is linked).
- **Snooze workspace…** — opens Snooze options for the active workspace.
- **Wake workspace** — wakes the active workspace if snoozed.
- **Settle / Un-settle workspace** — toggles settled state on the active workspace.

---

## 9. Phased Implementation Plan

### Phase 1 — Core Inbox Sidebar & Time Snooze
- Initialize plugin via `paseo plugin init` in `/home/ben/projects/paseo-sidebar`.
- Implement `shared/metadata.ts`, `shared/settings.ts`, `shared/sections.ts`, `shared/snooze.ts` with unit tests.
- Implement `client/sidebar-view.tsx`, `workspace-row.tsx`, `snooze-modal.tsx` (time presets + custom), `workspace-menu-modal.tsx`.
- Implement `server/workspace-monitor.ts` + `server/pr-sync.ts` so PR status pills render on every row.
- Verify on desktop, compact layout, and dark/light themes.

### Phase 2 — Snooze Until GitHub Activity
- Implement `server/github-auth.ts`, `server/github-client.ts` (batched GraphQL + multi-owner open-PR lookup guarding against `#11644` + URL parser), and `server/github-watcher.ts` (baseline capture, self & configurable bot filtering, wake summary writing, rate-limit backoff).
- Wire one-click **Until GitHub activity** + **Custom GitHub snooze** (per-snooze triggers, URL override, fallback timer) + **Check GitHub now** into client UI and Command Center.
- Add unit tests for GraphQL response parsing, baseline diffing, self/bot exclusion, deduplication, and fallback timer precedence.

### Phase 3 — Auto-Settle, Settings Screen & Polish
- Implement `server/auto-settle.ts` with all safety guards (running/needs_input/failed/backgroundWork/unsettledAt/autoSettleDisabled) and unit tests.
- Implement `client/settings-screen.tsx` with live `github.checkAuth` status check, default trigger toggles, ignored actors, poll interval, and auto-settle rules.
- Run Paseo plugin client audit (`rg` check for DOM globals/HTML tags), `npm run typecheck`, install locally via `paseo plugin install`, and verify end-to-end with a real PR snooze + wake cycle.

---

## 10. Resolved Design Notes

- **Multi-host safe by construction**: Because every workspace action (snooze, wake, settle, manual PR/issue link, and "Check GitHub now") is expressed as a `setMetadata` write routed by `WorkspaceRef.hostId`, there is no cross-host RPC routing gap when viewing workspaces across multiple connected Paseo hosts.
- **No `#11644` regression**: Both branch-based PR lookups and auto-settle on closed PRs check candidate PRs across all checkout-owned head owners (primary remote, base repo owner, and non-ephemeral remotes on the same host, excluding `paseo-pr-*`) and always prefer an `OPEN` PR over a `CLOSED` one.
