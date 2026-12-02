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
import { externalRequest, sseData, translateExternalStream } from "./OpenAiRelay.ts";
import { makeRelayCatalogue } from "./RelayCatalogue.ts";
import type { RelayConfig } from "./RelayConfig.ts";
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

type RelayFetch = (url: string, init: RequestInit) => Promise<Response>;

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

async function start(config: RelayConfig, upstream: RelayFetch) {
  const capability = `/${NodeCrypto.randomBytes(24).toString("hex")}`;
  const catalogue = makeRelayCatalogue(config);
  const ledger = makeToolTraceLedger();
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
      ) =>
        upstream(target, {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            "content-type": "application/json",
            accept: stream ? "text/event-stream" : "application/json",
            ...(authorization ? { authorization } : {}),
            ...(userAgent ? { "user-agent": userAgent } : {}),
          },
          body: JSON.stringify(payload),
        });
      const cloudCall = async (payload: unknown, stream: boolean, generation = false) => {
        const agent = request.headers["user-agent"];
        if (!bearer?.startsWith("Bearer ")) {
          reject(response, 401, "Sign in with Google to use the relay.");
          return;
        }
        const hasPayloadMarkers = generation
          ? containsGenerationRelayMarkers(
              payload,
              catalogue.forbidden(),
              catalogue.officialSlots(),
            )
          : containsRelayMarkers(payload, catalogue.forbidden(), catalogue.officialSlots());
        if (
          hasPayloadMarkers ||
          containsRelayMarkers(agent, catalogue.forbidden(), catalogue.officialSlots())
        ) {
          reject(response, 400, "An external relay marker was blocked before the Google request.");
          return;
        }
        return call(cloudCodeOrigin + path, payload, bearer, stream, agent);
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
        if (
          hasTranscript(body) ||
          containsRelayMarkers(body, catalogue.forbidden(), catalogue.officialSlots())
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
      if (route === "count" && target.source === "external") {
        const translated = externalRequest(target, projected.request);
        // This is an upper-bound UTF-8 estimate, not model usage or a provider tokenizer.
        writeJson(response, 200, {
          totalTokens: Buffer.byteLength(JSON.stringify(translated.body)),
        });
        return;
      }
      if (target.source === "external") {
        const translated = externalRequest(target, projected.request);
        const incoming = await successful(
          await call(
            translated.url,
            translated.body,
            target.apiKey ? `Bearer ${target.apiKey}` : undefined,
            true,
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
        const frames = translateExternalStream(target.wireApi, incoming.body, translated.offered);
        if (route === "generate") {
          const parts: unknown[] = [];
          let bytes = 0;
          let terminal: Awaited<ReturnType<typeof frames.next>>["value"] = undefined;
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
      } else {
        const upstreamModel = catalogue.upstreamModel(role);
        if (!upstreamModel) {
          reject(response, 400, "The Google model is not in this account's catalogue.");
          return;
        }
        const contents = projected.request.contents;
        const last = contents.at(-1);
        // Google rejects a final model-text turn. A fixed continuation preserves the handoff's role.
        const continueAfterText =
          route !== "count" &&
          last?.role === "model" &&
          last.parts.every((part) => typeof record(part)?.text === "string");
        const incoming = await successful(
          await cloudCall(
            {
              ...projected,
              model: upstreamModel,
              request: continueAfterText
                ? {
                    ...projected.request,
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
                : projected.request,
            },
            route === "stream",
            true,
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
      }
      response.end();
    } catch {
      reject(response, 502, "Antigravity relay could not complete the upstream request.");
    } finally {
      disconnect.abort();
      pending--;
    }
  }

  const server = NodeHttp.createServer((request, response) => {
    void handle(request, response).catch(() => reject(response, 502, "Antigravity relay failed."));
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
) {
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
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
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => start(config, upstream),
      catch: () =>
        new AntigravityRelayStartError({ detail: "Could not start the local Antigravity relay." }),
    }),
    (relay) => Effect.promise(relay.close),
  );
});
