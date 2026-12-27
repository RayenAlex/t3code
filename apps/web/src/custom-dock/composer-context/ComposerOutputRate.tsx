import { useAtomValue } from "@effect/atom-react";
import {
  deadlineStore,
  subscribeServerClockChange,
  toServerClock,
} from "@t3tools/client-runtime/clock";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type {
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useLocale } from "gt-react";
import { Gauge } from "lucide-react";
import { useSyncExternalStore } from "react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";

import { deriveRunLiveliness, STALLED_AFTER_MS } from "../core/activity";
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
import { useRateSpringRef } from "../core/rateSpring";
import { isTerminalRun, latestDockRun } from "../core/runStructure";
import { deriveRunTelemetry } from "../core/telemetry";
import { deriveTurnOutputProgress } from "../core/threadObserver";
import { useRateDigitsRef } from "./rateRoll";
import type { ComposerContextPlacement } from "./ComposerContextMeter";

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

type RateSource = RunLiveRate["source"];

const CHIP_PLACEMENT = {
  inline: "hidden @min-[24rem]/context-footer:inline-flex",
  tray: "inline-flex @max-[28rem]/dock-bar:hidden",
} as const;

const LIVE_BADGE_PLACEMENT = {
  inline: "hidden @min-[24rem]/context-footer:inline-flex",
  tray: "hidden @max-[44rem]/dock-bar:inline-flex @min-[48rem]/dock-bar:inline-flex",
} as const;

function RateChip({
  rate,
  source,
  live,
  glide,
  placement,
}: {
  readonly rate: number;
  readonly source: RateSource;
  readonly live: boolean;
  readonly glide: boolean;
  readonly placement: ComposerContextPlacement;
}) {
  const gt = useGT();
  const locale = useLocale();
  const number = getNumberFormatter(locale);
  const prefix = source === "request" ? "" : "≈";
  const format = (value: number | null) =>
    value === null ? "" : `${prefix}${gt`${{ value: number.format(value) }} tok/s`}`;
  const formatted = gt`${{ value: number.format(rate) }} tok/s`;
  const valueRef = useRateSpringRef((spring) => {
    spring.setTarget(rate, format, !glide);
  });
  const digitsRef = useRateDigitsRef((digits) => {
    digits.setLocale(locale);
    digits.setRolling(live);
  });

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
    <>
      <SharedTooltipTrigger
        side="top"
        label={label}
        render={
          <span
            className={cn(
              "h-7 shrink-0 items-center gap-1 rounded-md px-1 text-xs font-medium whitespace-nowrap tabular-nums transition-colors duration-300 outline-none has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring motion-reduce:transition-none",
              CHIP_PLACEMENT[placement],
              tone,
            )}
          />
        }
      >
        <Gauge aria-hidden="true" className="size-3.5" />
        <span
          data-rate-roll="true"
          ref={digitsRef}
          className="relative inline-flex overflow-hidden rounded-xs"
        >
          <span
            role="img"
            aria-label={label}
            tabIndex={0}
            data-composer-output-rate
            data-rate-value="true"
            data-rate-live={live ? "true" : undefined}
            ref={valueRef}
            className={`relative opacity-0 outline-none ${tone}`}
          />
          <span
            aria-hidden="true"
            data-rate-visual="true"
            className={`pointer-events-none absolute inset-0 select-none whitespace-nowrap ${tone}`}
          />
          {live ? (
            <span
              aria-hidden="true"
              data-rate-sheen="true"
              className="pointer-events-none absolute inset-y-0 -inset-x-1 will-change-transform bg-linear-to-r from-transparent via-background/70 to-transparent motion-reduce:hidden animate-rate-sheen"
            />
          ) : null}
        </span>
      </SharedTooltipTrigger>
      {live ? (
        <span
          data-rate-live-badge="true"
          className={cn(
            "items-center gap-1 rounded-full bg-info-foreground/15 px-1.5 text-2xs leading-4 font-semibold whitespace-nowrap text-info-foreground",
            LIVE_BADGE_PLACEMENT[placement],
          )}
        >
          <span aria-hidden="true" className="size-1 rounded-full bg-current" />
          <T>Running</T>
        </span>
      ) : null}
    </>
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

type ThreadProjectionAtom = ReturnType<typeof environmentThreadDetails.threadAtom>;

function readStreamingState(
  threadAtom: ThreadProjectionAtom,
  environmentId: ScopedThreadRef["environmentId"],
) {
  const projection = appAtomRegistry.get(threadAtom)?.projection ?? null;
  if (projection === null) return { streaming: false, deadlineMs: null };
  const state = deriveRunLiveliness(projection);
  if (!state.active || state.waitingForUser || state.waiting) {
    return { streaming: false, deadlineMs: null };
  }
  const deadlineMs =
    state.lastUpdateMs === null
      ? null
      : state.lastUpdateMs + STALLED_AFTER_MS - toServerClock(environmentId, 0);
  return { streaming: deadlineMs === null || Date.now() < deadlineMs, deadlineMs };
}

const streamingStores = new WeakMap<
  ThreadProjectionAtom,
  {
    readonly subscribe: (listener: () => void) => () => void;
    readonly getSnapshot: () => boolean;
  }
>();

function getStreamingStore(scope: ScopedThreadRef) {
  const threadAtom = environmentThreadDetails.threadAtom(scope);
  const existing = streamingStores.get(threadAtom);
  if (existing !== undefined) return existing;

  let snapshot = false;
  let armedDeadlineMs: number | undefined;
  let unsubDeadline: (() => void) | undefined;
  let unsubAtom: (() => void) | undefined;
  let unsubClock: (() => void) | undefined;
  const listeners = new Set<() => void>();

  const clearDeadline = () => {
    unsubDeadline?.();
    unsubDeadline = undefined;
    armedDeadlineMs = undefined;
  };

  const arm = (deadlineMs: number | null) => {
    if (deadlineMs === null) {
      clearDeadline();
      return true;
    }
    if (deadlineMs <= Date.now()) {
      clearDeadline();
      return false;
    }
    if (
      unsubDeadline !== undefined &&
      armedDeadlineMs !== undefined &&
      Date.now() < armedDeadlineMs &&
      deadlineMs >= armedDeadlineMs
    ) {
      return true;
    }
    clearDeadline();
    const dl = deadlineStore(deadlineMs);
    if (dl.getSnapshot()) return false;
    armedDeadlineMs = deadlineMs;
    unsubDeadline = dl.subscribe(sync);
    if (dl.getSnapshot()) {
      clearDeadline();
      return false;
    }
    return true;
  };

  const sync = () => {
    const next = readStreamingState(threadAtom, scope.environmentId);
    const live = next.streaming ? arm(next.deadlineMs) : (clearDeadline(), false);
    const changed = live !== snapshot;
    snapshot = live;
    if (changed) {
      for (const listener of listeners) listener();
    }
  };

  const store = {
    subscribe: (listener: () => void) => {
      if (listeners.size === 0) {
        const initial = readStreamingState(threadAtom, scope.environmentId);
        snapshot = initial.streaming ? arm(initial.deadlineMs) : false;
        unsubAtom = appAtomRegistry.subscribe(threadAtom, sync);
        unsubClock = subscribeServerClockChange((environmentId) => {
          if (environmentId === scope.environmentId) sync();
        });
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          clearDeadline();
          unsubAtom?.();
          unsubAtom = undefined;
          unsubClock?.();
          unsubClock = undefined;
        }
      };
    },
    getSnapshot: () =>
      listeners.size === 0
        ? readStreamingState(threadAtom, scope.environmentId).streaming
        : snapshot,
  };
  streamingStores.set(threadAtom, store);
  return store;
}

function RunRate({
  scope,
  run,
  response,
  reasoning,
  completion,
  turnRate,
  recentRate,
  settling,
  placement,
}: {
  readonly scope: ScopedThreadRef;
  readonly run: OrchestrationV2Run;
  readonly response: Response | undefined;
  readonly reasoning: ReturnType<typeof latestRunReasoning>;
  readonly completion: OrchestrationV2ProviderTurnTokenUsage["responseCompletion"] | undefined;
  readonly turnRate: number | null;
  readonly recentRate: number | null;
  readonly settling: boolean;
  readonly placement: ComposerContextPlacement;
}) {
  const { environmentId } = scope;
  const threadAtom = environmentThreadDetails.threadAtom(scope);
  const streamingStore = getStreamingStore(scope);
  const streaming = useSyncExternalStore(
    streamingStore.subscribe,
    streamingStore.getSnapshot,
    streamingStore.getSnapshot,
  );

  const selected = useAtomValue(threadAtom, (thread) => {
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
  const separator = selected === null ? -1 : selected.indexOf(":");
  const source = selected === null ? null : (selected.slice(0, separator) as RateSource);
  if (selected === null || source === null) return null;
  const rate = Number(selected.slice(separator + 1));
  return (
    <RateChip
      rate={rate}
      source={source}
      live={streaming && source !== "recent"}
      glide={settling || (streaming && source !== "recent")}
      placement={placement}
    />
  );
}

export function ComposerOutputRate({
  scope,
  projection,
  placement = "inline",
}: {
  readonly scope: ScopedThreadRef;
  readonly projection: ThreadStructure;
  readonly placement?: ComposerContextPlacement | undefined;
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
      settling={terminal}
      placement={placement}
    />
  );
}
