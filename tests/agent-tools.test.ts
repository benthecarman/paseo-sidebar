import { describe, expect, it, vi } from "vitest";
import type {
  AgentToolContext,
  AgentToolDefinition,
  PluginHookAgent,
  PluginServerContext,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import contributeServer from "../index.server";
import {
  BABYSIT_META_KEY,
  DEFAULT_SIDEBAR_STATE,
  PR_META_KEY,
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  SNOOZE_META_KEY,
  STATE_META_KEY,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import { ensureMonitorRpc } from "../shared/rpc";
import { DEFAULT_HOST_SETTINGS, type SidebarHostValues } from "../shared/settings";
import { createSidebarAgentTools, SIDEBAR_AGENT_TOOL_NAMES } from "../server/agent-tools";
import { GitHubAuthStore } from "../server/github-auth";
import type { PaseoApi, PaseoWorkspace } from "../server/monitor-types";
import { WorkspaceMonitor } from "../server/workspace-monitor";

const BASE_NOW_MS = Math.floor(Date.now() / 60_000) * 60_000;
const BASE_NOW_ISO = new Date(BASE_NOW_MS).toISOString();
const isoOffset = (min: number) => new Date(BASE_NOW_MS + min * 60_000).toISOString();

const makeWorkspace = (overrides: Partial<PaseoWorkspace> = {}): PaseoWorkspace =>
  ({
    id: "ws-1",
    projectId: "proj-1",
    projectDisplayName: "demo",
    projectRootPath: "/tmp/demo",
    projectKind: "git",
    workspaceKind: "worktree",
    name: "feat/tools",
    title: "Add agent tools",
    branch: "feat/tools",
    baseBranch: "main",
    pinnedAt: null,
    metadata: {},
    background: false,
    archivingAt: null,
    status: "running",
    lastUserMessageAt: isoOffset(-30),
    ...overrides,
  }) as PaseoWorkspace;

const makeAgent = (overrides: Partial<PluginHookAgent> = {}): PluginHookAgent => ({
  id: "agent-1",
  workspaceId: "ws-1",
  parentAgentId: null,
  provider: "claude",
  cwd: "/tmp/demo",
  title: "Main agent",
  background: false,
  metadata: {},
  ...overrides,
});

const makeTimeSnooze = (snoozedAtMin = -15, untilMin = 120): WorkspaceSnooze => ({
  mode: "time",
  snoozedAt: isoOffset(snoozedAtMin),
  snoozedUntil: isoOffset(untilMin),
  github: null,
});

function createHarness(options?: {
  workspaces?: PaseoWorkspace[];
  settings?: Partial<SidebarHostValues>;
  failSetPinned?: boolean;
  failSetMetadata?: boolean;
}) {
  const workspacesById = new Map<string, PaseoWorkspace>(
    (options?.workspaces ?? [makeWorkspace()]).map((ws) => [ws.id, { ...ws, metadata: { ...(ws.metadata ?? {}) } }]),
  );
  let listener: ((u: { kind: "upsert"; workspace: PaseoWorkspace } | { kind: "remove"; id: string }) => void) | null = null;
  const setMetadataCalls: Array<{ workspaceId: string; patch: Record<string, unknown> }> = [];

  const emitUpsert = (ws: PaseoWorkspace) => {
    const snap = { ...ws, metadata: { ...(ws.metadata ?? {}) } };
    workspacesById.set(snap.id, snap);
    listener?.({ kind: "upsert", workspace: snap });
  };

  const paseo = {
    workspaces: {
      subscribe: (fn: typeof listener) => {
        listener = fn;
        return () => {
          listener = null;
        };
      },
      list: async () => ({ entries: [...workspacesById.values()], subscription: { release: async () => {} } }),
      ref: (id: string) => ({
        refresh: async () => {
          const ws = workspacesById.get(id);
          return ws ? { ...ws, metadata: { ...(ws.metadata ?? {}) } } : null;
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          if (options?.failSetMetadata) throw new Error("metadata RPC failed");
          setMetadataCalls.push({ workspaceId: id, patch });
          const cur = workspacesById.get(id);
          if (!cur) return;
          const nextMeta: Record<string, unknown> = { ...(cur.metadata ?? {}) };
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete nextMeta[k];
            else nextMeta[k] = v;
          }
          emitUpsert({ ...cur, metadata: nextMeta as PaseoWorkspace["metadata"] });
        },
        setPinned: async (pinned: boolean) => {
          if (options?.failSetPinned) throw new Error("pin RPC failed");
          const cur = workspacesById.get(id);
          if (!cur) return { pinnedAt: null };
          const pinnedAt = pinned ? BASE_NOW_ISO : null;
          emitUpsert({ ...cur, pinnedAt });
          return { pinnedAt };
        },
      }),
    },
    projects: { subscribe: () => () => {}, list: async () => ({ projects: [] }) },
    agents: { list: async () => ({ entries: [] }) },
  } as unknown as PaseoApi;

  const settings: SidebarHostValues = { ...DEFAULT_HOST_SETTINGS, ...(options?.settings ?? {}) };
  const authStore = new GitHubAuthStore();
  authStore.updateSettings(settings);
  const monitor = new WorkspaceMonitor(paseo, authStore, { now: () => BASE_NOW_MS });
  monitor.updateSettings(settings);

  const tools = createSidebarAgentTools({
    ensureMonitor: () => monitor,
    waitForSettingsReady: async () => {},
    getSettings: () => settings,
    now: () => new Date(BASE_NOW_MS),
  });

  const callTool = async (name: string, input: unknown, agent?: Partial<PluginHookAgent>) => {
    const tool = tools.find((t) => t.name === name)!;
    const ctx: AgentToolContext = {
      agent: makeAgent(agent),
      paseo,
      notifications: { send: vi.fn() },
      signal: new AbortController().signal,
    };
    return tool.execute(tool.input.parse(input), ctx);
  };

  return { paseo, monitor, tools, workspacesById, setMetadataCalls, emitUpsert, callTool };
}

describe("Sidebar agent tools", () => {
  it("exposes concise descriptions (<=2 sentences, no brand name) with explicit user-instruction guardrails", () => {
    const { tools } = createHarness();
    expect(tools.map((t) => t.name)).toEqual([...SIDEBAR_AGENT_TOOL_NAMES]);
    for (const tool of tools) {
      expect(tool.description).not.toMatch(/better sidebar/i);
      const sentences = tool.description.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean);
      expect(sentences.length).toBeLessThanOrEqual(2);
      if (tool.name !== "sidebar_get_state") {
        expect(tool.description).toMatch(/Only call when explicitly instructed by the user/i);
        expect(tool.description).toMatch(/never on your own/i);
      }
    }
  });

  it("runs the monitor on server.paseo, not the RPC handler's caller-scoped client", async () => {
    const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
    const hooks = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const service = createHarness();
    const caller = createHarness();
    const serviceList = vi.spyOn(service.paseo.workspaces, "list");
    const callerList = vi.spyOn(caller.paseo.workspaces, "list");
    const cleanup = await contributeServer({
      paseo: service.paseo,
      registerSettings: () => ({ read: async () => ({ status: "ready", values: DEFAULT_HOST_SETTINGS }), subscribe: () => () => {} }),
      handle: (contract: { name: string }, handler: (input: unknown, context: unknown) => Promise<unknown>) => {
        handlers.set(contract.name, handler);
      },
      addHook: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => {
        hooks.set(name, handler);
        return () => {};
      },
      notifications: { send: vi.fn() },
    } as unknown as PluginServerContext);

    await handlers.get(ensureMonitorRpc.name)!({}, { paseo: caller.paseo });
    await vi.waitFor(() => expect(serviceList).toHaveBeenCalledOnce());
    expect(callerList).not.toHaveBeenCalled();

    const opened = (await hooks.get("agent.open.before")!(
      { request: { tools: [] } },
      { paseo: service.paseo },
    )) as PluginSessionOpenRequest;
    const configure = opened.tools.find((t) => t.name === "sidebar_configure")!;
    const result = await configure.execute(configure.input.parse({ autoSettle: false }), {
      agent: makeAgent(),
      paseo: service.paseo,
      notifications: { send: vi.fn() },
      signal: new AbortController().signal,
    });
    expect(result.isError).toBeFalsy();
    expect(service.setMetadataCalls).toHaveLength(1);
    expect(caller.setMetadataCalls).toHaveLength(0);
    await cleanup();
  });

  it("reports the underlying error when a write fails", async () => {
    const { callTool } = createHarness({
      workspaces: [makeWorkspace(), makeWorkspace({ id: "ws-2", status: "done" })],
      failSetMetadata: true,
    });
    const calls: Array<[string, unknown]> = [
      ["sidebar_snooze", { durationMinutes: 5 }],
      ["sidebar_snooze", { githubUrls: ["https://github.com/o/r/pull/1"] }],
      ["sidebar_configure", { autoSettle: false }],
      ["sidebar_shelf", { action: "hide" }],
      ["sidebar_shelf", { action: "move_to_action", workspaceId: "ws-2" }],
      ["sidebar_settle", { workspaceId: "ws-2" }],
    ];
    for (const [name, input] of calls) {
      const result = await callTool(name, input);
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/^Failed to .*: metadata RPC failed$/);
    }
  });

  it("attaches tools via agent.open.before, gating background/history/disabledTools and deduping", async () => {
    const hooks = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const { paseo, tools } = createHarness();
    const server = {
      paseo,
      registerSettings: () => ({ read: async () => ({ status: "ready", values: DEFAULT_HOST_SETTINGS }), subscribe: () => () => {} }),
      handle: vi.fn(),
      addHook: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => {
        hooks.set(name, handler);
        return () => {};
      },
      notifications: { send: vi.fn() },
    } as unknown as PluginServerContext;

    const cleanup = contributeServer(server);
    const openHook = hooks.get("agent.open.before")!;
    const baseReq: PluginSessionOpenRequest = {
      agentId: "agent-1",
      workspaceId: "ws-1",
      provider: "claude",
      cwd: "/tmp/demo",
      reason: "create",
      purpose: "interactive",
      title: "Test",
      background: false,
      labels: {},
      metadata: {},
      capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
      tools: [],
      env: {},
      mcpServers: {},
    };

    const full = (await openHook({ request: baseReq }, { paseo })) as PluginSessionOpenRequest;
    expect(full.tools.map((t) => t.name)).toEqual([...SIDEBAR_AGENT_TOOL_NAMES]);

    const filtered = (await openHook(
      {
        request: {
          ...baseReq,
          tools: [tools[0]!],
          capabilities: { ...baseReq.capabilities, disabledTools: ["sidebar_settle"] },
        },
      },
      { paseo },
    )) as PluginSessionOpenRequest;
    expect(filtered.tools.map((t) => t.name)).toEqual([
      "sidebar_get_state",
      "sidebar_snooze",
      "sidebar_shelf",
      "sidebar_configure",
    ]);

    expect(await openHook({ request: { ...baseReq, background: true } }, { paseo })).toBeUndefined();
    expect(await openHook({ request: { ...baseReq, purpose: "history" } }, { paseo })).toBeUndefined();
    expect(await openHook({ request: { ...baseReq, capabilities: { ...baseReq.capabilities, tools: false } } }, { paseo })).toBeUndefined();
    await cleanup();
  });

  it("reports sidebar state via sidebar_get_state with structured fields and no raw baselines", async () => {
    const ws = makeWorkspace({
      status: "done",
      pinnedAt: isoOffset(-120),
      metadata: {
        [STATE_META_KEY]: {
          ...DEFAULT_SIDEBAR_STATE,
          autoSettleDisabled: true,
          babysit: true,
          woke: { at: isoOffset(-15), reason: "github_comment", summary: "@alice commented", actor: "alice", url: "https://github.com/org/repo/pull/42" },
          githubTarget: { kind: "pr", host: "github.com", owner: "org", repo: "repo", number: 42, url: "https://github.com/org/repo/pull/42" },
        } satisfies WorkspaceSidebarState,
      },
    });
    const { monitor, callTool } = createHarness({ workspaces: [ws] });
    await monitor.start();

    const res = await callTool("sidebar_get_state", {});
    expect(res.isError).toBeFalsy();
    expect(res.text).toContain("shelf=pinned,");
    expect(res.text).not.toContain("pinned (pinned)");
    expect(res.structuredContent).toMatchObject({
      message: res.text,
      shelf: "pinned",
      pinned: true,
      hasManualGitHubOverride: true,
      autoSettleEnabled: false,
      lastWake: { reason: "github_comment" },
      babysit: { effective: true, override: true },
    });
    await monitor.stop();
  });

  it("writes null deletions on cold-cache workspaces before monitor.start()", async () => {
    const ws = makeWorkspace({ id: "ws-cold", status: "done", metadata: { [SNOOZE_META_KEY]: makeTimeSnooze(-60, 180) } });
    const { monitor, workspacesById, setMetadataCalls, callTool } = createHarness({ workspaces: [ws] });

    expect((await callTool("sidebar_shelf", { action: "wake", workspaceId: "ws-cold" })).isError).toBeFalsy();
    expect(setMetadataCalls.some((c) => c.workspaceId === "ws-cold" && c.patch[SNOOZE_META_KEY] === null)).toBe(true);
    expect(readWorkspaceSnooze(workspacesById.get("ws-cold")?.metadata)).toBeNull();
    await monitor.stop();
  });

  it("snoozes for time or GitHub activity and validates babysit/github/until inputs", async () => {
    const ws = makeWorkspace({
      githubRuntime: {
        pullRequest: { number: 77, url: "https://github.com/org/repo/pull/77", state: "OPEN", isMerged: false, isDraft: false, repoOwner: "org", repoName: "repo" },
      } as PaseoWorkspace["githubRuntime"],
    });
    const { monitor, workspacesById, callTool } = createHarness({ workspaces: [ws] });
    await monitor.start();

    expect((await callTool("sidebar_snooze", { durationMinutes: 90, babysit: false })).isError).toBeFalsy();
    expect(readWorkspaceSnooze(workspacesById.get("ws-1")?.metadata)).toMatchObject({ mode: "time", snoozedUntil: isoOffset(90) });

    expect((await callTool("sidebar_snooze", { github: true, triggers: { checks: true, commits: false }, babysit: true, preset: "hour" })).isError).toBeFalsy();
    const ghSnooze = readWorkspaceSnooze(workspacesById.get("ws-1")?.metadata);
    expect(ghSnooze).toMatchObject({
      mode: "github+time",
      snoozedUntil: isoOffset(60),
      github: { target: { number: 77 }, triggers: { comments: true, reviews: true, commits: false, checks: true, prState: false } },
    });
    expect(readSidebarState(workspacesById.get("ws-1")?.metadata).babysit).toBe(true);

    expect((await callTool("sidebar_snooze", { githubUrls: ["https://github.com/org/repo/pull/101", "https://github.com/org/repo/issues/202"] })).isError).toBeFalsy();
    expect(readWorkspaceSnooze(workspacesById.get("ws-1")?.metadata)?.github?.targets?.map((t) => t.target.number)).toEqual([101, 202]);

    for (const bad of [
      {},
      { githubUrls: [] },
      { github: false, triggers: { comments: true } },
      { preset: "hour", durationMinutes: 30 },
      { durationMinutes: 1e-6 },
      { until: "2027-01-05" },
      { until: isoOffset(400 * 24 * 60) },
      { githubUrls: ["not-a-url"] },
      { github: true, triggers: { comments: false, reviews: false, commits: false, checks: false, prState: false } },
    ]) {
      expect((await callTool("sidebar_snooze", bad)).isError).toBe(true);
    }
    await monitor.stop();
  });

  it("defers current settle, survives subagent & running-first wakeups, and yields to UI overrides", async () => {
    const { monitor, workspacesById, emitUpsert, callTool } = createHarness({
      workspaces: [makeWorkspace({ status: "running", pinnedAt: isoOffset(-120) })],
    });
    await monitor.start();

    const res = await callTool("sidebar_settle", {});
    expect(res.structuredContent).toMatchObject({ status: "scheduled", deferredUntilTurnComplete: true, message: res.text });

    // Subagent turn and running-first background wakeup must not cancel pending settle
    monitor.onAgentTurnStarted("ws-1", { id: "sub-1", parentAgentId: "agent-1" });
    emitUpsert({ ...workspacesById.get("ws-1")!, status: "waiting" });
    monitor.onAgentTurnEnded(makeAgent(), { kind: "completed" });
    emitUpsert({ ...workspacesById.get("ws-1")!, status: "running" });
    monitor.onAgentTurnStarted("ws-1", { id: "agent-1", parentAgentId: null });
    expect(monitor.getPendingPostTurnAction("ws-1")?.action).toBe("settle");

    monitor.onAgentTurnEnded(makeAgent(), { kind: "completed" });
    emitUpsert({ ...workspacesById.get("ws-1")!, status: "attention" });
    await new Promise((r) => setTimeout(r, 20));
    expect(workspacesById.get("ws-1")?.pinnedAt).toBeNull();
    expect(readSidebarState(workspacesById.get("ws-1")?.metadata)).toMatchObject({ settled: true, settledReason: "manual" });

    // Manual UI snooze mid-turn cancels pending settle
    emitUpsert({ ...workspacesById.get("ws-1")!, status: "running", metadata: { [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE } } });
    await callTool("sidebar_settle", {});
    emitUpsert({ ...workspacesById.get("ws-1")!, metadata: { [SNOOZE_META_KEY]: makeTimeSnooze(1, 120) } });
    expect(monitor.getPendingPostTurnAction("ws-1")).toBeNull();
    await monitor.stop();
  });

  it("cancels deferred settle on cancel/failure and settles snoozed+settled workspaces cleanly", async () => {
    const snoozedSettled = makeWorkspace({
      id: "ws-2",
      status: "done",
      metadata: {
        [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, settled: true, settledAt: isoOffset(-240), settledReason: "manual" },
        [SNOOZE_META_KEY]: makeTimeSnooze(-180, 240),
      },
    });
    const { monitor, workspacesById, emitUpsert, callTool } = createHarness({
      workspaces: [makeWorkspace(), snoozedSettled, makeWorkspace({ id: "ws-3", status: "running" })],
    });
    await monitor.start();

    await callTool("sidebar_settle", {});
    monitor.onAgentTurnEnded(makeAgent(), { kind: "canceled", reason: "user" });
    expect(monitor.getPendingPostTurnAction("ws-1")).toBeNull();

    await callTool("sidebar_settle", {});
    emitUpsert({ ...workspacesById.get("ws-1")!, status: "failed" });
    expect(monitor.getPendingPostTurnAction("ws-1")).toBeNull();

    const s1 = await callTool("sidebar_settle", { workspaceId: "ws-2" });
    expect(s1.structuredContent).toMatchObject({ status: "settled" });
    expect(readWorkspaceSnooze(workspacesById.get("ws-2")?.metadata)).toBeNull();
    expect((await callTool("sidebar_settle", { workspaceId: "ws-2" })).structuredContent).toMatchObject({ status: "already_settled" });
    expect((await callTool("sidebar_settle", { workspaceId: "ws-3" })).isError).toBe(true);
    await monitor.stop();
  });

  it("handles shelf transitions and returns structured errors on setPinned failure", async () => {
    const ws1 = makeWorkspace({ id: "ws-1", status: "running", metadata: { [SNOOZE_META_KEY]: makeTimeSnooze() } });
    const ws2 = makeWorkspace({
      id: "ws-2",
      status: "done",
      metadata: { [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, settled: true, settledAt: isoOffset(-240), settledReason: "manual" } },
    });
    const { monitor, workspacesById, emitUpsert, callTool } = createHarness({ workspaces: [ws1, ws2] });
    await monitor.start();

    expect((await callTool("sidebar_shelf", { action: "wake" })).isError).toBeFalsy();
    expect(readWorkspaceSnooze(workspacesById.get("ws-1")?.metadata)).toBeNull();

    expect((await callTool("sidebar_shelf", { action: "pin", workspaceId: "ws-2" })).isError).toBeFalsy();
    expect(workspacesById.get("ws-2")?.pinnedAt).not.toBeNull();
    expect(readSidebarState(workspacesById.get("ws-2")?.metadata).settled).toBe(false);
    expect((await callTool("sidebar_shelf", { action: "unpin", workspaceId: "ws-2" })).isError).toBeFalsy();
    expect(workspacesById.get("ws-2")?.pinnedAt).toBeNull();

    expect((await callTool("sidebar_shelf", { action: "hide", workspaceId: "ws-2" })).isError).toBeFalsy();
    expect(readSidebarState(workspacesById.get("ws-2")?.metadata).hidden).toBe(true);
    expect((await callTool("sidebar_shelf", { action: "unhide", workspaceId: "ws-2" })).isError).toBeFalsy();
    expect(readSidebarState(workspacesById.get("ws-2")?.metadata).hidden).toBe(false);

    expect((await callTool("sidebar_shelf", { action: "move_to_action", workspaceId: "ws-2" })).isError).toBeFalsy();
    expect(readSidebarState(workspacesById.get("ws-2")?.metadata).action).toBe(true);
    expect((await callTool("sidebar_shelf", { action: "move_to_review", workspaceId: "ws-2" })).isError).toBeFalsy();
    expect(readSidebarState(workspacesById.get("ws-2")?.metadata).action).toBe(false);

    expect((await callTool("sidebar_shelf", { action: "move_to_action" })).structuredContent).toMatchObject({ status: "scheduled" });
    monitor.onAgentTurnEnded(makeAgent(), { kind: "completed" });
    emitUpsert({ ...workspacesById.get("ws-1")!, status: "done" });
    await new Promise((r) => setTimeout(r, 20));
    expect(readSidebarState(workspacesById.get("ws-1")?.metadata).action).toBe(true);
    await monitor.stop();

    const failH = createHarness({
      workspaces: [makeWorkspace({ id: "ws-pin", status: "done", pinnedAt: isoOffset(-240) })],
      failSetPinned: true,
    });
    await failH.monitor.start();
    expect((await failH.callTool("sidebar_shelf", { action: "pin", workspaceId: "ws-pin" })).isError).toBe(true);
    expect((await failH.callTool("sidebar_shelf", { action: "move_to_action", workspaceId: "ws-pin" })).isError).toBe(true);
    await failH.monitor.stop();
  });

  it("updates options via sidebar_configure without clobbering rich PR metadata on unchanged links", async () => {
    const target55 = { kind: "pr" as const, host: "github.com", owner: "org", repo: "repo", number: 55, url: "https://github.com/org/repo/pull/55" };
    const richPr: WorkspacePrSummary = {
      number: 55,
      url: target55.url,
      state: "MERGED",
      isDraft: false,
      isMerged: true,
      checksState: "passed",
      reviewDecision: "approved",
      repoOwner: "org",
      repoName: "repo",
      isManualOverride: true,
      stateChangedAt: isoOffset(-120),
    };
    const ws = makeWorkspace({
      status: "done",
      metadata: {
        [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, githubTarget: target55 },
        [PR_META_KEY]: richPr,
        [SNOOZE_META_KEY]: {
          mode: "github",
          snoozedAt: isoOffset(-15),
          snoozedUntil: null,
          github: { target: target55, triggers: DEFAULT_HOST_SETTINGS.defaultTriggers, baseline: null, status: "watching", checkRequestedAt: null, lastError: null },
        } satisfies WorkspaceSnooze,
      },
    });
    const { monitor, workspacesById, setMetadataCalls, callTool } = createHarness({
      workspaces: [ws],
      settings: { settleOnPrMerged: false },
    });
    await monitor.start();

    const relink = await callTool("sidebar_configure", {
      githubUrls: [target55.url, "https://github.com/org/repo/pull/56"],
      babysit: "on",
      autoSettle: false,
      checkGitHubNow: true,
      regenerateTitle: true,
    });
    expect(relink.isError).toBeFalsy();
    const meta = workspacesById.get("ws-1")?.metadata;
    expect(readWorkspacePr(meta)).toEqual(richPr);
    expect(readSidebarState(meta)).toMatchObject({ babysit: true, autoSettleDisabled: true });
    expect(readSidebarState(meta).githubTargets?.map((t) => t.number)).toEqual([55, 56]);
    expect(readWorkspaceSnooze(meta)?.github?.checkRequestedAt).toBe(BASE_NOW_ISO);
    expect(setMetadataCalls.some((c) => (c.patch[STATE_META_KEY] as WorkspaceSidebarState | undefined)?.regenerateTitleRequestedAt === BASE_NOW_ISO)).toBe(true);

    expect((await callTool("sidebar_configure", { githubUrls: [], babysit: "off" })).isError).toBeFalsy();
    const cleared = workspacesById.get("ws-1")?.metadata;
    expect(readSidebarState(cleared)).toMatchObject({ githubTarget: null, babysit: false });
    expect(cleared?.[BABYSIT_META_KEY]).toBeUndefined();
    expect(cleared?.[PR_META_KEY]).toBeUndefined();
    expect((await callTool("sidebar_configure", {})).isError).toBe(true);
    await monitor.stop();
  });
});
