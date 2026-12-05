import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const WEB_STORAGE_GLOBALS = new Set(["localStorage", "sessionStorage"]);
const GLOBAL_CONTAINERS = new Set(["window", "globalThis", "self"]);

const MESSAGE =
  "Use apps/web/src/hooks/useLocalStorage.ts helpers instead of accessing localStorage or sessionStorage directly.";

function isGlobalContainer(node: unknown): boolean {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr) || expr.value.type !== "Identifier") return false;
  return GLOBAL_CONTAINERS.has(expr.value.name);
}

function isNonReferenceIdentifier(node: { readonly parent?: ESTree.Node | null }): boolean {
  const parent = node.parent;
  if (!parent) return false;
  switch (parent.type) {
    case "MemberExpression":
      return parent.property === node && !parent.computed;
    case "Property":
      return parent.key === node && !parent.computed;
    case "VariableDeclarator":
      return parent.id === node;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      return parent.id === node || parent.params.includes(node as never);
    case "RestElement":
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
    case "ExportSpecifier":
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
    case "MethodDefinition":
    case "PropertyDefinition":
    case "TSPropertySignature":
    case "TSTypeAliasDeclaration":
    case "TSInterfaceDeclaration":
    case "TSTypeParameter":
      return true;
    default:
      return false;
  }
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow direct localStorage and sessionStorage accesses in Custom Dock modules; reuse useLocalStorage.ts helpers instead.",
    },
    schema: [],
  },
  create(context) {
    return {
      Identifier(node) {
        if (!WEB_STORAGE_GLOBALS.has(node.name)) return;
        if (isNonReferenceIdentifier(node)) return;
        context.report({ node, message: MESSAGE });
      },
      MemberExpression(node) {
        const property = getPropertyName(node.property);
        if (Option.isNone(property) || !WEB_STORAGE_GLOBALS.has(property.value)) return;
        if (!isGlobalContainer(node.object)) return;
        context.report({ node, message: MESSAGE });
      },
      ObjectPattern(node) {
        if (node.parent.type !== "VariableDeclarator" || !isGlobalContainer(node.parent.init)) {
          return;
        }
        for (const property of node.properties) {
          if (property.type !== "Property") continue;
          if (property.computed && property.key.type !== "Literal") continue;
          const name = getPropertyName(property.key);
          if (Option.isNone(name) || !WEB_STORAGE_GLOBALS.has(name.value)) continue;
          if (isIdentifier(Option.some(property.key), name.value) || property.computed) {
            context.report({ node: property, message: MESSAGE });
          }
        }
      },
    };
  },
});
