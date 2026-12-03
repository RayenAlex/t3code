import {
  ClaudeSettings,
  type MagpieGlmQuotaSettings,
  type ProviderInstanceConfig,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  TrimmedNonEmptyString,
  magpieGatewayOrigin,
  resolveMagpieQuotaSelection,
  supportsMagpieQuotaDriver,
  MAGPIE_CPA_PROVIDER,
  MagpieQuotaBalancePart,
  type MagpieQuotaAccount,
  type MagpieQuotaFamily,
  type MagpieGlmQuota as Quota,
  type MagpieGlmQuotaBinding,
  type MagpieGlmQuotaInput,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Chunk from "effect/Chunk";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
} from "../provider/Drivers/ClaudeHome.ts";
import { readClaudeSettingsEnv } from "../provider/Drivers/ClaudeSkills.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";

const CONFIG_ENV = "T3CODE_MAGPIE_GLM_QUOTA";
const CARDS_PATH = "/v1/magpie/quotas/cards";
const REFRESH_PATH = "/v1/magpie/quotas/refresh";
const CARDS_TIMEOUT_MS = 2_000;
const REFRESH_TIMEOUT_MS = 35_000; // Magpie allows up to 30 seconds for the upstream read.
const MAX_CACHE_AGE_MS = 15 * 60_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const NANOS_PER_MINUTE = 60_000_000_000;
const Config = Schema.fromJsonString(
  Schema.Struct({
    url: TrimmedNonEmptyString,
    instanceId: ProviderInstanceId,
    provider: TrimmedNonEmptyString,
    user: Schema.optional(Schema.String),
    kind: Schema.optional(Schema.Literals(["plan", "subscription"])),
    modelAliases: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  }),
);
type LegacyQuotaConfig = typeof Config.Type;
const CardIdentity = Schema.Struct({
  provider: Schema.String,
  user: Schema.optional(Schema.String),
  alias: Schema.optional(Schema.String),
  kind: Schema.String,
  from: Schema.optional(Schema.String),
});
const CardReading = Schema.Struct({
  readAt: Schema.optional(Schema.String),
  asOf: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  balance: Schema.optional(Schema.String),
  balanceParts: Schema.optional(Schema.Array(Schema.Unknown)),
  windows: Schema.Array(Schema.Unknown),
  routing: Schema.optional(Schema.Array(Schema.Unknown)),
});
const Window = Schema.Struct({
  name: Schema.String,
  used: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  resetsAt: Schema.optional(Schema.String),
  text: Schema.optional(Schema.Boolean),
  unlimited: Schema.optional(Schema.Boolean),
  balance: Schema.optional(Schema.Number),
});
const WalletWindow = Schema.Struct({
  balance: Schema.Finite,
  unit: Schema.optional(Schema.String),
});
const decodeWalletWindow = Schema.decodeUnknownOption(WalletWindow);

const Routing = Schema.Struct({
  span: Schema.optional(Schema.Finite),
  aside: Schema.optional(Schema.Boolean),
});
const decodeConfig = Schema.decodeUnknownOption(Config);
const decodeCardIdentity = Schema.decodeUnknownOption(CardIdentity);
const decodeCardReading = Schema.decodeUnknownOption(CardReading);
const decodeBalancePart = Schema.decodeUnknownOption(MagpieQuotaBalancePart);
const decodeWindow = Schema.decodeUnknownOption(Window);
const decodeRouting = Schema.decodeUnknownOption(Routing);
const decodeReply = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.Array(Schema.Unknown),
    }),
  ),
);

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

/**
 * The gateway credential a session on this instance sends: Claude's settings `env`, else the instance's
 * process environment, each under the header Claude Code gives its variable. Claude Code does not
 * document which it favors when both are set, so both go out.
 */
const gatewayHeaders = Effect.fn("MagpieGlmQuota.gatewayHeaders")(function* (
  instance: ProviderInstanceConfig | undefined,
): Effect.fn.Return<Readonly<Record<string, string>>, never, FileSystem.FileSystem | Path.Path> {
  if (instance?.driver !== CLAUDE_DRIVER) return {};
  const claudeSettings = Option.getOrUndefined(decodeClaudeSettings(instance.config ?? {}));
  if (!claudeSettings) return {};
  const processEnvironment = yield* mergeClaudeProcessEnvironment(
    claudeSettings,
    instance.environment,
    yield* HostProcess.Environment,
  );
  const sessionEnvironment = yield* makeClaudeEnvironment(claudeSettings, processEnvironment);
  const settingsEnv = yield* readClaudeSettingsEnv(claudeSettings, undefined, sessionEnvironment);
  const credential = (name: "ANTHROPIC_AUTH_TOKEN" | "ANTHROPIC_API_KEY") =>
    settingsEnv[name] ?? sessionEnvironment[name];
  const token = credential("ANTHROPIC_AUTH_TOKEN");
  const apiKey = credential("ANTHROPIC_API_KEY");
  return {
    ...(typeof token === "string" && token ? { authorization: `Bearer ${token}` } : {}),
    ...(typeof apiKey === "string" && apiKey ? { "x-api-key": apiKey } : {}),
  };
});

const CADENCES = [
  { id: "5h", kind: "session", label: "5 hours", windowDurationMins: 300 },
  { id: "weekly", kind: "weekly", label: "7 days", windowDurationMins: 10_080 },
] as const;

function toWindow(
  raw: unknown,
  routing: unknown,
  now: number,
  family: MagpieQuotaFamily,
): ServerProviderUsageWindow | undefined {
  const window = Option.getOrUndefined(decodeWindow(raw));
  const route = Option.getOrUndefined(decodeRouting(routing));
  if (!window || window.text || window.unlimited || window.balance !== undefined || route?.aside)
    return;
  const cadence = CADENCES.find((entry) =>
    route?.span
      ? route.span === entry.windowDurationMins * NANOS_PER_MINUTE
      : window.name === entry.label,
  );
  // Kept Magpie windows may be zeroed and lose their reset clock after the old window elapses.
  const resetsAt = Date.parse(window.resetsAt ?? "");
  if (!cadence || !Number.isFinite(resetsAt) || resetsAt <= now) return;
  return {
    ...cadence,
    id: `${family}-${cadence.id}`,
    usedPercent: window.used,
    resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetsAt)),
  };
}

function quotaBalance(
  cardBalance: string | undefined,
  windows: readonly unknown[],
): string | undefined {
  const summary = cardBalance?.trim();
  if (summary && summary.length <= 512) return summary;
  const balances = windows.flatMap((raw) => {
    const window = Option.getOrUndefined(decodeWalletWindow(raw));
    if (!window) return [];
    const unit = window.unit?.trim();
    return [unit ? `${window.balance} ${unit}` : String(window.balance)];
  });
  const balance = balances.join(" · ");
  return balance && balance.length <= 512 ? balance : undefined;
}

function toQuota(card: unknown, now: number, family: MagpieQuotaFamily): Quota {
  const reading = Option.getOrUndefined(decodeCardReading(card));
  if (!reading || reading.error) return { status: "unconfirmed" };
  const readAt = Date.parse(reading.readAt ?? reading.asOf ?? "");
  const expiresAt = readAt + MAX_CACHE_AGE_MS;
  if (!Number.isFinite(readAt) || readAt > now || expiresAt <= now)
    return { status: "unconfirmed" };
  const routing = reading.routing?.length === reading.windows.length ? reading.routing : undefined;
  const parsed = reading.windows.flatMap((raw, index) => {
    const window = toWindow(raw, routing?.[index], now, family);
    return window ? [window] : [];
  });
  const windows = CADENCES.flatMap(({ id }) => {
    const matches = parsed.filter((window) => window.id === `${family}-${id}`);
    return matches.length === 1 ? matches : [];
  });
  const balance = family === "gpt" ? quotaBalance(reading.balance, reading.windows) : undefined;
  const balanceParts =
    family === "gpt"
      ? (reading.balanceParts ?? []).flatMap((raw) => {
          const part = Option.getOrUndefined(decodeBalancePart(raw));
          return part ? [part] : [];
        })
      : [];
  return windows.length === 0 && balance === undefined && balanceParts.length === 0
    ? { status: "unconfirmed" }
    : {
        status: "ready",
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(readAt)),
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
        windows,
        ...(balance !== undefined ? { balance } : {}),
        ...(balanceParts.length > 0 ? { balanceParts } : {}),
      };
}

function quotaAccountLabel(
  alias: string | undefined,
  user: string | undefined,
  provider: string,
): string {
  return (alias?.trim() || user?.trim() || provider).slice(0, 128);
}

function aggregateGptQuotas(
  matches: readonly {
    readonly raw: unknown;
    readonly user: string | undefined;
    readonly alias: string | undefined;
  }[],
  now: number,
): Quota {
  const accounts: MagpieQuotaAccount[] = [];
  for (const match of matches) {
    const quota = toQuota(match.raw, now, "gpt");
    if (quota.status !== "ready") continue;
    accounts.push({
      label: quotaAccountLabel(match.alias, match.user, "codex"),
      checkedAt: quota.checkedAt,
      expiresAt: quota.expiresAt,
      windows: quota.windows,
      ...(quota.balance !== undefined ? { balance: quota.balance } : {}),
      ...(quota.balanceParts !== undefined ? { balanceParts: quota.balanceParts } : {}),
    });
  }
  if (accounts.length === 0) return { status: "unconfirmed" };
  const checkedAt = accounts.reduce(
    (latest, account) =>
      Date.parse(account.checkedAt) > Date.parse(latest) ? account.checkedAt : latest,
    accounts[0]!.checkedAt,
  );
  const expiresAt = accounts.reduce(
    (earliest, account) =>
      Date.parse(account.expiresAt) < Date.parse(earliest) ? account.expiresAt : earliest,
    accounts[0]!.expiresAt,
  );
  return { status: "ready", checkedAt, expiresAt, windows: [], accounts };
}

function readCards(response: HttpClientResponse.HttpClientResponse) {
  return response.stream.pipe(
    Stream.runFoldEffect(
      () => ({ size: 0, chunks: Chunk.empty<Uint8Array>() }),
      (acc, bytes) => {
        const size = acc.size + bytes.byteLength;
        return size > MAX_RESPONSE_BYTES
          ? Effect.fail("oversized" as const)
          : Effect.succeed({ size, chunks: Chunk.append(acc.chunks, bytes) });
      },
    ),
    Effect.flatMap(({ size, chunks }) => {
      const body = new Uint8Array(size);
      let offset = 0;
      for (const bytes of chunks) {
        body.set(bytes, offset);
        offset += bytes.byteLength;
      }
      return decodeReply(new TextDecoder().decode(body));
    }),
  );
}

interface ResolvedQuotaConfig {
  readonly saved: MagpieGlmQuotaSettings | undefined;
  readonly config: MagpieGlmQuotaSettings | LegacyQuotaConfig;
  readonly origin: string;
}

interface ResolvedQuotaTarget {
  readonly origin: string;
  readonly family: MagpieQuotaFamily;
  readonly cardProvider: string;
  readonly cardKinds: readonly string[];
  readonly cardUser: string | undefined;
}

interface MatchedQuotaCard {
  readonly raw: unknown;
  readonly user: string | undefined;
  readonly alias: string | undefined;
}

type QuotaStep<A> =
  | { readonly _tag: "ok"; readonly value: A }
  | { readonly _tag: "status"; readonly quota: Quota };

function resolveQuotaConfig(
  saved: MagpieGlmQuotaSettings | undefined,
  legacy: LegacyQuotaConfig | undefined,
  legacyOrigin: string | undefined,
  instanceId: ProviderInstanceId,
): QuotaStep<ResolvedQuotaConfig> {
  if (saved && !saved.enabled && !saved.gpt?.enabled) {
    return { _tag: "status", quota: { status: "notConfigured" } };
  }
  const config = saved ?? legacy;
  const origin = saved ? magpieGatewayOrigin(saved.url) : legacyOrigin;
  if (!origin || !config) {
    return { _tag: "status", quota: { status: "notConfigured" } };
  }
  if (!saved && legacy?.instanceId !== instanceId) {
    return { _tag: "status", quota: { status: "notApplicable" } };
  }
  return { _tag: "ok", value: { saved, config, origin } };
}

function resolveQuotaTarget(
  resolvedConfig: ResolvedQuotaConfig,
  providers: readonly ServerProvider[],
  input: MagpieGlmQuotaInput,
): QuotaStep<ResolvedQuotaTarget> {
  const { saved, config, origin } = resolvedConfig;
  const provider = providers.find(
    (entry) => entry.enabled && entry.instanceId === input.instanceId,
  );
  if (
    !provider ||
    (saved ? !supportsMagpieQuotaDriver(provider.driver) : provider.auth.endpoint !== origin)
  ) {
    return { _tag: "status", quota: { status: "notApplicable" } };
  }
  const modelName = provider.models?.find((entry) => entry.slug === input.model)?.name;
  const selection = resolveMagpieQuotaSelection({
    model: input.model,
    modelName,
    endpoint: provider.auth.endpoint,
    gatewayOrigin: origin,
    glmAliases: !saved || saved.enabled ? (config.modelAliases ?? []) : undefined,
    gpt: saved?.gpt,
  });
  if (!selection || (input.refresh && !selection.canRefresh)) {
    return { _tag: "status", quota: { status: "notApplicable" } };
  }
  if (selection.family === "gpt") {
    return {
      _tag: "ok",
      value: {
        origin,
        family: "gpt",
        cardProvider: selection.provider,
        cardKinds:
          selection.provider !== "codex" ? ["subscription", "plan", "balance"] : ["subscription"],
        cardUser: saved?.gpt?.user,
      },
    };
  }
  return {
    _tag: "ok",
    value: {
      origin,
      family: "glm",
      cardProvider: config.provider,
      cardKinds: [config.kind ?? "plan"],
      cardUser: config.user ?? "",
    },
  };
}

function matchQuotaCards(
  data: readonly unknown[],
  target: ResolvedQuotaTarget,
): MatchedQuotaCard[] {
  return data.flatMap((raw) => {
    const card = Option.getOrUndefined(decodeCardIdentity(raw));
    if (
      !card ||
      card.from ||
      card.provider !== target.cardProvider ||
      !target.cardKinds.includes(card.kind)
    ) {
      return [];
    }
    const matchesUser =
      (card.user ?? "") === target.cardUser ||
      (target.family === "gpt" && (!target.cardUser || card.alias === target.cardUser));
    return matchesUser ? [{ raw, user: card.user, alias: card.alias }] : [];
  });
}

function assembleQuotaResult(
  matches: readonly MatchedQuotaCard[],
  target: Pick<ResolvedQuotaTarget, "family" | "cardUser">,
  now: number,
): Quota {
  if (matches.length === 0) return { status: "noCard" };
  if (matches.length > 1) {
    return target.family === "gpt" && !target.cardUser
      ? aggregateGptQuotas(matches, now)
      : { status: "ambiguous" };
  }
  return toQuota(matches[0]?.raw, now, target.family);
}

const resolveGatewayHeaders = Effect.fn("MagpieGlmQuota.resolveGatewayHeaders")(function* (
  saved: MagpieGlmQuotaSettings | undefined,
  instance: ProviderInstanceConfig | undefined,
): Effect.fn.Return<Readonly<Record<string, string>>, never, FileSystem.FileSystem | Path.Path> {
  if (!saved) {
    return yield* gatewayHeaders(instance);
  }
  return saved.gatewayKey && saved.gatewayKey !== SECRET_REDACTED
    ? { authorization: `Bearer ${saved.gatewayKey}` }
    : {};
});

export class MagpieGlmQuota extends Context.Service<
  MagpieGlmQuota,
  {
    readonly binding: MagpieGlmQuotaBinding | undefined;
    readonly read: (
      input: MagpieGlmQuotaInput,
    ) => Effect.Effect<Quota, never, FileSystem.FileSystem | Path.Path>;
  }
>()("t3/usage/MagpieGlmQuota") {}

const make = Effect.gen(function* () {
  const { getProviders } = yield* ProviderRegistry.ProviderRegistry;
  const { getSettings } = yield* ServerSettings.ServerSettingsService;
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const environment = yield* HostProcess.Environment;
  const legacy = Option.getOrUndefined(decodeConfig(environment[CONFIG_ENV]));
  const legacyOrigin = legacy && magpieGatewayOrigin(legacy.url);
  const fetchCards = (
    request: HttpClientRequest.HttpClientRequest,
    headers: Readonly<Record<string, string>>,
    timeoutMs: number,
  ) =>
    http
      .execute(HttpClientRequest.setHeaders(request, headers))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(readCards),
        Effect.scoped,
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeout(timeoutMs),
        Effect.option,
      );
  const loadMatchingCards = Effect.fn("MagpieGlmQuota.loadMatchingCards")(function* (
    target: ResolvedQuotaTarget,
    headers: Readonly<Record<string, string>>,
    refresh: boolean,
  ): Effect.fn.Return<QuotaStep<MatchedQuotaCard[]>> {
    const reply = yield* fetchCards(
      HttpClientRequest.get(`${target.origin}${CARDS_PATH}`),
      headers,
      CARDS_TIMEOUT_MS,
    );
    if (Option.isNone(reply)) {
      return { _tag: "status", quota: { status: "unreachable" } };
    }
    const matches = matchQuotaCards(reply.value.data, target);
    if (!refresh) {
      return { _tag: "ok", value: matches };
    }
    if (matches.length > 1) {
      return { _tag: "status", quota: { status: "ambiguous" } };
    }
    const user = matches[0]?.user;
    // Magpie's refresh uses the account's user, not its display alias.
    if (target.cardUser && !user) {
      return { _tag: "status", quota: { status: "noCard" } };
    }
    const query = new URLSearchParams({
      provider: MAGPIE_CPA_PROVIDER,
      ...(user ? { user } : {}),
    });
    const refreshed = yield* fetchCards(
      HttpClientRequest.post(`${target.origin}${REFRESH_PATH}?${query}`),
      headers,
      REFRESH_TIMEOUT_MS,
    );
    if (Option.isNone(refreshed)) {
      return { _tag: "status", quota: { status: "refreshFailed" } };
    }
    return {
      _tag: "ok",
      value: matchQuotaCards(refreshed.value.data, target).filter(
        (card) => !user || card.user === user,
      ),
    };
  });
  const read = Effect.fn("MagpieGlmQuota.read")(function* (
    input: MagpieGlmQuotaInput,
  ): Effect.fn.Return<Quota, never, FileSystem.FileSystem | Path.Path> {
    const settings = yield* getSettings.pipe(Effect.option);
    if (Option.isNone(settings)) return { status: "unreachable" };

    const resolvedConfig = resolveQuotaConfig(
      settings.value.magpieGlmQuota ?? undefined,
      legacy,
      legacyOrigin,
      input.instanceId,
    );
    if (resolvedConfig._tag === "status") return resolvedConfig.quota;

    const providers = yield* getProviders;
    const resolvedTarget = resolveQuotaTarget(resolvedConfig.value, providers, input);
    if (resolvedTarget._tag === "status") return resolvedTarget.quota;

    const headers = yield* resolveGatewayHeaders(
      resolvedConfig.value.saved,
      settings.value.providerInstances[input.instanceId],
    );
    const loaded = yield* loadMatchingCards(resolvedTarget.value, headers, input.refresh === true);
    if (loaded._tag === "status") return loaded.quota;

    const now = yield* DateTime.nowAsDate.pipe(Effect.map((date) => date.getTime()));
    return assembleQuotaResult(loaded.value, resolvedTarget.value, now);
  });
  return MagpieGlmQuota.of({
    read,
    binding:
      legacyOrigin && legacy
        ? {
            instanceId: legacy.instanceId,
            origin: legacyOrigin,
            modelAliases: legacy.modelAliases ?? [],
          }
        : undefined,
  });
});

export const layer = Layer.effect(MagpieGlmQuota, make);
