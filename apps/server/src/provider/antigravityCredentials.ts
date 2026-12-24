import type { AntigravityAuthMethod } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  type AntigravityKeyringError,
  readAntigravityCliKeyringSecret,
} from "./antigravityKeyring.ts";

export type AntigravityOAuthMethod = Extract<
  AntigravityAuthMethod,
  "oauth-personal" | "oauth-business"
>;

export class AntigravityCredentialError extends Schema.TaggedError<
  AntigravityCredentialError,
  { readonly brand: unique symbol }
>()("AntigravityCredentialError", {
  reason: Schema.Literals(["missing", "expired", "readFailed", "refreshFailed"]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export type ResolvedAntigravityOAuthCredential =
  | {
      readonly source: "tokenFile";
      readonly accessToken: string;
      readonly expiresAt: number;
      readonly projectId?: string;
      readonly tokenFingerprint: string;
    }
  | {
      readonly source: "cliToken";
      readonly accessToken: string;
      readonly expiresAt: number;
      readonly refreshToken?: string;
    };

export interface AntigravityOAuthCredentialInput {
  readonly profileDirectory: string;
  readonly authMethod: AntigravityOAuthMethod;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly environment?: NodeJS.ProcessEnv;
  readonly readKeyringSecret?: Effect.Effect<string | undefined, AntigravityKeyringError>;
  readonly forTextGeneration?: boolean;
}

const ANTIGRAVITY_ACP_DIR = "antigravity-acp";
const ANTIGRAVITY_TOKEN_FILE = "acp_token.json";
export const ANTIGRAVITY_CLI_TOKEN_FILE = "antigravity-oauth-token";
const ANTIGRAVITY_CLI_UNIFIED_TOKEN_FILE = `${ANTIGRAVITY_CLI_TOKEN_FILE}-unified`;
const ANTIGRAVITY_CLI_UNIFIED_SESSION_MARKER = `${ANTIGRAVITY_CLI_UNIFIED_TOKEN_FILE}-session`;
const ANTIGRAVITY_TOKEN_EXPIRY_BUFFER_MS = 60_000;
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };

const AntigravityTokenFile = Schema.Struct({
  client_id: Schema.NonEmptyString,
  client_secret: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  project_id: Schema.optional(Schema.String),
});
const AntigravityCliTokenFile = Schema.Struct({
  token: Schema.Struct({
    access_token: Schema.NonEmptyString,
    refresh_token: Schema.optional(Schema.String),
    expiry: Schema.optional(Schema.String),
  }),
  auth_method: Schema.optional(Schema.Unknown),
});
const GoogleTokenResponse = Schema.Struct({
  access_token: Schema.NonEmptyString,
  expires_in: Schema.Number.check(Schema.isGreaterThan(0)),
});

const decodeTokenFile = Schema.decodeEffect(Schema.fromJsonString(AntigravityTokenFile));
const decodeCliTokenFile = Schema.decodeEffect(Schema.fromJsonString(AntigravityCliTokenFile));
const decodeTokenResponse = Schema.decodeUnknownEffect(GoogleTokenResponse);

function allowsAntigravityUnifiedLogin(environment?: NodeJS.ProcessEnv): boolean {
  return ["", "1", "true", "on"].includes(
    (environment?.AGY_UNIFIED_LOGIN ?? "").trim().toLowerCase(),
  );
}

export const resolveActiveAntigravityCliTokenPath = Effect.fn(
  "antigravityCredentials.resolveActiveAntigravityCliTokenPath",
)(function* (profileDirectory: string, environment?: NodeJS.ProcessEnv) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const acpDirectory = path.join(profileDirectory, ANTIGRAVITY_ACP_DIR);
  if (
    allowsAntigravityUnifiedLogin(environment) &&
    (yield* fs.exists(path.join(acpDirectory, ANTIGRAVITY_CLI_UNIFIED_SESSION_MARKER)))
  ) {
    return {
      filePath: path.join(acpDirectory, ANTIGRAVITY_CLI_UNIFIED_TOKEN_FILE),
      isUnified: true,
    } as const;
  }
  return {
    filePath: path.join(acpDirectory, ANTIGRAVITY_CLI_TOKEN_FILE),
    isUnified: false,
  } as const;
});

function antigravityCredentialPaths(path: Path.Path, profileDirectory: string) {
  const acpDirectory = path.join(profileDirectory, ANTIGRAVITY_ACP_DIR);
  return {
    acpDirectory,
    tokenPath: path.join(acpDirectory, ANTIGRAVITY_TOKEN_FILE),
    cliTokenPath: path.join(acpDirectory, ANTIGRAVITY_CLI_TOKEN_FILE),
  };
}

export const hasAntigravityOAuthTokenFiles = Effect.fn("hasAntigravityOAuthTokenFiles")(function* (
  profileDirectory: string,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { cliTokenPath, tokenPath } = antigravityCredentialPaths(path, profileDirectory);
  const activeCliTokenPath = yield* resolveActiveAntigravityCliTokenPath(
    profileDirectory,
    environment,
  ).pipe(
    Effect.map(({ filePath }) => filePath),
    Effect.orElseSucceed(() => cliTokenPath),
  );
  for (const filePath of [activeCliTokenPath, tokenPath]) {
    const hasNonEmptyFile = yield* fs.stat(filePath).pipe(
      Effect.map((info) => info.type === "File" && info.size > 0n),
      Effect.orElseSucceed(() => false),
    );
    if (hasNonEmptyFile) return true;
  }
  return false;
});

const readStoredAntigravityCredential = Effect.fn(
  "antigravityCredentials.readStoredAntigravityCredential",
)(function* (input: AntigravityOAuthCredentialInput) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { tokenPath } = antigravityCredentialPaths(path, input.profileDirectory);

  const hasTokenFile = yield* fs.exists(tokenPath).pipe(
    Effect.mapError(
      (cause) =>
        new AntigravityCredentialError({
          reason: "readFailed",
          detail: "Could not check Antigravity credentials on disk.",
          cause,
        }),
    ),
  );
  if (hasTokenFile) {
    const token = yield* fs.readFileString(tokenPath).pipe(
      Effect.flatMap(decodeTokenFile),
      Effect.mapError(
        (cause) =>
          new AntigravityCredentialError({
            reason: "readFailed",
            detail: "Could not read Antigravity OAuth credentials.",
            cause,
          }),
      ),
    );
    if (input.forTextGeneration && token.project_id) {
      return yield* new AntigravityCredentialError({
        reason: "readFailed",
        detail:
          "Antigravity's legacy project-bound sign-in cannot be used for isolated text generation. Sign in again with a current Antigravity runtime.",
      });
    }
    return {
      kind: "tokenFile" as const,
      token,
      tokenFingerprint: `${token.client_id}\0${token.refresh_token}\0${token.project_id ?? ""}`,
    };
  }

  const { filePath: cliTokenPath, isUnified } = yield* resolveActiveAntigravityCliTokenPath(
    input.profileDirectory,
    input.environment,
  ).pipe(
    Effect.mapError(
      (cause) =>
        new AntigravityCredentialError({
          reason: "readFailed",
          detail: "Could not check Antigravity CLI credentials on disk.",
          cause,
        }),
    ),
  );
  const hasCliTokenFile = yield* fs.exists(cliTokenPath).pipe(
    Effect.mapError(
      (cause) =>
        new AntigravityCredentialError({
          reason: "readFailed",
          detail: "Could not check Antigravity CLI credentials on disk.",
          cause,
        }),
    ),
  );
  const stored = hasCliTokenFile
    ? yield* fs.readFileString(cliTokenPath).pipe(
        Effect.mapError(
          (cause) =>
            new AntigravityCredentialError({
              reason: "readFailed",
              detail: "Could not read Antigravity CLI credentials.",
              cause,
            }),
        ),
      )
    : !isUnified && input.authMethod === "oauth-business" && !input.forTextGeneration
      ? yield* (
          input.readKeyringSecret ??
          readAntigravityCliKeyringSecret(input.platform, input.architecture)
        ).pipe(
          Effect.mapError(
            (cause) =>
              new AntigravityCredentialError({
                reason: "readFailed",
                detail: "Could not read Antigravity credentials from the system keyring.",
                cause,
              }),
          ),
        )
      : undefined;

  if (stored === undefined) {
    return yield* new AntigravityCredentialError({
      reason: "missing",
      detail: input.forTextGeneration
        ? "Sign in to this Antigravity instance with file-backed OAuth before using it for text generation."
        : "No stored Antigravity OAuth sign-in was found.",
    });
  }

  const { token, auth_method } = yield* decodeCliTokenFile(stored).pipe(
    Effect.mapError(
      (cause) =>
        new AntigravityCredentialError({
          reason: "readFailed",
          detail: "Could not decode Antigravity CLI credentials.",
          cause,
        }),
    ),
  );

  if (
    input.forTextGeneration &&
    auth_method === "consumer" &&
    input.authMethod !== "oauth-personal"
  ) {
    return yield* new AntigravityCredentialError({
      reason: "readFailed",
      detail: "Sign in with the configured Gemini Enterprise account before using text generation.",
    });
  }
  const now = yield* Clock.currentTimeMillis;
  const expiresAt = Date.parse(token.expiry ?? "");
  if (!(expiresAt > now + ANTIGRAVITY_TOKEN_EXPIRY_BUFFER_MS)) {
    return yield* new AntigravityCredentialError({
      reason: "expired",
      detail: input.forTextGeneration
        ? "Antigravity's saved sign-in has expired. Start a regular Antigravity turn to renew it before using text generation."
        : "Antigravity's saved sign-in has expired.",
    });
  }

  return {
    kind: "cliToken" as const,
    accessToken: token.access_token,
    expiresAt,
    ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
  };
});

export const isAntigravityCredentialCurrent = Effect.fn("isAntigravityCredentialCurrent")(
  function* (input: AntigravityOAuthCredentialInput, previous: ResolvedAntigravityOAuthCredential) {
    const current = yield* readStoredAntigravityCredential(input);
    return current.kind === "tokenFile"
      ? previous.source === "tokenFile" && current.tokenFingerprint === previous.tokenFingerprint
      : previous.source === "cliToken" &&
          current.accessToken === previous.accessToken &&
          current.refreshToken === previous.refreshToken;
  },
);

export const validateAntigravityOAuthCredentials = Effect.fn("validateAntigravityOAuthCredentials")(
  function* (
    input: AntigravityOAuthCredentialInput,
  ): Effect.fn.Return<void, AntigravityCredentialError, FileSystem.FileSystem | Path.Path> {
    yield* readStoredAntigravityCredential(input);
  },
);

export function makeAntigravityOAuthCredentialLoader() {
  const cachedByProfile = new Map<
    string,
    { readonly fingerprint: string; readonly accessToken: string; readonly expiresAt: number }
  >();
  let generation = 0;

  const resolve = Effect.fn("AntigravityOAuthCredentialLoader.resolve")(function* (
    input: AntigravityOAuthCredentialInput,
  ): Effect.fn.Return<
    ResolvedAntigravityOAuthCredential,
    AntigravityCredentialError,
    FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
  > {
    const startedGeneration = generation;
    const stored = yield* readStoredAntigravityCredential(input).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          cachedByProfile.delete(input.profileDirectory);
        }),
      ),
    );

    if (stored.kind === "cliToken") {
      cachedByProfile.delete(input.profileDirectory);
      return {
        source: "cliToken",
        accessToken: stored.accessToken,
        expiresAt: stored.expiresAt,
        ...(stored.refreshToken ? { refreshToken: stored.refreshToken } : {}),
      };
    }

    const now = yield* Clock.currentTimeMillis;
    const cached = cachedByProfile.get(input.profileDirectory);
    if (
      cached !== undefined &&
      cached.fingerprint === stored.tokenFingerprint &&
      cached.expiresAt > now + ANTIGRAVITY_TOKEN_EXPIRY_BUFFER_MS
    ) {
      return {
        source: "tokenFile",
        accessToken: cached.accessToken,
        expiresAt: cached.expiresAt,
        ...(stored.token.project_id ? { projectId: stored.token.project_id } : {}),
        tokenFingerprint: stored.tokenFingerprint,
      };
    }

    cachedByProfile.delete(input.profileDirectory);
    const httpClient = yield* HttpClient.HttpClient;
    const refreshed = yield* httpClient
      .execute(
        HttpClientRequest.post("https://oauth2.googleapis.com/token").pipe(
          HttpClientRequest.bodyUrlParams({
            client_id: stored.token.client_id,
            client_secret: stored.token.client_secret,
            refresh_token: stored.token.refresh_token,
            grant_type: "refresh_token",
          }),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT),
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.flatMap(decodeTokenResponse),
        Effect.timeout("15 seconds"),
        Effect.mapError(
          (cause) =>
            new AntigravityCredentialError({
              reason: "refreshFailed",
              detail: "Could not refresh Google sign-in for Antigravity.",
              cause,
            }),
        ),
      );

    const expiresAt = now + refreshed.expires_in * 1000;
    if (generation === startedGeneration) {
      cachedByProfile.set(input.profileDirectory, {
        fingerprint: stored.tokenFingerprint,
        accessToken: refreshed.access_token,
        expiresAt,
      });
    }

    return {
      source: "tokenFile",
      accessToken: refreshed.access_token,
      expiresAt,
      ...(stored.token.project_id ? { projectId: stored.token.project_id } : {}),
      tokenFingerprint: stored.tokenFingerprint,
    };
  });

  return {
    resolve,
    clear: Effect.sync(() => {
      cachedByProfile.clear();
      generation++;
    }),
  };
}
