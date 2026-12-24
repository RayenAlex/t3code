import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowStoreDeleteInput,
  WorkflowStoreDeleteResult,
  WorkflowStoreListInput,
  WorkflowStoreListResult,
  WorkflowStoreSetInput,
  WorkflowStoreSetResult,
} from "@t3tools/contracts/workflow";

import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { PrdWorkflowStoreClient } from "../roles/roleLibraryStore";

function formatStoreFailure(failure: unknown): string {
  if (failure !== null && typeof failure === "object") {
    const { problem, message } = failure as {
      readonly problem?: unknown;
      readonly message?: unknown;
    };
    if (typeof problem === "string" && problem.trim() !== "") return problem;
    if (typeof message === "string" && message.trim() !== "") return message;
  }
  return String(failure);
}

export function usePrdWorkflowStoreClient(
  environmentId: EnvironmentId | null,
): PrdWorkflowStoreClient | undefined {
  const canRead = useAtomValue(serverEnvironment.workflowsStored.permissionAtom(environmentId));
  const listCommand = useAtomCommand(serverEnvironment.workflowsStored, {
    label: "prd-discussion store list",
    reportFailure: false,
  });
  const setCommand = useAtomCommand(serverEnvironment.setWorkflowStoreEntry, {
    label: "prd-discussion store set",
    reportFailure: false,
  });
  const deleteCommand = useAtomCommand(serverEnvironment.deleteWorkflowStoreEntry, {
    label: "prd-discussion store delete",
    reportFailure: false,
  });

  if (environmentId === null || !canRead) {
    return undefined;
  }

  return {
    async list(input: WorkflowStoreListInput): Promise<WorkflowStoreListResult> {
      const result = await listCommand({ environmentId, input });
      if (result._tag === "Failure") {
        throw new Error(formatStoreFailure(squashAtomCommandFailure(result)));
      }
      return result.value;
    },
    async set(input: WorkflowStoreSetInput): Promise<WorkflowStoreSetResult> {
      const result = await setCommand({ environmentId, input });
      if (result._tag === "Failure") {
        throw new Error(formatStoreFailure(squashAtomCommandFailure(result)));
      }
      return result.value;
    },
    async delete(input: WorkflowStoreDeleteInput): Promise<WorkflowStoreDeleteResult> {
      const result = await deleteCommand({ environmentId, input });
      if (result._tag === "Failure") {
        throw new Error(formatStoreFailure(squashAtomCommandFailure(result)));
      }
      return result.value;
    },
  };
}
