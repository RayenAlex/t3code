import { assert, describe, it } from "@effect/vitest";

import {
  t3CodeOrchestrationSections,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { T3_PROTOTYPE_INSTRUCTIONS } from "./prototypeInstructions.ts";

describe("UI prototype instructions", () => {
  it("ride every path that delivers the orchestration sections", () => {
    const text = T3_PROTOTYPE_INSTRUCTIONS.trim();
    assert.include(t3CodeOrchestrationSections(), T3_PROTOTYPE_INSTRUCTIONS);
    assert.include(t3OrchestrationSystemPrompt(true, false, false), text);
    assert.include(
      t3OrchestrationPrompt({
        prompt: "Redo the settings page.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
      }),
      text,
    );
    assert.include(
      t3AcpPromptWithInstructions({
        prompt: "Redo the settings page.",
        state: {
          interactionMode: "default",
          hasT3Mcp: true,
          hasDeviceTools: false,
          hasBrowserTools: false,
        },
      }),
      text,
    );
  });
});
