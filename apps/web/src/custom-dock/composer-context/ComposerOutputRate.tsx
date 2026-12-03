import { useAtomValue } from "@effect/atom-react";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type {
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  ScopedThreadRef,
  TurnItemId,
} from "@t3tools/contracts";
import { useGT, useLocale } from "gt-react";
import { Gauge } from "lucide-react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { environmentThreadDetails } from "~/state/threads";

import {
  deriveResponseRate,
  latestRunReasoning,
  latestRunResponse,
  sampleReasoningRate,
  sampleResponseRate,
} from "../core/responseOutputRate";
import { isTerminalRun, latestDockRun } from "../core/runStructure";
import { liveOutputTps } from "../core/streamRate";
import { deriveTurnOutputProgress } from "../core/threadObserver";

const SLOW_TPS = 20;
const FAST_TPS = 60;

/** Where the number comes from. Only a settled request is exact enough to colour. */
type RateSource = "request" | "estimate" | "turn";

function RateChip({ rate, source }: { readonly rate: number; readonly source: RateSource }) {
  const gt = useGT();
  const locale = useLocale();
  const number = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const formatted = gt`${{ value: number.format(rate) }} tok/s`;
  const label =
    source === "request"
      ? gt`Response rate after first text: ${{ rate: formatted }}`
      : source === "estimate"
        ? gt`Estimated output rate: ${{ rate: formatted }}`
        : gt`Turn average output rate (tools and waits excluded, first-token wait included): ${{ rate: formatted }}`;
  const tone =
    source !== "request"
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
          className={`hidden h-7 shrink-0 items-center gap-1 rounded-md px-1 text-xs font-medium whitespace-nowrap tabular-nums focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring @min-[24rem]/context-footer:inline-flex ${tone}`}
        />
      }
    >
      <Gauge aria-hidden="true" className="size-3.5" />
      <span>
        {source === "request" ? null : "≈"}
        {formatted}
      </span>
    </SharedTooltipTrigger>
  );
}

function selectReplyRateKey(
  items: readonly OrchestrationV2TurnItem[],
  response: ReturnType<typeof latestRunResponse> & object,
  run: OrchestrationV2Run,
  completion: OrchestrationV2ProviderTurnTokenUsage["responseCompletion"] | undefined,
): string | null {
  const sample = sampleResponseRate(items, response.id, run);
  if (sample?.kind === "estimate") return `estimate:${sample.tps}`;
  const requestRate = deriveResponseRate(response, sample, completion);
  return requestRate === null ? null : `request:${requestRate}`;
}

function ReplyRate({
  scope,
  response,
  run,
  completion,
  turnRate,
}: {
  readonly scope: ScopedThreadRef;
  readonly response: ReturnType<typeof latestRunResponse> & object;
  readonly run: OrchestrationV2Run;
  readonly completion: OrchestrationV2ProviderTurnTokenUsage["responseCompletion"] | undefined;
  readonly turnRate: number | null;
}) {
  // Return a primitive so useSyncExternalStore skips re-renders when unrelated streaming chunks arrive.
  const selected = useAtomValue(environmentThreadDetails.threadAtom(scope), (thread) =>
    selectReplyRateKey(thread?.projection.turnItems ?? [], response, run, completion),
  );
  if (selected !== null) {
    const colon = selected.indexOf(":");
    const source = selected.slice(0, colon) as "estimate" | "request";
    const rate = Number(selected.slice(colon + 1));
    return <RateChip rate={rate} source={source} />;
  }
  return turnRate === null ? null : <RateChip rate={turnRate} source="turn" />;
}

function ThinkingRate({
  scope,
  reasoningId,
  run,
}: {
  readonly scope: ScopedThreadRef;
  readonly reasoningId: TurnItemId;
  readonly run: OrchestrationV2Run;
}) {
  const rate = useAtomValue(environmentThreadDetails.threadAtom(scope), (thread) =>
    sampleReasoningRate(thread?.projection.turnItems ?? [], run.id, reasoningId, run),
  );
  return rate === null ? null : <RateChip rate={rate} source="estimate" />;
}

export function ComposerOutputRate({
  scope,
  projection,
}: {
  readonly scope: ScopedThreadRef;
  readonly projection: ThreadStructure;
}) {
  // Read live streamed thinking only when the provider has not reported a turn token rate yet.
  const run = latestDockRun(projection);
  if (run === null) return null;
  const turnRate = liveOutputTps(deriveTurnOutputProgress(projection, run));
  const response = latestRunResponse(projection.turnItems, run.id);
  const completion =
    response === undefined
      ? undefined
      : projection.providerTurns.find(({ id }) => id === response.providerTurnId)?.tokenUsage
          ?.responseCompletion;
  const reasoning =
    !isTerminalRun(run) && turnRate === null
      ? latestRunReasoning(projection.turnItems, run.id)
      : undefined;
  if (response === undefined) {
    if (turnRate !== null) return <RateChip rate={turnRate} source="turn" />;
    return reasoning === undefined ? null : (
      <ThinkingRate scope={scope} reasoningId={reasoning.id} run={run} />
    );
  }
  if (
    reasoning !== undefined &&
    !response.streaming &&
    reasoning.ordinal > response.ordinal &&
    completion?.itemId !== response.id
  ) {
    return <ThinkingRate scope={scope} reasoningId={reasoning.id} run={run} />;
  }
  return (
    <ReplyRate
      scope={scope}
      response={response}
      run={run}
      turnRate={turnRate}
      completion={completion}
    />
  );
}
