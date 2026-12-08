import { useCallback, useRef, useSyncExternalStore } from "react";
import { Text, type TextStyle } from "react-native";
import type { WorkspaceSnooze } from "../shared/metadata";
import { formatWorkingDuration } from "../shared/sections";
import {
  formatRelativeAge,
  formatSnoozeBadge,
  relativeAgeTickIntervalMs,
  snoozeBadgeTickIntervalMs,
} from "../shared/snooze";

declare function setInterval(handler: () => void, timeoutMs: number): unknown;
declare function clearInterval(handle: unknown): void;

interface SharedClockBucket {
  nowMs: number;
  handle: unknown;
  readonly listeners: Set<() => void>;
}

const clockBuckets = new Map<number, SharedClockBucket>();

function subscribeSharedClock(intervalMs: number, listener: () => void): () => void {
  let bucket = clockBuckets.get(intervalMs);
  if (!bucket) {
    const nextBucket: SharedClockBucket = {
      nowMs: Date.now(),
      handle: null,
      listeners: new Set(),
    };
    nextBucket.handle = setInterval(() => {
      nextBucket.nowMs = Date.now();
      for (const fn of nextBucket.listeners) fn();
    }, intervalMs);
    clockBuckets.set(intervalMs, nextBucket);
    bucket = nextBucket;
  }
  bucket.listeners.add(listener);
  return () => {
    const active = clockBuckets.get(intervalMs);
    if (!active) return;
    active.listeners.delete(listener);
    if (active.listeners.size === 0) {
      clearInterval(active.handle);
      clockBuckets.delete(intervalMs);
    }
  };
}

/**
 * Shared clock subscription so dozens of visible rows share 1 native interval per cadence
 * instead of allocating a separate setInterval per row.
 */
function useSharedClock(intervalMs: number | null): number {
  const initialNowRef = useRef<number | null>(null);
  if (initialNowRef.current === null) {
    initialNowRef.current = Date.now();
  }

  const subscribe = useCallback(
    (listener: () => void) => {
      if (intervalMs === null) return () => {};
      return subscribeSharedClock(intervalMs, listener);
    },
    [intervalMs],
  );

  const getSnapshot = useCallback(() => {
    const floorNow = initialNowRef.current!;
    if (intervalMs === null) return floorNow;
    const bucketNow = clockBuckets.get(intervalMs)?.nowMs;
    return bucketNow !== undefined && bucketNow > floorNow ? bucketNow : floorNow;
  }, [intervalMs]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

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
  const wakeMs = snooze.snoozedUntil ? Date.parse(snooze.snoozedUntil) : Number.NaN;
  const intervalMs = Number.isFinite(wakeMs)
    ? snoozeBadgeTickIntervalMs(wakeMs - Date.now())
    : null;
  const nowMs = useSharedClock(intervalMs);

  return (
    <Text numberOfLines={1} style={style}>
      {formatSnoozeBadge(snooze, nowMs)}
    </Text>
  );
}

/**
 * Isolated leaf <Text> component for relative age ("5m", "3h", "2d").
 * Adapts tick cadence to age so day-old rows don't re-render every minute.
 */
export function RelativeAgeText({
  isoTimestamp,
  style,
}: {
  readonly isoTimestamp: string;
  readonly style: TextStyle;
}) {
  const ts = Date.parse(isoTimestamp);
  const validTs = Number.isFinite(ts);
  const intervalMs = validTs ? relativeAgeTickIntervalMs(Math.max(0, Date.now() - ts)) : null;
  const nowMs = useSharedClock(intervalMs);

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
  const startMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  const validStart = Number.isFinite(startMs);
  const initialElapsed = validStart ? Math.max(0, Date.now() - startMs) : 0;
  const intervalMs = !validStart ? null : initialElapsed < 60_000 ? 1_000 : 15_000;
  const nowMs = useSharedClock(intervalMs);

  if (!validStart) return null;

  const elapsedMs = Math.max(0, nowMs - startMs);
  return (
    <Text numberOfLines={1} style={style}>
      {formatWorkingDuration(elapsedMs)}
    </Text>
  );
}
