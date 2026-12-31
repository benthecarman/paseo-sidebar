import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const MAX_SAVED_DRAFTS = 20;
export const DRAFT_ORIGIN_META_KEY = "paseo-sidebar.draftOriginId";

export const SidebarDraftSchema = z.object({
  id: z.string().min(1),
  hostId: z.string().min(1),
  hostLabel: z.string().default(""),
  projectId: z.string().nullable().default(null),
  projectName: z.string().nullable().default(null),
  prompt: z.string().min(1),
  provider: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
  mode: z.string().nullable().default(null),
  thinking: z.string().nullable().default(null),
  isolation: z.enum(["local", "worktree"]).default("local"),
  baseRefName: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  updatedAt: z.string().min(1),
});

export type SidebarDraft = z.infer<typeof SidebarDraftSchema>;

export const sidebarDraftsSettings = defineSettings({
  id: "sidebar-drafts",
  scope: "device",
  version: 1,
  schema: z.object({
    drafts: z.array(SidebarDraftSchema).default([]),
  }),
});

export type SidebarDraftsValues = z.infer<typeof sidebarDraftsSettings.schema>;

export const DEFAULT_DRAFTS_SETTINGS: SidebarDraftsValues = {
  drafts: [],
};

export function draftTargetKey(draftId: string): string {
  return `draft:${draftId}`;
}

export function isDraftTargetKey(key: string): boolean {
  return key.startsWith("draft:");
}

export function draftIdFromTargetKey(key: string): string | null {
  return isDraftTargetKey(key) ? key.slice("draft:".length) : null;
}

/**
 * Collapses whitespace and newlines into a clean single-line sidebar preview.
 */
export function formatDraftPreview(prompt: string): string {
  const collapsed = prompt.replace(/\s+/g, " ").trim();
  return collapsed || "New draft";
}

/**
 * Inserts or updates a draft, ordering newest-first and capping at MAX_SAVED_DRAFTS.
 */
export function upsertSidebarDraft(
  drafts: readonly SidebarDraft[],
  next: SidebarDraft,
  maxDrafts = MAX_SAVED_DRAFTS,
): SidebarDraft[] {
  const filtered = drafts.filter((item) => item.id !== next.id);
  return [next, ...filtered].slice(0, maxDrafts);
}

/**
 * Removes a draft by ID.
 */
export function removeSidebarDraft(
  drafts: readonly SidebarDraft[],
  draftId: string,
): SidebarDraft[] {
  const next = drafts.filter((item) => item.id !== draftId);
  return next.length === drafts.length ? drafts.slice() : next;
}

/**
 * Restores a previously discarded draft back into the list in updatedAt-desc order.
 */
export function restoreSidebarDraft(
  drafts: readonly SidebarDraft[],
  restored: SidebarDraft,
  maxDrafts = MAX_SAVED_DRAFTS,
): SidebarDraft[] {
  if (drafts.some((item) => item.id === restored.id)) {
    return drafts.slice();
  }
  const merged = [...drafts, restored];
  merged.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return merged.slice(0, maxDrafts);
}
