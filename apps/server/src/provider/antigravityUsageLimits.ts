import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import * as Clock from "effect/Clock";
import * as Result from "effect/Result";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  type HttpProxySettings,
  makeProxyFetch,
  readWindowsSystemProxy,
  resolveEnvHttpProxy,
} from "../outboundHttp.ts";
import {
  type AntigravityOAuthCredentialInput,
  isAntigravityCredentialCurrent,
  makeAntigravityOAuthCredentialLoader,
  resolveActiveAntigravityCliTokenPath,
} from "./antigravityCredentials.ts";
import type { AntigravityKeyringError } from "./antigravityKeyring.ts";

export function antigravityUserAgent(platform: NodeJS.Platform, architecture: NodeJS.Architecture) {
  return `antigravity/hub/2.24.0 (aidev_client; os_type=${platform}; arch=${architecture}; cl=963137146)`;
}

const DAILY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const PROD_ENDPOINT = "https://cloudcode-pa.googleapis.com";
const ENDPOINTS = {
  "oauth-personal": [DAILY_ENDPOINT, PROD_ENDPOINT],
  "oauth-business": [PROD_ENDPOINT, DAILY_ENDPOINT],
};
const decodeTokenEmail = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id_token_email: Schema.optional(Schema.String) })),
);
const SUMMARY_WINDOW_MINS = new Map([
  ["5h", 5 * 60],
  ["weekly", 7 * 24 * 60],
]);
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };
const UserInfo = Schema.Struct({ id: Schema.NonEmptyString });
const Quota = Schema.Struct({
  remainingFraction: Schema.optional(Schema.Number),
  resetTime: Schema.optional(Schema.String),
});
const Bucket = Schema.Struct({
  ...Quota.fields,
  bucketId: Schema.NonEmptyString,
  window: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
});
const Summary = Schema.Struct({
  groups: Schema.optional(
    Schema.Array(
      Schema.Struct({
        displayName: Schema.optional(Schema.String),
        buckets: Schema.optional(Schema.Array(Bucket)),
      }),
    ),
  ),
  buckets: Schema.optional(Schema.Array(Bucket)),
});
const Models = Schema.Struct({
  models: Schema.Record(
    Schema.String,
    Schema.Struct({
      modelProvider: Schema.optional(Schema.String),
      quotaInfo: Schema.optional(Quota),
      weeklyQuotaInfo: Schema.optional(Quota),
    }),
  ),
});
const CodeAssist = Schema.Struct({
  paidTier: Schema.optional(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
    }),
  ),
});

const decodeUserInfo = Schema.decodeUnknownEffect(UserInfo);
const decodeSummary = Schema.decodeUnknownEffect(Summary);
const decodeModels = Schema.decodeUnknownEffect(Models);
const decodeCodeAssist = Schema.decodeUnknownEffect(CodeAssist);

function iso(value: string | undefined): string | undefined {
  const parsed = value ? DateTime.make(value) : Option.none();
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function quotaWindow(
  id: string,
  label: string,
  quota: typeof Quota.Type,
  kind: ServerProviderUsageWindow["kind"] = "other",
  windowDurationMins?: number,
): ServerProviderUsageWindow | undefined {
  if (quota.remainingFraction === undefined || !Number.isFinite(quota.remainingFraction)) {
    return undefined;
  }
  const resetsAt = iso(quota.resetTime);
  return {
    id,
    label,
    kind,
    usedPercent: (1 - Math.max(0, Math.min(1, quota.remainingFraction))) * 100,
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
  };
}

function summaryResetTime(
  bucket: typeof Bucket.Type,
  windowDurationMins: number | undefined,
  requestedAt: number,
): string | undefined {
  const untouched =
    bucket.remainingFraction === 1 &&
    bucket.description === undefined &&
    windowDurationMins !== undefined &&
    Math.abs(Date.parse(bucket.resetTime ?? "") - requestedAt - windowDurationMins * 60_000) <=
      60_000;
  return untouched ? undefined : bucket.resetTime;
}

const sha256 = Effect.fnUntraced(function* (text: string) {
  const digest = yield* (yield* Digest.Digest).digest(
    Digest.sha256,
    new TextEncoder().encode(text),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
});

export const antigravityAccountFingerprint = (userInfo: unknown) =>
  decodeUserInfo(userInfo).pipe(Effect.flatMap((info) => sha256(`google-account\0${info.id}`)));

export const antigravitySummaryWindows = (response: unknown, requestedAt: number) =>
  decodeSummary(response).pipe(Effect.map((summary) => summaryWindows(summary, requestedAt)));

function summaryWindows(summary: typeof Summary.Type, requestedAt: number) {
  const windows = new Map<string, ServerProviderUsageWindow>();
  const groups = summary.groups?.some((group) => group.buckets?.length)
    ? summary.groups
    : [{ buckets: summary.buckets }];
  for (const group of groups ?? []) {
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled) continue;
      const family = bucket.bucketId.startsWith("gemini-argon-")
        ? group.displayName?.trim() || "Gemini Argon"
        : bucket.bucketId.startsWith("gemini-carbon-")
          ? group.displayName?.trim() || "Gemini Carbon"
          : bucket.bucketId.startsWith("gemini-")
            ? "Gemini"
            : bucket.bucketId.startsWith("3p-")
              ? "Claude & GPT (shared)"
              : group.displayName?.trim() || bucket.bucketId;
      const weekly = bucket.window === "weekly";
      const session = bucket.window === "5h";
      const windowDurationMins = SUMMARY_WINDOW_MINS.get(bucket.window ?? "");
      const window = quotaWindow(
        bucket.bucketId,
        `${family} · ${weekly ? "Weekly" : session ? "5-hour" : bucket.displayName?.trim() || "Quota"}`,
        { ...bucket, resetTime: summaryResetTime(bucket, windowDurationMins, requestedAt) },
        weekly ? "weekly" : session ? "session" : "other",
        windowDurationMins,
      );
      if (window) windows.set(window.id, window);
    }
  }
  return [...windows.values()];
}

function modelWindows(models: typeof Models.Type) {
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const [modelId, model] of Object.entries(models.models)) {
    const family =
      model.modelProvider === "MODEL_PROVIDER_GOOGLE" || modelId.startsWith("gemini-")
        ? "Gemini"
        : model.modelProvider === "MODEL_PROVIDER_ANTHROPIC" || modelId.startsWith("claude-")
          ? "Claude"
          : model.modelProvider === "MODEL_PROVIDER_OPENAI" || modelId.startsWith("gpt-")
            ? "GPT"
            : undefined;
    if (!family) continue;
    for (const [suffix, quota] of [
      ["quota", model.quotaInfo],
      ["weekly", model.weeklyQuotaInfo],
    ] as const) {
      if (!quota) continue;
      const window = quotaWindow(
        `${family.toLowerCase()}-${suffix}`,
        `${family} · ${suffix === "weekly" ? "Weekly" : "Reported quota"}`,
        quota,
        suffix === "weekly" ? "weekly" : "other",
        suffix === "weekly" ? 7 * 24 * 60 : undefined,
      );
      if (!window) continue;
      const previous = windows.get(window.id);
      if (!previous || window.usedPercent > previous.usedPercent) windows.set(window.id, window);
    }
  }
  return [...windows.values()];
}

const sameProxy = (a: HttpProxySettings | undefined, b: HttpProxySettings | undefined) =>
  a?.httpProxy === b?.httpProxy && a?.httpsProxy === b?.httpsProxy && a?.noProxy === b?.noProxy;

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment?: NodeJS.ProcessEnv;
  readonly readKeyringSecret?: Effect.Effect<string | undefined, AntigravityKeyringError>;
  readonly readSystemProxy?: Effect.Effect<HttpProxySettings | undefined>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const crypto = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const hostEnvironment = yield* HostProcess.Environment;
  const oauthCredentials = makeAntigravityOAuthCredentialLoader();
  const readSystemProxy =
    input.readSystemProxy ??
    (platform === "win32"
      ? Effect.promise(() => readWindowsSystemProxy(platform))
      : Effect.undefined);
  let cachedAccount:
    | { readonly tokenFingerprint: string; readonly accessToken: string; readonly account: string }
    | undefined;
  let generation = 0;

  const request = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.timeout("10 seconds"),
    );
  const withProbeProxy = Effect.fn("AntigravityUsageProbe.withProbeProxy")(function* <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) {
    const globalProxy = resolveEnvHttpProxy(hostEnvironment);
    const instanceProxy = input.environment ? resolveEnvHttpProxy(input.environment) : undefined;
    const overrideProxy =
      instanceProxy && !sameProxy(instanceProxy, globalProxy)
        ? instanceProxy
        : !instanceProxy && !globalProxy && platform === "win32"
          ? yield* readSystemProxy
          : undefined;
    if (!overrideProxy) return yield* effect;
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => makeProxyFetch(overrideProxy)),
      (proxyFetch) => effect.pipe(Effect.provideService(FetchHttpClient.Fetch, proxyFetch.fetch)),
      (proxyFetch) => Effect.promise(() => proxyFetch.close()),
    );
  });
  const read = Effect.gen(function* () {
    const startedGeneration = generation;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    const credentialInput: AntigravityOAuthCredentialInput = {
      profileDirectory: input.profileDirectory,
      authMethod: input.authMethod,
      platform,
      architecture,
      ...(input.environment ? { environment: input.environment } : {}),
      ...(input.readKeyringSecret ? { readKeyringSecret: input.readKeyringSecret } : {}),
    };
    const credentialResult = yield* oauthCredentials
      .resolve(credentialInput)
      .pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.result,
      );
    if (Result.isFailure(credentialResult)) {
      cachedAccount = undefined;
      if (credentialResult.failure.reason === "missing") {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: "Sign in with Google to see Antigravity limits.",
        });
      }
      if (credentialResult.failure.reason === "expired") {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message:
            "Antigravity's saved sign-in has expired. Start an Antigravity turn to renew it, then refresh limits.",
        });
      }
      return yield* credentialResult.failure;
    }

    const credential = credentialResult.success;
    const accessToken = credential.accessToken;
    const projectId = credential.source === "tokenFile" ? credential.projectId : undefined;
    let account: string;
    if (credential.source === "cliToken") {
      cachedAccount = undefined;
      account = yield* request(
        HttpClientRequest.get("https://www.googleapis.com/oauth2/v2/userinfo").pipe(
          HttpClientRequest.setHeaders({ Authorization: `Bearer ${accessToken}` }),
        ),
      ).pipe(
        Effect.flatMap(antigravityAccountFingerprint),
        Effect.catch(() => sha256(`antigravity-cli\0${credential.refreshToken || accessToken}`)),
      );
    } else if (
      cachedAccount?.tokenFingerprint === credential.tokenFingerprint &&
      cachedAccount.accessToken === accessToken
    ) {
      account = cachedAccount.account;
    } else {
      cachedAccount = undefined;
      const fallbackFingerprint = yield* sha256(credential.tokenFingerprint);
      account = yield* request(
        HttpClientRequest.get("https://www.googleapis.com/oauth2/v2/userinfo").pipe(
          HttpClientRequest.setHeaders({ Authorization: `Bearer ${accessToken}` }),
        ),
      ).pipe(
        Effect.flatMap(antigravityAccountFingerprint),
        Effect.orElseSucceed(() => fallbackFingerprint),
      );
      if (generation === startedGeneration) {
        cachedAccount = {
          tokenFingerprint: credential.tokenFingerprint,
          accessToken,
          account,
        };
      }
    }
    const endpoints = ENDPOINTS[input.authMethod];
    const fetchWindows = Effect.fn("AntigravityUsageProbe.fetchWindows")(function* <E>(
      operation: string,
      parse: (
        response: unknown,
        requestedAt: number,
      ) => Effect.Effect<ServerProviderUsageWindow[], E>,
    ) {
      const responses = yield* Effect.forEach(
        endpoints,
        (endpoint) =>
          Effect.gen(function* () {
            const requestedAt = yield* Clock.currentTimeMillis;
            return yield* request(
              HttpClientRequest.post(`${endpoint}/v1internal:${operation}`).pipe(
                HttpClientRequest.setHeaders({
                  Authorization: `Bearer ${accessToken}`,
                  "User-Agent": antigravityUserAgent(platform, architecture),
                }),
                HttpClientRequest.bodyJsonUnsafe(projectId ? { project: projectId } : {}),
              ),
            ).pipe(
              Effect.flatMap((response) => parse(response, requestedAt)),
              Effect.tapError((error) =>
                Effect.logDebug("Antigravity quota endpoint request failed", {
                  endpoint,
                  operation,
                  errorTag:
                    typeof error === "object" && error && "_tag" in error ? error._tag : undefined,
                }),
              ),
              Effect.orElseSucceed(() => []),
            );
          }),
        { concurrency: "unbounded" },
      );
      const windows = new Map<string, ServerProviderUsageWindow>();
      for (const window of responses.flat()) {
        if (!windows.has(window.id)) windows.set(window.id, window);
      }
      return [...windows.values()];
    });
    const fetchPlan = Effect.fn("AntigravityUsageProbe.fetchPlan")(function* () {
      for (const endpoint of endpoints) {
        const result = yield* request(
          HttpClientRequest.post(`${endpoint}/v1internal:loadCodeAssist`).pipe(
            HttpClientRequest.setHeaders({
              Authorization: `Bearer ${accessToken}`,
              "User-Agent": antigravityUserAgent(platform, architecture),
            }),
            HttpClientRequest.bodyJsonUnsafe({
              metadata: {
                ideType: "IDE_UNSPECIFIED",
                platform: "PLATFORM_UNSPECIFIED",
                pluginType: "GEMINI",
              },
            }),
          ),
        ).pipe(
          Effect.flatMap(decodeCodeAssist),
          Effect.tapError((error) =>
            Effect.logDebug("Antigravity plan endpoint request failed", {
              endpoint,
              errorTag:
                typeof error === "object" && error && "_tag" in error ? error._tag : undefined,
            }),
          ),
          Effect.orElseSucceed(() => undefined),
        );
        const plan = result?.paidTier?.name?.trim() || result?.paidTier?.id?.trim();
        if (plan) return plan;
      }
      return undefined;
    });

    const summaryAndPlan = yield* Effect.all(
      [fetchWindows("retrieveUserQuotaSummary", antigravitySummaryWindows), fetchPlan()],
      { concurrency: "unbounded" },
    );
    const [summary, plan] = summaryAndPlan;
    const windows = summary.length
      ? summary
      : yield* fetchWindows("fetchAvailableModels", (response) =>
          decodeModels(response).pipe(Effect.map(modelWindows)),
        );
    const current = yield* isAntigravityCredentialCurrent(credentialInput, credential).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    if (!current || generation !== startedGeneration) {
      return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
    }
    if (windows.length === 0) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity did not return usable quota information.",
      });
    }
    return {
      ...makeUsageLimits({ checkedAt, windows }),
      credentialFingerprint: account,
      ...(plan ? { plan } : {}),
    };
  });
  const probe = withProbeProxy(read).pipe(
    Effect.provideService(Digest.Digest, crypto),
    Effect.timeout("30 seconds"),
    Effect.catch(() =>
      Effect.gen(function* () {
        return makeUnavailableUsageLimits({
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          reason: "probeFailed",
          message: "Could not read Antigravity limits. Refresh provider status to retry.",
        });
      }),
    ),
  );
  return {
    probe,
    clear: oauthCredentials.clear.pipe(
      Effect.andThen(
        Effect.sync(() => {
          cachedAccount = undefined;
          generation++;
        }),
      ),
    ),
    accountEmail:
      input.authMethod === "oauth-personal" || input.authMethod === "oauth-business"
        ? resolveActiveAntigravityCliTokenPath(input.profileDirectory, input.environment).pipe(
            Effect.flatMap(({ filePath }) => fs.readFileString(filePath)),
            Effect.map(
              (text) =>
                Option.getOrUndefined(decodeTokenEmail(text))?.id_token_email?.trim() || undefined,
            ),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.undefined,
  };
});
