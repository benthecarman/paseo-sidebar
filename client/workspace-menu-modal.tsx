import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatGitHubTargetShort } from "../shared/github-url";
import type {
  GitHubTarget,
  WorkspacePrSummary,
  WorkspaceSidebarState,
  WorkspaceSnooze,
} from "../shared/metadata";
import type { SidebarSection } from "../shared/sections";
import { openExternal } from "./web";

export function WorkspaceMenuModal({
  open,
  onOpenChange,
  workspaceTitle,
  branch,
  directory,
  section,
  isPinned,
  canMoveUp,
  canMoveDown,
  state,
  snooze,
  pr,
  detectedTarget,
  theme,
  onTogglePin,
  onMoveUp,
  onMoveDown,
  onQuickGitHubSnooze,
  onOpenSnoozeModal,
  onWake,
  onCheckGitHubNow,
  onSettle,
  onUnsettle,
  onToggleAutoSettle,
  onOpenLinkModal,
  onRename,
  onCopyBranch,
  onCopyPath,
  onArchive,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly workspaceTitle: string;
  readonly branch: string | null;
  readonly directory: string;
  readonly section: SidebarSection;
  readonly isPinned: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze | null;
  readonly pr: WorkspacePrSummary | null;
  readonly detectedTarget: GitHubTarget | null;
  readonly theme: PluginTheme;
  readonly onTogglePin: () => void;
  readonly onMoveUp: () => void;
  readonly onMoveDown: () => void;
  readonly onQuickGitHubSnooze: () => void;
  readonly onOpenSnoozeModal: () => void;
  readonly onWake: () => void;
  readonly onCheckGitHubNow: () => void;
  readonly onSettle: () => void;
  readonly onUnsettle: () => void;
  readonly onToggleAutoSettle: () => void;
  readonly onOpenLinkModal: () => void;
  readonly onRename: (nextTitle: string | null) => Promise<void>;
  readonly onCopyBranch: () => void;
  readonly onCopyPath: () => void;
  readonly onArchive: () => void;
}) {
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(workspaceTitle);

  useEffect(() => {
    if (open) {
      setConfirmArchive(false);
      setRenaming(false);
      setTitleDraft(workspaceTitle);
    }
  }, [open, workspaceTitle]);

  const { colors } = theme;
  const runAndClose = (fn: () => void) => () => {
    onOpenChange(false);
    fn();
  };

  return (
    <Modal title={workspaceTitle} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        {renaming ? (
          <View style={{ gap: 10 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              Rename workspace (leave empty to reset to branch name):
            </Text>
            <TextInput
              value={titleDraft}
              onChangeText={setTitleDraft}
              autoFocus
              style={{
                color: colors.foreground,
                backgroundColor: colors.surface1,
                borderColor: colors.border,
                borderWidth: 1,
                borderRadius: 6,
                paddingHorizontal: 10,
                paddingVertical: 8,
                fontSize: 13,
              }}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => setRenaming(false)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>Cancel</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={async () => {
                  const trimmed = titleDraft.trim();
                  await onRename(trimmed.length > 0 ? trimmed : null);
                  onOpenChange(false);
                }}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 7,
                  borderRadius: 6,
                  backgroundColor: colors.accent,
                }}
              >
                <Text style={{ color: colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
                  Save
                </Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <View style={{ gap: 2 }}>
            {section === "snoozed" ? (
              <>
                <MenuItem
                  icon="Bell"
                  label="Wake now"
                  color={colors.accent}
                  theme={theme}
                  onPress={runAndClose(onWake)}
                />
                {snooze?.github ? (
                  <MenuItem
                    icon="RefreshCw"
                    label="Check GitHub now"
                    theme={theme}
                    onPress={runAndClose(onCheckGitHubNow)}
                  />
                ) : null}
              </>
            ) : (
              <>
                <MenuItem
                  icon="GitPullRequest"
                  label={
                    detectedTarget
                      ? `Snooze until ${formatGitHubTargetShort(detectedTarget)} activity`
                      : "Snooze until GitHub activity…"
                  }
                  color={colors.accent}
                  theme={theme}
                  onPress={runAndClose(onQuickGitHubSnooze)}
                />
                <MenuItem
                  icon="BellOff"
                  label="Snooze…"
                  theme={theme}
                  onPress={runAndClose(onOpenSnoozeModal)}
                />
              </>
            )}

            {section === "settled" ? (
              <MenuItem
                icon="RotateCcw"
                label="Un-settle"
                theme={theme}
                onPress={runAndClose(onUnsettle)}
              />
            ) : (
              <MenuItem
                icon="CheckCheck"
                label="Settle"
                theme={theme}
                onPress={runAndClose(onSettle)}
              />
            )}

            <MenuItem
              icon="Pin"
              label={isPinned ? "Unpin" : "Pin"}
              theme={theme}
              onPress={runAndClose(onTogglePin)}
            />

            {canMoveUp ? (
              <MenuItem
                icon="ArrowUp"
                label="Move up"
                theme={theme}
                onPress={runAndClose(onMoveUp)}
              />
            ) : null}
            {canMoveDown ? (
              <MenuItem
                icon="ArrowDown"
                label="Move down"
                theme={theme}
                onPress={runAndClose(onMoveDown)}
              />
            ) : null}

            <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 4 }} />

            <MenuItem
              icon="Pencil"
              label="Rename…"
              theme={theme}
              onPress={() => setRenaming(true)}
            />

            {branch ? (
              <MenuItem
                icon="GitBranch"
                label="Copy branch name"
                theme={theme}
                onPress={runAndClose(onCopyBranch)}
              />
            ) : null}

            {directory ? (
              <MenuItem
                icon="Copy"
                label="Copy path"
                theme={theme}
                onPress={runAndClose(onCopyPath)}
              />
            ) : null}

            <MenuItem
              icon="Link"
              label={state.githubTarget ? "Edit linked PR / Issue URL…" : "Link PR / Issue URL…"}
              theme={theme}
              onPress={runAndClose(onOpenLinkModal)}
            />

            {pr?.url || state.githubTarget?.url ? (
              <MenuItem
                icon="ExternalLink"
                label="Open on GitHub"
                theme={theme}
                onPress={runAndClose(() => {
                  const url = state.githubTarget?.url ?? pr?.url;
                  if (url) void openExternal(url);
                })}
              />
            ) : null}

            <MenuItem
              icon="SlidersHorizontal"
              label={`Auto-settle: ${state.autoSettleDisabled ? "Disabled" : "Enabled"}`}
              theme={theme}
              onPress={runAndClose(onToggleAutoSettle)}
            />

            <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 4 }} />

            {confirmArchive ? (
              <MenuItem
                icon="Archive"
                label="Tap again to confirm archive"
                color={colors.statusDanger}
                theme={theme}
                onPress={runAndClose(onArchive)}
              />
            ) : (
              <MenuItem
                icon="Archive"
                label="Archive workspace"
                color={colors.statusDanger}
                theme={theme}
                onPress={() => setConfirmArchive(true)}
              />
            )}
          </View>
        )}
      </Modal.Content>
    </Modal>
  );
}

function MenuItem({
  icon,
  label,
  color,
  theme,
  onPress,
}: {
  readonly icon: string;
  readonly label: string;
  readonly color?: string;
  readonly theme: PluginTheme;
  readonly onPress: () => void;
}) {
  const ink = color ?? theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 10,
        paddingVertical: 9,
        borderRadius: 6,
      }}
    >
      <Icon name={icon} size={15} color={ink} />
      <Text style={{ color: ink, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}
