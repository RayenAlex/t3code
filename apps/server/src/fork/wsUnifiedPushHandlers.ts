import {
  type UnifiedPushDeviceInput,
  type UnifiedPushRegisterInput,
  WS_METHODS,
} from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as LocalUnifiedPushService from "../relay/LocalUnifiedPushService.ts";

export const makeUnifiedPushWsHandlers = Effect.fn("wsUnifiedPush.makeHandlers")(
  function* (options: { readonly currentSession: AuthenticatedSession }) {
    const service = yield* LocalUnifiedPushService.LocalUnifiedPushService;

    return {
      [WS_METHODS.unifiedPushRegister]: (input: UnifiedPushRegisterInput) =>
        service.register(options.currentSession, input),
      [WS_METHODS.unifiedPushUnregister]: (input: UnifiedPushDeviceInput) =>
        service.unregister(options.currentSession, input),
      [WS_METHODS.unifiedPushStatus]: (input: UnifiedPushDeviceInput) =>
        service.status(options.currentSession, input),
      [WS_METHODS.unifiedPushTest]: (input: UnifiedPushDeviceInput) =>
        service.test(options.currentSession, input),
    };
  },
);
