import * as Effect from "effect/Effect";

import {
  ModelPartnerControlError,
  type ModelPartnerGetControlInput,
  type ModelPartnerInterveneInput,
  type ModelPartnerReportSummaryInput,
} from "@t3tools/contracts/modelPartner";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as ModelPartnerReportService from "../orchestration-v2/ModelPartnerReportService.ts";
import * as ModelPartnerTaskService from "../orchestration-v2/ModelPartnerTaskService.ts";

export const makePartnerWsHandlers = Effect.gen(function* () {
  const partnerTasks = yield* ModelPartnerTaskService.ModelPartnerTaskService;
  const partnerReportService = yield* ModelPartnerReportService.ModelPartnerReportService;

  return {
    [WS_METHODS.modelPartnerGetControl]: (input: ModelPartnerGetControlInput) =>
      partnerTasks.getControl(input.threadId).pipe(
        Effect.mapError((cause) =>
          cause._tag === "ModelPartnerControlError"
            ? cause
            : new ModelPartnerControlError({
                code: "invalid_action",
                message: cause.message,
              }),
        ),
      ),
    [WS_METHODS.modelPartnerGetReportSummary]: (input: ModelPartnerReportSummaryInput) =>
      partnerReportService.getSummary(input).pipe(
        Effect.mapError((cause) =>
          cause._tag === "ModelPartnerControlError"
            ? cause
            : new ModelPartnerControlError({
                code: "invalid_action",
                message: cause.message,
              }),
        ),
      ),
    [WS_METHODS.modelPartnerIntervene]: (input: ModelPartnerInterveneInput) =>
      partnerTasks.intervene(input.threadId, input.action).pipe(
        Effect.mapError((cause) =>
          cause._tag === "ModelPartnerControlError"
            ? cause
            : new ModelPartnerControlError({
                code: "invalid_action",
                message: cause.message,
              }),
        ),
      ),
  };
});
