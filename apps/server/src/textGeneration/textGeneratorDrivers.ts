import type { TextGeneratorKind, TextGeneratorModel } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

/** Where a text generator is reached, with its key already read from wherever settings keep it. */
export interface TextGeneratorConnection {
  readonly baseUrl: string;
  readonly apiKey: string;
  /** Names the generator in errors, such as its label or host. */
  readonly label: string;
}

/** What kind of failure a model API call had, so a caller can name it without quoting the API. */
export const TextGeneratorFailureReason = Schema.Literals([
  "network",
  "timeout",
  "output-limit",
  "no-text",
  "unreadable-reply",
  "http",
  "key-unreadable",
]);
export type TextGeneratorFailureReason = typeof TextGeneratorFailureReason.Type;

/** Why a model API call failed, worded for the person who configured it. */
export class TextGeneratorRequestError extends Schema.TaggedError<TextGeneratorRequestError>()(
  "TextGeneratorRequestError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    reason: Schema.optional(TextGeneratorFailureReason),
    /** The HTTP status of a reply that was not a success. */
    status: Schema.optional(Schema.Number),
  },
) {}

export interface TextGeneratorDriver {
  readonly kind: TextGeneratorKind;
  readonly generate: (
    connection: TextGeneratorConnection,
    model: string,
    prompt: string,
    options?: TextGeneratorRequestOptions,
  ) => Effect.Effect<string, TextGeneratorRequestError, HttpClient.HttpClient>;
  readonly listModels: (
    connection: TextGeneratorConnection,
  ) => Effect.Effect<
    ReadonlyArray<TextGeneratorModel>,
    TextGeneratorRequestError,
    HttpClient.HttpClient
  >;
}

/** How a request treats what the API writes back when it fails. */
export interface TextGeneratorRequestOptions {
  /**
   * For a request that carries private text, a failure is described by its class and HTTP status
   * alone, before any error is built: what the API wrote may echo the key, and the raw cause and
   * the host name where the key was sent all end up in spans.
   */
  readonly redactErrors?: boolean;
}

const REDACTED_LABEL = "The model API";

/** Names a request's failures: the generator, or for a redacting request nothing more specific. */
const failureLabel = (connection: TextGeneratorConnection, redact: boolean | undefined) =>
  redact ? REDACTED_LABEL : connection.label;

const GENERATE_TIMEOUT = "2 minutes";
const LIST_MODELS_TIMEOUT = "25 seconds";
const MAX_MODEL_PAGES = 10;
const MAX_ERROR_DETAIL_LENGTH = 300;

const ApiErrorBody = Schema.Struct({
  error: Schema.Struct({ message: Schema.String }),
});
const decodeApiErrorBody = Schema.decodeUnknownOption(ApiErrorBody);

const refusalReason = (status: number) =>
  status === 401 || status === 403
    ? "rejected the API key"
    : status === 404
      ? "couldn't find that model or endpoint"
      : status === 429
        ? "is rate-limiting requests"
        : undefined;

const describeStatus = (label: string, status: number, message: string | undefined) => {
  const trimmed = message?.trim();
  const end =
    (trimmed?.codePointAt(MAX_ERROR_DETAIL_LENGTH - 1) ?? 0) > 0xffff
      ? MAX_ERROR_DETAIL_LENGTH - 1
      : MAX_ERROR_DETAIL_LENGTH;
  const detail = trimmed?.slice(0, end);
  return `${label} ${refusalReason(status) ?? `returned HTTP ${status}`}${detail ? `: ${detail}` : "."}`;
};

const describeRedactedStatus = (status: number) => {
  const reason = refusalReason(status);
  return reason === undefined
    ? `${REDACTED_LABEL} returned HTTP ${status}.`
    : `${REDACTED_LABEL} ${reason} (HTTP ${status}).`;
};

const endpoint = (connection: TextGeneratorConnection, path: string) => {
  const url = new URL(connection.baseUrl);
  // The settings schema accepts a trailing empty "?" or "#"; drop them so the path lands in the pathname.
  url.search = "";
  url.hash = "";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
  return url.toString();
};

/** Sends a request and decodes a 2xx JSON body; anything else becomes a readable error, or
 * with `redactErrors` a bare one that repeats nothing from the API or the address. */
const sendJson = Effect.fn("TextGenerator.sendJson")(function* <S extends Schema.Top>(
  connection: TextGeneratorConnection,
  request: HttpClientRequest.HttpClientRequest,
  schema: S,
  options?: TextGeneratorRequestOptions,
) {
  const redact = options?.redactErrors === true;
  const label = failureLabel(connection, redact);
  const http = yield* HttpClient.HttpClient;
  // A redacting request leaves the client no span of its own: that span keeps the address, and
  // a network failure's raw cause. Only this span's bare failure records what happened.
  const execute = redact
    ? http.execute(request).pipe(Effect.withTracerEnabled(false))
    : http.execute(request);
  const response: HttpClientResponse.HttpClientResponse = yield* execute.pipe(
    // A redirect could carry the key to another origin.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError(
      (cause) =>
        new TextGeneratorRequestError({
          detail: redact
            ? `${REDACTED_LABEL} couldn't be reached.`
            : `Couldn't reach ${label}. Check the base URL and your connection.`,
          ...(redact ? {} : { cause }),
          reason: "network",
        }),
    ),
  );
  const failed = response.status < 200 || response.status >= 300;
  // What the API wrote may repeat the key, so a redacting request never reads a failing body.
  const body =
    failed && redact
      ? undefined
      : yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
  if (failed) {
    const message = redact
      ? undefined
      : decodeApiErrorBody(body).pipe((option) =>
          option._tag === "Some" ? option.value.error.message : undefined,
        );
    return yield* new TextGeneratorRequestError({
      detail: redact
        ? describeRedactedStatus(response.status)
        : describeStatus(label, response.status, message),
      reason: "http",
      status: response.status,
    });
  }
  return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
    Effect.mapError(
      (cause) =>
        new TextGeneratorRequestError({
          detail: `${label} returned a reply T3 Code couldn't read.`,
          ...(redact ? {} : { cause }),
          reason: "unreadable-reply",
        }),
    ),
  );
});

const withTimeout =
  (label: string, duration: typeof GENERATE_TIMEOUT | typeof LIST_MODELS_TIMEOUT) =>
  <A, R>(effect: Effect.Effect<A, TextGeneratorRequestError, R>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () =>
          Effect.fail(
            new TextGeneratorRequestError({
              detail: `${label} took too long to respond.`,
              reason: "timeout",
            }),
          ),
      }),
    );

const sortModels = (models: Iterable<TextGeneratorModel>) =>
  [...models].sort((left, right) => left.id.localeCompare(right.id));

const readModel = (entry: { readonly id: string; readonly name?: string | null | undefined }) => {
  const id = entry.id.trim();
  return id ? { id, name: entry.name?.trim() || id } : undefined;
};

const ChatCompletion = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
      message: Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) }),
    }),
  ),
});
const OpenAIModelList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
});

const openAICompatible: TextGeneratorDriver = {
  kind: "openaiCompatible",
  generate: (connection, model, prompt, options) => {
    const label = failureLabel(connection, options?.redactErrors);
    let request = HttpClientRequest.post(endpoint(connection, "/chat/completions")).pipe(
      HttpClientRequest.bodyJsonUnsafe({ model, messages: [{ role: "user", content: prompt }] }),
    );
    if (connection.apiKey) request = HttpClientRequest.bearerToken(request, connection.apiKey);
    return sendJson(connection, request, ChatCompletion, options).pipe(
      Effect.flatMap((completion) => {
        const choice = completion.choices[0];
        const text = choice?.message.content?.trim();
        if (choice?.finish_reason === "length") {
          return Effect.fail(
            new TextGeneratorRequestError({
              detail: `${label} reached its output limit.`,
              reason: "output-limit",
            }),
          );
        }
        return text
          ? Effect.succeed(text)
          : Effect.fail(
              new TextGeneratorRequestError({
                detail: `${label} returned no text.`,
                reason: "no-text",
              }),
            );
      }),
      withTimeout(label, GENERATE_TIMEOUT),
    );
  },
  listModels: (connection) => {
    const { label } = connection;
    let request = HttpClientRequest.get(endpoint(connection, "/models"));
    if (connection.apiKey) request = HttpClientRequest.bearerToken(request, connection.apiKey);
    return sendJson(connection, request, OpenAIModelList).pipe(
      Effect.map((list) => sortModels(list.data.flatMap((entry) => readModel(entry) ?? []))),
      withTimeout(label, LIST_MODELS_TIMEOUT),
    );
  },
};

const ANTHROPIC_VERSION = "2023-06-01";
const AnthropicMessage = Schema.Struct({
  stop_reason: Schema.optional(Schema.NullOr(Schema.String)),
  content: Schema.Array(
    Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
});
const AnthropicModelPage = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      display_name: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  has_more: Schema.optional(Schema.Boolean),
  last_id: Schema.optional(Schema.NullOr(Schema.String)),
});

const anthropicRequest = (request: HttpClientRequest.HttpClientRequest, apiKey: string) =>
  request.pipe(
    HttpClientRequest.setHeader("x-api-key", apiKey),
    HttpClientRequest.setHeader("anthropic-version", ANTHROPIC_VERSION),
  );

const anthropic: TextGeneratorDriver = {
  kind: "anthropic",
  generate: (connection, model, prompt, options) => {
    const label = failureLabel(connection, options?.redactErrors);
    const request = anthropicRequest(
      HttpClientRequest.post(endpoint(connection, "/messages")).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          model,
          max_tokens: 8192,
          messages: [{ role: "user", content: prompt }],
        }),
      ),
      connection.apiKey,
    );
    return sendJson(connection, request, AnthropicMessage, options).pipe(
      Effect.flatMap((message) => {
        if (message.stop_reason === "max_tokens") {
          return Effect.fail(
            new TextGeneratorRequestError({
              detail: `${label} reached its output limit.`,
              reason: "output-limit",
            }),
          );
        }
        const text = message.content
          .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
          .join("")
          .trim();
        return text
          ? Effect.succeed(text)
          : Effect.fail(
              new TextGeneratorRequestError({
                detail: `${label} returned no text.`,
                reason: "no-text",
              }),
            );
      }),
      withTimeout(label, GENERATE_TIMEOUT),
    );
  },
  listModels: Effect.fn("TextGenerator.anthropic.listModels")(
    function* (connection) {
      const models = new Map<string, TextGeneratorModel>();
      let after: string | undefined;
      for (let page = 0; page < MAX_MODEL_PAGES; page++) {
        let request = HttpClientRequest.get(endpoint(connection, "/models")).pipe(
          HttpClientRequest.setUrlParam("limit", "1000"),
        );
        if (after) request = HttpClientRequest.setUrlParam(request, "after_id", after);
        const result = yield* sendJson(
          connection,
          anthropicRequest(request, connection.apiKey),
          AnthropicModelPage,
        );
        for (const entry of result.data) {
          const model = readModel({ id: entry.id, name: entry.display_name });
          if (model) models.set(model.id, model);
        }
        if (!result.has_more || !result.last_id || result.last_id === after) break;
        after = result.last_id;
      }
      return sortModels(models.values());
    },
    (effect, connection) => effect.pipe(withTimeout(connection.label, LIST_MODELS_TIMEOUT)),
  ),
};

export const TEXT_GENERATOR_DRIVERS: Readonly<Record<TextGeneratorKind, TextGeneratorDriver>> = {
  openaiCompatible: openAICompatible,
  anthropic,
};
