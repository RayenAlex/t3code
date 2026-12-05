import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const MESSAGE =
  "Do not combine `allow-scripts` and `allow-same-origin` on an `<iframe>` sandbox attribute. An embedded document with both flags can escape its sandbox.";

function evaluateStaticString(node: unknown): Option.Option<string> {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr)) return Option.none();
  const value = expr.value;
  if (value.type === "Literal" && typeof value.value === "string") {
    return Option.some(value.value);
  }
  if (value.type === "TemplateLiteral" && value.expressions.length === 0) {
    return Option.some(value.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join(""));
  }
  if (value.type === "BinaryExpression" && value.operator === "+") {
    const left = evaluateStaticString(value.left);
    const right = evaluateStaticString(value.right);
    if (Option.isSome(left) && Option.isSome(right)) {
      return Option.some(left.value + right.value);
    }
    return Option.none();
  }
  if (value.type === "CallExpression" && value.callee.type === "MemberExpression") {
    const method = getPropertyName(value.callee.property);
    if (Option.isSome(method) && method.value === "join") {
      const target = unwrapExpression(value.callee.object);
      if (Option.isSome(target) && target.value.type === "ArrayExpression") {
        const separator =
          value.arguments.length === 0
            ? Option.some(",")
            : evaluateStaticString(value.arguments[0]);
        if (Option.isNone(separator)) return Option.none();
        const parts: Array<string> = [];
        for (const element of target.value.elements) {
          const evaluated = evaluateStaticString(element);
          if (Option.isNone(evaluated)) return Option.none();
          parts.push(evaluated.value);
        }
        return Option.some(parts.join(separator.value));
      }
    }
  }
  return Option.none();
}

function evaluateSandboxAttribute(attribute: ESTree.JSXAttribute): Option.Option<string> {
  if (attribute.value === null) return Option.none();
  if (attribute.value.type === "Literal" && typeof attribute.value.value === "string") {
    return Option.some(attribute.value.value);
  }
  if (attribute.value.type === "JSXExpressionContainer") {
    return evaluateStaticString(attribute.value.expression);
  }
  return Option.none();
}

function hasDangerousSandboxTokens(value: string): boolean {
  const tokens = new Set(
    value
      .trim()
      .toLowerCase()
      .split(/\s+/u)
      .filter((token) => token.length > 0),
  );
  return tokens.has("allow-scripts") && tokens.has("allow-same-origin");
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require inspectable iframe sandbox attributes and disallow unsafe combinations.",
    },
    schema: [],
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXIdentifier" || node.name.name !== "iframe") return;
        for (const attribute of node.attributes) {
          if (attribute.type === "JSXSpreadAttribute") {
            context.report({
              node: attribute,
              message:
                "Use explicit iframe attributes so its sandbox cannot be overridden by a spread.",
            });
            continue;
          }
          if (attribute.name.type !== "JSXIdentifier" || attribute.name.name !== "sandbox") {
            continue;
          }
          const evaluated = evaluateSandboxAttribute(attribute);
          if (Option.isNone(evaluated)) {
            context.report({
              node: attribute,
              message: "Use a static iframe sandbox so its isolation can be checked.",
            });
          } else if (hasDangerousSandboxTokens(evaluated.value)) {
            context.report({ node: attribute, message: MESSAGE });
          }
        }
      },
    };
  },
});
