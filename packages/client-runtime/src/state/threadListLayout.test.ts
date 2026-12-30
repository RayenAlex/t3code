import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { mSource, type M } from "gt-i18n";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { editedThreadGroup, groupDraft, threadGroupEdits } from "../threadGroupEditor.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import { threadGroupEditTargets } from "./threadGroups.ts";
import { threadSearchMatchKey } from "./threadSearch.ts";
import { sortActiveThreadsByOrderKey } from "./threadSort.ts";
// Import through the same entry as the apps so threadList.ts initializes before threadListLayout.ts.
import {
  buildThreadListItems,
  buildThreadListRowItems,
  changeThreadSwipe,
  DEFAULT_THREAD_SWIPES,
  deriveHomeCardPlacements,
  filterHomeThreads,
  getThreadListOrderedSection,
  partitionThreadList,
  resolveHomeProjectFolderDot,
  resolveHomeThreadActivity,
  resolveProjectFolderDot,
  resolveThreadGroupHeadingAction,
  resolveThreadListRowStatus,
  resolveThreadSwipeButtons,
  threadGroupHeadingsEqual,
  threadListRowsAreEqual,
  threadTitleActions,
  type ThreadListItem,
  type ThreadListProjectFolder,
  type ThreadListProjectFolderListItem,
  type ThreadListThreadRow,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

it("offers the matching pin action in the title menu only for eligible threads", () => {
  const thread = active!;
  expect(threadTitleActions(thread, NOW)?.pin).toBe("pinThread");
  expect(threadTitleActions({ ...thread, pinnedAt: NOW }, NOW)?.pin).toBe("unpinThread");
  expect(threadTitleActions({ ...thread, archivedAt: NOW }, NOW)).toBeNull();
});

it("keeps flat project-folder rows in send order when threads share a hidden group", () => {
  const group = { id: "group-a", name: "Alpha" };
  const at = (minute: number) => `2026-06-01T00:0${minute}:00.000Z`;
  const thread = (id: string, sentAt: string, inGroup: boolean) => ({
    ...active!,
    id: ThreadId.make(id),
    createdAt: at(0),
    latestUserAuthoredMessageAt: sentAt,
    group: inGroup ? group : null,
  });
  const { activeThreads } = partitionThreadList({
    threads: [
      thread("older-grouped", at(1), true),
      thread("latest", at(3), false),
      thread("middle-grouped", at(2), true),
    ],
    now: NOW,
    sortActiveBySend: true,
    isWorking: () => false,
  });
  expect(activeThreads.map((row) => row.id)).toEqual(["latest", "middle-grouped", "older-grouped"]);
});

it("swaps Snooze into full swipe without promoting the second button when snooze is gated", () => {
  const swipes = changeThreadSwipe(DEFAULT_THREAD_SWIPES, "full", "snooze");
  expect(swipes).toEqual({ full: "snooze", secondary: "settle" });
  const defaults = { primary: "settle", secondary: "snooze" } as const;
  expect(resolveThreadSwipeButtons(defaults, swipes, active!, true, true)).toEqual({
    primary: "snooze",
    secondary: "settle",
  });
  const copy = changeThreadSwipe(swipes, "secondary", "copy-thread");
  const gated = { primary: "settle", secondary: null } as const;
  expect(resolveThreadSwipeButtons(gated, copy, active!, true, true)).toEqual({
    primary: null,
    secondary: "copy-thread",
  });
  expect(resolveThreadSwipeButtons(gated, copy, active!, false, true)).toEqual({
    primary: null,
    secondary: null,
  });
  const wake = { primary: "unsnooze", secondary: null } as const;
  expect(resolveThreadSwipeButtons(wake, swipes, active!, true, true)).toEqual(wake);
});

describe("buildThreadListItems", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "list-thread" ? row.item.thread.id : row.type))).toEqual(
      [
        pinned!.id,
        active!.id,
        "list-working-shelf",
        working!.id,
        "list-settled-shelf",
        settledOpen!.id,
      ],
    );
  });

  it("lays out collapsible group headings and shares snooze wake labels", () => {
    const groupA = { id: "group-a", name: "Alpha" };
    const icon = { kind: "lucide", name: "bug", color: "red" } as const;
    const groupB = { id: "group-b", name: "Beta" };
    const wakeAt = "2026-06-03T09:00:00.000Z";
    const threads = [
      {
        ...settledOther!,
        id: ThreadId.make("archived"),
        archivedAt: NOW,
        group: { ...groupA, icon: { ...icon, name: "star" } },
      },
      {
        ...settledOther!,
        id: ThreadId.make("hidden"),
        environmentId: EnvironmentId.make("hidden"),
        group: { ...groupA, icon },
      },
      { ...active!, group: groupA, pullRequests: working!.pullRequests },
      {
        ...working!,
        group: groupA,
        pullRequests: [...working!.pullRequests, ...pinned!.pullRequests],
      },
      { ...pinned!, pinnedAt: null, group: null },
      {
        ...settledOther!,
        id: settledOpen!.id,
        snoozedUntil: wakeAt,
        group: groupB,
      },
      {
        ...settledOther!,
        snoozedUntil: wakeAt,
        group: groupB,
      },
    ];
    const selectedKey = `${settledOpen!.environmentId}:${settledOpen!.id}`;
    const layout = buildThreadListItems({
      threads,
      environmentId: active!.environmentId,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
      selectedThreadKey: selectedKey,
      toggledGroupKeys: new Set([groupA.id]),
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      snoozedShelfExpanded: true,
      snoozeLabelNow: NOW,
    });

    const heading = layout.groupHeadings![0]!.heading;

    expect(heading.group.icon).toEqual(icon);
    expect(threadGroupEditTargets(threads, groupA.id).map((thread) => thread.id)).toEqual([
      "hidden",
      active!.id,
      working!.id,
    ]);
    const draft = groupDraft(groupA, threads);
    expect(editedThreadGroup({ ...draft, name: "Renamed" })?.icon).toEqual(icon);
    expect(editedThreadGroup({ ...draft, iconName: undefined })).toEqual(groupA);
    const live = { ...groupA, name: "Remote", icon: { ...icon, name: "star" } };
    const members = [{ ...active!, group: live }];
    expect(threadGroupEdits({ ...draft, name: "Local" }, members)[0]?.group).toEqual({
      ...live,
      name: "Local",
    });
    expect(threadGroupEdits({ ...draft, iconName: undefined }, members)[0]?.group).toEqual({
      id: groupA.id,
      name: live.name,
    });
    expect(threadGroupHeadingsEqual(heading, { ...heading, group: groupA })).toBe(false);
    expect(rows[0]).toMatchObject({ heading: { pullRequestCount: 2 } });
    // Active groupA is toggled collapsed (no selected thread -> 0 rows under its heading).
    // Snoozed groupB starts collapsed, keeping only the selected thread with groupEnd/groupActive.
    expect(
      rows.map((row) =>
        row.type === "list-group"
          ? `group:${row.heading.section}:${row.heading.group.id}:${row.heading.collapsed}:${row.sharedWakeLabelText !== undefined}`
          : row.type === "list-thread"
            ? `${row.item.thread.id}:end=${row.item.groupEnd === true}:active=${row.item.groupActive === true}:wake=${row.snoozeWakeLabelText !== undefined}:div=${row.showTrailingDivider}`
            : row.type,
      ),
    ).toEqual([
      "group:active:group-a:true:false",
      `${pinned!.id}:end=false:active=false:wake=false:div=false`,
      "list-snoozed-shelf",
      "group:snoozed:group-b:true:true",
      `${settledOpen!.id}:end=true:active=true:wake=false:div=false`,
    ]);
  });

  it("sorts pinned and active threads once per shell update for move order and layout", () => {
    const at = (minute: number) => `2026-06-01T${String(minute).padStart(2, "0")}:00:00.000Z`;
    // Only the section sorts read order keys here, so key reads count sort passes.
    const keyReads = { pinned: 0, active: 0 };
    const threads = Array.from({ length: 12 }, (_, index) =>
      Object.defineProperties(
        {
          ...active!,
          id: ThreadId.make(`thread-${index}`),
          createdAt: at(index),
          updatedAt: at(index),
          pinnedAt: index < 4 ? at(index) : null,
          settledOverride: index >= 9 ? ("settled" as const) : null,
        },
        {
          pinOrderKey: { get: () => (keyReads.pinned++, null) },
          activeOrderKey: { get: () => (keyReads.active++, null) },
        },
      ),
    );
    const shellUpdate = (input: typeof threads) => {
      keyReads.pinned = 0;
      keyReads.active = 0;
      const order = [
        ...getThreadListOrderedSection({ threads: input, section: "pinned", now: NOW }),
        ...getThreadListOrderedSection({ threads: input, section: "active", now: NOW }),
      ];
      const layout = buildThreadListItems({
        threads: input,
        environmentId: null,
        searchQuery: "",
        now: NOW,
      });
      return { order, layout, reads: { ...keyReads } };
    };
    shellUpdate(threads);
    const updated = threads.map((thread) =>
      thread.id === "thread-6" ? { ...thread, title: "Renamed" } : thread,
    );
    const { order, layout, reads } = shellUpdate(updated);
    keyReads.active = 0;
    sortActiveThreadsByOrderKey(updated.slice(4, 9), undefined, updated);
    expect(
      [reads.pinned, reads.active],
      "order key reads by pinned and active sorts for one shell update",
    ).toEqual([0, keyReads.active]);
    expect(layout.items.slice(0, order.length).map((item) => item.thread)).toEqual(order);
  });
});

it("runs a group heading's Pin and Snooze on the group's current threads", () => {
  const group = { id: "group-a", name: "Alpha" };
  const pinnedAt = "2026-06-01T00:00:00.000Z";
  const threads = [
    { ...pinned!, pinnedAt, group },
    { ...active!, group },
    // Pinned on a machine the list filters out: it would keep the group in Pinned.
    { ...settledOther!, environmentId: EnvironmentId.make("hidden"), pinnedAt, group },
  ];
  const headingIn = (environmentId: EnvironmentId | null, list = threads) =>
    buildThreadListItems({ threads: list, environmentId, searchQuery: "", now: NOW })
      .groupHeadings![0]!.heading;
  const ids = (plan: ReturnType<typeof resolveThreadGroupHeadingAction>) =>
    "threads" in plan ? [plan.kind, plan.threads.map((thread) => thread.id)] : [plan.kind];

  const pinnedHeading = headingIn(active!.environmentId);
  expect(pinnedHeading.section).toBe("pinned");
  expect(
    ids(
      resolveThreadGroupHeadingAction({ heading: pinnedHeading, action: "pin", threads, now: NOW }),
    ),
  ).toEqual(["unpin", [pinned!.id, settledOther!.id]]);

  const unpinned = threads.slice(0, 2).map((thread) => ({ ...thread, pinnedAt: null }));
  const activeHeading = headingIn(null, unpinned);
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "pin",
        threads: unpinned,
        now: NOW,
      }),
    ),
  ).toEqual(["pin", activeHeading.threadKeys.map((key) => key.split(":")[1])]);
  // A thread that left the group since the heading rendered is not changed.
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "settle",
        threads: [unpinned[0]!, { ...unpinned[1]!, group: null }],
        now: NOW,
      }),
    ),
  ).toEqual(["settle", [unpinned[0]!.id]]);
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, hasPendingApprovals: true }],
      now: NOW,
    }),
  ).toMatchObject({ kind: "cannot-snooze", thread: { id: active!.id } });
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, pendingGuestMessageCount: 1 }],
      now: NOW,
    }),
  ).toMatchObject({
    kind: "cannot-snooze",
    reason: "A guest sent this thread a message. Review it before snoozing the thread.",
  });
});

describe("buildThreadListRowItems time labels", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the clock and the shell's status on every build", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const ago = (clock: string) => `2026-06-01T${clock}:00.000Z`;
    const thread = {
      ...settledOther!,
      latestRun: null,
      runtime: null,
      settledAt: ago("22:30"),
      latestUserMessageAt: null,
      updatedAt: ago("23:55"),
    };
    const row = (
      shell: ThreadListItem["thread"],
      extra: Partial<ThreadListItem> = {},
    ): ThreadListItem => ({
      thread: shell,
      variant: "card",
      snoozed: false,
      pinned: false,
      wokeAt: null,
      isLast: false,
      ...extra,
    });
    const labels = (items: ReadonlyArray<ThreadListItem>, resolve: M = mSource) =>
      buildThreadListRowItems({ items, pendingTasks: [], resolve }).map((entry) =>
        entry.type === "list-thread" ? entry.timeLabel : entry.type,
      );

    expect(
      labels([
        row(thread),
        row(thread, { variant: "slim" }),
        row(thread, { variant: "slim", snoozed: true }),
        row(thread, { wokeAt: ago("23:59") }),
        row({ ...thread, updatedAt: "", createdAt: "bad" }),
      ]),
    ).toEqual(["5m", "1h", "5m", "", ""]);

    vi.setSystemTime(Date.parse(NOW) + 60_000);
    expect(labels([row(thread)])).toEqual(["6m"]);
    expect(labels([row(thread)], ((message) => `x${mSource(message)}`) as M)).toEqual(["x6m"]);
    expect(labels([row({ ...thread, hasPendingApprovals: true })])).toEqual([""]);
  });

  const tickRows = (minute: number, threads: ReadonlyArray<ThreadListItem["thread"]>) => {
    const now = `2026-06-02T00:${String(minute).padStart(2, "0")}:00.000Z`;
    vi.setSystemTime(Date.parse(now));
    const items = threads.map((thread): ThreadListItem => ({
      thread,
      variant: thread.settledAt === null ? "card" : "slim",
      snoozed: thread.snoozedUntil != null,
      pinned: false,
      wokeAt: null,
      isLast: false,
    }));
    return buildThreadListRowItems({
      items,
      pendingTasks: [],
      snoozeLabelNow: now,
    });
  };
  const invalidatedRows = (
    before: ReturnType<typeof tickRows>,
    after: ReturnType<typeof tickRows>,
  ) => after.filter((row, index) => !threadListRowsAreEqual(before[index]!, row)).length;

  it("keeps snoozable rows with unchanged labels equal across minute ticks", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const hoursAgo = (hours: number) =>
      `2026-06-01T${String(24 - hours).padStart(2, "0")}:00:00.000Z`;
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = Array.from({ length: 6 }, (_, index) => ({
      ...quiet,
      id: ThreadId.make(`quiet-${index}`),
      updatedAt: hoursAgo(2 + index),
      settledAt: index % 2 === 0 ? null : hoursAgo(3 + index),
    }));
    let previous = tickRows(0, threads);
    let invalidated = 0;
    for (let minute = 1; minute <= 10; minute += 1) {
      const next = tickRows(minute, threads);
      invalidated += invalidatedRows(previous, next);
      previous = next;
    }
    expect(invalidated, "rows invalidated by minute ticks with unchanged labels").toBe(0);
  });

  it("still invalidates rows whose time or wake label changes on a minute tick", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = [
      {
        ...quiet,
        id: ThreadId.make("recent"),
        settledAt: null,
        updatedAt: "2026-06-01T23:55:00.000Z",
      },
      {
        ...quiet,
        id: ThreadId.make("waking"),
        settledAt: null,
        updatedAt: "2026-06-01T20:00:00.000Z",
        snoozedUntil: "2026-06-02T00:05:00.000Z",
      },
    ];
    const before = tickRows(0, threads);
    const after = tickRows(1, threads);
    expect(
      after.map((row) =>
        row.type === "list-thread" ? [row.timeLabel, row.snoozeWakeLabelText] : [],
      ),
    ).toEqual([
      ["6m", undefined],
      ["", "4m"],
    ]);
    expect(
      before.map((row) => (row.type === "list-thread" ? row.snoozeWakeLabelText : "")),
    ).toEqual([undefined, "5m"]);
    expect(invalidatedRows(before, after)).toBe(2);
  });
});

describe("home compact project folders", () => {
  const nowMs = Date.parse(NOW);
  const envId = active!.environmentId;
  const projectA = ProjectId.make("project-a");
  const projectB = ProjectId.make("project-b");
  const projectC = ProjectId.make("project-c");
  const makeThread = (
    id: string,
    projectId: ProjectId,
    overrides: Partial<ThreadListItem["thread"]> = {},
  ): ThreadListItem["thread"] => ({
    ...active!,
    id: ThreadId.make(id),
    projectId,
    title: id,
    pinnedAt: null,
    settledOverride: null,
    snoozedUntil: null,
    latestRun: null,
    runtime: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingUserInputAt: null,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    blockedOnThreadWait: false,
    connectionPhase: undefined,
    remoteWorking: undefined,
    pendingBackgroundTasks: [],
    lastVisitedAt: "2026-06-01T23:00:00.000Z",
    latestUserMessageAt: "2026-06-01T20:00:00.000Z",
    latestUserAuthoredMessageAt: "2026-06-01T20:00:00.000Z",
    createdAt: "2026-05-01T00:00:00.000Z",
    updatedAt: "2026-06-01T20:00:00.000Z",
    source: { ...active!.source, pendingRuntimeRequest: null, latestRunQuiet: false },
    ...overrides,
  });
  const makeGroup = (key: string, projectId: ProjectId) => ({
    key,
    memberProjectRefs: [{ environmentId: envId, projectId }],
  });

  it("clusters adjacent collapsed folders, splits on expand, and re-clusters on collapse", () => {
    const groups = [makeGroup("a", projectA), makeGroup("b", projectB), makeGroup("c", projectC)];
    const threads = [
      makeThread("a-1", projectA),
      makeThread("b-1", projectB, { latestUserAuthoredMessageAt: "2026-06-01T21:00:00.000Z" }),
      makeThread("b-2", projectB, { latestUserAuthoredMessageAt: "2026-06-01T20:00:00.000Z" }),
      makeThread("c-1", projectC),
    ];
    const cardsOf = (collapsedKeys: ReadonlySet<string>) => {
      const layout = buildThreadListItems({
        threads,
        environmentId: envId,
        searchQuery: "",
        now: NOW,
        projectFolders: { groups, collapsedKeys, showAllKeys: new Set(), nowMs },
      });
      return buildThreadListRowItems({ ...layout, pendingTasks: [] }).map((row) =>
        row.type === "list-project-folder"
          ? [row.folderKey, row.card]
          : row.type === "list-thread"
            ? [row.item.thread.id, row.card]
            : [row.type, undefined],
      );
    };

    const allCollapsed = [
      ["a", { role: "top", dividerBefore: null, collapsedCluster: true }],
      ["b", { role: "middle", dividerBefore: "project", collapsedCluster: true }],
      ["c", { role: "bottom", dividerBefore: "project", collapsedCluster: true }],
    ];
    expect(cardsOf(new Set(["a", "b", "c"]))).toEqual(allCollapsed);
    expect(cardsOf(new Set(["a", "c"]))).toEqual([
      ["a", { role: "solo", dividerBefore: null, collapsedCluster: true }],
      ["b", { role: "top", dividerBefore: null, collapsedCluster: false }],
      ["b-1", { role: "middle", dividerBefore: "firstThread", collapsedCluster: false }],
      ["b-2", { role: "bottom", dividerBefore: "thread", collapsedCluster: false }],
      ["c", { role: "solo", dividerBefore: null, collapsedCluster: true }],
    ]);
    expect(cardsOf(new Set(["a", "b", "c"]))).toEqual(allCollapsed);

    expect(
      deriveHomeCardPlacements([
        { collapsed: false, rowCount: 0, hiddenCount: 0, canShowLess: false },
        { collapsed: false, rowCount: 6, hiddenCount: 2, canShowLess: false },
      ]),
    ).toEqual([
      {
        header: { role: "solo", dividerBefore: null, collapsedCluster: false },
        threads: [],
        more: null,
      },
      {
        header: { role: "top", dividerBefore: null, collapsedCluster: false },
        threads: [
          { role: "middle", dividerBefore: "firstThread", collapsedCluster: false },
          { role: "middle", dividerBefore: "thread", collapsedCluster: false },
          { role: "middle", dividerBefore: "thread", collapsedCluster: false },
          { role: "middle", dividerBefore: "thread", collapsedCluster: false },
          { role: "middle", dividerBefore: "thread", collapsedCluster: false },
          { role: "middle", dividerBefore: "thread", collapsedCluster: false },
        ],
        more: { role: "bottom", dividerBefore: "more", collapsedCluster: false },
      },
    ]);
  });

  it("does not merge a collapsed folder that retains the selected thread with adjacent collapsed folders", () => {
    const groups = [makeGroup("a", projectA), makeGroup("b", projectB), makeGroup("c", projectC)];
    const threads = [
      makeThread("a-1", projectA),
      makeThread("b-selected", projectB),
      makeThread("c-1", projectC),
    ];
    const layout = buildThreadListItems({
      threads,
      environmentId: envId,
      searchQuery: "",
      now: NOW,
      selectedThreadKey: `${envId}:b-selected`,
      projectFolders: {
        groups,
        collapsedKeys: new Set(["a", "b", "c"]),
        showAllKeys: new Set(),
        nowMs,
      },
    });
    const rows = buildThreadListRowItems({ ...layout, pendingTasks: [] });
    expect(
      rows.map((row) =>
        row.type === "list-project-folder"
          ? [row.folderKey, row.totalCount, row.hiddenCount, row.card]
          : row.type === "list-thread"
            ? [row.item.thread.id, row.card]
            : [row.type, undefined],
      ),
    ).toEqual([
      ["a", 1, 1, { role: "solo", dividerBefore: null, collapsedCluster: true }],
      ["b", 1, 0, { role: "top", dividerBefore: null, collapsedCluster: false }],
      ["b-selected", { role: "bottom", dividerBefore: "firstThread", collapsedCluster: false }],
      ["c", 1, 1, { role: "solo", dividerBefore: null, collapsedCluster: true }],
    ]);
  });

  it("flags attention past the preview limit, fast-filters waiting rows, and keeps search grouped with message matches", () => {
    const approvalAt = "2026-06-01T23:40:00.000Z";
    const approvalRequest = {
      id: RuntimeRequestId.make("req-approval"),
      kind: "command" as const,
      createdAt: DateTime.makeUnsafe(approvalAt),
    };
    const historyThreads = Array.from({ length: 6 }, (_, index) =>
      makeThread(`history-${index + 1}`, projectA, {
        latestUserAuthoredMessageAt: `2026-06-01T23:0${6 - index}:00.000Z`,
        latestUserMessageAt: `2026-05-20T00:00:00.000Z`,
        updatedAt: `2026-05-20T00:00:00.000Z`,
      }),
    );
    const waitingSeventh = makeThread("waiting-7", projectA, {
      title: "Deploy pipeline",
      latestUserAuthoredMessageAt: "2026-06-01T22:00:00.000Z",
      latestUserMessageAt: "2026-05-20T00:00:00.000Z",
      updatedAt: "2026-05-20T00:00:00.000Z",
      hasPendingApprovals: true,
      source: { ...active!.source, pendingRuntimeRequest: approvalRequest },
    });
    const pinnedThread = makeThread("pinned-row", projectA, { pinnedAt: NOW });
    const settledThread = makeThread("settled-row", projectA, { settledOverride: "settled" });
    const snoozedThread = makeThread("snoozed-row", projectA, {
      snoozedUntil: "2026-06-03T00:00:00.000Z",
    });
    const msgOnlyMatch = makeThread("msg-hit", projectB, {
      title: "Unrelated title",
      hasPendingApprovals: true,
      source: { ...active!.source, pendingRuntimeRequest: approvalRequest },
    });
    const threads = [
      ...historyThreads,
      waitingSeventh,
      pinnedThread,
      settledThread,
      snoozedThread,
      msgOnlyMatch,
    ];
    const groups = [makeGroup("a", projectA), makeGroup("b", projectB)];

    const collapsedAll = buildThreadListItems({
      threads,
      environmentId: envId,
      searchQuery: "",
      now: NOW,
      projectFolders: {
        groups,
        collapsedKeys: new Set(["a", "b"]),
        showAllKeys: new Set(),
        filter: "all",
        nowMs,
      },
    });
    expect(collapsedAll.projectFolders?.[0]).toMatchObject({
      key: "a",
      collapsed: true,
      dot: "attention",
      totalCount: 7,
      hiddenCount: 7,
    });
    expect(collapsedAll.homeThreadCounts).toEqual({
      all: 8,
      working: 0,
      waiting: 2,
      recent: 2,
    });

    const expandedWaiting = buildThreadListItems({
      threads,
      environmentId: envId,
      searchQuery: "",
      now: NOW,
      projectFolders: {
        groups,
        collapsedKeys: new Set(["a", "b"]),
        showAllKeys: new Set(),
        filter: "waiting",
        nowMs,
      },
    });
    expect(expandedWaiting.items.map((item) => item.thread.id)).toEqual(["waiting-7", "msg-hit"]);
    expect(expandedWaiting.homeThreadCounts).toEqual({
      all: 8,
      working: 0,
      waiting: 2,
      recent: 2,
    });
    expect(expandedWaiting.visibleProjectFolderKeys).toEqual(["a", "b"]);
    expect(expandedWaiting.snoozedCount).toBe(0);
    expect(expandedWaiting.settledCount).toBe(0);

    const tempCollapsed = buildThreadListItems({
      threads,
      environmentId: envId,
      searchQuery: "",
      now: NOW,
      projectFolders: {
        groups,
        collapsedKeys: new Set(),
        temporaryCollapsedKeys: new Set(["a"]),
        showAllKeys: new Set(),
        filter: "waiting",
        nowMs,
      },
    });
    expect(tempCollapsed.items.map((item) => item.thread.id)).toEqual(["msg-hit"]);
    expect(tempCollapsed.projectFolders?.[0]).toMatchObject({
      key: "a",
      collapsed: true,
      dot: "attention",
      totalCount: 1,
    });

    const msgKey = threadSearchMatchKey({
      environmentId: envId,
      threadId: ThreadId.make("msg-hit"),
    });
    const searched = buildThreadListItems({
      threads,
      environmentId: envId,
      searchQuery: "deploy",
      messageMatches: new Map([[msgKey, { leads: true }]]),
      now: NOW,
      projectFolders: {
        groups,
        collapsedKeys: new Set(["a", "b"]),
        showAllKeys: new Set(),
        filter: "waiting",
        nowMs,
      },
    });
    expect(searched.projectFolders?.map((folder) => folder.key)).toEqual(["a", "b"]);
    expect(searched.items.map((item) => item.thread.id)).toEqual(["waiting-7", "msg-hit"]);
    expect(searched.contentOnlyThreadKeys.has(msgKey)).toBe(true);
    expect(searched.homeThreadCounts).toEqual({
      all: 2,
      working: 0,
      waiting: 2,
      recent: 2,
    });
  });

  it("classifies all 13 statuses, 24h boundary, reliable waiting starts, home dot priority, and row equality", () => {
    const baseRuntime = {
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: null,
      lastError: null,
      lastErrorClass: null,
      lastErrorCode: null,
      updatedAt: "2026-06-01T23:59:00.000Z",
    };
    const userInputAt = "2026-06-01T23:50:00.000Z";
    const approvalAt = "2026-06-01T23:45:00.000Z";
    const statusSamples = [
      [
        "connecting",
        {
          runtime: { ...baseRuntime, status: "running" as const },
          connectionPhase: "connecting" as const,
        },
        null,
        null,
      ],
      [
        "reconnecting",
        {
          runtime: { ...baseRuntime, status: "running" as const },
          connectionPhase: "reconnecting" as const,
        },
        null,
        null,
      ],
      [
        "offline",
        {
          runtime: { ...baseRuntime, status: "running" as const },
          connectionPhase: "offline" as const,
        },
        null,
        null,
      ],
      [
        "approval",
        {
          hasPendingApprovals: true,
          source: {
            ...active!.source,
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("r-1"),
              kind: "command" as const,
              createdAt: DateTime.makeUnsafe(approvalAt),
            },
          },
        },
        "waiting",
        Date.parse(approvalAt),
      ],
      [
        "input",
        { hasPendingUserInput: true, pendingUserInputAt: userInputAt },
        "waiting",
        Date.parse(userInputAt),
      ],
      [
        "action",
        {
          hasPendingUserInput: true,
          pendingUserInputAt: userInputAt,
          pendingBackgroundTasks: [
            {
              ...active!.pendingBackgroundTasks[0]!,
              kind: "command" as const,
              needsUserAction: true,
              needsUserActionAt: userInputAt,
            },
          ],
        },
        "waiting",
        Date.parse(userInputAt),
      ],
      ["request", { pendingGuestMessageCount: 1 }, "waiting", null],
      ["preparing", { runtime: { ...baseRuntime, status: "preparing" as const } }, "working", null],
      ["working", { runtime: { ...baseRuntime, status: "running" as const } }, "working", null],
      [
        "waiting",
        {
          runtime: { ...baseRuntime, status: "idle" as const },
          latestRun: {
            runId: "run-1" as never,
            status: "completed" as const,
            requestedAt: "2026-06-01T23:00:00.000Z",
            startedAt: "2026-06-01T23:01:00.000Z",
            completedAt: null,
            assistantMessageId: null,
          },
        },
        "waiting",
        null,
      ],
      [
        "failed",
        {
          runtime: {
            ...baseRuntime,
            status: "failed" as const,
            lastErrorClass: "provider_error" as const,
          },
        },
        null,
        null,
      ],
      [
        "limited",
        {
          runtime: {
            ...baseRuntime,
            status: "failed" as const,
            lastErrorClass: "usage_limit" as const,
          },
        },
        "waiting",
        null,
      ],
      ["ready", {}, null, null],
    ] as const;

    for (const [expectedStatus, overrides, expectedTone, expectedWaitMs] of statusSamples) {
      const sample = makeThread(`status-${expectedStatus}`, projectA, overrides);
      expect(resolveThreadListRowStatus(sample)).toBe(expectedStatus);
      const activity = resolveHomeThreadActivity(sample, nowMs);
      expect(activity.tone).toBe(expectedTone);
      expect(activity.waitingSinceMs).toBe(expectedWaitMs);
    }

    const subagentApproval = makeThread("sub-approval", projectA, {
      pendingSubagentRequest: "approval",
      updatedAt: "2026-06-01T23:59:00.000Z",
    });
    expect(resolveHomeThreadActivity(subagentApproval, nowMs)).toMatchObject({
      tone: "waiting",
      waitingSinceMs: null,
    });

    const deniedAction = makeThread("denied-action", projectA, {
      lastVisitedAt: "2026-06-01T22:00:00.000Z",
      latestRun: {
        runId: "run-denied" as never,
        status: "completed",
        requestedAt: "2026-06-01T23:00:00.000Z",
        startedAt: "2026-06-01T23:00:00.000Z",
        completedAt: "2026-06-01T23:05:00.000Z",
        assistantMessageId: null,
      },
      source: { ...active!.source, latestRunPermissionDenied: true },
    });
    expect(resolveThreadListRowStatus(deniedAction)).toBe("action");
    expect(resolveHomeThreadActivity(deniedAction, nowMs).waitingSinceMs).toBeNull();

    const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
    const exactly24h = makeThread("exact-24h", projectA, {
      latestUserMessageAt: isoAt(nowMs - 86_400_000),
      updatedAt: isoAt(nowMs - 86_400_000),
    });
    const past24h = makeThread("past-24h", projectA, {
      latestUserMessageAt: isoAt(nowMs - 86_400_001),
      updatedAt: isoAt(nowMs - 86_400_001),
    });
    const invalidTs = makeThread("invalid-ts", projectA, {
      latestUserMessageAt: null,
      updatedAt: "invalid",
      createdAt: "invalid",
    });
    const activeOld = makeThread("active-old", projectA, {
      latestUserMessageAt: isoAt(nowMs - 10 * 86_400_000),
      updatedAt: isoAt(nowMs - 10 * 86_400_000),
      runtime: { ...baseRuntime, status: "running" },
    });
    expect(resolveHomeThreadActivity(exactly24h, nowMs).recent).toBe(true);
    expect(resolveHomeThreadActivity(past24h, nowMs).recent).toBe(false);
    expect(resolveHomeThreadActivity(invalidTs, nowMs).recent).toBe(false);
    expect(resolveHomeThreadActivity(activeOld, nowMs).recent).toBe(true);

    expect(filterHomeThreads([exactly24h, past24h, activeOld], "recent", nowMs).counts).toEqual({
      all: 3,
      working: 1,
      waiting: 0,
      recent: 2,
    });

    const failedThread = makeThread("dot-failed", projectA, {
      runtime: { ...baseRuntime, status: "failed", lastErrorClass: "provider_error" },
    });
    const workingThread = makeThread("dot-working", projectA, {
      runtime: { ...baseRuntime, status: "running" },
    });
    const waitingThread = makeThread("dot-waiting", projectA, {
      runtime: { ...baseRuntime, status: "idle" },
    });
    const unreadThread = makeThread("dot-unread", projectA, {
      lastVisitedAt: "2026-06-01T22:00:00.000Z",
      latestRun: {
        runId: "run-done" as never,
        status: "completed",
        requestedAt: "2026-06-01T23:00:00.000Z",
        startedAt: "2026-06-01T23:00:00.000Z",
        completedAt: "2026-06-01T23:10:00.000Z",
        assistantMessageId: null,
      },
    });
    expect(resolveProjectFolderDot([failedThread, workingThread, waitingThread])).toBe("failed");
    expect(resolveHomeProjectFolderDot([failedThread, waitingThread])).toBe("attention");
    expect(resolveHomeProjectFolderDot([failedThread, workingThread])).toBe("working");
    expect(resolveHomeProjectFolderDot([failedThread, unreadThread])).toBe("failed");
    expect(resolveHomeProjectFolderDot([unreadThread])).toBe("unread");
    expect(resolveHomeProjectFolderDot([makeThread("dot-clean", projectA)])).toBeNull();

    const legacyFolders: readonly ThreadListProjectFolder[] = buildThreadListItems({
      threads: [failedThread, workingThread],
      environmentId: envId,
      searchQuery: "",
      now: NOW,
      projectFolders: {
        groups: [makeGroup("a", projectA)],
        collapsedKeys: new Set(["a"]),
        showAllKeys: new Set(),
        useHomeFolderStyling: false,
        nowMs,
      },
    }).projectFolders!;
    expect(legacyFolders[0]?.dot).toBe("failed");

    const folderRow: ThreadListProjectFolderListItem = {
      type: "list-project-folder",
      key: "list-project-folder:a",
      folderKey: "a",
      collapsed: true,
      hiddenCount: 2,
      totalCount: 2,
      dot: "working",
      disabled: false,
      environmentLabel: "Mac",
      card: { role: "solo", dividerBefore: null, collapsedCluster: true },
    };
    expect(
      threadListRowsAreEqual(folderRow, {
        ...folderRow,
        card: { role: "solo", dividerBefore: null, collapsedCluster: true },
      }),
    ).toBe(true);
    expect(threadListRowsAreEqual(folderRow, { ...folderRow, totalCount: 3 })).toBe(false);
    expect(threadListRowsAreEqual(folderRow, { ...folderRow, environmentLabel: "Linux" })).toBe(
      false,
    );
    expect(
      threadListRowsAreEqual(folderRow, {
        ...folderRow,
        card: { role: "top", dividerBefore: null, collapsedCluster: true },
      }),
    ).toBe(false);
    expect(
      threadListRowsAreEqual(folderRow, {
        ...folderRow,
        card: { role: "solo", dividerBefore: "project", collapsedCluster: true },
      }),
    ).toBe(false);
    expect(
      threadListRowsAreEqual(folderRow, {
        ...folderRow,
        card: { role: "solo", dividerBefore: null, collapsedCluster: false },
      }),
    ).toBe(false);

    const threadRow: ThreadListThreadRow = {
      type: "list-thread",
      key: `list-thread:${envId}:row`,
      item: {
        thread: exactly24h,
        variant: "folder",
        snoozed: false,
        pinned: false,
        wokeAt: null,
        isLast: true,
      },
      snoozeWakeLabelText: undefined,
      timeLabel: "1d",
      showTrailingDivider: false,
      hasQueuedMessages: false,
      reorderSupported: false,
      canMoveUp: false,
      canMoveDown: false,
      card: { role: "bottom", dividerBefore: "firstThread", collapsedCluster: false },
      homeActivity: { tone: null, recent: true, waitingSinceMs: null },
    };
    expect(
      threadListRowsAreEqual(threadRow, {
        ...threadRow,
        card: { role: "bottom", dividerBefore: "firstThread", collapsedCluster: false },
        homeActivity: { tone: null, recent: true, waitingSinceMs: null },
      }),
    ).toBe(true);
    expect(
      threadListRowsAreEqual(threadRow, {
        ...threadRow,
        homeActivity: { tone: "waiting", recent: true, waitingSinceMs: null },
      }),
    ).toBe(false);
    expect(
      threadListRowsAreEqual(threadRow, {
        ...threadRow,
        homeActivity: { tone: null, recent: false, waitingSinceMs: null },
      }),
    ).toBe(false);
    expect(
      threadListRowsAreEqual(threadRow, {
        ...threadRow,
        homeActivity: { tone: null, recent: true, waitingSinceMs: nowMs },
      }),
    ).toBe(false);
    expect(
      threadListRowsAreEqual(threadRow, {
        ...threadRow,
        card: { role: "middle", dividerBefore: "firstThread", collapsedCluster: false },
      }),
    ).toBe(false);
  });

  it("keeps snoozed and settled search matches aligned with shelf expanded state", () => {
    const snoozedMatch = makeThread("snoozed-hit", projectA, {
      title: "Alpha snoozed",
      snoozedUntil: "2026-06-03T00:00:00.000Z",
    });
    const settledMatch = makeThread("settled-hit", projectA, {
      title: "Alpha settled",
      settledOverride: "settled",
    });
    const runSearch = (expanded: boolean) => {
      const layout = buildThreadListItems({
        threads: [snoozedMatch, settledMatch],
        environmentId: envId,
        searchQuery: "alpha",
        now: NOW,
        snoozedShelfExpanded: expanded,
        settledShelfExpanded: expanded,
        projectFolders: {
          groups: [makeGroup("a", projectA)],
          collapsedKeys: new Set(),
          showAllKeys: new Set(),
          filter: "all",
          nowMs,
        },
      });
      const rows = buildThreadListRowItems({
        ...layout,
        pendingTasks: [],
        snoozedShelfExpanded: expanded,
        settledShelfExpanded: expanded,
      });
      return { layout, rows };
    };

    const collapsed = runSearch(false);
    expect(collapsed.layout.snoozedCount).toBe(1);
    expect(collapsed.layout.settledCount).toBe(1);
    expect(collapsed.layout.items).toEqual([]);
    expect(
      collapsed.rows.map((row) =>
        row.type === "list-thread"
          ? row.item.thread.id
          : row.type === "list-snoozed-shelf" || row.type === "list-settled-shelf"
            ? [row.type, row.count, row.expanded]
            : row.type,
      ),
    ).toEqual([
      ["list-snoozed-shelf", 1, false],
      ["list-settled-shelf", 1, false],
    ]);

    const expanded = runSearch(true);
    expect(expanded.layout.snoozedCount).toBe(1);
    expect(expanded.layout.settledCount).toBe(1);
    expect(
      expanded.rows.map((row) =>
        row.type === "list-thread"
          ? row.item.thread.id
          : row.type === "list-snoozed-shelf" || row.type === "list-settled-shelf"
            ? [row.type, row.count, row.expanded]
            : row.type,
      ),
    ).toEqual([
      ["list-snoozed-shelf", 1, true],
      "snoozed-hit",
      ["list-settled-shelf", 1, true],
      "settled-hit",
    ]);
  });
});
