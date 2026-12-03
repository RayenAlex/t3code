import { describe, expect, it } from "vite-plus/test";

import { resolveEffortTier } from "./EffortOrbitCanvas";

describe("resolveEffortTier", () => {
  it("maps known effort IDs and aliases regardless of case", () => {
    expect(resolveEffortTier("off", 0, 4)).toBe("none");
    expect(resolveEffortTier("none", 0, 4)).toBe("none");
    expect(resolveEffortTier("minimal", 0, 4)).toBe("minimal");
    expect(resolveEffortTier("low", 0, 4)).toBe("low");
    expect(resolveEffortTier("medium", 1, 4)).toBe("medium");
    expect(resolveEffortTier("high", 2, 4)).toBe("high");
    expect(resolveEffortTier("XHigh", 3, 4)).toBe("xhigh");
    expect(resolveEffortTier("maximum", 2, 4)).toBe("max");
    expect(resolveEffortTier("ultrathink", 3, 4)).toBe("ultra");
  });

  it("distributes unknown agent-specific levels across progressive color tiers", () => {
    expect(resolveEffortTier("default", 0, 4)).toBe("minimal");
    expect(resolveEffortTier("balanced", 1, 4)).toBe("low");
    expect(resolveEffortTier("deep", 2, 4)).toBe("high");
    expect(resolveEffortTier("deepest", 3, 4)).toBe("xhigh");
    expect(resolveEffortTier("single", 0, 1)).toBe("medium");
  });
});
