import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  DEFAULT_GITHUB_TRIGGERS,
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  resolveEffectiveGitHubTarget,
} from "./shared/metadata";
import { InboxSidebarSettingsScreen } from "./client/settings-screen";
import { InboxSidebarView } from "./client/sidebar-view";
import {
  hideWorkspace,
  requestRegenerateTitle,
  settleWorkspace,
  snoozeWorkspaceGitHub,
  togglePinWorkspace,
  unhideWorkspace,
  unsettleWorkspace,
  wakeWorkspace,
} from "./client/workspace-actions";

export default function contribute(client: PluginClientContext) {
  const removeView = client.addSidebarView({
    id: "inbox",
    title: "Better Sidebar",
    description:
      "Pinned, Active, Snoozed (with GitHub activity wake), Settled, and Hidden shelves.",
    Component: InboxSidebarView,
  });

  const removeSettings = client.addSettingsScreen({
    id: "settings",
    title: "Better Sidebar",
    icon: "Inbox",
    Component: InboxSidebarSettingsScreen,
  });

  const removeSnoozeGitHubCmd = client.addCommandCenterItem({
    id: "snooze-github",
    title: "Snooze workspace until GitHub activity",
    icon: "GitPullRequest",
    context: "workspace",
    async onSelect({ paseo, workspace }) {
      const state = readSidebarState(workspace.metadata);
      const snooze = readWorkspaceSnooze(workspace.metadata);
      const pr = readWorkspacePr(workspace.metadata);
      const target = resolveEffectiveGitHubTarget(state, pr);
      if (!target) {
        throw new Error(
          "No PR or issue linked to this workspace yet. Link a GitHub URL from the sidebar menu first.",
        );
      }
      await snoozeWorkspaceGitHub(
        paseo,
        workspace.ref,
        snooze,
        state,
        {
          target,
          triggers: DEFAULT_GITHUB_TRIGGERS,
          fallbackUntil: null,
        },
        workspace.title ?? workspace.name,
      );
    },
  });

  const removeWakeCmd = client.addCommandCenterItem({
    id: "wake-workspace",
    title: "Wake snoozed workspace",
    icon: "Bell",
    context: "workspace",
    async onSelect({ paseo, workspace }) {
      const state = readSidebarState(workspace.metadata);
      const snooze = readWorkspaceSnooze(workspace.metadata);
      await wakeWorkspace(
        paseo,
        workspace.ref,
        snooze,
        state,
        workspace.title ?? workspace.name,
      );
    },
  });

  const removeToggleSettleCmd = client.addCommandCenterItem({
    id: "toggle-settle",
    title: "Settle / Un-settle workspace",
    icon: "CheckCheck",
    context: "workspace",
    async onSelect({ paseo, workspace }) {
      const state = readSidebarState(workspace.metadata);
      const snooze = readWorkspaceSnooze(workspace.metadata);
      const title = workspace.title ?? workspace.name;
      if (state.settled) {
        await unsettleWorkspace(paseo, workspace.ref, state, title);
      } else {
        await settleWorkspace(
          paseo,
          workspace.ref,
          workspace.pinnedAt !== null,
          snooze,
          state,
          title,
        );
      }
    },
  });

  const removeTogglePinCmd = client.addCommandCenterItem({
    id: "toggle-pin",
    title: "Pin / Unpin workspace",
    icon: "Pin",
    context: "workspace",
    async onSelect({ paseo, workspace }) {
      const state = readSidebarState(workspace.metadata);
      await togglePinWorkspace(
        paseo,
        workspace.ref,
        workspace.pinnedAt !== null,
        state,
        workspace.title ?? workspace.name,
      );
    },
  });

  const removeToggleHideCmd = client.addCommandCenterItem({
    id: "toggle-hide",
    title: "Hide / Unhide workspace",
    icon: "EyeOff",
    context: "workspace",
    async onSelect({ paseo, workspace }) {
      const state = readSidebarState(workspace.metadata);
      const snooze = readWorkspaceSnooze(workspace.metadata);
      const title = workspace.title ?? workspace.name;
      if (state.hidden) {
        await unhideWorkspace(paseo, workspace.ref, state, title);
      } else {
        await hideWorkspace(
          paseo,
          workspace.ref,
          workspace.pinnedAt !== null,
          snooze,
          state,
          title,
        );
      }
    },
  });

  const removeRegenerateTitleCmd = client.addCommandCenterItem({
    id: "regenerate-title",
    title: "Regenerate workspace title",
    icon: "Sparkles",
    context: "workspace",
    async onSelect({ paseo, workspace }) {
      const state = readSidebarState(workspace.metadata);
      await requestRegenerateTitle(paseo, workspace.ref, state);
    },
  });

  return () => {
    removeRegenerateTitleCmd();
    removeToggleHideCmd();
    removeTogglePinCmd();
    removeToggleSettleCmd();
    removeWakeCmd();
    removeSnoozeGitHubCmd();
    removeSettings();
    removeView();
  };
}
