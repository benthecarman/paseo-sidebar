import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatGitHubTargetShort, parseGitHubUrl } from "../shared/github-url";
import {
  formatTriggersSummary,
  type GitHubTarget,
  type GitHubTriggers,
} from "../shared/metadata";
import {
  localSnoozeDate,
  localSnoozeTime,
  resolveCustomSnooze,
  resolveFallbackTimerPresets,
  resolveSnoozePresets,
  type FallbackTimerPresetId,
} from "../shared/snooze";

type ModalMode = "menu" | "github-custom" | "time-custom";

export function SnoozeModal({
  open,
  onOpenChange,
  workspaceTitle,
  detectedTarget,
  defaultTriggers,
  theme,
  onSnoozeTime,
  onSnoozeGitHub,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly workspaceTitle: string;
  readonly detectedTarget: GitHubTarget | null;
  readonly defaultTriggers: GitHubTriggers;
  readonly theme: PluginTheme;
  readonly onSnoozeTime: (snoozedUntil: string) => Promise<void>;
  readonly onSnoozeGitHub: (input: {
    readonly target: GitHubTarget;
    readonly triggers: GitHubTriggers;
    readonly fallbackUntil: string | null;
    readonly saveTargetOverride: boolean;
  }) => Promise<void>;
}) {
  const [mode, setMode] = useState<ModalMode>("menu");
  const [urlInput, setUrlInput] = useState("");
  const [triggers, setTriggers] = useState<GitHubTriggers>(defaultTriggers);
  const [fallbackId, setFallbackId] = useState<FallbackTimerPresetId>("none");
  const [customTimeMode, setCustomTimeMode] = useState<"duration" | "date">("duration");
  const [durationAmount, setDurationAmount] = useState("2");
  const [durationUnit, setDurationUnit] = useState<"minutes" | "hours" | "days">("hours");
  const [dateStr, setDateStr] = useState("");
  const [timeStr, setTimeStr] = useState("09:00");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!open) return;
    const now = new Date();
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60_000);
    setMode("menu");
    setUrlInput(detectedTarget?.url ?? "");
    setTriggers(defaultTriggers);
    setFallbackId("none");
    setCustomTimeMode("duration");
    setDurationAmount("2");
    setDurationUnit("hours");
    setDateStr(localSnoozeDate(tomorrow));
    setTimeStr(localSnoozeTime(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0)));
    setError(null);
  }, [open, detectedTarget?.url, defaultTriggers]);

  const timePresets = useMemo(() => (open ? resolveSnoozePresets(new Date()) : []), [open]);
  const fallbackPresets = useMemo(
    () => (open ? resolveFallbackTimerPresets(new Date()) : []),
    [open],
  );

  const handleOneClickGitHub = useCallback(async () => {
    if (!detectedTarget) {
      setMode("github-custom");
      return;
    }
    setPending(true);
    try {
      await onSnoozeGitHub({
        target: detectedTarget,
        triggers: defaultTriggers,
        fallbackUntil: null,
        saveTargetOverride: false,
      });
      onOpenChange(false);
    } finally {
      setPending(false);
    }
  }, [detectedTarget, defaultTriggers, onSnoozeGitHub, onOpenChange]);

  const handleConfirmGitHubCustom = useCallback(async () => {
    const trimmed = urlInput.trim();
    const target = trimmed ? parseGitHubUrl(trimmed) : detectedTarget;
    if (!target) {
      setError("Paste a valid GitHub PR or issue URL (e.g. https://github.com/owner/repo/pull/123).");
      return;
    }
    if (
      !triggers.comments &&
      !triggers.reviews &&
      !triggers.commits &&
      !triggers.checks &&
      !triggers.prState
    ) {
      setError("Select at least one GitHub activity trigger.");
      return;
    }
    const fallbackPreset = fallbackPresets.find((p) => p.id === fallbackId);
    const saveOverride = Boolean(trimmed && (!detectedTarget || target.url !== detectedTarget.url));
    setError(null);
    setPending(true);
    try {
      await onSnoozeGitHub({
        target,
        triggers,
        fallbackUntil: fallbackPreset?.snoozedUntil ?? null,
        saveTargetOverride: saveOverride,
      });
      onOpenChange(false);
    } finally {
      setPending(false);
    }
  }, [
    urlInput,
    detectedTarget,
    triggers,
    fallbackPresets,
    fallbackId,
    onSnoozeGitHub,
    onOpenChange,
  ]);

  const handleConfirmCustomTime = useCallback(async () => {
    const resolved = resolveCustomSnooze(
      customTimeMode === "duration"
        ? { mode: "duration", amount: durationAmount, unit: durationUnit }
        : { mode: "date", date: dateStr, time: timeStr },
      new Date(),
    );
    if (!resolved) {
      setError("Enter a valid future time or positive duration.");
      return;
    }
    setError(null);
    setPending(true);
    try {
      await onSnoozeTime(resolved);
      onOpenChange(false);
    } finally {
      setPending(false);
    }
  }, [customTimeMode, durationAmount, durationUnit, dateStr, timeStr, onSnoozeTime, onOpenChange]);

  const { colors } = theme;
  const triggerSubtitle = detectedTarget
    ? `${formatGitHubTargetShort(detectedTarget)} · ${formatTriggersSummary(defaultTriggers)}`
    : "Paste a PR or issue URL to watch";

  return (
    <Modal title={`Snooze — ${workspaceTitle}`} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        {mode === "menu" ? (
          <View style={{ gap: 6 }}>
            {/* Primary one-click GitHub snooze */}
            <Pressable
              accessibilityRole="button"
              disabled={pending}
              onPress={handleOneClickGitHub}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                paddingHorizontal: 12,
                paddingVertical: 10,
                borderRadius: 8,
                backgroundColor: colors.surface2,
                borderWidth: 1,
                borderColor: colors.accent,
              }}
            >
              <Icon name="GitPullRequest" size={16} color={colors.accent} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  Until GitHub activity
                </Text>
                <Text
                  numberOfLines={1}
                  style={{ color: colors.foregroundMuted, fontSize: 11, marginTop: 1 }}
                >
                  {triggerSubtitle}
                </Text>
              </View>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              disabled={pending}
              onPress={() => setMode("github-custom")}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderRadius: 6,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Icon name="SlidersHorizontal" size={14} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foreground, fontSize: 13 }}>
                  Until GitHub activity (custom)…
                </Text>
              </View>
              <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
            </Pressable>

            <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 4 }} />

            {/* Time presets */}
            {timePresets.map((preset) => (
              <Pressable
                key={preset.id}
                accessibilityRole="button"
                disabled={pending}
                onPress={async () => {
                  setPending(true);
                  try {
                    await onSnoozeTime(preset.snoozedUntil);
                    onOpenChange(false);
                  } finally {
                    setPending(false);
                  }
                }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 6,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: 13 }}>{preset.label}</Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                  {preset.whenLabel}
                </Text>
              </Pressable>
            ))}

            <Pressable
              accessibilityRole="button"
              disabled={pending}
              onPress={() => setMode("time-custom")}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderRadius: 6,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: 13 }}>Custom time…</Text>
              <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
            </Pressable>
          </View>
        ) : null}

        {mode === "github-custom" ? (
          <View style={{ gap: 12 }}>
            <View style={{ gap: 4 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                GITHUB PR OR ISSUE URL
              </Text>
              <TextInput
                value={urlInput}
                onChangeText={(text) => {
                  setUrlInput(text);
                  setError(null);
                }}
                placeholder="https://github.com/owner/repo/pull/123"
                placeholderTextColor={colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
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
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                WAKE ON
              </Text>
              <TriggerToggleRow
                label="New comments & review comments (from others)"
                checked={triggers.comments}
                theme={theme}
                onToggle={() => setTriggers((t) => ({ ...t, comments: !t.comments }))}
              />
              <TriggerToggleRow
                label="New PR reviews (approved / changes requested)"
                checked={triggers.reviews}
                theme={theme}
                onToggle={() => setTriggers((t) => ({ ...t, reviews: !t.reviews }))}
              />
              <TriggerToggleRow
                label="New commits pushed to branch (by others)"
                checked={triggers.commits}
                theme={theme}
                onToggle={() => setTriggers((t) => ({ ...t, commits: !t.commits }))}
              />
              <TriggerToggleRow
                label="CI / check status changes (fail or all pass)"
                checked={triggers.checks}
                theme={theme}
                onToggle={() => setTriggers((t) => ({ ...t, checks: !t.checks }))}
              />
              <TriggerToggleRow
                label="PR merged or closed"
                checked={triggers.prState}
                theme={theme}
                onToggle={() => setTriggers((t) => ({ ...t, prState: !t.prState }))}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                FALLBACK TIMER (OPTIONAL)
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {fallbackPresets.map((preset) => {
                  const selected = fallbackId === preset.id;
                  return (
                    <Pressable
                      key={preset.id}
                      accessibilityRole="button"
                      onPress={() => setFallbackId(preset.id)}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 6,
                        backgroundColor: selected ? colors.accent : colors.surface1,
                        borderWidth: 1,
                        borderColor: selected ? colors.accent : colors.border,
                      }}
                    >
                      <Text
                        style={{
                          color: selected ? colors.accentForeground : colors.foreground,
                          fontSize: 12,
                        }}
                      >
                        {preset.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {error ? (
              <Text style={{ color: colors.statusDanger, fontSize: 12 }}>{error}</Text>
            ) : null}

            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setError(null);
                  setMode("menu");
                }}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>Back</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={pending}
                onPress={handleConfirmGitHubCustom}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  borderRadius: 6,
                  backgroundColor: colors.accent,
                }}
              >
                <Text style={{ color: colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
                  {pending ? "Snoozing…" : "Snooze until activity"}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {mode === "time-custom" ? (
          <View style={{ gap: 12 }}>
            <View style={{ flexDirection: "row", gap: 6 }}>
              {(["duration", "date"] as const).map((tab) => {
                const active = customTimeMode === tab;
                return (
                  <Pressable
                    key={tab}
                    accessibilityRole="button"
                    onPress={() => {
                      setCustomTimeMode(tab);
                      setError(null);
                    }}
                    style={{
                      flex: 1,
                      alignItems: "center",
                      paddingVertical: 7,
                      borderRadius: 6,
                      backgroundColor: active ? colors.surface2 : colors.surface1,
                      borderWidth: 1,
                      borderColor: active ? colors.accent : colors.border,
                    }}
                  >
                    <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
                      {tab === "duration" ? "In duration" : "Date & time"}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {customTimeMode === "duration" ? (
              <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                <TextInput
                  value={durationAmount}
                  onChangeText={setDurationAmount}
                  keyboardType="numeric"
                  style={{
                    width: 72,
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
                {(["minutes", "hours", "days"] as const).map((unit) => {
                  const selected = durationUnit === unit;
                  return (
                    <Pressable
                      key={unit}
                      accessibilityRole="button"
                      onPress={() => setDurationUnit(unit)}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 8,
                        borderRadius: 6,
                        backgroundColor: selected ? colors.accent : colors.surface1,
                        borderWidth: 1,
                        borderColor: selected ? colors.accent : colors.border,
                      }}
                    >
                      <Text
                        style={{
                          color: selected ? colors.accentForeground : colors.foreground,
                          fontSize: 12,
                        }}
                      >
                        {unit}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : (
              <View style={{ flexDirection: "row", gap: 8 }}>
                <TextInput
                  value={dateStr}
                  onChangeText={setDateStr}
                  placeholder="YYYY-MM-DD"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    flex: 1,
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
                <TextInput
                  value={timeStr}
                  onChangeText={setTimeStr}
                  placeholder="HH:MM"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    width: 90,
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
              </View>
            )}

            {error ? (
              <Text style={{ color: colors.statusDanger, fontSize: 12 }}>{error}</Text>
            ) : null}

            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setError(null);
                  setMode("menu");
                }}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>Back</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={pending}
                onPress={handleConfirmCustomTime}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  borderRadius: 6,
                  backgroundColor: colors.accent,
                }}
              >
                <Text style={{ color: colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
                  {pending ? "Snoozing…" : "Snooze"}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

function TriggerToggleRow({
  label,
  checked,
  theme,
  onToggle,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly theme: PluginTheme;
  readonly onToggle: () => void;
}) {
  const { colors } = theme;
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      onPress={onToggle}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingVertical: 4,
      }}
    >
      <View
        style={{
          width: 16,
          height: 16,
          borderRadius: 4,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: checked ? colors.accent : "transparent",
          borderWidth: 1,
          borderColor: checked ? colors.accent : colors.border,
        }}
      >
        {checked ? <Icon name="Check" size={11} color={colors.accentForeground} /> : null}
      </View>
      <Text style={{ color: colors.foreground, fontSize: 12, flex: 1 }}>{label}</Text>
    </Pressable>
  );
}
