import { useSyncExternalStore } from "react";

export type ComposerTraySlotName = "context" | "safeRecords";

export type ComposerTrayPresence = Readonly<{
  readonly collapsed: boolean;
  readonly restore: (() => void) | null;
}>;

export type ComposerTrayState = Readonly<{
  readonly present: boolean;
  readonly collapsed: boolean;
  readonly restore: (() => void) | null;
  readonly slots: Readonly<Record<ComposerTraySlotName, HTMLElement | null>>;
}>;

type Slots = Record<ComposerTraySlotName, HTMLElement | null>;

interface TrayEntry {
  readonly listeners: Set<() => void>;
  readonly subscribe: (notify: () => void) => () => void;
  readonly read: () => ComposerTrayState;
  readonly slots: Slots;
  presence: ComposerTrayPresence | null;
  state: ComposerTrayState;
}

const NO_SLOTS: Slots = { context: null, safeRecords: null };
const ABSENT: ComposerTrayState = {
  present: false,
  collapsed: false,
  restore: null,
  slots: NO_SLOTS,
};

const entries = new WeakMap<HTMLElement, TrayEntry>();

function createEntry(): TrayEntry {
  const listeners = new Set<() => void>();
  const entry: TrayEntry = {
    listeners,
    subscribe(notify) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    read: () => entry.state,
    slots: { context: null, safeRecords: null },
    presence: null,
    state: ABSENT,
  };
  return entry;
}

function getEntry(shell: HTMLElement): TrayEntry {
  const existing = entries.get(shell);
  if (existing !== undefined) return existing;
  const entry = createEntry();
  entries.set(shell, entry);
  return entry;
}

function publish(entry: TrayEntry) {
  const presence = entry.presence;
  const collapsed = presence?.collapsed ?? false;
  const restore = presence?.restore ?? null;
  const context = entry.slots.context;
  const safeRecords = entry.slots.safeRecords;
  const present = presence !== null || context !== null || safeRecords !== null;
  const previous = entry.state;
  if (
    previous.present === present &&
    previous.collapsed === collapsed &&
    previous.restore === restore &&
    previous.slots.context === context &&
    previous.slots.safeRecords === safeRecords
  ) {
    return;
  }
  entry.state = {
    present,
    collapsed,
    restore,
    slots: { context, safeRecords },
  };
  for (const listener of entry.listeners) listener();
}

export function setComposerTraySlot(
  shell: HTMLElement,
  name: ComposerTraySlotName,
  element: HTMLElement | null,
) {
  const entry = getEntry(shell);
  if (entry.slots[name] === element) return;
  entry.slots[name] = element;
  publish(entry);
}

export function setComposerTrayPresence(shell: HTMLElement, presence: ComposerTrayPresence | null) {
  const entry = getEntry(shell);
  const previous = entry.presence;
  if (previous === presence) return;
  if (
    previous !== null &&
    presence !== null &&
    previous.collapsed === presence.collapsed &&
    previous.restore === presence.restore
  ) {
    return;
  }
  entry.presence = presence;
  publish(entry);
}

const NO_SUBSCRIPTION = () => () => undefined;

export function useComposerTray(shell: HTMLElement | null): ComposerTrayState {
  const entry = shell === null ? null : getEntry(shell);
  return useSyncExternalStore(
    entry === null ? NO_SUBSCRIPTION : entry.subscribe,
    entry === null ? noTray : entry.read,
    noTray,
  );
}

function noTray(): ComposerTrayState {
  return ABSENT;
}
