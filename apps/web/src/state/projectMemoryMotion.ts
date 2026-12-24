import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useSyncExternalStore } from "react";

const TARGET_PULSE_DURATION_MS = 1150;

export interface ProjectMemoryTargetArrivalPulse {
  readonly seq: number;
  readonly delta: number;
  readonly active: boolean;
}

const pulsesByProjectKey = new Map<string, ProjectMemoryTargetArrivalPulse>();
const timersByProjectKey = new Map<string, ReturnType<typeof setTimeout>>();
const listenersByProjectKey = new Map<string, Set<() => void>>();
let nextPulseSeq = 0;

function targetKey(environmentId: EnvironmentId, projectId: ProjectId): string {
  return `${environmentId}\0${projectId}`;
}

function emitListeners(key: string): void {
  const listeners = listenersByProjectKey.get(key);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

export function notifyProjectMemoryTargetArrived(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly delta: number;
}): void {
  const key = targetKey(input.environmentId, input.projectId);
  const existingTimer = timersByProjectKey.get(key);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
  }
  const seq = ++nextPulseSeq;
  pulsesByProjectKey.set(key, {
    seq,
    delta: input.delta,
    active: true,
  });
  emitListeners(key);
  timersByProjectKey.set(
    key,
    setTimeout(() => {
      timersByProjectKey.delete(key);
      const current = pulsesByProjectKey.get(key);
      if (current && current.seq === seq) {
        pulsesByProjectKey.set(key, { ...current, active: false });
        emitListeners(key);
      }
    }, TARGET_PULSE_DURATION_MS),
  );
}

export function useProjectMemoryTargetArrivalPulse(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): ProjectMemoryTargetArrivalPulse | null {
  const key = targetKey(environmentId, projectId);
  return useSyncExternalStore(
    (onStoreChange) => {
      let bucket = listenersByProjectKey.get(key);
      if (!bucket) {
        bucket = new Set();
        listenersByProjectKey.set(key, bucket);
      }
      bucket.add(onStoreChange);
      return () => {
        const current = listenersByProjectKey.get(key);
        if (!current) return;
        current.delete(onStoreChange);
        if (current.size === 0) {
          listenersByProjectKey.delete(key);
        }
      };
    },
    () => pulsesByProjectKey.get(key) ?? null,
    () => null,
  );
}
