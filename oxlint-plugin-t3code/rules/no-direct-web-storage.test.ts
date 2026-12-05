import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-direct-web-storage", {
  filename: "dockStore.ts",
});

describe("t3code/no-direct-web-storage", () => {
  rule.valid(
    "allows useLocalStorage helpers and non-global property names",
    `
      import { getLocalStorageItem } from "../../hooks/useLocalStorage";
      const store = { localStorage: null };
      export function read(storage: Storage | null) {
        return storage?.getItem("k") ?? getLocalStorageItem("k", {} as never) ?? store.localStorage;
      }
    `,
  );

  rule.invalid(
    "flags bare localStorage access",
    `export const value = localStorage.getItem("k");`,
    (output) => {
      assert.match(output, /useLocalStorage\.ts/);
    },
  );

  rule.invalid(
    "flags bare sessionStorage access",
    `sessionStorage.setItem("k", "v");`,
    (output) => {
      assert.match(output, /useLocalStorage\.ts/);
    },
  );

  rule.invalid(
    "flags window, globalThis, and self property accesses and destructuring",
    `
      export const a = globalThis.localStorage?.getItem("k");
      export const b = window["sessionStorage"];
      export const { localStorage: ls } = window;
    `,
    (output) => {
      assert.strictEqual(output.match(/t3code\(no-direct-web-storage\)/g)?.length, 3);
    },
  );
});
