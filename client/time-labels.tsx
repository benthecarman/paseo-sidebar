import { useEffect, useState } from "react";
import { Text, type TextStyle } from "react-native";
import type { WorkspaceSnooze } from "../shared/metadata";
import { formatWorkingDuration } from "../shared/sections";
import { formatRelativeAge, formatSnoozeBadge } from "../shared/snooze";

declare function setInterval(handler: () => void, timeoutMs: number): unknown;
declare function clearInterval(handle: unknown): void;

/**
 * Isolated leaf <Text> component so countdown ticks never re-render the parent row or list.
 * Only mounts when the Snoozed shelf is expanded.
 */
export function SnoozeBadgeText({
  snooze,
  style,
}: {
  readonly snooze: WorkspaceSnooze;
  readonly style: TextStyle;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const needsTick = snooze.snoozedUntil !== null;

  useEffect(() => {
    if (!needsTick) return;
    const handle = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(handle);
  }, [needsTick]);

  return (
    <Text numberOfLines={1} style={style}>
      {formatSnoozeBadge(snooze, nowMs)}
    </Text>
  );
}

/**
 * Isolated leaf <Text> component for settled relative age ("5m", "3h", "2d").
 * Only mounts when the Settled shelf is expanded.
 */
export function RelativeAgeText({
  isoTimestamp,
  style,
}: {
  readonly isoTimestamp: string;
  readonly style: TextStyle;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const handle = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(handle);
  }, []);

  return (
    <Text numberOfLines={1} style={style}>
      {formatRelativeAge(isoTimestamp, nowMs)}
    </Text>
  );
}

/**
 * Isolated leaf <Text> component for live working duration ("12s", "3m", "1h 5m").
 * Ticks every second under 1 minute, then every 15 seconds, without re-rendering the row.
 */
export function WorkingDurationText({
  startedAt,
  style,
}: {
  readonly startedAt: string | null;
  readonly style: TextStyle;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const startMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  const elapsedMs = Number.isFinite(startMs) ? Math.max(0, nowMs - startMs) : 0;
  const isUnderMinute = elapsedMs < 60_000;

  useEffect(() => {
    if (!Number.isFinite(startMs)) return;
    const intervalMs = isUnderMinute ? 1_000 : 15_000;
    const handle = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(handle);
  }, [startMs, isUnderMinute]);

  if (!Number.isFinite(startMs)) return null;

  return (
    <Text numberOfLines={1} style={style}>
      {formatWorkingDuration(elapsedMs)}
    </Text>
  );
}
