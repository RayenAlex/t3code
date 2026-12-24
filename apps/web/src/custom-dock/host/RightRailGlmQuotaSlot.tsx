import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  isMagpieGlmDriver,
  magpieGatewayOrigin,
  magpieQuotaFamily,
  matchesMagpieGptRoute,
  MAGPIE_CPA_PROVIDER,
  type MagpieQuotaFamily,
  type MagpieQuotaBalancePart,
  type MagpieGlmQuota,
  type MagpieGlmQuotaBinding,
  type MagpieGlmQuotaInput,
} from "@t3tools/contracts/magpieGlmQuota";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { useStore } from "zustand";

import { Button } from "../../components/ui/button";
import {
  Tooltip,
  TooltipPopup,
  TooltipProvider,
  TooltipTrigger,
} from "../../components/ui/tooltip";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useStableCallback } from "../../hooks/useStableCallback";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { toQuotaWindowState, type QuotaWindowState } from "../core/quotaWindow";
import { composerQuotaSelections } from "./composerQuotaSelection";
import { useDockCopy } from "./panelContext";
import { QuotaProgressRow } from "./QuotaProgressRow";

const MAGPIE_QUOTA_ACCENT = {
  glm: "#16a34a",
  gpt: "#0ea5e9",
} as const satisfies Record<MagpieQuotaFamily, string>;
const MAGPIE_QUOTA_PILL = {
  glm: "GLM Coding",
  gpt: "Team",
} as const satisfies Record<MagpieQuotaFamily, string>;

type QuotaRead = (
  target: { readonly environmentId: EnvironmentId; readonly input: MagpieGlmQuotaInput },
  signal: AbortSignal,
) => Promise<MagpieGlmQuota>;

type MagpieMetric =
  | { readonly kind: "window"; readonly id: string; readonly state: QuotaWindowState }
  | { readonly kind: "text"; readonly id: string; readonly label: string; readonly text: string };

type MagpieMetricSource = {
  readonly windows: readonly ServerProviderUsageWindow[];
  readonly balance?: string | undefined;
  readonly balanceParts?: readonly MagpieQuotaBalancePart[] | undefined;
};

function magpieMetrics(
  parts: readonly MagpieQuotaBalancePart[],
  now: number,
  fallbackLabel: string,
): readonly MagpieMetric[] {
  return parts.flatMap((part, index): readonly MagpieMetric[] => {
    const label = part.label ?? fallbackLabel;
    const id = `${label}-${index}`;
    if (part.percent === undefined) return [{ kind: "text", id, label, text: part.text }];
    const remaining = Math.round(100 - part.percent);
    return [
      {
        kind: "window",
        id,
        state: toQuotaWindowState(
          {
            id: `magpie-balance-${id}`,
            kind: "session",
            label,
            usedPercent: 100 - remaining,
          },
          now,
        ),
      },
    ];
  });
}

function resolveQuotaEntry(source: MagpieMetricSource, now: number, fallbackLabel: string) {
  const windows = source.windows.filter((window) => Date.parse(window.resetsAt ?? "") > now);
  const parts = source.balanceParts?.length
    ? source.balanceParts
    : source.balance !== undefined
      ? [{ text: source.balance }]
      : [];
  const metrics = magpieMetrics(parts, now, fallbackLabel);
  return {
    windows,
    parts,
    rows: metrics.flatMap((metric) => (metric.kind === "window" ? [metric] : [])),
    texts: metrics.flatMap((metric) => (metric.kind === "text" ? [metric] : [])),
  };
}

function magpieStatusMessage(
  status: MagpieGlmQuota["status"] | undefined,
  canRefresh: boolean,
  copy: ReturnType<typeof useDockCopy>,
): string {
  switch (status) {
    case "noCard":
      return copy.glmQuotaNoCard;
    case "ambiguous":
      return copy.glmQuotaAmbiguous;
    case "unreachable":
      return copy.glmQuotaUnreachable;
    case "refreshFailed":
      return copy.cpaQuotaRefreshFailed;
    case undefined:
      return copy.glmQuotaReading;
    default:
      return canRefresh ? copy.cpaQuotaUnconfirmed : copy.glmQuotaUnconfirmed;
  }
}

export function RightRailGlmQuotaSlot({ scope }: { readonly scope: ScopedThreadRef }) {
  const config = useAtomValue(serverEnvironment.configValueAtom(scope.environmentId));
  const canRead = useAtomValue(
    serverEnvironment.readMagpieGlmQuota.permissionAtom(scope.environmentId),
  );
  const model = useStore(composerQuotaSelections, (selections) => selections.get(threadKey(scope)));
  const minute = useNowMinute();
  const command = useAtomCommand(serverEnvironment.readMagpieGlmQuota, { reportFailure: false });
  const read = useStableCallback(async (...[target, signal]: Parameters<QuotaRead>) => {
    const result = await command(target, { signal });
    return result._tag === "Success" ? result.value : ({ status: "unreachable" } as const);
  });
  if (!canRead || !model) return null;
  const saved = config?.settings.magpieGlmQuota;
  const provider = config?.providers.find(
    (entry) => entry.enabled && entry.instanceId === model.instanceId,
  );
  const origin = saved && magpieGatewayOrigin(saved.url);
  const gateway =
    origin && provider && isMagpieGlmDriver(provider.driver)
      ? { instanceId: model.instanceId, origin }
      : undefined;
  const binding = saved
    ? saved.enabled && gateway
      ? { ...gateway, modelAliases: saved.modelAliases }
      : undefined
    : config?.magpieGlmQuota && config.magpieGlmQuota.origin === provider?.auth.endpoint
      ? config.magpieGlmQuota
      : undefined;
  const gptBinding =
    saved?.gpt?.enabled &&
    gateway &&
    matchesMagpieGptRoute(provider?.auth.endpoint, gateway.origin, saved.gpt.routeOrigin)
      ? { ...gateway, modelAliases: saved.gpt.modelAliases }
      : undefined;
  if (!binding && !gptBinding) return null;
  const modelName = provider?.models.find((entry) => entry.slug === model.model)?.name;
  const now = toServerClock(scope.environmentId, Date.parse(`${minute}:00Z`));
  return (
    <GlmQuotaSelection
      key={saved?.revision}
      environmentId={scope.environmentId}
      binding={binding}
      gptBinding={gptBinding}
      canRefreshCpa={
        config?.magpieCpaQuotaRefresh === true && saved?.gpt?.provider === MAGPIE_CPA_PROVIDER
      }
      model={model}
      modelName={modelName}
      read={read}
      now={now}
    />
  );
}

export function GlmQuotaSelection({
  environmentId,
  binding,
  gptBinding,
  canRefreshCpa = false,
  model,
  modelName,
  read,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly binding: MagpieGlmQuotaBinding | undefined;
  readonly gptBinding?: MagpieGlmQuotaBinding | undefined;
  readonly canRefreshCpa?: boolean;
  readonly model: MagpieGlmQuotaInput | undefined;
  readonly modelName?: string | undefined;
  readonly read: QuotaRead;
  readonly now: number;
}) {
  if (!model) return null;
  const family = magpieQuotaFamily(
    model.model,
    modelName,
    binding?.instanceId === model.instanceId ? binding.modelAliases : undefined,
    gptBinding?.instanceId === model.instanceId ? gptBinding.modelAliases : undefined,
  );
  if (!family) return null;
  return (
    <MagpieQuotaCard
      key={JSON.stringify([environmentId, model.instanceId, model.model, family])}
      family={family}
      environmentId={environmentId}
      input={model}
      read={read}
      canRefresh={family === "gpt" && canRefreshCpa}
      now={now}
    />
  );
}

function MagpieTextMetrics({
  items,
}: {
  readonly items: readonly Extract<MagpieMetric, { kind: "text" }>[];
}) {
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
      {items.map((item) => (
        <span key={item.id} className="inline-flex min-w-0 items-baseline gap-1.5">
          <span
            aria-hidden="true"
            className="size-[5px] shrink-0 -translate-y-px rounded-full border border-muted-foreground/70"
          />
          <span className="min-w-0 truncate">{item.label}</span>
          <span className="shrink-0 font-medium text-foreground tabular-nums">{item.text}</span>
        </span>
      ))}
    </span>
  );
}

function createMagpieQuotaResource(
  environmentId: EnvironmentId,
  input: MagpieGlmQuotaInput,
  initialRead: QuotaRead,
) {
  let activeRead = initialRead;
  let refreshNext = false;
  const atom = Atom.make(
    Effect.callback<MagpieGlmQuota>((resume) => {
      const cancellation = new AbortController();
      const refresh = refreshNext;
      refreshNext = false;
      const target = {
        environmentId,
        input: {
          instanceId: input.instanceId,
          model: input.model,
          ...(refresh ? { refresh: true as const } : {}),
        },
      };
      void activeRead(target, cancellation.signal).then(
        (next) => {
          if (!cancellation.signal.aborted) resume(Effect.succeed(next));
        },
        () => {
          if (!cancellation.signal.aborted) resume(Effect.succeed({ status: "unreachable" }));
        },
      );
      return Effect.sync(() => {
        cancellation.abort();
      });
    }),
  ).pipe(
    Atom.setIdleTTL(0),
    Atom.withLabel(
      `web:custom-dock:magpie-quota:${environmentId}:${input.instanceId}:${input.model}`,
    ),
  );
  return {
    atom,
    scheduleReload(nextRead: QuotaRead, refresh: boolean) {
      activeRead = nextRead;
      refreshNext = refresh;
    },
  };
}

function MagpieQuotaCard({
  family,
  environmentId,
  input,
  read,
  canRefresh,
  now,
}: {
  readonly family: MagpieQuotaFamily;
  readonly environmentId: EnvironmentId;
  readonly input: MagpieGlmQuotaInput;
  readonly read: QuotaRead;
  readonly canRefresh: boolean;
  readonly now: number;
}) {
  const copy = useDockCopy();
  const [resource] = useState(() => createMagpieQuotaResource(environmentId, input, read));
  const quotaResult = useAtomValue(resource.atom);
  const refreshQuota = useAtomRefresh(resource.atom);
  const quota = quotaResult.waiting
    ? undefined
    : AsyncResult.getOrElse(quotaResult, () => undefined);
  function readAgain() {
    if (quota === undefined) return;
    resource.scheduleReload(read, canRefresh);
    refreshQuota();
  }

  if (quota?.status === "notApplicable" || quota?.status === "notConfigured") return null;

  const title = family === "gpt" ? copy.gptQuota : copy.glmQuota;
  const accent = MAGPIE_QUOTA_ACCENT[family];
  const fresh = quota?.status === "ready" && Date.parse(quota.expiresAt) > now ? quota : undefined;
  const topLevel = fresh
    ? resolveQuotaEntry(fresh, now, copy.gptQuotaBalance)
    : { windows: [], parts: [], rows: [], texts: [] };
  const accountLabelCounts = new Map<string, number>();
  const accounts =
    fresh?.accounts?.map((account) => {
      const seen = (accountLabelCounts.get(account.label) ?? 0) + 1;
      accountLabelCounts.set(account.label, seen);
      return {
        ...account,
        key: seen === 1 ? account.label : `${account.label}:${seen}`,
        ...resolveQuotaEntry(account, now, copy.gptQuotaBalance),
      };
    }) ?? [];
  const hasBody =
    fresh !== undefined &&
    (accounts.length > 0 || topLevel.windows.length > 0 || topLevel.parts.length > 0);
  const actionLabel = canRefresh ? copy.cpaQuotaRefresh : copy.glmQuotaReadAgain;
  const message = magpieStatusMessage(quota?.status, canRefresh, copy);

  return (
    <TooltipProvider>
      <section
        aria-label={title}
        aria-busy={quota === undefined}
        className="dropdown-glass pointer-events-auto shrink-0 overflow-hidden rounded-2xl border border-border/75 bg-card/95 text-card-foreground shadow-sm"
      >
        <header className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2.5 pb-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-medium text-muted-foreground">
            <h2 className="min-w-0 truncate">{title}</h2>
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    aria-label={copy.glmQuotaAccount}
                    className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-2xs leading-none font-semibold text-foreground"
                  />
                }
              >
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: accent }}
                />
                {MAGPIE_QUOTA_PILL[family]}
              </TooltipTrigger>
              <TooltipPopup side="left" sideOffset={8}>
                {copy.glmQuotaAccount}
              </TooltipPopup>
            </Tooltip>
          </div>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={actionLabel}
            title={actionLabel}
            onClick={readAgain}
            disabled={quota === undefined}
          >
            <RefreshCw aria-hidden="true" />
          </Button>
        </header>
        <div className="space-y-2.5 px-3 pt-1 pb-3">
          {hasBody ? (
            <>
              {accounts.length > 0
                ? accounts.map((account) => (
                    <div key={account.key} className="space-y-2.5">
                      <h3 className="truncate text-xs font-medium text-foreground">
                        {account.label}
                      </h3>
                      {account.rows.map((row) => (
                        <QuotaProgressRow
                          key={`${account.key}-${row.id}`}
                          label={row.state.window.label}
                          windowState={row.state}
                          accentColor={accent}
                          now={now}
                        />
                      ))}
                      {account.windows.map((window) => (
                        <QuotaProgressRow
                          key={`${account.key}-${window.id}`}
                          label={
                            window.kind === "session" ? copy.quotaFiveHour : copy.glmQuotaWeekly
                          }
                          windowState={toQuotaWindowState(window, now)}
                          accentColor={accent}
                          now={now}
                        />
                      ))}
                      <MagpieTextMetrics items={account.texts} />
                    </div>
                  ))
                : topLevel.rows.map((row) => (
                    <QuotaProgressRow
                      key={row.id}
                      label={row.state.window.label}
                      windowState={row.state}
                      accentColor={accent}
                      now={now}
                    />
                  ))}
              {accounts.length === 0 &&
                topLevel.windows.map((window) => (
                  <QuotaProgressRow
                    key={window.id}
                    label={window.kind === "session" ? copy.quotaFiveHour : copy.glmQuotaWeekly}
                    windowState={toQuotaWindowState(window, now)}
                    accentColor={accent}
                    now={now}
                  />
                ))}
              <footer className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 border-t border-border/65 pt-2 text-3xs text-muted-foreground">
                {accounts.length === 0 && <MagpieTextMetrics items={topLevel.texts} />}
                <time dateTime={fresh.checkedAt} className="ml-auto shrink-0 tabular-nums">
                  {copy.glmQuotaReadAt.replace(
                    "{time}",
                    new Date(fresh.checkedAt).toLocaleString(),
                  )}
                </time>
              </footer>
            </>
          ) : (
            <p role="status" className="text-xs leading-snug text-muted-foreground">
              {message}
            </p>
          )}
        </div>
      </section>
    </TooltipProvider>
  );
}
