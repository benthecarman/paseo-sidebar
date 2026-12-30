import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { type ComponentRef, useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { parseGitHubUrls } from "../shared/github-url";
import { dedupeGitHubTargets, gitHubTargetIdentity, type GitHubTarget } from "../shared/metadata";
import { resolveSidebarTypography } from "../shared/typography";

export function LinkGitHubModal({
  open,
  onOpenChange,
  workspaceTitle,
  currentTarget,
  currentTargets,
  theme,
  onSave,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly workspaceTitle: string;
  readonly currentTarget: GitHubTarget | null;
  readonly currentTargets?: ReadonlyArray<GitHubTarget> | null;
  readonly theme: PluginTheme;
  readonly onSave: (
    target: GitHubTarget | null,
    targets?: ReadonlyArray<GitHubTarget> | null,
  ) => Promise<void>;
}) {
  const existingTargets =
    currentTargets && currentTargets.length > 0
      ? dedupeGitHubTargets(currentTargets)
      : currentTarget
        ? [currentTarget]
        : [];
  const existingText = existingTargets.map((t) => t.url).join(" ");
  const existingSig = existingTargets.map(gitHubTargetIdentity).join("|");
  const [urlText, setUrlText] = useState(existingText);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);

  useEffect(() => {
    if (open) {
      setUrlText(existingText);
      setError(null);
    }
  }, [open, existingSig]);

  useEffect(() => {
    if (!open) return;
    const focusAndSelect = () => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      if (Platform.OS === "web") {
        (input as unknown as { select?: () => void }).select?.();
      }
    };
    const first = setTimeout(focusAndSelect, 50);
    const retry = setTimeout(() => {
      const input = inputRef.current;
      if (input && !input.isFocused?.()) {
        focusAndSelect();
      }
    }, 180);
    return () => {
      clearTimeout(first);
      clearTimeout(retry);
    };
  }, [open]);

  const handleSave = useCallback(async () => {
    if (saving) return;
    const trimmed = urlText.trim();
    if (!trimmed) {
      setSaving(true);
      try {
        await onSave(null, null);
        onOpenChange(false);
      } finally {
        setSaving(false);
      }
      return;
    }
    const { targets: parsed, invalid } = parseGitHubUrls(trimmed);
    if (invalid.length > 0 || parsed.length === 0) {
      setError("Enter valid GitHub PR or issue URL(s) (e.g. https://github.com/owner/repo/pull/123).");
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await onSave(parsed[0]!, parsed.length > 1 ? parsed : null);
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  }, [saving, urlText, onSave, onOpenChange]);

  const handleClear = useCallback(async () => {
    setSaving(true);
    try {
      await onSave(null, null);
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
            Paste one or more GitHub pull request or issue URLs (space or comma separated) to override auto-detection for this workspace.
          </Text>
          <TextInput
            ref={inputRef}
            value={urlText}
            onChangeText={(text) => {
              setUrlText(text);
              setError(null);
            }}
            placeholder="https://github.com/owner/repo/pull/123"
            placeholderTextColor={colors.foregroundMuted}
            autoFocus
            selectTextOnFocus
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="done"
            onSubmitEditing={() => {
              void handleSave();
            }}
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
            {existingTargets.length > 0 ? (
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
