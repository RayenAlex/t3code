import { toServerClock, durationClock, secondTick } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMemo, useSyncExternalStore } from "react";

import { useAppForeground } from "./screenState.ts";

const subscribeInactive = () => () => {};
const inactiveSnapshot = () => 0;

export function useSecondClock(active: boolean, select?: (nowMs: number) => number): number {
  return useClock(secondTick, active, select);
}

/**
 * The environment's server clock in ms. Unlike `useSecondClock` it still reads the current
 * second while `live` is off, so a paused or finished run resolves against the real time.
 */
export function useServerNowMs(environmentId: EnvironmentId, live: boolean): number {
  const foreground = useAppForeground();
  const readSnapshot = () => toServerClock(environmentId, secondTick.getSnapshot());
  return useSyncExternalStore(
    live && foreground ? secondTick.subscribe : subscribeInactive,
    readSnapshot,
  );
}

export function useElapsedClock(startedAtMs: number | null): number {
  const clock = useMemo(
    () => (startedAtMs === null ? secondTick : durationClock(startedAtMs)),
    [startedAtMs],
  );
  return useClock(clock, startedAtMs !== null);
}

function useClock(
  clock: typeof secondTick,
  active: boolean,
  select?: (nowMs: number) => number,
): number {
  const foreground = useAppForeground();
  const readSnapshot = () => {
    const nowMs = active ? clock.getSnapshot() : 0;
    return select ? select(nowMs) : nowMs;
  };
  return useSyncExternalStore(
    active && foreground ? clock.subscribe : subscribeInactive,
    active || select ? readSnapshot : inactiveSnapshot,
  );
}
