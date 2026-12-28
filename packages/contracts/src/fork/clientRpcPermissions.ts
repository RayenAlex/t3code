import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  type AuthEnvironmentScope,
} from "../auth.ts";
import { GitRemoteAuthResumeInput } from "../git.ts";
import { ProjectMemoryExportMarkdownInput } from "../projectMemory.ts";
import { FORK_WS_METHODS } from "./rpc.ts";

export const FORK_CLIENT_GUARDED_RPC_SCOPES = {
  [FORK_WS_METHODS.unifiedPushRegister]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.unifiedPushUnregister]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.unifiedPushStatus]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.unifiedPushTest]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.serverReadMagpieGlmQuota]: AuthProvidersManageScope,
  [FORK_WS_METHODS.gitPanelApply]: AuthSourceControlWriteScope,
  [FORK_WS_METHODS.gitRemoteAuthResume]: AuthSourceControlWriteScope,
  [FORK_WS_METHODS.gitRemoteAuthCancel]: AuthSourceControlWriteScope,
  [FORK_WS_METHODS.workflowsStart]: AuthOrchestrationOperateScope,
  [FORK_WS_METHODS.workflowsSignal]: AuthOrchestrationOperateScope,
  [FORK_WS_METHODS.workflowsStored]: AuthOrchestrationReadScope,
  [FORK_WS_METHODS.workflowsStoreSet]: AuthOrchestrationOperateScope,
  [FORK_WS_METHODS.workflowsStoreDelete]: AuthOrchestrationOperateScope,
  [FORK_WS_METHODS.projectMemoryGetSummary]: AuthOrchestrationReadScope,
  [FORK_WS_METHODS.projectMemoryListEntries]: AuthOrchestrationReadScope,
  [FORK_WS_METHODS.projectMemoryGetFrozenSnapshot]: AuthOrchestrationReadScope,
  [FORK_WS_METHODS.projectMemorySetMode]: AuthSettingsWriteScope,
  [FORK_WS_METHODS.projectMemoryArchiveEntry]: AuthOrchestrationOperateScope,
  [FORK_WS_METHODS.projectMemoryRestoreEntry]: AuthOrchestrationOperateScope,
  [FORK_WS_METHODS.projectMemoryClear]: AuthOrchestrationOperateScope,
  [FORK_WS_METHODS.projectMemoryRestoreCleared]: AuthOrchestrationOperateScope,
  [FORK_WS_METHODS.projectMemoryPurge]: AuthOrchestrationOperateScope,
  [FORK_WS_METHODS.projectMemoryExportMarkdown]: AuthOrchestrationReadScope,
  [FORK_WS_METHODS.projectMemoryImportMarkdown]: AuthOrchestrationOperateScope,
  [FORK_WS_METHODS.projectMemorySubscribeEvents]: AuthOrchestrationReadScope,
  [FORK_WS_METHODS.modelPartnerGetControl]: AuthOrchestrationReadScope,
  [FORK_WS_METHODS.modelPartnerGetReportSummary]: AuthOrchestrationReadScope,
  [FORK_WS_METHODS.modelPartnerIntervene]: AuthOrchestrationOperateScope,
} as const;

const decodeRemoteAuthResume = Schema.decodeUnknownSync(Schema.toType(GitRemoteAuthResumeInput));
const decodeProjectMemoryExport = Schema.decodeUnknownSync(ProjectMemoryExportMarkdownInput);

export function forkClientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] | undefined {
  if (method === FORK_WS_METHODS.gitRemoteAuthResume && input !== undefined) {
    const payload = decodeRemoteAuthResume(input);
    if (payload.remember === true) {
      return [AuthSourceControlWriteScope, AuthSettingsWriteScope];
    }
  }
  if (method === FORK_WS_METHODS.projectMemoryExportMarkdown && input !== undefined) {
    const payload = decodeProjectMemoryExport(input);
    if (payload.writeManagedFile === true) {
      return [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    }
  }
  return undefined;
}
