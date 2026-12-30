import type { PluginSvgIcon } from "@getpaseo/plugin";
import type { ProjectRef } from "@getpaseo/plugin/client";

/**
 * Paseo's `NoProjectFolderIcon` dashed folder segments (24×24 viewBox).
 * Mirrors `packages/app/src/components/icons/no-project-folder-icon.tsx` so workspaces created
 * without a project/directory show Paseo's dashed-folder glyph instead of a lettered tile.
 */
export const NO_PROJECT_FOLDER_SEGMENTS = [
  "M17 6h3a2 2 0 0 1 2 2v2",
  "M22 14v4a2 2 0 0 1-2 2h-3",
  "M13 20h-2",
  "M7 20H4a2 2 0 0 1-2-2v-4",
  "M2 10V5a2 2 0 0 1 2-2h3.93a2 2 0 0 1 1.67.9l.81 1.2a2 2 0 0 0 1.69.9H13",
] as const;

function buildNoProjectFolderSvg(strokeWidth: number): string {
  const paths = NO_PROJECT_FOLDER_SEGMENTS.map(
    (d) =>
      `<path d="${d}" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" />`,
  ).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
}

/** Matches Paseo's pointer (`1.5`) and touch/compact (`1.75`) Lucide stroke widths. */
export const NO_PROJECT_FOLDER_ICON_POINTER: PluginSvgIcon = Object.freeze({
  svg: buildNoProjectFolderSvg(1.5),
});

export const NO_PROJECT_FOLDER_ICON_COMPACT: PluginSvgIcon = Object.freeze({
  svg: buildNoProjectFolderSvg(1.75),
});

export function noProjectFolderIcon(compact: boolean): PluginSvgIcon {
  return compact ? NO_PROJECT_FOLDER_ICON_COMPACT : NO_PROJECT_FOLDER_ICON_POINTER;
}

/**
 * True when the workspace belongs to a project; false for Paseo's "No project" workspaces
 * where `workspace.project` (and `projectId` / `projectDisplayName`) are null.
 */
export function hasWorkspaceProject(
  project: ProjectRef | null | undefined,
): project is ProjectRef {
  return Boolean(project && typeof project.id === "string" && project.id.trim().length > 0);
}
