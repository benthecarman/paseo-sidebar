import type { PluginTheme } from "@getpaseo/plugin";
import type { ProjectRef } from "@getpaseo/plugin/client";
import { Icon, ProjectIcon } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { isDarkSurface, withAlpha } from "../shared/colors";
import { formatDraftPreview, type SidebarDraft } from "../shared/drafts";
import { resolveSidebarTypography } from "../shared/typography";
import { noProjectFolderIcon } from "./no-project-icon";
import { RelativeAgeText } from "./time-labels";
import { webHoverProps } from "./web";

const MemoProjectIcon = ProjectIcon ? memo(ProjectIcon) : null;

export interface DraftRowProps {
  readonly draft: SidebarDraft;
  readonly projectRef: ProjectRef | null;
  readonly hostLabel: string | null;
  readonly isSelected: boolean;
  readonly compact: boolean;
  readonly theme: PluginTheme;
  readonly shortcutNumber: number | null;
  readonly onOpen: (draft: SidebarDraft) => void;
  readonly onDiscard: (draftId: string) => void;
}

export const DraftRow = memo(function DraftRow({
  draft,
  projectRef,
  hostLabel,
  isSelected,
  compact,
  theme,
  shortcutNumber,
  onOpen,
  onDiscard,
}: DraftRowProps) {
  const [hovered, setHovered] = useState(false);
  const hoverProps = useMemo(() => webHoverProps(setHovered), []);
  const { colors } = theme;
  const typography = useMemo(() => resolveSidebarTypography(theme.fontSize), [theme.fontSize]);
  const dark = isDarkSurface(colors.surface0);

  const preview = useMemo(() => formatDraftPreview(draft.prompt), [draft.prompt]);
  const projectLabel = draft.projectName?.trim() || "No project";
  const showDiscardButton = (hovered || compact) && shortcutNumber === null;

  const handleOpen = useCallback(() => {
    onOpen(draft);
  }, [draft, onOpen]);

  const handleDiscard = useCallback(() => {
    onDiscard(draft.id);
  }, [draft.id, onDiscard]);

  const backgroundColor = isSelected
    ? withAlpha(colors.statusWarning, dark ? 0.16 : 0.15)
    : hovered
      ? withAlpha(colors.statusWarning, dark ? 0.12 : 0.12)
      : withAlpha(colors.statusWarning, dark ? 0.075 : 0.075);
  const borderColor = isSelected
    ? withAlpha(colors.statusWarning, dark ? 0.55 : 0.55)
    : hovered
      ? withAlpha(colors.statusWarning, dark ? 0.42 : 0.45)
      : withAlpha(colors.statusWarning, dark ? 0.25 : 0.3);

  return (
    <View
      {...hoverProps}
      style={{
        position: "relative",
        marginHorizontal: 6,
        marginBottom: 4,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor,
        backgroundColor,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open draft for ${projectLabel}: ${preview}`}
        onPress={handleOpen}
        style={fullCardHitTargetStyle}
      />

      {/* Line 1: Amber pen icon + project icon & name + trailing shortcut badge / discard / age */}
      <View pointerEvents="box-none" style={headerLineStyle}>
        <View pointerEvents="none" style={headerLeftStyle}>
          <View style={iconWrapStyle}>
            <Icon name="SquarePen" size={13} color={colors.statusWarning} />
          </View>
          <View style={iconWrapStyle}>
            {projectRef && MemoProjectIcon ? (
              <MemoProjectIcon project={projectRef} size={14} displayName={projectLabel} />
            ) : (
              <Icon
                icon={noProjectFolderIcon(compact)}
                size={14}
                color={colors.foregroundMuted}
              />
            )}
          </View>
          <Text
            numberOfLines={1}
            style={{
              color: colors.foregroundMuted,
              fontSize: typography.metaSize,
              lineHeight: typography.metaLineHeight,
              flexShrink: 1,
              minWidth: 0,
            }}
          >
            {projectLabel}
          </Text>
          {hostLabel ? (
            <>
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: typography.metaSize,
                  lineHeight: typography.metaLineHeight,
                  opacity: 0.6,
                }}
              >
                ·
              </Text>
              <Text
                numberOfLines={1}
                style={{
                  color: colors.foregroundMuted,
                  fontSize: typography.metaSize,
                  lineHeight: typography.metaLineHeight,
                  flexShrink: 2,
                  minWidth: 0,
                }}
              >
                {hostLabel}
              </Text>
            </>
          ) : null}
        </View>

        {shortcutNumber !== null ? (
          <View
            pointerEvents="none"
            style={{
              minWidth: 18,
              height: 18,
              paddingHorizontal: 4,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 4,
              borderWidth: 1,
              borderColor: withAlpha(colors.statusWarning, 0.45),
              backgroundColor: colors.surface0,
              flexShrink: 0,
              marginLeft: 6,
            }}
          >
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: typography.captionSize,
                lineHeight: typography.captionLineHeight,
                fontWeight: "500",
              }}
            >
              {shortcutNumber}
            </Text>
          </View>
        ) : showDiscardButton ? (
          <DiscardDraftButton
            label={`Discard draft: ${preview}`}
            color={colors.foregroundMuted}
            hoverBg={withAlpha(colors.statusWarning, dark ? 0.2 : 0.18)}
            onPress={handleDiscard}
          />
        ) : (
          <View pointerEvents="none" style={trailingAgeStyle}>
            <RelativeAgeText
              isoTimestamp={draft.updatedAt}
              style={{
                color: colors.foregroundMuted,
                fontSize: typography.captionSize,
                lineHeight: typography.captionLineHeight,
              }}
            />
          </View>
        )}
      </View>

      {/* Line 2: Single-line prompt preview */}
      <Text
        pointerEvents="none"
        numberOfLines={1}
        ellipsizeMode="tail"
        style={{
          marginTop: 4,
          color: colors.foreground,
          fontSize: typography.titleSize,
          lineHeight: typography.titleLineHeight,
          fontWeight: "500",
        }}
      >
        {preview}
      </Text>
    </View>
  );
});

function DiscardDraftButton({
  label,
  color,
  hoverBg,
  onPress,
}: {
  readonly label: string;
  readonly color: string;
  readonly hoverBg: string;
  readonly onPress: () => void;
}) {
  const ref = useRef<View>(null);
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const node = ref.current as unknown as {
      setAttribute?: (name: string, value: string) => void;
    } | null;
    node?.setAttribute?.("title", "Discard draft");
  }, []);

  return (
    <Pressable
      ref={ref}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => [
        discardButtonStyle,
        pressed ? { backgroundColor: hoverBg, opacity: 0.85 } : null,
      ]}
    >
      <Icon name="X" size={13} color={color} />
    </Pressable>
  );
}

const fullCardHitTargetStyle = {
  position: "absolute",
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  borderRadius: 8,
} as const;

const headerLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "space-between",
  minHeight: 18,
} as const;

const headerLeftStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 5,
  flex: 1,
  minWidth: 0,
} as const;

const iconWrapStyle = {
  flexShrink: 0,
} as const;

const trailingAgeStyle = {
  marginLeft: 8,
  flexShrink: 0,
} as const;

const discardButtonStyle = {
  padding: 2,
  marginLeft: 6,
  borderRadius: 4,
  flexShrink: 0,
} as const;
