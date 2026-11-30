import { describe, expect, it } from "vite-plus/test";

import { gitRailPlacement } from "./leftRailGeometry";

describe("Git panel launcher geometry", () => {
  it("keeps a wide card inside the gutter and clear of the timeline strip when there is room", () => {
    const placement = gitRailPlacement(336, 650);
    expect(placement).toEqual({ left: 80, width: 232, density: "card" });
    expect(placement!.left + placement!.width).toBeLessThan(336);
  });

  it("degrades to a label or icon and hides when neither fits", () => {
    expect(gitRailPlacement(175, 500)?.density).toBe("label");
    expect(gitRailPlacement(48, 500)?.density).toBe("icon");
    expect(gitRailPlacement(40, 500)).toBeNull();
    expect(gitRailPlacement(336, 150)).toBeNull();
  });
});
