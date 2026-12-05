import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const MESSAGE =
  "Avoid bare `Effect.yieldNow` in async tests. Await an explicit `Deferred`, `Queue`, `Stream`, or completion signal instead.";

function isEffectYieldNow(node: ESTree.MemberExpression): boolean {
  const object = unwrapExpression(node.object);
  const property = getPropertyName(node.property);
  return (
    Option.isSome(object) &&
    object.value.type === "Identifier" &&
    object.value.name === "Effect" &&
    Option.isSome(property) &&
    property.value === "yieldNow"
  );
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow bare Effect.yieldNow synchronization in scoped async tests; await explicit completion signals instead.",
    },
    schema: [],
  },
  create(context) {
    if (!TEST_FILE_PATTERN.test(context.filename)) return {};
    return {
      MemberExpression(node) {
        if (!isEffectYieldNow(node)) return;
        context.report({ node, message: MESSAGE });
      },
    };
  },
});
