import { expect, it, vi } from "vite-plus/test";

import { createRateSpring } from "./rateSpring";

it("keeps a pending frame and its elapsed time through multiple targets, then stops on settle", () => {
  let pending: FrameRequestCallback | undefined;
  const request = vi.fn((callback: FrameRequestCallback) => {
    expect(pending).toBeUndefined();
    pending = callback;
    return request.mock.calls.length;
  });
  const cancel = vi.fn(() => {
    pending = undefined;
  });
  vi.stubGlobal("requestAnimationFrame", request);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  using now = vi.spyOn(performance, "now").mockReturnValue(0);
  try {
    const node = { textContent: "" };
    const spring = createRateSpring(node);
    const format = (rate: number | null) => rate?.toFixed(1) ?? "waiting";
    const runFrame = (timestamp: number) => {
      const callback = pending;
      pending = undefined;
      callback?.(timestamp);
    };

    spring.setTarget(100, format);
    expect(node.textContent).toBe("100.0");
    expect(request).not.toHaveBeenCalled();

    spring.setTarget(180, format);
    now.mockReturnValue(8);
    spring.setTarget(200, format);
    now.mockReturnValue(15);
    spring.setTarget(220, format);
    expect(request).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();

    runFrame(16);
    expect(Number(node.textContent)).toBeGreaterThan(101);
    expect(Number(node.textContent)).toBeLessThan(220);
    for (let timestamp = 32; timestamp <= 1500; timestamp += 16) {
      runFrame(timestamp);
    }
    expect(node.textContent).toBe("220.0");
    expect(pending).toBeUndefined();
    expect(cancel).not.toHaveBeenCalled();

    request.mockClear();
    spring.setTarget(220, (rate) => `≈${format(rate)}`);
    expect(node.textContent).toBe("≈220.0");
    expect(request).not.toHaveBeenCalled();
    spring.setTarget(260, format);
    expect(request).toHaveBeenCalledTimes(1);
    spring.dispose();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(pending).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("drops a running glide at once and lands on the target when told to settle immediately", () => {
  let pending: FrameRequestCallback | undefined;
  const cancel = vi.fn(() => {
    pending = undefined;
  });
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((callback: FrameRequestCallback) => {
      pending = callback;
      return 1;
    }),
  );
  vi.stubGlobal("cancelAnimationFrame", cancel);
  try {
    const node = { textContent: "" };
    const spring = createRateSpring(node);
    const format = (rate: number | null) => rate?.toFixed(1) ?? "";
    spring.setTarget(100, format);
    spring.setTarget(110, format);
    expect(pending).toBeDefined();
    spring.setTarget(104, format, true);
    expect(node.textContent).toBe("104.0");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(pending).toBeUndefined();
    spring.setTarget(106, format, true);
    expect(node.textContent).toBe("106.0");
    expect(pending).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});
