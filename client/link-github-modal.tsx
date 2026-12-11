import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { parseGitHubUrl } from "../shared/github-url";
import type { GitHubTarget } from "../shared/metadata";
import { resolveSidebarTypography } from "../shared/typography";

export function LinkGitHubModal({
  open,
  onOpenChange,
  workspaceTitle,
  currentTarget,
  theme,
  onSave,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly workspaceTitle: string;
  readonly currentTarget: GitHubTarget | null;
  readonly theme: PluginTheme;
  readonly onSave: (target: GitHubTarget | null) => Promise<void>;
}) {
  const [urlText, setUrlText] = useState(currentTarget?.url ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setUrlText(currentTarget?.url ?? "");
      setError(null);
    }
  }, [open, currentTarget?.url]);

  const handleSave = useCallback(async () => {
    const trimmed = urlText.trim();
    if (!trimmed) {
      setSaving(true);
      try {
        await onSave(null);
        onOpenChange(false);
      } finally {
        setSaving(false);
      }
      return;
    }
    const parsed = parseGitHubUrl(trimmed);
    if (!parsed) {
      setError("Enter a valid GitHub PR or issue URL (e.g. https://github.com/owner/repo/pull/123).");
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await onSave(parsed);
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  }, [urlText, onSave, onOpenChange]);

  const handleClear = useCallback(async () => {
    setSaving(true);
    try {
      await onSave(null);
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  }, [onSave, onOpenChange]);

  const { colors } = theme;
  const typography = resolveSidebarTypography(theme.fontSize);

  return (
    <Modal title={`Link PR or Issue — ${workspaceTitle}`} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: typography.bodySize,
              lineHeight: typography.bodyLineHeight + 1,
            }}
          >
            Paste a GitHub pull request or issue URL to override auto-detection for this workspace.
          </Text>
          <TextInput
            value={urlText}
            onChangeText={(text) => {
              setUrlText(text);
              setError(null);
            }}
            placeholder="https://github.com/owner/repo/pull/123"
            placeholderTextColor={colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={{
              color: colors.foreground,
              backgroundColor: colors.surface1,
              borderColor: error ? colors.statusDanger : colors.border,
              borderWidth: 1,
              borderRadius: 6,
              paddingHorizontal: 10,
              paddingVertical: 8,
              fontSize: typography.inputSize,
            }}
          />
          {error ? (
            <Text style={{ color: colors.statusDanger, fontSize: typography.bodySize }}>{error}</Text>
          ) : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            {currentTarget ? (
              <Pressable
                accessibilityRole="button"
                disabled={saving}
                onPress={handleClear}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: typography.bodySize }}>
                  Use auto-detect
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              disabled={saving}
              onPress={handleSave}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 6,
                backgroundColor: colors.accent,
              }}
            >
              <Text
                style={{
                  color: colors.accentForeground,
                  fontSize: typography.bodySize,
                  fontWeight: "600",
                }}
              >
                {saving ? "Saving…" : "Save"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
