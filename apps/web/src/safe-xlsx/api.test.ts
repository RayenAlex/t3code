import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { isSafeDataApiError, safeDataApi } from "./api";

describe("safeDataApi live fail-closed routing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks upload without falling back to same-origin fetch when target environment is not prepared", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const envId = EnvironmentId.make("env-unprepared-remote");
    const file = new File(["xlsx-bytes"], "payroll.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });

    let caught: unknown = null;
    try {
      await safeDataApi.uploadDataset(envId, file);
    } catch (error) {
      caught = error;
    }

    expect(isSafeDataApiError(caught)).toBe(true);
    if (isSafeDataApiError(caught)) {
      expect(caught.code).toBe("safe_data_environment_unavailable");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
