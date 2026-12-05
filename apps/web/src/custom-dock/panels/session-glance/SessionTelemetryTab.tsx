import { secondTick } from "@t3tools/client-runtime/clock";
import { useLayoutEffect, type ReactNode } from "react";

import { liveOutputTps } from "../../core/outputRate";
import { useRateSpring } from "../../core/rateSpring";
import type { LiveOutputProgress } from "../../core/threadObserver";
import { useDockCopy, useDockRuntime, type DockSnapshot } from "../../host/panelContext";
import type { RunTelemetry, TokenCounters } from "../../host/types";
import { SessionGlanceCharts } from "../session-glance-charts";
import { Card, ClockLabel, DASH, Measure, number, percent } from "./planTimingLabels";

const SEGMENTS = [
  ["cachedInputTokens", "cacheRead", "var(--chart-2,var(--success-foreground))"],
  ["cacheWriteInputTokens", "cacheWrite", "var(--chart-3,var(--warning-foreground))"],
  ["uncachedInputTokens", "uncached", "var(--chart-4,var(--info-foreground))"],
  ["outputTokens", "output", "var(--chart-5,var(--guest-foreground))"],
] as const;

export function LiveRateLabel({
  progress,
  readLiveTps,
  template,
  fallback,
}: {
  readonly progress: LiveOutputProgress | null;
  readonly readLiveTps?: ((nowMs: number) => number | null) | undefined;
  readonly template: string;
  readonly fallback: string;
}) {
  const { valueRef, springRef } = useRateSpring();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the shared clock into the rate animation without React renders on ticks
  useLayoutEffect(() => {
    const format = (rate: number | null) =>
      rate === null ? fallback : template.replace("{value}", number(rate));
    const update = () => {
      const rate = readLiveTps ? readLiveTps(Date.now()) : liveOutputTps(progress);
      springRef.current?.setTarget(rate, format);
    };
    update();
    return readLiveTps === undefined ? undefined : secondTick.subscribe(update);
  }, [fallback, progress, readLiveTps, springRef, template]);

  return <span className="tabular-nums" ref={valueRef} />;
}

function TokenBreakdown({
  counters,
  more,
}: {
  readonly counters: TokenCounters;
  readonly more: boolean;
}) {
  const copy = useDockCopy();
  const known = SEGMENTS.flatMap(([key, label, color]) =>
    counters[key] == null ? [] : [{ label, color, value: counters[key] }],
  );
  const total = known.reduce((sum, row) => sum + row.value, 0);
  return (
    <>
      {total > 0 && (
        <div className="flex h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden="true">
          {known.map((row) => (
            <span
              key={row.label}
              style={{ backgroundColor: row.color, width: `${(row.value / total) * 100}%` }}
            />
          ))}
        </div>
      )}
      <dl className="space-y-1.5">
        <Measure name={copy.input}>{number(counters.inputTokens)}</Measure>
        {SEGMENTS.map(([key, label, color]) => (
          <Measure key={key} name={copy[label]}>
            <span
              className="inline-block size-1.5 rounded-full"
              style={{ backgroundColor: color }}
              aria-hidden="true"
            />{" "}
            {number(counters[key])}
          </Measure>
        ))}
        {(more || counters.reasoningOutputTokens !== null) && (
          <Measure name={copy.reasoning}>{number(counters.reasoningOutputTokens)}</Measure>
        )}
      </dl>
    </>
  );
}

function OtherUsage({ rows }: { readonly rows: RunTelemetry["otherUsage"] }) {
  const copy = useDockCopy();
  const usage = rows.reduce<{ input: number; output: number }>(
    (totals, row) => {
      if (
        typeof row !== "object" ||
        !row ||
        !("inputTokens" in row) ||
        !("outputTokens" in row) ||
        typeof row.inputTokens !== "number" ||
        typeof row.outputTokens !== "number"
      )
        return totals;
      return { input: totals.input + row.inputTokens, output: totals.output + row.outputTokens };
    },
    { input: 0, output: 0 },
  );
  if (rows.length === 0) return null;
  return (
    <section className="space-y-1.5 border-t border-border pt-2">
      <h4 className="text-2xs font-medium text-muted-foreground">{copy.otherUsage}</h4>
      <dl className="space-y-1">
        <Measure name={copy.input}>{number(usage.input)}</Measure>
        <Measure name={copy.output}>{number(usage.output)}</Measure>
      </dl>
    </section>
  );
}

function Rate({
  name,
  scope,
  value,
  estimated,
  live,
}: {
  readonly name: string;
  readonly scope: string;
  readonly value: number | null | undefined;
  readonly estimated?: boolean;
  readonly live?: ReactNode;
}) {
  const formatted = value == null ? DASH : `${estimated ? "~" : ""}${number(value)}`;
  return (
    <div className="space-y-0.5 rounded-md bg-muted px-2 py-1.5">
      <p className="text-2xs font-medium">{name}</p>
      <p className="font-mono text-sm font-semibold tabular-nums">{live ?? formatted}</p>
      <p className="text-3xs leading-snug text-muted-foreground">{scope}</p>
    </div>
  );
}

export function SessionTelemetryTab({
  snapshot,
  details,
}: {
  readonly snapshot: DockSnapshot;
  readonly details: boolean;
}) {
  const copy = useDockCopy();
  const { runStartedAtMs, readLiveTps } = useDockRuntime();
  const context = snapshot.contextWindow;
  const run = snapshot.currentRun;
  const local =
    run && (run.isLocalCommandOnly || ("localCommand" in run && run.localCommand === true));
  return (
    <div className="space-y-2.5">
      <Card title={copy.context}>
        {context ? (
          <>
            <p className="flex items-baseline justify-between gap-2 text-sm font-semibold tabular-nums">
              <span>
                {number(context.usedTokens)}
                {context.maxTokens !== null && (
                  <span className="text-xs font-normal text-muted-foreground">
                    {" "}
                    / {number(context.maxTokens)}
                  </span>
                )}
              </span>
              {context.usedPercentage !== null && (
                <span className="text-xs font-medium text-muted-foreground">
                  {percent(context.usedPercentage / 100)}
                </span>
              )}
            </p>
            {context.maxTokens !== null && context.usedPercentage !== null && (
              <div className="relative h-1.5 overflow-hidden rounded-full bg-muted">
                <span
                  className="absolute inset-y-0 left-0 rounded-full bg-primary"
                  style={{ width: `${context.usedPercentage}%` }}
                />
                {context.autoCompactThreshold !== null && (
                  <span
                    aria-label={copy.compactThreshold}
                    className="absolute inset-y-0 w-0.5 bg-warning-foreground"
                    style={{
                      left: `${Math.min(99, (context.autoCompactThreshold / context.maxTokens) * 100)}%`,
                    }}
                  />
                )}
              </div>
            )}
          </>
        ) : (
          <p className="text-xs text-muted-foreground">{DASH}</p>
        )}
      </Card>
      <Card title={copy.elapsed}>
        <p className="flex items-baseline justify-between gap-2">
          <span className="text-sm font-semibold">
            {run ? (
              <ClockLabel
                elapsedMs={run.elapsedMs}
                startedAtMs={runStartedAtMs}
                environmentId={snapshot.threadMeta.environmentId}
              />
            ) : (
              DASH
            )}
          </span>
          <span className="text-2xs text-muted-foreground">{copy.wallTime}</span>
        </p>
        {run && (
          <dl className="space-y-1.5">
            {run.queueMs !== null && run.queueMs > 1000 && (
              <Measure name={copy.queue}>
                <ClockLabel elapsedMs={run.queueMs} startedAtMs={null} />
              </Measure>
            )}
            <Measure name={copy.userWait}>
              <ClockLabel elapsedMs={run.waitingUserMs} startedAtMs={null} />
            </Measure>
            <Measure name={copy.tools}>
              <ClockLabel elapsedMs={run.toolMs} startedAtMs={null} />
            </Measure>
          </dl>
        )}
      </Card>
      <Card title={copy.tokens}>
        <div className="flex items-baseline justify-between gap-2">
          <p className="text-xs text-muted-foreground">{run ? copy[run.status] : DASH}</p>
          <span
            aria-label={copy.cache}
            className="font-mono text-xs font-semibold text-success-foreground"
          >
            {percent(run?.cacheHitRate)}
          </span>
        </div>
        {local && <p className="text-xs text-muted-foreground">{copy.local}</p>}
        {run?.tokenUsage && <TokenBreakdown counters={run.tokenUsage} more={details} />}
        {run && <OtherUsage rows={run.otherUsage} />}
      </Card>
      <Card title={copy["output-rate"]}>
        <div className="grid grid-cols-2 gap-2" aria-description={copy.rateHelp}>
          <Rate
            name={copy.activeTps}
            scope={
              runStartedAtMs !== null &&
              (snapshot.liveOutputProgress !== null || readLiveTps !== undefined)
                ? copy.liveRateHelp
                : copy.activeTime
            }
            value={run?.activeOutputTps}
            estimated={Boolean(run?.tpsEstimated)}
            live={
              runStartedAtMs !== null &&
              (snapshot.liveOutputProgress !== null || readLiveTps !== undefined) ? (
                <LiveRateLabel
                  key={run?.runId}
                  progress={snapshot.liveOutputProgress}
                  readLiveTps={readLiveTps}
                  template="~{value}"
                  fallback={number(run?.activeOutputTps)}
                />
              ) : null
            }
          />
          <Rate
            name={copy.avgTps}
            scope={copy.avgTpsScope}
            value={run?.turnAvgOutputTps}
            estimated={Boolean(run?.tpsEstimated)}
          />
        </div>
      </Card>
      <SessionGlanceCharts runs={snapshot.recentRuns} />
    </div>
  );
}
