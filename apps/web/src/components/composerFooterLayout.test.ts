import { describe, expect, it } from "vite-plus/test";
import { resolveRestingComposerControlsLayout } from "./composerFooterLayout";

describe("progressive composer controls", () => {
  const measurement = {
    gap: 4,
    naturalFixedWidth: 140,
    minimumFixedWidth: 80,
    blockWidths: [80, 140],
    iconOnlyBlockWidths: [40, 60],
    overflowWidth: 24,
  };

  it("counts an overflow pinned by a restore action before calling the controls visible, and an empty one not at all", () => {
    const pinned = {
      gap: 2,
      naturalFixedWidth: 150,
      minimumFixedWidth: 52,
      blockWidths: [80],
      iconOnlyBlockWidths: [40],
      overflowWidth: 34,
      overflowPinned: true,
    };
    const layout = (hostWidth: number, overrides: Partial<typeof pinned> = {}) =>
      resolveRestingComposerControlsLayout({ ...pinned, ...overrides, hostWidth });
    for (const hostWidth of [84, 87.5])
      expect(layout(hostWidth)).toEqual({ hiddenCount: 1, iconOnlyCount: 1, visible: false });
    expect(layout(88)).toEqual({ hiddenCount: 1, iconOnlyCount: 1, visible: true });

    // With nothing of its own in the overflow, a visible block leaves no overflow and none of its width counts.
    const plain = { overflowPinned: false, naturalFixedWidth: 60 };
    expect(layout(142, { ...plain, overflowWidth: 500 })).toEqual({
      hiddenCount: 0,
      iconOnlyCount: 0,
      visible: true,
    });
    expect(layout(142, plain)).toEqual({ hiddenCount: 0, iconOnlyCount: 0, visible: true });
    expect(layout(141, plain)).toEqual({ hiddenCount: 0, iconOnlyCount: 1, visible: true });
    expect(layout(96, plain)).toEqual({ hiddenCount: 1, iconOnlyCount: 1, visible: true });
    expect(layout(88, plain)).toEqual({ hiddenCount: 1, iconOnlyCount: 1, visible: true });
    expect(layout(87, plain)).toEqual({ hiddenCount: 1, iconOnlyCount: 1, visible: false });
  });

  it("settles through fractional label-width changes at each threshold", () => {
    for (const hostWidth of [368, 288, 248]) {
      let previous = resolveRestingComposerControlsLayout({ ...measurement, hostWidth });
      for (let index = 0; index < 10; index += 1) {
        const next = resolveRestingComposerControlsLayout({
          ...measurement,
          hostWidth,
          previous,
          naturalFixedWidth: 140 + (index % 2) * 0.5,
        });
        if (index > 1) expect(next).toEqual(previous);
        previous = next;
      }
    }
  });
});
