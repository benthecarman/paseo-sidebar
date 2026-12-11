import type { WorkspaceIndicator } from "@getpaseo/plugin";

export const DEFAULT_WORKING_EXIT_HOLD_MS = 3_500;

export interface WorkingHoldEntry {
  readonly wasRunning: boolean;
  readonly holdUntilMs: number | null;
}

export interface WorkingHoldResult {
  readonly entries: ReadonlyMap<string, WorkingHoldEntry>;
  readonly heldKeys: ReadonlySet<string>;
  readonly nextExpiryMs: number | null;
}

/**
 * Hysteresis / exit-hold for the Working shelf:
 * When a subagent finishes and wakes its parent agent (or between queued turns),
 * Paseo briefly reports the workspace as "done"/"attention" for ~200ms–3s before
 * the parent flips back to "running". Holding the workspace in Working for a brief
 * grace window eliminates flashing between Active and Working while still surfacing
 * "needs_input" and "failed" immediately.
 */
export function reconcileWorkingHolds(
  previous: ReadonlyMap<string, WorkingHoldEntry>,
  workspaces: ReadonlyArray<{ readonly key: string; readonly indicator: WorkspaceIndicator }>,
  nowMs: number,
  holdMs: number = DEFAULT_WORKING_EXIT_HOLD_MS,
): WorkingHoldResult {
  const entries = new Map<string, WorkingHoldEntry>();
  const heldKeys = new Set<string>();
  let nextExpiryMs: number | null = null;

  for (const ws of workspaces) {
    const prev = previous.get(ws.key);

    if (ws.indicator === "running") {
      entries.set(ws.key, { wasRunning: true, holdUntilMs: null });
      continue;
    }

    // Never delay surfacing errors, approval/input prompts, or explicit waiting states.
    if (ws.indicator === "needs_input" || ws.indicator === "failed" || ws.indicator === "waiting") {
      entries.set(ws.key, { wasRunning: false, holdUntilMs: null });
      continue;
    }

    // indicator is "done" or "attention"
    let holdUntilMs: number | null = null;
    if (prev?.wasRunning) {
      holdUntilMs = nowMs + holdMs;
    } else if (prev?.holdUntilMs != null && prev.holdUntilMs > nowMs) {
      holdUntilMs = prev.holdUntilMs;
    }

    entries.set(ws.key, { wasRunning: false, holdUntilMs });
    if (holdUntilMs !== null) {
      heldKeys.add(ws.key);
      if (nextExpiryMs === null || holdUntilMs < nextExpiryMs) {
        nextExpiryMs = holdUntilMs;
      }
    }
  }

  return { entries, heldKeys, nextExpiryMs };
}
