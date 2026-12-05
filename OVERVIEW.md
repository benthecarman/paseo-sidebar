# Better Sidebar

Replaces Paseo's workspace list with an inbox-style sidebar view featuring Pinned, Active, optional collapsible Working, Snoozed, and Settled shelves alongside "Snooze until GitHub activity".

## How it works

Select **Better Sidebar** under **Settings > Sidebar > Sidebar view**.

- Workspaces stay in stable shelves (**Pinned**, **Active**, optional collapsible **Working**, **Snoozed**, and **Settled**) instead of jumping between status buckets.
- Rows match Paseo's native workspace row density: status indicator dot, title, right-aligned diffstat, and a flat meta row showing the linked PR number, CI check outcome, review state, and wake reason.
- **Snooze until GitHub activity** watches the workspace's detected branch PR (or a manually linked PR or issue URL) from the daemon subprocess using two-stage batched GraphQL polling. When someone else posts a comment, submits a review, or pushes a commit, the workspace wakes back to Active (or Pinned) with a **Woke** reason that clears when you open the workspace.
- **Auto-settle** moves idle workspaces or merged/closed PRs to the Settled shelf without archiving or deleting the worktree, while guarding against running agents, pending input, live background work, and closed fork PRs masking an open upstream PR.

## Setup

- Requires Paseo 0.19.2 or newer.
- Works on desktop, web, iOS, and Android across one or more connected Paseo hosts.
- Uses existing `gh` CLI authentication (`gh auth token`) on the daemon host by default, including GitHub Enterprise hosts. Optionally configure a GitHub personal access token in **Settings > Plugins > Better Sidebar**.

## Capabilities and data access

- Reads workspace directory snapshots and Paseo's built-in `githubRuntime.pullRequest` data on the daemon host, mirroring compact PR status and sidebar lifecycle state (`paseo-sidebar.*`) in workspace metadata so it syncs across devices.
- Sends GraphQL requests to GitHub (only while at least one workspace is snoozed on GitHub activity, or when checking branch PR candidates) using either `gh auth token` or the configured token.
- Stores per-device shelf collapse and layout preferences in device settings, and GitHub polling, bot filtering, and auto-settle rules in host settings.
- Adds workspace Command Center actions for snoozing until GitHub activity, waking, settling, and pinning.
