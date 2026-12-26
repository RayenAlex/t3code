import type {
  ModelPartnerReport,
  ModelPartnerReportRoleKey,
} from "@t3tools/contracts/modelPartner";
import { type Msg, msg, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../ui/button";

const ROLE_LABELS: Record<ModelPartnerReportRoleKey, string | Msg> = {
  plan: msg("Planning"),
  implement: msg("Implementation"),
  implementer_fix: msg("Fix"),
  review: msg("Review"),
  lead: msg("Lead"),
  unstamped: msg("Extra"),
};

const VERDICT_LABELS: Record<NonNullable<ModelPartnerReport["review"]["verdict"]>, string | Msg> = {
  pass: msg("Passed"),
  changes_needed: msg("Changes needed"),
  unavailable: msg("Unavailable"),
};

const formatDuration = (ms: number): string =>
  ms > 0 && ms < 1000 ? "<1s" : `${Math.round(ms / 100) / 10}s`;

const formatTokens = (value: number | null, unknownLabel: string): string =>
  value === null ? unknownLabel : String(value);

export function TurnModelPartnerReport(props: { readonly report: ModelPartnerReport }) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const { report } = props;
  const unknown = m(msg("Unknown"));

  return (
    <div
      className="grid min-w-0 grid-cols-1 gap-1 rounded-md border border-border/60 bg-card/40 px-2.5 py-2 text-xs"
      data-partner-report="true"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="font-medium text-foreground">{m(msg("Partner summary"))}</span>
          <span className="text-muted-foreground">
            {formatDuration(report.activeWorkMs)}
            {" · "}
            {m(ROLE_LABELS.implement)} {report.delegations.implement}
            {" · "}
            {m(ROLE_LABELS.implementer_fix)} {report.delegations.implementerFix}
            {" · "}
            {m(ROLE_LABELS.review)} {report.delegations.review}
          </span>
        </div>
        <Button
          size="micro"
          variant="ghost"
          aria-expanded={expanded}
          data-partner-report-toggle=""
          onClick={() => setExpanded((previous) => !previous)}
        >
          {expanded ? (
            <ChevronDownIcon aria-hidden="true" className="size-3" />
          ) : (
            <ChevronRightIcon aria-hidden="true" className="size-3" />
          )}
          <span>{expanded ? m(msg("Collapse")) : m(msg("Expand"))}</span>
        </Button>
      </div>

      {expanded ? (
        <div className="grid min-w-0 grid-cols-1 gap-2 border-t border-border/60 pt-2 text-2xs text-muted-foreground">
          <ul className="grid min-w-0 grid-cols-1 gap-0.5" data-partner-report-roles="">
            {report.roleBreakdown.map((entry) => (
              <li
                key={entry.role}
                className="flex min-w-0 items-center justify-between gap-2"
                data-partner-report-role={entry.role}
              >
                <span>{m(ROLE_LABELS[entry.role])}</span>
                <span>
                  {entry.count} · {formatDuration(entry.activeMs)}
                </span>
              </li>
            ))}
          </ul>

          <div className="grid min-w-0 grid-cols-1 gap-0.5" data-partner-report-tokens="true">
            <div className="font-medium text-foreground">{m(msg("Tokens"))}</div>
            <div className="flex flex-wrap gap-x-3 gap-y-0.5">
              <span>
                {m(msg("Input"))}:{" "}
                <span data-partner-report-token="input">
                  {formatTokens(report.tokens.inputTokens, unknown)}
                </span>
              </span>
              <span>
                {m(msg("Output"))}:{" "}
                <span data-partner-report-token="output">
                  {formatTokens(report.tokens.outputTokens, unknown)}
                </span>
              </span>
              <span>
                {m(msg("Cached"))}:{" "}
                <span data-partner-report-token="cached">
                  {formatTokens(report.tokens.cachedInputTokens, unknown)}
                </span>
              </span>
              <span>
                {m(msg("Total"))}:{" "}
                <span data-partner-report-token="total">
                  {formatTokens(report.tokens.totalTokens, unknown)}
                </span>
              </span>
            </div>
            <div data-partner-report-cost="">
              {m(msg("Cost:"))}{" "}
              {report.costUsd === null ? unknown : `$${report.costUsd.toFixed(4)}`}
            </div>
            {report.tokens.partial ? (
              <div data-partner-report-partial-scope="">
                {m(msg("Partial token scope: child or turn usage is incomplete."))}
              </div>
            ) : null}
          </div>

          {report.interventionCount === undefined ? null : (
            <div data-partner-report-interventions="">
              {m(msg("Interventions"))}: {report.interventionCount}
            </div>
          )}

          {report.acceptance === null ? (
            <div data-partner-report-acceptance="none">{m(msg("No acceptance record"))}</div>
          ) : (
            <div
              className="grid min-w-0 grid-cols-1 gap-0.5"
              data-partner-report-acceptance="present"
            >
              <div>
                {m(msg("Verified"))}: {report.verifiedCriteria} / {report.totalCriteria}
              </div>
              <div>
                {m(msg("UI verified"))}: {report.uiVerifiedCriteria}
              </div>
              <div>
                {m(msg("Open blockers:"))} {report.review.openBlocking}
              </div>
              <div data-partner-report-verdict="">
                {m(msg("Verdict"))}:{" "}
                {report.review.verdict === null
                  ? unknown
                  : m(VERDICT_LABELS[report.review.verdict])}
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
