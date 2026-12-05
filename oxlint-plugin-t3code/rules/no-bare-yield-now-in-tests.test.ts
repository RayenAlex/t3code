import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-bare-yield-now-in-tests", {
  filename: "fixture.test.ts",
});

describe("t3code/no-bare-yield-now-in-tests", () => {
  rule.valid(
    "allows explicit Deferred synchronization in async tests",
    `
      import * as Deferred from "effect/Deferred";
      import * as Effect from "effect/Effect";
      export const run = Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        yield* Deferred.await(done);
      });
    `,
  );

  rule.invalid(
    "reports property access Effect.yieldNow in test files",
    `
      import * as Effect from "effect/Effect";
      export const run = Effect.gen(function* () {
        yield* Effect.yieldNow;
      });
    `,
    (output) => {
      assert.match(output, /Effect\.yieldNow/);
    },
  );

  rule.invalid(
    "reports call form Effect.yieldNow() in test files",
    `
      import * as Effect from "effect/Effect";
      export const run = Effect.gen(function* () {
        yield* Effect.yieldNow();
      });
    `,
  );
});
