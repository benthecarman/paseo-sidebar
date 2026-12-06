# Better Sidebar

Replaces Paseo's default status-bucket list with an inbox-style sidebar view featuring **Pinned**, **Active**, **Snoozed**, **Settled**, and **Hidden** shelves, **Snooze until GitHub activity**, customizable card rows, and one-click title regeneration.

## How it works

Select **Better Sidebar** under **Settings > Sidebar > Sidebar view**.

- **Stable inbox shelves**: Workspaces stay in **Pinned**, **Active**, **Snoozed**, **Settled**, and **Hidden** instead of jumping between status buckets as agents start and finish.
- **Native Paseo row density with visual recession**: Rows follow Paseo's 2-line layout (project icon with corner status dot, title, diffstat/age, and a flat dot-separated subtitle) and collapse to 1 line when subtitle items are hidden. Background `Working` and already-read rows recede so unread completions (`Done`), `Input`, `Failed`, and `Woke` rows stand out.
- **Per-item Card display settings**: Toggle every card element individually under **Settings > Plugins > Better Sidebar** with a live preview.
- **Snooze until GitHub activity**: Watches the workspace's detected branch PR (or a manually linked PR or issue URL) from the daemon subprocess using two-stage batched GraphQL polling. Wakes back to Active (or Pinned) with a **Woke** reason when someone else posts a comment, submits a review, or pushes a commit.
- **Hidden shelf**: Park long-running threads you message occasionally out of Active without archiving them or triggering auto-settle.
- **Auto-settle**: Moves idle workspaces or merged/closed PRs to **Settled** without archiving or deleting the worktree, while guarding against running agents, pending input, live background work, hidden threads, and closed fork PRs masking an open upstream PR.
- **Regenerate title**: Regenerate a workspace title from its recent conversation, branch, and PR context using Paseo's configured `metadataGeneration` providers and instructions.

## Setup

- Requires Paseo 0.19.2 or newer.
- Works on desktop, web, iOS, and Android across one or more connected Paseo hosts.
- Uses existing `gh` CLI authentication (`gh auth token`) on the daemon host by default, including GitHub Enterprise hosts. Optionally configure a GitHub personal access token in **Settings > Plugins > Better Sidebar**.

## Capabilities and data access

- Reads workspace snapshots and Paseo's built-in `githubRuntime.pullRequest` data on the daemon host, mirroring compact PR status, project icons, and sidebar lifecycle state (`paseo-sidebar.*`) in workspace metadata so it syncs across connected hosts and devices.
- Sends GraphQL requests to GitHub (only while at least one workspace is snoozed on GitHub activity, or when checking branch PR candidates) using either `gh auth token` or the configured token.
- Stores per-device shelf collapse and Card display preferences in device settings, and GitHub polling, bot filtering, and auto-settle rules in host settings.
- Adds workspace Command Center actions for snoozing until GitHub activity, waking, settling, pinning, hiding, and regenerating titles.
