import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import {
  createPreferencesStore,
  decodePreferences,
  DEFAULT_PREFERENCES,
  encodePreferences,
  type Preferences,
  resolveAppearance,
} from "./preferences.logic.ts";

interface HeldWrite {
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * A preferences file in memory. It can be made unreadable, refuse writes, or hold a write until the
 * test lets it land, as a disk that is slow or failing can. It counts the writes the store has
 * started, and the most it ever had out at once.
 */
function memoryFile(initial?: string) {
  let contents = initial;
  let unreadable = false;
  let refusingWrites = false;
  let holding = false;
  let started = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const writes: Array<string> = [];
  const held: Array<HeldWrite> = [];
  const waiting: Array<(write: HeldWrite) => void> = [];
  const begin = (): void => {
    started += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
  };
  const settle = (): void => {
    inFlight -= 1;
  };
  return {
    read: (): string | undefined => {
      if (unreadable) throw new Error("EIO");
      return contents;
    },
    write: (next: string): Promise<void> => {
      begin();
      if (refusingWrites) {
        settle();
        return Promise.reject(new Error("ENOSPC"));
      }
      if (!holding) {
        writes.push(next);
        contents = next;
        void Promise.resolve().then(settle);
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const write: HeldWrite = {
          resolve: () => {
            writes.push(next);
            contents = next;
            settle();
            resolve();
          },
          reject: (error: Error) => {
            settle();
            reject(error);
          },
        };
        const waitingForNext = waiting.shift();
        if (waitingForNext === undefined) held.push(write);
        else waitingForNext(write);
      });
    },
    failReads: (next: boolean) => {
      unreadable = next;
    },
    failWrites: (next: boolean) => {
      refusingWrites = next;
    },
    holdWrites: () => {
      holding = true;
    },
    releaseWrites: () => {
      holding = false;
    },
    /** The next write held by `holdWrites`, in the order the store asked for them. */
    nextHeldWrite: (): Promise<HeldWrite> =>
      held.length > 0
        ? Promise.resolve(held.shift() as HeldWrite)
        : new Promise<HeldWrite>((resolve) => waiting.push(resolve)),
    contents: () => contents,
    started: () => started,
    maxInFlight: () => maxInFlight,
    writes,
  };
}

const savedDark = encodePreferences({
  ...DEFAULT_PREFERENCES,
  theme: "dark",
  unifiedPushBindings: [{ environmentId: EnvironmentId.make("env-a"), deviceId: "a".repeat(32) }],
});

function memoryStore(file: ReturnType<typeof memoryFile>) {
  const changes: Array<Preferences> = [];
  const store = createPreferencesStore({
    file,
    onChange: (next) => changes.push(next),
  });
  return { store, changes };
}

describe("decodePreferences", () => {
  it("defaults a missing or unreadable file", () => {
    expect(DEFAULT_PREFERENCES.streamingHapticsEnabled).toBe(false);
    expect(DEFAULT_PREFERENCES.resizeImageAttachments).toBe(true);
    expect(decodePreferences(undefined)).toEqual(DEFAULT_PREFERENCES);
    expect(decodePreferences(JSON.stringify({})).streamingHapticsEnabled).toBe(false);
    expect(decodePreferences("{not json")).toEqual(DEFAULT_PREFERENCES);
    expect(decodePreferences("[1,2]")).toEqual(DEFAULT_PREFERENCES);
  });

  it("keeps valid fields and defaults invalid ones", () => {
    expect(
      decodePreferences(
        JSON.stringify({
          theme: "dark",
          followUpBehavior: "later",
          projectGroupingMode: "separate",
          toolCallVisibility: "zen",
          baseFontSize: 99,
          codeWordBreak: true,
          usageLimitsShowUsed: true,
        }),
      ),
    ).toEqual({
      ...DEFAULT_PREFERENCES,
      theme: "dark",
      followUpBehavior: "steer",
      projectGroupingMode: "separate",
      toolCallVisibility: "zen",
      baseFontSize: 22,
      codeWordBreak: true,
      usageLimitsShowUsed: true,
    });
  });

  it("round-trips what it writes", () => {
    const preferences = {
      language: "de",
      theme: "light",
      lightThemeId: "grove",
      darkThemeId: "material-you",
      toolCallVisibility: "hideSuccessful",
      fontId: "dm-sans",
      monoFontId: "meslo",
      baseFontSize: 18,
      codeFontSize: 14,
      codeWordBreak: true,
      terminalFontSize: 12.5,
      followUpBehavior: "queue",
      reviewDefaultSection: "latest-turn",
      composerEnterBehavior: "newline",
      projectGroupingMode: "repository_path",
      sidebarThreadGroupTint: true,
      threadListFilters: { environmentId: null, projectKey: "repo:github.com/t3/code" },
      threadSearchHistory: ["flaky deploy", "sidebar"],
      pullRequestListFilters: {
        environmentId: null,
        controls: { "": { state: "all", involvement: "authored", filters: {}, sort: "oldest" } },
      },
      pullRequestMergeMethod: "rebase",
      pullRequestNewestFirst: false,
      pullRequestSavedViews: [
        {
          id: "view-1",
          name: "Mine",
          environmentId: null,
          query: "label:bug",
          controls: { state: "open", involvement: "authored", filters: {}, sort: "updated" },
        },
      ],
      issueSavedViews: [
        {
          id: "view-2",
          name: "Assigned bugs",
          query: "",
          state: "open",
          involvement: "assigned",
          sort: "updated",
          labels: ["bug"],
          assignee: null,
        },
        {
          id: "view-3",
          name: "Project bugs",
          query: "",
          state: "open",
          involvement: "all",
          sort: "updated",
          labels: [],
          assignee: null,
          projectId: ProjectId.make("proj-1"),
          projectEnvironmentId: EnvironmentId.make("env-1"),
        },
      ],
      workingShelfEnabled: false,
      boringSidebarEnabled: true,
      foldBackgroundUpdates: true,
      labsWarningAccepted: true,
      useLastProjectForNewThreads: false,
      lastThreadProject: { environmentId: "env-1", projectId: "proj-1" },
      lastModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "fable",
        options: [{ id: "effort", value: "max" }],
      },
      modelOptionMemory: { claudeAgent: { fable: [{ id: "effort", value: "max" }] } },
      navigationTabOrder: ["threads", "issues", "pullRequests", "usage"],
      hiddenNavigationTabs: ["usage"],
      threadSwipes: { full: "pin", secondary: "copy-thread" },
      threadRowLayout: {
        top: ["projectIcon", "title:truncate", "time"],
        middle: [],
        bottom: ["branch:compact", "spacer", "agents"],
        hidden: ["projectName", "environment:wide", "pullRequest", "issues", "subagents"],
        keep: [],
      },
      threadRowLayoutSetAt: "2026-11-30T10:00:00.000Z",
      connectionTracesEnabled: false,
      threadListWorkingShelfExpanded: true,
      threadListCollapsedProjectFolders: ["repo:github.com/t3/code"],
      threadListToggledGroups: ["group-1", "settled:group-2"],
      threadListSnoozedShelfExpanded: true,
      threadListSettledShelfExpanded: false,
      connectOnboardingOptOutAccounts: ["user_1"],
      workflowQuestionKind: "approval",
      hostPressureDismissals: [
        {
          environmentId: "env-1",
          kind: "memory",
          since: null,
          until: 1_800_000_000_000,
        },
      ],
      dismissedStoreUpdate: "2.7.0",
      openedWrapped2026: true,
      reviewPrompt: {
        startedAt: 1_750_000_000_000,
        finishedRunIds: ["run-1"],
        askedAt: null,
      },
      connectDevicesSeenThrough: { "env-1": 1_750_000_000_000 },
      microphones: [{ kind: "bluetooth", uid: "bt-1", name: "AirPods Pro" }, { kind: "builtIn" }],
      dictationEnabled: false,
      rawAudioEnabled: true,
      liveActivitiesEnabled: false,
      notificationsOnlyWhenNeeded: true,
      streamingHapticsEnabled: true,
      resizeImageAttachments: false,
      openThreadsAtLastUserMessage: true,
      usageLimitsShowUsed: true,
      unifiedPushEnvironmentIds: [EnvironmentId.make("env-1")],
      unifiedPushBindings: [
        { environmentId: EnvironmentId.make("env-1"), deviceId: "a".repeat(32) },
      ],
      unifiedPushPendingUnregisters: [],
    } as const;
    expect(decodePreferences(encodePreferences(preferences))).toEqual(preferences);
  });

  it("restores v2 UnifiedPush targets/bindings, migrates legacy v1 fields, and drops malformed entries", () => {
    const saved = encodePreferences({
      ...DEFAULT_PREFERENCES,
      unifiedPushEnvironmentIds: [EnvironmentId.make("env-1")],
      unifiedPushBindings: [
        { environmentId: EnvironmentId.make("env-1"), deviceId: "a".repeat(32) },
      ],
    });
    expect(decodePreferences(saved)).toMatchObject({
      unifiedPushEnvironmentIds: ["env-1"],
      unifiedPushBindings: [{ environmentId: "env-1", deviceId: "a".repeat(32) }],
      unifiedPushPendingUnregisters: [],
    });
    expect(
      decodePreferences(
        JSON.stringify({
          unifiedPushEnvironmentId: "env-1",
          unifiedPushBinding: { environmentId: "env-1", deviceId: "a".repeat(32) },
        }),
      ),
    ).toMatchObject({
      unifiedPushEnvironmentIds: ["env-1"],
      unifiedPushBindings: [{ environmentId: "env-1", deviceId: "a".repeat(32) }],
      unifiedPushPendingUnregisters: [],
      unifiedPushNeedsLegacyReconcile: true,
    });
    expect(
      decodePreferences(
        JSON.stringify({
          unifiedPushEnvironmentId: "env-1",
          unifiedPushBinding: { environmentId: "env-1", deviceId: 7 },
        }),
      ),
    ).toMatchObject({
      unifiedPushEnvironmentIds: ["env-1"],
      unifiedPushBindings: [],
      unifiedPushNeedsLegacyReconcile: true,
    });
    expect(decodePreferences(JSON.stringify({}))).toMatchObject({
      unifiedPushEnvironmentIds: [],
      unifiedPushBindings: [],
      unifiedPushPendingUnregisters: [],
    });
    expect(
      decodePreferences(encodePreferences({ ...DEFAULT_PREFERENCES, unifiedPushBindings: [] })),
    ).toMatchObject({ unifiedPushBindings: [] });
  });
});

describe("createPreferencesStore", () => {
  it("saves nothing, not even an update, while the file cannot be read", async () => {
    const file = memoryFile(savedDark);
    file.failReads(true);
    const { store, changes } = memoryStore(file);
    expect(store.load()).toBe(false);
    await expect(store.save({ theme: "light" })).rejects.toThrow("could not be read");
    await expect(
      store.save((current) => ({ ...current, unifiedPushBindings: [] })),
    ).rejects.toThrow("could not be read");
    expect(file.writes).toEqual([]);
    expect(file.contents()).toBe(savedDark);
    expect(store.isLoaded()).toBe(false);
    expect(store.read()).toBe(DEFAULT_PREFERENCES);
    expect(changes).toEqual([]);
  });

  it("does not take a read that fails for a file that is missing", async () => {
    const file = memoryFile(savedDark);
    file.failReads(true);
    const { store } = memoryStore(file);
    expect(store.load()).toBe(false);
    expect(store.isLoaded()).toBe(false);

    file.failReads(false);
    expect(store.load()).toBe(true);
    expect(store.read()).toMatchObject({
      theme: "dark",
      unifiedPushBindings: [{ environmentId: "env-a", deviceId: "a".repeat(32) }],
    });

    const empty = memoryFile(undefined);
    const fresh = memoryStore(empty).store;
    expect(fresh.load()).toBe(true);
    expect(fresh.isLoaded()).toBe(true);
    expect(fresh.read()).toBe(DEFAULT_PREFERENCES);
    await fresh.save({ theme: "dark" });
    expect(decodePreferences(empty.contents() ?? "").theme).toBe("dark");
  });

  it("computes an update from the preferences as reloaded, not from an earlier empty snapshot", async () => {
    const file = memoryFile(savedDark);
    file.failReads(true);
    const { store } = memoryStore(file);
    expect(store.load()).toBe(false);
    expect(store.read().unifiedPushBindings).toEqual([]);
    file.failReads(false);

    await store.save((current) => ({
      ...current,
      unifiedPushEnvironmentIds: [EnvironmentId.make("env-b")],
    }));
    const saved = decodePreferences(file.contents() ?? "");
    expect(saved.theme).toBe("dark");
    expect(saved.unifiedPushEnvironmentIds).toEqual(["env-b"]);
    expect(saved.unifiedPushBindings).toEqual([
      { environmentId: "env-a", deviceId: "a".repeat(32) },
    ]);
    expect(store.read()).toEqual(saved);
  });

  it("applies a patch at once and writes each save in turn", async () => {
    const file = memoryFile(undefined);
    const { store } = memoryStore(file);
    const first = store.save({ theme: "dark" });
    expect(store.read().theme).toBe("dark");
    await store.save({ language: "de" });
    await first;
    expect(file.writes).toHaveLength(2);
    expect(decodePreferences(file.contents() ?? "")).toMatchObject({
      theme: "dark",
      language: "de",
    });
  });

  it("runs updates one after another on the result of the one before", async () => {
    const file = memoryFile(undefined);
    const { store } = memoryStore(file);
    const seen: Array<string | null> = [];
    const first = store.save((current) => ({ ...current, language: "de" }));
    const second = store.save((current) => {
      seen.push(current.language);
      return current;
    });
    await Promise.all([first, second]);
    expect(seen).toEqual(["de"]);
    expect(decodePreferences(file.contents() ?? "").language).toBe("de");
  });

  it("leaves memory as it was when an update's write does not land", async () => {
    const file = memoryFile(savedDark);
    const { store } = memoryStore(file);
    store.load();
    file.failWrites(true);
    await expect(
      store.save((current) => ({ ...current, theme: "light", unifiedPushBindings: [] })),
    ).rejects.toThrow("ENOSPC");
    expect(store.read().theme).toBe("dark");
    expect(store.read().unifiedPushBindings).toEqual([
      { environmentId: "env-a", deviceId: "a".repeat(32) },
    ]);
    expect(file.contents()).toBe(savedDark);
  });

  it("keeps a patch that was applied while an update ahead of it fails", async () => {
    const file = memoryFile(savedDark);
    const { store } = memoryStore(file);
    store.load();
    const update = store.save((current) => ({ ...current, theme: "light" }));
    const patch = store.save({ language: "de" });
    file.failWrites(true);
    await expect(update).rejects.toThrow("ENOSPC");
    file.failWrites(false);
    await expect(patch).rejects.toThrow("ENOSPC");
    expect(store.read().theme).toBe("dark");
    expect(store.read().language).toBe("de");
  });

  it("keeps a patch applied while an update's write is out", async () => {
    const file = memoryFile(savedDark);
    const { store } = memoryStore(file);
    store.load();
    const binding = { environmentId: EnvironmentId.make("env-b"), deviceId: "b".repeat(32) };
    file.holdWrites();
    const update = store.save((current) => ({ ...current, unifiedPushBindings: [binding] }));
    const firstWrite = await file.nextHeldWrite();
    const patch = store.save({ theme: "light" });
    expect(store.read().theme).toBe("light");
    file.releaseWrites();
    firstWrite.resolve();
    await Promise.all([update, patch]);

    expect(store.read().theme).toBe("light");
    expect(store.read().unifiedPushBindings).toEqual([binding]);
    const saved = decodePreferences(file.contents() ?? "");
    expect(saved.theme).toBe("light");
    expect(saved.unifiedPushBindings).toEqual([binding]);
  });

  it("drops an update whose write fails, but keeps the patch applied while it was out", async () => {
    const file = memoryFile(savedDark);
    const { store, changes } = memoryStore(file);
    store.load();
    const binding = { environmentId: EnvironmentId.make("env-b"), deviceId: "b".repeat(32) };
    file.holdWrites();
    const update = store.save((current) => ({
      ...current,
      theme: "auto",
      unifiedPushBindings: [binding],
    }));
    const failingWrite = await file.nextHeldWrite();
    const patch = store.save({ theme: "light" });
    file.releaseWrites();
    failingWrite.reject(new Error("EIO"));
    await expect(update).rejects.toThrow("EIO");
    await patch;

    expect(store.read().theme).toBe("light");
    expect(store.read().unifiedPushBindings).toEqual([
      { environmentId: "env-a", deviceId: "a".repeat(32) },
    ]);
    const saved = decodePreferences(file.contents() ?? "");
    expect(saved.theme).toBe("light");
    expect(saved.unifiedPushBindings).toEqual([
      { environmentId: "env-a", deviceId: "a".repeat(32) },
    ]);
    expect(
      changes.some((change) =>
        change.unifiedPushBindings.some((item) => item.environmentId === "env-b"),
      ),
    ).toBe(false);
  });

  it("keeps every change across overlapping updates and patches", async () => {
    const file = memoryFile(savedDark);
    const { store } = memoryStore(file);
    store.load();
    const binding = { environmentId: EnvironmentId.make("env-b"), deviceId: "b".repeat(32) };
    file.holdWrites();
    const first = store.save((current) => ({ ...current, unifiedPushBindings: [binding] }));
    const firstWrite = await file.nextHeldWrite();
    const theme = store.save({ theme: "light" });
    const onlyWhenNeeded = store.save({ notificationsOnlyWhenNeeded: true });
    const second = store.save((current) => ({
      ...current,
      unifiedPushEnvironmentIds: [EnvironmentId.make("env-c")],
    }));
    firstWrite.resolve();
    for (let index = 0; index < 3; index++) (await file.nextHeldWrite()).resolve();
    await Promise.all([first, theme, onlyWhenNeeded, second]);

    const expected = {
      theme: "light",
      notificationsOnlyWhenNeeded: true,
      unifiedPushBindings: [binding],
      unifiedPushEnvironmentIds: ["env-c"],
    };
    expect(store.read()).toMatchObject(expected);
    expect(decodePreferences(file.contents() ?? "")).toMatchObject(expected);
    expect(file.writes).toHaveLength(4);
  });

  it("keeps a patch applied before a failed update through the update that follows it", async () => {
    const file = memoryFile(savedDark);
    const { store } = memoryStore(file);
    store.load();
    const binding = { environmentId: EnvironmentId.make("env-b"), deviceId: "b".repeat(32) };
    file.holdWrites();
    const first = store.save((current) => ({ ...current, unifiedPushBindings: [binding] }));
    const failingWrite = await file.nextHeldWrite();
    const patch = store.save({ theme: "light" });
    const second = store.save((current) => ({
      ...current,
      unifiedPushEnvironmentIds: [EnvironmentId.make("env-c")],
    }));
    file.releaseWrites();
    failingWrite.reject(new Error("EIO"));
    await expect(first).rejects.toThrow("EIO");
    await Promise.all([patch, second]);

    const expected = {
      theme: "light",
      unifiedPushEnvironmentIds: ["env-c"],
      unifiedPushBindings: [{ environmentId: "env-a", deviceId: "a".repeat(32) }],
    };
    expect(store.read()).toMatchObject(expected);
    expect(decodePreferences(file.contents() ?? "")).toMatchObject(expected);
  });

  it("queues a save that a patch's own notification starts behind that patch", async () => {
    const file = memoryFile(savedDark);
    const binding = { environmentId: EnvironmentId.make("env-b"), deviceId: "b".repeat(32) };
    let armed = false;
    let reentered: Promise<void> | undefined;
    const store = createPreferencesStore({
      file,
      onChange: () => {
        if (!armed) return;
        armed = false;
        reentered = store.save((current) => ({ ...current, unifiedPushBindings: [binding] }));
      },
    });
    store.load();
    file.holdWrites();
    armed = true;
    const outer = store.save({ notificationsOnlyWhenNeeded: true });
    const firstWrite = await file.nextHeldWrite();
    const startedWhileFirstWasOut = file.started();

    firstWrite.resolve();
    (await file.nextHeldWrite()).resolve();
    if (reentered === undefined) throw new Error("The notification did not start the second save.");
    await Promise.all([outer, reentered]);

    const expected = { notificationsOnlyWhenNeeded: true, unifiedPushBindings: [binding] };
    expect(decodePreferences(file.contents() ?? "")).toMatchObject(expected);
    expect(store.read()).toMatchObject(expected);
    expect(startedWhileFirstWasOut).toBe(1);
    expect(file.maxInFlight()).toBe(1);
    expect(file.started()).toBe(2);
  });

  it("queues every save one notification starts, and whatever follows, one after another", async () => {
    const file = memoryFile(savedDark);
    const target = EnvironmentId.make("env-c");
    const seen: Array<{ notified: Preferences; read: Preferences }> = [];
    let armed = false;
    let reentered: ReadonlyArray<Promise<void>> = [];
    const store = createPreferencesStore({
      file,
      onChange: (next) => {
        seen.push({ notified: next, read: store.read() });
        if (!armed) return;
        armed = false;
        reentered = [
          store.save({ theme: "light" }),
          store.save((current) => ({ ...current, unifiedPushEnvironmentIds: [target] })),
        ];
      },
    });
    store.load();
    file.holdWrites();
    armed = true;
    const outer = store.save({ notificationsOnlyWhenNeeded: true });
    const following = store.save({ language: "de" });
    const firstWrite = await file.nextHeldWrite();
    const startedWhileFirstWasOut = file.started();

    firstWrite.resolve();
    for (let index = 0; index < 3; index++) (await file.nextHeldWrite()).resolve();
    await Promise.all([outer, ...reentered, following]);

    const expected = {
      notificationsOnlyWhenNeeded: true,
      theme: "light",
      unifiedPushEnvironmentIds: ["env-c"],
      language: "de",
    };
    expect(decodePreferences(file.contents() ?? "")).toMatchObject(expected);
    expect(store.read()).toMatchObject(expected);
    expect(startedWhileFirstWasOut).toBe(1);
    expect(file.maxInFlight()).toBe(1);
    expect(file.started()).toBe(4);
    for (const { notified, read } of seen) expect(read).toBe(notified);
  });

  it("keeps a patch that an update's own function saves", async () => {
    const file = memoryFile(savedDark);
    const { store, changes } = memoryStore(file);
    store.load();
    let nested: Promise<void> | undefined;
    const update = store.save((current) => {
      nested ??= store.save({ theme: "light" });
      return { ...current, language: "de" };
    });
    await update;
    if (nested === undefined) throw new Error("The update did not save the patch.");
    await nested;

    const expected = { theme: "light", language: "de" };
    expect(decodePreferences(file.contents() ?? "")).toMatchObject(expected);
    expect(store.read()).toMatchObject(expected);
    const firstLight = changes.findIndex((change) => change.theme === "light");
    expect(firstLight).toBeGreaterThanOrEqual(0);
    expect(changes.slice(firstLight).every((change) => change.theme === "light")).toBe(true);
  });

  it("rejects an update whose function throws, and keeps the patch that function saved", async () => {
    const file = memoryFile(savedDark);
    const { store } = memoryStore(file);
    store.load();
    let nested: Promise<void> | undefined;
    const update = store.save(() => {
      nested = store.save({ theme: "light" });
      throw new Error("The update failed.");
    });
    await expect(update).rejects.toThrow("The update failed.");
    if (nested === undefined) throw new Error("The update did not save the patch.");
    await nested;
    const expected = { theme: "light", language: DEFAULT_PREFERENCES.language };
    expect(store.read()).toMatchObject(expected);
    expect(decodePreferences(file.contents() ?? "")).toMatchObject(expected);

    file.holdWrites();
    const later = store.save((current) => ({ ...current, notificationsOnlyWhenNeeded: true }));
    const held = await file.nextHeldWrite();
    const during = store.save({ language: "de" });
    file.releaseWrites();
    held.resolve();
    await Promise.all([later, during]);
    const settled = { theme: "light", notificationsOnlyWhenNeeded: true, language: "de" };
    expect(store.read()).toMatchObject(settled);
    expect(decodePreferences(file.contents() ?? "")).toMatchObject(settled);
  });

  it("drops an update whose write fails, but keeps the patch its own function saved", async () => {
    const file = memoryFile(savedDark);
    const { store } = memoryStore(file);
    store.load();
    file.holdWrites();
    let nested: Promise<void> | undefined;
    const update = store.save((current) => {
      nested ??= store.save({ theme: "light" });
      return { ...current, language: "de" };
    });
    const failingWrite = await file.nextHeldWrite();
    file.releaseWrites();
    failingWrite.reject(new Error("EIO"));
    if (nested === undefined) throw new Error("The update did not save the patch.");
    await expect(update).rejects.toThrow("EIO");
    await nested;
    const expected = { theme: "light", language: DEFAULT_PREFERENCES.language };
    expect(store.read()).toMatchObject(expected);
    expect(decodePreferences(file.contents() ?? "")).toMatchObject(expected);
  });

  it("keeps a patch saved inside an update and one applied while its write is out", async () => {
    const file = memoryFile(savedDark);
    const { store } = memoryStore(file);
    store.load();
    file.holdWrites();
    let nested: Promise<void> | undefined;
    const update = store.save((current) => {
      nested ??= store.save({ theme: "light" });
      return { ...current, language: "de" };
    });
    const held = await file.nextHeldWrite();
    const during = store.save({ notificationsOnlyWhenNeeded: true });
    file.releaseWrites();
    held.resolve();
    if (nested === undefined) throw new Error("The update did not save the patch.");
    await Promise.all([update, nested, during]);
    const expected = { theme: "light", notificationsOnlyWhenNeeded: true, language: "de" };
    expect(decodePreferences(file.contents() ?? "")).toMatchObject(expected);
    expect(store.read()).toMatchObject(expected);
    expect(file.maxInFlight()).toBe(1);
  });
});

describe("appearance helpers", () => {
  it("derives code and terminal sizes from baseFontSize when custom sizes are unset", () => {
    expect(
      resolveAppearance({
        baseFontSize: 16,
        codeFontSize: null,
        terminalFontSize: null,
        codeWordBreak: false,
      }),
    ).toEqual({
      baseFontSize: 16,
      codeFontSize: 12,
      terminalFontSize: 10.5,
      codeWordBreak: false,
      isCodeFontSizeCustom: false,
      isTerminalFontSizeCustom: false,
    });

    expect(
      resolveAppearance({
        baseFontSize: 20,
        codeFontSize: null,
        terminalFontSize: null,
        codeWordBreak: true,
      }),
    ).toEqual({
      baseFontSize: 20,
      codeFontSize: 15,
      terminalFontSize: 13,
      codeWordBreak: true,
      isCodeFontSizeCustom: false,
      isTerminalFontSizeCustom: false,
    });
  });
});
