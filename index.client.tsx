import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  DEFAULT_GITHUB_TRIGGERS,
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  resolveEffectiveGitHubTargets,
} from "./shared/metadata";
import { getBabysitSettingsRpc } from "./shared/rpc";
import {
  resolveToggleSettleDecision,
  SIDEBAR_ACTION_IDS,
  SIDEBAR_JUMP_ACTION_IDS,
  SIDEBAR_SCOPE_NAME,
} from "./shared/shortcuts";
import {
  NewWorkspaceComposerObserver,
  NewWorkspaceSetupObserver,
} from "./client/draft-store";
import {
  createInboxSidebarSettingsScreen,
  INBOX_SIDEBAR_VIEW_ID,
} from "./client/settings-screen";
import { InboxSidebarView } from "./client/sidebar-view";
import {
  hideWorkspace,
  moveToActionWorkspace,
  moveToReviewWorkspace,
  requestRegenerateTitle,
  settleWorkspace,
  snoozeWorkspaceGitHub,
  toggleBabysitWorkspace,
  togglePinWorkspace,
  unhideWorkspace,
  unsettleWorkspace,
  wakeWorkspace,
} from "./client/workspace-actions";

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];
  const track = (cleanup: (() => void) | null | undefined) => {
    if (cleanup) cleanups.push(cleanup);
  };

  track(
    client.addSidebarView({
      id: INBOX_SIDEBAR_VIEW_ID,
      title: "Better Sidebar",
      description:
        "Pinned, Active, Snoozed (with GitHub activity wake), Settled, and Hidden shelves.",
      Component: InboxSidebarView,
    }),
  );

  track(
    client.addSettingsScreen({
      id: "settings",
      title: "Better Sidebar",
      icon: "Inbox",
      Component: createInboxSidebarSettingsScreen(client.sidebarView),
    }),
  );

  // Invisible New Workspace observers powering sidebar click-away drafts.
  track(
    client.addComposerItem({
      id: "new-workspace-draft-observer",
      Component: NewWorkspaceComposerObserver,
    }),
  );
  track(
    client.addNewWorkspaceItem({
      id: "new-workspace-setup-observer",
      Component: NewWorkspaceSetupObserver,
    }),
  );

  // --- Global & sidebar navigation actions ---
  track(
    client.addAction({
      id: SIDEBAR_ACTION_IDS.toggleSidebarView,
      title: "Toggle Better Sidebar view",
      icon: "PanelLeft",
      context: "global",
      async run() {
        await client.sidebarView.toggle(INBOX_SIDEBAR_VIEW_ID);
      },
    }),
  );
  track(
    client.addCommandCenterItem({
      id: "toggle-sidebar-view",
      action: SIDEBAR_ACTION_IDS.toggleSidebarView,
      keywords: ["sidebar", "better sidebar", "inbox", "default", "switch", "view"],
    }),
  );

  track(
    client.addAction({
      id: SIDEBAR_ACTION_IDS.previousWorkspace,
      title: "Previous workspace",
      icon: "ArrowUp",
      context: "global",
    }),
  );
  track(
    client.addKeybinding({
      action: SIDEBAR_ACTION_IDS.previousWorkspace,
      combo: "Mod+Shift+[",
      when: { scope: SIDEBAR_SCOPE_NAME },
    }),
  );
  track(
    client.addKeybinding({
      id: "sidebar.previous.bracket",
      action: SIDEBAR_ACTION_IDS.previousWorkspace,
      combo: "Mod+[",
      when: { scope: SIDEBAR_SCOPE_NAME },
    }),
  );

  track(
    client.addAction({
      id: SIDEBAR_ACTION_IDS.nextWorkspace,
      title: "Next workspace",
      icon: "ArrowDown",
      context: "global",
    }),
  );
  track(
    client.addKeybinding({
      action: SIDEBAR_ACTION_IDS.nextWorkspace,
      combo: "Mod+Shift+]",
      when: { scope: SIDEBAR_SCOPE_NAME },
    }),
  );
  track(
    client.addKeybinding({
      id: "sidebar.next.bracket",
      action: SIDEBAR_ACTION_IDS.nextWorkspace,
      combo: "Mod+]",
      when: { scope: SIDEBAR_SCOPE_NAME },
    }),
  );

  for (let index = 0; index < SIDEBAR_JUMP_ACTION_IDS.length; index += 1) {
    const actionId = SIDEBAR_JUMP_ACTION_IDS[index]!;
    const position = index + 1;
    track(
      client.addAction({
        id: actionId,
        title: `Jump to workspace ${position}`,
        context: "global",
      }),
    );
    track(
      client.addKeybinding({
        action: actionId,
        combo: `Mod+${position}`,
        when: { scope: SIDEBAR_SCOPE_NAME },
      }),
    );
  }

  track(
    client.addAction({
      id: SIDEBAR_ACTION_IDS.undoLastAction,
      title: "Undo last sidebar action",
      icon: "Undo2",
      context: "global",
    }),
  );
  track(
    client.addKeybinding({
      action: SIDEBAR_ACTION_IDS.undoLastAction,
      combo: "Mod+Alt+Z",
      when: { scope: SIDEBAR_SCOPE_NAME },
    }),
  );
  track(
    client.addCommandCenterItem({
      id: "undo-sidebar-action",
      action: SIDEBAR_ACTION_IDS.undoLastAction,
      keywords: ["undo", "revert", "restore", "settle", "snooze", "hide", "pin", "sidebar"],
    }),
  );

  // --- Workspace shelf & triage actions ---
  track(
    client.addAction({
      id: SIDEBAR_ACTION_IDS.toggleSettle,
      title: "Settle / Un-settle workspace",
      icon: "CheckCheck",
      context: "workspace",
      async run({ paseo, workspace }) {
        const state = readSidebarState(workspace.metadata);
        const snooze = readWorkspaceSnooze(workspace.metadata);
        const decision = resolveToggleSettleDecision({
          snapshot: workspace,
          state,
          snooze,
          nowMs: Date.now(),
        });
        if (decision === "wake") {
          await wakeWorkspace(paseo, workspace.ref, state);
        } else if (decision === "unsettle") {
          await unsettleWorkspace(paseo, workspace.ref, state);
        } else {
          await settleWorkspace(paseo, workspace.ref, workspace.pinnedAt !== null, state);
        }
      },
    }),
  );
  track(
    client.addKeybinding({
      action: SIDEBAR_ACTION_IDS.toggleSettle,
      combo: "Mod+Shift+S",
      when: { scope: SIDEBAR_SCOPE_NAME },
    }),
  );
  track(
    client.addCommandCenterItem({
      id: "toggle-settle",
      action: SIDEBAR_ACTION_IDS.toggleSettle,
      keywords: ["settle", "unsettle", "done", "wake", "unsnooze", "inbox", "sidebar"],
    }),
  );

  track(
    client.addAction({
      id: SIDEBAR_ACTION_IDS.togglePin,
      title: "Pin / Unpin workspace",
      icon: "Pin",
      context: "workspace",
      async run({ paseo, workspace }) {
        const state = readSidebarState(workspace.metadata);
        await togglePinWorkspace(paseo, workspace.ref, workspace.pinnedAt !== null, state);
      },
    }),
  );
  track(
    client.addKeybinding({
      action: SIDEBAR_ACTION_IDS.togglePin,
      combo: "Mod+Shift+P",
      when: { scope: SIDEBAR_SCOPE_NAME },
    }),
  );
  track(
    client.addCommandCenterItem({
      id: "toggle-pin",
      action: SIDEBAR_ACTION_IDS.togglePin,
      keywords: ["pin", "unpin", "sidebar"],
    }),
  );

  track(
    client.addAction({
      id: SIDEBAR_ACTION_IDS.toggleHide,
      title: "Hide / Unhide workspace",
      icon: "EyeOff",
      context: "workspace",
      async run({ paseo, workspace }) {
        const state = readSidebarState(workspace.metadata);
        if (state.hidden) {
          await unhideWorkspace(paseo, workspace.ref, state);
        } else {
          await hideWorkspace(paseo, workspace.ref, workspace.pinnedAt !== null, state);
        }
      },
    }),
  );
  track(
    client.addKeybinding({
      action: SIDEBAR_ACTION_IDS.toggleHide,
      combo: "Mod+Shift+H",
      when: { scope: SIDEBAR_SCOPE_NAME },
    }),
  );
  track(
    client.addCommandCenterItem({
      id: "toggle-hide",
      action: SIDEBAR_ACTION_IDS.toggleHide,
      keywords: ["hide", "unhide", "sidebar"],
    }),
  );

  track(
    client.addAction({
      id: SIDEBAR_ACTION_IDS.toggleAction,
      title: "Move workspace to Action / Review",
      icon: "Flag",
      context: "workspace",
      async run({ paseo, workspace }) {
        const state = readSidebarState(workspace.metadata);
        if (state.action) {
          await moveToReviewWorkspace(paseo, workspace.ref, state);
        } else {
          await moveToActionWorkspace(paseo, workspace.ref, workspace.pinnedAt !== null, state);
        }
      },
    }),
  );
  track(
    client.addKeybinding({
      action: SIDEBAR_ACTION_IDS.toggleAction,
      combo: "Mod+Shift+X",
      when: { scope: SIDEBAR_SCOPE_NAME },
    }),
  );
  track(
    client.addCommandCenterItem({
      id: "toggle-action",
      action: SIDEBAR_ACTION_IDS.toggleAction,
      keywords: ["action", "review", "triage", "flag", "sidebar"],
    }),
  );

  // --- Unassigned actions (available in Command Center & bindable in Settings > Shortcuts) ---
  track(
    client.addAction({
      id: SIDEBAR_ACTION_IDS.snoozeGitHub,
      title: "Snooze workspace until GitHub activity",
      icon: "GitPullRequest",
      context: "workspace",
      async run({ paseo, workspace }) {
        const state = readSidebarState(workspace.metadata);
        const pr = readWorkspacePr(workspace.metadata);
        const targets = resolveEffectiveGitHubTargets(state, pr);
        if (targets.length === 0) {
          throw new Error(
            "No PR or issue linked to this workspace yet. Link a GitHub URL from the sidebar menu first.",
          );
        }
        await snoozeWorkspaceGitHub(paseo, workspace.ref, state, {
          target: targets[0]!,
          targets,
          triggers: DEFAULT_GITHUB_TRIGGERS,
          fallbackUntil: null,
        });
      },
    }),
  );
  track(
    client.addCommandCenterItem({
      id: "snooze-github",
      action: SIDEBAR_ACTION_IDS.snoozeGitHub,
      keywords: ["snooze", "github", "pr", "issue", "watch", "sidebar"],
    }),
  );

  track(
    client.addAction({
      id: SIDEBAR_ACTION_IDS.wakeWorkspace,
      title: "Wake snoozed workspace",
      icon: "Bell",
      context: "workspace",
      async run({ paseo, workspace }) {
        const state = readSidebarState(workspace.metadata);
        await wakeWorkspace(paseo, workspace.ref, state);
      },
    }),
  );
  track(
    client.addCommandCenterItem({
      id: "wake-workspace",
      action: SIDEBAR_ACTION_IDS.wakeWorkspace,
      keywords: ["wake", "unsnooze", "snooze", "sidebar"],
    }),
  );

  track(
    client.addAction({
      id: SIDEBAR_ACTION_IDS.toggleBabysit,
      title: "Toggle PR babysit",
      icon: "Baby",
      context: "workspace",
      async run({ paseo, rpc, workspace }) {
        const state = readSidebarState(workspace.metadata);
        const { babysitByDefault } = await rpc(getBabysitSettingsRpc, {}).catch(() => ({
          babysitByDefault: false,
        }));
        await toggleBabysitWorkspace(paseo, workspace.ref, state, babysitByDefault);
      },
    }),
  );
  track(
    client.addCommandCenterItem({
      id: "toggle-babysit",
      action: SIDEBAR_ACTION_IDS.toggleBabysit,
      keywords: ["babysit", "pr", "review", "rebase", "watch"],
    }),
  );

  track(
    client.addAction({
      id: SIDEBAR_ACTION_IDS.regenerateTitle,
      title: "Regenerate workspace title",
      icon: "Sparkles",
      context: "workspace",
      async run({ paseo, workspace }) {
        const state = readSidebarState(workspace.metadata);
        await requestRegenerateTitle(paseo, workspace.ref, state);
      },
    }),
  );
  track(
    client.addCommandCenterItem({
      id: "regenerate-title",
      action: SIDEBAR_ACTION_IDS.regenerateTitle,
      keywords: ["title", "rename", "regenerate", "sidebar"],
    }),
  );

  return () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      cleanups[i]!();
    }
  };
}
