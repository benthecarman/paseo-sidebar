import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { GitHubTriggersSchema } from "./metadata";

export const DEFAULT_IGNORED_ACTORS = [
  "dependabot[bot]",
  "renovate[bot]",
  "github-actions[bot]",
] as const;

export const sidebarLayoutSettings = defineSettings({
  id: "sidebar-layout",
  scope: "device",
  version: 1,
  schema: z.object({
    showWorkingShelf: z.boolean().default(false),
    showProjectName: z.boolean().default(false),
    collapsedShelves: z
      .object({
        working: z.boolean().default(true),
        snoozed: z.boolean().default(true),
        settled: z.boolean().default(true),
      })
      .default({ working: true, snoozed: true, settled: true }),
  }),
});
export type SidebarLayoutValues = z.infer<typeof sidebarLayoutSettings.schema>;

export const sidebarHostSettings = defineSettings({
  id: "sidebar-host",
  scope: "host",
  version: 1,
  schema: z.object({
    githubToken: z.string().default(""),
    pollIntervalSeconds: z.number().int().min(30).max(600).default(60),
    defaultTriggers: GitHubTriggersSchema.default({
      comments: true,
      reviews: true,
      commits: true,
      checks: false,
      prState: false,
    }),
    ignoreBots: z.boolean().default(true),
    ignoreAllBots: z.boolean().default(false),
    ignoredActors: z.array(z.string().trim().min(1)).default([...DEFAULT_IGNORED_ACTORS]),
    settleOnPrMerged: z.boolean().default(true),
    settleOnPrClosed: z.boolean().default(true),
    inactivitySettleDays: z.number().int().min(0).max(365).default(3),
    wakeOnAgentAttention: z.boolean().default(false),
  }),
});
export type SidebarHostValues = z.infer<typeof sidebarHostSettings.schema>;

export const DEFAULT_HOST_SETTINGS: SidebarHostValues = sidebarHostSettings.schema.parse({});
export const DEFAULT_LAYOUT_SETTINGS: SidebarLayoutValues = sidebarLayoutSettings.schema.parse({});
