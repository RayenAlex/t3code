// @effect-diagnostics nodeBuiltinImport:off -- Derive catalogue identities from routing configuration, never credentials.
import * as NodeCrypto from "node:crypto";
import type { RelayConfig, RelayRole, RelayTarget } from "./RelayConfig.ts";
import { record } from "./RelayPolicy.ts";

const roles = ["planner", "executor"] as const;

export function makeRelayCatalogue(config: RelayConfig) {
  const identity = NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify(
        roles.map((role) => {
          const target = config[role];
          return target.source === "external"
            ? [target.source, target.baseUrl, target.model, target.wireApi, target.effort]
            : [target.source, target.model];
        }),
      ),
    )
    .digest("hex")
    .slice(0, 20);
  const ids = {
    planner: `t3-agy-relay-${identity}-planner`,
    executor: `t3-agy-relay-${identity}-executor`,
  };
  let slots: Record<RelayRole, string> | undefined;
  let ready = false;
  let officialSlots = new Set<string>();
  const markers = roles.flatMap((role) => {
    const target = config[role];
    if (target.source !== "external") return [];
    const url = new URL(target.baseUrl);
    return [
      url.origin,
      ...(url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]"
        ? []
        : [url.hostname]),
    ];
  });

  const catalogueEntry = (target: RelayTarget, officialModels: Record<string, unknown>) => {
    if (target.source === "external") return { maxTokens: 128000, maxOutputTokens: 16000 };
    if (!Object.hasOwn(officialModels, target.model))
      throw new Error("The Google model is not in this account's catalogue.");
    const model = record(officialModels[target.model]);
    // Nested Orchestrator presets could select another model that was not configured here.
    if (!model || record(record(model.modelExperiments)?.experiments)?.["plan-execute-config"]) {
      throw new Error("Choose a standalone Google model for the relay role.");
    }
    return {
      maxTokens: model.maxTokens ?? 128000,
      maxOutputTokens: model.maxOutputTokens ?? 16000,
    };
  };

  return {
    ids,
    forbidden: () => [...markers, ...(slots === undefined ? [] : Object.values(slots))],
    officialSlots: () => officialSlots,
    route: (id: unknown) => (ready ? roles.find((role) => id === ids[role]) : undefined),
    inject(value: unknown) {
      ready = false;
      const upstream = record(value);
      const officialModels = record(upstream?.models);
      if (!upstream || !officialModels) throw new Error("Invalid Google model catalogue.");
      const taken = new Set(Object.values(officialModels).map((item) => record(item)?.model));
      officialSlots = new Set(
        [...taken].flatMap((model) => (typeof model === "string" ? [model.toLowerCase()] : [])),
      );
      if (!slots) {
        const available = Array.from(
          { length: 451 },
          (_, i) => `MODEL_PLACEHOLDER_M${1200 + i}`,
        ).filter((slot) => !taken.has(slot));
        const [planner, executor] = available;
        if (!planner || !executor) throw new Error("No compatible model slots remain.");
        slots = { planner, executor };
      } else if (Object.values(slots).some((slot) => taken.has(slot))) {
        throw new Error("The account model catalogue changed. Restart the relay instance.");
      }
      const models = Object.fromEntries(
        roles.map((role) => {
          const target = config[role];
          return [
            ids[role],
            {
              ...catalogueEntry(target, officialModels),
              displayName:
                role === "planner" ? "Orchestrator (custom)" : "Orchestrator executor (custom)",
              model: slots?.[role],
              apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
              modelProvider: "MODEL_PROVIDER_GOOGLE",
              recommended: true,
              quotaInfo: { remainingFraction: 1 },
              ...(role === "planner"
                ? {
                    modelExperiments: {
                      experiments: {
                        "plan-execute-config": {
                          stringValue: JSON.stringify({ executionModel: slots?.executor }),
                        },
                      },
                    },
                  }
                : {}),
            },
          ];
        }),
      );
      ready = true;
      return {
        defaultAgentModelId: ids.planner,
        models,
        agentModelSorts: [
          { displayName: "Recommended", groups: [{ modelIds: [ids.planner, ids.executor] }] },
        ],
      };
    },
  };
}
