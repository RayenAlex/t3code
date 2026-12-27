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
import type {
  ModelPartnerControlState,
  ModelPartnerInterventionAction,
} from "@t3tools/contracts/modelPartner";
import type { ModelPartnerAvailability } from "@t3tools/shared/model";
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
  NO_TURN_PARTNER_STATE,
  turnHasPartnerPresentation,
  turnPartnerNotice,
  turnPartnerStateFromSource,
  type TurnModelPartnerState,
  type TurnPartnerNotice,
  type TurnPartnerPresentation,
} from "~/components/chat/turnModelPartner.logic";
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

export interface TurnPartnerOfferInput {
  /** Whether the thread's own turns may run a partner at all. */
  readonly eligible: boolean;
  readonly state: TurnModelPartnerState;
  readonly notice: TurnPartnerNotice | null;
  readonly control: ModelPartnerControlState | null;
  /** Null for a solo turn, which can only offer to keep its split. */
  readonly partnerName: string | null;
  readonly buildCatalog: () => ModelPartnerCatalog;
  /** What the partner's reviewer lacks once a catalog exists; read only for an owed review. */
  readonly missingReviewer: (
    catalog: ModelPartnerCatalog,
  ) => ModelPartnerAvailability["missingRoles"];
  readonly describeMissingReviewer: (
    missing: ModelPartnerAvailability["missingRoles"],
    catalog: ModelPartnerCatalog,
  ) => string;
}

/** What the hook shows for the turn: its catalog once there is anything to show, and why an owed review cannot run. */
export function resolveTurnPartnerOffer(input: TurnPartnerOfferInput): {
  readonly catalog: ModelPartnerCatalog | null;
  readonly reviewerUnavailable: string | null;
} {
  if (
    !input.eligible ||
    !turnHasPartnerPresentation({
      state: input.state,
      notice: input.notice,
      control: input.control,
      partnerName: input.partnerName,
    })
  ) {
    return { catalog: null, reviewerUnavailable: null };
  }
  const catalog = input.buildCatalog();
  const missing = input.notice === "review" ? input.missingReviewer(catalog) : [];
  return {
    catalog,
    reviewerUnavailable:
      missing.length === 0 ? null : input.describeMissingReviewer(missing, catalog),
  };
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
  const partnerName = threadModelPartner?.name ?? null;
  // A run's controls show on their own: a partner paused before it delegated anything still needs
  // the drawer to resume from.
  const offer = resolveTurnPartnerOffer({
    eligible: turnPartnerEligible,
    state: turnPartnerReportState,
    notice: turnPartnerNoticeKind,
    control: partnerControl,
    partnerName,
    buildCatalog: () => ({
      instanceEntries: input.providerInstanceEntries,
      modelOptionsByInstance: getCustomModelOptionsByInstance(
        input.settings,
        input.providerStatuses as ServerProvider[],
      ),
    }),
    // A message asking for a review the reviewer cannot run would only spend a turn.
    missingReviewer: (catalog) =>
      threadModelPartner === null
        ? []
        : modelPartnerAvailability({
            partner: threadModelPartner,
            settings: input.settings,
            projectId: activeThreadShell?.projectId ?? null,
            catalog,
            leadSelection: activeThreadShell?.modelSelection ?? null,
            environmentState: partnerEnvironmentState,
            roles: ["reviewer"],
          }).missingRoles,
    describeMissingReviewer: (missing, catalog) =>
      modelPartnerMissingModels(
        { ...MODEL_PARTNER_READY, missingRoles: missing },
        catalog,
        messages,
      ),
  });
  const turnPartnerPresentation: TurnPartnerPresentation | null =
    offer.catalog === null
      ? null
      : {
          state: turnPartnerReportState,
          notice: turnPartnerNoticeKind,
          partnerName,
          catalog: offer.catalog,
          onOpenThread: openPartnerThread,
          onRunReviewer: () => void runPartnerReview(),
          reviewerUnavailable: offer.reviewerUnavailable,
          onSavePartner: () => saveTurnPartner(turnPartnerReportState.turnId ?? ""),
          onDismiss: () => {
            if (turnPartnerNoticeKind === null) return;
            setDismissedPartnerNotice({
              turnId: turnPartnerReportState.turnId ?? "",
              kind: turnPartnerNoticeKind === "save" ? "save" : "review",
            });
          },
          control: partnerControl,
          onIntervene: intervenePartner,
          canIntervene: canIntervenePartner,
        };

  return { turnPartnerPresentation };
}
