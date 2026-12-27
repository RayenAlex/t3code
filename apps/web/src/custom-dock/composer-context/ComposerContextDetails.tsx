import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react";
import { ArrowUpRight, Bot } from "lucide-react";
import { useState, type FocusEvent } from "react";

import { Button } from "~/components/ui/button";
import { PopoverTitle } from "~/components/ui/popover";
import { useRightPanelStore } from "~/rightPanelStore";
import { useQuietThreadProjection } from "~/state/entities";
import { cn } from "~/lib/utils";

import { isTerminalRun, latestDockRun, timestampMs } from "../core/runStructure";
import { deriveRunTelemetry } from "../core/telemetry";
import {
  CONTEXT_CATEGORIES,
  deriveComposerContextWindow,
  deriveContextDetails,
  inputCacheBreakdown,
} from "./contextDetails";

export function occupancyTone(percent: number | null) {
  return percent === null
    ? "text-muted-foreground"
    : percent >= 90
      ? "text-destructive-foreground"
      : percent >= 75
        ? "text-warning-foreground"
        : "text-info-foreground";
}

type Category = (typeof CONTEXT_CATEGORIES)[number];

const CATEGORIES: Record<Category, { readonly label: string; readonly color: string }> = {
  messages: { label: msg("Messages"), color: "bg-primary" },
  systemPrompt: { label: msg("System prompt"), color: "bg-warning-foreground" },
  systemTools: { label: msg("System tools"), color: "bg-success-foreground" },
  skills: { label: msg("Skills"), color: "bg-guest-foreground" },
  subagents: { label: msg("Subagents"), color: "bg-destructive-foreground" },
  plugins: { label: msg("Plugins"), color: "bg-info-foreground" },
  other: { label: msg("Other overhead"), color: "bg-muted-foreground" },
  mcpTools: { label: msg("MCP tools"), color: "bg-update-foreground" },
  rules: { label: msg("Rules"), color: "bg-muted-foreground/60" },
  remaining: { label: msg("Remaining space"), color: "border border-border bg-transparent" },
};

const MATRIX_CELLS = 100;

function matrixCells(
  details: NonNullable<ReturnType<typeof deriveContextDetails>>,
  max: number,
): Record<Category, number> {
  const cells: Record<Category, number> = {
    messages: 0,
    systemPrompt: 0,
    systemTools: 0,
    skills: 0,
    subagents: 0,
    plugins: 0,
    other: 0,
    mcpTools: 0,
    rules: 0,
    remaining: 0,
  };
  let boundary = 0;
  let assigned = 0;
  for (const category of CONTEXT_CATEGORIES) {
    const value = details.composition[category];
    if (category === "remaining" || value === null || value <= 0) continue;
    boundary += (value / max) * MATRIX_CELLS;
    const next = Math.min(MATRIX_CELLS, Math.round(boundary));
    cells[category] = next - assigned;
    assigned = next;
  }
  cells.remaining = MATRIX_CELLS - assigned;
  return cells;
}

const AGENT_STATUS: Record<OrchestrationV2Subagent["status"], string> = {
  idle: msg("Idle"),
  pending: msg("Pending"),
  running: msg("Running"),
  waiting: msg("Waiting"),
  completed: msg("Completed"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
  interrupted: msg("Interrupted"),
};

function numberFormats(locale: string) {
  const tokens = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const decimal = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  return {
    tokens: tokens.format,
    percent: (value: number) => percent.format(value / 100),
    decimal: decimal.format,
    cost: ({ amount, currency }: NonNullable<ContextWindowSnapshot["cost"]>) =>
      /^[a-z]{3}$/i.test(currency)
        ? new Intl.NumberFormat(locale, { style: "currency", currency }).format(amount)
        : null,
  };
}

function UsageRow({
  label,
  color,
  value,
  denominator,
  muted,
  format,
  category,
  highlighted,
  onHighlight,
}: {
  readonly label: string;
  readonly color: string;
  readonly value: number | null;
  readonly denominator: number | null;
  readonly muted?: boolean | undefined;
  readonly format: ReturnType<typeof numberFormats>;
  readonly category?: Category | undefined;
  readonly highlighted?: boolean | undefined;
  readonly onHighlight?: ((category: Category | null) => void) | undefined;
}) {
  const gt = useGT();
  const unavailable = value === null ? gt`Not reported` : undefined;
  const interactive = category !== undefined && onHighlight !== undefined;
  const highlight = () => onHighlight?.(category ?? null);
  const clear = () => onHighlight?.(null);
  const highlightFromKeyboard = (event: FocusEvent<HTMLDivElement>) => {
    if (event.currentTarget.matches(":focus-visible")) highlight();
  };
  return (
    <div
      data-context-row={category}
      tabIndex={interactive ? 0 : undefined}
      onPointerEnter={interactive ? highlight : undefined}
      onPointerLeave={interactive ? clear : undefined}
      onFocus={interactive ? highlightFromKeyboard : undefined}
      onBlur={interactive ? clear : undefined}
      className={cn(
        "grid grid-cols-[minmax(0,1fr)_auto_minmax(3rem,auto)] items-center gap-x-2 rounded-md px-1.5 py-1 transition-colors duration-150 outline-none motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        interactive && "cursor-default hover:bg-accent",
        highlighted && "bg-accent",
        (muted || value === null || value === 0) && "text-muted-foreground",
      )}
    >
      <dt className="flex min-w-0 items-center gap-2">
        <span
          aria-hidden="true"
          className={cn("size-2 shrink-0 rounded-xs", color, value === null && "opacity-40")}
        />
        {label}
      </dt>
      <dd className="text-end text-muted-foreground tabular-nums" aria-label={unavailable}>
        {value === null ? "–" : format.tokens(value)}
      </dd>
      <dd className="text-end tabular-nums">
        {value !== null && denominator !== null && denominator > 0
          ? format.percent((value * 100) / denominator)
          : "–"}
      </dd>
    </div>
  );
}

function ContextMatrix({
  cells,
  highlighted,
}: {
  readonly cells: Record<Category, number>;
  readonly highlighted: Category | null;
}) {
  return (
    <div
      data-context-matrix="true"
      aria-hidden="true"
      className="grid grid-cols-20 gap-0.5 rounded-lg border border-border/60 bg-muted/50 p-1.5"
    >
      {CONTEXT_CATEGORIES.flatMap((category) =>
        Array.from({ length: cells[category] }, (_, index) => (
          <span
            key={`${category}:${index}`}
            data-context-cell={category}
            className={cn(
              "aspect-square rounded-xs transition-opacity duration-150 motion-reduce:transition-none",
              category === "remaining" ? "bg-foreground/8" : CATEGORIES[category].color,
              highlighted !== null && highlighted !== category && "opacity-20",
            )}
          />
        )),
      )}
    </div>
  );
}

function SubagentCard({
  agent,
  scope,
  root,
  format,
  onClose,
}: {
  readonly agent: OrchestrationV2Subagent;
  readonly scope: ScopedThreadRef;
  readonly root: ThreadStructure;
  readonly format: ReturnType<typeof numberFormats>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const remote = agent.remoteChild;
  const childScope = agent.childThreadId
    ? scopeThreadRef(scope.environmentId, agent.childThreadId)
    : remote
      ? scopeThreadRef(remote.environmentId, remote.threadId)
      : null;
  const projection = useQuietThreadProjection(childScope)?.projection ?? null;
  const nativeId = agent.providerThreadId;
  const usage =
    childScope !== null
      ? deriveComposerContextWindow(projection)
      : nativeId !== null && nativeId !== root.thread.activeProviderThreadId
        ? deriveComposerContextWindow(root, nativeId)
        : null;
  const run =
    projection &&
    (remote?.runId
      ? projection.runs.find((run) => run.id === remote.runId)
      : latestDockRun(projection));
  const telemetry =
    projection && run && isTerminalRun(run) ? deriveRunTelemetry(projection, run, 0) : null;
  const ledger = telemetry?.tokenUsage;
  const inputCache = usage === null ? null : inputCacheBreakdown(usage);
  const cacheHitRate =
    telemetry?.cacheHitRate ??
    (inputCache && inputCache.cached / (inputCache.cached + inputCache.uncached));
  const cost = usage?.cost == null ? null : format.cost(usage.cost);
  const processed =
    ledger?.inputTokens != null && ledger.outputTokens != null
      ? ledger.inputTokens + ledger.outputTokens
      : (usage?.totalProcessedTokens ?? null);
  const rate = telemetry?.turnAvgOutputTps ?? null;
  const percent = usage?.usedPercentage ?? null;
  const model = agent.executedModel ?? agent.model ?? agent.modelSelection?.model;
  const title = agent.title ?? gt`Subagent`;
  const start = timestampMs(agent.startedAt);
  const end = timestampMs(agent.completedAt);
  const elapsed = start !== null && end !== null && end >= start ? end - start : null;

  return (
    <li className="min-w-0 space-y-1.5 rounded-md bg-muted/55 px-2.5 py-2 text-xs">
      <div className="flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className={`size-1.5 shrink-0 rounded-full ${agent.status === "completed" ? "bg-success-foreground" : agent.status === "running" ? "bg-info-foreground" : "bg-muted-foreground"}`}
        />
        <span className="min-w-0 truncate font-semibold">{title}</span>
        {model ? (
          <span className="max-w-28 truncate rounded-sm border border-border px-1 text-2xs text-muted-foreground">
            {model}
          </span>
        ) : null}
        <span className="ms-auto shrink-0 tabular-nums">
          {percent === null ? m(AGENT_STATUS[agent.status]) : format.percent(percent)}
        </span>
      </div>
      {usage !== null ? (
        <div className="flex items-center gap-2 text-2xs text-muted-foreground tabular-nums">
          {percent === null ? null : (
            <div aria-hidden="true" className="h-1 flex-1 overflow-hidden rounded-full bg-border">
              <div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
            </div>
          )}
          <span>
            {format.tokens(usage.usedTokens)} /{" "}
            {usage.maxTokens ? format.tokens(usage.maxTokens) : "–"}
          </span>
        </div>
      ) : (
        <p className="text-2xs text-muted-foreground">{gt`Context usage not reported`}</p>
      )}
      {elapsed !== null ||
      processed !== null ||
      cacheHitRate !== null ||
      cost !== null ||
      rate !== null ||
      childScope !== null ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted-foreground tabular-nums">
          {elapsed === null ? null : (
            <span>{gt`${{ seconds: format.decimal(elapsed / 1000) }} s`}</span>
          )}
          {processed === null ? null : (
            <span>{gt`Total ${{ tokens: format.tokens(processed) }}`}</span>
          )}
          {cacheHitRate === null ? null : (
            <span>{gt`Cache hit ${{ percentage: format.percent(cacheHitRate * 100) }}`}</span>
          )}
          {rate === null ? null : <span>{gt`${{ value: format.decimal(rate) }} tok/s`}</span>}
          {cost === null ? null : <span>{cost}</span>}
          {childScope !== null ? (
            <div className="ms-auto">
              <Button
                type="button"
                size="micro"
                variant="ghost-muted"
                aria-label={gt`Open subagent thread: ${{ title }}`}
                onClick={() => {
                  onClose();
                  if (agent.childThreadId) {
                    useRightPanelStore.getState().openThread(scope, agent.childThreadId);
                  } else if (remote) {
                    useRightPanelStore.getState().openLinkedThread(scope, {
                      ...remote,
                      viaEnvironmentId: scope.environmentId,
                      title: remote.title ?? title,
                    });
                  }
                }}
              >
                {gt`View`} <ArrowUpRight />
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export function ComposerContextDetails({
  projection,
  scope,
  usage,
  canCompact,
  onCompact,
  onClose,
}: {
  readonly projection: ThreadStructure | null;
  readonly scope: ScopedThreadRef | null;
  readonly usage: ContextWindowSnapshot | null;
  readonly canCompact: boolean;
  readonly onCompact: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const format = numberFormats(useLocale());
  const [highlighted, setHighlighted] = useState<Category | null>(null);
  const max = usage && usage.maxTokens && usage.maxTokens > 0 ? usage.maxTokens : null;
  const percent = usage?.usedPercentage ?? null;
  const threshold = usage?.autoCompactThreshold ?? null;
  const thresholdPercent = max !== null && threshold !== null ? (threshold * 100) / max : null;
  const details = usage === null ? null : deriveContextDetails(projection, usage);
  const cells = details !== null && max !== null ? matrixCells(details, max) : null;
  const cache = details?.cache ?? null;
  const run = projection === null ? null : latestDockRun(projection);
  const turnAverage =
    projection !== null && run !== null && isTerminalRun(run)
      ? deriveRunTelemetry(projection, run, 0).turnAvgOutputTps
      : null;
  const agents =
    projection?.subagents
      .filter((agent) => agent.threadId === projection.thread.id)
      .slice(-5)
      .reverse() ?? [];
  return (
    <div className="text-xs">
      <section className="space-y-2.5 bg-popover px-3.5 pt-3 pb-3">
        <header className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <div className="flex items-center gap-1.5">
            <PopoverTitle>{gt`Context window`}</PopoverTitle>
            {details === null ? null : (
              <span className="rounded-full bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                {gt`Classification estimate`}
              </span>
            )}
          </div>
          {details && details.compactions > 0 ? (
            <span
              className="rounded-full bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground"
              aria-description={gt`Completed compactions in loaded history`}
            >
              {gt`Compacted ${plural(
                { count: details.compactions },
                { one: "once", other: part`${{ count: details.compactions }} times` },
              )}`}
            </span>
          ) : null}
        </header>
        {usage && details ? (
          <>
            <div className="flex items-baseline justify-between gap-3 tabular-nums">
              <span className={`font-semibold ${occupancyTone(percent)}`}>
                {percent === null ? (
                  <T>Capacity not reported</T>
                ) : (
                  <T>
                    <span className="text-2xl leading-none font-bold tracking-tight">
                      <Var>{format.percent(percent)}</Var>
                    </span>{" "}
                    used
                  </T>
                )}
              </span>
              <span className="text-2xs text-muted-foreground">
                <T>
                  <Var>{format.tokens(usage.usedTokens)}</Var> /{" "}
                  <Var>{max === null ? "–" : format.tokens(max)}</Var> tokens
                </T>
              </span>
            </div>
            {cells === null ? (
              <p className="text-2xs text-muted-foreground">
                <T>The provider reports usage without a window limit, so no share can be drawn.</T>
              </p>
            ) : (
              <ContextMatrix cells={cells} highlighted={highlighted} />
            )}
            <dl className="space-y-0.5">
              {CONTEXT_CATEGORIES.map((category) => (
                <UsageRow
                  key={category}
                  label={m(CATEGORIES[category].label)}
                  color={CATEGORIES[category].color}
                  value={details.composition[category]}
                  denominator={max}
                  muted={category === "remaining"}
                  format={format}
                  category={cells !== null && cells[category] > 0 ? category : undefined}
                  highlighted={highlighted === category}
                  onHighlight={setHighlighted}
                />
              ))}
            </dl>
            <p className="text-2xs text-muted-foreground">
              {gt`Estimated from visible records. Other overhead includes unattributed tokens; a dash means no data.`}
            </p>
          </>
        ) : (
          <p className="text-muted-foreground">
            {gt`The provider has not reported context usage yet.`}
          </p>
        )}
        {scope !== null && projection !== null && agents.length > 0 ? (
          <section className="space-y-2 border-t border-border/70 pt-2.5">
            <h3 className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Bot aria-hidden="true" className="size-3.5" />
              {gt`Recent subagent context`}
              <span className="rounded-full bg-muted px-1.5 text-2xs tabular-nums">
                {agents.length}
              </span>
            </h3>
            <ul className="space-y-1.5">
              {agents.map((agent) => (
                <SubagentCard
                  key={agent.id}
                  agent={agent}
                  scope={scope}
                  root={projection}
                  format={format}
                  onClose={onClose}
                />
              ))}
            </ul>
          </section>
        ) : null}
      </section>
      <section className="space-y-2 bg-muted/60 px-3.5 py-2.5">
        {usage && usage.remainingTokens != null ? (
          <p className="text-2xs text-muted-foreground tabular-nums">
            <T>
              <span className="font-semibold text-foreground/80">
                <Var>{format.tokens(usage.remainingTokens)}</Var>
              </span>{" "}
              remaining
            </T>
          </p>
        ) : null}
        {turnAverage === null ? null : (
          <p className="text-2xs text-muted-foreground tabular-nums">
            {gt`Turn average: ${{ rate: gt`${{ value: format.decimal(turnAverage) }} tok/s` }}`}
          </p>
        )}
        {cache ? (
          <dl className="space-y-0.5 border-b border-border/60 pb-2">
            <UsageRow
              label={gt`Cached input`}
              color="bg-primary"
              value={cache.cached}
              denominator={cache.cached + cache.uncached}
              format={format}
            />
            <UsageRow
              label={gt`Uncached input`}
              color="bg-success-foreground"
              value={cache.uncached}
              denominator={cache.cached + cache.uncached}
              format={format}
            />
          </dl>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-2xs text-muted-foreground">
            {threshold === null
              ? gt`Auto-compaction threshold not reported`
              : thresholdPercent === null
                ? gt`Auto-compaction threshold: ${{ tokens: format.tokens(threshold) }} tokens`
                : gt`Auto-compaction threshold: ${{ tokens: format.tokens(threshold) }} (${{ percentage: format.percent(thresholdPercent) }})`}
          </span>
          <div className="ms-auto">
            <Button
              type="button"
              size="micro"
              variant="outline"
              disabled={!canCompact}
              onClick={onCompact}
            >
              {gt`Compact context`}
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}
