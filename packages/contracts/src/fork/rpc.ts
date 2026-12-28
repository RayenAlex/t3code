import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  GitCommandError,
  GitManagerServiceError,
  GitRemoteAuthCancelInput,
  GitRemoteAuthCancelResult,
  GitRemoteAuthPermitError,
  GitRemoteAuthResumeInput,
  GitRemoteAuthResumeResult,
} from "../git.ts";
import {
  GitPanelApplyInput,
  GitPanelApplyResult,
  GitPanelDiff,
  GitPanelDiffInput,
  GitPanelLog,
  GitPanelLogInput,
  GitPanelSnapshot,
  GitPanelTarget,
} from "../gitCommitPanel.ts";
import { MagpieGlmQuota, MagpieGlmQuotaInput } from "../magpieGlmQuota.ts";
import {
  ModelPartnerControlError,
  ModelPartnerReportSummaryInput,
  ModelPartnerReportSummaryResult,
  ModelPartnerGetControlInput,
  ModelPartnerGetControlResult,
  ModelPartnerInterveneInput,
  ModelPartnerInterveneResult,
} from "../modelPartner.ts";
import {
  ProjectMemoryArchiveEntryInput,
  ProjectMemoryArchiveEntryResult,
  ProjectMemoryClearInput,
  ProjectMemoryClearResult,
  ProjectMemoryError,
  ProjectMemoryEvent,
  ProjectMemoryExportMarkdownInput,
  ProjectMemoryExportMarkdownResult,
  ProjectMemoryGetFrozenSnapshotInput,
  ProjectMemoryGetFrozenSnapshotResult,
  ProjectMemoryGetSummaryInput,
  ProjectMemoryImportMarkdownInput,
  ProjectMemoryImportMarkdownResult,
  ProjectMemoryListEntriesInput,
  ProjectMemoryListEntriesResult,
  ProjectMemoryPurgeInput,
  ProjectMemoryPurgeResult,
  ProjectMemoryRestoreClearedInput,
  ProjectMemoryRestoreClearedResult,
  ProjectMemoryRestoreEntryInput,
  ProjectMemoryRestoreEntryResult,
  ProjectMemorySetModeInput,
  ProjectMemorySetModeResult,
  ProjectMemorySubscribeEventsInput,
  ProjectMemorySummary,
} from "../projectMemory.ts";
import {
  UnifiedPushDeviceInput,
  UnifiedPushError,
  UnifiedPushRegisterInput,
  UnifiedPushStatus,
} from "../unifiedPush.ts";
import {
  WorkflowInterjectSignalInput,
  WorkflowInterjectSignalResult,
  WorkflowRequestError,
  WorkflowStartInput,
  WorkflowStartResult,
  WorkflowStoreDeleteInput,
  WorkflowStoreDeleteResult,
  WorkflowStoreListInput,
  WorkflowStoreListResult,
  WorkflowStoreSetInput,
  WorkflowStoreSetResult,
} from "../workflow.ts";

export const FORK_WS_METHODS = {
  unifiedPushRegister: "unifiedPush.register",
  unifiedPushUnregister: "unifiedPush.unregister",
  unifiedPushStatus: "unifiedPush.status",
  unifiedPushTest: "unifiedPush.test",
  projectMemoryGetSummary: "projectMemory.getSummary",
  projectMemoryListEntries: "projectMemory.listEntries",
  projectMemoryGetFrozenSnapshot: "projectMemory.getFrozenSnapshot",
  projectMemorySetMode: "projectMemory.setMode",
  projectMemoryArchiveEntry: "projectMemory.archiveEntry",
  projectMemoryRestoreEntry: "projectMemory.restoreEntry",
  projectMemoryClear: "projectMemory.clear",
  projectMemoryRestoreCleared: "projectMemory.restoreCleared",
  projectMemoryPurge: "projectMemory.purge",
  projectMemoryExportMarkdown: "projectMemory.exportMarkdown",
  projectMemoryImportMarkdown: "projectMemory.importMarkdown",
  projectMemorySubscribeEvents: "projectMemory.subscribeEvents",
  modelPartnerGetControl: "modelPartner.getControl",
  modelPartnerGetReportSummary: "modelPartner.getReportSummary",
  modelPartnerIntervene: "modelPartner.intervene",
  gitPanelInspect: "gitPanel.inspect",
  gitPanelLog: "gitPanel.log",
  gitPanelDiff: "gitPanel.diff",
  gitPanelApply: "gitPanel.apply",
  gitRemoteAuthResume: "git.remoteAuth.resume",
  gitRemoteAuthCancel: "git.remoteAuth.cancel",
  serverReadMagpieGlmQuota: "server.readMagpieGlmQuota",
  workflowsStart: "workflows.start",
  workflowsSignal: "workflows.signal",
  workflowsStored: "workflows.stored",
  workflowsStoreSet: "workflows.storeSet",
  workflowsStoreDelete: "workflows.storeDelete",
} as const;

const WsServerReadMagpieGlmQuotaRpc = Rpc.make(FORK_WS_METHODS.serverReadMagpieGlmQuota, {
  payload: MagpieGlmQuotaInput,
  success: MagpieGlmQuota,
  error: EnvironmentAuthorizationError,
});

const GitPanelRpcError = Schema.Union([GitCommandError, EnvironmentAuthorizationError]);

const WsGitPanelInspectRpc = Rpc.make(FORK_WS_METHODS.gitPanelInspect, {
  payload: GitPanelTarget,
  success: GitPanelSnapshot,
  error: GitPanelRpcError,
});
const WsGitPanelLogRpc = Rpc.make(FORK_WS_METHODS.gitPanelLog, {
  payload: GitPanelLogInput,
  success: GitPanelLog,
  error: GitPanelRpcError,
});
const WsGitPanelDiffRpc = Rpc.make(FORK_WS_METHODS.gitPanelDiff, {
  payload: GitPanelDiffInput,
  success: GitPanelDiff,
  error: GitPanelRpcError,
});
const WsGitPanelApplyRpc = Rpc.make(FORK_WS_METHODS.gitPanelApply, {
  payload: GitPanelApplyInput,
  success: GitPanelApplyResult,
  error: GitPanelRpcError,
});

const WsGitRemoteAuthResumeRpc = Rpc.make(FORK_WS_METHODS.gitRemoteAuthResume, {
  payload: GitRemoteAuthResumeInput,
  success: GitRemoteAuthResumeResult,
  error: Schema.Union([
    GitManagerServiceError,
    GitRemoteAuthPermitError,
    EnvironmentAuthorizationError,
  ]),
});

const WsGitRemoteAuthCancelRpc = Rpc.make(FORK_WS_METHODS.gitRemoteAuthCancel, {
  payload: GitRemoteAuthCancelInput,
  success: GitRemoteAuthCancelResult,
  error: Schema.Union([GitRemoteAuthPermitError, EnvironmentAuthorizationError]),
});

const WsWorkflowsStartRpc = Rpc.make(FORK_WS_METHODS.workflowsStart, {
  payload: WorkflowStartInput,
  success: WorkflowStartResult,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsSignalRpc = Rpc.make(FORK_WS_METHODS.workflowsSignal, {
  payload: WorkflowInterjectSignalInput,
  success: WorkflowInterjectSignalResult,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsStoredRpc = Rpc.make(FORK_WS_METHODS.workflowsStored, {
  payload: WorkflowStoreListInput,
  success: WorkflowStoreListResult,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsStoreSetRpc = Rpc.make(FORK_WS_METHODS.workflowsStoreSet, {
  payload: WorkflowStoreSetInput,
  success: WorkflowStoreSetResult,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsStoreDeleteRpc = Rpc.make(FORK_WS_METHODS.workflowsStoreDelete, {
  payload: WorkflowStoreDeleteInput,
  success: WorkflowStoreDeleteResult,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const ProjectMemoryRpcError = Schema.Union([ProjectMemoryError, EnvironmentAuthorizationError]);

const ModelPartnerControlRpcError = Schema.Union([
  ModelPartnerControlError,
  EnvironmentAuthorizationError,
]);

const WsModelPartnerGetControlRpc = Rpc.make(FORK_WS_METHODS.modelPartnerGetControl, {
  payload: ModelPartnerGetControlInput,
  success: ModelPartnerGetControlResult,
  error: ModelPartnerControlRpcError,
});

const WsModelPartnerInterveneRpc = Rpc.make(FORK_WS_METHODS.modelPartnerIntervene, {
  payload: ModelPartnerInterveneInput,
  success: ModelPartnerInterveneResult,
  error: ModelPartnerControlRpcError,
});

const WsModelPartnerGetReportSummaryRpc = Rpc.make(FORK_WS_METHODS.modelPartnerGetReportSummary, {
  payload: ModelPartnerReportSummaryInput,
  success: ModelPartnerReportSummaryResult,
  error: ModelPartnerControlRpcError,
});

const WsProjectMemoryGetSummaryRpc = Rpc.make(FORK_WS_METHODS.projectMemoryGetSummary, {
  payload: ProjectMemoryGetSummaryInput,
  success: ProjectMemorySummary,
  error: ProjectMemoryRpcError,
});

const WsProjectMemoryListEntriesRpc = Rpc.make(FORK_WS_METHODS.projectMemoryListEntries, {
  payload: ProjectMemoryListEntriesInput,
  success: ProjectMemoryListEntriesResult,
  error: ProjectMemoryRpcError,
});

const WsProjectMemoryGetFrozenSnapshotRpc = Rpc.make(
  FORK_WS_METHODS.projectMemoryGetFrozenSnapshot,
  {
    payload: ProjectMemoryGetFrozenSnapshotInput,
    success: ProjectMemoryGetFrozenSnapshotResult,
    error: ProjectMemoryRpcError,
  },
);

const WsProjectMemorySetModeRpc = Rpc.make(FORK_WS_METHODS.projectMemorySetMode, {
  payload: ProjectMemorySetModeInput,
  success: ProjectMemorySetModeResult,
  error: ProjectMemoryRpcError,
});

const WsProjectMemoryArchiveEntryRpc = Rpc.make(FORK_WS_METHODS.projectMemoryArchiveEntry, {
  payload: ProjectMemoryArchiveEntryInput,
  success: ProjectMemoryArchiveEntryResult,
  error: ProjectMemoryRpcError,
});

const WsProjectMemoryRestoreEntryRpc = Rpc.make(FORK_WS_METHODS.projectMemoryRestoreEntry, {
  payload: ProjectMemoryRestoreEntryInput,
  success: ProjectMemoryRestoreEntryResult,
  error: ProjectMemoryRpcError,
});

const WsProjectMemoryClearRpc = Rpc.make(FORK_WS_METHODS.projectMemoryClear, {
  payload: ProjectMemoryClearInput,
  success: ProjectMemoryClearResult,
  error: ProjectMemoryRpcError,
});

const WsProjectMemoryRestoreClearedRpc = Rpc.make(FORK_WS_METHODS.projectMemoryRestoreCleared, {
  payload: ProjectMemoryRestoreClearedInput,
  success: ProjectMemoryRestoreClearedResult,
  error: ProjectMemoryRpcError,
});

const WsProjectMemoryPurgeRpc = Rpc.make(FORK_WS_METHODS.projectMemoryPurge, {
  payload: ProjectMemoryPurgeInput,
  success: ProjectMemoryPurgeResult,
  error: ProjectMemoryRpcError,
});

const WsProjectMemoryExportMarkdownRpc = Rpc.make(FORK_WS_METHODS.projectMemoryExportMarkdown, {
  payload: ProjectMemoryExportMarkdownInput,
  success: ProjectMemoryExportMarkdownResult,
  error: ProjectMemoryRpcError,
});

const WsProjectMemoryImportMarkdownRpc = Rpc.make(FORK_WS_METHODS.projectMemoryImportMarkdown, {
  payload: ProjectMemoryImportMarkdownInput,
  success: ProjectMemoryImportMarkdownResult,
  error: ProjectMemoryRpcError,
});

const WsProjectMemorySubscribeEventsRpc = Rpc.make(FORK_WS_METHODS.projectMemorySubscribeEvents, {
  payload: ProjectMemorySubscribeEventsInput,
  success: ProjectMemoryEvent,
  error: ProjectMemoryRpcError,
  stream: true,
});

const UnifiedPushRpcError = Schema.Union([UnifiedPushError, EnvironmentAuthorizationError]);

const WsUnifiedPushRegisterRpc = Rpc.make(FORK_WS_METHODS.unifiedPushRegister, {
  payload: UnifiedPushRegisterInput,
  success: UnifiedPushStatus,
  error: UnifiedPushRpcError,
});

const WsUnifiedPushUnregisterRpc = Rpc.make(FORK_WS_METHODS.unifiedPushUnregister, {
  payload: UnifiedPushDeviceInput,
  success: UnifiedPushStatus,
  error: UnifiedPushRpcError,
});

const WsUnifiedPushStatusRpc = Rpc.make(FORK_WS_METHODS.unifiedPushStatus, {
  payload: UnifiedPushDeviceInput,
  success: UnifiedPushStatus,
  error: UnifiedPushRpcError,
});

const WsUnifiedPushTestRpc = Rpc.make(FORK_WS_METHODS.unifiedPushTest, {
  payload: UnifiedPushDeviceInput,
  success: UnifiedPushStatus,
  error: UnifiedPushRpcError,
});

export const ForkWsRpcGroup = RpcGroup.make(
  WsUnifiedPushRegisterRpc,
  WsUnifiedPushUnregisterRpc,
  WsUnifiedPushStatusRpc,
  WsUnifiedPushTestRpc,
  WsServerReadMagpieGlmQuotaRpc,
  WsWorkflowsStartRpc,
  WsWorkflowsSignalRpc,
  WsWorkflowsStoredRpc,
  WsWorkflowsStoreSetRpc,
  WsWorkflowsStoreDeleteRpc,
  WsModelPartnerGetControlRpc,
  WsModelPartnerGetReportSummaryRpc,
  WsModelPartnerInterveneRpc,
  WsProjectMemoryGetSummaryRpc,
  WsProjectMemoryListEntriesRpc,
  WsProjectMemoryGetFrozenSnapshotRpc,
  WsProjectMemorySetModeRpc,
  WsProjectMemoryArchiveEntryRpc,
  WsProjectMemoryRestoreEntryRpc,
  WsProjectMemoryClearRpc,
  WsProjectMemoryRestoreClearedRpc,
  WsProjectMemoryPurgeRpc,
  WsProjectMemoryExportMarkdownRpc,
  WsProjectMemoryImportMarkdownRpc,
  WsProjectMemorySubscribeEventsRpc,
  WsGitPanelInspectRpc,
  WsGitPanelLogRpc,
  WsGitPanelDiffRpc,
  WsGitPanelApplyRpc,
  WsGitRemoteAuthResumeRpc,
  WsGitRemoteAuthCancelRpc,
);
