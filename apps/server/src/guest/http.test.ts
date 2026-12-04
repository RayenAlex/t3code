import * as NodeServices from "@effect/platform-node/NodeServices";
import { GUEST_MESSAGE_MAX_LENGTH } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { HttpServerRequest } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";
import { readSubmission } from "./http.ts";

it.effect("keeps a JSON file a guest attaches as a file, not a form field", () =>
  Effect.gen(function* () {
    const form = new FormData();
    form.append("shareId", "share-1");
    form.append("text", "");
    form.append("file", new File(['{"a":1}'], "data.json", { type: "application/json" }));
    const request = HttpServerRequest.fromWeb(
      new Request("http://localhost/api/guest/messages?share=share-1", {
        method: "POST",
        body: form,
      }),
    );
    const submission = yield* readSubmission.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    );
    assert.deepEqual(
      submission?.uploads.map((upload) => [upload.name, upload.contentType]),
      [["data.json", "application/json"]],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps a multi-line form message within the length limit as the guest typed it", () =>
  Effect.gen(function* () {
    // At the limit with LF, over it once each line break is counted as CRLF.
    const lines = Array.from({ length: 50 }, () => "x".repeat(79));
    const text = lines.join("\n").padEnd(GUEST_MESSAGE_MAX_LENGTH, "x");
    const form = new FormData();
    form.append("shareId", "share-1");
    form.append("text", text);
    const request = HttpServerRequest.fromWeb(
      new Request("http://localhost/api/guest/messages?share=share-1", {
        method: "POST",
        body: form,
      }),
    );
    const submission = yield* readSubmission.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    );
    assert.strictEqual(submission?.fields.text, text);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "rejects protected spreadsheets immediately post-parse when safeData.enabled is true",
  () =>
    Effect.gen(function* () {
      const form = new FormData();
      form.append("shareId", "share-1");
      form.append("text", "here is the sheet");
      form.append(
        "file",
        new File(["xlsx-bytes"], "salary.xlsx", {
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        }),
      );
      const request = HttpServerRequest.fromWeb(
        new Request("http://localhost/api/guest/messages?share=share-1", {
          method: "POST",
          body: form,
        }),
      );
      const result = yield* Effect.exit(
        readSubmission.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request)),
      );
      assert.isTrue(Exit.isFailure(result));
      if (Exit.isFailure(result)) {
        assert.include(String(result.cause), "safe_data_required");
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          NodeServices.layer,
          ServerSettings.layerTest({
            safeData: {
              enabled: true,
              defaultTier: "L1",
              blockProtectedSpreadsheets: true,
              daemonEndpoint: "",
              daemonCommand: "",
              daemonDataDir: "",
              daemonPort: null,
              autoStartDaemon: false,
            },
          }),
        ),
      ),
    ),
);
