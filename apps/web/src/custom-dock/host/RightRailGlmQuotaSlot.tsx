import { useAtomValue } from "@effect/atom-react";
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
  type EnvironmentId,
  type MagpieGlmQuota,
  type MagpieGlmQuotaBinding,
  type MagpieGlmQuotaInput,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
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
import { toQuotaWindowState, type GeminiQuotaWindowState } from "../core/geminiQuota";
import { QuotaProgressRow } from "./RightRailGeminiQuotaCard";
import { composerQuotaSelections } from "./composerQuotaSelection";
import { useDockCopy } from "./panelContext";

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

export function RightRailGlmQuotaSlot({ scope }: { readonly scope: ScopedThreadRef }) {
  const config = useAtomValue(serverEnvironment.configValueAtom(scope.environmentId));
  const canRead = useAtomValue(
    serverEnvironment.readMagpieGlmQuota.permissionAtom(scope.environmentId),
  );
  const model = useStore(composerQuotaSelections, (selections) => selections.get(threadKey(scope)));
  const command = useAtomCommand(serverEnvironment.readMagpieGlmQuota, { reportFailure: false });
  const read = useStableCallback(async (...[target, signal]: Parameters<QuotaRead>) => {
    const result = await command(target, { signal });
    return result._tag === "Success" ? result.value : ({ status: "unreachable" } as const);
  });
  if (!canRead || !model) return null;
  const saved = config?.settings.magpieGlmQuota;
  const provider = config?.providers.find(
    (provider) => provider.enabled && provider.instanceId === model.instanceId,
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
  return (
    <LiveGlmQuotaSelection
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
    />
  );
}

type GlmQuotaSelectionProps = {
  readonly environmentId: EnvironmentId;
  readonly binding: MagpieGlmQuotaBinding | undefined;
  readonly gptBinding?: MagpieGlmQuotaBinding | undefined;
  readonly canRefreshCpa?: boolean;
  readonly model: MagpieGlmQuotaInput | undefined;
  readonly modelName?: string | undefined;
  readonly read: QuotaRead;
};

function LiveGlmQuotaSelection(props: GlmQuotaSelectionProps) {
  const minute = useNowMinute();
  const now = toServerClock(props.environmentId, Date.parse(`${minute}:00Z`));
  return <GlmQuotaSelection {...props} now={now} />;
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
}: GlmQuotaSelectionProps & { readonly now: number }) {
  if (!model) return null;
  const family = magpieQuotaFamily(
    model.model,
    modelName,
    binding?.instanceId === model.instanceId ? binding.modelAliases : undefined,
    gptBinding?.instanceId === model.instanceId ? gptBinding.modelAliases : undefined,
  );
  if (!family) return null;
  return (
    <MagpieQuotaReading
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

function MagpieQuotaReading({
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
  const [quota, setQuota] = useState<MagpieGlmQuota>();
  const controller = useRef<AbortController | null>(null);
  const { instanceId, model } = input;
  function load(signal: AbortSignal, refresh: boolean) {
    const target = {
      environmentId,
      input: { instanceId, model, ...(refresh ? { refresh: true as const } : {}) },
    };
    void read(target, signal).then(
      (next) => {
        if (!signal.aborted) setQuota(next);
      },
      () => {
        if (!signal.aborted) setQuota({ status: "unreachable" });
      },
    );
  }
  const loadForSelection = useStableCallback(load);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens a read-only RPC on selection and cancels pending requests when that selection leaves the rail
  useEffect(() => {
    const cancellation = new AbortController();
    controller.current = cancellation;
    loadForSelection(cancellation.signal, false);
    return () => {
      controller.current = null;
      cancellation.abort();
    };
  }, [loadForSelection]);
  function readAgain() {
    const signal = controller.current?.signal;
    if (!signal || quota === undefined) return;
    setQuota(undefined);
    load(signal, canRefresh);
  }
  return (
    <MagpieQuotaCard
      family={family}
      quota={quota}
      now={now}
      canRefresh={canRefresh}
      readAgain={readAgain}
    />
  );
}

type MagpieMetric =
  | { readonly kind: "window"; readonly id: string; readonly state: GeminiQuotaWindowState }
  | { readonly kind: "text"; readonly id: string; readonly label: string; readonly text: string };

function magpieMetrics(
  parts: readonly MagpieQuotaBalancePart[],
  now: number,
  fallbackLabel: string,
): readonly MagpieMetric[] {
  // Magpie reports used percentages; every card in this rail shows remaining quota.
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

function MagpieQuotaCard({
  family,
  quota,
  now,
  canRefresh,
  readAgain,
}: {
  readonly family: MagpieQuotaFamily;
  readonly quota: MagpieGlmQuota | undefined;
  readonly now: number;
  readonly canRefresh: boolean;
  readonly readAgain: () => void;
}) {
  const copy = useDockCopy();
  const title = family === "gpt" ? copy.gptQuota : copy.glmQuota;
  const accent = MAGPIE_QUOTA_ACCENT[family];
  const fresh = quota?.status === "ready" && Date.parse(quota.expiresAt) > now ? quota : undefined;
  const windows = fresh?.windows.filter((window) => Date.parse(window.resetsAt ?? "") > now) ?? [];
  const parts = fresh?.balanceParts?.length
    ? fresh.balanceParts
    : fresh?.balance !== undefined
      ? [{ text: fresh.balance }]
      : [];
  const accountLabelCounts = new Map<string, number>();
  const accounts =
    fresh?.accounts?.map((account) => {
      const seen = (accountLabelCounts.get(account.label) ?? 0) + 1;
      accountLabelCounts.set(account.label, seen);
      const accountWindows = account.windows.filter(
        (window) => Date.parse(window.resetsAt ?? "") > now,
      );
      const accountParts = account.balanceParts?.length
        ? account.balanceParts
        : account.balance !== undefined
          ? [{ text: account.balance }]
          : [];
      const accountMetrics = magpieMetrics(accountParts, now, copy.gptQuotaBalance);
      return {
        ...account,
        key: seen === 1 ? account.label : `${account.label}:${seen}`,
        windows: accountWindows,
        rows: accountMetrics.flatMap((metric) => (metric.kind === "window" ? [metric] : [])),
        texts: accountMetrics.flatMap((metric) => (metric.kind === "text" ? [metric] : [])),
      };
    }) ?? [];
  const metrics = magpieMetrics(parts, now, copy.gptQuotaBalance);
  const rows = metrics.flatMap((metric) => (metric.kind === "window" ? [metric] : []));
  const texts = metrics.flatMap((metric) => (metric.kind === "text" ? [metric] : []));
  const hasBody =
    fresh !== undefined && (accounts.length > 0 || windows.length > 0 || parts.length > 0);
  if (quota?.status === "notApplicable" || quota?.status === "notConfigured") return null;
  const actionLabel = canRefresh ? copy.cpaQuotaRefresh : copy.glmQuotaReadAgain;
  const message = (() => {
    switch (quota?.status) {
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
  })();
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
                : rows.map((row) => (
                    <QuotaProgressRow
                      key={row.id}
                      label={row.state.window.label}
                      windowState={row.state}
                      accentColor={accent}
                      now={now}
                    />
                  ))}
              {accounts.length === 0 &&
                windows.map((window) => (
                  <QuotaProgressRow
                    key={window.id}
                    label={window.kind === "session" ? copy.quotaFiveHour : copy.glmQuotaWeekly}
                    windowState={toQuotaWindowState(window, now)}
                    accentColor={accent}
                    now={now}
                  />
                ))}
              <footer className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 border-t border-border/65 pt-2 text-3xs text-muted-foreground">
                {accounts.length === 0 && <MagpieTextMetrics items={texts} />}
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
