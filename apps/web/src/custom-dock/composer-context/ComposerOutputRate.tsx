import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type {
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useLocale } from "gt-react";
import { Gauge } from "lucide-react";
import { useLayoutEffect } from "react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";

import {
  deriveResponseRate,
  deriveSettledEstimatedResponseRate,
  latestRunReasoning,
  latestRunResponse,
  liveTurnOutputTps,
  recentSameModelRate,
  sampleResponseRate,
  selectRunLiveRate,
  type RunLiveRate,
} from "../core/outputRate";
import { useRateSpring } from "../core/rateSpring";
import { isTerminalRun, latestDockRun } from "../core/runStructure";
import { deriveRunTelemetry } from "../core/telemetry";
import { deriveTurnOutputProgress } from "../core/threadObserver";

const SLOW_TPS = 20;
const FAST_TPS = 60;
const numberFormatters = new Map<string, Intl.NumberFormat>();

function getNumberFormatter(locale: string): Intl.NumberFormat {
  let formatter = numberFormatters.get(locale);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
    numberFormatters.set(locale, formatter);
  }
  return formatter;
}

/** Where the number comes from. Only a settled request is exact enough to colour. */
type RateSource = RunLiveRate["source"];

function RateChip({ rate, source }: { readonly rate: number; readonly source: RateSource }) {
  const gt = useGT();
  const locale = useLocale();
  const number = getNumberFormatter(locale);
  const prefix = source === "request" ? "" : "≈";
  const formatted = gt`${{ value: number.format(rate) }} tok/s`;
  const { valueRef, springRef } = useRateSpring();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the rate and formatter of the existing DOM animation
  useLayoutEffect(() => {
    springRef.current?.setTarget(rate, (value) =>
      value === null ? "" : `${prefix}${gt`${{ value: number.format(value) }} tok/s`}`,
    );
  }, [gt, number, prefix, rate, springRef]);

  const label =
    source === "request"
      ? gt`Response rate after first text: ${{ rate: formatted }}`
      : source === "estimate"
        ? gt`Estimated output rate: ${{ rate: formatted }}`
        : source === "recent"
          ? gt`Recent output rate (same model): ${{ rate: formatted }}`
          : gt`Turn output rate (tools, waits, and first-token wait excluded): ${{ rate: formatted }}`;
  const tone =
    source === "recent"
      ? "text-muted-foreground/70"
      : source !== "request"
        ? "text-muted-foreground"
        : rate < SLOW_TPS
          ? "text-warning-foreground"
          : rate >= FAST_TPS
            ? "text-success-foreground"
            : "text-muted-foreground";
  return (
    <SharedTooltipTrigger
      side="top"
      label={label}
      render={
        <span
          role="img"
          aria-label={label}
          tabIndex={0}
          data-composer-output-rate
          className={`hidden h-7 shrink-0 items-center gap-1 rounded-md px-1 text-xs font-medium whitespace-nowrap tabular-nums transition-colors duration-300 motion-reduce:transition-none focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring @min-[24rem]/context-footer:inline-flex ${tone}`}
        />
      }
    >
      <Gauge aria-hidden="true" className="size-3.5" />
      <span ref={valueRef} />
    </SharedTooltipTrigger>
  );
}

type Response = NonNullable<ReturnType<typeof latestRunResponse>>;
type RunRateKey = `${RateSource}:${number}`;

function selectSettledRateKey(
  items: OrchestrationV2ThreadProjection["turnItems"],
  response: Response,
  run: OrchestrationV2Run,
  completion: OrchestrationV2ProviderTurnTokenUsage["responseCompletion"] | undefined,
  environmentId: string,
): RunRateKey | null {
  const sample = sampleResponseRate(items, response.id, run, environmentId);
  const requestRate = deriveResponseRate(response, sample, completion);
  if (requestRate !== null) return `request:${requestRate}`;
  const estimate = deriveSettledEstimatedResponseRate(items, response.id, run, environmentId);
  return estimate === null ? null : `estimate:${estimate}`;
}

function RunRate({
  scope,
  run,
  response,
  reasoning,
  completion,
  turnRate,
  recentRate,
}: {
  readonly scope: ScopedThreadRef;
  readonly run: OrchestrationV2Run;
  readonly response: Response | undefined;
  readonly reasoning: ReturnType<typeof latestRunReasoning>;
  readonly completion: OrchestrationV2ProviderTurnTokenUsage["responseCompletion"] | undefined;
  readonly turnRate: number | null;
  readonly recentRate: number | null;
}) {
  const { environmentId } = scope;

  // A primitive snapshot keeps equal display rates and unrelated chunks out of React.
  const selected = useAtomValue(environmentThreadDetails.threadAtom(scope), (thread) => {
    const live = thread?.projection ?? null;
    if (isTerminalRun(run)) {
      if (turnRate !== null) return `turn:${turnRate}` as const;
      if (response === undefined) return null;
      return selectSettledRateKey(live?.turnItems ?? [], response, run, completion, environmentId);
    }
    const selected = selectRunLiveRate(live, run, environmentId, turnRate, recentRate, {
      responseId: response?.id,
      reasoningId: reasoning?.id,
    });
    if (selected === null) return null;
    const { rate, source } = selected;
    return `${source}:${source === "estimate" ? Math.round(rate * 10) / 10 : rate}` as const;
  });
  if (selected === null) return null;
  const separator = selected.indexOf(":");
  const source = selected.slice(0, separator) as RateSource;
  const rate = Number(selected.slice(separator + 1));
  return <RateChip rate={rate} source={source} />;
}

export function ComposerOutputRate({
  scope,
  projection,
}: {
  readonly scope: ScopedThreadRef;
  readonly projection: ThreadStructure;
}) {
  const run = latestDockRun(projection);
  const fullProjection =
    run === null
      ? projection
      : (appAtomRegistry.get(environmentThreadDetails.threadAtom(scope))?.projection ?? projection);
  const runKey = run === null ? "" : `${scope.environmentId}:${run.threadId}:${run.id}`;
  const terminal = run !== null && isTerminalRun(run);
  const settledTelemetry =
    run !== null && terminal
      ? deriveRunTelemetry(fullProjection, run, 0, scope.environmentId)
      : null;
  const turnRate =
    run === null
      ? null
      : terminal
        ? settledTelemetry && !settledTelemetry.tpsEstimated
          ? settledTelemetry.activeOutputTps
          : null
        : liveTurnOutputTps(
            run,
            deriveTurnOutputProgress(fullProjection, run),
            scope.environmentId,
          );
  const recent =
    run !== null && !terminal && turnRate === null
      ? recentSameModelRate(fullProjection, run, scope.environmentId)
      : null;
  const recentExpired = useDeadlinePassed(
    recent === null ? null : recent.expiresAtMs - toServerClock(scope.environmentId, 0),
  );
  const recentRate = recentExpired ? null : (recent?.tps ?? null);

  if (run === null) return null;
  const response = latestRunResponse(projection.turnItems, run.id);
  const completion =
    response === undefined
      ? undefined
      : projection.providerTurns.find(({ id }) => id === response.providerTurnId)?.tokenUsage
          ?.responseCompletion;
  const reasoning = !terminal ? latestRunReasoning(projection.turnItems, run.id) : undefined;
  return (
    <RunRate
      key={runKey}
      scope={scope}
      run={run}
      response={response}
      reasoning={reasoning}
      completion={completion}
      turnRate={turnRate}
      recentRate={recentRate}
    />
  );
}
