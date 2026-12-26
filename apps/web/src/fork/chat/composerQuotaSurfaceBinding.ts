import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MagpieGlmQuotaInput } from "@t3tools/contracts/magpieGlmQuota";

import { publishComposerQuotaSelection } from "~/custom-dock/host/composerQuotaSelection";

export interface ComposerSurfaceBinderInput {
  readonly surfaceRef: { current: HTMLDivElement | null };
  readonly publishQuota: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly instanceId: MagpieGlmQuotaInput["instanceId"];
  readonly model: MagpieGlmQuotaInput["model"];
}

export function createComposerSurfaceBinder(input: ComposerSurfaceBinderInput) {
  return (node: HTMLDivElement | null) => {
    input.surfaceRef.current = node;
    if (node === null) return;
    const unpublish = input.publishQuota
      ? publishComposerQuotaSelection(
          { environmentId: input.environmentId, threadId: input.threadId },
          { instanceId: input.instanceId, model: input.model },
        )
      : undefined;
    return () => {
      input.surfaceRef.current = null;
      unpublish?.();
    };
  };
}
