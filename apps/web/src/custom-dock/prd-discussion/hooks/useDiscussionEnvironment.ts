import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion, WorkflowRun } from "@t3tools/contracts/workflow";

import { useWorkflowEnvironmentIds } from "../../../components/workflows/useWorkflowEnvironmentIds";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
  type EnvironmentPresentation,
} from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { PRD_DISCUSSION_WORKFLOW_NAME } from "../schemas";
import {
  CHIEF_STEWARD_LATEST_VERSION,
  CHIEF_STEWARD_WORKFLOW_NAME,
} from "../steward/stewardSchemas";
import { CHIEF_STEWARD_BUNDLE, workflowInstallStatus } from "../workflow/bundledWorkflow";

export interface DiscussionEnvironmentState {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly activeEnvironment: EnvironmentPresentation | null;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly workflowsEnabled: boolean;
  readonly installed: boolean;
  readonly installedVersion: number | null;
  readonly runs: ReadonlyArray<WorkflowRun>;
  readonly openQuestions: ReadonlyArray<WorkflowQuestion>;
  readonly stewardInstalled: boolean;
  readonly stewardInstalledVersion: number | null;
  readonly stewardCurrentInstalled: boolean;
  readonly stewardHasNewerVersion: boolean;
  readonly stewardHasNewerTemplateRevision: boolean;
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
  const canReadDefinitions = useEnvironmentScope(activeEnvironmentId, AuthFilesystemReadScope);
  const definitionQuery = useEnvironmentQuery(
    workflowsEnabled && activeEnvironmentId !== null && canReadDefinitions
      ? serverEnvironment.workflowDefinition({ environmentId: activeEnvironmentId, input: {} })
      : null,
  );

  const snapshot = live.data;
  const prdVersions = (snapshot?.workflows ?? [])
    .filter(
      (workflow) =>
        workflow.name === PRD_DISCUSSION_WORKFLOW_NAME &&
        Number.isSafeInteger(workflow.version) &&
        workflow.version > 0,
    )
    .map((workflow) => workflow.version);
  const installed = prdVersions.length > 0;
  const installedVersion = prdVersions.length > 0 ? Math.max(...prdVersions) : null;
  const runs = (snapshot?.runs ?? []).filter(
    (run) => run.workflow === PRD_DISCUSSION_WORKFLOW_NAME,
  );
  const runIds = new Set(runs.map((run) => run.runId));
  const openQuestions = (snapshot?.questions ?? []).filter((question) =>
    runIds.has(question.runId),
  );

  const stewardVersions = (snapshot?.workflows ?? [])
    .filter(
      (workflow) =>
        workflow.name === CHIEF_STEWARD_WORKFLOW_NAME &&
        Number.isSafeInteger(workflow.version) &&
        workflow.version > 0,
    )
    .map((workflow) => workflow.version);
  const stewardInstalledVersion = stewardVersions.length > 0 ? Math.max(...stewardVersions) : null;
  const stewardInstalled = stewardVersions.length > 0;
  const stewardCurrentInstalled = stewardVersions.includes(CHIEF_STEWARD_LATEST_VERSION);
  const stewardInstall = workflowInstallStatus(definitionQuery.data, CHIEF_STEWARD_BUNDLE);
  const stewardHasNewerMajor =
    stewardInstalledVersion !== null && stewardInstalledVersion > CHIEF_STEWARD_LATEST_VERSION;
  const stewardHasNewerTemplateRevision =
    !stewardHasNewerMajor && stewardInstall.sourceStatus === "newer";
  const stewardHasNewerVersion = stewardHasNewerMajor || stewardHasNewerTemplateRevision;
  const stewardNeedsUpgrade =
    stewardInstalled &&
    !stewardHasNewerVersion &&
    (!stewardCurrentInstalled || stewardInstall.revisionOutdated);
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
    installedVersion,
    runs,
    openQuestions,
    stewardInstalled,
    stewardInstalledVersion,
    stewardCurrentInstalled,
    stewardHasNewerVersion,
    stewardHasNewerTemplateRevision,
    stewardNeedsUpgrade,
    stewardRuns,
    stewardOpenQuestions,
    isPending: live.isPending,
  };
}
