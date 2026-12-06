import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { PROJECT_MEMORY_MAX_PAGE_LIMIT } from "./projectMemory.ts";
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
  });
});
