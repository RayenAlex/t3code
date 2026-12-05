import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-same-origin-script-iframe", {
  filename: "panel.tsx",
});

describe("t3code/no-same-origin-script-iframe", () => {
  rule.valid(
    "allows opaque sandboxed iframes with scripts and forms",
    `
      export function Panel() {
        return <iframe src="https://example.invalid" sandbox="allow-scripts allow-forms" />;
      }
    `,
  );

  rule.valid(
    "allows same-origin sandboxed iframes without scripts",
    `
      export function Panel() {
        return <iframe src="https://example.invalid" sandbox="allow-same-origin allow-forms" />;
      }
    `,
  );

  rule.invalid(
    "reports literal sandbox combining allow-scripts and allow-same-origin",
    `
      export function Panel() {
        return <iframe src="/same-origin" sandbox="allow-scripts allow-forms allow-same-origin" />;
      }
    `,
    (output) => {
      assert.match(output, /allow-scripts.*allow-same-origin/);
    },
  );

  rule.invalid(
    "rejects dynamic sandbox flags with unverified sources",
    `
      export function Panel({ url, sandbox }) {
        return <iframe src={url} sandbox={sandbox} />;
      }
    `,
    (output) => {
      assert.match(output, /static iframe sandbox/);
    },
  );

  rule.invalid(
    "rejects an object spread that overrides the iframe sandbox",
    `
      export function Panel() {
        return <iframe sandbox="allow-scripts" {...{ sandbox: "allow-scripts allow-same-origin" }} />;
      }
    `,
    (output) => {
      assert.match(output, /explicit iframe attributes/);
    },
  );

  rule.invalid(
    "rejects an unknown spread even before an explicit iframe sandbox",
    `
      export function Panel({ props }) {
        return <iframe {...props} sandbox="allow-scripts" />;
      }
    `,
    (output) => {
      assert.match(output, /explicit iframe attributes/);
    },
  );

  rule.invalid(
    "reports template literal and array join sandbox combining both tokens",
    `
      export function Panel() {
        return (
          <>
            <iframe sandbox={\`ALLOW-SCRIPTS allow-same-origin\`} />
            <iframe sandbox={["allow-scripts", "allow-same-origin"].join(" ")} />
          </>
        );
      }
    `,
  );
});
