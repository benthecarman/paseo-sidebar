import { describe, expect, it } from "vitest";
import { evaluateAutoSettleCandidate } from "../server/auto-settle";
import { DEFAULT_HOST_SETTINGS } from "../shared/settings";

describe("pinned workspace protection on auto-settle", () => {
  const baseState = {
    settled: false,
    hidden: false,
    autoSettleDisabled: false,
    settledAt: null,
    settledReason: null,
    unsettledAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    woke: null,
  };

  it("never auto-settles a pinned workspace when PR is merged", () => {
    const decision = evaluateAutoSettleCandidate({
      workspace: {
        id: "wks_pinned_1",
        status: "done",
        pinned: true,
        activityAt: "2026-12-01T00:00:00.000Z",
      },
      state: baseState,
      snooze: null,
      pr: {
        number: 42,
        state: "MERGED",
        isMerged: true,
        url: "https://github.com/org/repo/pull/42",
        title: "Merged PR",
        stateChangedAt: "2026-12-20T00:00:00.000Z",
      },
      settings: { ...DEFAULT_HOST_SETTINGS, settleOnPrMerged: true },
      nowMs: Date.parse("2026-12-30T00:00:00.000Z"),
    });
    expect(decision.shouldSettle).toBe(false);
    expect(decision.reason).toBeNull();
  });

  it("never auto-settles a pinned workspace due to inactivity", () => {
    const decision = evaluateAutoSettleCandidate({
      workspace: {
        id: "wks_pinned_2",
        status: "done",
        pinned: true,
        activityAt: "2026-12-01T00:00:00.000Z",
      },
      state: baseState,
      snooze: null,
      pr: null,
      settings: { ...DEFAULT_HOST_SETTINGS, inactivitySettleDays: 3 },
      nowMs: Date.parse("2026-12-30T00:00:00.000Z"),
    });
    expect(decision.shouldSettle).toBe(false);
    expect(decision.reason).toBeNull();
  });
});
