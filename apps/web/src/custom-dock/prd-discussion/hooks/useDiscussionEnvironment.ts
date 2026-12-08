import type { EnvironmentId, WorkflowQuestion, WorkflowRun } from "@t3tools/contracts";

import { useWorkflowEnvironmentIds } from "../../../components/workflows/useWorkflowEnvironmentIds";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
  type EnvironmentPresentation,
} from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { PRD_DISCUSSION_WORKFLOW_NAME } from "../schemas";
import {
  CHIEF_STEWARD_LATEST_VERSION,
  CHIEF_STEWARD_WORKFLOW_NAME,
} from "../steward/stewardSchemas";

export interface DiscussionEnvironmentState {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly activeEnvironment: EnvironmentPresentation | null;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly workflowsEnabled: boolean;
  readonly installed: boolean;
  readonly runs: ReadonlyArray<WorkflowRun>;
  readonly openQuestions: ReadonlyArray<WorkflowQuestion>;
  readonly stewardInstalled: boolean;
  readonly stewardV2Installed: boolean;
  readonly stewardNeedsUpgrade: boolean;
  readonly stewardRuns: ReadonlyArray<WorkflowRun>;
  readonly stewardOpenQuestions: ReadonlyArray<WorkflowQuestion>;
  readonly isPending: boolean;
}

export function useDiscussionEnvironment(
  preferredEnvironmentId?: EnvironmentId | null,
): DiscussionEnvironmentState {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const workflowEnvironmentIds = useWorkflowEnvironmentIds();

  const preferredMatch =
    preferredEnvironmentId != null
      ? environments.find((env) => env.environmentId === preferredEnvironmentId)
      : undefined;
  const primaryMatch =
    primaryEnvironmentId !== null
      ? environments.find((env) => env.environmentId === primaryEnvironmentId)
      : undefined;
  const primaryWorkflowMatch =
    primaryMatch !== undefined && workflowEnvironmentIds.includes(primaryMatch.environmentId)
      ? primaryMatch
      : undefined;
  const workflowMatch = environments.find((env) =>
    workflowEnvironmentIds.includes(env.environmentId),
  );
  const activeEnvironment =
    preferredMatch ??
    primaryWorkflowMatch ??
    workflowMatch ??
    primaryMatch ??
    environments[0] ??
    null;
  const activeEnvironmentId = activeEnvironment?.environmentId ?? null;
  const workflowsEnabled =
    activeEnvironmentId !== null && workflowEnvironmentIds.includes(activeEnvironmentId);

  const live = useEnvironmentQuery(
    workflowsEnabled && activeEnvironmentId !== null
      ? serverEnvironment.workflowsLive({ environmentId: activeEnvironmentId, input: {} })
      : null,
  );

  const snapshot = live.data;
  const installed =
    snapshot?.workflows.some((workflow) => workflow.name === PRD_DISCUSSION_WORKFLOW_NAME) ?? false;
  const runs = (snapshot?.runs ?? []).filter(
    (run) => run.workflow === PRD_DISCUSSION_WORKFLOW_NAME,
  );
  const runIds = new Set(runs.map((run) => run.runId));
  const openQuestions = (snapshot?.questions ?? []).filter((question) =>
    runIds.has(question.runId),
  );

  const stewardInstalled =
    snapshot?.workflows.some((workflow) => workflow.name === CHIEF_STEWARD_WORKFLOW_NAME) ?? false;
  const stewardV2Installed =
    snapshot?.workflows.some(
      (workflow) =>
        workflow.name === CHIEF_STEWARD_WORKFLOW_NAME &&
        workflow.version === CHIEF_STEWARD_LATEST_VERSION,
    ) ?? false;
  const stewardNeedsUpgrade = stewardInstalled && !stewardV2Installed;
  const stewardRuns = (snapshot?.runs ?? []).filter(
    (run) => run.workflow === CHIEF_STEWARD_WORKFLOW_NAME,
  );
  const stewardRunIds = new Set(stewardRuns.map((run) => run.runId));
  const stewardOpenQuestions = (snapshot?.questions ?? []).filter((question) =>
    stewardRunIds.has(question.runId),
  );

  return {
    environments,
    activeEnvironment,
    activeEnvironmentId,
    workflowsEnabled,
    installed,
    runs,
    openQuestions,
    stewardInstalled,
    stewardV2Installed,
    stewardNeedsUpgrade,
    stewardRuns,
    stewardOpenQuestions,
    isPending: live.isPending,
  };
}
