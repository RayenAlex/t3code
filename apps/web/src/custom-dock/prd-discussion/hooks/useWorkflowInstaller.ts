import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowDefinitionFiles,
  WorkflowDefinitionProblem,
} from "@t3tools/contracts/workflow";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useContext, useState } from "react";

import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import {
  PRD_DISCUSSION_BUNDLE,
  type BundledWorkflowSpec,
  inspectWorkflowInstallTarget,
  verifyInstalledReadback,
  workflowInstallStatus,
  workflowSourceHash,
} from "../workflow/bundledWorkflow";

export type WorkflowInstallerState =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" }
  | {
      readonly kind: "diff_confirm";
      readonly fileName: string;
      readonly remoteSource: string;
      readonly revision: number;
      readonly remoteChanged: boolean;
    }
  | { readonly kind: "saving"; readonly fileName: string }
  | { readonly kind: "verifying_readback"; readonly fileName: string }
  | {
      readonly kind: "success";
      readonly status: "installed" | "idempotent";
      readonly fileName: string;
      readonly versions: ReadonlyArray<string>;
    }
  | {
      readonly kind: "error";
      readonly code:
        | "missing_read_permission"
        | "missing_save_permission"
        | "workflows_disabled"
        | "inspect_failed"
        | "single_mode_blocked"
        | "duplicate_workflow"
        | "newer_version"
        | "save_failed"
        | "save_problems"
        | "readback_failed";
      readonly detail?: string | undefined;
      readonly directory?: string | undefined;
      readonly existingFileName?: string | null | undefined;
      readonly conflictingFileName?: string | undefined;
      readonly conflictingVersion?: string | undefined;
      readonly problems: ReadonlyArray<WorkflowDefinitionProblem>;
    };

function extractFailureText(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const failure = squashAtomCommandFailure(result);
  if (failure !== null && typeof failure === "object") {
    const { problem, message } = failure as {
      readonly problem?: unknown;
      readonly message?: unknown;
    };
    if (typeof problem === "string" && problem !== "") return problem;
    if (typeof message === "string" && message !== "") return message;
  }
  return String(failure);
}

type WorkflowDefinitionQueryAtom = ReturnType<typeof serverEnvironment.workflowDefinition>;

async function fetchFreshDefinitions(params: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly queryAtom: WorkflowDefinitionQueryAtom | null;
  readonly refresh: () => void;
  readonly fallback: WorkflowDefinitionFiles | null;
}): Promise<{ readonly data: WorkflowDefinitionFiles | null; readonly error: string | null }> {
  if (params.queryAtom !== null && Atom.isAtom(params.queryAtom)) {
    params.registry.refresh(params.queryAtom);
    const outcome = await Effect.runPromise(
      AtomRegistry.getResult(params.registry, params.queryAtom, {
        suspendOnWaiting: true,
      }).pipe(Effect.timeout("10 seconds"), Effect.result),
    );
    if (outcome._tag === "Success") {
      return { data: outcome.success ?? null, error: null };
    }
    return {
      data: null,
      error: Cause.pretty(Cause.fail(outcome.failure)),
    };
  }

  params.refresh();
  return { data: params.fallback, error: null };
}

export function useWorkflowInstaller(options: {
  readonly environmentId: EnvironmentId | null;
  readonly workflowsEnabled: boolean;
  readonly enabled: boolean;
  readonly target?: BundledWorkflowSpec | undefined;
}) {
  const target = options.target ?? PRD_DISCUSSION_BUNDLE;
  const registry = useContext(RegistryContext);
  const canReadDefinitions = useEnvironmentScope(options.environmentId, AuthFilesystemReadScope);
  const canOperateTerminalScope = useEnvironmentScope(
    options.environmentId,
    AuthTerminalOperateScope,
  );
  const canSaveDefinition = useAtomValue(
    serverEnvironment.saveWorkflowDefinition.permissionAtom(options.environmentId),
  );
  const hasSavePermission = canOperateTerminalScope && canSaveDefinition;

  const queryAtom =
    options.enabled &&
    options.workflowsEnabled &&
    options.environmentId !== null &&
    canReadDefinitions
      ? serverEnvironment.workflowDefinition({
          environmentId: options.environmentId,
          input: {},
        })
      : null;

  const definitionQuery = useEnvironmentQuery(queryAtom);
  const status = workflowInstallStatus(definitionQuery.data, target);
  const saveDefinition = useAtomCommand(serverEnvironment.saveWorkflowDefinition, {
    label: `${target.id} save-definition`,
    reportFailure: false,
  });

  const targetKey = `${options.environmentId ?? "none"}::${target.id}`;
  const [state, setState] = useState<WorkflowInstallerState>({ kind: "idle" });
  const [trackedTargetKey, setTrackedTargetKey] = useState<string>(targetKey);

  if (trackedTargetKey !== targetKey) {
    setTrackedTargetKey(targetKey);
    setState({ kind: "idle" });
  }

  if (state.kind === "diff_confirm" && definitionQuery.data !== null) {
    const latestFile = definitionQuery.data.files.find((entry) => entry.name === state.fileName);
    const latestSource = latestFile?.source ?? "";
    const latestRevision = definitionQuery.data.revision;
    if (latestSource !== state.remoteSource || latestRevision !== state.revision) {
      setState({
        kind: "diff_confirm",
        fileName: state.fileName,
        remoteSource: latestSource,
        revision: latestRevision,
        remoteChanged: true,
      });
    }
  }

  const busy =
    state.kind === "checking" || state.kind === "saving" || state.kind === "verifying_readback";

  const saveAndVerifyReadback = async (
    environmentId: EnvironmentId,
    fileName: string,
    previousSource: string | null,
  ): Promise<void> => {
    setState({ kind: "saving", fileName });
    const saveResult = await saveDefinition({
      environmentId,
      input: {
        name: fileName,
        source: target.source,
        expectedSourceSha256: previousSource === null ? null : workflowSourceHash(previousSource),
      },
    });
    if (saveResult._tag === "Failure") {
      if (isAtomCommandInterrupted(saveResult)) {
        setState({ kind: "idle" });
        return;
      }
      setState({
        kind: "error",
        code: "save_failed",
        detail: extractFailureText(saveResult),
        problems: [],
      });
      return;
    }

    if (saveResult.value.problems.length > 0) {
      setState({
        kind: "error",
        code: "save_problems",
        detail: saveResult.value.problems[0]?.message,
        problems: saveResult.value.problems,
      });
      return;
    }

    setState({ kind: "verifying_readback", fileName });
    const readbackFetch = await fetchFreshDefinitions({
      registry,
      queryAtom,
      refresh: definitionQuery.refresh,
      fallback: definitionQuery.data,
    });
    if (readbackFetch.data === null) {
      setState({
        kind: "error",
        code: "readback_failed",
        detail: readbackFetch.error ?? definitionQuery.error ?? undefined,
        problems: [],
      });
      return;
    }

    const verification = verifyInstalledReadback(readbackFetch.data, target);
    if (!verification.ok) {
      const detail = verification.fileMissing
        ? fileName
        : verification.missingVersions.length > 0
          ? verification.missingVersions.join(", ")
          : (verification.problems[0]?.message ?? fileName);
      setState({
        kind: "error",
        code: "readback_failed",
        detail,
        problems: verification.problems,
      });
      return;
    }

    setState({
      kind: "success",
      status: "installed",
      fileName,
      versions: verification.workflows,
    });
  };

  const applyInspection = async (
    environmentId: EnvironmentId,
    filesResult: WorkflowDefinitionFiles,
    previousDiff?: { readonly remoteSource: string; readonly revision: number },
  ): Promise<void> => {
    const inspection = inspectWorkflowInstallTarget(filesResult, target);

    switch (inspection.kind) {
      case "newer_version":
        setState({ kind: "error", code: "newer_version", problems: [] });
        return;
      case "blocked_single_mode":
        setState({
          kind: "error",
          code: "single_mode_blocked",
          existingFileName: inspection.existingFileName,
          directory: inspection.directory,
          problems: [],
        });
        return;
      case "blocked_duplicate_workflow":
        setState({
          kind: "error",
          code: "duplicate_workflow",
          conflictingFileName: inspection.conflictingFileName,
          conflictingVersion: inspection.conflictingVersion,
          problems: [],
        });
        return;
      case "already_up_to_date":
        if (previousDiff !== undefined && previousDiff.remoteSource !== target.source) {
          setState({
            kind: "diff_confirm",
            fileName: inspection.fileName,
            remoteSource: target.source,
            revision: filesResult.revision,
            remoteChanged: true,
          });
          return;
        }
        setState({
          kind: "success",
          status: "idempotent",
          fileName: inspection.fileName,
          versions: inspection.workflows,
        });
        return;
      case "needs_diff_confirm":
        if (
          previousDiff !== undefined &&
          previousDiff.remoteSource === inspection.remoteSource &&
          previousDiff.revision === inspection.revision
        ) {
          await saveAndVerifyReadback(environmentId, inspection.fileName, inspection.remoteSource);
          return;
        }
        setState({
          kind: "diff_confirm",
          fileName: inspection.fileName,
          remoteSource: inspection.remoteSource,
          revision: inspection.revision,
          remoteChanged: previousDiff !== undefined,
        });
        return;
      case "ready_create":
        if (previousDiff !== undefined && previousDiff.remoteSource !== "") {
          setState({
            kind: "diff_confirm",
            fileName: inspection.fileName,
            remoteSource: "",
            revision: filesResult.revision,
            remoteChanged: true,
          });
          return;
        }
        await saveAndVerifyReadback(environmentId, inspection.fileName, null);
        return;
      case "ready_repair":
        await saveAndVerifyReadback(environmentId, inspection.fileName, target.source);
        return;
    }
  };

  const startInstall = async (): Promise<void> => {
    if (busy) return;
    if (options.environmentId === null || !options.workflowsEnabled) {
      setState({ kind: "error", code: "workflows_disabled", problems: [] });
      return;
    }
    if (!canReadDefinitions) {
      setState({ kind: "error", code: "missing_read_permission", problems: [] });
      return;
    }
    if (!hasSavePermission) {
      setState({ kind: "error", code: "missing_save_permission", problems: [] });
      return;
    }

    setState({ kind: "checking" });
    const fresh = await fetchFreshDefinitions({
      registry,
      queryAtom,
      refresh: definitionQuery.refresh,
      fallback: definitionQuery.data,
    });
    if (fresh.data === null) {
      setState({
        kind: "error",
        code: "inspect_failed",
        detail: fresh.error ?? definitionQuery.error ?? undefined,
        problems: [],
      });
      return;
    }

    await applyInspection(options.environmentId, fresh.data);
  };

  const refreshDiff = async (): Promise<void> => {
    if (busy || state.kind !== "diff_confirm") return;
    const fresh = await fetchFreshDefinitions({
      registry,
      queryAtom,
      refresh: definitionQuery.refresh,
      fallback: definitionQuery.data,
    });
    if (fresh.data === null) return;
    const latestFile = fresh.data.files.find((entry) => entry.name === state.fileName);
    const latestSource = latestFile?.source ?? "";
    const latestRevision = fresh.data.revision;
    if (latestSource !== state.remoteSource || latestRevision !== state.revision) {
      setState({
        kind: "diff_confirm",
        fileName: state.fileName,
        remoteSource: latestSource,
        revision: latestRevision,
        remoteChanged: true,
      });
    }
  };

  const confirmDiff = async (): Promise<void> => {
    if (busy || state.kind !== "diff_confirm") return;
    if (options.environmentId === null || !options.workflowsEnabled) {
      setState({ kind: "error", code: "workflows_disabled", problems: [] });
      return;
    }
    if (!canReadDefinitions) {
      setState({ kind: "error", code: "missing_read_permission", problems: [] });
      return;
    }
    if (!hasSavePermission) {
      setState({ kind: "error", code: "missing_save_permission", problems: [] });
      return;
    }

    const diffSnapshot = {
      remoteSource: state.remoteSource,
      revision: state.revision,
    };
    const fresh = await fetchFreshDefinitions({
      registry,
      queryAtom,
      refresh: definitionQuery.refresh,
      fallback: definitionQuery.data,
    });
    if (fresh.data === null) {
      setState({
        kind: "error",
        code: "inspect_failed",
        detail: fresh.error ?? definitionQuery.error ?? undefined,
        problems: [],
      });
      return;
    }

    await applyInspection(options.environmentId, fresh.data, diffSnapshot);
  };

  const cancelDiff = (): void => {
    if (busy) return;
    setState({ kind: "idle" });
  };

  return {
    ...status,
    state,
    busy,
    canReadDefinitions,
    canSaveDefinition: hasSavePermission,
    definitionData: definitionQuery.data,
    startInstall,
    refreshDiff,
    confirmDiff,
    cancelDiff,
  };
}
