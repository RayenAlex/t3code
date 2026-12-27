import { TextGenerationError } from "@t3tools/contracts/git";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  getProjectMemoryHttpGrant,
  type ListTextGeneratorModelsInput,
  type ListTextGeneratorModelsResult,
  normalizeTextGeneratorBaseUrl,
  type ProjectMemoryExtractionRoute,
  projectMemoryHttpGrantMatches,
  type TextGeneratorConfig,
  type TextGeneratorModel,
  TextGeneratorError,
  textGeneratorForSelection,
} from "@t3tools/contracts/settings";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import {
  TEXT_GENERATOR_DRIVERS,
  type TextGeneratorConnection,
  TextGeneratorRequestError,
} from "./textGeneratorDrivers.ts";

/** Text generators configured in settings: model APIs that generate text but cannot run agents. */
export class TextGenerators extends Context.Service<
  TextGenerators,
  {
    /** The runner for a text generator id, or undefined when the id names no text generator. */
    readonly runner: (
      id: ProviderInstanceId,
    ) => Effect.Effect<TextGenerationOperations.Runner | undefined>;
    /**
     * The runner for a project memory extraction, from the one settings read that checks it: the
     * generator that was authorized, on, and granted for what the request carries. Undefined means
     * the id names no text generator, which only a provider route may take to a provider instance.
     */
    readonly extractionRunner: (
      id: ProviderInstanceId,
      expected: ProjectMemoryExtractionRoute | undefined,
    ) => Effect.Effect<TextGenerationOperations.Runner | undefined, TextGenerationError>;
    readonly listModels: (
      input: ListTextGeneratorModelsInput,
    ) => Effect.Effect<ListTextGeneratorModelsResult, TextGeneratorError>;
  }
>()("t3/textGeneration/TextGenerators") {}

interface CachedModels {
  readonly config: TextGeneratorConfig;
  readonly models: ReadonlyArray<TextGeneratorModel>;
}

/**
 * Marks a refused extraction route, so callers can tell it from a model failure. Its message says
 * "does not allow", which keeps the retry policy from retrying it.
 */
export class ProjectMemoryExtractionRouteRefused extends Schema.TaggedError<ProjectMemoryExtractionRouteRefused>()(
  "ProjectMemoryExtractionRouteRefused",
  {},
) {}

const isRouteRefused = Schema.is(ProjectMemoryExtractionRouteRefused);

/** Whether a failed extraction failed because its route was refused rather than the model. */
export function isProjectMemoryExtractionRouteRefusal(error: unknown): boolean {
  for (
    let node = error, depth = 0;
    node != null && typeof node === "object" && depth < 16;
    depth++
  ) {
    if (isRouteRefused(node)) return true;
    node = (node as { readonly cause?: unknown }).cause;
  }
  return false;
}

const refuseExtraction = (detail: string) =>
  new TextGenerationError({
    operation: "extractProjectMemory",
    detail: `Project memory extraction does not allow this route: ${detail}.`,
    cause: new ProjectMemoryExtractionRouteRefused(),
  });

/** The generator's name for messages: its label, else the host it reaches. */
const generatorLabel = (config: TextGeneratorConfig) => {
  if (config.label) return config.label;
  try {
    return new URL(config.baseUrl).host;
  } catch {
    return "The model API";
  }
};

const EXTRACTION_FALLBACK_LABEL = "The text generator";

/**
 * An HTTP generator learns its reply's structure only from the prompt, so an extraction's prompt
 * ends with the JSON Schema its reply is decoded against. A correction restates it after a reply
 * failed; that reply, which may restate what was sent, is never repeated.
 */
const withOutputStructure = (request: TextGenerationOperations.Request<Schema.Top>): string =>
  [
    request.prompt,
    "",
    ...(request.correctsStructure
      ? ["A previous reply to this request did not follow the required structure."]
      : []),
    'Reply with one JSON object that validates against this JSON Schema, and nothing else: no Markdown code fences, no commentary before or after. Every key listed under "required" must be present, using an empty array, an empty string, or null where the schema allows.',
    JSON.stringify(toJsonSchemaObject(request.outputSchema), null, 2),
  ].join("\n");

/**
 * Names a failed extraction request by its class alone. What an API writes in an error may echo
 * the key, whole or in part, so for extraction none of it is repeated or kept as a cause.
 */
const describeExtractionFailure = (label: string, error: TextGeneratorRequestError): string => {
  switch (error.reason) {
    case "network":
      return `Couldn't reach ${label}. Check the base URL and your connection.`;
    case "timeout":
      return `${label} took too long to respond.`;
    case "output-limit":
      return `${label} reached its output limit.`;
    case "no-text":
      return `${label} returned no text.`;
    case "unreadable-reply":
      return `${label} returned invalid structured output.`;
    case "key-unreadable":
      return `${label} has no API key that could be read.`;
    case "http":
      if (error.status === 401 || error.status === 403) {
        return `${label} rejected the API key (HTTP ${error.status}).`;
      }
      if (error.status === 404) return `${label} couldn't find that model or endpoint (HTTP 404).`;
      if (error.status === 429) return `${label} is rate-limiting requests (HTTP 429).`;
      return `${label} returned HTTP ${error.status ?? "error"}.`;
    default:
      return `${label} could not complete the request.`;
  }
};

/** @public */
export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const modelCache = yield* Ref.make(new Map<ProviderInstanceId, CachedModels>());
  // Settings already drop saved generators under an allow-list; this stops unsaved ones too.
  const allowListed =
    settingsService.managedPolicy?.limits?.providers?.allowedDrivers !== undefined;

  const readConfig = Effect.fn("TextGenerators.readConfig")(function* (id: ProviderInstanceId) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new TextGeneratorRequestError({
            detail: "Couldn't read this environment's settings.",
            cause,
          }),
      ),
    );
    return textGeneratorForSelection(settings, id);
  });

  const connect = Effect.fn("TextGenerators.connect")(function* (config: TextGeneratorConfig) {
    const label = generatorLabel(config);
    const apiKey = yield* requireSettingsSecret(secrets, config.apiKey).pipe(
      Effect.mapError(
        (cause) =>
          new TextGeneratorRequestError({
            detail: cause.message,
            cause,
            reason: "key-unreadable",
          }),
      ),
    );
    return { baseUrl: config.baseUrl, apiKey, label } satisfies TextGeneratorConnection;
  });

  const runnerFor =
    (config: TextGeneratorConfig, extraction = false): TextGenerationOperations.Runner =>
    (request) => {
      const driver = TEXT_GENERATOR_DRIVERS[config.kind];
      // An extraction failure names no host, which is the user's own address.
      const label = extraction
        ? (config.label ?? EXTRACTION_FALLBACK_LABEL)
        : generatorLabel(config);
      const prompt =
        request.operation === "extractProjectMemory"
          ? withOutputStructure(request)
          : request.prompt;
      return connect(config).pipe(
        Effect.flatMap((connection) =>
          driver.generate(connection, request.modelSelection.model, prompt, {
            redactErrors: extraction,
          }),
        ),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError((error) =>
          extraction
            ? new TextGenerationError({
                operation: request.operation,
                detail: describeExtractionFailure(label, error),
              })
            : new TextGenerationError({
                operation: request.operation,
                detail: error.detail,
                cause: error,
              }),
        ),
        Effect.flatMap((text) => TextGenerationOperations.decodeJsonReply(request, label, text)),
        // The decode error keeps parts of the reply, which may restate what was sent: an extraction
        // keeps only a bare marker, which lets one correction retry without repeating any of it.
        Effect.mapError((error) =>
          extraction && Schema.isSchemaError(error.cause)
            ? new TextGenerationError({
                operation: request.operation,
                detail: `${label} returned invalid structured output.`,
                cause: new TextGenerationOperations.InvalidOutputStructure(),
              })
            : error,
        ),
      );
    };

  const runner = Effect.fn("TextGenerators.runner")(function* (id: ProviderInstanceId) {
    const config = yield* readConfig(id).pipe(Effect.orElseSucceed(() => undefined));
    if (config === undefined) return undefined;
    const label = generatorLabel(config);
    if (!config.enabled) {
      return ((request) =>
        Effect.fail(
          new TextGenerationError({
            operation: request.operation,
            detail: `${label} is off. Turn it on in Settings → Providers.`,
          }),
        )) satisfies TextGenerationOperations.Runner;
    }
    return TextGenerationOperations.withoutInvestigation(label, runnerFor(config));
  });

  // Every call reads the settings again, so a retry checks the grant the same way the first
  // send did, and the request uses the very config that was checked.
  const extractionRunner: TextGenerators["Service"]["extractionRunner"] = Effect.fn(
    "TextGenerators.extractionRunner",
  )(function* (id, expected) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(() => refuseExtraction("this environment's settings were unreadable")),
    );
    const config = textGeneratorForSelection(settings, id);
    if (expected === undefined) {
      if (config === undefined) return undefined;
      return yield* refuseExtraction(
        "the route now names an HTTP text generator that was never granted",
      );
    }
    if (expected.instanceId !== id) {
      return yield* refuseExtraction("the route moved to another instance");
    }
    if (expected.kind === "provider") {
      if (config !== undefined) {
        return yield* refuseExtraction(
          "the route now names an HTTP text generator where a provider instance was authorized",
        );
      }
      return undefined;
    }
    const extractionLabel = config?.label ?? EXTRACTION_FALLBACK_LABEL;
    if (config === undefined) {
      return yield* refuseExtraction("the authorized text generator was removed");
    }
    if (!config.enabled) {
      return yield* refuseExtraction(`${extractionLabel} is off`);
    }
    if (
      config.kind !== expected.generatorKind ||
      normalizeTextGeneratorBaseUrl(config.baseUrl) !== expected.baseUrl
    ) {
      return yield* refuseExtraction("the text generator is no longer the one that was authorized");
    }
    const grant = getProjectMemoryHttpGrant(settings.projectMemoryHttpGrants, id);
    if (grant === undefined || !projectMemoryHttpGrantMatches(grant, config)) {
      return yield* refuseExtraction("project memory extraction is not granted for it");
    }
    if (expected.includesConversationSummary && grant.includeConversationSummary !== true) {
      return yield* refuseExtraction(
        "the grant no longer allows sending excerpts of the conversation",
      );
    }
    return TextGenerationOperations.withoutInvestigation(
      generatorLabel(config),
      runnerFor(config, true),
    );
  });

  const listModels = Effect.fn("TextGenerators.listModels")(
    function* (input: ListTextGeneratorModelsInput) {
      if (allowListed) {
        return yield* new TextGeneratorRequestError({
          detail: "Your organization's provider policy turns off text generators.",
        });
      }
      const saved = yield* readConfig(input.id);
      const config =
        input.config === undefined
          ? saved
          : input.config.apiKey === SECRET_REDACTED
            ? // The saved key goes only to the endpoint it was saved for.
              {
                ...input.config,
                apiKey: saved?.baseUrl === input.config.baseUrl ? saved.apiKey : "",
              }
            : input.config;
      if (config === undefined) {
        return yield* new TextGeneratorRequestError({
          detail: "That text generator no longer exists.",
        });
      }
      // Checking unsaved settings, or testing, must reach the API rather than trust the cache.
      const fresh = input.config !== undefined || input.test === true;
      const cached = (yield* Ref.get(modelCache)).get(input.id);
      // Keyed on the whole config so a changed URL or key never serves another API's list.
      if (
        !fresh &&
        input.refresh !== true &&
        cached !== undefined &&
        Equal.equals(cached.config, config)
      ) {
        return { models: cached.models };
      }
      const connection = yield* connect(config);
      const driver = TEXT_GENERATOR_DRIVERS[config.kind];
      const models = yield* driver
        .listModels(connection)
        .pipe(Effect.provideService(HttpClient.HttpClient, http));
      if (input.test === true) {
        // An explicit test sends one tiny request: some APIs list models without checking the key.
        const model =
          input.model ??
          (
            models.find((candidate) =>
              /(?:^|[^a-z])(?:haiku|mini|flash|nano)(?:$|[^a-z])/i.test(candidate.id),
            ) ?? models[0]
          )?.id;
        if (model === undefined) {
          return yield* new TextGeneratorRequestError({
            detail: `${connection.label} lists no models to test with.`,
          });
        }
        yield* driver
          .generate(connection, model, "Reply with OK.")
          .pipe(Effect.provideService(HttpClient.HttpClient, http));
        return { models, testedModel: model };
      }
      yield* Ref.update(modelCache, (current) =>
        new Map(current).set(input.id, { config, models }),
      );
      return { models };
    },
    Effect.mapError((error) => new TextGeneratorError({ detail: error.detail })),
  );

  return TextGenerators.of({ runner, extractionRunner, listModels });
});

export const layer = Layer.effect(TextGenerators, make).pipe(
  Layer.provide(SecretResolverLayer.layer),
);
