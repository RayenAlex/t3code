import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ProjectMemoryExtractionRoute,
  type ProjectMemoryHttpGrant,
  type ServerSettings as ServerSettingsShape,
  ServerSettingsError,
  TextGeneratorConfig,
} from "@t3tools/contracts/settings";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { buildProjectMemoryExtractionPrompt } from "@t3tools/provider-core/server/textGenerationPrompts";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import * as TextGenerators from "./TextGenerators.ts";

const ID = ProviderInstanceId.make("router");

const layer = (generator: Partial<TextGeneratorConfig>, policy?: ManagedPolicySummary) =>
  TextGenerators.layer.pipe(
    Layer.provideMerge(
      ServerSettings.layerTest(
        {
          textGenerators: {
            [ID]: { kind: "openaiCompatible", baseUrl: "https://api.test/v1", ...generator },
          },
        },
        policy,
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );

const request = {
  operation: "generateThreadTitle",
  cwd: "/unused",
  prompt: "Name this thread.",
  outputSchema: Schema.Struct({ title: Schema.String }),
  modelSelection: { instanceId: ID, model: "some/model" },
} as const;

it.effect.each([
  {
    kind: "openaiCompatible",
    path: "/v1/chat/completions",
    auth: ["authorization", "Bearer secret"],
    reply: { choices: [{ message: { content: '{"title":"Fix login"}' } }] },
  },
  {
    kind: "anthropic",
    path: "/v1/messages",
    auth: ["x-api-key", "secret"],
    reply: { content: [{ type: "text", text: '{"title":"Fix login"}' }] },
  },
] as const)("$kind generates structured text with its API's request shape", (api) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe(api.path);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get(api.auth[0])).toBe(api.auth[1]);
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("some/model");
      expect(body.messages).toEqual([{ role: "user", content: "Name this thread." }]);
      return Response.json(api.reply);
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: api.kind, apiKey: "secret" })),
    );
    const run = yield* generators.runner(ID);
    expect(run).toBeDefined();
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix login" });
    expect(yield* generators.runner(ProviderInstanceId.make("codex"))).toBeUndefined();

    upstream.mockResolvedValueOnce(
      Response.json({ error: { message: "Incorrect API key provided" } }, { status: 401 }),
    );
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toMatch(/rejected the API key: Incorrect API key provided$/);
  }),
);

it.effect("a turned-off text generator fails instead of calling its API", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ enabled: false, label: "OpenRouter" })),
    );
    const run = yield* generators.runner(ID);
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toBe("OpenRouter is off. Turn it on in Settings → Providers.");
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect("checks unsaved settings, keeping the saved key behind a redaction marker", () =>
  Effect.gen(function* () {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      return String(url).endsWith("/chat/completions")
        ? Response.json({
            model: JSON.parse(String(init?.body)).model,
            choices: [{ finish_reason: "stop", message: { content: "OK" } }],
          })
        : Response.json({ data: [{ id: "model-a" }] });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "saved-key" })),
    );
    const list = (id: string, config: Partial<TextGeneratorConfig>) =>
      generators
        .listModels({
          id: ProviderInstanceId.make(id),
          config: {
            kind: "openaiCompatible",
            baseUrl: "https://new.test/v1",
            apiKey: "",
            enabled: true,
            ...config,
          },
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

    expect((yield* list("draft", { apiKey: "typed-key" })).models).toEqual([
      { id: "model-a", name: "model-a" },
    ]);
    yield* list(ID, { apiKey: SECRET_REDACTED, baseUrl: "https://api.test/v1" });
    // The saved key goes only to the endpoint it was saved for.
    yield* list(ID, { apiKey: SECRET_REDACTED });
    expect(seen).toEqual([
      { url: "https://new.test/v1/models", auth: "Bearer typed-key" },
      { url: "https://api.test/v1/models", auth: "Bearer saved-key" },
      { url: "https://new.test/v1/models", auth: null },
    ]);

    // Listing alone proves nothing about the key on some APIs; a test asks the model itself.
    const tested = yield* generators
      .listModels({ id: ID, test: true, model: "chosen/model" })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(tested.testedModel).toBe("chosen/model");
    expect(seen.at(-1)).toEqual({
      url: "https://api.test/v1/chat/completions",
      auth: "Bearer saved-key",
    });

    // An allow-list names agent drivers only, so no unsaved config may reach an API either.
    const managed = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(
        layer(
          { apiKey: "saved-key" },
          {
            organization: "Example Corp",
            lockedSettings: [],
            limits: {
              providers: {
                allowedDrivers: [ProviderDriverKind.make("codex")],
                lockedInstanceFields: {},
              },
            },
          },
        ),
      ),
    );
    const requestsBefore = seen.length;
    const refused = yield* managed
      .listModels({
        id: ProviderInstanceId.make("draft"),
        config: {
          kind: "openaiCompatible",
          baseUrl: "https://new.test/v1",
          apiKey: "k",
          enabled: true,
        },
        test: true,
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.flip);
    expect(refused.detail).toContain("policy");
    expect(seen).toHaveLength(requestsBefore);
  }),
);

it.effect("accepts null optional model names and content text", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/v1/messages") {
        return Response.json({
          stop_reason: "end_turn",
          content: [
            { type: "thinking", text: null },
            { type: "text", text: '{"title":"Fix login"}' },
          ],
        });
      }
      return String(url).includes("anthropic.test")
        ? Response.json({ data: [{ id: "claude-sonnet", display_name: null }], has_more: false })
        : Response.json({ data: [{ id: "gpt-4o", name: null }] });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: "anthropic", apiKey: "secret" })),
    );
    const openAIModels = yield* generators
      .listModels({
        id: ProviderInstanceId.make("openai-draft"),
        config: {
          kind: "openaiCompatible",
          baseUrl: "https://openai.test/v1",
          apiKey: "secret",
          enabled: true,
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(openAIModels.models).toEqual([{ id: "gpt-4o", name: "gpt-4o" }]);

    const anthropicModels = yield* generators
      .listModels({
        id: ProviderInstanceId.make("anthropic-draft"),
        config: {
          kind: "anthropic",
          baseUrl: "https://anthropic.test/v1",
          apiKey: "secret",
          enabled: true,
        },
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(anthropicModels.models).toEqual([{ id: "claude-sonnet", name: "claude-sonnet" }]);

    const run = yield* generators.runner(ID);
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix login" });
  }),
);

it.effect.each([
  {
    name: "skips gemini and minimax substrings",
    models: ["gemini-2.5-pro", "minimax-m2.5", "gpt-4o-mini"],
    expected: "gpt-4o-mini",
  },
  {
    name: "skips words that only contain a small token",
    models: ["minicpm-v2", "nanobots", "flashlight", "haikus", "gemini-2.5-flash"],
    expected: "gemini-2.5-flash",
  },
  {
    name: "falls back to the first model",
    models: ["gemini-2.5-pro", "minimax-m2.5"],
    expected: "gemini-2.5-pro",
  },
])("picks the right automatic test model: $name", ({ models, expected }) =>
  Effect.gen(function* () {
    let sentModel: string | undefined;
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/chat/completions")) {
        sentModel = JSON.parse(String(init?.body)).model;
        return Response.json({
          model: sentModel,
          choices: [{ finish_reason: "stop", message: { content: "OK" } }],
        });
      }
      return Response.json({ data: models.map((id) => ({ id })) });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "secret" })),
    );
    const tested = yield* generators
      .listModels({ id: ID, test: true })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(tested.testedModel).toBe(expected);
    expect(sentModel).toBe(expected);
  }),
);

const ROUTE = { kind: "openaiCompatible", baseUrl: "https://api.test/v1" } as const;
const GRANT: ProjectMemoryHttpGrant = { ...ROUTE, includeConversationSummary: false };
const GENERATOR: TextGeneratorConfig = { ...ROUTE, apiKey: "secret", enabled: true };
const HTTP_ROUTE = {
  kind: "http",
  instanceId: ID,
  generatorKind: "openaiCompatible",
  baseUrl: "https://api.test/v1",
  includesConversationSummary: false,
} as const;
const PROVIDER_ROUTE = (instanceId: ProviderInstanceId) =>
  ({ kind: "provider", instanceId }) as const;
const extraction = {
  operation: "extractProjectMemory",
  cwd: "/unused",
  prompt: "Extract memory.",
  outputSchema: Schema.Struct({ entries: Schema.Array(Schema.String) }),
  modelSelection: { instanceId: ID, model: "group/memory" },
} as const;
const refused = (error: unknown) => TextGenerators.isProjectMemoryExtractionRouteRefusal(error);
/** What a request asked, without the output structure that ends every extraction prompt. */
const askedIn = (init?: RequestInit) =>
  String(JSON.parse(String(init?.body)).messages[0].content).split("\n\n")[0] ?? "";

interface EndedSpan {
  readonly name: string;
  readonly exit: Exit.Exit<unknown, unknown>;
  readonly attributes: ReadonlyArray<unknown>;
}

/** A span that keeps its exit for the test to read back, as a tracer backend would. */
class RecordedSpan extends Tracer.NativeSpan {
  readonly ended: Array<EndedSpan>;
  constructor(
    options: ConstructorParameters<typeof Tracer.NativeSpan>[0],
    ended: Array<EndedSpan>,
  ) {
    super(options);
    this.ended = ended;
  }
  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    this.ended.push({ name: this.name, exit, attributes: [...this.attributes.values()] });
    super.end(endTime, exit);
  }
}

/** Every string reachable from a value: what serializing it would carry, on it or under it. */
const stringsWithin = (value: unknown, seen = new Set<object>()): string[] => {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  const kept = value instanceof Error ? [value.name, value.message] : [];
  return [...Object.values(value as Record<string, unknown>), ...kept].flatMap((part) =>
    stringsWithin(part, seen),
  );
};

/** A failed span as a tracer would export it: its printed cause and everything reachable in it. */
const failureWithin = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? [Cause.pretty(exit.cause), ...stringsWithin(exit)].join("\n") : "";

/** All a tracer would export for some spans: their names, how they ended, and what was set on them. */
const exportedWithin = (spans: ReadonlyArray<EndedSpan>) =>
  spans
    .flatMap((span) => [span.name, failureWithin(span.exit), ...stringsWithin(span.attributes)])
    .join("\n");

/** The error a span ended with, or undefined when it ended in success. */
const failureOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;

/** The generators over a granted generator, with the settings service the test then changes. */
const granted = (overrides: Partial<ServerSettingsShape> = {}) => {
  const service = ServerSettings.layerTest({
    textGenerators: { [ID]: GENERATOR },
    projectMemoryHttpGrants: { [ID]: GRANT },
    ...overrides,
  });
  return {
    service,
    layer: TextGenerators.layer.pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(NodeServices.layer),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(service),
    ),
  };
};
const over = <A, E>(
  test: (deps: {
    readonly generators: TextGenerators.TextGenerators["Service"];
    readonly settings: ServerSettings.ServerSettingsService["Service"];
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    // One build, so the service the test changes is the one the generators read.
    const generators = yield* TextGenerators.TextGenerators;
    const settings = yield* ServerSettings.ServerSettingsService;
    return yield* test({ generators, settings });
  }).pipe(Effect.provide(granted().layer));

it.effect(
  "an extraction runner comes from the read that checks the grant, and sends with what it checked",
  () =>
    over(({ generators, settings }) =>
      Effect.gen(function* () {
        const seen: Array<{ url: string; model: string; prompt: string }> = [];
        const upstream = vi.fn<typeof fetch>(async (url, init) => {
          const body = JSON.parse(String(init?.body));
          seen.push({ url: String(url), model: body.model, prompt: askedIn(init) });
          return Response.json({
            choices: [{ message: { content: '{"entries":["kept verbatim"]}' } }],
          });
        });
        const refusedRoute = (
          expected: ProjectMemoryExtractionRoute | undefined,
          id: ProviderInstanceId = ID,
        ) => Effect.flip(generators.extractionRunner(id, expected)).pipe(Effect.map(refused));

        const run = yield* generators.extractionRunner(ID, HTTP_ROUTE);
        expect(run).toBeDefined();
        expect(
          yield* run!(extraction).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
        ).toEqual({ entries: ["kept verbatim"] });
        expect(seen).toEqual([
          {
            url: "https://api.test/v1/chat/completions",
            model: "group/memory",
            prompt: "Extract memory.",
          },
        ]);

        // A revoked grant, one for another address, or a generator that moved or went away.
        yield* settings.updateSettings({ projectMemoryHttpGrants: { [ID]: null } });
        const revoked = yield* Effect.flip(generators.extractionRunner(ID, HTTP_ROUTE));
        expect(refused(revoked)).toBe(true);
        expect(
          TextGenerationOperations.isRetryableProjectMemoryTextGenerationFailure(revoked),
        ).toBe(false);

        yield* settings.updateSettings({
          projectMemoryHttpGrants: { [ID]: { ...GRANT, baseUrl: "https://api.test/team-b/v1" } },
        });
        expect(yield* refusedRoute(HTTP_ROUTE)).toBe(true);

        yield* settings.updateSettings({ projectMemoryHttpGrants: { [ID]: GRANT } });
        yield* settings.updateSettings({
          textGenerators: { [ID]: { ...GENERATOR, baseUrl: "https://api.test/v2" } },
        });
        expect(yield* refusedRoute(HTTP_ROUTE)).toBe(true);

        yield* settings.updateSettings({
          textGenerators: { [ID]: GENERATOR },
          projectMemoryHttpGrants: { [ID]: GRANT },
        });
        yield* settings.updateSettings({ textGenerators: { [ID]: null } });
        expect(yield* refusedRoute(HTTP_ROUTE)).toBe(true);
        expect(upstream).toHaveBeenCalledTimes(1);

        // An extraction that expects no HTTP route must not land on one either.
        yield* settings.updateSettings({
          textGenerators: { [ID]: GENERATOR },
          projectMemoryHttpGrants: { [ID]: GRANT },
        });
        expect(yield* refusedRoute(undefined)).toBe(true);
        // An id that names no generator may go to a provider instance only when no HTTP route
        // was authorized; one that was authorized has lost its generator, which must not send.
        const agent = ProviderInstanceId.make("codex");
        expect(yield* refusedRoute(HTTP_ROUTE, agent)).toBe(true);
        expect(yield* generators.extractionRunner(agent, undefined)).toBeUndefined();
        // A provider route that now names a text generator is refused, not sent.
        expect(yield* refusedRoute(PROVIDER_ROUTE(ID))).toBe(true);
        expect(upstream).toHaveBeenCalledTimes(1);
      }),
    ),
);

it.effect("a turned-off generator and unreadable settings each refuse an extraction", () =>
  over(({ generators, settings }) =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>();
      yield* settings.updateSettings({
        textGenerators: { [ID]: { ...GENERATOR, enabled: false } },
      });
      const off = yield* Effect.flip(generators.extractionRunner(ID, HTTP_ROUTE));
      expect(refused(off)).toBe(true);
      expect(upstream).not.toHaveBeenCalled();

      // The same in-memory settings, with every read failing as a damaged file would make it.
      const unreadable = Object.assign(
        Object.create(Object.getPrototypeOf(settings)) as typeof settings,
        settings,
        {
          getSettings: settings.getSettings.pipe(
            Effect.flatMap(() =>
              Effect.fail(
                new ServerSettingsError({ settingsPath: "/dev/null", operation: "read-file" }),
              ),
            ),
          ),
        },
      );
      // A fresh layer object: one built earlier in this fiber would be reused as it was built.
      const broken = yield* TextGenerators.TextGenerators.pipe(
        Effect.provide(
          Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
            Layer.provide(SecretResolverLayer.layer),
            Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, unreadable)),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(NodeServices.layer),
            Layer.provide(NodeCrypto.layer),
          ),
        ),
      );
      expect(refused(yield* Effect.flip(broken.extractionRunner(ID, HTTP_ROUTE)))).toBe(true);
      expect(
        refused(
          yield* Effect.flip(broken.extractionRunner(ProviderInstanceId.make("codex"), undefined)),
        ),
      ).toBe(true);
      expect(upstream).not.toHaveBeenCalled();
    }),
  ),
);

it.effect(
  "other text tasks need no grant, and an API echoing the key stays out of the failure",
  () =>
    Effect.gen(function* () {
      const key = "local-gateway-token-42";
      const upstream = vi.fn<typeof fetch>(async (_url, init) =>
        askedIn(init) === "Extract memory."
          ? Response.json(
              { error: { message: `Incorrect API key provided: ${key}` } },
              { status: 401 },
            )
          : Response.json({ choices: [{ message: { content: '{"title":"Fix login"}' } }] }),
      );
      const ungranted = granted({ projectMemoryHttpGrants: {} });
      const plain = yield* TextGenerators.TextGenerators.pipe(Effect.provide(ungranted.layer));
      const title = yield* plain.runner(ID);
      expect(title).toBeDefined();
      expect(
        yield* title!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ).toEqual({ title: "Fix login" });
      expect(refused(yield* Effect.flip(plain.extractionRunner(ID, HTTP_ROUTE)))).toBe(true);

      const allowed = granted({ textGenerators: { [ID]: { ...GENERATOR, apiKey: key } } });
      const generators = yield* TextGenerators.TextGenerators.pipe(Effect.provide(allowed.layer));
      const run = yield* generators.extractionRunner(ID, HTTP_ROUTE);
      const echoed = yield* Effect.flip(
        run!(extraction).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      );
      expect(echoed.detail).toContain("rejected the API key");
      expect(echoed.detail).not.toContain(key);
      expect(upstream).toHaveBeenCalledTimes(2);
    }),
);

it.effect(
  "what an API writes in a failure stays out of an extraction's errors, spans included",
  () =>
    Effect.gen(function* () {
      const key = "sk team+beta=42";
      const encodedKey = encodeURIComponent(key);
      const label = "Team gateway";
      const host = "private-gateway.example";
      const baseUrl = `https://${host}/v1`;
      const route = { ...HTTP_ROUTE, baseUrl };
      const sentSecrets = [key, encodedKey, host];
      const leakedInto = (text: string, secrets: ReadonlyArray<string>) =>
        secrets.filter((secret) => text.includes(secret));
      // The API repeats the key as it was sent, and says where the request landed.
      const upstream = vi.fn<typeof fetch>(async () =>
        Response.json(
          {
            error: {
              message: `Incorrect API key provided: ${encodedKey}. Sent to ${host} at /v1/chat/completions.`,
            },
          },
          { status: 401 },
        ),
      );
      const allowed = granted({
        textGenerators: { [ID]: { ...GENERATOR, baseUrl, apiKey: key, label } },
        projectMemoryHttpGrants: { [ID]: { ...GRANT, baseUrl } },
      });
      const generators = yield* TextGenerators.TextGenerators.pipe(Effect.provide(allowed.layer));
      const run = yield* generators.extractionRunner(ID, route);
      const ended: Array<EndedSpan> = [];
      const tracer = Tracer.make({ span: (options) => new RecordedSpan(options, ended) });

      const outer = yield* run!(extraction).pipe(
        Effect.provideService(FetchHttpClient.Fetch, upstream),
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.flip,
      );

      expect(upstream).toHaveBeenCalledTimes(1);
      const sent = ended.filter((span) => span.name === "TextGenerator.sendJson");
      expect(sent).toHaveLength(1);
      const internal = failureOf(sent[0]!.exit);
      expect(internal).toMatchObject({
        detail: "The model API rejected the API key (HTTP 401).",
        reason: "http",
        status: 401,
      });
      expect((internal as { readonly cause?: unknown }).cause).toBeUndefined();
      // Not even the generator's own name reaches the span; the user's error may keep that.
      expect(leakedInto(failureWithin(sent[0]!.exit), [...sentSecrets, label])).toEqual([]);
      expect(outer.detail).toBe(`${label} rejected the API key (HTTP 401).`);
      expect(leakedInto([outer.detail, ...stringsWithin(outer)].join("\n"), sentSecrets)).toEqual(
        [],
      );
    }),
);

it.effect.each(["openaiCompatible", "anthropic"] as const)(
  "a redacting request to a %s generator leaves the client no span and never reads a failing reply",
  (kind) =>
    Effect.gen(function* () {
      const key = "sk team+beta=42";
      const host = "private-gateway.example";
      const marker = "SYNTHETIC-NETWORK-FAILURE-7f3a";
      const baseUrl = `https://${host}/v1`;
      const route = { ...HTTP_ROUTE, generatorKind: kind, baseUrl };
      const secrets = [host, marker, key, encodeURIComponent(key)];
      const leakedInto = (text: string) => secrets.filter((secret) => text.includes(secret));
      const replies: Response[] = [];
      const refusing = vi.fn<typeof fetch>(async () => {
        const reply = Response.json(
          { error: { message: `Incorrect API key provided: ${key} for ${host}` } },
          { status: 401 },
        );
        replies.push(reply);
        return reply;
      });
      // The transport fails with everything a raw cause would carry.
      const unreachable = vi.fn<typeof fetch>(async () => {
        throw new TypeError(`fetch failed: ${marker} connecting to ${host}`);
      });
      const allowed = granted({
        textGenerators: { [ID]: { ...GENERATOR, kind, baseUrl, apiKey: key } },
        projectMemoryHttpGrants: { [ID]: { ...GRANT, kind, baseUrl } },
      });
      const generators = yield* TextGenerators.TextGenerators.pipe(Effect.provide(allowed.layer));
      const run = yield* generators.extractionRunner(ID, route);
      const ended: Array<EndedSpan> = [];
      const tracer = Tracer.make({ span: (options) => new RecordedSpan(options, ended) });
      const send = (upstream: typeof fetch) =>
        run!(extraction).pipe(
          Effect.provideService(FetchHttpClient.Fetch, upstream),
          Effect.provideService(Tracer.Tracer, tracer),
          Effect.flip,
        );

      // A failing reply is refused by its status alone: its body is left unread.
      const refusedReply = yield* send(refusing);
      expect(refusedReply.detail).toBe("The text generator rejected the API key (HTTP 401).");
      expect(replies).toHaveLength(1);
      expect(replies[0]!.bodyUsed).toBe(false);
      expect(ended.map((span) => span.name)).not.toContain("POST");
      expect(leakedInto(exportedWithin(ended))).toEqual([]);

      // A network failure is named by its class alone, and no span keeps what caused it.
      ended.length = 0;
      const notReached = yield* send(unreachable);
      expect(notReached.detail).toBe(
        "Couldn't reach The text generator. Check the base URL and your connection.",
      );
      expect(ended.map((span) => span.name)).toContain("TextGenerator.sendJson");
      expect(ended.map((span) => span.name)).not.toContain("POST");
      expect(leakedInto(exportedWithin(ended))).toEqual([]);
    }),
);

it.effect("an extraction carrying conversation excerpts needs the grant to still allow them", () =>
  over(({ generators, settings }) =>
    Effect.gen(function* () {
      const seen: string[] = [];
      const upstream = vi.fn<typeof fetch>(async (_url, init) => {
        seen.push(askedIn(init));
        return Response.json({
          choices: [{ message: { content: '{"entries":["kept"]}' } }],
        });
      });
      yield* settings.updateSettings({
        projectMemoryHttpGrants: { [ID]: { ...GRANT, includeConversationSummary: true } },
      });
      const withExcerpts = { ...HTTP_ROUTE, includesConversationSummary: true } as const;
      const first = yield* generators.extractionRunner(ID, withExcerpts);
      yield* first!(extraction).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
      expect(seen).toEqual(["Extract memory."]);

      // The summary permission is turned off before the next send: nothing is sent at all.
      yield* settings.updateSettings({
        projectMemoryHttpGrants: { [ID]: { ...GRANT, includeConversationSummary: false } },
      });
      expect(refused(yield* Effect.flip(generators.extractionRunner(ID, withExcerpts)))).toBe(true);
      // A request without excerpts still goes.
      const plain = yield* generators.extractionRunner(ID, HTTP_ROUTE);
      yield* plain!(extraction).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
      expect(seen).toEqual(["Extract memory.", "Extract memory."]);
    }),
  ),
);

it.effect(
  "an extraction's prompt ends with the JSON Schema of its output, and a correction repeats nothing of a reply that failed it",
  () =>
    over(({ generators }) =>
      Effect.gen(function* () {
        // A small gateway model's reply as it came back: no tags, and each file under "path".
        const REPLY_ONLY = "REPLY-ONLY-7f3a the signing key was rotated";
        const asAnswered = {
          entries: [
            {
              category: "LESSONS",
              title: REPLY_ONLY,
              body: "Rotate the signing key first, then roll the deploy.",
              files: [{ path: "src/deploy.ts", line: 12 }],
            },
          ],
        };
        const withSchemaComplete = {
          entries: [
            {
              ...asAnswered.entries[0],
              title: "Rotate the signing key before deploys",
              tags: ["deploys"],
              files: [{ relativePath: "src/deploy.ts", line: 12 }],
              supersedesEntryId: null,
            },
          ],
        };
        let reply: unknown = asAnswered;
        const prompts: string[] = [];
        const upstream = vi.fn<typeof fetch>(async (_url, init) => {
          prompts.push(String(JSON.parse(String(init?.body)).messages[0].content));
          return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
        });
        const send = <A>(effect: Effect.Effect<A, TextGenerationError>) =>
          effect.pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
        const run = yield* generators.extractionRunner(ID, HTTP_ROUTE);
        const { extractProjectMemory } = TextGenerationOperations.fromRunner("TextGenerator", run!);
        const input = {
          cwd: "/unused",
          explicitNotes: [
            {
              noteId: "pmn_1",
              category: "LESSONS" as const,
              title: "Rotate keys before deploys",
              body: "Rotate the signing key first, then roll the deploy.",
            },
          ],
          checkpointFiles: [{ path: "src/deploy.ts", additions: 5, deletions: 1 }],
          modelSelection: { instanceId: ID, model: "group/memory" },
        };
        const { prompt, outputSchema } = buildProjectMemoryExtractionPrompt(input);
        const structure = JSON.stringify(toJsonSchemaObject(outputSchema), null, 2);

        // Decoding stays strict: the reply is refused as it is, not read through "path" or a
        // missing tags, and nothing of it stays on the failure.
        const refusedReply = yield* Effect.flip(send(extractProjectMemory(input)));
        expect(refusedReply.detail).toBe("The text generator returned invalid structured output.");
        expect(TextGenerationOperations.isInvalidOutputStructureFailure(refusedReply)).toBe(true);
        expect(stringsWithin(refusedReply).join("\n")).not.toContain("REPLY-ONLY");

        expect(prompts).toHaveLength(1);
        expect(prompts[0]?.startsWith(`${prompt}\n\n`)).toBe(true);
        expect(prompts[0]?.endsWith(structure)).toBe(true);

        // The same reply with its schema completed is what the structure asks for.
        reply = withSchemaComplete;
        expect((yield* send(extractProjectMemory(input))).entries[0]?.title).toBe(
          "Rotate the signing key before deploys",
        );
        // A correction restates the structure after the same evidence, and never the reply.
        yield* send(extractProjectMemory({ ...input, correctsStructure: true }));
        expect(prompts[2]?.startsWith(prompt)).toBe(true);
        expect(prompts[2]).toContain("did not follow the required structure");
        expect(prompts[2]?.endsWith(structure)).toBe(true);
        expect(prompts.slice(1).join("\n")).not.toContain("REPLY-ONLY");
      }),
    ),
);
