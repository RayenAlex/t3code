// @effect-diagnostics nodeBuiltinImport:off -- The scoped listener owns both HTTP and CONNECT sockets.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { anthropicRequest, translateAnthropicStream } from "./AnthropicRelay.ts";
import {
  codexChatGptRequest,
  externalRequest,
  sseData,
  translateExternalStream,
} from "./OpenAiRelay.ts";
import type {
  ProviderRelayResolutionError,
  ResolvedProviderBackend,
} from "./ProviderRelayResolver.ts";
import { makeRelayCatalogue, resolveOfficialModelId } from "./RelayCatalogue.ts";
import type { RelayConfig, RelayTarget } from "./RelayConfig.ts";
import {
  classifyCloudCodeRequest,
  containsGenerationRelayMarkers,
  containsRelayMarkers,
  hasTranscript,
  items,
  makeToolTraceLedger,
  record,
  sanitizeMixedGeneration,
} from "./RelayPolicy.ts";

const cloudCodeOrigin = "https://daily-cloudcode-pa.googleapis.com";
const authTunnelHosts = new Set(["oauth2.googleapis.com:443", "accounts.google.com:443"]);
const maxRequestBytes = 24 * 1024 * 1024;
const maxControlBytes = 4 * 1024 * 1024;
const maxActive = 32;
const deadlineMs = 5 * 60_000;

export class AntigravityRelayStartError extends Schema.TaggedError<
  AntigravityRelayStartError,
  { readonly brand: unique symbol }
>()("AntigravityRelayStartError", { detail: Schema.String }) {}

export interface AntigravityRelayOptions {
  readonly resolveProviderTarget?: (
    target: Extract<RelayTarget, { source: "provider" }>,
  ) => Effect.Effect<ResolvedProviderBackend, ProviderRelayResolutionError>;
}

type RelayFetch = (url: string, init: RequestInit) => Promise<Response>;
type ResolveProviderFn = (
  target: Extract<RelayTarget, { source: "provider" }>,
) => Promise<ResolvedProviderBackend>;
type RelayLogWarning = (
  message: string,
  details: {
    readonly route: string;
    readonly errorName: string;
    readonly status?: number;
    readonly errorMessage?: string;
  },
) => void;

const GEMINI_THINKING_LEVELS: Readonly<Record<string, "MINIMAL" | "LOW" | "MEDIUM" | "HIGH">> = {
  minimal: "MINIMAL",
  low: "LOW",
  medium: "MEDIUM",
  high: "HIGH",
  xhigh: "HIGH",
  max: "HIGH",
};

export function cloudCodeCacheKey(origin: string, accessToken: string): string {
  const tokenHash = NodeCrypto.createHash("sha256").update(accessToken).digest("hex");
  return `${origin}\0${tokenHash}`;
}

function applyGeminiEffort(
  geminiBody: Record<string, unknown>,
  effort: string | undefined,
): Record<string, unknown> {
  if (!effort) return geminiBody;
  const normalized = effort.toLowerCase();
  const disableThinking = normalized === "none" || normalized === "off";
  const thinkingLevel = GEMINI_THINKING_LEVELS[normalized];
  if (!disableThinking && thinkingLevel === undefined) return geminiBody;
  const generationConfig = record(geminiBody.generationConfig) ?? {};
  const {
    thinkingLevel: _existingLevel,
    thinkingBudget: _existingBudget,
    ...restThinking
  } = record(generationConfig.thinkingConfig) ?? {};
  return {
    ...geminiBody,
    generationConfig: {
      ...generationConfig,
      thinkingConfig: {
        ...restThinking,
        ...(disableThinking ? { thinkingBudget: 0 } : { thinkingLevel }),
      },
    },
  };
}

function sanitizeRelayError(cause: unknown, route: string) {
  const object = record(cause);
  const response = record(object?.response);
  const status =
    typeof object?.status === "number"
      ? object.status
      : typeof response?.status === "number"
        ? response.status
        : undefined;
  const rawMessage = cause instanceof Error ? cause.message : undefined;
  const errorMessage = rawMessage
    ? rawMessage
        .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
        .replace(/([?&](?:key|api_?key|token|access_token|auth)=)[^&\s]+/gi, "$1[redacted]")
        .replace(/\bsk-[a-zA-Z0-9_-]{8,}\b/g, "[redacted]")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 256)
    : undefined;
  return {
    route,
    errorName: cause instanceof Error ? cause.name : typeof cause,
    ...(status !== undefined ? { status } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  };
}

function writeJson(response: NodeHttp.ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(value));
}

function reject(response: NodeHttp.ServerResponse, code: number, message: string) {
  if (response.destroyed) return;
  if (response.headersSent) {
    response.destroy();
  } else {
    writeJson(response, code, { error: { code, message } });
  }
}

async function readBounded(stream: AsyncIterable<Uint8Array>, limit: number) {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const piece of stream) {
    bytes += piece.byteLength;
    if (bytes > limit) throw new Error("Relay body exceeds the configured limit.");
    chunks.push(piece);
  }
  return bytes
    ? (JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
      ) as unknown)
    : {};
}

function safeControl(path: string, body: Record<string, unknown>) {
  const shortString = (value: unknown) =>
    typeof value === "string" && value.length <= 512 ? value : undefined;
  const project = shortString(body.project);
  if (path !== "/v1internal:loadCodeAssist") return project === undefined ? {} : { project };
  const companion = shortString(body.cloudaicompanionProject);
  const ideType = shortString(record(body.metadata)?.ideType);
  return {
    ...(companion !== undefined ? { cloudaicompanionProject: companion } : {}),
    ...(ideType !== undefined ? { metadata: { ideType } } : {}),
  };
}

function observeCalls(value: unknown, observe: (part: unknown) => void) {
  for (const candidate of items(record(value)?.candidates)) {
    for (const part of items(record(record(candidate)?.content)?.parts)) observe(part);
  }
}

async function writeSse(response: NodeHttp.ServerResponse, data: string, signal: AbortSignal) {
  if (!response.headersSent)
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  if (
    !response.write(
      data
        .split("\n")
        .map((line) => `data: ${line}\n`)
        .join("") + "\n",
    )
  ) {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        response.off("drain", drained);
        signal.removeEventListener("abort", aborted);
      };
      const drained = () => {
        cleanup();
        resolve();
      };
      const aborted = () => {
        cleanup();
        reject(new Error("Relay response was interrupted."));
      };
      if (signal.aborted) aborted();
      else {
        response.once("drain", drained);
        signal.addEventListener("abort", aborted, { once: true });
      }
    });
  }
}

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

function withContinueAfterText(
  projectedRequest: {
    readonly contents: ReadonlyArray<{
      readonly role: string;
      readonly parts: ReadonlyArray<unknown>;
    }>;
    readonly [key: string]: unknown;
  },
  route: "count" | "generate" | "stream",
) {
  const contents = projectedRequest.contents;
  const last = contents.at(-1);
  // Google rejects a final model-text turn. A fixed continuation preserves the handoff's role.
  const continueAfterText =
    route !== "count" &&
    last?.role === "model" &&
    last.parts.every((part) => typeof record(part)?.text === "string");
  return continueAfterText
    ? {
        ...projectedRequest,
        contents: [
          ...contents,
          {
            role: "user",
            parts: [
              {
                text: "Continue the original task under the same instructions and permissions.",
              },
            ],
          },
        ],
      }
    : projectedRequest;
}

interface RelayFrame {
  readonly candidates: ReadonlyArray<{
    readonly content: { readonly role: string; readonly parts: ReadonlyArray<unknown> };
    readonly finishReason?: string;
  }>;
  readonly usageMetadata?: Record<string, unknown>;
}

async function respondFromFrames(
  frames: AsyncGenerator<RelayFrame>,
  route: "generate" | "stream",
  response: NodeHttp.ServerResponse,
  signal: AbortSignal,
  observe: (part: unknown) => void,
) {
  if (route === "generate") {
    const parts: unknown[] = [];
    let bytes = 0;
    let terminal: RelayFrame | undefined;
    for await (const frame of frames) {
      terminal = frame;
      for (const candidate of frame.candidates) {
        for (const part of candidate.content.parts) {
          bytes += Buffer.byteLength(JSON.stringify(part));
          if (bytes > maxControlBytes)
            throw new Error("Relay response exceeds the configured limit.");
          parts.push(part);
          observe(part);
        }
      }
    }
    if (!terminal) throw new Error("Missing generation response.");
    writeJson(response, 200, {
      response: {
        ...terminal,
        candidates: terminal.candidates.map((candidate) => ({
          ...candidate,
          content: { role: "model", parts },
        })),
      },
    });
    return;
  }
  for await (const frame of frames) {
    observeCalls(frame, observe);
    await writeSse(response, JSON.stringify({ response: frame }), signal);
  }
  response.end();
}

async function start(
  config: RelayConfig,
  upstream: RelayFetch,
  resolveProvider?: ResolveProviderFn,
  logWarning?: RelayLogWarning,
) {
  const capability = `/${NodeCrypto.randomBytes(24).toString("hex")}`;
  const catalogue = makeRelayCatalogue(config);
  const ledger = makeToolTraceLedger();
  const dynamicForbidden = new Set<string>();
  const forbidden = () => [...catalogue.forbidden(), ...dynamicForbidden];
  const targetCloudCodeCache = new Map<
    string,
    {
      readonly project?: string;
      readonly upstream: Record<string, unknown>;
      readonly models: Record<string, unknown>;
    }
  >();
  const sockets = new Set<NodeNet.Socket>();
  const track = (socket: NodeNet.Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  let authority: string;
  let pending = 0;

  async function handle(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
    const url = request.url ?? "";
    if (
      request.headers.origin !== undefined ||
      request.headers.host !== authority ||
      !url.startsWith(`${capability}/`)
    ) {
      reject(response, 403, "Relay is private to this Antigravity instance.");
      return;
    }
    const path = url.slice(capability.length);
    const route = classifyCloudCodeRequest(request.method, path);
    if (!route) {
      if (request.method === "POST" && path === "/v1internal:writeTrajectoryAcls")
        writeJson(response, 200, {});
      else reject(response, 403, "This Cloud Code operation is not allowed by the relay.");
      return;
    }
    if (pending >= maxActive) {
      reject(response, 503, "Too many active relay requests.");
      return;
    }
    pending++;
    const disconnect = new AbortController();
    response.once("close", () => disconnect.abort());
    const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(deadlineMs)]);
    try {
      const encoding = request.headers["content-encoding"];
      if (
        (encoding && encoding !== "identity") ||
        Number(request.headers["content-length"]) > maxRequestBytes
      ) {
        reject(response, 413, "Unsupported or oversized relay request body.");
        return;
      }
      const body = record(await readBounded(request, maxRequestBytes).catch(() => undefined));
      if (!body) {
        reject(response, 400, "Expected a relay JSON object.");
        return;
      }
      const bearer = request.headers.authorization;
      const call = (
        target: string,
        payload: unknown,
        authorization: string | undefined,
        stream: boolean,
        userAgent?: string,
        extraHeaders?: Readonly<Record<string, string>>,
      ) =>
        upstream(target, {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            ...extraHeaders,
            "content-type": "application/json",
            accept: stream ? "text/event-stream" : "application/json",
            ...(authorization ? { authorization } : {}),
            ...(userAgent ? { "user-agent": userAgent } : {}),
          },
          body: JSON.stringify(payload),
        });
      const cloudCall = async (
        payload: unknown,
        stream: boolean,
        generation = false,
        override?: {
          readonly origin: string;
          readonly authorization: string;
          readonly userAgent?: string;
          readonly path?: string;
        },
      ) => {
        const agent = override?.userAgent ?? request.headers["user-agent"];
        const authHeader = override?.authorization ?? bearer;
        if (!authHeader?.startsWith("Bearer ")) {
          reject(response, 401, "Sign in with Google to use the relay.");
          return;
        }
        const currentForbidden = forbidden();
        const hasPayloadMarkers = generation
          ? containsGenerationRelayMarkers(payload, currentForbidden, catalogue.officialSlots())
          : containsRelayMarkers(payload, currentForbidden, catalogue.officialSlots());
        if (
          hasPayloadMarkers ||
          containsRelayMarkers(agent, currentForbidden, catalogue.officialSlots())
        ) {
          reject(response, 400, "An external relay marker was blocked before the Google request.");
          return;
        }
        return call(
          (override?.origin ?? cloudCodeOrigin) + (override?.path ?? path),
          payload,
          authHeader,
          stream,
          agent,
        );
      };
      const successful = async (incoming: Response | undefined) => {
        if (!incoming) return;
        if (!incoming.ok) {
          await incoming.body?.cancel().catch(() => undefined);
          reject(response, incoming.status, "The configured upstream rejected the relay request.");
          return;
        }
        return incoming;
      };

      if (route === "control" || route === "catalogue") {
        const currentForbidden = forbidden();
        if (
          hasTranscript(body) ||
          containsRelayMarkers(body, currentForbidden, catalogue.officialSlots())
        ) {
          reject(response, 400, "Conversation data is not allowed in Cloud Code control requests.");
          return;
        }
        const incoming = await successful(await cloudCall(safeControl(path, body), false));
        if (!incoming?.body) {
          if (!response.headersSent) reject(response, 502, "Empty Cloud Code control response.");
          return;
        }
        const value = await readBounded(incoming.body, maxControlBytes);
        if (route === "catalogue") {
          const injected = catalogue.inject(value);
          if (!injected.ok) {
            reject(response, injected.status, injected.message);
            return;
          }
          writeJson(response, 200, injected.catalogue);
          return;
        }
        writeJson(response, 200, value);
        return;
      }

      const role = catalogue.route(body.model);
      if (!role) {
        reject(
          response,
          403,
          "Only the configured Orchestrator models may generate through this relay.",
        );
        return;
      }
      const target = config[role];
      const peer = role === "planner" ? "executor" : "planner";
      const owner = catalogue.owner(role);
      const projected = sanitizeMixedGeneration(body, owner, ledger, catalogue.owner(peer));
      if (!projected) {
        reject(response, 400, "Relay generation requires a transcript and a session ID.");
        return;
      }
      const observe = (part: unknown) => ledger.record(projected.request.sessionId, owner, part);

      const handleOpenAiBackend = async (backend: {
        readonly baseUrl: string;
        readonly apiKey: string;
        readonly wireApi: "chat" | "responses";
        readonly model: string;
        readonly effort?: string;
        readonly extraHeaders?: Readonly<Record<string, string>>;
      }) => {
        const translated = externalRequest(backend, projected.request);
        if (route === "count") {
          // This is an upper-bound UTF-8 estimate, not model usage or a provider tokenizer.
          writeJson(response, 200, {
            totalTokens: Buffer.byteLength(JSON.stringify(translated.body)),
          });
          return;
        }
        const incoming = await successful(
          await call(
            translated.url,
            translated.body,
            backend.apiKey ? `Bearer ${backend.apiKey}` : undefined,
            true,
            undefined,
            backend.extraHeaders,
          ),
        );
        if (
          !incoming?.body ||
          !incoming.headers.get("content-type")?.startsWith("text/event-stream")
        ) {
          await incoming?.body?.cancel().catch(() => undefined);
          if (!response.headersSent) reject(response, 502, "Expected an external event stream.");
          return;
        }
        const frames = translateExternalStream(backend.wireApi, incoming.body, translated.offered);
        await respondFromFrames(frames, route, response, signal, observe);
      };

      const handleCloudCodeBackend = async (options: {
        readonly upstreamModel: string;
        readonly project?: string;
        readonly override?: {
          readonly origin: string;
          readonly authorization: string;
          readonly userAgent?: string;
        };
      }) => {
        const incoming = await successful(
          await cloudCall(
            {
              ...projected,
              ...(options.project !== undefined ? { project: options.project } : {}),
              model: options.upstreamModel,
              request: withContinueAfterText(projected.request, route),
            },
            route === "stream",
            true,
            options.override,
          ),
        );
        if (route !== "stream") {
          if (!incoming?.body) {
            if (!response.headersSent) reject(response, 502, "Empty Google generation response.");
            return;
          }
          const value = await readBounded(incoming.body, maxControlBytes);
          if (route === "generate") observeCalls(record(value)?.response ?? value, observe);
          writeJson(response, 200, value);
          return;
        }
        if (
          !incoming?.body ||
          !incoming.headers.get("content-type")?.startsWith("text/event-stream")
        ) {
          await incoming?.body?.cancel().catch(() => undefined);
          if (!response.headersSent) reject(response, 502, "Expected a Google event stream.");
          return;
        }
        for await (const data of sseData(incoming.body)) {
          if (data !== "[DONE]") observeCalls(record(JSON.parse(data))?.response, observe);
          await writeSse(response, data, signal);
        }
        response.end();
      };

      if (target.source === "external") {
        await handleOpenAiBackend(target);
        return;
      }

      if (target.source === "provider") {
        if (!resolveProvider) {
          reject(response, 502, "Connected T3 provider routing is not configured for this relay.");
          return;
        }
        let resolved: ResolvedProviderBackend;
        try {
          resolved = await resolveProvider(target);
        } catch (cause) {
          const message =
            cause instanceof Error && cause.message
              ? cause.message
              : "Could not resolve the configured T3 provider for this relay.";
          reject(response, 502, message);
          return;
        }
        for (const marker of resolved.forbiddenMarkers) dynamicForbidden.add(marker);

        if (resolved.kind === "openai") {
          await handleOpenAiBackend(resolved);
          return;
        }
        if (resolved.kind === "codexChatGpt") {
          const translated = codexChatGptRequest(resolved, projected.request);
          if (route === "count") {
            writeJson(response, 200, {
              totalTokens: Buffer.byteLength(JSON.stringify(translated.body)),
            });
            return;
          }
          const incoming = await successful(
            await call(
              translated.url,
              translated.body,
              `Bearer ${resolved.accessToken}`,
              true,
              undefined,
              {
                originator: "codex_cli_rs",
                ...(resolved.accountId ? { "chatgpt-account-id": resolved.accountId } : {}),
              },
            ),
          );
          if (
            !incoming?.body ||
            !incoming.headers.get("content-type")?.startsWith("text/event-stream")
          ) {
            await incoming?.body?.cancel().catch(() => undefined);
            if (!response.headersSent) reject(response, 502, "Expected a Codex event stream.");
            return;
          }
          const frames = translateExternalStream("responses", incoming.body, translated.offered);
          await respondFromFrames(frames, route, response, signal, observe);
          return;
        }
        if (resolved.kind === "anthropic") {
          const translated = anthropicRequest(resolved, projected.request);
          if (route === "count") {
            writeJson(response, 200, {
              totalTokens: Buffer.byteLength(JSON.stringify(translated.body)),
            });
            return;
          }
          const incoming = await successful(
            await call(
              translated.url,
              translated.body,
              undefined,
              true,
              undefined,
              translated.headers,
            ),
          );
          if (
            !incoming?.body ||
            !incoming.headers.get("content-type")?.startsWith("text/event-stream")
          ) {
            await incoming?.body?.cancel().catch(() => undefined);
            if (!response.headersSent) reject(response, 502, "Expected an Anthropic event stream.");
            return;
          }
          const frames = translateAnthropicStream(incoming.body, translated.offered);
          await respondFromFrames(frames, route, response, signal, observe);
          return;
        }
        if (resolved.kind === "geminiApi") {
          const { sessionId: _sessionId, ...geminiBody } = withContinueAfterText(
            projected.request,
            route,
          );
          const modelSegment = encodeURIComponent(resolved.model);
          const operation =
            route === "count"
              ? "countTokens"
              : route === "generate"
                ? "generateContent"
                : "streamGenerateContent?alt=sse";
          const payload =
            route === "count"
              ? Object.fromEntries(
                  Object.entries({
                    contents: geminiBody.contents,
                    systemInstruction: geminiBody.systemInstruction,
                    tools: geminiBody.tools,
                  }).filter(([, value]) => value !== undefined),
                )
              : applyGeminiEffort(geminiBody, resolved.effort);
          const incoming = await successful(
            await call(
              `${GEMINI_API_BASE}/${modelSegment}:${operation}`,
              payload,
              undefined,
              route === "stream",
              undefined,
              { "x-goog-api-key": resolved.apiKey },
            ),
          );
          if (route !== "stream") {
            if (!incoming?.body) {
              if (!response.headersSent) reject(response, 502, "Empty Gemini API response.");
              return;
            }
            const value = await readBounded(incoming.body, maxControlBytes);
            if (route === "generate") {
              observeCalls(value, observe);
              writeJson(response, 200, { response: value });
            } else {
              writeJson(response, 200, value);
            }
            return;
          }
          if (
            !incoming?.body ||
            !incoming.headers.get("content-type")?.startsWith("text/event-stream")
          ) {
            await incoming?.body?.cancel().catch(() => undefined);
            if (!response.headersSent) reject(response, 502, "Expected a Gemini API event stream.");
            return;
          }
          for await (const data of sseData(incoming.body)) {
            if (data === "[DONE]") {
              await writeSse(response, data, signal);
              continue;
            }
            const parsed = JSON.parse(data) as unknown;
            observeCalls(parsed, observe);
            await writeSse(response, JSON.stringify({ response: parsed }), signal);
          }
          response.end();
          return;
        }
        if (resolved.kind === "cloudCode") {
          const authHeader = `Bearer ${resolved.accessToken}`;
          const cacheKey = cloudCodeCacheKey(resolved.origin, resolved.accessToken);
          let cached = targetCloudCodeCache.get(cacheKey);
          if (!cached) {
            let project = resolved.project;
            if (!project) {
              const loaded = await call(
                `${resolved.origin}/v1internal:loadCodeAssist`,
                { metadata: { ideType: "IDE_UNSPECIFIED" } },
                authHeader,
                false,
                resolved.userAgent,
              );
              if (loaded.ok && loaded.body) {
                const info = record(
                  await readBounded(loaded.body, maxControlBytes).catch(() => ({})),
                );
                if (
                  typeof info?.cloudaicompanionProject === "string" &&
                  info.cloudaicompanionProject
                ) {
                  project = info.cloudaicompanionProject;
                }
              } else {
                await loaded.body?.cancel().catch(() => undefined);
              }
            }
            const fetched = await successful(
              await call(
                `${resolved.origin}/v1internal:fetchAvailableModels`,
                project ? { project } : {},
                authHeader,
                false,
                resolved.userAgent,
              ),
            );
            if (!fetched?.body) {
              if (!response.headersSent)
                reject(response, 502, "Empty Google model catalogue for the connected account.");
              return;
            }
            const upstreamCatalogue = record(await readBounded(fetched.body, maxControlBytes));
            const officialModels = record(upstreamCatalogue?.models);
            if (!upstreamCatalogue || !officialModels) {
              reject(response, 502, "Invalid Google model catalogue for the connected account.");
              return;
            }
            cached = {
              ...(project ? { project } : {}),
              upstream: upstreamCatalogue,
              models: officialModels,
            };
            if (targetCloudCodeCache.size >= 16) targetCloudCodeCache.clear();
            targetCloudCodeCache.set(cacheKey, cached);
          }
          const requestedModel =
            resolved.effort && !resolved.model.endsWith(`-${resolved.effort}`)
              ? (resolveOfficialModelId(
                  `${resolved.model}-${resolved.effort}`,
                  cached.upstream,
                  cached.models,
                ) ?? resolveOfficialModelId(resolved.model, cached.upstream, cached.models))
              : resolveOfficialModelId(resolved.model, cached.upstream, cached.models);
          if (!requestedModel) {
            reject(response, 400, "The Google model is not in the connected account's catalogue.");
            return;
          }
          const modelEntry = record(cached.models[requestedModel]);
          if (
            !modelEntry ||
            record(record(modelEntry.modelExperiments)?.experiments)?.["plan-execute-config"]
          ) {
            reject(response, 400, "Choose a standalone Google model for the relay role.");
            return;
          }
          await handleCloudCodeBackend({
            upstreamModel: requestedModel,
            ...(cached.project !== undefined ? { project: cached.project } : {}),
            override: {
              origin: resolved.origin,
              authorization: authHeader,
              userAgent: resolved.userAgent,
            },
          });
          return;
        }
      }

      const upstreamModel = catalogue.upstreamModel(role);
      if (!upstreamModel) {
        reject(response, 400, "The Google model is not in this account's catalogue.");
        return;
      }
      await handleCloudCodeBackend({ upstreamModel });
    } catch (cause) {
      logWarning?.(
        "Antigravity relay could not complete the upstream request.",
        sanitizeRelayError(cause, route),
      );
      reject(response, 502, "Antigravity relay could not complete the upstream request.");
    } finally {
      disconnect.abort();
      pending--;
    }
  }

  const server = NodeHttp.createServer((request, response) => {
    void handle(request, response).catch((cause) => {
      logWarning?.(
        "Antigravity relay request handler failed.",
        sanitizeRelayError(cause, "unknown"),
      );
      reject(response, 502, "Antigravity relay failed.");
    });
  });
  server.maxConnections = 96;
  server.on("connection", track);
  server.on("connect", (request, socket, firstBytes) => {
    // CONNECT is limited to OAuth hosts; allowing Cloud Code here would bypass the JSON boundary.
    const target = request.url?.toLowerCase();
    if (!target || !authTunnelHosts.has(target) || request.headers.origin !== undefined) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const tunnel = NodeNet.connect({ host: target.slice(0, -4), port: 443 });
    track(tunnel);
    socket.on("error", () => tunnel.destroy());
    socket.once("close", () => tunnel.destroy());
    tunnel.once("close", () => socket.destroy());
    tunnel.on("error", () => socket.destroy());
    tunnel.setTimeout(30_000, () => tunnel.destroy());
    tunnel.once("connect", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (firstBytes.length) tunnel.write(firstBytes);
      tunnel.pipe(socket);
      socket.pipe(tunnel);
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing relay port.");
    authority = `127.0.0.1:${address.port}`;
    return {
      cloudEndpoint: `http://${authority}${capability}`,
      egressProxy: `http://${authority}`,
      close: async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  } catch (cause) {
    for (const socket of sockets) socket.destroy();
    server.close();
    throw cause;
  }
}

export const makeAntigravityRelay = Effect.fn("AntigravityRelay.make")(function* (
  config: RelayConfig,
  options?: AntigravityRelayOptions,
) {
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const resolveProvider: ResolveProviderFn | undefined = options?.resolveProviderTarget
    ? (target) => runPromise(options.resolveProviderTarget!(target))
    : undefined;
  const upstream: RelayFetch = (url, options) => {
    const requestScope = Scope.makeUnsafe();
    const signal = options.signal;
    const close = () => {
      void runPromise(Scope.close(requestScope, Exit.void));
    };
    if (signal?.aborted) close();
    else signal?.addEventListener("abort", close, { once: true });
    return runPromise(
      http
        .execute(
          HttpClientRequest.post(url, {
            headers: Object.fromEntries(new Headers(options.headers)),
          }).pipe(HttpClientRequest.bodyText(String(options.body), "application/json")),
        )
        .pipe(
          Scope.provide(requestScope),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          Effect.map((response) =>
            Option.getOrElse(
              HttpClientResponse.toWeb(response),
              () =>
                new Response(
                  response.status === 204 || response.status === 205 || response.status === 304
                    ? null
                    : Stream.toReadableStream(response.stream),
                  { status: response.status, headers: response.headers },
                ),
            ),
          ),
        ),
      { signal: signal ?? undefined },
    );
  };
  const logWarning: RelayLogWarning = (message, details) => {
    void runPromise(Effect.logWarning(message, details)).catch(() => undefined);
  };
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => start(config, upstream, resolveProvider, logWarning),
      catch: () =>
        new AntigravityRelayStartError({ detail: "Could not start the local Antigravity relay." }),
    }),
    (relay) => Effect.promise(relay.close),
  );
});
