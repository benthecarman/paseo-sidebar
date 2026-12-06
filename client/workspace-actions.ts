import type { PluginPaseoApi, WorkspaceRef } from "@getpaseo/plugin/client";
import {
  PR_META_KEY,
  SNOOZE_META_KEY,
  STATE_META_KEY,
  type GitHubTarget,
  type GitHubTriggers,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import type { ClassifiedWorkspace } from "../shared/sections";
import { computeReorderAssignments } from "../shared/sections";

export interface UndoEntry {
  readonly label: string;
  readonly undo: () => Promise<void>;
}

type MetadataPatch = Record<string, unknown>;

async function writeMeta(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  patch: MetadataPatch,
): Promise<void> {
  await paseo.workspaces
    .ref(ref)
    .setMetadata(patch as Parameters<ReturnType<PluginPaseoApi["workspaces"]["ref"]>["setMetadata"]>[0]);
}

export async function clearWorkspaceWoke(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  state: WorkspaceSidebarState,
): Promise<void> {
  if (!state.woke) return;
  await writeMeta(paseo, ref, {
    [STATE_META_KEY]: { ...state, woke: null } satisfies WorkspaceSidebarState,
  });
}

export async function snoozeWorkspaceTime(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  previousSnooze: WorkspaceSnooze | null,
  previousState: WorkspaceSidebarState,
  snoozedUntil: string,
  title: string,
): Promise<UndoEntry> {
  const nextSnooze: WorkspaceSnooze = {
    mode: "time",
    snoozedAt: new Date().toISOString(),
    snoozedUntil,
    github: null,
  };
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: nextSnooze,
    ...(previousState.woke || previousState.hidden
      ? {
          [STATE_META_KEY]: {
            ...previousState,
            woke: null,
            hidden: false,
            hiddenAt: null,
          } satisfies WorkspaceSidebarState,
        }
      : {}),
  });
  return {
    label: `Snoozed "${title}"`,
    undo: async () => {
      await writeMeta(paseo, ref, {
        [SNOOZE_META_KEY]: previousSnooze,
        [STATE_META_KEY]: previousState,
      });
    },
  };
}

export async function snoozeWorkspaceGitHub(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  previousSnooze: WorkspaceSnooze | null,
  previousState: WorkspaceSidebarState,
  options: {
    readonly target: GitHubTarget;
    readonly triggers: GitHubTriggers;
    readonly fallbackUntil: string | null;
    readonly saveTargetOverride?: boolean;
  },
  title: string,
): Promise<UndoEntry> {
  const nowIso = new Date().toISOString();
  const nextSnooze: WorkspaceSnooze = {
    mode: options.fallbackUntil ? "github+time" : "github",
    snoozedAt: nowIso,
    snoozedUntil: options.fallbackUntil,
    github: {
      target: options.target,
      triggers: options.triggers,
      baseline: null,
      status: "pending_baseline",
      checkRequestedAt: null,
      lastError: null,
    },
  };
  const nextState: WorkspaceSidebarState = {
    ...previousState,
    woke: null,
    hidden: false,
    hiddenAt: null,
    githubTarget: options.saveTargetOverride ? options.target : previousState.githubTarget,
  };
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: nextSnooze,
    [STATE_META_KEY]: nextState,
  });
  return {
    label: `Snoozed "${title}" until GitHub activity`,
    undo: async () => {
      await writeMeta(paseo, ref, {
        [SNOOZE_META_KEY]: previousSnooze,
        [STATE_META_KEY]: previousState,
      });
    },
  };
}

export async function wakeWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  previousSnooze: WorkspaceSnooze | null,
  previousState: WorkspaceSidebarState,
  title: string,
): Promise<UndoEntry> {
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: null,
    ...(previousState.woke
      ? { [STATE_META_KEY]: { ...previousState, woke: null } satisfies WorkspaceSidebarState }
      : {}),
  });
  return {
    label: `Woke "${title}"`,
    undo: async () => {
      await writeMeta(paseo, ref, {
        [SNOOZE_META_KEY]: previousSnooze,
        [STATE_META_KEY]: previousState,
      });
    },
  };
}

export async function requestImmediateGitHubCheck(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  snooze: WorkspaceSnooze,
): Promise<void> {
  if (!snooze.github) return;
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: {
      ...snooze,
      github: {
        ...snooze.github,
        checkRequestedAt: new Date().toISOString(),
      },
    } satisfies WorkspaceSnooze,
  });
}

export async function settleWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  wasPinned: boolean,
  previousSnooze: WorkspaceSnooze | null,
  previousState: WorkspaceSidebarState,
  title: string,
): Promise<UndoEntry> {
  if (wasPinned) {
    await paseo.workspaces.ref(ref).setPinned(false);
  }
  const nextState: WorkspaceSidebarState = {
    ...previousState,
    settled: true,
    settledAt: new Date().toISOString(),
    settledReason: "manual",
    hidden: false,
    hiddenAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    woke: null,
  };
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: null,
    [STATE_META_KEY]: nextState,
  });
  return {
    label: `Settled "${title}"`,
    undo: async () => {
      if (wasPinned) {
        await paseo.workspaces.ref(ref).setPinned(true);
      }
      await writeMeta(paseo, ref, {
        [SNOOZE_META_KEY]: previousSnooze,
        [STATE_META_KEY]: previousState,
      });
    },
  };
}

export async function unsettleWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  previousState: WorkspaceSidebarState,
  title: string,
): Promise<UndoEntry> {
  const nextState: WorkspaceSidebarState = {
    ...previousState,
    settled: false,
    settledAt: null,
    settledReason: null,
    unsettledAt: new Date().toISOString(),
    activeOrderKey: null,
  };
  await writeMeta(paseo, ref, {
    [STATE_META_KEY]: nextState,
  });
  return {
    label: `Un-settled "${title}"`,
    undo: async () => {
      await writeMeta(paseo, ref, { [STATE_META_KEY]: previousState });
    },
  };
}

export async function hideWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  wasPinned: boolean,
  previousSnooze: WorkspaceSnooze | null,
  previousState: WorkspaceSidebarState,
  title: string,
): Promise<UndoEntry> {
  if (wasPinned) {
    await paseo.workspaces.ref(ref).setPinned(false);
  }
  const nextState: WorkspaceSidebarState = {
    ...previousState,
    hidden: true,
    hiddenAt: new Date().toISOString(),
    settled: false,
    settledAt: null,
    settledReason: null,
    pinOrderKey: null,
    activeOrderKey: null,
    woke: null,
  };
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: null,
    [STATE_META_KEY]: nextState,
  });
  return {
    label: `Hidden "${title}"`,
    undo: async () => {
      if (wasPinned) {
        await paseo.workspaces.ref(ref).setPinned(true);
      }
      await writeMeta(paseo, ref, {
        [SNOOZE_META_KEY]: previousSnooze,
        [STATE_META_KEY]: previousState,
      });
    },
  };
}

export async function unhideWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  previousState: WorkspaceSidebarState,
  title: string,
): Promise<UndoEntry> {
  const nextState: WorkspaceSidebarState = {
    ...previousState,
    hidden: false,
    hiddenAt: null,
    unsettledAt: new Date().toISOString(),
    activeOrderKey: null,
  };
  await writeMeta(paseo, ref, {
    [STATE_META_KEY]: nextState,
  });
  return {
    label: `Unhid "${title}"`,
    undo: async () => {
      await writeMeta(paseo, ref, { [STATE_META_KEY]: previousState });
    },
  };
}

export async function togglePinWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  currentlyPinned: boolean,
  previousState: WorkspaceSidebarState,
  title: string,
): Promise<UndoEntry> {
  const nextPinned = !currentlyPinned;
  await paseo.workspaces.ref(ref).setPinned(nextPinned);
  if ((previousState.settled || previousState.hidden) && nextPinned) {
    await writeMeta(paseo, ref, {
      [STATE_META_KEY]: {
        ...previousState,
        settled: false,
        settledAt: null,
        settledReason: null,
        hidden: false,
        hiddenAt: null,
        unsettledAt: new Date().toISOString(),
      } satisfies WorkspaceSidebarState,
    });
  }
  return {
    label: nextPinned ? `Pinned "${title}"` : `Unpinned "${title}"`,
    undo: async () => {
      await paseo.workspaces.ref(ref).setPinned(currentlyPinned);
      await writeMeta(paseo, ref, { [STATE_META_KEY]: previousState });
    },
  };
}

export async function requestRegenerateTitle(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  state: WorkspaceSidebarState,
): Promise<void> {
  await writeMeta(paseo, ref, {
    [STATE_META_KEY]: {
      ...state,
      regenerateTitleRequestedAt: new Date().toISOString(),
      regenerateTitleError: null,
    } satisfies WorkspaceSidebarState,
  });
}

export async function toggleAutoSettleWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  state: WorkspaceSidebarState,
): Promise<void> {
  await writeMeta(paseo, ref, {
    [STATE_META_KEY]: {
      ...state,
      autoSettleDisabled: !state.autoSettleDisabled,
    } satisfies WorkspaceSidebarState,
  });
}

export async function setManualGitHubTarget(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  state: WorkspaceSidebarState,
  target: GitHubTarget | null,
): Promise<void> {
  const patch: MetadataPatch = {
    [STATE_META_KEY]: {
      ...state,
      githubTarget: target,
    } satisfies WorkspaceSidebarState,
  };
  if (target && target.kind === "pr") {
    patch[PR_META_KEY] = {
      number: target.number,
      url: target.url,
      state: "OPEN",
      isDraft: false,
      isMerged: false,
      checksState: null,
      reviewDecision: null,
      repoOwner: target.owner,
      repoName: target.repo,
      isManualOverride: true,
    };
  } else if (!target) {
    patch[PR_META_KEY] = null;
  }
  await writeMeta(paseo, ref, patch);
}

export async function moveWorkspaceInSection(
  paseo: PluginPaseoApi,
  sectionItems: ReadonlyArray<ClassifiedWorkspace>,
  section: "pinned" | "active",
  fromIndex: number,
  direction: -1 | 1,
): Promise<void> {
  const toIndex = fromIndex + direction;
  const assignments = computeReorderAssignments(
    sectionItems.map((item) => ({
      key: item.snapshot.ref.key,
      currentOrderKey:
        section === "pinned" ? item.state.pinOrderKey : item.state.activeOrderKey,
    })),
    fromIndex,
    toIndex,
  );
  if (assignments.length === 0) return;

  const byKey = new Map(sectionItems.map((item) => [item.snapshot.ref.key, item]));
  await Promise.all(
    assignments.map(async ({ key, orderKey }) => {
      const entry = byKey.get(key);
      if (!entry) return;
      const nextState: WorkspaceSidebarState =
        section === "pinned"
          ? { ...entry.state, pinOrderKey: orderKey }
          : { ...entry.state, activeOrderKey: orderKey };
      await writeMeta(paseo, entry.snapshot.ref, { [STATE_META_KEY]: nextState });
    }),
  );
}
