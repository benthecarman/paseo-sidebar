import {
  useRpc,
  useSettings,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { checkGitHubAuthRpc } from "../shared/rpc";
import { sidebarHostSettings } from "../shared/settings";

type ReadyHostSettings = Extract<SettingsState<typeof sidebarHostSettings.schema>, { status: "ready" }>;

const POLL_INTERVAL_OPTIONS = [
  { label: "30 seconds", value: "30" },
  { label: "1 minute", value: "60" },
  { label: "2 minutes", value: "120" },
  { label: "5 minutes", value: "300" },
] as const;

const INACTIVITY_DAYS_OPTIONS = [
  { label: "Disabled", value: "0" },
  { label: "1 day", value: "1" },
  { label: "3 days", value: "3" },
  { label: "7 days", value: "7" },
  { label: "14 days", value: "14" },
] as const;

export function InboxSidebarSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(sidebarHostSettings);
  const textStyle = useMemo(() => ({ color: theme.colors.foreground }), [theme]);

  if (settings.status === "loading") {
    return <Text style={textStyle}>Loading Better Sidebar settings…</Text>;
  }
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Better Sidebar">
        <Text style={textStyle}>{settings.error}</Text>
        <SettingsAction label="Settings" actionLabel="Reload" onPress={settings.reload} />
        {settings.status === "invalid" ? (
          <SettingsAction label="Reset to defaults" actionLabel="Reset" onPress={settings.reset} />
        ) : null}
      </SettingsSection>
    );
  }
  return <ReadySettingsForm settings={settings} theme={theme} />;
}

function ReadySettingsForm({
  settings,
  theme,
}: {
  readonly settings: ReadyHostSettings;
  readonly theme: PluginSurfaceProps["theme"];
}) {
  const checkAuth = useRpc(checkGitHubAuthRpc);
  const authMutation = useMutation({
    mutationFn: () => checkAuth({ host: "github.com" }),
  });

  const [tokenDraft, setTokenDraft] = useState(settings.values.githubToken);
  const [actorsDraft, setActorsDraft] = useState(() => settings.values.ignoredActors.join(", "));

  const savePatch = useCallback(
    (patch: Partial<ReadyHostSettings["values"]>) => {
      void settings.save({ ...settings.values, ...patch }, settings.revision);
    },
    [settings],
  );

  const saveToken = useCallback(() => {
    savePatch({ githubToken: tokenDraft.trim() });
  }, [savePatch, tokenDraft]);

  const saveIgnoredActors = useCallback(() => {
    const parsed = actorsDraft
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    savePatch({ ignoredActors: parsed });
  }, [savePatch, actorsDraft]);

  const { colors } = theme;
  const values = settings.values;

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection title="GitHub connection">
        <SettingsCard>
          <SettingsAction
            label="GitHub auth status"
            hint={
              authMutation.data
                ? authMutation.data.ok
                  ? `Connected as @${authMutation.data.login} via ${authMutation.data.source.toUpperCase()}${
                      authMutation.data.rateLimitRemaining !== null
                        ? ` (${authMutation.data.rateLimitRemaining} GraphQL points left)`
                        : ""
                    }`
                  : (authMutation.data.error ?? "Not connected")
                : "Uses `gh auth token` by default unless a PAT override is saved below."
            }
            actionLabel={authMutation.isPending ? "Checking…" : "Test connection"}
            disabled={authMutation.isPending}
            onPress={() => authMutation.mutate()}
          />
          <SettingsInput
            label="GitHub PAT override (optional)"
            hint="Leave empty to use `gh` CLI authentication on this host."
            initialValue={tokenDraft}
            onChangeText={setTokenDraft}
            placeholder="ghp_..."
            secureTextEntry
            disabled={settings.saving}
          />
          <SettingsAction
            label="Save token override"
            actionLabel="Save"
            disabled={settings.saving}
            onPress={saveToken}
          />
          <SettingsSelect
            label="GitHub snooze poll interval"
            hint="Only active while at least one workspace is snoozed until GitHub activity."
            value={String(values.pollIntervalSeconds)}
            options={POLL_INTERVAL_OPTIONS}
            disabled={settings.saving}
            onValueChange={(next) => savePatch({ pollIntervalSeconds: Number(next) })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Default GitHub snooze triggers">
        <SettingsCard>
          <SettingsSwitch
            label="PR comments & review comments"
            hint="Wake when someone else posts a comment or inline review comment."
            value={values.defaultTriggers.comments}
            disabled={settings.saving}
            onValueChange={(comments) =>
              savePatch({ defaultTriggers: { ...values.defaultTriggers, comments } })
            }
          />
          <SettingsSwitch
            label="PR reviews"
            hint="Wake on approvals, changes requested, or review submissions."
            value={values.defaultTriggers.reviews}
            disabled={settings.saving}
            onValueChange={(reviews) =>
              savePatch({ defaultTriggers: { ...values.defaultTriggers, reviews } })
            }
          />
          <SettingsSwitch
            label="New commits pushed to branch"
            hint="Wake when someone else pushes commits to the PR branch."
            value={values.defaultTriggers.commits}
            disabled={settings.saving}
            onValueChange={(commits) =>
              savePatch({ defaultTriggers: { ...values.defaultTriggers, commits } })
            }
          />
          <SettingsSwitch
            label="CI / check status changes"
            hint="Wake when checks fail or all checks pass."
            value={values.defaultTriggers.checks}
            disabled={settings.saving}
            onValueChange={(checks) =>
              savePatch({ defaultTriggers: { ...values.defaultTriggers, checks } })
            }
          />
          <SettingsSwitch
            label="PR merged or closed"
            hint="Wake on PR state change when auto-settle does not settle it."
            value={values.defaultTriggers.prState}
            disabled={settings.saving}
            onValueChange={(prState) =>
              savePatch({ defaultTriggers: { ...values.defaultTriggers, prState } })
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Bot filtering">
        <SettingsCard>
          <SettingsSwitch
            label="Ignore configured bot logins"
            hint="Skip comments, reviews, and commits from logins listed below."
            value={values.ignoreBots}
            disabled={settings.saving}
            onValueChange={(ignoreBots) => savePatch({ ignoreBots })}
          />
          <SettingsSwitch
            label="Ignore all GitHub [bot] accounts"
            hint="Mute every automated GitHub App / [bot] account (including review bots)."
            value={values.ignoreAllBots}
            disabled={settings.saving}
            onValueChange={(ignoreAllBots) => savePatch({ ignoreAllBots })}
          />
          <SettingsInput
            label="Ignored logins (comma-separated)"
            hint="Case-insensitive GitHub usernames, e.g. dependabot[bot], renovate[bot]"
            initialValue={actorsDraft}
            onChangeText={setActorsDraft}
            disabled={settings.saving}
          />
          <SettingsAction
            label="Save ignored logins"
            actionLabel="Save"
            disabled={settings.saving}
            onPress={saveIgnoredActors}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Auto-settle & snooze behavior">
        <SettingsCard>
          <SettingsSwitch
            label="Auto-settle when PR merges"
            value={values.settleOnPrMerged}
            disabled={settings.saving}
            onValueChange={(settleOnPrMerged) => savePatch({ settleOnPrMerged })}
          />
          <SettingsSwitch
            label="Auto-settle when PR closes"
            hint="Protected against closed fork PRs masking an open upstream PR."
            value={values.settleOnPrClosed}
            disabled={settings.saving}
            onValueChange={(settleOnPrClosed) => savePatch({ settleOnPrClosed })}
          />
          <SettingsSelect
            label="Auto-settle inactive workspaces"
            value={String(values.inactivitySettleDays)}
            options={INACTIVITY_DAYS_OPTIONS}
            disabled={settings.saving}
            onValueChange={(next) => savePatch({ inactivitySettleDays: Number(next) })}
          />
          <SettingsSwitch
            label="Wake snoozed workspace on agent input/failure"
            hint="Off by default so GitHub snoozes stay parked until GitHub activity."
            value={values.wakeOnAgentAttention}
            disabled={settings.saving}
            onValueChange={(wakeOnAgentAttention) => savePatch({ wakeOnAgentAttention })}
          />
        </SettingsCard>
      </SettingsSection>

      {settings.saveError ? (
        <SettingsRow label="Save error">
          <Text style={{ color: colors.statusDanger, fontSize: 12 }}>{settings.saveError}</Text>
        </SettingsRow>
      ) : null}
    </View>
  );
}
