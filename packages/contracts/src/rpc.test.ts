import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AuthSourceControlWriteScope } from "./auth.ts";
import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import { ProjectId, RunId, ThreadId } from "./baseSchemas.ts";
import { CLIENT_GUARDED_RPC_SCOPES } from "./clientRpcPermissions.ts";
import { GIT_FAILURE_REASON_DETAILS, GitCommandError } from "./git.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import {
  PROJECT_MEMORY_MAX_PAGE_LIMIT,
  ProjectMemoryEntryId,
  ProjectMemoryEvent,
  parseProjectMemorySnapshotEntryPreviews,
} from "./projectMemory.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

describe("WebSocket RPC contracts", () => {
  it("only accepts asset and upload URLs on their own server routes", () => {
    const decodeAsset = Schema.decodeUnknownExit(AssetCreateUrlResult);
    const decodeUpload = Schema.decodeUnknownExit(AttachmentCreateUploadUrlResult);
    const expiresAt = 10_000;

    expect(
      Exit.isSuccess(
        decodeAsset({ relativeUrl: "/api/assets/token.sig/my%20file.png", expiresAt }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUpload({
          relativeUrl: "/api/attachments/upload/token.sig",
          expiresAt,
          attachmentId: "attachment",
        }),
      ),
    ).toBe(true);

    for (const relativeUrl of [
      "data:text/plain,hello",
      "file:///tmp/document",
      "https://other.example/document",
      "//other.example/document",
      "/api/assets/token/../../../other",
    ]) {
      expect(Exit.isFailure(decodeAsset({ relativeUrl, expiresAt }))).toBe(true);
      expect(
        Exit.isFailure(decodeUpload({ relativeUrl, expiresAt, attachmentId: "attachment" })),
      ).toBe(true);
    }
  });

  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
  });

  it("lets the server pick a new worktree's folder", () => {
    const createWorktree = WsRpcGroup.requests.get(WS_METHODS.vcsCreateWorktree);
    if (createWorktree === undefined) throw new Error("vcs.createWorktree is not registered");
    const decode = Schema.decodeUnknownExit(createWorktree.payloadSchema);
    const request = { cwd: "/repo", refName: "main", newRefName: "feature/x" };

    expect(Exit.isSuccess(decode({ ...request, path: null }))).toBe(true);
    expect(Exit.isFailure(decode({ ...request, path: "/repo/.git/hooks" }))).toBe(true);
  });

  it("registers bounded project memory RPCs in WsRpcGroup", () => {
    const methods = [
      WS_METHODS.projectMemoryGetSummary,
      WS_METHODS.projectMemoryListEntries,
      WS_METHODS.projectMemoryGetFrozenSnapshot,
      WS_METHODS.projectMemorySetMode,
      WS_METHODS.projectMemoryArchiveEntry,
      WS_METHODS.projectMemoryRestoreEntry,
      WS_METHODS.projectMemoryClear,
      WS_METHODS.projectMemoryRestoreCleared,
      WS_METHODS.projectMemoryPurge,
      WS_METHODS.projectMemoryExportMarkdown,
      WS_METHODS.projectMemoryImportMarkdown,
      WS_METHODS.projectMemorySubscribeEvents,
    ] as const;
    for (const method of methods) {
      expect(WsRpcGroup.requests.has(method)).toBe(true);
    }

    const listEntries = WsRpcGroup.requests.get(WS_METHODS.projectMemoryListEntries);
    if (listEntries === undefined) throw new Error("projectMemory.listEntries is not registered");
    const decodeList = Schema.decodeUnknownExit(listEntries.payloadSchema);
    expect(
      Exit.isSuccess(decodeList({ projectId: "project-1", limit: PROJECT_MEMORY_MAX_PAGE_LIMIT })),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeList({ projectId: "project-1", limit: PROJECT_MEMORY_MAX_PAGE_LIMIT + 1 }),
      ),
    ).toBe(true);

    const decodeEvent = Schema.decodeUnknownExit(ProjectMemoryEvent);
    expect(
      Exit.isSuccess(
        decodeEvent({
          type: "capture_applied",
          projectId: ProjectId.make("project-1"),
          threadId: ThreadId.make("thread-1"),
          runId: RunId.make("run-1"),
          revision: 2,
          generation: 0,
          activeCount: 4,
          addedCount: 1,
          entries: [
            {
              id: ProjectMemoryEntryId.make("pm_1"),
              category: "DECISIONS",
              title: "Use PubSub for live refresh",
            },
          ],
          categoryCounts: { DECISIONS: 1, LESSONS: 0, INDEX: 0 },
          appliedAt: "2026-01-01T00:00:00.000Z",
        }),
      ),
    ).toBe(true);

    const previews = parseProjectMemorySnapshotEntryPreviews(
      [
        `<project-memory untrusted="true" project-id="p1" revision="2" generation="0">`,
        "## DECISIONS",
        "- [pm_1] Use SQLite &lt;v2&gt; &amp; JSON (tags: db | files: apps/server/src/db.ts)",
        "  Details line",
        "- [pm_2] [pinned] Route guard (v2) (files: apps/web/src/routes/(settings)/index.tsx, src/(auth)/login.ts:12)",
        "- [pm_3] [pinned] Keep &lt;raw&gt; (v3) (tags: ui | files: src/a/(b/(c))/d.ts) [collapsed]",
        "- [pme_rock&amp;roll] Unmatched open paren path (files: src/unmatched(.ts)",
        "- [pm_6] Unmatched close paren path (tags: db | files: src/unmatched).ts) [collapsed]",
        "- [pm_7] Mixed unmatched paths (files: src/unmatched(.ts, src/unmatched).ts, src/(auth)/login.ts)",
        "## LESSONS",
        "- [pm_4] Keep animations finite",
        "  Body",
        "- [pm_5] Mention (tags: fake) (note)",
        "</project-memory>",
      ].join("\n"),
    );
    expect(previews).toEqual([
      { id: "pm_1", category: "DECISIONS", title: "Use SQLite <v2> & JSON" },
      { id: "pm_2", category: "DECISIONS", title: "Route guard (v2)" },
      { id: "pm_3", category: "DECISIONS", title: "Keep <raw> (v3)" },
      { id: "pme_rock&roll", category: "DECISIONS", title: "Unmatched open paren path" },
      { id: "pm_6", category: "DECISIONS", title: "Unmatched close paren path" },
      { id: "pm_7", category: "DECISIONS", title: "Mixed unmatched paths" },
      { id: "pm_4", category: "LESSONS", title: "Keep animations finite" },
      { id: "pm_5", category: "LESSONS", title: "Mention (tags: fake) (note)" },
    ]);

    const v2Previews = parseProjectMemorySnapshotEntryPreviews(
      [
        `<project-memory untrusted="true" format="v2" project-id="p1" revision="3" generation="0">`,
        "## DECISIONS",
        "- [pm_v2_1] Parser note (tags: example) ends here)",
        "  Body text",
        "- [pm_v2_2] [pinned] File path with label",
        "  [collapsed]",
        "- [pm_v2_3] Review steps [collapsed]",
        "  (tags: draft)",
        "  Expanded body text",
        "</project-memory>",
      ].join("\n"),
    );
    expect(v2Previews).toEqual([
      { id: "pm_v2_1", category: "DECISIONS", title: "Parser note (tags: example) ends here)" },
      { id: "pm_v2_2", category: "DECISIONS", title: "File path with label" },
      { id: "pm_v2_3", category: "DECISIONS", title: "Review steps [collapsed]" },
    ]);
  });

  it("keeps GitCommandError and remoteAuth RPC contracts forward-compatible and scope-guarded", () => {
    const decodeGitError = Schema.decodeUnknownSync(GitCommandError);
    const legacyDecoded = decodeGitError({
      _tag: "GitCommandError",
      operation: "git.push",
      command: "git push",
      cwd: "/repo",
      reason: "authentication_failed",
      detail: GIT_FAILURE_REASON_DETAILS.authentication_failed!,
    });
    expect(legacyDecoded.remoteAuth).toBeUndefined();
    expect(legacyDecoded.detail).not.toContain("stderr");

    const futureUnknownDecoded = decodeGitError({
      _tag: "GitCommandError",
      operation: "git.push",
      command: "git push",
      cwd: "/repo",
      reason: "authentication_failed",
      detail: GIT_FAILURE_REASON_DETAILS.authentication_failed!,
      remoteAuth: {
        category: "future_mfa_category",
        subReason: "future_device_flow",
        transport: "https",
        host: "github.com",
        displayRemoteUrl: "https://github.com/org/repo.git",
        providerHint: "github",
        isPlaintextHttp: false,
        helperState: "trusted_available",
        helperScope: "host",
        canRetryWithCredentials: true,
        canSwitchAccount: true,
      },
    });
    expect(futureUnknownDecoded.remoteAuth).toBeUndefined();
    expect(GIT_FAILURE_REASON_DETAILS.remote_unreachable).toBeTruthy();

    expect(WsRpcGroup.requests.has(WS_METHODS.gitRemoteAuthResume)).toBe(true);
    expect(WsRpcGroup.requests.has(WS_METHODS.gitRemoteAuthCancel)).toBe(true);
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.gitRemoteAuthResume]).toBe(
      AuthSourceControlWriteScope,
    );
    expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.gitRemoteAuthCancel]).toBe(
      AuthSourceControlWriteScope,
    );
  });
});
