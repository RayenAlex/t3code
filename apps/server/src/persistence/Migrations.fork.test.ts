import { describe, expect, it } from "@effect/vitest";
import {
  LATEST_DEADLINE_BREAKING_MIGRATION_ID,
  LONG_MIGRATION_IDS,
  PREFETCH_MIGRATION_IDS,
  PREFETCH_MIGRATION_NAMES,
  migrationIdByName,
  migrationManifest,
} from "./Migrations.ts";

const nameById = new Map<number, string>(migrationManifest);

describe("fork migration name-resolved ids", () => {
  it("resolves LATEST_DEADLINE_BREAKING_MIGRATION_ID to TurnItemFoldPlanningIndexes", () => {
    expect(nameById.get(LATEST_DEADLINE_BREAKING_MIGRATION_ID)).toBe("TurnItemFoldPlanningIndexes");
    expect(LATEST_DEADLINE_BREAKING_MIGRATION_ID).toBe(145);
    expect(LATEST_DEADLINE_BREAKING_MIGRATION_ID).toBe(
      migrationIdByName("TurnItemFoldPlanningIndexes"),
    );
  });

  it("resolves prefetch trigger ids to the upstream large-index migrations", () => {
    expect(PREFETCH_MIGRATION_NAMES).toEqual([
      "TurnItemFoldPlanningIndexes",
      "HomeWidgetInlineWorkOutput",
      "RunUpdatedEventIndex",
      "FewerEventIndexWrites",
    ]);
    expect(PREFETCH_MIGRATION_IDS.size).toBe(4);
    expect([...PREFETCH_MIGRATION_IDS].toSorted((a, b) => a - b)).toEqual([145, 156, 160, 195]);
    expect(
      [...PREFETCH_MIGRATION_IDS]
        .map((id) => nameById.get(id))
        .toSorted((a, b) => (a ?? "").localeCompare(b ?? "")),
    ).toEqual([
      "FewerEventIndexWrites",
      "HomeWidgetInlineWorkOutput",
      "RunUpdatedEventIndex",
      "TurnItemFoldPlanningIndexes",
    ]);
  });

  it("keeps LONG_MIGRATION_IDS aligned with every upstream long migration by name", () => {
    const expectedNames = [
      "ThreadSnapshotWindowIndexes",
      "ThreadFailureLookupIndex",
      "CanonicalizeThreadPullRequestLinks",
      "RepairClientSettlementTimestamps",
      "ShellStopRequestIndex",
      "ThreadMessageSearch",
      "WaitingLinkRequestIndex",
      "ActiveTurnItemIndexes",
      "ProjectionMessageSearchText",
      "TurnItemConversationIndex",
      "TurnItemCounts",
      "QueuedTurnInputIndex",
      "TurnItemTypeStatusIndex",
      "QueuedTurnInputIndexJsonValid",
      "TurnItemMessageOrdinalIndex",
      "TurnItemInlineWorkOutput",
      "BackgroundRecoveryIndexes",
      "CleanMessageSearchIndex",
      "StripStoredToolOutputImageBytes",
      "RefreshLinkLabelSearchText",
      "TurnItemFoldPlanningIndexes",
      "HomeWidgetInlineWorkOutput",
      "RunUpdatedEventIndex",
      "TimelineHistoryReadIndexes",
      "ThreadMessageCjkSearch",
      "ProviderTurnUsageIndex",
      "TurnPlanningIndexes",
      "RefreshEscapeSearchText",
      "LatestAuthoredMessageIndex",
      "FewerEventIndexWrites",
      "ResumingMessageIndex",
      "RefreshMultilineInlineCodeSearchText",
    ];
    expect(expectedNames.length).toBe(32);
    expect(LONG_MIGRATION_IDS.size).toBe(expectedNames.length);
    const resolvedNames = [...LONG_MIGRATION_IDS].map((id) => nameById.get(id));
    expect(resolvedNames.toSorted()).toEqual(expectedNames.toSorted());
    expect([...LONG_MIGRATION_IDS].toSorted((a, b) => a - b)).toEqual([
      60, 62, 64, 66, 68, 69, 72, 73, 81, 82, 85, 86, 88, 92, 94, 95, 99, 130, 135, 139, 145, 156,
      160, 168, 170, 172, 175, 189, 194, 195, 196, 198,
    ]);
  });

  it("throws immediately for a missing migration name", () => {
    expect(() => migrationIdByName("NonExistentMigrationForForkTest")).toThrow(
      /NonExistentMigrationForForkTest/u,
    );
  });
});
