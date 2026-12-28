import {
  durationClock,
  secondTick,
  subscribeServerClockChange,
  toServerClock,
} from "@t3tools/client-runtime/clock";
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
  const subscribe = (onStoreChange: () => void) => {
    const unsubscribeTick = live && foreground ? secondTick.subscribe(onStoreChange) : undefined;
    const unsubscribeOffset = subscribeServerClockChange((changedId) => {
      if (changedId === environmentId) onStoreChange();
    });
    return () => {
      unsubscribeTick?.();
      unsubscribeOffset();
    };
  };
  const readSnapshot = () => toServerClock(environmentId, secondTick.getSnapshot());
  return useSyncExternalStore(subscribe, readSnapshot);
}

/** The environment's clock while `startedAtMs`, stamped by its host, is set. */
export function useElapsedClock(environmentId: EnvironmentId, startedAtMs: number | null): number {
  const clock = useMemo(
    () => durationClock(environmentId, startedAtMs ?? Number.NaN),
    [environmentId, startedAtMs],
  );
  const foreground = useAppForeground();
  const active = startedAtMs !== null;
  // durationClock past ten seconds only subscribes to secondTick, which does not fire on offset changes.
  const subscribe = (onStoreChange: () => void) => {
    const unsubscribeClock = active && foreground ? clock.subscribe(onStoreChange) : undefined;
    const unsubscribeOffset = subscribeServerClockChange((changedId) => {
      if (changedId === environmentId) onStoreChange();
    });
    return () => {
      unsubscribeClock?.();
      unsubscribeOffset();
    };
  };
  const readSnapshot = () => (active ? clock.getSnapshot() : 0);
  return useSyncExternalStore(subscribe, active ? readSnapshot : inactiveSnapshot);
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
