import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, Pressable, Modal as RNModal, Text, View } from "react-native";
import { formatGitHubTargetShort } from "../shared/github-url";
import type {
  GitHubTarget,
  WorkspacePrSummary,
  WorkspaceSidebarState,
  WorkspaceSnooze,
} from "../shared/metadata";
import type { SidebarSection } from "../shared/sections";
import {
  clampMenuPosition,
  openExternal,
  useWebMenuDismiss,
  webBackdropContextMenuProps,
  webHoverProps,
  type MenuAnchorPoint,
} from "./web";

const FLOATING_MENU_WIDTH = 244;

export function WorkspaceMenuModal({
  open,
  onOpenChange,
  anchor,
  compact,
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
  readonly anchor: MenuAnchorPoint | null;
  readonly compact: boolean;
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
  const [measuredHeight, setMeasuredHeight] = useState(340);

  useEffect(() => {
    if (open) {
      setConfirmArchive(false);
      setRenaming(false);
      setTitleDraft(workspaceTitle);
    }
  }, [open, workspaceTitle]);

  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const useFloatingMenu = open && !renaming && !compact && Platform.OS === "web" && anchor !== null;
  useWebMenuDismiss(useFloatingMenu, close);

  const position = useMemo(() => {
    if (!anchor) return { x: 16, y: 16 };
    return clampMenuPosition(anchor, FLOATING_MENU_WIDTH, measuredHeight);
  }, [anchor, measuredHeight]);

  const backdropContextProps = useMemo(() => webBackdropContextMenuProps(close), [close]);

  const { colors } = theme;
  const runAndClose = (fn: () => void) => () => {
    onOpenChange(false);
    fn();
  };

  const menuItems = (
    <View style={{ gap: 1 }}>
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
        <MenuItem icon="ArrowUp" label="Move up" theme={theme} onPress={runAndClose(onMoveUp)} />
      ) : null}
      {canMoveDown ? (
        <MenuItem
          icon="ArrowDown"
          label="Move down"
          theme={theme}
          onPress={runAndClose(onMoveDown)}
        />
      ) : null}

      <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 4, marginHorizontal: 4 }} />

      <MenuItem icon="Pencil" label="Rename…" theme={theme} onPress={() => setRenaming(true)} />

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

      <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 4, marginHorizontal: 4 }} />

      {confirmArchive ? (
        <MenuItem
          icon="Archive"
          label="Click again to confirm archive"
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
  );

  // Desktop/web floating context menu anchored right at the cursor
  if (useFloatingMenu) {
    return (
      <RNModal visible transparent animationType="none" onRequestClose={close}>
        <View style={{ flex: 1 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close context menu"
            onPress={close}
            style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
            {...backdropContextProps}
          />
          <View
            onLayout={(e) => {
              const h = Math.ceil(e.nativeEvent.layout.height);
              if (h > 0 && h !== measuredHeight) setMeasuredHeight(h);
            }}
            style={{
              position: "absolute",
              left: position.x,
              top: position.y,
              width: FLOATING_MENU_WIDTH,
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 4,
              shadowColor: "#000000",
              shadowOpacity: 0.35,
              shadowRadius: 16,
              shadowOffset: { width: 0, height: 6 },
              elevation: 12,
            }}
          >
            {menuItems}
          </View>
        </View>
      </RNModal>
    );
  }

  // Rename dialog or mobile/compact sheet
  return (
    <Modal title={renaming ? `Rename — ${workspaceTitle}` : workspaceTitle} open={open} onOpenChange={onOpenChange}>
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
                onPress={() => {
                  setRenaming(false);
                  if (!compact && Platform.OS === "web") onOpenChange(false);
                }}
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
          menuItems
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
  const [hovered, setHovered] = useState(false);
  const hoverProps = useMemo(() => webHoverProps(setHovered), []);
  const ink = color ?? theme.colors.foreground;

  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderRadius: 5,
        backgroundColor: pressed || hovered ? theme.colors.surface2 : "transparent",
      })}
    >
      <Icon name={icon} size={13} color={ink} />
      <Text numberOfLines={1} style={{ color: ink, fontSize: 12, lineHeight: 16, flex: 1 }}>
        {label}
      </Text>
    </Pressable>
  );
}
