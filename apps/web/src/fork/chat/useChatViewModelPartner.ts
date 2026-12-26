import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  applyModelPartnerReportSummary,
  buildManualReviewPrompt,
} from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelPartnerInterventionAction } from "@t3tools/contracts/modelPartner";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useStableCallback } from "~/hooks/useStableCallback";
import type { MessageResolver } from "~/i18n/messages";
import { newMessageId } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useThreadStructureValue } from "~/state/entities";
import type { threadEnvironment } from "~/state/threads";
import { DEFAULT_INTERACTION_MODE } from "~/types";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { toastManager } from "~/components/ui/toast";
import {
  MODEL_PARTNER_READY,
  type ModelPartnerCatalog,
  modelPartnerAvailability,
  modelPartnerMissingModels,
  threadCanRunModelPartner,
} from "~/components/chat/modelPartner.logic";
import {
  interveneModelPartnerCommand,
  partnerControlSnapshotReader,
  partnerControlSubscriber,
  reportSummaryReader,
  reportSummarySubscriber,
  runModelPartnerIntervention,
  saveModelPartnerPreset,
} from "~/components/chat/modelPartnerActions";
import {
  turnPartnerStateFromSource,
  NO_TURN_PARTNER_STATE,
  turnPartnerNotice,
} from "~/components/chat/turnModelPartner.logic";
import { turnModelPartnerBannerItems } from "~/components/chat/TurnModelPartnerStrip";
import { useModelPartnerEnvironmentStates } from "~/components/chat/useModelPartnerEnvironmentStates";
import { selectTurnPartnerSource } from "~/components/chat/threadSelections";

type StartTurnInput = Parameters<typeof threadEnvironment.startTurn.run>[1];

export interface UseChatViewModelPartnerInput {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly activeThreadShell: EnvironmentThreadShell | null;
  readonly isServerThread: boolean;
  readonly canOperateThread: boolean;
  readonly routeThreadDetailRef: ScopedThreadRef | null;
  readonly isTurnRunning: boolean;
  /** The thread's background work; what the turn left behind keeps its partner turn open. */
  readonly pendingBackgroundTasks: EnvironmentThreadShell["pendingBackgroundTasks"];
  readonly runtimeMode: RuntimeMode;
  readonly settings: UnifiedSettings;
  readonly providerInstanceEntries: ModelPartnerCatalog["instanceEntries"];
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly messages: MessageResolver;
  readonly startThreadTurn: (input: StartTurnInput) => Promise<AtomCommandResult<unknown, unknown>>;
}

export function useChatViewModelPartner(input: UseChatViewModelPartnerInput) {
  const gt = useGT();
  const navigate = useNavigate();
  const environmentId = input.environmentId;
  const activeThreadId = input.activeThreadId;
  const activeThreadShell = input.activeThreadShell;
  const messages = input.messages;
  const threadModelPartner = activeThreadShell?.source.modelPartner ?? null;
  const turnPartnerEligible =
    input.isServerThread &&
    activeThreadShell !== null &&
    input.canOperateThread &&
    threadCanRunModelPartner(activeThreadShell);
  const turnPartnerSource = useThreadStructureValue(
    turnPartnerEligible ? input.routeThreadDetailRef : null,
    selectTurnPartnerSource,
  );
  const turnPartnerState = turnPartnerEligible
    ? turnPartnerStateFromSource(turnPartnerSource, {
        activePartner: threadModelPartner,
        leadSelection: activeThreadShell?.modelSelection ?? null,
        isTurnRunning: input.isTurnRunning,
        pendingBackgroundTasks: input.pendingBackgroundTasks,
      })
    : NO_TURN_PARTNER_STATE;
  const [dismissedPartnerNotice, setDismissedPartnerNotice] = useState<{
    readonly turnId: string;
    readonly kind: "save" | "review";
  } | null>(null);
  const partnerEnvironmentState = useModelPartnerEnvironmentStates(
    turnPartnerEligible && threadModelPartner !== null ? [threadModelPartner] : [],
  );
  const canIntervenePartner = useAtomValue(
    interveneModelPartnerCommand.permissionAtom(environmentId),
  );
  const partnerControl = useSyncExternalStore(
    partnerControlSubscriber(
      appAtomRegistry,
      environmentId,
      activeThreadId,
      turnPartnerEligible && threadModelPartner !== null,
      turnPartnerState.turnId,
    ),
    partnerControlSnapshotReader(environmentId, activeThreadId),
    () => null,
  );
  const reportSummary = useSyncExternalStore(
    reportSummarySubscriber(
      appAtomRegistry,
      environmentId,
      activeThreadId,
      turnPartnerEligible && threadModelPartner !== null,
      turnPartnerState.turnId,
    ),
    reportSummaryReader(environmentId, activeThreadId),
    () => null,
  );
  const turnPartnerReportState =
    turnPartnerState.report == null
      ? turnPartnerState
      : {
          ...turnPartnerState,
          report: applyModelPartnerReportSummary(
            turnPartnerState.report,
            reportSummary,
            turnPartnerState.turnId,
          ),
        };
  const intervenePartner = useStableCallback((action: ModelPartnerInterventionAction) => {
    if (activeThreadId === null) return;
    void runModelPartnerIntervention({
      registry: appAtomRegistry,
      environmentId,
      threadId: activeThreadId,
      action,
      resolve: messages,
    });
  });
  const openPartnerThread = useStableCallback(
    (threadId: ThreadId, threadEnvironmentId: EnvironmentId | undefined) => {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(
          scopeThreadRef(threadEnvironmentId ?? environmentId, threadId),
        ),
      });
    },
  );
  const runPartnerReview = useStableCallback(async () => {
    if (activeThreadId === null || threadModelPartner === null) return;
    const result = await input.startThreadTurn({
      environmentId,
      input: {
        threadId: activeThreadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: buildManualReviewPrompt(threadModelPartner),
          attachments: [],
        },
        runtimeMode: input.runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode: "queue",
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not start the review`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), messages),
      });
    }
  });
  const saveTurnPartner = useStableCallback((turnId: string) => {
    const draft = turnPartnerState.savablePartner;
    if (draft === null) return;
    void saveModelPartnerPreset({
      registry: appAtomRegistry,
      environmentId,
      previous: null,
      draft,
      resolve: messages,
    }).then(
      (saved) => {
        toastManager.add({
          type: "success",
          title: gt`Saved model partner ${{ name: saved.name }}`,
        });
        setDismissedPartnerNotice({ turnId, kind: "save" });
      },
      () => undefined,
    );
  });
  const turnPartnerNoticeKind = turnPartnerEligible
    ? turnPartnerNotice(turnPartnerState, dismissedPartnerNotice)
    : null;
  const turnModelPartnerCatalog: ModelPartnerCatalog | null =
    turnPartnerNoticeKind === null && partnerControl == null
      ? null
      : {
          instanceEntries: input.providerInstanceEntries,
          modelOptionsByInstance: getCustomModelOptionsByInstance(
            input.settings,
            input.providerStatuses as ServerProvider[],
          ),
        };
  const turnPartnerAvailability =
    turnModelPartnerCatalog !== null && threadModelPartner !== null
      ? modelPartnerAvailability({
          partner: threadModelPartner,
          settings: input.settings,
          projectId: activeThreadShell?.projectId ?? null,
          catalog: turnModelPartnerCatalog,
          leadSelection: activeThreadShell?.modelSelection ?? null,
          environmentState: partnerEnvironmentState,
          roles: ["reviewer"],
        })
      : MODEL_PARTNER_READY;
  const reviewerMissing = turnPartnerAvailability.missingRoles;
  const turnPartnerItems =
    turnModelPartnerCatalog === null || (turnPartnerNoticeKind === null && partnerControl == null)
      ? []
      : turnModelPartnerBannerItems({
          state: turnPartnerReportState,
          notice: turnPartnerNoticeKind,
          partnerName: threadModelPartner?.name ?? null,
          control: partnerControl,
          onIntervene: intervenePartner,
          canIntervene: canIntervenePartner,
          catalog: turnModelPartnerCatalog,
          onOpenThread: openPartnerThread,
          onRunReviewer: () => void runPartnerReview(),
          reviewerUnavailable:
            turnPartnerNoticeKind === "review" && reviewerMissing.length > 0
              ? modelPartnerMissingModels(
                  { ...turnPartnerAvailability, missingRoles: reviewerMissing },
                  turnModelPartnerCatalog,
                  messages,
                )
              : null,
          onSavePartner: () => saveTurnPartner(turnPartnerState.turnId ?? ""),
          onDismiss: () =>
            setDismissedPartnerNotice({
              turnId: turnPartnerState.turnId ?? "",
              kind: turnPartnerNoticeKind === "save" ? "save" : "review",
            }),
          resolve: messages,
        });

  return { turnPartnerItems };
}
